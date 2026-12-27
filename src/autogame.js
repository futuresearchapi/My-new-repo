'use strict';

// Random chat games that reward trusted rank.
//
// At most once every two hours per server, when real players are talking in
// chat (not using bot commands), the bot starts a trivia question, a hangman
// game (8 wrong guesses), a math question or a word scramble. The first player
// to answer correctly or solve the word gets trusted rank. A game starts only
// when there were at least 5 real chat messages in the last minute. The last
// start time is saved to disk, so a restart does not allow a second game inside
// the two hours.

const fs = require('node:fs');
const path = require('node:path');
const { LEVEL } = require('./permissions');
const trivia = require('./trivia');
const hangman = require('./hangman');

const MIN_INTERVAL_MS = 2 * 60 * 60 * 1000;
const ACTIVITY_WINDOW_MS = 60 * 1000;
const MIN_MESSAGES = 5;
const CHECK_MS = 60 * 1000;
const START_CHANCE = 0.15;
const GAME_TIMEOUT_MS = 10 * 60 * 1000;
const HANGMAN_MAX_GUESSES = 8;
const GAME_TYPES = ['trivia', 'hangman', 'math', 'scramble'];

const SCRAMBLE_WORDS = [
    'APPLE', 'BANANA', 'CHERRY', 'DOLPHIN', 'ELEPHANT', 'FALCON', 'GARDEN', 'HAMMER',
    'ISLAND', 'JUNGLE', 'KETTLE', 'LADDER', 'MAGNET', 'NEEDLE', 'ORANGE', 'PENGUIN',
    'QUARTZ', 'RABBIT', 'SADDLE', 'TURTLE', 'UMBRELLA', 'VILLAGE', 'WALNUT', 'YELLOW',
    'ZEBRA', 'ANCHOR', 'BRIDGE', 'CANDLE', 'DRAGON', 'ENGINE', 'FOREST', 'ROCKET'
];

function shuffleWord(word) {
    const letters = word.split('');
    for (let i = letters.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [letters[i], letters[j]] = [letters[j], letters[i]];
    }
    return letters.join('');
}

function mathQuestion() {
    const a = 1 + Math.floor(Math.random() * 20);
    const b = 1 + Math.floor(Math.random() * 20);
    if (Math.random() < 0.5) {
        return { prompt: `${a} + ${b}`, answer: String(a + b) };
    }
    const high = Math.max(a, b);
    const low = Math.min(a, b);
    return { prompt: `${high} - ${low}`, answer: String(high - low) };
}

function scrambleQuestion() {
    const word = SCRAMBLE_WORDS[Math.floor(Math.random() * SCRAMBLE_WORDS.length)];
    let scrambled = shuffleWord(word);
    for (let tries = 0; scrambled === word && tries < 10; tries++) {
        scrambled = shuffleWord(word);
    }
    return { prompt: scrambled, answer: word };
}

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
        this.minMessages = MIN_MESSAGES;
        this.checkMs = CHECK_MS;
        this.startChance = START_CHANCE;
        this.gameTimeoutMs = GAME_TIMEOUT_MS;
        this.lastStarted = this.load();
        this.activity = new Map(); // bot id -> recent real chat times
        this.active = new Map(); // bot id -> { type, startedAt, answer? }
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

    recentActivity(id, now = this.now()) {
        const times = this.activity.get(id) || [];
        const recent = times.filter(at => now - at <= this.activityWindowMs);
        if (recent.length) this.activity.set(id, recent);
        else this.activity.delete(id);
        return recent;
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
        if (typeof this.permissions?.levelFor === 'function'
            && this.permissions.levelFor({ name: parsed.username, seenName: parsed.username, uuid: parsed.uuid }) === LEVEL.NOBODY) {
            return false;
        }

        const now = this.now();
        const recent = this.recentActivity(bot.id, now);
        recent.push(now);
        this.activity.set(bot.id, recent);

        const game = this.active.get(bot.id);
        if (game?.answer && lower === game.answer.toLowerCase()) {
            this.active.delete(bot.id);
            this.award(bot, game.type, { name: parsed.username, uuid: parsed.uuid });
        }
        return true;
    }

    tick() {
        const now = this.now();
        for (const id of [...this.activity.keys()]) this.recentActivity(id, now);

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
                else if (game.type === 'hangman') hangman.setFinishHandler(null);
                this.active.delete(id);
            }
        }

        for (const bot of bots) {
            if (bot?.state !== 'ready') continue;
            if (this.active.has(bot.id)) continue;
            const last = this.lastStarted[bot.id] || 0;
            if (now - last < this.minIntervalMs) continue;
            const recent = this.recentActivity(bot.id, now);
            if (recent.length < this.minMessages) continue;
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
        const type = GAME_TYPES[Math.floor(Math.random() * GAME_TYPES.length)];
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

        if (type === 'hangman') {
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

        if (type === 'math') {
            const { prompt, answer } = mathQuestion();
            this.active.set(bot.id, { type, startedAt: now, answer });
            this.broadcast(bot,
                `&6Math game started! &fWhat is ${prompt}? ` +
                'First to say the answer in chat gets trusted rank.');
            return type;
        }

        const { prompt, answer } = scrambleQuestion();
        this.active.set(bot.id, { type, startedAt: now, answer });
        this.broadcast(bot,
            `&6Scramble started! &fUnscramble this word: &e${prompt}&f. ` +
            'First to say the word in chat gets trusted rank.');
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
        if (current === LEVEL.NOBODY) return;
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
    GAME_TYPES,
    MIN_INTERVAL_MS,
    ACTIVITY_WINDOW_MS,
    MIN_MESSAGES,
    GAME_TIMEOUT_MS,
    HANGMAN_MAX_GUESSES
};
