'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { normalizeUuid } = require('./minecraft/uuid');
const { cleanName } = require('./realname');

const LEVEL = {
    NOBODY: -1,
    PUBLIC: 0,
    TRUSTED: 1,
    ADMIN: 2,
    OWNER: 3
};

const NAMES = ['public', 'trusted', 'admin', 'owner'];
const LEVEL_NAMES = {
    [LEVEL.NOBODY]: 'nobody',
    [LEVEL.PUBLIC]: 'public',
    [LEVEL.TRUSTED]: 'trusted',
    [LEVEL.ADMIN]: 'admin',
    [LEVEL.OWNER]: 'owner'
};

function levelName(level) {
    return LEVEL_NAMES[level] ?? 'public';
}

function parseLevel(value) {
    if (typeof value === 'number' && Number.isInteger(value)) {
        return value >= LEVEL.NOBODY && value <= LEVEL.OWNER ? value : null;
    }
    const lower = String(value || '').toLowerCase();
    if (lower === 'nobody') return LEVEL.NOBODY;
    const index = NAMES.indexOf(lower);
    return index === -1 ? null : index;
}

function normalizeNick(value) {
    const plain = String(value || '').replace(/&[0-9a-fk-or]/gi, '');
    return cleanName(plain).toLowerCase();
}

function normalizeIp(value) {
    const raw = String(value || '').trim().toLowerCase();
    return net.isIP(raw) ? raw : null;
}

function emptyState() {
    return {
        maintenance: false,
        players: [],
        ips: [],
        nicks: []
    };
}

function normalizeState(raw) {
    const state = emptyState();
    if (!raw || typeof raw !== 'object') return state;
    state.maintenance = raw.maintenance === true;
    if (Array.isArray(raw.players)) {
        const seen = new Set();
        for (const entry of raw.players) {
            const name = typeof entry === 'string'
                ? cleanName(entry).toLowerCase()
                : cleanName(entry?.name || '').toLowerCase();
            const uuid = typeof entry === 'object' && entry ? normalizeUuid(entry.uuid) : null;
            if (!name && !uuid) continue;
            const key = `${name}|${uuid || ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            state.players.push({ name, uuid });
        }
    }
    if (Array.isArray(raw.ips)) {
        state.ips = [...new Set(raw.ips.map(normalizeIp).filter(Boolean))];
    }
    if (Array.isArray(raw.nicks)) {
        state.nicks = [...new Set(raw.nicks.map(normalizeNick).filter(Boolean))];
    }
    return state;
}

class Permissions {
    constructor({ config, store, logger, storePath = null }) {
        this.config = config.permissions || {};
        this.store = store;
        this.logger = logger;
        this.storePath = storePath || null;
        this.state = this.loadState();
    }

    loadState() {
        if (!this.storePath) return emptyState();
        try {
            if (!fs.existsSync(this.storePath)) return emptyState();
            const raw = fs.readFileSync(this.storePath, 'utf8');
            if (!raw.trim()) return emptyState();
            return normalizeState(JSON.parse(raw));
        } catch (error) {
            this.logger?.warn?.(`deauth: could not read ${this.storePath} (${error.message})`);
            return emptyState();
        }
    }

    saveState() {
        if (!this.storePath) return false;
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
        fs.writeFileSync(this.storePath, `${JSON.stringify(this.state, null, 4)}\n`, 'utf8');
        return true;
    }

    deauthData() {
        return {
            maintenance: Boolean(this.state.maintenance),
            players: this.state.players.map(entry => ({ ...entry })),
            ips: [...this.state.ips],
            nicks: [...this.state.nicks]
        };
    }

    isMaintenance() {
        return this.state.maintenance === true;
    }

    setMaintenance(on) {
        this.state.maintenance = Boolean(on);
        this.saveState();
        return this.state.maintenance;
    }

    toggleMaintenance() {
        return this.setMaintenance(!this.isMaintenance());
    }

    addDeauth(kind, value, { uuid = null } = {}) {
        const type = String(kind || '').toLowerCase();
        if (type === 'player') {
            const name = cleanName(String(value || '')).toLowerCase();
            const id = normalizeUuid(uuid);
            if (!name && !id) return { ok: false, reason: 'Invalid player name.' };
            const existing = this.state.players.find(entry =>
                (id && entry.uuid && entry.uuid === id) || (name && entry.name === name)
            );
            if (existing) {
                if (!existing.uuid && id) existing.uuid = id;
                if (!existing.name && name) existing.name = name;
                this.saveState();
                return { ok: true, added: false, kind: 'player', entry: { ...existing } };
            }
            const entry = { name, uuid: id };
            this.state.players.push(entry);
            this.saveState();
            return { ok: true, added: true, kind: 'player', entry: { ...entry } };
        }
        if (type === 'ip') {
            const ip = normalizeIp(value);
            if (!ip) return { ok: false, reason: 'That is not a valid IP address.' };
            if (this.state.ips.includes(ip)) return { ok: true, added: false, kind: 'ip', value: ip };
            this.state.ips.push(ip);
            this.saveState();
            return { ok: true, added: true, kind: 'ip', value: ip };
        }
        if (type === 'nick') {
            const nick = normalizeNick(value);
            if (!nick) return { ok: false, reason: 'Invalid nick.' };
            if (this.state.nicks.includes(nick)) return { ok: true, added: false, kind: 'nick', value: nick };
            this.state.nicks.push(nick);
            this.saveState();
            return { ok: true, added: true, kind: 'nick', value: nick };
        }
        return { ok: false, reason: `Unknown deauth type "${kind}".` };
    }

    removeDeauth(kind, value) {
        const type = String(kind || 'any').toLowerCase();
        const raw = String(value || '').trim();
        if (!raw) return { ok: false, removed: 0, kinds: [] };

        let removed = 0;
        const kinds = [];

        if (type === 'player' || type === 'any') {
            const name = cleanName(raw).toLowerCase();
            const id = normalizeUuid(raw);
            const before = this.state.players.length;
            this.state.players = this.state.players.filter(entry =>
                !((id && entry.uuid && entry.uuid === id) || (name && entry.name === name))
            );
            const diff = before - this.state.players.length;
            if (diff > 0) {
                removed += diff;
                kinds.push('player');
            }
        }
        if (type === 'ip' || type === 'any') {
            const ip = normalizeIp(raw);
            if (ip) {
                const before = this.state.ips.length;
                this.state.ips = this.state.ips.filter(entry => entry !== ip);
                const diff = before - this.state.ips.length;
                if (diff > 0) {
                    removed += diff;
                    kinds.push('ip');
                }
            }
        }
        if (type === 'nick' || type === 'any') {
            const nick = normalizeNick(raw);
            if (nick) {
                const before = this.state.nicks.length;
                this.state.nicks = this.state.nicks.filter(entry => entry !== nick);
                const diff = before - this.state.nicks.length;
                if (diff > 0) {
                    removed += diff;
                    kinds.push('nick');
                }
            }
        }

        if (removed > 0) this.saveState();
        return { ok: true, removed, kinds };
    }

    clearDeauth() {
        const count = this.state.players.length + this.state.ips.length + this.state.nicks.length;
        this.state.players = [];
        this.state.ips = [];
        this.state.nicks = [];
        this.saveState();
        return count;
    }

    isDeauthed({ name, uuid, seenName, ips = null } = {}) {
        const nameKey = cleanName(String(name || '')).toLowerCase();
        const seenKey = normalizeNick(seenName);
        const id = normalizeUuid(uuid);

        if (this.state.players.length) {
            const hit = this.state.players.some(entry =>
                (id && entry.uuid && entry.uuid === id)
                || (nameKey && entry.name && entry.name === nameKey)
            );
            if (hit) return true;
        }

        if (this.state.nicks.length) {
            if ((seenKey && this.state.nicks.includes(seenKey))
                || (nameKey && this.state.nicks.includes(nameKey))) {
                return true;
            }
        }

        if (this.state.ips.length) {
            const candidates = new Set();
            if (Array.isArray(ips)) {
                for (const ip of ips) {
                    const norm = normalizeIp(ip);
                    if (norm) candidates.add(norm);
                }
            }
            if (typeof this.store?.ipsFor === 'function') {
                for (const lookup of new Set([name, seenName].filter(Boolean))) {
                    for (const row of this.store.ipsFor(lookup) || []) {
                        const norm = normalizeIp(row?.ip);
                        if (norm) candidates.add(norm);
                    }
                }
            }
            for (const ip of candidates) {
                if (this.state.ips.includes(ip)) return true;
            }
        }

        return false;
    }

    // Highest of: configured lists, stored grant — except `nobody`, deauth,
    // and maintenance mode (which blocks public players). Owners are immune.
    //
    // The account is the uuid, never the name on the chat line. Extras'
    // `/username` gives a player any name they like while the uuid stays their
    // own, so a name from a config list only counts when the stored row for that
    // name carries the same uuid. Anyone who copies a name keeps their own rank.
    levelFor({ name, uuid, seenName = null, ips = null } = {}) {
        const key = String(name || '').toLowerCase();
        const id = normalizeUuid(uuid);
        const matchesList = list => (Array.isArray(list) ? list : []).some(entry => {
            const value = String(entry);
            const entryId = normalizeUuid(value);
            if (entryId) return id !== null && entryId === id;
            if (id !== null) {
                // A name stands for the account that name belongs to. With no
                // row for the name, there is no account to compare against,
                // and the name is all the config ever had.
                const row = this.store?.getPlayer(value);
                if (!row) return value.toLowerCase() === key;
                return normalizeUuid(row.uuid) === id;
            }
            return value.toLowerCase() === key;
        });

        let level = LEVEL.PUBLIC;
        let isOwnerConfig = false;

        for (const rank of ['owner', 'admin', 'trusted']) {
            if (matchesList(this.config[rank])) {
                const rankLevel = parseLevel(rank);
                if (rankLevel === LEVEL.OWNER) isOwnerConfig = true;
                level = Math.max(level, rankLevel);
            }
        }

        let storedLevel = null;
        if (id) {
            const byUuid = this.store?.getUserByUUID(id);
            if (byUuid) storedLevel = parseLevel(byUuid.level);
            else {
                // A grant stored before the account uuid was known.
                const legacy = this.store?.getUser(name);
                if (legacy && !normalizeUuid(legacy.uuid)) {
                    storedLevel = parseLevel(legacy.level);
                }
            }
        } else {
            // No uuid at all: the name is the only key left, and only for a
            // server that cannot tell the account apart.
            const byName = this.store?.getUser(name);
            if (byName) storedLevel = parseLevel(byName.level);
        }

        if (storedLevel !== null && storedLevel !== LEVEL.NOBODY) {
            level = Math.max(level, storedLevel);
        }

        // Owners can never be locked out by nobody, deauth, or maintenance.
        if (isOwnerConfig || level === LEVEL.OWNER) return level;

        if (matchesList(this.config.nobody)) return LEVEL.NOBODY;
        if (storedLevel === LEVEL.NOBODY) return LEVEL.NOBODY;
        if (this.isDeauthed({ name, uuid: id, seenName, ips })) return LEVEL.NOBODY;
        if (this.isMaintenance() && level < LEVEL.TRUSTED) return LEVEL.NOBODY;

        return level;
    }

    // The uuid is stored with the grant when the caller has it, so the rank
    // follows the account even when the name on the chat line is not the one
    // the account is known by (a nick, or Extras' `/username`).
    grant(name, level, grantedBy = null, uuid = null) {
        const parsed = parseLevel(level);
        if (parsed === null || parsed === LEVEL.PUBLIC) {
            this.store.setUserLevel(name, LEVEL.PUBLIC, grantedBy, uuid);
            return LEVEL.PUBLIC;
        }
        this.store.setUserLevel(name, parsed, grantedBy, uuid);
        return parsed;
    }

    // A rank redeemed with `auth` is for the session it was redeemed in: the
    // token expires, so someone who joins again starts at public instead of
    // carrying the same rank back in. Ranks from the config lists and from
    // Discord are not touched, because those are not one-off unlocks.
    clearSessionRank(name) {
        const user = this.store?.getUser(name);
        if (!user) return false;
        if (String(user.granted_by || '') !== 'token') return false;
        if ((parseLevel(user.level) ?? LEVEL.PUBLIC) <= LEVEL.PUBLIC) return false;
        this.store.setUserLevel(name, LEVEL.PUBLIC, 'rejoin');
        return true;
    }

    // Wipes a stored rank when its player leaves, whatever gave it. A rank is
    // for the session it was given in, and on a server without a real login the
    // name of a player who left is free for anyone to take. Config lists are the
    // operator's own and are not touched.
    clearRank(name, uuid = null) {
        const id = normalizeUuid(uuid);
        if (typeof this.store?.clearUserLevels === 'function') {
            return this.store.clearUserLevels(name, id) > 0;
        }
        const user = this.store?.getUser(name);
        if (!user || (parseLevel(user.level) ?? LEVEL.PUBLIC) <= LEVEL.PUBLIC) return false;
        this.store.setUserLevel(name, LEVEL.PUBLIC, 'left', id);
        return true;
    }

    // Every session rank from an earlier run, dropped once at startup.
    clearSessionRanks() {
        return typeof this.store?.clearSessionRanks === 'function'
            ? this.store.clearSessionRanks()
            : 0;
    }
}

module.exports = { LEVEL, NAMES, Permissions, levelName, parseLevel };
