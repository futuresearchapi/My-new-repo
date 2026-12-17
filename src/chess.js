'use strict';

// Chess, a direct port of ChessModule.java (gbot).
//
// A manager opens a lobby as White, one more player joins as Black, and the
// manager starts the game. The board is built from spruce and quartz with a
// player head for every piece. An interaction entity on every square turns a
// right-click into a click marker, and the bot reads that marker from chat.
// `chess move e2e4` works too.

const crypto = require('node:crypto');
const playerdata = require('./playerdata');
const tellraw = require('./minecraft/tellraw');
const { normalizeUuid } = require('./minecraft/uuid');

const POS_MARKER = '__GBOT_CHESS_POS__';
const CLICK_PREFIX = '__GBOT_CHESS__|click|';
const PROBE_PREFIX = '__GBOT_CHESS__|probe|';
const POSITION_DELAY_MS = 250;

const WK = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvNGM2NGQyNmZiOGNhOWMzNDY1MDAyYTk5ODQ5MDY4NGNlOTc5OGM5ZDViMjk0ZTU5ZTQ1MjE3YmE3ZTMxMzk1NCJ9fX0=';
const WQ = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvNmRjNGIyOTYzZDI2NGVlOGFkMDFlOWIxYWI5MjIxMzUxMTk5OTI1MTY4OWZmZTRkZDg3ZTExNTk4ZDBiYzZjYSJ9fX0=';
const WR = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvOWQzZjczYWE4NDE1YzVhNDRkOTJiYjY3MDQ2OWU1Zjk2YzAwYTcyMmNiZTNlYjQ5MTE0YzVkODhlMzE5NjRjYiJ9fX0=';
const WB = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvZjVjZTc3ZmI3MjNjMmE5OThlN2RlMTMxNWY2NDJjNjBmZWY1Y2M2YjM4ZThlYjRhZmZlODNjODlhOTJmYTEyOSJ9fX0=';
const WN = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvMzNlNGNlMWM1OGI4NzI1NzAwZWU0NWRjZWQ3MGFhZDAxODAzOGM1NTVlNTBlYzhhM2Q1NGIwYWRjN2JiMWU1NCJ9fX0=';
const WP = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvMTVhNGYwYTU1ZjQ0YzY0MzkzOTAxZGNjYjU1M2ZjYzE2NWNlMDY2MDcwMzM1N2EyY2MwYmYzMTY1MTRlOTQ2ZiJ9fX0=';
const BK = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvMWI0ZDE4NjZkZmM3NjE1YzRiZmFhMjhlNDFjMDYwZDRjYzFhNjZmNmVmOWM5ZTRjNzQ1M2Q0ZWY5MTg2NjAzZSJ9fX0=';
const BQ = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvNzM5OWNmMzZmMjA2ZWRkZDE2MjQ4MjIyNmNhMWRmZDFjNjRiYjVjNjE2MzUxYWU4ODM2MDVhZmEyYzcyM2IwYyJ9fX0=';
const BR = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvNDMyMTRkMjUzMjhmYWE5ZGU3MDk0ZWEyZTJkM2MwNjU4NjFjNDZiMTg0MjQ2MmE4NTdkYjM5NmI1OTAxNzAyOSJ9fX0=';
const BB = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvODI3ZTQxNjg1NzdiZGM2ZDkxNzY3OWJkYTExZWYyNDY1MDUwOTBiZThiYjA3YzI3MDhjMGM0MmFhZjNjNWMxOSJ9fX0=';
const BN = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvYmM4MGZlMDUyZmZkMThlMzFmMDU0Yzc2YTcxMmQ0ZjhmZjYxOTMwYTg4NjdlNDZhNGYzOTEyYWExZDE3NmQ1MiJ9fX0=';
const BP = 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvM2YxMTBkYjU3NzE1ODE2MWM3N2QwM2E5OGVhMjViNDEyMjZhM2M4ZjBkNDY4Yjk5MGRhNzcyODdlYzFlZDlhMyJ9fX0=';

const TEXTURES = {
    WHITE: { KING: WK, QUEEN: WQ, ROOK: WR, BISHOP: WB, KNIGHT: WN, PAWN: WP },
    BLACK: { KING: BK, QUEEN: BQ, ROOK: BR, BISHOP: BB, KNIGHT: BN, PAWN: BP }
};

const TYPE_NAMES = {
    KING: 'King',
    QUEEN: 'Queen',
    ROOK: 'Rook',
    BISHOP: 'Bishop',
    KNIGHT: 'Knight',
    PAWN: 'Pawn'
};

const other = color => (color === 'WHITE' ? 'BLACK' : 'WHITE');
const label = color => (color === 'WHITE' ? 'White' : 'Black');
const n = value => (value == null ? '?' : value);
const onBoard = (r, f) => r >= 0 && r < 8 && f >= 0 && f < 8;
const sqName = (r, f) => `${String.fromCharCode(97 + f)}${r + 1}`;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

// Java's ChessModule.json(String).
function json(text) {
    if (text == null) return '""';
    return '"' + String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function parseUuid(raw) {
    if (raw == null) return null;
    const text = String(raw).trim();
    const direct = normalizeUuid(text);
    if (direct) return direct;

    // NBT int-array UUID: [I; a, b, c, d]
    const values = [];
    const pattern = /-?\d+/g;
    let match;
    while ((match = pattern.exec(text)) && values.length < 4) values.push(Number(match[0]));
    if (values.length === 4) return normalizeUuid(values);
    return null;
}

function cleanQuotes(value) {
    return String(value || '').replace(/"/g, '').replace(/'/g, '').trim();
}

function texture(color, type) {
    return TEXTURES[color]?.[type] || WP;
}

// The block for a piece head, exactly as ChessModule.headSetblock writes it.
function headBlock(isWhite, type) {
    const color = isWhite ? 'WHITE' : 'BLACK';
    const name = `${isWhite ? 'White' : 'Black'} ${TYPE_NAMES[type] || type}`;
    const rotation = isWhite ? 0 : 8;
    return `minecraft:player_head[rotation=${rotation}]{custom_name:{text:${json(name)},color:"gold",bold:true,italic:false},`
        + `profile:{properties:[{name:"textures",value:${json(texture(color, type))}}]}} replace`;
}

class Chess {
    constructor({ bot, prefix = '', announce, feedback, run, logger }) {
        this.bot = bot;
        this.prefix = prefix;
        this.announce = announce || (() => {});
        this.feedback = feedback || (() => {});
        this.run = run || (() => false);
        this.log = logger;

        this.state = 'IDLE';
        this.managerName = null;
        this.managerId = null;
        this.whiteId = null;
        this.blackId = null;
        this.whiteName = null;
        this.blackName = null;
        this.board = Array.from({ length: 8 }, () => Array(8).fill(null));
        this.turn = 'WHITE';
        this.selR = -1;
        this.selF = -1;
        this.token = null;
        this.ox = 0;
        this.oy = 0;
        this.oz = 0;
        this.recentClicks = new Set();

        this.queue = [];
        this.pumping = false;
        this.tickStartTimer = null;
        this.tickTimer = null;
        this.hitboxPassTimer = null;
    }

    isActive() {
        return this.state !== 'IDLE';
    }

    isManager(name, uuid) {
        if (this.state === 'IDLE') return false;
        const id = parseUuid(uuid);
        if (id && this.managerId && id === this.managerId) return true;
        return Boolean(name && this.managerName && name.toLowerCase() === this.managerName.toLowerCase());
    }

    getManagerName() {
        return this.managerName;
    }

    botName() {
        return this.bot?.server?.username || this.bot?.id || '';
    }

    feedbackTo(name, text) {
        this.feedback(name, text);
    }

    broadcast(text) {
        this.announce(text);
    }

    logInfo(message) {
        this.log?.info?.(`Chess: ${message}`);
    }

    logWarn(message) {
        this.log?.warn?.(`Chess: ${message}`);
    }

    // ChessModule.core(String): submit one server command. The JS core refuses
    // writes when it is paced, so the command waits at the front of a queue and
    // is retried until the core takes it.
    core(command) {
        const text = String(command || '').trim().replace(/^\/+/, '');
        if (!text) return;
        this.queue.push(text);
        this.pump();
    }

    send(command) {
        this.core(command);
    }

    pump() {
        if (this.pumping) return;
        this.pumping = true;
        const step = () => {
            if (!this.queue.length) {
                this.pumping = false;
                return;
            }
            const command = this.queue[0];
            let ok = false;
            try {
                ok = Boolean(this.run(command));
            } catch (error) {
                this.logWarn(`command failed: ${error.message}`);
            }
            if (ok) this.queue.shift();
            const timer = setTimeout(step, ok ? 5 : 50);
            timer.unref?.();
        };
        step();
    }

    drain() {
        return new Promise(resolve => {
            const check = () => {
                if (!this.queue.length && !this.pumping) return resolve();
                const timer = setTimeout(check, 50);
                timer.unref?.();
            };
            check();
        });
    }

    clearQueue() {
        this.queue.length = 0;
    }

    ready() {
        const name = this.botName();
        return Boolean(this.bot && this.bot.state === 'ready' && name && name.trim())
            && this.bot?.core?.ready === true;
    }

    onlinePlayers() {
        const players = new Map();
        if (!(this.bot?.online instanceof Map)) return players;
        for (const player of this.bot.online.values()) {
            const id = parseUuid(player?.uuid);
            if (id && player?.name) players.set(id, player.name);
        }
        return players;
    }

    resolveOnlineUuid(name, provided) {
        const players = this.onlinePlayers();
        const given = parseUuid(provided);
        if (given && players.has(given)) return given;
        if (name == null) return null;
        const wanted = String(name).toLowerCase();
        for (const [id, playerName] of players) {
            if (playerName != null && String(playerName).toLowerCase() === wanted) return id;
        }
        return given; // fallback, as in ChessModule
    }

    otherMinigameActive() {
        return this.bot?.gameActive === true;
    }

    startLobby(name, uuid) {
        if (this.state !== 'IDLE') {
            this.feedbackTo(name, `Chess is already ${this.state.toLowerCase()} (manager: ${this.managerName}).`);
            return;
        }
        if (this.otherMinigameActive()) {
            this.feedbackTo(name, 'Another minigame is already running.');
            return;
        }
        const resolved = this.resolveOnlineUuid(name, uuid);
        if (!resolved) {
            this.feedbackTo(name, 'Could not verify you online; try again in a moment.');
            return;
        }
        this.resetBoard();
        this.state = 'LOBBY';
        this.managerName = name;
        this.managerId = resolved;
        this.whiteId = resolved;
        this.whiteName = name;
        this.blackId = null;
        this.blackName = null;
        this.token = `gchess_${crypto.randomBytes(8).toString('hex')}`;
        this.broadcast(`Chess lobby opened by ${name} (White). Do ${this.prefix}chess join to play Black. `
            + `Manager: ${this.prefix}chess begin / stop.`);
        this.logInfo(`Lobby started by ${name}`);
    }

    join(name, uuid) {
        if (this.state !== 'LOBBY') {
            this.feedbackTo(name, this.state === 'IDLE'
                ? `No chess lobby. Use ${this.prefix}chess start.`
                : 'Chess already started.');
            return;
        }
        const resolved = this.resolveOnlineUuid(name, uuid);
        if (!resolved) {
            this.feedbackTo(name, 'Could not verify you online; try again in a moment.');
            return;
        }
        if (this.whiteId && resolved === this.whiteId) {
            this.feedbackTo(name, 'You are already White.');
            return;
        }
        if (this.blackId && resolved === this.blackId) {
            this.feedbackTo(name, 'You are already Black.');
            return;
        }
        if (!this.blackId) {
            this.blackId = resolved;
            this.blackName = name;
            this.broadcast(`${name} joined chess as Black! Manager can ${this.prefix}chess begin.`);
        } else {
            this.feedbackTo(name, `Chess already has two players (White: ${this.whiteName}, Black: ${this.blackName}).`);
        }
    }

    async begin(name, uuid) {
        if (this.state !== 'LOBBY') {
            this.feedbackTo(name, this.state === 'IDLE'
                ? `No chess lobby. Use ${this.prefix}chess start.`
                : `Chess is already ${this.state.toLowerCase()}.`);
            return;
        }
        if (!this.isManager(name, uuid)) {
            this.feedbackTo(name, 'Only the chess manager can begin.');
            return;
        }
        if (this.whiteId == null || this.blackId == null) {
            this.feedbackTo(name, `Need 2 players. Have someone ${this.prefix}chess join `
                + `(missing ${this.whiteId == null ? 'White' : 'Black'}).`);
            return;
        }
        if (this.otherMinigameActive()) {
            this.feedbackTo(name, 'Another minigame is already running.');
            return;
        }
        if (!this.ready()) {
            this.feedbackTo(name, 'Bot not ready.');
            return;
        }

        this.state = 'LOCATING';
        this.broadcast(`Chess: locating ${this.managerName} to place the board...`);
        const pos = await this.positionOf(this.managerName);
        if (this.state !== 'LOCATING') return;
        if (!pos) {
            this.finish('Chess failed: could not read manager position (tellraw pos timeout). '
                + 'Make sure the manager is online.', false);
            return;
        }
        this.ox = Math.floor(pos.x) - 4;
        this.oy = clamp(Math.floor(pos.y) - 1, -60, 310);
        this.oz = Math.floor(pos.z) - 4;
        this.state = 'BUILDING';
        this.buildBoard();
        this.state = 'RUNNING';
        this.turn = 'WHITE';
        this.selR = -1;
        this.selF = -1;
        this.recentClicks.clear();
        this.startTick();
        this.broadcast(`Chess started! White: ${n(this.whiteName)} vs Black: ${n(this.blackName)}. `
            + `White moves first. Click a piece then a destination, or ${this.prefix}chess move e2e4.`);
        this.logInfo(`Game started at ${this.ox},${this.oy},${this.oz}`);
    }

    // ChessModule calls auth.getPos(managerName, POS_MARKER). The bot reads the
    // same entity data through the core, with retries like playerdata.position.
    async positionOf(name) {
        const bot = this.bot;
        const core = bot?.core;
        if (!core || core.ready !== true || typeof core.runTracked !== 'function') return null;
        const version = bot?.client?.version || bot?.version || null;
        const online = bot?.onlinePlayer?.(name);
        const id = this.managerId || parseUuid(online?.uuid);
        const selector = id && tellraw.uuidSupported(version) ? tellraw.uuidSelector(id) : name;
        try {
            const spot = await playerdata.position({ bot, username: name }, selector);
            if (spot) return spot;
        } catch { /* fall through to the plain name */ }
        if (selector === name) return null;
        return playerdata.position({ bot, username: name }, name);
    }

    resign(name, uuid) {
        if (!['RUNNING', 'LOBBY', 'LOCATING', 'BUILDING'].includes(this.state)) {
            this.feedbackTo(name, 'No chess game running.');
            return;
        }
        const color = this.colorOf(uuid, name);
        if (!color && !this.isManager(name, uuid)) {
            this.feedbackTo(name, 'You are not in this chess game.');
            return;
        }
        if (color) {
            this.finish(`Chess: ${label(color)} (${this.nameOf(color)}) resigns. ${label(other(color))} wins!`, true);
        } else {
            this.finish('Chess ended by manager.', true);
        }
    }

    stop(name) {
        if (this.state === 'IDLE') {
            this.feedbackTo(name, 'No chess game running.');
            return;
        }
        this.finish(`Chess stopped by ${name}.`, true);
    }

    status(name) {
        if (this.state === 'IDLE') {
            this.feedbackTo(name, 'No chess game running.');
            return;
        }
        let text = `Chess ${this.state.toLowerCase()} | White: ${n(this.whiteName)} Black: ${n(this.blackName)}`;
        if (this.state === 'RUNNING') {
            text += ` | Turn: ${label(this.turn)}`;
            if (this.selR >= 0) text += ` | selected: ${sqName(this.selR, this.selF)}`;
        }
        this.feedbackTo(name, text);
    }

    debug(name) {
        const tg = this.token ? this.tag() : '-';
        this.logInfo(`debug state=${this.state} token=${this.token} tag=${tg} origin=${this.ox},${this.oy},${this.oz}`
            + ` turn=${this.turn} white=${this.whiteName}/${this.whiteId} black=${this.blackName}/${this.blackId}`
            + ` bot=${this.botName()}`);
        this.feedbackTo(name, `Chess debug: ${this.state} tag=${tg} origin=${this.ox},${this.oy},${this.oz} turn=${this.turn}`);
        if (this.token != null && this.botName() != null) {
            const use = `@e[type=minecraft:interaction,tag=${this.tag()},limit=1]`;
            this.core(`tellraw ${json(this.botName())} [{"text":${json(PROBE_PREFIX)}},`
                + `{"nbt":"Pos","entity":${json(use)}}]`);
            for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) this.summonHitbox(r, f);
            this.logInfo(`Debug respawned hitboxes tag=${this.tag()}`);
        }
    }

    handleMove(name, uuid, arg) {
        if (this.state !== 'RUNNING') {
            this.feedbackTo(name, 'No chess game running.');
            return;
        }
        const color = this.colorOf(uuid, name);
        if (!color) {
            this.feedbackTo(name, 'You are not in this chess game.');
            return;
        }
        if (color !== this.turn) {
            this.feedbackTo(name, `It's ${label(this.turn)}'s turn (${this.nameOf(this.turn)}).`);
            return;
        }
        if (arg == null || !String(arg).trim()) {
            this.feedbackTo(name, `Usage: ${this.prefix}chess move <e2e4>`);
            return;
        }
        const text = String(arg).trim().toLowerCase().replace(/\s+/g, '');
        if (text.length < 4) {
            this.feedbackTo(name, `Usage: ${this.prefix}chess move <e2e4>`);
            return;
        }
        const ff = text.charCodeAt(0) - 97;
        const fr = text.charCodeAt(1) - 49;
        const tf = text.charCodeAt(2) - 97;
        const tr = text.charCodeAt(3) - 49;
        if (!onBoard(fr, ff) || !onBoard(tr, tf)) {
            this.feedbackTo(name, 'Invalid square. Use e.g. e2e4.');
            return;
        }
        const move = this.findLegalMove(fr, ff, tr, tf, 'QUEEN');
        if (!move) {
            this.feedbackTo(name, `Illegal move: ${sqName(fr, ff)}${sqName(tr, tf)}`);
            return;
        }
        this.applyAndRender(move, color);
    }

    onSystemChat(text) {
        if (text == null) return false;
        if (text.includes(PROBE_PREFIX)) {
            this.logInfo(`Probe: ${text.slice(text.indexOf(PROBE_PREFIX))}`);
            return true;
        }
        if (text.includes(CLICK_PREFIX)) {
            this.logInfo(`RAW: ${text}`);
            return this.handleClickMarker(text);
        }
        return false;
    }

    handleChatLine(text) {
        return this.onSystemChat(text);
    }

    handleClickMarker(text) {
        if (this.state !== 'RUNNING') return false;
        const idx = text.indexOf(CLICK_PREFIX);
        if (idx < 0) return false;
        const payload = text.slice(idx + CLICK_PREFIX.length).trim();
        this.logInfo(`NBT: ${payload}`);
        const parts = payload.split('|', 3);
        if (parts.length < 2) return true;
        const whoRaw = parts[0].trim();
        const sqRaw = parts[1].trim().toLowerCase();
        const sq = this.parseSquare(sqRaw);
        if (!sq) {
            this.logWarn(`Could not parse square from: ${sqRaw}`);
            return true;
        }
        const who = parseUuid(whoRaw);
        const whoName = who ? null : cleanQuotes(whoRaw);
        if (!who && (!whoName || whoName === '[]' || whoName === '{}' || whoName === 'null')) return true;

        let resolvedName = whoName;
        if (who) {
            const players = this.onlinePlayers();
            if (players.get(who) != null) resolvedName = players.get(who);
        }
        let color = this.colorOf(who, resolvedName);
        if (!color && resolvedName != null) color = this.bindByName(who, resolvedName);
        this.logInfo(`CLICK ${color != null ? label(color) : 'Unknown'} who=${who || resolvedName}`
            + ` name=${resolvedName} sq=${sq} turn=${this.turn} whiteId=${this.whiteId} blackId=${this.blackId}`);

        const key = `${who || String(resolvedName).toLowerCase()}:${sq}:${Math.floor(Date.now() / 300)}`;
        const fresh = !this.recentClicks.has(key);
        if (fresh) {
            this.recentClicks.add(key);
            const timer = setTimeout(() => this.recentClicks.delete(key), 450);
            timer.unref?.();
        }
        if (fresh) this.handleClick(who, resolvedName, sq);
        return true;
    }

    handleClick(who, whoName, sq) {
        if (this.state !== 'RUNNING') return;
        let resolvedName = whoName;
        if (who) {
            const players = this.onlinePlayers();
            if (players.get(who) != null) resolvedName = players.get(who);
        }
        let color = this.colorOf(who, resolvedName);
        if (!color && resolvedName != null) color = this.bindByName(who, resolvedName);
        this.logInfo(`Click resolved color=${color} turn=${this.turn} sq=${sq}`
            + ` sel=${this.selR >= 0 ? sqName(this.selR, this.selF) : '-'}`
            + ` who=${who} name=${resolvedName} white=${this.whiteName}/${this.whiteId}`
            + ` black=${this.blackName}/${this.blackId}`);
        if (!color) {
            if (resolvedName != null && resolvedName.trim()) {
                this.feedbackTo(resolvedName, `Chess: you are not in this game (White: ${n(this.whiteName)}, `
                    + `Black: ${n(this.blackName)}).`);
            }
            return;
        }
        if (color !== this.turn) {
            this.feedbackTo(this.nameOf(color), `It's ${label(this.turn)}'s turn (${this.nameOf(this.turn)}).`);
            return;
        }
        const f = sq.charCodeAt(0) - 97;
        const r = sq.charCodeAt(1) - 49;
        if (!onBoard(r, f)) return;
        const piece = this.board[r][f];
        if (this.selR < 0) {
            if (piece && piece.color === color) {
                this.selR = r;
                this.selF = f;
                this.highlight(r, f, true);
                this.feedbackTo(this.nameOf(color), `Selected ${sqName(r, f)} (${piece.type.toLowerCase()}). Click destination.`);
            } else {
                this.feedbackTo(this.nameOf(color), `Select one of your pieces (${label(color)}).`);
            }
            return;
        }
        if (r === this.selR && f === this.selF) {
            this.highlight(this.selR, this.selF, false);
            this.selR = -1;
            this.selF = -1;
            this.feedbackTo(this.nameOf(color), 'Selection cleared.');
            return;
        }
        if (piece && piece.color === color) {
            this.highlight(this.selR, this.selF, false);
            this.selR = r;
            this.selF = f;
            this.highlight(r, f, true);
            this.feedbackTo(this.nameOf(color), `Selected ${sqName(r, f)}.`);
            return;
        }
        const move = this.findLegalMove(this.selR, this.selF, r, f, 'QUEEN');
        if (!move) {
            this.feedbackTo(this.nameOf(color), `Illegal move ${sqName(this.selR, this.selF)}->${sqName(r, f)}. Selection cleared.`);
            this.highlight(this.selR, this.selF, false);
            this.selR = -1;
            this.selF = -1;
            return;
        }
        const fromR = this.selR;
        const fromF = this.selF;
        this.selR = -1;
        this.selF = -1;
        this.highlight(fromR, fromF, false);
        this.applyAndRender(move, color);
    }

    applyAndRender(move, color) {
        const moving = this.board[move.fr][move.ff];
        const captured = this.board[move.tr][move.tf];
        this.board[move.tr][move.tf] = moving;
        this.board[move.fr][move.ff] = null;
        if (move.promotion != null && moving != null && moving.type === 'PAWN') {
            this.board[move.tr][move.tf] = { color, type: move.promotion };
        }
        this.renderSquare(move.fr, move.ff);
        this.renderSquare(move.tr, move.tf);
        this.turn = other(color);
        const cap = captured != null ? ` captures ${captured.type.toLowerCase()}` : '';
        const promo = move.promotion != null ? ` (promotes to ${move.promotion.toLowerCase()})` : '';
        this.broadcast(`Chess: ${label(color)} ${sqName(move.fr, move.ff)}->${sqName(move.tr, move.tf)}`
            + `${cap}${promo}. ${label(this.turn)}'s turn.`);

        const opp = this.turn;
        if (this.isInCheck(opp) && !this.hasAnyLegalMove(opp)) {
            this.finish(`Checkmate! ${label(color)} (${this.nameOf(color)}) wins.`, true);
            return;
        }
        if (!this.isInCheck(opp) && !this.hasAnyLegalMove(opp)) {
            this.finish('Stalemate! Draw.', true);
            return;
        }
        if (this.isInCheck(opp)) {
            this.broadcast(`Check! ${label(opp)} (${this.nameOf(opp)}) is in check.`);
        }
    }

    // --- board/render ---

    resetBoard() {
        this.board = Array.from({ length: 8 }, () => Array(8).fill(null));
        const back = ['ROOK', 'KNIGHT', 'BISHOP', 'QUEEN', 'KING', 'BISHOP', 'KNIGHT', 'ROOK'];
        for (let f = 0; f < 8; f++) {
            this.board[0][f] = { color: 'WHITE', type: back[f] };
            this.board[1][f] = { color: 'WHITE', type: 'PAWN' };
            this.board[6][f] = { color: 'BLACK', type: 'PAWN' };
            this.board[7][f] = { color: 'BLACK', type: back[f] };
        }
    }

    buildBoard() {
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
            const block = ((r + f) % 2 === 0) ? 'minecraft:spruce_planks' : 'minecraft:quartz_block';
            this.core(`minecraft:setblock ${this.wx(f)} ${this.oy} ${this.wz(r)} ${block}`);
            this.core(`minecraft:setblock ${this.wx(f)} ${this.oy + 1} ${this.wz(r)} minecraft:air`);
        }
        this.core(`minecraft:fill ${this.wx(-1)} ${this.oy} ${this.wz(-1)} `
            + `${this.wx(8)} ${this.oy} ${this.wz(-1)} minecraft:dark_oak_planks`);
        this.core(`minecraft:fill ${this.wx(-1)} ${this.oy} ${this.wz(8)} `
            + `${this.wx(8)} ${this.oy} ${this.wz(8)} minecraft:dark_oak_planks`);
        this.core(`minecraft:fill ${this.wx(-1)} ${this.oy} ${this.wz(0)} `
            + `${this.wx(-1)} ${this.oy} ${this.wz(7)} minecraft:dark_oak_planks`);
        this.core(`minecraft:fill ${this.wx(8)} ${this.oy} ${this.wz(0)} `
            + `${this.wx(8)} ${this.oy} ${this.wz(7)} minecraft:dark_oak_planks`);
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) this.renderSquare(r, f);
        this.summonHitboxes();
    }

    renderSquare(r, f) {
        const piece = this.board[r][f];
        if (piece == null) {
            this.core(`minecraft:setblock ${this.wx(f)} ${this.oy + 1} ${this.wz(r)} minecraft:air`);
        } else {
            this.core(`minecraft:setblock ${this.wx(f)} ${this.oy + 1} ${this.wz(r)} `
                + headBlock(piece.color === 'WHITE', piece.type));
        }
    }

    highlight(r, f, on) {
        const block = on
            ? 'minecraft:lime_stained_glass'
            : (((r + f) % 2 === 0) ? 'minecraft:spruce_planks' : 'minecraft:quartz_block');
        this.core(`minecraft:setblock ${this.wx(f)} ${this.oy} ${this.wz(r)} ${block}`);
    }

    wx(f) {
        return this.ox + f;
    }

    wz(r) {
        return this.oz + r;
    }

    summonHitboxes() {
        this.core(`minecraft:kill @e[tag=${this.tag()},type=minecraft:interaction]`);
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) this.summonHitbox(r, f);
        this.logInfo(`Spawned 64 hitboxes tag=${this.tag()} origin=${this.ox},${this.oy},${this.oz} token=${this.token}`);
        // Delayed pass to catch any missed spawns.
        if (this.hitboxPassTimer) clearTimeout(this.hitboxPassTimer);
        this.hitboxPassTimer = setTimeout(() => {
            this.hitboxPassTimer = null;
            if (this.state !== 'RUNNING' || this.token == null) return;
            for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) this.summonHitbox(r, f);
            this.logInfo(`Respawned hitboxes pass 2 tag=${this.tag()}`);
        }, 3000);
        this.hitboxPassTimer.unref?.();
    }

    summonHitbox(r, f) {
        const sq = sqName(r, f);
        this.core(`minecraft:summon minecraft:interaction ${this.wx(f) + 0.5} ${this.oy + 1.2} ${this.wz(r) + 0.5}`
            + ` {Tags:["gchess","${this.tag()}","gchess_sq_${sq}"],width:0.3125f,height:0.3125f,response:1b,`
            + `custom_data:{sq:"${sq}",game:"${this.token}"}}`);
    }

    tag() {
        return `gchess_${this.token == null ? 'x' : this.token}`;
    }

    startTick() {
        this.stopTick();
        this.logInfo(`Tick started (100ms) turn=${this.turn} white=${this.whiteName}/${this.whiteId}`
            + ` black=${this.blackName}/${this.blackId}`);
        const pulse = () => {
            try {
                this.pulseClicks();
            } catch (error) {
                this.logWarn(`tick error ${error.error || error.message}`);
            }
        };
        // scheduleAtFixedRate(..., 200, 100, MILLISECONDS)
        this.tickStartTimer = setTimeout(() => {
            this.tickStartTimer = null;
            pulse();
            this.tickTimer = setInterval(pulse, 100);
            this.tickTimer.unref?.();
        }, 200);
        this.tickStartTimer.unref?.();
    }

    stopTick() {
        if (this.tickStartTimer) {
            clearTimeout(this.tickStartTimer);
            this.tickStartTimer = null;
        }
        if (this.tickTimer) {
            clearInterval(this.tickTimer);
            this.tickTimer = null;
        }
    }

    pulseClicks() {
        if (!this.ready()) return;
        if (this.state !== 'RUNNING' || this.token == null) return;
        const bn = this.botName();
        if (bn == null || !bn.trim()) return;
        const tg = this.tag();
        const use = `@e[type=minecraft:interaction,tag=${tg},nbt={interaction:{}},limit=1,sort=nearest]`;
        this.core(`tellraw ${json(bn)} [{"text":${json(CLICK_PREFIX)}},`
            + `{"nbt":"interaction.player","entity":${json(use)}},{"text":"|"},`
            + `{"nbt":"Pos","entity":${json(use)}}]`);
        this.core(`data remove entity ${use} interaction`);
    }

    cleanupOnDisconnect() {
        if (this.state === 'IDLE') return;
        this.stopTick();
        this.clearQueue();
        if (this.token != null) this.core(`minecraft:kill @e[tag=${this.tag()}]`);
        this.resetToIdle();
    }

    finish(message, announce) {
        if (this.state === 'IDLE') return;
        this.stopTick();
        this.clearQueue();
        if (this.token != null) this.core(`minecraft:kill @e[tag=${this.tag()}]`);
        if (announce && message && message.trim()) this.broadcast(message);
        else if (message && message.trim()) this.logInfo(message);
        this.resetToIdle();
    }

    resetToIdle() {
        this.state = 'IDLE';
        this.managerName = null;
        this.managerId = null;
        this.whiteId = null;
        this.blackId = null;
        this.whiteName = null;
        this.blackName = null;
        this.selR = -1;
        this.selF = -1;
        this.recentClicks.clear();
        this.token = null;
    }

    // --- rules / helpers ---

    colorOf(uuid, name) {
        const id = parseUuid(uuid);
        if (id) {
            if (this.whiteId && id === this.whiteId) return 'WHITE';
            if (this.blackId && id === this.blackId) return 'BLACK';
        }
        if (name != null) {
            const cleaned = String(name).replace(/"/g, '').trim();
            if (this.whiteName != null && cleaned.toLowerCase() === this.whiteName.toLowerCase()) return 'WHITE';
            if (this.blackName != null && cleaned.toLowerCase() === this.blackName.toLowerCase()) return 'BLACK';
        }
        return null;
    }

    bindByName(who, name) {
        if (name == null || !String(name).trim()) return null;
        const cleaned = String(name).replace(/"/g, '').trim();
        if (this.whiteName != null && cleaned.toLowerCase() === this.whiteName.toLowerCase()) {
            if (who && (this.whiteId == null || this.whiteId !== who)) {
                this.logInfo(`Bound white UUID ${this.whiteId} -> ${who} for ${this.whiteName}`);
                this.whiteId = who;
            }
            return 'WHITE';
        }
        if (this.blackName != null && cleaned.toLowerCase() === this.blackName.toLowerCase()) {
            if (who && (this.blackId == null || this.blackId !== who)) {
                this.logInfo(`Bound black UUID ${this.blackId} -> ${who} for ${this.blackName}`);
                this.blackId = who;
            }
            return 'BLACK';
        }
        return null;
    }

    nameOf(color) {
        return color === 'WHITE' ? n(this.whiteName) : n(this.blackName);
    }

    parseSquare(raw) {
        if (raw == null) return null;
        const text = String(raw).toLowerCase();
        const square = /[a-h][1-8]/.exec(text);
        if (square) return square[0];
        // Pos NBT: [12.5d, 101.0d, 34.5d]
        const pos = /(-?\d+(?:\.\d+)?)d?\s*,\s*(-?\d+(?:\.\d+)?)d?\s*,\s*(-?\d+(?:\.\d+)?)d?/.exec(raw);
        if (!pos) return null;
        try {
            const x = Number(pos[1]);
            const z = Number(pos[3]);
            const f = Math.round(x - 0.5) - this.ox;
            const r = Math.round(z - 0.5) - this.oz;
            if (onBoard(r, f)) return sqName(r, f);
        } catch { /* fall through */ }
        return null;
    }

    findLegalMove(fr, ff, tr, tf, promo) {
        for (const move of this.legalMovesFrom(fr, ff)) {
            if (move.tr === tr && move.tf === tf) {
                if (move.promotion == null || move.promotion === promo) return move;
            }
        }
        return null;
    }

    hasAnyLegalMove(color) {
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
            const piece = this.board[r][f];
            if (piece != null && piece.color === color && this.legalMovesFrom(r, f).length) return true;
        }
        return false;
    }

    legalMovesFrom(r, f) {
        const result = [];
        const piece = this.board[r][f];
        if (piece == null) return result;
        for (const move of this.pseudoMoves(r, f, piece)) {
            const copy = this.copyBoard(this.board);
            this.applyRaw(copy, move);
            if (!this.isInCheckBoard(copy, piece.color)) result.push(move);
        }
        return result;
    }

    pseudoMoves(r, f, piece) {
        const moves = [];
        switch (piece.type) {
            case 'PAWN': this.pawnMoves(r, f, piece, moves); break;
            case 'KNIGHT': this.knightMoves(r, f, piece, moves); break;
            case 'BISHOP': this.slideMoves(r, f, piece, moves, [[1, 1], [1, -1], [-1, 1], [-1, -1]]); break;
            case 'ROOK': this.slideMoves(r, f, piece, moves, [[1, 0], [-1, 0], [0, 1], [0, -1]]); break;
            case 'QUEEN': this.slideMoves(r, f, piece, moves,
                [[1, 1], [1, -1], [-1, 1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]]); break;
            case 'KING': this.kingMoves(r, f, piece, moves); break;
            default: break;
        }
        return moves;
    }

    pawnMoves(r, f, piece, moves) {
        const dir = piece.color === 'WHITE' ? 1 : -1;
        const start = piece.color === 'WHITE' ? 1 : 6;
        const promoRank = piece.color === 'WHITE' ? 7 : 0;
        const nr = r + dir;
        if (onBoard(nr, f) && this.board[nr][f] == null) {
            this.addPawnMove(moves, r, f, nr, f, promoRank);
            const nr2 = r + 2 * dir;
            if (r === start && onBoard(nr2, f) && this.board[nr2][f] == null) {
                moves.push({ fr: r, ff: f, tr: nr2, tf: f, promotion: null });
            }
        }
        for (const df of [-1, 1]) {
            const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const target = this.board[nr][nf];
            if (target != null && target.color !== piece.color) {
                this.addPawnMove(moves, r, f, nr, nf, promoRank);
            }
        }
    }

    addPawnMove(moves, r, f, nr, nf, promoRank) {
        moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: nr === promoRank ? 'QUEEN' : null });
    }

    knightMoves(r, f, piece, moves) {
        const deltas = [[2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [1, -2], [-1, 2], [-1, -2]];
        for (const [dr, df] of deltas) {
            const nr = r + dr;
            const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const target = this.board[nr][nf];
            if (target == null || target.color !== piece.color) {
                moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: null });
            }
        }
    }

    kingMoves(r, f, piece, moves) {
        for (let dr = -1; dr <= 1; dr++) for (let df = -1; df <= 1; df++) {
            if (dr === 0 && df === 0) continue;
            const nr = r + dr;
            const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const target = this.board[nr][nf];
            if (target == null || target.color !== piece.color) {
                moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: null });
            }
        }
    }

    slideMoves(r, f, piece, moves, dirs) {
        for (const [dr, df] of dirs) {
            let nr = r + dr;
            let nf = f + df;
            while (onBoard(nr, nf)) {
                const target = this.board[nr][nf];
                if (target == null) {
                    moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: null });
                } else {
                    if (target.color !== piece.color) {
                        moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: null });
                    }
                    break;
                }
                nr += dr;
                nf += df;
            }
        }
    }

    copyBoard(source) {
        return source.map(row => row.slice());
    }

    applyRaw(board, move) {
        const moving = board[move.fr][move.ff];
        board[move.tr][move.tf] = moving;
        board[move.fr][move.ff] = null;
        if (moving != null && moving.type === 'PAWN' && move.promotion != null) {
            board[move.tr][move.tf] = { color: moving.color, type: move.promotion };
        }
    }

    isInCheck(color) {
        return this.isInCheckBoard(this.board, color);
    }

    isInCheckBoard(board, color) {
        let kr = -1;
        let kf = -1;
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
            const piece = board[r][f];
            if (piece != null && piece.color === color && piece.type === 'KING') {
                kr = r;
                kf = f;
            }
        }
        if (kr < 0) return true;
        return this.squareAttackedBy(board, kr, kf, other(color));
    }

    squareAttackedBy(board, r, f, attacker) {
        // pawns
        const dir = attacker === 'WHITE' ? 1 : -1;
        for (const df of [-1, 1]) {
            const pr = r - dir;
            const pf = f - df;
            if (!onBoard(pr, pf)) continue;
            const piece = board[pr][pf];
            if (piece != null && piece.color === attacker && piece.type === 'PAWN') return true;
        }
        // knights
        const knightDeltas = [[2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [1, -2], [-1, 2], [-1, -2]];
        for (const [dr, df] of knightDeltas) {
            const nr = r + dr;
            const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const piece = board[nr][nf];
            if (piece != null && piece.color === attacker && piece.type === 'KNIGHT') return true;
        }
        // king
        for (let dr = -1; dr <= 1; dr++) for (let df = -1; df <= 1; df++) {
            if (dr === 0 && df === 0) continue;
            const nr = r + dr;
            const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const piece = board[nr][nf];
            if (piece != null && piece.color === attacker && piece.type === 'KING') return true;
        }
        // sliders
        for (const [dr, df] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            if (this.sliderHits(board, r, f, dr, df, attacker, 'BISHOP')) return true;
        }
        for (const [dr, df] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            if (this.sliderHits(board, r, f, dr, df, attacker, 'ROOK')) return true;
        }
        return false;
    }

    sliderHits(board, r, f, dr, df, attacker, kind) {
        let nr = r + dr;
        let nf = f + df;
        while (onBoard(nr, nf)) {
            const piece = board[nr][nf];
            if (piece != null) {
                return piece.color === attacker && (piece.type === kind || piece.type === 'QUEEN');
            }
            nr += dr;
            nf += df;
        }
        return false;
    }
}

module.exports = { Chess, parseUuid, headBlock, POS_MARKER, CLICK_PREFIX, PROBE_PREFIX };
