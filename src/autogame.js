'use strict';

// Random chat games that reward trusted rank.
//
// At most once every two hours per server, when real players are talking in
// chat (not using bot commands), the bot starts either a trivia question or a
// hangman game (8 wrong guesses). The first player to answer correctly or
// solve the word gets trusted rank. The last start time is saved to disk, so a
// restart does not allow a second game inside the two hours.

const fs = require('node:fs');
const path = require('node:path');
const { LEVEL } = require('./permissions');
const trivia = require('./trivia');
const hangman = require('./hangman');

const MIN_INTERVAL_MS = 2 * 60 * 60 * 1000;
const ACTIVITY_WINDOW_MS = 5 * 60 * 1000;
const CHECK_MS = 60 * 1000;
const START_CHANCE = 0.15;
const GAME_TIMEOUT_MS = 10 * 60 * 1000;
const HANGMAN_MAX_GUESSES = 8;

class AutoGame {
    constructor({ manager, registry, config, permissions, logger, file = null, now = () => Date.now() } = {}) {
        this.manager = manager;
        this.registry = registry;
        this.config = config;
        this.permissions = permissions;
        this.logger = logger;
        this.now = now;
        this.file = file || path.join(__dirname, '..', 'data', 'autogame.json');
        this.minIntervalMs = MIN_INTERVAL_MS;
        this.activityWindowMs = ACTIVITY_WINDOW_MS;
        this.checkMs = CHECK_MS;
        this.startChance = START_CHANCE;
        this.gameTimeoutMs = GAME_TIMEOUT_MS;
        this.lastStarted = this.load();
        this.activity = new Map(); // bot id -> last real chat time
        this.active = new Map(); // bot id -> { type, startedAt }
        this.timer = null;
    }

    load() {
        try {
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            const out = {};
            for (const [id, at] of Object.entries(data || {})) {
                if (Number.isFinite(at)) out[id] = at;
            }
            return out;
        } catch {
            return {};
        }
    }

    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify(this.lastStarted, null, 2));
        } catch (error) {
            this.logger?.debug?.(`autogame save failed: ${error?.message || error}`);
        }
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => this.tick(), this.checkMs);
        this.timer.unref?.();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    prefixes() {
        const list = this.config?.bot?.prefixes;
        return Array.isArray(list) ? list.filter(Boolean).map(prefix => String(prefix).toLowerCase()) : [];
    }

    // Real player chat only. Command lines (the bot prefix, or a slash command)
    // are not chat activity, so a server where nobody talks never gets a game.
    noteChat(bot, event) {
        if (!bot?.id || !event) return false;
        if (event.real !== true) return false;
        const parsed = event.parsed;
        const username = String(parsed?.username || '').trim();
        const message = String(parsed?.message || '').trim();
        if (!username || !message) return false;
        const lowerName = username.toLowerCase();
        const botName = String(bot.server?.username || '').toLowerCase();
        if ((botName && lowerName === botName)
            || ['server', 'console', 'system'].includes(lowerName)) return false;
        if (message.startsWith('/')) return false;
        const lower = message.toLowerCase();
        if (this.prefixes().some(prefix => lower.startsWith(prefix))) return false;

        this.activity.set(bot.id, this.now());
        return true;
    }

    tick() {
        const now = this.now();
        for (const [id, at] of this.activity) {
            if (now - at > this.activityWindowMs) this.activity.delete(id);
        }

        const bots = this.manager?.bots instanceof Map ? [...this.manager.bots.values()] : [];
        const botIds = new Set(bots.map(bot => bot.id));

        // Expire games nobody finished and drop games for bots that are gone.
        for (const [id, game] of [...this.active]) {
            if (!botIds.has(id)) {
                this.active.delete(id);
                continue;
            }
            if (now - game.startedAt > this.gameTimeoutMs) {
                const bot = this.manager.bots.get(id);
                if (game.type === 'trivia') trivia.stop(bot);
                else hangman.setFinishHandler(null);
                this.active.delete(id);
            }
        }

        for (const bot of bots) {
            if (bot?.state !== 'ready') continue;
            if (this.active.has(bot.id)) continue;
            const last = this.lastStarted[bot.id] || 0;
            if (now - last < this.minIntervalMs) continue;
            const spokeAt = this.activity.get(bot.id);
            if (!spokeAt || now - spokeAt > this.activityWindowMs) continue;
            if (Math.random() >= this.startChance) continue;
            this.startGame(bot);
        }
    }

    broadcast(bot, text) {
        try {
            return this.registry.reply(bot, null, text, 'autogame', null, '@a');
        } catch (error) {
            this.logger?.debug?.(`autogame broadcast failed: ${error?.message || error}`);
            return false;
        }
    }

    startGame(bot) {
        const now = this.now();
        const type = Math.random() < 0.5 ? 'trivia' : 'hangman';
        this.lastStarted[bot.id] = now;
        this.save();
        this.activity.delete(bot.id);
        this.active.set(bot.id, { type, startedAt: now });

        if (type === 'trivia') {
            const item = trivia.start(bot, {
                onCorrect: ({ player }) => {
                    this.active.delete(bot.id);
                    this.award(bot, 'trivia', player);
                },
                onWrong: () => {
                    this.active.delete(bot.id);
                }
            });
            this.broadcast(bot, trivia.questionParts(item, this.config?.bot?.prefixes?.[0] || ''));
            return type;
        }

        hangman.setFinishHandler(({ username, uuid, won }) => {
            this.active.delete(bot.id);
            if (won) this.award(bot, 'hangman', { name: username, uuid });
        });
        hangman.startGame(HANGMAN_MAX_GUESSES);
        this.broadcast(bot,
            `&6Hangman started! &fGuess one capital letter in chat. ` +
            `You have ${HANGMAN_MAX_GUESSES} wrong guesses. First to solve it gets trusted rank.`);
        return type;
    }

    award(bot, type, player) {
        const name = String(player?.name || '').trim();
        if (!name) return;
        const uuid = player?.uuid || null;
        let current = LEVEL.PUBLIC;
        try {
            current = this.permissions?.levelFor?.({ name, uuid }) ?? LEVEL.PUBLIC;
        } catch { /* treat as public */ }
        if (current < LEVEL.TRUSTED) {
            this.permissions?.grant?.(name, LEVEL.TRUSTED, 'game', uuid);
            this.broadcast(bot, `&a${name} won the ${type} game and got trusted rank!`);
        } else {
            this.broadcast(bot, `&a${name} won the ${type} game!`);
        }
    }
}

module.exports = {
    AutoGame,
    MIN_INTERVAL_MS,
    ACTIVITY_WINDOW_MS,
    GAME_TIMEOUT_MS,
    HANGMAN_MAX_GUESSES
};
