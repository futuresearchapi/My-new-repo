'use strict';

const path = require('node:path');
const platform = require('./platform');
const { loadConfig, ConfigError } = require('./config');
const { Logger } = require('./logger');
const { Store } = require('./db');
const { Permissions } = require('./permissions');
const { Tokens } = require('./auth/tokens');
const { AuthSecrets } = require('./auth/totp');
const { CommandRegistry } = require('./commands');
const { BotManager } = require('./bot/manager');
const { attachConsole } = require('./console');
const { createDiscordBridge } = require('./discord');
const { CHECK_INTERVAL_MS, discoverServers, syncServers } = require('./discovery');
const { loadEnv } = require('./env');
const chatsync = require('./chatsync');
const { AutoGame } = require('./autogame');

// The AI key lives in .env, not in config.json. Loading it before the config
// means VBOT_CONFIG there is honoured too.
loadEnv();

async function main() {
    // One actionable line beats a stack trace from the store on an old runtime.
    const runtime = platform.runtimeCheck();
    if (!runtime.ok) {
        console.error(runtime.message);
        process.exit(1);
    }

    let config;
    try {
        config = loadConfig();
    } catch (error) {
        if (error instanceof ConfigError) {
            console.error(`Config error: ${error.message}`);
            process.exit(1);
        }
        throw error;
    }

    const logger = new Logger(config.logging);
    if (runtime.info.termux || runtime.info.android) logger.info(platform.summary(runtime.info));

    // A server list can add servers the operator did not name; the ones they
    // did name are kept as written, so nothing is joined twice. A list that
    // cannot be read only costs the run those extra servers.
    await discoverServers({ config, logger });

    // The database file is committed so the bot keeps its state between runs:
    // scripts/checkpoint.js flushes it before the workflow pushes it.
    const storePath = path.resolve(__dirname, '..', config.storage.path);
    const store = new Store(storePath).open();
    const permissions = new Permissions({
        config,
        store,
        logger,
        storePath: path.join(__dirname, '..', 'data', 'deauth.json')
    });
    // A rank redeemed with a token belonged to the last connection, and this run
    // is past its session: everyone starts at public again instead of carrying
    // an old unlock back in when the bot restarts under a live player.
    const staleRanks = permissions.clearSessionRanks();
    if (staleRanks) logger.info(`cleared ${staleRanks} session rank(s) left by the last run`);
    const tokens = new Tokens({ keys: config.permissions.keys, logger });
    // TOTP enrollment secrets from `authgen`; host-only, never in git.
    const authSecrets = new AuthSecrets({
        file: path.join(__dirname, '..', 'data', 'auth-secrets.json'),
        logger
    });
    const registry = new CommandRegistry({
        dir: path.join(__dirname, 'commands'),
        config,
        permissions,
        store,
        logger,
        tokens,
        authSecrets
    }).loadAll();

    // Installed before any socket exists: a first-connect failure must be
    // reported, not crash the process.
    process.on('unhandledRejection', error => logger.error('unhandled rejection:', error));
    process.on('uncaughtException', error => logger.error('uncaught exception:', error));

    const manager = new BotManager({ config, store, permissions, registry, logger });
    // Commands such as `servers` and `netmsg` need every bot, not just their own.
    registry.manager = manager;
    const autoGame = new AutoGame({ manager, registry, config, permissions, logger });
    manager.on('ready', bot => logger.info(`${bot.id} ready`));
    manager.on('disconnect', (bot, reason) => logger.warn(`${bot.id} disconnected: ${reason || 'unknown'}`));
    manager.on('failed', bot => logger.error(`${bot.id} stopped retrying`));
    manager.on('chat', (bot, event) => {
        if (event.parsed) {
            logger.debug(`[${bot.id}] ${event.parsed.username}: ${event.parsed.message}`);
        }
        try {
            chatsync.handleChat(manager, bot, event);
        } catch (error) {
            logger.debug(`chatspy/chatlink relay failed: ${error?.message || error}`);
        }
        autoGame.noteChat(bot, event);
    });
    autoGame.start();

    const bots = await manager.startAll();
    if (bots.length) {
        logger.info(`vbot started with ${bots.length} bot(s)`);
    } else if (config.minecraft.discovery?.enabled === true) {
        // Discovery is the only source of servers here: an empty list is not a
        // reason to stop, Discord and the console still have work to do.
        logger.warn('no servers to join: no configured server is enabled and discovery added none; staying up');
    } else {
        logger.error('nothing to run: enable at least one server in config.json, or turn on minecraft.discovery');
        store.close();
        process.exit(1);
    }

    const consoleUI = attachConsole({ manager, config, logger });
    const discord = createDiscordBridge({ config, manager, logger, registry });
    if (discord) discord.start();

    // Check the server list again every hour: add new servers and their
    // channels, and stop the ones that were deleted from the list.
    let discoveryTimer = null;
    let syncing = false;
    if (config.minecraft.discovery?.enabled === true) {
        discoveryTimer = setInterval(() => {
            if (syncing) return;
            syncing = true;
            syncServers({ config, manager, discord, logger })
                .catch(error => logger.warn(`discovery: hourly check failed: ${error.message}`))
                .finally(() => { syncing = false; });
        }, CHECK_INTERVAL_MS);
        discoveryTimer.unref?.();
    }

    let stopping = false;
    const shutdown = async signal => {
        if (stopping) return;
        stopping = true;
        logger.info(`${signal} received, shutting down`);
        if (discoveryTimer) clearInterval(discoveryTimer);
        autoGame.stop();
        consoleUI?.close();
        discord?.destroy();
        await manager.destroyAll();
        store.close();
        process.exit(0);
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));

    return manager;
}

if (require.main === module) {
    main().catch(error => {
        console.error('Fatal:', error);
        process.exit(1);
    });
}

module.exports = { main };
