'use strict';

// Keeps the bot in a usable state on free-op servers: it asks for op when it has
// none, stays in creative, keeps command spy and vanish on, and undoes a mute.
// Ported from the reference bot's selfcare plugin, told apart by what it can
// actually observe here: packets arrive through the Bot, and commands go through
// the core when it is up.

const { protocolForVersion, supportsChangeGamemode, CHANGE_GAMEMODE_MIN_PROTOCOL } = require('./minecraft/gamemode');

const RETRY_MS = 700;
const TICK_MS = 1500;
// Asking for op is a request, not a guarantee: a server can refuse it forever.
// Every ask backs off, and after this many it stops for the rest of the
// connection instead of writing the same command into chat every few seconds.
const OP_RETRY_START_MS = 5000;
const OP_RETRY_CAP_MS = 60000;
const OP_MAX_TRIES = 8;
// Creative is only asked for when the server says the bot is in another mode:
// a gamemode the server never names is left alone rather than probed, because a
// probe lands in the console of everyone with permission to see it.
const CREATIVE_RETRY_START_MS = 2000;
const CREATIVE_RETRY_CAP_MS = 60000;
const CREATIVE_MAX_TRIES = 8;
// Two packets in the same tick cannot produce two commands: an ask that is
// forced by a packet still has to clear this.
const MIN_ASK_GAP_MS = 1000;
// Vanish is a plugin command: a server without it never confirms, so the ask
// backs off and then stops instead of firing every tick.
const VANISH_RETRY_START_MS = 5000;
const VANISH_RETRY_CAP_MS = 60000;
const VANISH_MAX_TRIES = 5;

// Both the vanilla wording and the plugin wordings the reference listens for.
const MUTED_LINES = [
    'you have been muted!',
    'your voice has been silenced!'
];
const UNMUTED_LINES = [
    'you have been muted for now.',
    'you can now talk again.'
];

// The gamemode is a number up to 1.21, a name in the world state from 26.1 on.
const GAMEMODES = { survival: 0, creative: 1, adventure: 2, spectator: 3 };

// 1.21.11 renamed the gamerules to snake_case; 1.21.10 and older use camelCase.
const GAMERULES_MODERN = [
    'gamerule command_block_output false',
    'gamerule send_command_feedback true',
    'gamerule max_command_sequence_length 2147483647',
    'gamerule max_command_forks 2147483647',
    'gamerule max_block_modifications 2147483647'
];
const GAMERULES_LEGACY = [
    'gamerule commandBlockOutput false',
    'gamerule sendCommandFeedback true',
    'gamerule maxCommandChainLength 2147483647',
    'gamerule maxCommandForkCount 2147483647',
    'gamerule commandModificationBlockLimit 2147483647'
];

function versionAtLeast(version, major, minor, patch) {
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version ?? ''));
    if (!match) return false;
    const parts = [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
    const want = [major, minor, patch];
    for (let i = 0; i < 3; i += 1) {
        if (parts[i] !== want[i]) return parts[i] > want[i];
    }
    return true;
}

function gamerulesFor(version) {
    return versionAtLeast(version, 1, 21, 11) ? GAMERULES_MODERN : GAMERULES_LEGACY;
}

// The world the bot is in, from a login or respawn packet. Modern versions put it
// in the world state; older ones carry the name beside it.
const ELSEWHERE = /minecraft:(the_end|the_nether)$/;
// The spawn world keeps the bot away from the main world until it asks to move.
const SPAWN_WORLD = /(?:^|[:/_.-])spawn(?:$|[:/_.-])/i;
const DEFAULT_WORLD = { x: 0, y: 100, z: 0 };

function dimensionOf(packet) {
    if (!packet) return null;
    const state = packet.worldState && typeof packet.worldState === 'object'
        ? packet.worldState
        : packet;
    const named = state.name ?? state.dimensionName ?? state.dimension;
    if (typeof named !== 'string' || !named) return null;
    return named.includes(':') ? named : `minecraft:${named}`;
}

// The gamemode a login or game-state packet carries, as the number the rest of
// the bot compares against, or null when the packet says nothing about it.
function gamemodeOf(packet) {
    if (!packet) return null;
    const named = packet.worldState?.gamemode
        ?? packet.worldState?.gameMode
        ?? packet.gameMode
        ?? packet.gamemode;
    if (typeof named === 'string') {
        const mode = GAMEMODES[named.toLowerCase()];
        return Number.isFinite(mode) ? mode : null;
    }
    const mode = Number(named);
    return Number.isFinite(mode) ? mode : null;
}

class SelfCare {
    constructor({ bot, config = {}, logger }) {
        this.bot = bot;
        this.config = config;
        this.log = logger;

        this.enabled = config.enabled !== false;
        this.creative = config.creative !== false;
        this.commandSpy = config.commandSpy !== false;
        this.vanish = config.vanish !== false;
        this.unmute = config.unmute !== false;

        this.opLevel = 0;
        this.gamemode = null;
        this.muted = false;
        this.spyOn = false;
        this.vanished = false;
        this.ready = false;
        // Where the bot is and where it last stood in the overworld: a teleport
        // into the end leaves it with no way back on its own.
        this.dimension = null;
        this.lastOverworld = null;
        this.rescueTries = 0;
        this.recoverWorld = config.recoverWorld !== false;

        this.opRequested = false;
        this.creativeRequested = false;
        this.spyRequested = false;
        this.vanishRequested = false;
        this.gamerulesSent = false;
        this.vanishTries = 0;
        this.vanishGaveUp = false;
        this.vanishNextAt = 0;
        this.worldRequested = false;
        this.unmuteRequested = false;
        // Last time creative was asked for while the gamemode was unknown.
        this.lastCreativeAt = 0;
        this.lastOpAt = 0;
        // How many times a missing op or creative has been asked for on this
        // connection, and whether the cap has already been logged.
        this.opTries = 0;
        this.creativeTries = 0;
        this.opGaveUp = false;
        this.creativeGaveUp = false;
        // A deop seen on this connection: the standing core is no longer proof
        // that the account still has op, so the ask goes out again.
        this.deopped = false;
        this.gamemodeFallbackWarned = false;

        this.timer = null;
        this.timers = new Set();

        this.onReady = this.onReady.bind(this);
        this.onDisconnect = this.onDisconnect.bind(this);
        this.onMessage = this.onMessage.bind(this);

        bot.on('ready', this.onReady);
        bot.on('disconnect', this.onDisconnect);
        bot.on('chat', this.onMessage);

        this.timer = setInterval(() => this.tick(), TICK_MS);
        this.timer.unref?.();
    }

    // setTimeout that cannot outlive destroy(), so a reconnect storm does not
    // build up a pile of pending retries.
    later(fn, ms) {
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (this.ready) fn();
        }, ms);
        timer.unref?.();
        this.timers.add(timer);
        return timer;
    }

    get name() {
        return this.bot.server?.username || null;
    }

    get uuid() {
        return this.bot.client?.uuid || null;
    }

    // Commands go through a core block when it is ready (no chat line), and fall
    // back to a normal slash command before that.
    run(command) {
        const text = String(command ?? '').replace(/^\//, '').trim();
        if (!text) return false;

        if (this.bot.core?.ready) {
            const cell = this.bot.core.run(text);
            if (cell) return true;
        }

        if (!this.chatCommands) return false;
        return typeof this.bot.sendChat === 'function' ? this.bot.sendChat(`/${text}`) : false;
    }

    // Op and the gamemode go as a chat line, the way a player asks for them. A
    // missing op is what makes every core write fail, so these two never wait
    // for the core.
    runChat(command) {
        const text = String(command ?? '').replace(/^\//, '').trim();
        if (!text) return false;
        if (!this.chatCommands) return false;
        return typeof this.bot.sendChat === 'function' ? this.bot.sendChat(`/${text}`) : false;
    }

    // Whether a command may be sent as a chat line. On by default: the settings
    // passed in win, then the live config.
    get chatCommands() {
        if (this.config && typeof this.config.chatCommands === 'boolean') return this.config.chatCommands;
        return this.bot?.config?.selfCare?.chatCommands !== false;
    }

    // How creative is asked for: the change_gamemode packet by default, or the
    // gamemode chat command when the config says so.
    get gamemodeMode() {
        if (this.config && typeof this.config.gamemode === 'string') {
            return this.config.gamemode === 'command' ? 'command' : 'packet';
        }
        return this.bot?.config?.selfCare?.gamemode === 'command' ? 'command' : 'packet';
    }

    // What the server speaks. ViaVersion's answer for this bot is the most
    // direct source; the client version and config are the fallbacks the rest
    // of the bot uses.
    serverVersion() {
        const known = this.name ? this.bot.versions?.versionFor?.(this.name) : null;
        return known?.server
            || known?.version
            || this.bot.client?.version
            || this.bot.server?.version
            || this.bot.config?.minecraft?.version
            || null;
    }

    serverProtocol() {
        return protocolForVersion(this.serverVersion());
    }

    // A reason the packet cannot be used, or null when it can.
    gamemodePacketBlocked() {
        const protocol = this.serverProtocol();
        if (!supportsChangeGamemode(protocol)) {
            return `server protocol ${protocol ?? 'unknown'} is below ${CHANGE_GAMEMODE_MIN_PROTOCOL}`;
        }
        if (typeof this.bot?.write !== 'function') return 'the bot cannot write packets';
        if (typeof this.bot?.supportsPacket === 'function' && !this.bot.supportsPacket('change_gamemode')) {
            return 'this client version has no change_gamemode packet';
        }
        return null;
    }

    warnGamemodeFallback(reason) {
        if (this.gamemodeFallbackWarned) return;
        this.gamemodeFallbackWarned = true;
        this.log?.warn?.(`cannot ask for creative with a packet (${reason}); using the gamemode command instead`);
    }

    // Ask for creative with the packet on 1.21.6 and newer, and with the chat
    // command when the config says so, the server is older, or the packet cannot
    // be sent. The fallback is logged once for the bot.
    sendCreative() {
        if (this.gamemodeMode === 'packet') {
            let reason = this.gamemodePacketBlocked();
            if (!reason) {
                let sent = false;
                try {
                    sent = this.bot.write('change_gamemode', { mode: GAMEMODES.creative });
                } catch (error) {
                    reason = error.message;
                }
                if (sent !== false && !reason) return true;
                if (!reason) reason = 'the change_gamemode packet was not sent';
            }
            this.warnGamemodeFallback(reason);
        }
        return this.runChat('gamemode creative');
    }

    // Gamerules go into the core, never chat: the whole point is to make the
    // core's commands work, so they wait for it and run once per connection.
    ensureGamerules() {
        if (!this.ready || !this.enabled || this.gamerulesSent) return false;
        if (!this.bot.core?.ready) return false;
        this.gamerulesSent = true;
        for (const command of gamerulesFor(this.serverVersion())) {
            this.bot.core.run(command);
        }
        return true;
    }

    // Commands that need the core: vanish and spy must not appear as chat lines.
    runWithCore(command, attempts = 10) {
        const text = String(command ?? '').replace(/^\//, '').trim();
        if (!text) return Promise.resolve(false);

        return new Promise(resolve => {
            let left = attempts;
            const attempt = () => {
                if (!this.ready) return resolve(false);
                if (left <= 0) return resolve(false);
                left -= 1;

                if (this.bot.core?.ready) {
                    const cell = this.bot.core.run(text);
                    if (cell) return resolve(true);
                }

                setTimeout(attempt, 500).unref?.();
            };
            attempt();
        });
    }

    // --- op and gamemode ----------------------------------------------------

    onEntityStatus(packet) {
        if (!packet || typeof packet.entityStatus !== 'number') return;
        const status = Number(packet.entityStatus);
        if (status < 24 || status > 28) return;

        // Only the bot's own entity counts. Without an id of our own nothing can
        // be attributed, and another player's op change must never be read as
        // ours: that turns their deop into an `op` ask of ours.
        const myId = this.bot.entityId ?? this.bot.client?.entityId;
        if (myId == null || Number(packet.entityId) !== Number(myId)) return;

        const level = status - 24;
        if (level === 0) {
            this.opLevel = 0;
            this.deopped = true;
            // A real deop is fresh evidence: the ask budget starts over.
            this.opRequested = false;
            this.opTries = 0;
            this.opGaveUp = false;
            this.lastOpAt = 0;
            this.askOp({ immediate: true });
            return;
        }

        this.opLevel = level;
        this.deopped = false;
        this.opRequested = false;
        this.opTries = 0;
        this.opGaveUp = false;
        if (this.ready && this.gamemode !== null && this.gamemode !== 1) {
            this.creativeTries = 0;
            this.creativeGaveUp = false;
            this.lastCreativeAt = 0;
            this.ensureCreative({ immediate: true });
        }
    }

    // A core that is standing means a `setblock` was accepted, which the server
    // only does for an op: the account is op even when the server never sends an
    // entity status to say so. Asking again on every tick is what turns a wrong
    // guess into a wall of `op` in the console. A deop takes that proof away:
    // the core may still stand, but the account no longer has the rights that
    // put it there.
    hasOp() {
        if (this.opLevel > 0) return true;
        return !this.deopped && Boolean(this.bot.core?.ready);
    }

    retryDelay(tries, start, cap) {
        const step = Math.max(0, tries - 1);
        return Math.min(start * 2 ** step, cap);
    }

    askOp({ immediate = false } = {}) {
        if (!this.ready) return;
        if (this.hasOp()) {
            if (this.opLevel === 0) this.opLevel = 1;
            return;
        }
        if (!immediate && this.opRequested) return;

        if (this.opTries >= OP_MAX_TRIES) {
            if (!this.opGaveUp) {
                this.opGaveUp = true;
                this.log.info(`still no op after ${this.opTries} asks; not asking again on this connection`);
            }
            return;
        }
        if (Date.now() - this.lastOpAt < MIN_ASK_GAP_MS) return;

        this.opTries += 1;
        this.opRequested = true;
        this.lastOpAt = Date.now();
        if (this.opTries === 1) this.log.info('no op: asking for it');
        this.runChat('op @s[type=player]');

        const delay = this.retryDelay(this.opTries, OP_RETRY_START_MS, OP_RETRY_CAP_MS);
        this.later(() => {
            this.opRequested = false;
            if (this.ready && !this.hasOp() && this.opTries < OP_MAX_TRIES) this.askOp();
        }, delay);
    }

    ensureCreative({ immediate = false } = {}) {
        if (!this.ready || !this.creative) return;
        if (this.gamemode === 1) {
            this.creativeRequested = false;
            this.creativeTries = 0;
            this.creativeGaveUp = false;
            return;
        }
        if (!immediate && this.creativeRequested) return;

        if (!this.hasOp()) {
            if (!this.opRequested) this.askOp({ immediate });
            return;
        }

        // No gamemode from the server means no ask. The bot may already be in
        // creative; repeating the command proves nothing and lands in the
        // console of everyone with permission to see it. Only a mode the server
        // actually reports as something else is answered.
        if (this.gamemode === null) return;

        if (this.creativeTries >= CREATIVE_MAX_TRIES) {
            if (!this.creativeGaveUp) {
                this.creativeGaveUp = true;
                this.log.info(
                    `creative still not confirmed after ${this.creativeTries} asks; ` +
                    'not asking again on this connection'
                );
            }
            return;
        }
        if (Date.now() - this.lastCreativeAt < MIN_ASK_GAP_MS) return;

        const wait = this.retryDelay(this.creativeTries + 1, CREATIVE_RETRY_START_MS, CREATIVE_RETRY_CAP_MS);
        if (!immediate && this.lastCreativeAt && Date.now() - this.lastCreativeAt < wait) return;

        this.creativeTries += 1;
        this.lastCreativeAt = Date.now();
        this.creativeRequested = true;
        this.sendCreative();

        this.later(() => {
            this.creativeRequested = false;
            if (this.ready && this.gamemode !== 1 && this.creativeTries < CREATIVE_MAX_TRIES) {
                this.ensureCreative();
            }
        }, RETRY_MS);
    }

    // --- spy, vanish, mute --------------------------------------------------

    enableSpy() {
        if (!this.ready || !this.commandSpy || this.spyOn || this.spyRequested) return;
        const uuid = this.uuid;
        if (!uuid) return;

        this.spyRequested = true;
        this.runWithCore(`c ${uuid} on`).then(ok => {
            this.spyRequested = false;
            if (!ok && this.ready && !this.spyOn) this.later(() => this.enableSpy(), RETRY_MS);
        });
    }

    ensureVanish() {
        if (!this.ready || !this.vanish || this.vanished || this.vanishRequested) return;

        if (this.vanishTries >= VANISH_MAX_TRIES) {
            if (!this.vanishGaveUp) {
                this.vanishGaveUp = true;
                this.log.info(`vanish was not confirmed after ${this.vanishTries} asks; ` +
                    'not asking again on this connection');
            }
            return;
        }
        if (Date.now() < (this.vanishNextAt || 0)) return;

        const name = this.name;
        if (!name) return;

        this.vanishTries += 1;
        this.vanishNextAt = Date.now() +
            this.retryDelay(this.vanishTries, VANISH_RETRY_START_MS, VANISH_RETRY_CAP_MS);
        this.vanishRequested = true;
        this.runWithCore(`vanish ${name} enable`).then(ok => {
            this.vanishRequested = false;
            if (!ok && this.ready && !this.vanished) this.later(() => this.ensureVanish(), RETRY_MS);
        });
    }

    unmuteMe() {
        if (!this.ready || !this.unmute || !this.muted || this.unmuteRequested) return;
        const uuid = this.uuid;
        if (!uuid) return;

        this.unmuteRequested = true;
        this.runWithCore(`mute ${uuid} 0s`).then(ok => {
            this.unmuteRequested = false;
            if (ok) {
                this.muted = false;
                return;
            }
            if (this.ready && this.muted) this.later(() => this.unmuteMe(), RETRY_MS * 2);
        });
    }

    // --- lifecycle ---------------------------------------------------------

    onReady() {
        this.opLevel = 0;
        // The gamemode is not reset here: the login, respawn and abilities packets
        // of a join arrive before `ready`, and wiping it would throw away what the
        // server just said and start asking for creative it already granted.
        this.muted = false;
        this.spyOn = false;
        this.vanished = false;
        this.opRequested = false;
        this.creativeRequested = false;
        this.spyRequested = false;
        this.vanishRequested = false;
        this.gamerulesSent = false;
        this.unmuteRequested = false;
        this.lastCreativeAt = 0;
        this.lastOpAt = 0;
        this.opTries = 0;
        this.creativeTries = 0;
        this.opGaveUp = false;
        this.creativeGaveUp = false;
        this.deopped = false;
        this.vanishTries = 0;
        this.vanishGaveUp = false;
        this.vanishNextAt = 0;
        this.rescueTries = 0;
        this.ready = true;

        if (!this.enabled) return;

        setTimeout(() => {
            if (!this.ready) return;
            this.enableSpy();
            this.askOp();
            this.ensureGamerules();
            this.ensureVanish();
            this.leaveSpawn();
        }, 1500).unref?.();
    }

    onDisconnect() {
        this.ready = false;
        // Nothing about the last connection survives the next one.
        this.gamemode = null;
        this.opLevel = 0;
        this.deopped = false;
        this.gamerulesSent = false;
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
    }

    // The abilities packet carries the creative flag directly (0x08), which is
    // the one place a server tells the client what mode it is in without
    // repeating the word. It arrives on join, so reading it means the bot knows
    // it is creative and never has to ask.
    onAbilities(packet) {
        if (!packet || typeof packet.flags !== 'number') return;
        const creative = (packet.flags & 0x08) !== 0;
        if (creative) {
            this.gamemode = 1;
            this.creativeRequested = false;
            this.creativeTries = 0;
            this.creativeGaveUp = false;
            return;
        }
        // Not creative, and the mode behind it is not named: treat it as one more
        // report that is not creative, which asks once and then backs off.
        if (this.gamemode === null || this.gamemode === 1) {
            this.gamemode = 0;
            this.creativeRequested = false;
            if (this.ready) this.ensureCreative({ immediate: true });
        }
    }

    // The login packet is the first place the gamemode is known; without it the
    // bot would wait for a gamemode change that never comes. From protocol 26.1
    // (26.x servers) it is no longer a number beside the world: the player is
    // put in a world state that names the mode, `creative` rather than 1, and a
    // login packet that only looks for the old field leaves the gamemode unknown.
    onLoginPacket(packet) {
        this.noteDimension(dimensionOf(packet));
        const mode = gamemodeOf(packet);
        if (mode === null) return;
        this.gamemode = mode;
        this.creativeRequested = false;
    }

    // On the spawn world, ask the server to move to the main world as chat
    // lines, the way a player would. Once per visit to spawn.
    leaveSpawn() {
        if (!this.ready || !this.enabled) return false;
        if (!this.dimension || !SPAWN_WORLD.test(this.dimension)) return false;
        if (this.worldRequested) return false;
        this.worldRequested = true;
        const sent = this.runChat('world world');
        this.runChat('world minecraft:overworld');
        this.runChat('world 0');
        return sent;
    }

    // The position is worth keeping only while the bot is in the overworld: a
    // teleport to the end gives end coordinates, which are not where it belongs.
    notePosition(position) {
        if (!position || !Number.isFinite(position.x)) return;
        if (this.dimension && ELSEWHERE.test(this.dimension)) return;
        this.lastOverworld = { x: position.x, y: position.y, z: position.z };
    }

    // A teleport into the end (or the nether) is not a place the bot can leave on
    // its own, and its core does not exist there: it is brought back to the
    // overworld, where it last stood.
    noteDimension(name) {
        if (!name) return;
        const changed = name !== this.dimension;
        this.dimension = name;
        if (!changed) return;
        this.worldRequested = false;

        if (SPAWN_WORLD.test(name)) {
            this.leaveSpawn();
            return;
        }

        if (!ELSEWHERE.test(name)) {
            if (this.rescueTries) this.log?.info?.('back in the overworld');
            this.rescueTries = 0;
            return;
        }

        this.log?.info?.(`the bot is in ${name}; asking to be brought back to the overworld`);
        this.later(() => this.rescue(), 1500);
    }

    // `execute in the overworld` is the only way back from inside the end: a plain
    // tp would land at the same coordinates in the world the bot is already in.
    rescue() {
        if (!this.ready || !this.recoverWorld) return false;
        if (!this.dimension || !ELSEWHERE.test(this.dimension)) return false;

        const name = this.name;
        if (!name) return false;

        if (this.rescueTries >= 4) {
            this.log?.warn?.(`could not leave ${this.dimension}; the next join starts in the overworld`);
            return false;
        }

        this.rescueTries += 1;
        const at = this.lastOverworld || DEFAULT_WORLD;
        const x = Math.round(at.x);
        const y = Math.round(at.y);
        const z = Math.round(at.z);
        this.run(`execute in minecraft:overworld run tp ${name} ${x} ${y} ${z}`);
        this.later(() => this.rescue(), 3000);
        return true;
    }

    // The player list carries a gamemode per player, which is how newer servers
    // tell us ours when the login packet no longer does. From 26.1 the field is
    // a name (`creative`) rather than a number, so both are read.
    noteGamemode(gamemode) {
        const mode = typeof gamemode === 'string'
            ? GAMEMODES[gamemode.toLowerCase()]
            : Number(gamemode);
        if (!Number.isFinite(mode) || mode === this.gamemode) return;
        this.gamemode = mode;
        this.creativeRequested = false;
        this.creativeTries = 0;
        this.creativeGaveUp = false;
        this.lastCreativeAt = 0;
        if (this.ready && mode !== 1) this.ensureCreative({ immediate: true });
    }

    onGameStateChange(packet) {
        if (!packet || packet.reason !== 'change_game_mode') return;
        const mode = gamemodeOf(packet);
        if (mode === null) return;
        if (mode === this.gamemode) return;
        this.gamemode = mode;
        this.creativeRequested = false;
        this.creativeTries = 0;
        this.creativeGaveUp = false;
        this.lastCreativeAt = 0;
        if (this.gamemode !== 1) this.ensureCreative({ immediate: true });
    }

    onRespawn(packet) {
        this.noteDimension(dimensionOf(packet));
        const mode = gamemodeOf(packet);
        if (mode === null) return;
        this.gamemode = mode;
        this.creativeRequested = false;
        this.vanished = false;
        this.vanishRequested = false;
        this.ensureCreative({ immediate: true });
        if (this.vanish) this.later(() => this.ensureVanish(), 1000);
    }

    onMessage({ line } = {}) {
        if (typeof line !== 'string') return;
        const text = line.replace(/\x1b\[[0-9;]*m/g, '').trim().toLowerCase();
        if (!text) return;

        if (text === 'successfully enabled commandspy') {
            this.spyOn = true;
            this.spyRequested = false;
            return;
        }
        if (text === 'successfully disabled commandspy') {
            this.spyOn = false;
            this.spyRequested = false;
            this.later(() => this.enableSpy(), 100);
            return;
        }

        if (UNMUTED_LINES.includes(text)) {
            this.muted = false;
            this.unmuteRequested = false;
            return;
        }
        if (MUTED_LINES.includes(text) || text.includes('you have been muted for') ||
            text.includes('your voice has been silenced for')) {
            this.muted = true;
            this.unmuteRequested = false;
            this.mutedAt = Date.now();
            this.unmuteMe();
            return;
        }

        const name = (this.name || '').toLowerCase();
        if (!name) return;
        if (text.includes(`vanish for ${name}: enabled`)) {
            this.vanished = true;
            this.vanishRequested = false;
            return;
        }
        if (text.includes(`vanish for ${name}: disabled`)) {
            this.vanished = false;
            this.vanishRequested = false;
            this.later(() => this.ensureVanish(), 100);
        }
    }

    // The `config` command changes these while the bot runs. A switch has to
    // take effect now: the tick below reads the flags on every pass, and
    // turning self care off stops the timer instead of leaving a quiet loop.
    applyConfig(config = {}) {
        if (!config || typeof config !== 'object') return false;
        this.config = config;
        this.enabled = config.enabled !== false;
        this.creative = config.creative !== false;
        this.commandSpy = config.commandSpy !== false;
        this.vanish = config.vanish !== false;
        this.unmute = config.unmute !== false;
        this.recoverWorld = config.recoverWorld !== false;
        if (!this.enabled && this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.enabled && !this.timer) {
            this.timer = setInterval(() => this.tick(), TICK_MS);
            this.timer.unref?.();
        }
        return true;
    }

    tick() {
        if (!this.ready || !this.enabled) return;
        // Op is what makes creative and the core possible at all, and it is the
        // one thing that must not wait for a gamemode the server may never send.
        if (this.opLevel === 0 && !this.opRequested) this.askOp();
        this.ensureCreative();
        this.ensureGamerules();
        if (!this.spyOn && !this.spyRequested) this.enableSpy();
        if (!this.vanished && !this.vanishRequested) this.ensureVanish();
        if (this.muted && !this.unmuteRequested) this.unmuteMe();
        this.leaveSpawn();
    }

    status() {
        return {
            op: this.opLevel,
            creative: this.gamemode === 1,
            commandSpy: this.spyOn,
            vanished: this.vanished,
            muted: this.muted
        };
    }

    destroy() {
        this.ready = false;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        this.bot.removeListener('ready', this.onReady);
        this.bot.removeListener('disconnect', this.onDisconnect);
        this.bot.removeListener('chat', this.onMessage);
    }
}

module.exports = { SelfCare };
