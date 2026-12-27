'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { LEVEL, levelName, parseLevel } = require('../permissions');
const tellraw = require('../minecraft/tellraw');
const minimessage = require('../minecraft/minimessage');
const { cleanName } = require('../realname');

class CommandRegistry {
    constructor({ dir, config, permissions, store, logger, tokens = null, authSecrets = null }) {
        this.dir = dir;
        this.config = config;
        this.permissions = permissions;
        this.store = store;
        this.logger = logger;
        this.tokens = tokens;
        this.authSecrets = authSecrets;
        // Wired after construction by index.js; commands like `servers` and
        // `netmsg` need every bot, not just the one they were typed on.
        this.manager = null;
        this.commands = new Map();
        this.aliases = new Map();
        // Chat listeners that work without the bot prefix (hangman's single
        // letter guesses). A hook that takes the line stops command dispatch.
        this.chatHooks = [];
    }

    loadAll() {
        const files = fs.readdirSync(this.dir).filter(file => file.endsWith('.js') && file !== 'index.js');
        for (const file of files) this.load(path.join(this.dir, file));
        this.logger.info(`loaded ${this.commands.size} command(s): ${[...this.commands.keys()].sort().join(', ')}`);
        return this;
    }

    load(fullPath) {
        const name = path.basename(fullPath, '.js');
        let command;
        try {
            delete require.cache[require.resolve(fullPath)];
            command = require(fullPath);
        } catch (error) {
            this.logger.error(`failed to load command ${name}: ${error.message}`);
            return;
        }

        if (!command || typeof command.execute !== 'function' || !command.name) {
            this.logger.error(`invalid command module ${name}: needs name and execute()`);
            return;
        }

        const level = parseLevel(command.level ?? 'public');
        if (level === null) {
            this.logger.error(`invalid level "${command.level}" in command ${name}`);
            return;
        }

        const entry = {
            name: String(command.name).toLowerCase(),
            aliases: (command.aliases || []).map(alias => String(alias).toLowerCase()),
            description: command.description || '',
            usage: command.usage || '',
            level,
            execute: command.execute,
            // Extra detail only the ai reads (bot_command_help), never `help`.
            ai: command.ai ?? null,
            // Optional extra hover detail `help` prints under the entry: a
            // command with variants (servercrash's methods) names them itself.
            hover: command.hover ?? null
        };

        this.commands.set(entry.name, entry);
        for (const alias of entry.aliases) this.aliases.set(alias, entry.name);

        // A command may need to watch chat itself, or start a timer; that setup
        // runs once, when the command is loaded.
        if (typeof command.onLoad === 'function') {
            try {
                command.onLoad(this);
            } catch (error) {
                this.logger.error(`failed to set up command ${name}: ${error.message}`);
            }
        }
    }

    find(label) {
        const key = String(label || '').toLowerCase();
        const name = this.aliases.get(key) ?? key;
        return this.commands.get(name) || null;
    }

    // Longest configured prefix wins, so "v:" beats "v".
    matchPrefix(message) {
        // In-game commands can be turned off entirely: no chat line then starts
        // one, and only a raw dispatch (Discord's /sudo, the console) gets in.
        if (this.config.bot?.inGamePrefixes === false) return null;

        const prefixes = this.config.bot.prefixes || [];
        let found = null;
        for (const prefix of prefixes) {
            // ":" is not a custom chat prefix: a message that starts with it
            // stays normal chat.
            if (prefix === ':') continue;
            if (message.toLowerCase().startsWith(prefix.toLowerCase())) {
                if (!found || prefix.length > found.length) found = prefix;
            }
        }
        return found;
    }

    // "hey vojta_b <question>" in chat is how a player talks to the bot by
    // name, so it becomes the ai command. Returns null for anything else.
    addressBody(message) {
        const match = /^\s*hey[\s,]+vojta_b\b[\s,:;.!?~-]*/i.exec(String(message ?? ''));
        if (!match) return null;
        const rest = String(message).slice(match[0].length).trim();
        // A bare greeting still gets an answer; with nothing to say, the model
        // is simply told hello rather than handed an empty prompt.
        return rest ? `ai ${rest}` : 'ai hello';
    }

    // `raw` takes the message as the command already, with no bot prefix to
    // strip (Discord's /sudo). `sink` sees every reply as it goes out, so a
    // caller outside the game can keep the output; the player is still answered
    // unless `quiet` is set, which sends the reply only to the sink (how the ai
    // command collects information without filling the player's chat).
    async dispatch({
        bot, parsed, verified = true, real = true, trustedClicker = false, raw = false, sink = null, quiet = false
    }) {
        // Relayed text from netmsg, serverchat, chatlink, Discord and similar
        // features is marked plain: it is shown, never run as a command.
        if (parsed?.plain === true) return false;

        // A player with the nobody role cannot use the bot at all: no hooks,
        // no prefix or name-addressed commands, no token checks, no sounds,
        // and no output of any kind.
        const checkName = parsed?.seenName || parsed?.username;
        const checkBare = checkName ? cleanName(checkName) || checkName : checkName;
        const checkUuid = parsed?.uuid
            ?? (typeof bot?.uuidFor === 'function' && checkBare ? bot.uuidFor(checkBare) : null);
        const checkAccount = typeof bot?.accountFor === 'function' && checkBare
            ? bot.accountFor(checkBare, checkUuid)
            : null;
        const checkIps = knownIpsFor(bot, checkAccount || checkBare);
        if (checkBare && checkAccount && checkAccount.toLowerCase() !== String(checkBare).toLowerCase()) {
            for (const ip of knownIpsFor(bot, checkBare)) {
                if (!checkIps.includes(ip)) checkIps.push(ip);
            }
        }
        if ((parsed?.username || parsed?.uuid) && typeof this.permissions?.levelFor === 'function') {
            if (
                this.permissions.levelFor({
                    name: checkAccount || checkBare,
                    seenName: checkBare,
                    uuid: checkUuid,
                    ips: checkIps
                }) === LEVEL.NOBODY
                || (checkBare && checkAccount && checkAccount.toLowerCase() !== String(checkBare).toLowerCase()
                    && this.permissions.levelFor({
                        name: checkBare,
                        seenName: checkBare,
                        uuid: checkUuid,
                        ips: checkIps
                    }) === LEVEL.NOBODY)
            ) {
                return false;
            }
        }

        // Addressed by name, the line is rewritten as the typed command, so the
        // rank check, signing rules and replies below are exactly the same as
        // for `ai` itself. In-game command prefixes being off still turns it off.
        if (!raw && this.config.bot?.inGamePrefixes !== false) {
            const addressed = this.addressBody(parsed.message);
            if (addressed !== null) {
                const prefixes = (this.config.bot?.prefixes || []).filter(prefix => prefix !== ':');
                parsed = { ...parsed, message: `${prefixes[0] || ''}${addressed}` };
            }
        }

        // Lines that can never be a command can still be a game input (hangman's
        // single capital letter). The hook decides; a line it takes is done.
        if (!raw && !quiet && this.chatHooks.length) {
            for (const hook of this.chatHooks) {
                try {
                    if (await hook({ bot, parsed, raw, quiet })) return true;
                } catch (error) {
                    this.logger?.debug?.(`chat hook failed: ${error?.message || error}`);
                }
            }
        }

        const prefix = raw ? '' : this.matchPrefix(parsed.message);
        if (prefix === null) return false;

        const text = String(parsed.message ?? '');
        const body = (raw ? text : text.slice(prefix.length)).trim();
        if (!body) return false;

        // Chat decoration puts the rank in front of the name ("[OP] a"), and a
        // name like that is neither a reply target nor a lookup key. The name on
        // the line is the last word, without the tag or the nick prefix.
        if (parsed.username) {
            const bare = cleanName(parsed.username);
            if (bare && bare !== parsed.username) parsed = { ...parsed, username: bare };
        }

        // A reply has to be addressed to a name the server can select. Extras'
        // `/username` rewrites the game profile, and the name it shows stops
        // being a player name (tellraw to it answers "player not found") while
        // the account behind the uuid still is. Presence stays keyed by the seen
        // name, because that is what the tab list carries.
        if (!raw && parsed.username && typeof bot.accountFor === 'function') {
            const seen = parsed.seenName || parsed.username;
            const account = bot.accountFor(seen, parsed.uuid);
            if (account && account.toLowerCase() !== String(seen).toLowerCase()) {
                parsed = { ...parsed, username: account, seenName: seen };
            }
        }

        const [label, ...argv] = body.split(/\s+/);
        const command = this.find(label);
        // Public commands speak to the whole server; trusted and up speak only to
        // the player who asked. A command with no resolved entry (unknown) is
        // treated as private, the way an error already is. Config can turn the
        // broadcast off, or route it through Kaboom's /bcmm (MiniMessage).
        const chatConfig = this.config.chat || {};
        const broadcast = chatConfig.broadcastPublic !== false &&
            command !== null && command.level === LEVEL.PUBLIC;
        const replyTarget = broadcast ? '@a' : (parsed.username || '@a');
        // A direct reply goes to the player's uuid, never to a name: a name can
        // be a nick or a renamed profile and then reaches nobody.
        const selfUuid = parsed.uuid
            || (typeof bot.uuidFor === 'function' && parsed.username ? bot.uuidFor(parsed.username) : null);
        const replyUuid = broadcast ? null : selfUuid;
        // The same selector for commands that act on the player's own entity:
        // `data get entity <name>` fails for a nick, a uuid never does.
        const version = bot?.client?.version || this.config.minecraft?.version || null;
        const selfSelector = selfUuid && tellraw.uuidSupported(version)
            ? tellraw.uuidSelector(selfUuid)
            : (parsed.username || '@p');

        const reply = text => {
            if (typeof sink === 'function') {
                try { sink(text); } catch { /* a bad sink is not the command's problem */ }
            }
            if (quiet) return null;
            // Public commands go to everyone, so they go through Extras'
            // /bcmm (MiniMessage) instead of /tellraw. Private replies keep
            // /tellraw, which can target one player.
            //
            // Extras sends one message per /bcmm call, so the whole reply goes
            // in one call. Splitting it into several calls put every part of
            // the reply on its own chat line.
            if (broadcast) {
                let component = toComponent(text);
                if (bot.clickTokens?.transform) {
                    // A broadcast is seen by everyone, so the button is not
                    // pinned to the player who ran the command: any player who
                    // clicks it runs the action as themselves.
                    component = bot.clickTokens.transform(component, command?.name || label);
                }
                const message = tellraw.flatten(component)
                    .map(part => minimessage.fromComponent(part))
                    .join('');
                try { bot.chat(`/bcmm ${message}`); } catch (error) {
                    this.logger?.debug?.(`bcmm failed: ${error?.message || error}`);
                }
                return true;
            }
            return this.reply(bot, parsed.username, text, command?.name || label, parsed.seenName, replyTarget, replyUuid);
        };

        // A sound for the player who asked, and only them, even when the text of
        // a public command went to everyone. It is a server command, so it never
        // becomes bot chat.
        const play = kind => {
            if (quiet) return;
            if (typeof bot.playSound !== 'function') return;
            try { bot.playSound(kind, parsed.username); } catch { /* a sound is never fatal */ }
        };

        if (!command) {
            play('unknown');
            reply(`Unknown command "${label}". Try ${prefix}help`);
            return true;
        }

        // A name is only worth as much as the packet that carried it. System
        // chat can be printed by anyone ( /sudo, a plugin, a rank prefix ), so a
        // stored rank only counts for signed player chat - unless the server
        // never signs anything, which free-op and offline-mode servers do not.
        // "auto" trusts unsigned text until the first signed packet proves the
        // server is able to sign; on servers without signing that never happens
        // and ranks keep working.
        const trustSetting = this.config.chat?.trustUnsigned ?? 'auto';
        const trustUnsigned = trustSetting === 'auto'
            ? !bot.signedChatSeen
            : trustSetting === true;
        // A click token was handed to one player and only answers for them, so
        // the name on its echo line is as good as signed chat: the player keeps
        // their own rank and cannot borrow anyone else's.
        const trustedName = verified || trustUnsigned || trustedClicker;

        // A rank is only used for a real chat packet: player_chat, or the old
        // chat packet on servers that predate it. A custom chat plugin prints its
        // lines through tellraw, which is free-form text anyone can shape, so a
        // command that arrives that way runs as public - it still runs, it just
        // does not carry a rank it could have borrowed from someone else's name.
        // The same goes for a vanished player: they are online by selector only,
        // so nothing they send can be taken as coming from a listed account.
        // The tab list keys players by the name it shows, which is the nick, so
        // presence is looked up by the seen name even when the real name is used
        // for everything else.
        // Presence is keyed by the name the tab list shows. A nick or a
        // renamed profile is not that name, so the account name (the one the
        // tab list carries) is tried as well before calling the player vanished.
        const seenKey = String(parsed.seenName || parsed.username || '').toLowerCase();
        const accountKey = String(parsed.username || '').toLowerCase();
        // A profile rename moves the tab-list entry to a new name that neither
        // the seen name nor the account name is, so the uuid is the only stable
        // key for finding who is actually online.
        const onlineName = typeof bot.onlineNameForUUID === 'function'
            ? bot.onlineNameForUUID(parsed.uuid || parsed.seenName || parsed.username)
            : null;
        const onlineKey = onlineName ? String(onlineName).toLowerCase() : null;
        const presence = bot.online?.get(seenKey)
            || (accountKey && accountKey !== seenKey ? bot.online?.get(accountKey) : undefined)
            || (onlineKey ? bot.online?.get(onlineKey) : undefined);
        const listedHit = bot.listed?.has(seenKey)
            || (accountKey && accountKey !== seenKey ? bot.listed?.has(accountKey) : false)
            || (onlineKey ? bot.listed?.has(onlineKey) : false);
        // The tab list is the only list the server keeps for itself. A player the
        // list does not carry is vanished - or already gone - so a line with
        // their name on it cannot be taken as coming from a listed account, and
        // their rank is never used. That holds whatever shape the packet had.
        // A server that hides the tab list sends no entries at all, and then the
        // list is no evidence either way; only a list with someone on it counts.
        const tracksList = bot.listed instanceof Set && bot.listed.size > 0;
        const vanished = presence?.vanished === true || (tracksList && !listedHit);
        const rankUsable = !vanished && (trustedClicker || (real !== false && (verified || trustUnsigned)));

        // Custom chat can arrive without a uuid. The tab list still knows who
        // the name belongs to, so the rank follows the account through a rename
        // even then.
        const rankUuid = parsed.uuid
            ?? (typeof bot.uuidFor === 'function'
                ? bot.uuidFor(parsed.seenName || parsed.username)
                : null);

        // The name in front of the chat line is the one the player shows, and
        // Extras' `/username` can make it any name at all. A rank is looked up
        // under the account behind the uuid, never under the name a player chose
        // to show: otherwise a rename would borrow the rank of the name it
        // copied. The account name is the fallback when the uuid is unknown.
        const accountName = rankUsable && typeof bot.accountFor === 'function'
            ? bot.accountFor(parsed.username, rankUuid)
            : null;
        const rankName = accountName || parsed.username;

        let level = rankUsable
            ? this.permissions.levelFor({
                name: rankName,
                seenName: parsed.seenName || parsed.username,
                uuid: rankUuid,
                ips: knownIpsFor(bot, rankName)
            })
            : LEVEL.PUBLIC;

        // Why a rank was or was not used is the one thing worth a line in the
        // log: it is what a player reporting "my command did nothing" needs.
        this.logger?.debug?.(`${command.name} from ${parsed.username || 'unknown'} as ${levelName(level)}` +
            (vanished ? ' (vanished: not in the tab list)' : '') +
            (real === false ? ' (not player chat)' : ''));

        let args = argv;

        // Privileged commands need a token derived from a secret key: it is the
        // one thing a spoofer cannot produce, and it expires within seconds.
        if (command.level > level) {
            const granted = this.tokens ? this.tokens.verify(args[0]) : null;
            if (granted === null) {
                const why = vanished
                    ? ' (you are vanished, so your rank is not used)'
                    : real === false
                        ? ' (this is not a chat message, so your rank is not used)'
                        : '';
                play('failed');
                reply(`${command.name} needs a ${levelName(command.level)} token: ${prefix}${command.name} <token> ...${why}`);
                return true;
            }
            if (granted < command.level) {
                play('failed');
                reply(`That token is ${levelName(granted)}; ${command.name} needs ${levelName(command.level)}.`);
                return true;
            }
            args = args.slice(1);
            level = granted;
        }

        const ctx = {
            bot,
            bots: this.manager?.bots || new Map([[bot.id, bot]]),
            client: bot.client,
            config: this.config,
            store: this.store,
            permissions: this.permissions,
            tokens: this.tokens,
            authSecrets: this.authSecrets,
            logger: bot.log,
            username: parsed.username,
            // The account name behind the seen name, when they differ (a nick,
            // or a profile renamed with Extras' `/username`).
            account: accountName || parsed.username,
            // Display name -> the name its uuid joined under. No server command.
            resolveName: async name => {
                const real = typeof bot.accountFor === 'function' ? bot.accountFor(name) : name;
                return real || name;
            },
            uuid: selfUuid,
            // The player who asked, as a selector: names break with a nick.
            self: selfSelector,
            verified,
            trustedName,
            level,
            levelName: levelName(level),
            args,
            argString: args.join(' '),
            prefix,
            reply,
            // Show a command's help instead of a bare 'Usage: ...' line when an
            // argument is missing or wrong.
            help: (name) => {
                const command = this.find(name || command?.name);
                if (!command) {
                    reply(`No command "${name}".`);
                    return;
                }
                if (command.level > ctx.level) {
                    reply(`${command.name} needs ${levelName(command.level)}; you are ${ctx.levelName}.`);
                    return;
                }
                const usage = `${prefix}${command.usage || command.name}`;
                const parts = [
                    { text: usage, color: 'aqua', click: { action: 'suggest_command', value: `${prefix}${command.name}`, noToken: true }, hover: { text: 'Click to suggest this command' } },
                    { text: ' — ', color: 'dark_gray' },
                    { text: command.description || 'no description', color: 'gray' },
                    { text: ` [${levelName(command.level)}]`, color: { public: 'gray', trusted: 'green', admin: 'red', owner: 'light_purple' }[levelName(command.level)] || 'gray' }
                ];
                if (command.aliases?.length) {
                    parts.push({ text: `\naliases: ${command.aliases.map(alias => `${prefix}${alias}`).join(', ')}`, color: 'dark_gray' });
                }
                const details = typeof command.hover === 'function' ? command.hover() : command.hover;
                if (details) {
                    parts.push({ text: `\n${String(details).split('\n').map(line => `  ${line}`).join('\n')}`, color: 'dark_gray' });
                }
                reply(parts);
            },
            // A button that runs `action(clicker)` when clicked, even though the
            // bot prefix is not a server command. Null when no tokens exist.
            clickToken: (source, action) => (bot.clickTokens ? bot.clickTokens.register(source, action) : null),
            // Both are private tellraw to the player who asked.
            replyPrivate: reply,
            // Commands are run through the core command blocks when it is up,
            // so they do not appear as bot chat. Chat is the bootstrap path.
            run: commandText => this.runCommand(bot, commandText)
        };

        try {
            await command.execute(ctx);
            play('success');
        } catch (error) {
            const reason = error?.stack || error?.message || String(error);
            this.logger.error(`command ${command.name} failed: ${reason}`);
            play('failed');
            reply(`Command failed: ${reason}`);
        }
        return true;
    }

    // Replies are sent as tellraw so they are private and do not depend on chat
    // formatting, and they go through the core like every other command. Text
    // may be a plain string or a tellraw component (an object or an array of
    // parts), which is how commands add colour and click events.
    reply(bot, username, text, source = 'reply', seenName = null, target = null, uuid = null) {
        let component = toComponent(text);

        // Every suggestion becomes a working button, the way the reference does
        // it: clicking runs the command as the player, through a click token that
        // only works for the player this reply is addressed to.
        if (bot.clickTokens?.transform) {
            // The server's echo line uses the player's real account name even
            // when they are nicked, so the token must be pinned to that name.
            component = bot.clickTokens.transform(component, source, { player: username });
        }

        const version = bot?.client?.version || this.config.minecraft?.version || null;
        const address = uuid && tellraw.uuidSupported(version)
            ? tellraw.uuidSelector(uuid)
            : (target || username || '@a');
        // The core takes the whole reply, however long it is: a command block
        // has no chat line limit. Chat is only the way out when the core is not
        // up yet, and then a long message goes as several whole commands, never
        // as one command cut in the middle of its JSON.
        const whole = tellraw.command(address, component, version);
        if (typeof bot?.chat === 'function' && bot.chat(whole)) return true;
        if (typeof bot?.sendChat !== 'function') return false;
        for (const command of tellraw.commands(address, component, version)) bot.sendChat(command);
        return true;
    }

    // Runs a server command. Bot.chat decides whether it goes through a core
    // command block or out as chat.
    runCommand(bot, commandText) {
        const text = String(commandText ?? '').trim().replace(/^\//, '');
        if (!text) return false;
        return bot.chat(`/${text}`);
    }

    // Commands a rank may run.
    listFor(level) {
        return this.listAll().filter(command => command.level <= level);
    }

    // Every loaded command, for a help listing that does not hide anything.
    listAll() {
        return [...this.commands.values()].sort((a, b) => a.name.localeCompare(b.name));
    }
}

function knownIpsFor(bot, name) {
    if (!name || !bot?.ipLookup) return [];
    const ips = [];
    if (typeof bot.ipLookup.ipFor === 'function') {
        const current = bot.ipLookup.ipFor(name);
        if (current) ips.push(current);
    }
    if (typeof bot.ipLookup.historyFor === 'function') {
        for (const row of bot.ipLookup.historyFor(name) || []) {
            if (row?.ip && !ips.includes(row.ip)) ips.push(row.ip);
        }
    }
    return ips;
}

function toComponent(text) {
    if (typeof text === 'string') {
        // "&a" colour codes become real components; plain text stays plain.
        return tellraw.colorize(text) || { text };
    }
    if (text === null || text === undefined) return { text: '' };
    return text;
}

module.exports = { CommandRegistry, LEVEL };
