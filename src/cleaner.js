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
                if (this.run(`data remove storage ${storage}`)) clearedStorages += 1;
                await sleep(20);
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

module.exports = { ServerCleaner, DEFAULT_INTERVAL_MS, parseScoreboardList };
