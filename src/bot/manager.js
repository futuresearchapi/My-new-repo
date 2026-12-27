'use strict';

const EventEmitter = require('node:events');
const { Bot } = require('./bot');

// A name nobody picked: eight characters of letters and numbers, with the mix a
// player name has (a capital, a lower-case letter and a digit somewhere). Each
// bot instance rolls its own names; a random-name server gets a fresh one for
// every connection attempt.
const RANDOM_NAME_LENGTH = 8;

function randomName(length = RANDOM_NAME_LENGTH) {
    const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const lower = 'abcdefghijklmnopqrstuvwxyz';
    const digits = '0123456789';
    const all = upper + lower + digits;
    const pick = chars => chars[Math.floor(Math.random() * chars.length)];

    // Guaranteed to have a capital, a lower-case letter and a digit; the rest is
    // anything.
    const chars = length >= 3 ? [pick(upper), pick(lower), pick(digits)] : [];
    while (chars.length < length) chars.push(pick(all));
    for (let i = chars.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
}

class BotManager extends EventEmitter {
    constructor({ config, store, permissions, registry, logger }) {
        super();
        this.config = config;
        this.store = store;
        this.permissions = permissions;
        this.registry = registry;
        this.logger = logger;
        this.bots = new Map();
    }

    create(server) {
        if (!server?.id) throw new Error('server id is required');
        if (this.bots.has(server.id)) throw new Error(`bot "${server.id}" already exists`);

        // Each bot instance owns its starting random name; every connection
        // attempt rolls a newer one in Bot.open().
        if (server.randomName && !server.username) server.username = randomName();

        const bot = new Bot({
            server,
            config: this.config,
            store: this.store,
            permissions: this.permissions,
            registry: this.registry,
            logger: this.logger
        });

        for (const event of ['ready', 'disconnect', 'failed', 'chat']) {
            bot.on(event, (...args) => this.emit(event, bot, ...args));
        }

        this.bots.set(server.id, bot);
        this.emit('created', bot);
        return bot;
    }

    // Starts every enabled server, staggered so a restart does not flood the
    // servers or the network with simultaneous logins.
    async startAll(delayMs = 500) {
        const servers = this.config.minecraft.servers.filter(server => server.enabled);
        const started = [];

        for (const server of servers) {
            try {
                const bot = this.create(server);
                bot.start();
                started.push(bot);
                this.logger.info(`started ${server.id}`);
            } catch (error) {
                this.logger.error(`could not start ${server.id}: ${error.message}`);
                continue;
            }
            if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        }

        if (!started.length) {
            this.logger.warn(
                this.config.minecraft.discovery?.enabled === true
                    ? 'no servers to join: no configured server is enabled and discovery added none'
                    : 'no enabled servers in config.json'
            );
        }
        return started;
    }

    addServer(server) {
        const bot = this.create(server);
        bot.start();
        this.logger.info(`started ${server.id}`);
        return bot;
    }

    async remove(id) {
        const bot = this.get(id);
        if (!bot) return false;
        this.bots.delete(bot.id);
        try { bot.destroy(); } catch (error) { this.logger.error(`destroy ${bot.id} failed: ${error.message}`); }
        this.emit('removed', bot);
        return true;
    }

    get(id) {
        return this.bots.get(String(id)) || null;
    }

    list() {
        return [...this.bots.values()];
    }

    async restart(id) {
        const bot = this.get(id);
        if (!bot) return false;
        bot.stop('restarting');
        bot.destroyed = false;
        bot.attempts = 0;
        bot.start();
        return true;
    }

    async stopAll() {
        for (const bot of this.list()) {
            try { bot.stop(); } catch (error) { this.logger.error(`stop ${bot.id} failed: ${error.message}`); }
        }
    }

    async destroyAll() {
        for (const bot of this.list()) {
            try { bot.destroy(); } catch (error) { this.logger.error(`destroy ${bot.id} failed: ${error.message}`); }
        }
        this.bots.clear();
    }
}

module.exports = { BotManager, randomName };
