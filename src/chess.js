'use strict';

// Chess, based on ChessModule.java: a manager opens a lobby, a second player
// joins as Black, and the board is built in front of the manager from spruce
// and quartz with a player head as every piece. Interaction entities on each
// square turn a right-click into a move. `chess move e2e4` also works.
//
// The rules and the messages are the Java module's: pawns move one or two
// squares from their start and promote to a queen, checks and checkmate are
// tested on a copy of the board, and a game ends by resign, stop, checkmate or
// stalemate.

const crypto = require('node:crypto');
const { headBlock } = (() => {
    const HEADS = {
        WHITE: {
            KING: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvNGM2NGQyNmZiOGNhOWMzNDY1MDAyYTk5ODQ5MDY4NGNlOTc5OGM5ZDViMjk0ZTU5ZTQ1MjE3YmE3ZTMxMzk1NCJ9fX0=',
            QUEEN: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvNmRjNGIyOTYzZDI2NGVlOGFkMDFlOWIxYWI5MjIxMzUxMTk5OTI1MTY4OWZmZTRkZDg3ZTExNTk4ZDBiYzZjYSJ9fX0=',
            ROOK: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvOWQzZjczYWE4NDE1YzVhNDRkOTJiYjY3MDQ2OWU1Zjk2YzAwYTcyMmNiZTNlYjQ5MTE0YzVkODhlMzE5NjRjYiJ9fX0=',
            BISHOP: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvZjVjZTc3ZmI3MjNjMmE5OThlN2RlMTMxNWY2NDJjNjBmZWY1Y2M2YjM4ZThlYjRhZmZlODNjODlhOTJmYTEyOSJ9fX0=',
            KNIGHT: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvMzNlNGNlMWM1OGI4NzI1NzAwZWU0NWRjZWQ3MGFhZDAxODAzOGM1NTVlNTBlYzhhM2Q1NGIwYWRjN2JiMWU1NCJ9fX0=',
            PAWN: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvMTVhNGYwYTU1ZjQ0YzY0MzkzOTAxZGNjYjU1M2ZjYzE2NWNlMDY2MDcwMzM1N2EyY2MwYmYzMTY1MTRlOTQ2ZiJ9fX0='
        },
        BLACK: {
            KING: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvMWI0ZDE4NjZkZmM3NjE1YzRiZmFhMjhlNDFjMDYwZDRjYzFhNjZmNmVmOWM5ZTRjNzQ1M2Q0ZWY5MTg2NjAzZSJ9fX0=',
            QUEEN: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvNzM5OWNmMzZmMjA2ZWRkZDE2MjQ4MjIyNmNhMWRmZDFjNjRiYjVjNjE2MzUxYWU4ODM2MDVhZmEyYzcyM2IwYyJ9fX0=',
            ROOK: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvNDMyMTRkMjUzMjhmYWE5ZGU3MDk0ZWEyZTJkM2MwNjU4NjFjNDZiMTg0MjQ2MmE4NTdkYjM5NmI1OTAxNzAyOSJ9fX0=',
            BISHOP: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvODI3ZTQxNjg1NzdiZGM2ZDkxNzY3OWJkYTExZWYyNDY1MDUwOTBiZThiYjA3YzI3MDhjMGM0MmFhZjNjNWMxOSJ9fX0=',
            KNIGHT: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvYmM4MGZlMDUyZmZkMThlMzFmMDU0Yzc2YTcxMmQ0ZjhmZjYxOTMwYTg4NjdlNDZhNGYzOTEyYWExZDE3NmQ1MiJ9fX0=',
            PAWN: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHA6Ly90ZXh0dXJlcy5taW5lY3JhZnQubmV0L3RleHR1cmUvM2YxMTBkYjU3NzE1ODE2MWM3N2QwM2E5OGVhMjViNDEyMjZhM2M4ZjBkNDY4Yjk5MGRhNzcyODdlYzFlZDlhMyJ9fX0='
        }
    };

    const isNewHeadFormat = version => {
        if (!version) return false;
        const parts = String(version).split('.').map(n => parseInt(n, 10) || 0);
        const [major = 0, minor = 0, patch = 0] = parts;
        if (major > 1) return true;
        if (major === 1 && minor > 20) return true;
        if (major === 1 && minor === 20 && patch >= 5) return true;
        return false;
    };

    const headBlock = (isWhite, type, version = null) => {
        const texture = HEADS[isWhite ? 'WHITE' : 'BLACK'][type];
        // White faces south, black faces north.
        const rotation = isWhite ? 0 : 8;
        if (isNewHeadFormat(version)) {
            return `player_head[rotation=${rotation},profile={properties:[{name:"textures",value:"${texture}"}]}]`;
        }
        return `player_head[rotation=${rotation}]{profile:{properties:[{name:"textures",value:"${texture}"}]}}`;
    };

    return { headBlock };
})();

const CLICK_PREFIX = '__GBOT_CHESS__|click|';
const POSITION_ATTEMPTS = 4;
const POSITION_RETRY_MS = 250;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const cleanName = value => String(value || '').replace(/["']/g, '').trim();
const onBoard = (r, f) => r >= 0 && r < 8 && f >= 0 && f < 8;
const sqName = (r, f) => `${String.fromCharCode(97 + f)}${r + 1}`;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const other = color => (color === 'WHITE' ? 'BLACK' : 'WHITE');
const label = color => (color === 'WHITE' ? 'White' : 'Black');
const n = value => (value == null ? '?' : value);

function parseUuid(raw) {
    if (!raw) return null;
    let text = cleanName(raw);
    if (!text) return null;
    try {
        const { normalizeUuid } = require('./minecraft/uuid');
        const direct = normalizeUuid(text);
        if (direct) return direct;
    } catch { /* fall through to the int array */ }
    const numbers = (String(raw).match(/-?\d+/g) || []).slice(0, 4).map(Number);
    if (numbers.length === 4) {
        try {
            const { normalizeUuid } = require('./minecraft/uuid');
            return normalizeUuid(numbers) || null;
        } catch { return null; }
    }
    return null;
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
        this.board = Chess.emptyBoard();
        this.turn = 'WHITE';
        this.selR = -1;
        this.selF = -1;
        this.token = null;
        this.ox = 0;
        this.oy = 0;
        this.oz = 0;
        this.queue = [];
        this.pumping = false;
        this.tickTimer = null;
        this.recentClicks = new Set();
    }

    static emptyBoard() {
        return Array.from({ length: 8 }, () => Array(8).fill(null));
    }

    isActive() {
        return this.state !== 'IDLE';
    }

    isManager(name, uuid) {
        if (this.state === 'IDLE') return false;
        const id = parseUuid(uuid);
        if (id && this.managerId && id === this.managerId) return true;
        return Boolean(name && this.managerName && String(name).toLowerCase() === this.managerName.toLowerCase());
    }

    botName() {
        return this.bot?.server?.username || this.bot?.id || '';
    }

    tag() {
        return `gchess_${this.token || 'x'}`;
    }

    ready() {
        return this.bot?.state === 'ready' && Boolean(this.botName()) && this.bot?.core?.ready === true;
    }

    // Commands are queued because the core paces writes. A command that is
    // refused stays at the front and is tried again on the next turn.
    send(command) {
        const text = String(command || '').trim().replace(/^\/+/, '');
        if (!text) return;
        this.queue.push(text);
        this.pump();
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
                this.log?.warn?.(`chess command failed: ${error.message}`);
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

    resolveOnlineUuid(name, provided) {
        const { normalizeUuid } = require('./minecraft/uuid');
        const online = this.bot?.onlinePlayer?.(name);
        const onlineId = normalizeUuid(online?.uuid);
        const givenId = normalizeUuid(provided);
        if (givenId && (!onlineId || onlineId === givenId)) return givenId;
        if (onlineId) return onlineId;
        if (givenId) return givenId;
        try { return normalizeUuid(this.bot?.uuidFor?.(name)) || null; } catch { return null; }
    }

    otherMinigameActive() {
        return this.bot?.gameActive === true;
    }

    startLobby(name, uuid) {
        if (this.state !== 'IDLE') {
            this.feedback(name, `Chess is already ${this.state.toLowerCase()} (manager: ${this.managerName}).`);
            return;
        }
        if (this.otherMinigameActive()) {
            this.feedback(name, 'Another minigame is already running.');
            return;
        }
        const resolved = this.resolveOnlineUuid(name, uuid);
        if (!resolved) {
            this.feedback(name, 'Could not verify you online; try again in a moment.');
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
        this.announce(`Chess lobby opened by ${name} (White). Do ${this.prefix}chess join to play Black. `
            + `Manager: ${this.prefix}chess begin / stop.`);
        this.log?.info?.(`chess lobby started by ${name}`);
    }

    join(name, uuid) {
        if (this.state !== 'LOBBY') {
            this.feedback(name, this.state === 'IDLE' ? `No chess lobby. Use ${this.prefix}chess start.` : 'Chess already started.');
            return;
        }
        const resolved = this.resolveOnlineUuid(name, uuid);
        if (!resolved) {
            this.feedback(name, 'Could not verify you online; try again in a moment.');
            return;
        }
        if (this.whiteId && resolved === this.whiteId) {
            this.feedback(name, 'You are already White.');
            return;
        }
        if (this.blackId && resolved === this.blackId) {
            this.feedback(name, 'You are already Black.');
            return;
        }
        if (!this.blackId) {
            this.blackId = resolved;
            this.blackName = name;
            this.announce(`${name} joined chess as Black! Manager can ${this.prefix}chess begin.`);
        } else {
            this.feedback(name, `Chess already has two players (White: ${this.whiteName}, Black: ${this.blackName}).`);
        }
    }

    async begin(name, uuid) {
        if (this.state !== 'LOBBY') {
            this.feedback(name, this.state === 'IDLE'
                ? `No chess lobby. Use ${this.prefix}chess start.`
                : `Chess is already ${this.state.toLowerCase()}.`);
            return;
        }
        if (!this.isManager(name, uuid)) {
            this.feedback(name, 'Only the chess manager can begin.');
            return;
        }
        if (!this.whiteId || !this.blackId) {
            this.feedback(name, `Need 2 players. Have someone ${this.prefix}chess join `
                + `(missing ${this.whiteId ? 'Black' : 'White'}).`);
            return;
        }
        if (this.otherMinigameActive()) {
            this.feedback(name, 'Another minigame is already running.');
            return;
        }
        if (!this.ready()) {
            this.feedback(name, 'Bot not ready.');
            return;
        }

        this.state = 'LOCATING';
        this.announce(`Chess: locating ${this.managerName} to place the board...`);
        const pos = await this.positionOf(this.managerName);
        if (this.state !== 'LOCATING') return;
        if (!pos) {
            const reason = 'Chess failed: could not read manager position (tellraw pos timeout). Make sure the manager is online.';
            this.feedback(this.managerName, reason);
            this.finish(reason, false);
            return;
        }
        this.ox = Math.floor(pos.x) - 4;
        this.oy = clamp(Math.floor(pos.y) - 1, -60, 310);
        this.oz = Math.floor(pos.z) - 4;
        this.state = 'BUILDING';
        this.buildBoard();
        await this.drain();
        if (this.state !== 'BUILDING') return;
        this.state = 'RUNNING';
        this.turn = 'WHITE';
        this.selR = -1;
        this.selF = -1;
        this.recentClicks.clear();
        this.startTick();
        this.announce(`Chess started! White: ${n(this.whiteName)} vs Black: ${n(this.blackName)}. `
            + `White moves first. Click a piece then a destination, or ${this.prefix}chess move e2e4.`);
        this.log?.info?.(`chess started at ${this.ox},${this.oy},${this.oz}`);
    }

    async positionOf(name) {
        const bot = this.bot;
        if (!bot?.core || bot.core.ready !== true || typeof bot.core.runTracked !== 'function') return null;
        for (let attempt = 0; attempt < POSITION_ATTEMPTS; attempt++) {
            const output = await bot.core.runTracked(`data get entity ${name} Pos`, { delay: 250 }).catch(() => null);
            const match = /\[\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*\]/.exec(String(output || ''));
            if (match) {
                return {
                    x: Math.floor(Number(match[1])),
                    y: Math.floor(Number(match[2])),
                    z: Math.floor(Number(match[3]))
                };
            }
            if (/no (?:entity|player) (?:was |could be )?found|that player does not exist/i.test(String(output || ''))) return null;
            if (attempt < POSITION_ATTEMPTS - 1) {
                try { bot.core.refill?.('chess'); } catch { /* a refill is never fatal */ }
                await sleep(POSITION_RETRY_MS);
            }
        }
        return null;
    }

    resign(name, uuid) {
        if (!['RUNNING', 'LOBBY', 'LOCATING', 'BUILDING'].includes(this.state)) {
            this.feedback(name, 'No chess game running.');
            return;
        }
        const color = this.colorOf(uuid, name);
        if (!color && !this.isManager(name, uuid)) {
            this.feedback(name, 'You are not in this chess game.');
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
            this.feedback(name, 'No chess game running.');
            return;
        }
        this.finish(`Chess stopped by ${name}.`, true);
    }

    status(name) {
        if (this.state === 'IDLE') {
            this.feedback(name, 'No chess game running.');
            return;
        }
        let message = `Chess ${this.state.toLowerCase()} | White: ${n(this.whiteName)} Black: ${n(this.blackName)}`;
        if (this.state === 'RUNNING') {
            message += ` | Turn: ${label(this.turn)}`;
            if (this.selR >= 0) message += ` | selected: ${sqName(this.selR, this.selF)}`;
        }
        this.feedback(name, message);
    }

    debug(name) {
        const tag = this.token ? this.tag() : '-';
        this.feedback(name, `Chess debug: ${this.state} tag=${tag} origin=${this.ox},${this.oy},${this.oz} turn=${this.turn}`);
        if (this.token) {
            for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) this.summonHitbox(r, f);
            this.log?.info?.(`chess debug respawned hitboxes tag=${tag}`);
        }
    }

    handleMove(name, uuid, arg) {
        if (this.state !== 'RUNNING') {
            this.feedback(name, 'No chess game running.');
            return;
        }
        const color = this.colorOf(uuid, name);
        if (!color) {
            this.feedback(name, 'You are not in this chess game.');
            return;
        }
        if (color !== this.turn) {
            this.feedback(name, `It's ${label(this.turn)}'s turn (${this.nameOf(this.turn)}).`);
            return;
        }
        if (!arg || !String(arg).trim()) {
            this.feedback(name, `Usage: ${this.prefix}chess move <e2e4>`);
            return;
        }
        const text = String(arg).trim().toLowerCase().replace(/\s+/g, '');
        if (text.length < 4) {
            this.feedback(name, `Usage: ${this.prefix}chess move <e2e4>`);
            return;
        }
        const ff = text.charCodeAt(0) - 97;
        const fr = text.charCodeAt(1) - 49;
        const tf = text.charCodeAt(2) - 97;
        const tr = text.charCodeAt(3) - 49;
        if (!onBoard(fr, ff) || !onBoard(tr, tf)) {
            this.feedback(name, 'Invalid square. Use e.g. e2e4.');
            return;
        }
        const move = this.findLegalMove(fr, ff, tr, tf, 'QUEEN');
        if (!move) {
            this.feedback(name, `Illegal move: ${sqName(fr, ff)}${sqName(tr, tf)}`);
            return;
        }
        this.applyAndRender(move, color);
    }

    handleChatLine(text) {
        if (!text) return false;
        if (text.includes(CLICK_PREFIX)) return this.handleClickMarker(text);
        return false;
    }

    handleClickMarker(text) {
        if (this.state !== 'RUNNING') return false;
        const index = text.indexOf(CLICK_PREFIX);
        if (index < 0) return false;
        const payload = text.slice(index + CLICK_PREFIX.length).trim();
        const parts = payload.split('|', 3);
        if (parts.length < 2) return true;
        const whoRaw = parts[0].trim();
        const sqRaw = parts[1].trim();
        const sq = this.parseSquare(sqRaw);
        if (!sq) return true;
        const who = parseUuid(whoRaw);
        let whoName = who ? null : cleanName(whoRaw);
        if (!who && (!whoName || whoName === '[]' || whoName === '{}' || whoName === 'null')) return true;
        let resolvedName = whoName;
        if (who) {
            const players = this.bot?.online instanceof Map ? [...this.bot.online.values()] : [];
            const found = players.find(player => parseUuid(player?.uuid) === who);
            if (found?.name) resolvedName = found.name;
        }
        let color = this.colorOf(who, resolvedName);
        if (!color && resolvedName) color = this.bindByName(who, resolvedName);
        if (!color) {
            if (resolvedName) {
                this.feedback(resolvedName, `Chess: you are not in this game (White: ${n(this.whiteName)}, Black: ${n(this.blackName)}).`);
            }
            return true;
        }
        if (color !== this.turn) {
            this.feedback(this.nameOf(color), `It's ${label(this.turn)}'s turn (${this.nameOf(this.turn)}).`);
            return true;
        }
        const key = `${who || String(resolvedName || '').toLowerCase()}:${sq}:${Math.floor(Date.now() / 300)}`;
        if (this.recentClicks.has(key)) return true;
        this.recentClicks.add(key);
        const timer = setTimeout(() => this.recentClicks.delete(key), 450);
        timer.unref?.();
        const f = sq.charCodeAt(0) - 97;
        const r = sq.charCodeAt(1) - 49;
        if (!onBoard(r, f)) return true;
        const piece = this.board[r][f];
        if (this.selR < 0) {
            if (piece && piece.color === color) {
                this.selR = r;
                this.selF = f;
                this.feedback(this.nameOf(color), `Selected ${sqName(r, f)} (${piece.type.toLowerCase()}). Click destination.`);
            } else {
                this.feedback(this.nameOf(color), `Select one of your pieces (${label(color)}).`);
            }
            return true;
        }
        if (r === this.selR && f === this.selF) {
            this.selR = -1;
            this.selF = -1;
            this.feedback(this.nameOf(color), 'Selection cleared.');
            return true;
        }
        if (piece && piece.color === color) {
            this.selR = r;
            this.selF = f;
            this.feedback(this.nameOf(color), `Selected ${sqName(r, f)}.`);
            return true;
        }
        const move = this.findLegalMove(this.selR, this.selF, r, f, 'QUEEN');
        if (!move) {
            this.feedback(this.nameOf(color), `Illegal move ${sqName(this.selR, this.selF)}->${sqName(r, f)}. Selection cleared.`);
            this.selR = -1;
            this.selF = -1;
            return true;
        }
        this.selR = -1;
        this.selF = -1;
        this.applyAndRender(move, color);
        return true;
    }

    applyAndRender(move, color) {
        const moving = this.board[move.fr][move.ff];
        const captured = this.board[move.tr][move.tf];
        this.board[move.tr][move.tf] = moving;
        this.board[move.fr][move.ff] = null;
        if (move.promotion && moving && moving.type === 'PAWN') {
            this.board[move.tr][move.tf] = { color, type: move.promotion };
        }
        this.renderSquare(move.fr, move.ff);
        this.renderSquare(move.tr, move.tf);
        this.turn = other(color);
        const cap = captured ? ` captures ${captured.type.toLowerCase()}` : '';
        const promo = move.promotion ? ` (promotes to ${move.promotion.toLowerCase()})` : '';
        this.announce(`Chess: ${label(color)} ${sqName(move.fr, move.ff)}->${sqName(move.tr, move.tf)}${cap}${promo}. `
            + `${label(this.turn)}'s turn.`);
        const opp = this.turn;
        if (this.isInCheckBoard(this.board, opp) && !this.hasAnyLegalMove(opp)) {
            this.finish(`Checkmate! ${label(color)} (${this.nameOf(color)}) wins.`, true);
            return;
        }
        if (!this.isInCheckBoard(this.board, opp) && !this.hasAnyLegalMove(opp)) {
            this.finish('Stalemate! Draw.', true);
            return;
        }
        if (this.isInCheckBoard(this.board, opp)) {
            this.announce(`Check! ${label(opp)} (${this.nameOf(opp)}) is in check.`);
        }
    }

    resetBoard() {
        this.board = Chess.emptyBoard();
        const back = ['ROOK', 'KNIGHT', 'BISHOP', 'QUEEN', 'KING', 'BISHOP', 'KNIGHT', 'ROOK'];
        for (let f = 0; f < 8; f++) {
            this.board[0][f] = { color: 'WHITE', type: back[f] };
            this.board[1][f] = { color: 'WHITE', type: 'PAWN' };
            this.board[6][f] = { color: 'BLACK', type: 'PAWN' };
            this.board[7][f] = { color: 'BLACK', type: back[f] };
        }
    }

    buildBoard() {
        const { x, y, z } = { x: this.ox, y: this.oy, z: this.oz };
        this.send(`fill ${x} ${y} ${z} ${x + 7} ${y} ${z + 7} spruce_planks`);
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
            if ((r + f) % 2 === 1) this.send(`setblock ${x + f} ${y} ${z + r} quartz_block`);
        }
        this.send(`fill ${x} ${y + 1} ${z} ${x + 7} ${y + 1} ${z + 7} air`);
        const wx = f => x + f;
        const wz = r => z + r;
        this.send(`fill ${wx(-1)} ${y} ${wz(-1)} ${wx(8)} ${y} ${wz(-1)} dark_oak_planks`);
        this.send(`fill ${wx(-1)} ${y} ${wz(8)} ${wx(8)} ${y} ${wz(8)} dark_oak_planks`);
        this.send(`fill ${wx(-1)} ${y} ${wz(0)} ${wx(-1)} ${y} ${wz(7)} dark_oak_planks`);
        this.send(`fill ${wx(8)} ${y} ${wz(0)} ${wx(8)} ${y} ${wz(7)} dark_oak_planks`);
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) this.renderSquare(r, f);
        this.summonHitboxes();
    }

    renderSquare(r, f) {
        const piece = this.board[r][f];
        if (!piece) {
            this.send(`setblock ${this.ox + f} ${this.oy + 1} ${this.oz + r} air`);
        } else {
            this.send(`setblock ${this.ox + f} ${this.oy + 1} ${this.oz + r} `
                + `${headBlock(piece.color === 'WHITE', piece.type, this.version())}`);
        }
    }

    version() {
        return this.bot?.client?.version || this.bot?.version || null;
    }

    highlight(r, f, on) {
        const block = on ? 'lime_stained_glass' : ((r + f) % 2 === 0 ? 'spruce_planks' : 'quartz_block');
        this.send(`setblock ${this.ox + f} ${this.oy} ${this.oz + r} ${block}`);
    }

    summonHitboxes() {
        this.send(`kill @e[tag=${this.tag()},type=minecraft:interaction]`);
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) this.summonHitbox(r, f);
    }

    summonHitbox(r, f) {
        const sq = sqName(r, f);
        this.send(`summon minecraft:interaction ${this.ox + f + 0.5} ${this.oy + 1.2} ${this.oz + r + 0.5} `
            + `{Tags:["gchess","${this.tag()}","gchess_sq_${sq}"],width:0.3125f,height:0.3125f,response:1b,`
            + `custom_data:{sq:"${sq}",game:"${this.token}"}}`);
    }

    startTick() {
        this.stopTick();
        this.tickTimer = setInterval(() => {
            try { this.pulseClicks(); } catch (error) {
                this.log?.warn?.(`chess tick failed: ${error.message}`);
            }
        }, 100);
        this.tickTimer.unref?.();
    }

    stopTick() {
        if (this.tickTimer) {
            clearInterval(this.tickTimer);
            this.tickTimer = null;
        }
    }

    pulseClicks() {
        if (!this.ready()) return;
        if (this.state !== 'RUNNING' || !this.token) return;
        const bn = this.botName();
        if (!bn) return;
        const use = `@e[type=minecraft:interaction,tag=${this.tag()},nbt={interaction:{}},limit=1,sort=nearest]`;
        const message = `[{"text":${JSON.stringify(CLICK_PREFIX)}},`
            + `{"nbt":"interaction.player","entity":${JSON.stringify(use)}},`
            + `{"text":"|"},{"nbt":"Pos","entity":${JSON.stringify(use)}}]`;
        this.send(`tellraw ${bn} ${message}`);
        this.send(`data remove entity ${use} interaction`);
    }

    cleanupOnDisconnect() {
        if (this.state === 'IDLE') return;
        this.stopTick();
        const tag = this.token ? this.tag() : null;
        this.clearQueue();
        if (tag) this.send(`kill @e[tag=${tag}]`);
        this.resetToIdle();
    }

    finish(message, announce) {
        if (this.state === 'IDLE') return;
        this.stopTick();
        const tag = this.token ? this.tag() : null;
        this.clearQueue();
        if (tag) this.send(`kill @e[tag=${tag}]`);
        if (announce && message) this.announce(message);
        else if (message) this.log?.info?.(message);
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

    colorOf(uuid, name) {
        const id = parseUuid(uuid);
        if (id) {
            if (this.whiteId && id === this.whiteId) return 'WHITE';
            if (this.blackId && id === this.blackId) return 'BLACK';
        }
        const cleaned = cleanName(name);
        if (cleaned) {
            if (this.whiteName && cleaned.toLowerCase() === this.whiteName.toLowerCase()) return 'WHITE';
            if (this.blackName && cleaned.toLowerCase() === this.blackName.toLowerCase()) return 'BLACK';
        }
        return null;
    }

    bindByName(who, name) {
        const cleaned = cleanName(name);
        if (!cleaned) return null;
        if (this.whiteName && cleaned.toLowerCase() === this.whiteName.toLowerCase()) {
            if (who && this.whiteId !== who) this.whiteId = who;
            return 'WHITE';
        }
        if (this.blackName && cleaned.toLowerCase() === this.blackName.toLowerCase()) {
            if (who && this.blackId !== who) this.blackId = who;
            return 'BLACK';
        }
        return null;
    }

    nameOf(color) {
        return color === 'WHITE' ? n(this.whiteName) : n(this.blackName);
    }

    parseSquare(raw) {
        if (!raw) return null;
        const text = String(raw).toLowerCase();
        const direct = /[a-h][1-8]/.exec(text);
        if (direct) return direct[0];
        const match = /(-?\d+(?:\.\d+)?)d?\s*,\s*(-?\d+(?:\.\d+)?)d?\s*,\s*(-?\d+(?:\.\d+)?)d?/.exec(text);
        if (!match) return null;
        const x = Number(match[1]);
        const z = Number(match[3]);
        const f = Math.round(x - 0.5) - this.ox;
        const r = Math.round(z - 0.5) - this.oz;
        return onBoard(r, f) ? sqName(r, f) : null;
    }

    findLegalMove(fr, ff, tr, tf, promotion) {
        for (const move of this.legalMovesFrom(fr, ff)) {
            if (move.tr === tr && move.tf === tf) {
                if (!move.promotion || move.promotion === promotion) return move;
            }
        }
        return null;
    }

    hasAnyLegalMove(color) {
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
            const piece = this.board[r][f];
            if (piece && piece.color === color && this.legalMovesFrom(r, f).length) return true;
        }
        return false;
    }

    legalMovesFrom(r, f) {
        const piece = this.board[r][f];
        if (!piece) return [];
        const moves = this.pseudoMoves(r, f, piece);
        return moves.filter(move => {
            const copy = this.copyBoard(this.board);
            this.applyRaw(copy, move);
            return !this.isInCheckBoard(copy, piece.color);
        });
    }

    pseudoMoves(r, f, piece) {
        const moves = [];
        if (piece.type === 'PAWN') this.pawnMoves(r, f, piece, moves);
        else if (piece.type === 'KNIGHT') this.knightMoves(r, f, piece, moves);
        else if (piece.type === 'BISHOP') this.slideMoves(r, f, piece, moves, [[1, 1], [1, -1], [-1, 1], [-1, -1]]);
        else if (piece.type === 'ROOK') this.slideMoves(r, f, piece, moves, [[1, 0], [-1, 0], [0, 1], [0, -1]]);
        else if (piece.type === 'QUEEN') this.slideMoves(r, f, piece, moves, [[1, 1], [1, -1], [-1, 1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]]);
        else if (piece.type === 'KING') this.kingMoves(r, f, piece, moves);
        return moves;
    }

    pawnMoves(r, f, piece, moves) {
        const dir = piece.color === 'WHITE' ? 1 : -1;
        const start = piece.color === 'WHITE' ? 1 : 6;
        const promoRank = piece.color === 'WHITE' ? 7 : 0;
        const nr = r + dir;
        if (onBoard(nr, f) && !this.board[nr][f]) {
            this.addPawnMove(moves, r, f, nr, f, promoRank);
            const nr2 = r + 2 * dir;
            if (r === start && onBoard(nr2, f) && !this.board[nr2][f]) moves.push({ fr: r, ff: f, tr: nr2, tf: f, promotion: null });
        }
        for (const df of [-1, 1]) {
            const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const target = this.board[nr][nf];
            if (target && target.color !== piece.color) this.addPawnMove(moves, r, f, nr, nf, promoRank);
        }
    }

    addPawnMove(moves, r, f, nr, nf, promoRank) {
        moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: nr === promoRank ? 'QUEEN' : null });
    }

    knightMoves(r, f, piece, moves) {
        const deltas = [[2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [1, -2], [-1, 2], [-1, -2]];
        for (const [dr, df] of deltas) {
            const nr = r + dr; const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const target = this.board[nr][nf];
            if (!target || target.color !== piece.color) moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: null });
        }
    }

    kingMoves(r, f, piece, moves) {
        for (let dr = -1; dr <= 1; dr++) for (let df = -1; df <= 1; df++) {
            if (dr === 0 && df === 0) continue;
            const nr = r + dr; const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const target = this.board[nr][nf];
            if (!target || target.color !== piece.color) moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: null });
        }
    }

    slideMoves(r, f, piece, moves, dirs) {
        for (const [dr, df] of dirs) {
            let nr = r + dr; let nf = f + df;
            while (onBoard(nr, nf)) {
                const target = this.board[nr][nf];
                if (!target) {
                    moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: null });
                } else {
                    if (target.color !== piece.color) moves.push({ fr: r, ff: f, tr: nr, tf: nf, promotion: null });
                    break;
                }
                nr += dr; nf += df;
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
        if (moving && moving.type === 'PAWN' && move.promotion) {
            board[move.tr][move.tf] = { color: moving.color, type: move.promotion };
        }
    }

    isInCheckBoard(board, color) {
        let kr = -1; let kf = -1;
        for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
            const piece = board[r][f];
            if (piece && piece.color === color && piece.type === 'KING') { kr = r; kf = f; }
        }
        if (kr < 0) return true;
        return this.squareAttackedBy(board, kr, kf, other(color));
    }

    squareAttackedBy(board, r, f, attacker) {
        const dir = attacker === 'WHITE' ? 1 : -1;
        for (const df of [-1, 1]) {
            const pr = r - dir; const pf = f - df;
            if (!onBoard(pr, pf)) continue;
            const piece = board[pr][pf];
            if (piece && piece.color === attacker && piece.type === 'PAWN') return true;
        }
        const knightDeltas = [[2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [1, -2], [-1, 2], [-1, -2]];
        for (const [dr, df] of knightDeltas) {
            const nr = r + dr; const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const piece = board[nr][nf];
            if (piece && piece.color === attacker && piece.type === 'KNIGHT') return true;
        }
        for (let dr = -1; dr <= 1; dr++) for (let df = -1; df <= 1; df++) {
            if (dr === 0 && df === 0) continue;
            const nr = r + dr; const nf = f + df;
            if (!onBoard(nr, nf)) continue;
            const piece = board[nr][nf];
            if (piece && piece.color === attacker && piece.type === 'KING') return true;
        }
        for (const [dr, df] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            if (this.sliderHits(board, r, f, dr, df, attacker, 'BISHOP')) return true;
        }
        for (const [dr, df] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            if (this.sliderHits(board, r, f, dr, df, attacker, 'ROOK')) return true;
        }
        return false;
    }

    sliderHits(board, r, f, dr, df, attacker, kind) {
        let nr = r + dr; let nf = f + df;
        while (onBoard(nr, nf)) {
            const piece = board[nr][nf];
            if (piece) return piece.color === attacker && (piece.type === kind || piece.type === 'QUEEN');
            nr += dr; nf += df;
        }
        return false;
    }
}

module.exports = { Chess, parseUuid, headBlock };
