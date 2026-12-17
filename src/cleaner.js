'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tellraw = require('./minecraft/tellraw');

// The cleaner runs every 30 minutes by default. The on/off state is saved per
// server in data/cleaner.json, so a restart keeps the same choice.
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
const ENTITY_COMMANDS = ['de', 'kill @e[type=!player]'];
const VALID_OBJECTIVE = /^[A-Za-z0-9_.+-]+$/;
const VALID_STORAGE = /^[A-Za-z0-9_.-]+(?::[A-Za-z0-9_./-]+)?$/;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function unique(items) {
    const out = [];
    for (const item of items) {
        if (item && !out.includes(item)) out.push(item);
    }
    return out;
}

// Skips a quoted SNBT string starting at `index`, returning the index after it.
function skipQuoted(text, index) {
    const quote = text[index];
    let i = index + 1;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }
        i += 1;
        if (ch === quote) break;
    }
    return i;
}

// Reads the top-level keys of the root compound printed by `/data get storage`.
// Values may be nested, so commas inside them are skipped.
function parseStorageKeys(output) {
    const text = String(output ?? '').replace(/\u00a7[0-9a-fk-or]/gi, '');
    const start = text.indexOf('{');
    if (start === -1) return [];

    let depth = 0;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '"') {
            i = skipQuoted(text, i) - 1;
            continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
                end = i;
                break;
            }
        }
    }
    if (end === -1) return [];

    const body = text.slice(start + 1, end);
    const keys = [];
    let i = 0;
    const skipWs = () => {
        while (i < body.length && /\s/.test(body[i])) i += 1;
    };

    while (i < body.length) {
        skipWs();
        if (i >= body.length) break;
        if (body[i] === ',') {
            i += 1;
            continue;
        }

        let key = '';
        if (body[i] === '"' || body[i] === "'") {
            const quote = body[i];
            i += 1;
            while (i < body.length) {
                const ch = body[i];
                if (ch === '\\' && i + 1 < body.length) {
                    key += body[i + 1];
                    i += 2;
                    continue;
                }
                i += 1;
                if (ch === quote) break;
                key += ch;
            }
        } else {
            const begin = i;
            while (i < body.length && body[i] !== ':' && !/[\s,{}\[\]]/.test(body[i])) i += 1;
            key = body.slice(begin, i).trim();
        }
        if (key) keys.push(key);

        skipWs();
        if (body[i] === ':') i += 1;
        let valueDepth = 0;
        while (i < body.length) {
            const ch = body[i];
            if (ch === '"') {
                i = skipQuoted(body, i);
                continue;
            }
            if (ch === '{' || ch === '[' || ch === '(') valueDepth += 1;
            else if (ch === '}' || ch === ']' || ch === ')') {
                if (valueDepth > 0) valueDepth -= 1;
            } else if (ch === ',' && valueDepth === 0) {
                break;
            }
            i += 1;
        }
    }

    return unique(keys);
}

// A key with no path syntax characters can stand alone; any other key is quoted.
function nbtPathKey(key) {
    return /^[A-Za-z0-9_+-]+$/.test(key) ? key : JSON.stringify(key);
}

// Parses the plain text output of `/scoreboard objectives list`. Older servers
// list one objective per line; newer ones put display names in brackets.
function parseScoreboardList(output) {
    const text = String(output ?? '').replace(/\u00a7[0-9a-fk-or]/gi, '').trim();
    if (!text) return [];
    if (/no objectives|there are 0\b/i.test(text)) return [];

    const names = [];
    let hadDash = false;
    for (const match of text.matchAll(/^\s*-\s*([A-Za-z0-9_.+-]+)\s*:/gm)) {
        hadDash = true;
        names.push(match[1]);
    }

    const brackets = [...text.matchAll(/\[([^\]]+)\]/g)].map(match => match[1].trim());
    const hadBrackets = brackets.length > 0;
    for (const item of brackets) {
        if (VALID_OBJECTIVE.test(item)) names.push(item);
    }

    if (!names.length && !hadDash && !hadBrackets) {
        const colon = text.indexOf(':');
        const tail = colon === -1 ? text : text.slice(colon + 1);
        for (const part of tail.split(/[,\n]/)) {
            const token = part.trim().split(/\s+/)[0]?.replace(/^\[|\]$/g, '');
            if (token && VALID_OBJECTIVE.test(token)) names.push(token);
        }
    }

    return unique(names);
}

class ServerCleaner {
    constructor({ bot, storePath, logger }) {
        this.bot = bot;
        this.storePath = storePath;
        this.log = logger;
        this.timer = null;
        this.running = false;
    }

    loadAll() {
        try {
            if (!fs.existsSync(this.storePath)) return {};
            const raw = fs.readFileSync(this.storePath, 'utf8');
            if (!raw.trim()) return {};
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (error) {
            this.log?.warn(`cleaner: could not read ${this.storePath} (${error.message})`);
            return {};
        }
    }

    saveAll(all) {
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
        fs.writeFileSync(this.storePath, `${JSON.stringify(all, null, 4)}\n`, 'utf8');
    }

    normalize(raw) {
        const data = raw && typeof raw === 'object' ? raw : {};
        const interval = Number(data.intervalMs);
        return {
            enabled: data.enabled !== false,
            intervalMs: Number.isFinite(interval) && interval > 0 ? Math.floor(interval) : DEFAULT_INTERVAL_MS
        };
    }

    getServerData() {
        const all = this.loadAll();
        return this.normalize(all[this.bot.id]);
    }

    updateServerData(updateFn) {
        const all = this.loadAll();
        const data = this.normalize(all[this.bot.id]);
        updateFn(data);
        all[this.bot.id] = this.normalize(data);
        this.saveAll(all);
        return all[this.bot.id];
    }

    isEnabled() {
        return this.getServerData().enabled;
    }

    on() {
        this.updateServerData(data => { data.enabled = true; });
        this.start();
        return true;
    }

    off() {
        this.updateServerData(data => { data.enabled = false; });
        this.stop();
        return true;
    }

    toggle() {
        const next = !this.isEnabled();
        if (next) this.on();
        else this.off();
        return next;
    }

    start() {
        this.stop();
        if (!this.bot || this.bot.destroyed) return false;
        const data = this.getServerData();
        if (!data.enabled) return false;

        this.timer = setInterval(() => {
            if (!this.bot || this.bot.destroyed || this.bot.state !== 'ready') return;
            this.runNow().catch(error => {
                this.log?.warn?.(`server cleaner failed: ${error?.message || error}`);
            });
        }, data.intervalMs);
        this.timer.unref?.();
        return true;
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    destroy() {
        this.stop();
    }

    run(command) {
        const text = String(command ?? '').trim().replace(/^\/+/, '');
        if (!text) return false;
        try {
            return Boolean(this.bot?.chat(`/${text}`));
        } catch {
            return false;
        }
    }

    announce(text) {
        const component = tellraw.colorize(text) || { text: String(text) };
        const version = this.bot?.client?.version || null;
        const command = tellraw.command('@a', component, version);
        try {
            return Boolean(this.bot?.chat(command));
        } catch {
            return false;
        }
    }

    async tabNames(text, validator) {
        if (typeof this.bot?.tabComplete !== 'function') return [];
        let matches = [];
        try {
            matches = await this.bot.tabComplete(text);
        } catch {
            matches = [];
        }
        const out = [];
        for (const raw of Array.isArray(matches) ? matches : []) {
            const name = String(raw ?? '').trim().replace(/^\/+/, '');
            if (name && validator.test(name) && !out.includes(name)) out.push(name);
        }
        return out;
    }

    async runNow() {
        if (this.running) return { ok: false, error: 'The server cleaner is already running.' };
        if (!this.bot || this.bot.destroyed) return { ok: false, error: 'No bot is loaded.' };
        if (this.bot.state !== 'ready') return { ok: false, error: 'The bot is not connected.' };
        const core = this.bot.core;
        if (!core || core.ready !== true) return { ok: false, error: 'Core is not ready.' };

        this.running = true;
        try {
            this.announce('&6[Cleaner] &eServer cleaner: clearing all entities');
            let entities = 0;
            for (const command of ENTITY_COMMANDS) {
                if (this.run(command)) entities += 1;
            }

            this.announce('&6[Cleaner] &eServer cleaner: clearing all data storage');
            const storages = await this.tabNames('/data get storage ', VALID_STORAGE);
            let clearedStorages = 0;
            for (const storage of storages) {
                let keys = [];
                if (typeof core.runTracked === 'function') {
                    try {
                        keys = parseStorageKeys(await core.runTracked(`data get storage ${storage}`));
                    } catch {
                        keys = [];
                    }
                }
                for (const key of keys) {
                    if (this.run(`data remove storage ${storage} ${nbtPathKey(key)}`)) clearedStorages += 1;
                    await sleep(20);
                }
            }

            this.announce('&6[Cleaner] &eServer cleaner: clearing all scoreboards');
            let listed = [];
            if (typeof core.runTracked === 'function') {
                try {
                    listed = parseScoreboardList(await core.runTracked('scoreboard objectives list'));
                } catch {
                    listed = [];
                }
            }
            const completed = await this.tabNames('/scoreboard objectives remove ', VALID_OBJECTIVE);
            const objectives = completed.length ? completed : listed;
            let scoreboards = 0;
            for (const objective of objectives) {
                if (this.run(`scoreboard objectives remove ${objective}`)) scoreboards += 1;
                await sleep(20);
            }

            this.log?.info?.(`server cleaner: ${entities} entity command(s), ` +
                `${clearedStorages} storage(s), ${scoreboards} scoreboard(s)`);
            return {
                ok: true,
                entities,
                storages: clearedStorages,
                scoreboards
            };
        } catch (error) {
            return { ok: false, error: String(error?.message || error) };
        } finally {
            this.running = false;
        }
    }
}

module.exports = { ServerCleaner, DEFAULT_INTERVAL_MS, parseScoreboardList, parseStorageKeys, nbtPathKey };
