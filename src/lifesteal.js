'use strict';

// Lifesteal: when one player kills another player, the victim loses 1 max
// health and the killer gains 1 max health. The server holds the attribute, so
// the bot reads the base value through its core and writes the new value back.
// Players are targeted with the same uuid selector private replies use.

const fs = require('node:fs');
const path = require('node:path');
const { normalizeUuid } = require('./minecraft/uuid');
const { stripColors } = require('./minecraft/text');
const tellraw = require('./minecraft/tellraw');

const NAME = '[A-Za-z0-9_.-]{1,32}';

// Vanilla death messages that name both the victim and the player who killed
// them. Environmental deaths mention the killer with "fighting" or "escape".
const DEATH_PATTERNS = [
    new RegExp(`^(\\S+)\\s+was killed while trying to hurt\\s+(${NAME})(?:\\s|$)`, 'i'),
    new RegExp(`^(\\S+)\\s+was killed while fighting\\s+(${NAME})(?:\\s|$)`, 'i'),
    new RegExp(`^(\\S+)\\s+.*?\\b(?:while|whilst)\\s+(?:fighting|trying to escape)\\s+(${NAME})(?:\\s|$)`, 'i'),
    new RegExp(`^(\\S+)\\s+.*?\\bdue to\\s+(${NAME})(?:\\s|$)`, 'i'),
    new RegExp(`^(\\S+)\\s+was (?:slain|shot|killed|impaled|fireballed|blown up|smashed|squashed|stung to death|frozen to death) by (?:a skull from\\s+)?(${NAME})(?:\\s|$)`, 'i')
];

function parseDeathMessage(line) {
    const text = stripColors(String(line || '')).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    for (const pattern of DEATH_PATTERNS) {
        const match = pattern.exec(text);
        if (!match) continue;
        const victim = match[1];
        const killer = match[2];
        if (!victim || !killer || victim.toLowerCase() === killer.toLowerCase()) continue;
        return { victim, killer };
    }
    return null;
}

// "Base value of attribute minecraft:max_health for entity <target> is 20.0"
function parseAttributeValue(output) {
    const text = stripColors(String(output || '')).trim();
    if (!text) return null;
    const match = /\bis\s+(-?\d+(?:\.\d+)?)\s*[.)]?$/i.exec(text)
        || /(-?\d+(?:\.\d+)?)\s*$/.exec(text);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
}

class Lifesteal {
    constructor({ bot, storePath, logger }) {
        this.bot = bot;
        this.storePath = storePath;
        this.log = logger;
        this.queue = Promise.resolve();
    }

    loadAll() {
        try {
            if (!fs.existsSync(this.storePath)) return {};
            const raw = fs.readFileSync(this.storePath, 'utf8');
            if (!raw.trim()) return {};
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (error) {
            this.log?.warn?.(`lifesteal: could not read ${this.storePath} (${error.message})`);
            return {};
        }
    }

    saveAll(all) {
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
        fs.writeFileSync(this.storePath, `${JSON.stringify(all, null, 4)}\n`, 'utf8');
    }

    getServerData() {
        const all = this.loadAll();
        const raw = all[this.bot.id];
        return { enabled: Boolean(raw && raw.enabled === true) };
    }

    updateServerData(updateFn) {
        const all = this.loadAll();
        const data = this.getServerData();
        updateFn(data);
        all[this.bot.id] = { ...(all[this.bot.id] || {}), enabled: data.enabled === true };
        this.saveAll(all);
        return { enabled: all[this.bot.id].enabled === true };
    }

    isEnabled() {
        return this.getServerData().enabled;
    }

    on() {
        this.updateServerData(data => { data.enabled = true; });
        return true;
    }

    off() {
        this.updateServerData(data => { data.enabled = false; });
        return true;
    }

    playerFor(name) {
        const online = typeof this.bot?.onlinePlayer === 'function'
            ? this.bot.onlinePlayer(name)
            : (this.bot?.online instanceof Map ? this.bot.online.get(String(name).toLowerCase()) : null);
        const uuid = normalizeUuid(online?.uuid) || normalizeUuid(this.bot?.uuidFor?.(name));
        if (!uuid) return null;
        const account = typeof this.bot?.accountFor === 'function'
            ? this.bot.accountFor(online?.name || name, uuid)
            : (online?.name || name);
        return { name: online?.name || name, account: account || name, uuid };
    }

    isPlayer(name) {
        const online = this.bot?.online;
        if (!online || online.size === 0) return true;
        if (typeof this.bot?.onlinePlayer === 'function') return Boolean(this.bot.onlinePlayer(name));
        return online.has(String(name).toLowerCase());
    }

    selectorFor(player) {
        const version = this.bot?.client?.version || this.bot?.config?.minecraft?.version || null;
        if (player.uuid && tellraw.uuidSupported(version)) return tellraw.uuidSelector(player.uuid);
        return player.name;
    }

    async change(player, delta) {
        const core = this.bot?.core;
        if (!core || core.ready !== true || typeof core.runTracked !== 'function') return false;
        const selector = this.selectorFor(player);
        const attribute = 'minecraft:max_health';
        const output = await core.runTracked(
            `attribute ${selector} ${attribute} base get`,
            { delay: 150, timeout: 1500 }
        );
        const value = parseAttributeValue(output);
        if (value === null) {
            this.log?.debug?.(`lifesteal: could not read max health of ${player.name}`);
            return false;
        }
        const next = Math.round((value + delta) * 1000) / 1000;
        await core.runTracked(
            `attribute ${selector} ${attribute} base set ${next}`,
            { delay: 150, timeout: 1500 }
        );
        this.log?.info?.(`lifesteal: ${player.name} max health ${value} -> ${next}`);
        return true;
    }

    async applyKill(victim, killer) {
        await this.change(victim, -1);
        await this.change(killer, 1);
    }

    // Reads a system chat line. Returns true when it was a player kill.
    noteLine(line) {
        if (!this.isEnabled()) return false;
        const parsed = parseDeathMessage(line);
        if (!parsed) return false;
        if (!this.isPlayer(parsed.killer)) return false;
        const victim = this.playerFor(parsed.victim);
        const killer = this.playerFor(parsed.killer);
        if (!victim || !killer || victim.uuid === killer.uuid) return false;
        this.queue = this.queue
            .then(() => this.applyKill(victim, killer))
            .catch(error => this.log?.debug?.(`lifesteal: ${error.message}`));
        return true;
    }
}

module.exports = { Lifesteal, parseDeathMessage, parseAttributeValue };
