'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { normalizeUuid } = require('./minecraft/uuid');
const { stripColors } = require('./minecraft/text');
const tellraw = require('./minecraft/tellraw');

function cleanName(name) {
    return stripColors(String(name || '')).trim().toLowerCase();
}

// A private player is protected from being looked into or controlled: when
// another player runs /invsee (or /essentials:invsee) on them, the bot sdoes
// that player to run /craft, and when they run the iControlU command
// /icu control (or /icontrolu:icu control), the bot tells them they may not and
// sdoes them to run /icontrolu:icu stop. The list is saved in data/private.json
// by name and uuid, so it survives restarts and rejoins.

const TRIGGER_COOLDOWN_MS = 1000;
const NAME = /^[A-Za-z0-9_]{1,16}$/;

// "/invsee target" and its Essentials namespace and alias forms.
const INVSEE = /^(?:essentials:)?(?:invsee|einvsee)\s+(\S+)/i;
// iControlU registers the literal command "icu" (namespaced icontrolu:icu).
const ICU = /^(?:icontrolu:)?(?:icu|ic)\s+control\s+(\S+)/i;

// Command echo lines the server or a chat plugin prints: the standard command
// announcement, and CommandSpy's "Player: /command" line.
const ECHO_PATTERNS = [
    /^\s*(?:\[[^\]]{0,64}\]\s*)*([A-Za-z0-9_.-]{1,32})\s+issued server command:\s*(\/.+)$/i,
    /^\s*(?:\[[^\]]{0,64}\]\s*)*([A-Za-z0-9_.-]{1,32})\s+executed command:\s*(\/.+)$/i,
    /^\s*(?:\[[^\]]{0,64}\]\s*)*([A-Za-z0-9_.-]{1,32})\s+(?:ran|used) command:?\s*(\/.+)$/i,
    /^\s*([A-Za-z0-9_.-]{1,32}):\s*(\/.+)$/
];

// The command a private target's action triggers, and the kind of action.
function parseAction(message) {
    const text = stripColors(String(message || '')).trim()
        .replace(/^[/*]+/, '')
        .trim();
    if (!text) return null;
    const inv = INVSEE.exec(text);
    if (inv) return { kind: 'invsee', target: inv[1], run: 'craft' };
    const icu = ICU.exec(text);
    if (icu) return { kind: 'icu', target: icu[1], run: 'icontrolu:icu stop' };
    return null;
}

class PrivateMode {
    constructor({ bot, storePath, logger }) {
        this.bot = bot;
        this.storePath = storePath;
        this.log = logger;
        this.lastTrigger = new Map();
    }

    loadAll() {
        try {
            if (!fs.existsSync(this.storePath)) return {};
            const raw = fs.readFileSync(this.storePath, 'utf8');
            if (!raw.trim()) return {};
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (error) {
            this.log?.warn?.(`private: could not read ${this.storePath} (${error.message})`);
            return {};
        }
    }

    saveAll(all) {
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
        fs.writeFileSync(this.storePath, `${JSON.stringify(all, null, 4)}\n`, 'utf8');
    }

    entries() {
        const all = this.loadAll();
        const list = Array.isArray(all.players) ? all.players : [];
        return list
            .map(entry => ({
                name: cleanName(entry?.name),
                uuid: normalizeUuid(entry?.uuid)
            }))
            .filter(entry => entry.name || entry.uuid);
    }


    uuidFor(name, online = null) {
        return normalizeUuid(online?.uuid)
            || normalizeUuid(this.bot?.uuidFor?.(name))
            || null;
    }

    matchesEntry(entry, name, uuid) {
        if (!entry) return false;
        const key = cleanName(name);
        const id = normalizeUuid(uuid);
        if (id && entry.uuid && entry.uuid === id) return true;
        return Boolean(key && entry.name && entry.name === key);
    }

    isPrivate({ name, uuid } = {}) {
        const online = this.bot?.onlinePlayer?.(name) || null;
        const id = this.uuidFor(name, online) || normalizeUuid(uuid);
        return this.entries().some(entry => this.matchesEntry(entry, name, id));
    }

    setPrivate({ name, uuid } = {}, on) {
        const clean = cleanName(name);
        const online = this.bot?.onlinePlayer?.(name) || null;
        const id = this.uuidFor(name, online) || normalizeUuid(uuid);
        if (!clean && !id) return null;

        const all = this.loadAll();
        let list = Array.isArray(all.players) ? all.players.slice() : [];
        const matches = entry => this.matchesEntry(
            { name: cleanName(entry?.name), uuid: normalizeUuid(entry?.uuid) },
            clean,
            id
        );

        if (on) {
            if (!list.some(matches)) {
                list.push({ name: clean, uuid: id });
            } else {
                list = list.map(entry => matches(entry)
                    ? { name: clean || cleanName(entry?.name), uuid: id || normalizeUuid(entry?.uuid) }
                    : entry);
            }
        } else {
            list = list.filter(entry => !matches(entry));
        }

        this.saveAll({ ...all, players: list });
        return Boolean(on);
    }

    toggle(target) {
        const next = !this.isPrivate(target);
        this.setPrivate(target, next);
        return next;
    }

    // The stored private entry a target name, nick or uuid stands for, or null.
    findPrivate(token) {
        const entries = this.entries();
        if (!entries.length) return null;
        const raw = stripColors(String(token || '')).trim().replace(/^["']|["']$/g, '');
        if (!raw) return null;

        const id = normalizeUuid(raw);
        if (id) {
            const hit = entries.find(entry => entry.uuid && entry.uuid === id);
            if (hit) return hit;
        }

        const names = new Set();
        const addName = value => {
            const key = cleanName(value);
            if (key) names.add(key);
        };
        addName(raw);

        const online = this.bot?.onlinePlayer?.(raw) || null;
        let uuid = id;
        if (online) {
            addName(online.name);
            uuid = uuid || normalizeUuid(online.uuid);
        }
        uuid = uuid || normalizeUuid(this.bot?.uuidFor?.(raw));
        const storedRow = this.bot?.store?.getPlayer?.(raw);
        if (storedRow?.uuid) uuid = uuid || normalizeUuid(storedRow.uuid);

        for (const candidate of [raw, online?.name]) {
            if (!candidate) continue;
            if (typeof this.bot?.accountFor === 'function') addName(this.bot.accountFor(candidate, uuid));
            const cached = this.bot?.realNames?.cached?.(candidate);
            if (cached) addName(cached);
        }

        if (uuid) {
            const hit = entries.find(entry => entry.uuid && entry.uuid === uuid);
            if (hit) return hit;
            if (typeof this.bot?.accountFor === 'function') addName(this.bot.accountFor(raw, uuid));
            if (typeof this.bot?.onlineNameForUUID === 'function') addName(this.bot.onlineNameForUUID(uuid));
            if (typeof this.bot?.store?.accountNameByUUID === 'function') {
                addName(this.bot.store.accountNameByUUID(uuid)?.name);
            }
            if (this.bot?.online instanceof Map) {
                for (const player of this.bot.online.values()) {
                    if (normalizeUuid(player?.uuid) !== uuid) continue;
                    addName(player.name);
                    if (typeof this.bot?.accountFor === 'function') addName(this.bot.accountFor(player.name, uuid));
                }
            }
        }

        return entries.find(entry => entry.name && names.has(entry.name)) || null;
    }

    // A plain account name the server commands can use, or null.
    accountName(value) {
        const raw = stripColors(String(value || '')).trim();
        if (!raw) return null;
        if (!NAME.test(raw)) return null;
        const online = this.bot?.onlinePlayer?.(raw) || null;
        const account = typeof this.bot?.accountFor === 'function'
            ? this.bot.accountFor(raw, online?.uuid || this.bot?.uuidFor?.(raw))
            : raw;
        const name = String(account || raw).trim();
        if (NAME.test(name)) return name;
        return raw;
    }

    run(command) {
        const text = String(command || '').replace(/^\//, '').trim();
        if (!text) return false;
        if (typeof this.bot?.chat !== 'function') return false;
        const sent = Boolean(this.bot.chat(`/${text}`));
        if (!sent) this.log?.debug?.(`private: core is not ready; held back /${text}`);
        return sent;
    }

    tellPrivate(playerName, message) {
        const uuid = normalizeUuid(this.bot?.uuidFor?.(playerName));
        const version = this.bot?.client?.version || this.bot?.config?.minecraft?.version || null;
        const target = uuid && tellraw.uuidSupported(version) ? tellraw.uuidSelector(uuid) : playerName;
        return this.run(`tellraw ${target} ${JSON.stringify({ text: message })}`);
    }

    // Handles one player command. Returns true when it targeted a private
    // player and the bot responded.
    handleCommand(runnerRaw, command) {
        const action = parseAction(command);
        if (!action) return false;
        const runner = this.accountName(runnerRaw);
        if (!runner) return false;
        const self = cleanName(this.bot?.server?.username);
        if (self && runner.toLowerCase() === self) return false;

        const hit = this.findPrivate(action.target);
        if (!hit) return false;
        if (this.matchesEntry(hit, runner, this.bot?.uuidFor?.(runner))) return false;

        const key = `${runner.toLowerCase()}|${action.kind}|${hit.uuid || hit.name}`;
        const now = Date.now();
        if (now - (this.lastTrigger.get(key) || 0) < TRIGGER_COOLDOWN_MS) return true;
        this.lastTrigger.set(key, now);

        this.log?.info?.(`private: ${runner} tried ${action.kind} on ${hit.name}; running ${action.run} as them`);
        if (action.kind === 'icu') this.tellPrivate(runner, 'You may not control that player.');
        this.run(`sudo ${runner} ${action.run}`);
        return true;
    }

    // A system chat line from the server or a chat plugin. Only lines that
    // name the runner and carry a slash command are considered.
    noteLine(line) {
        const text = stripColors(String(line || '')).trim();
        if (!text || !/\/\*?(?:[a-z0-9]+:)?(?:invsee|einvsee|icu|ic)\b/i.test(text)) return false;
        for (const pattern of ECHO_PATTERNS) {
            const match = pattern.exec(text);
            if (!match) continue;
            return this.handleCommand(match[1], match[2]);
        }
        return false;
    }

    // A player chat message that is itself a slash command.
    notePlayerCommand(username, message) {
        const text = String(message || '').trim();
        if (!text.startsWith('/')) return false;
        return this.handleCommand(username, text);
    }

    destroy() {
        this.lastTrigger.clear();
    }
}

module.exports = { PrivateMode, parseAction, INVSEE, ICU, ECHO_PATTERNS };
