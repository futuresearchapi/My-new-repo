'use strict';

const { normalizeUuid } = require('./minecraft/uuid');

const LEVEL = {
    PUBLIC: 0,
    TRUSTED: 1,
    ADMIN: 2,
    OWNER: 3
};

const NAMES = ['public', 'trusted', 'admin', 'owner'];

function levelName(level) {
    return NAMES[level] ?? 'public';
}

function parseLevel(value) {
    if (typeof value === 'number' && Number.isInteger(value)) {
        return value >= LEVEL.PUBLIC && value <= LEVEL.OWNER ? value : null;
    }
    const index = NAMES.indexOf(String(value || '').toLowerCase());
    return index === -1 ? null : index;
}

class Permissions {
    constructor({ config, store, logger }) {
        this.config = config.permissions || {};
        this.store = store;
        this.logger = logger;
    }

    // Highest of: configured lists, stored grant.
    //
    // The account is the uuid, never the name on the chat line. Extras'
    // `/username` gives a player any name they like while the uuid stays their
    // own, so a name from a config list only counts when the stored row for that
    // name carries the same uuid. Anyone who copies a name keeps their own rank.
    levelFor({ name, uuid } = {}) {
        const key = String(name || '').toLowerCase();
        const id = normalizeUuid(uuid);
        let level = LEVEL.PUBLIC;

        for (const rank of ['owner', 'admin', 'trusted']) {
            const list = Array.isArray(this.config[rank]) ? this.config[rank] : [];
            const hit = list.some(entry => {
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
            if (hit) level = Math.max(level, parseLevel(rank));
        }

        if (id) {
            const byUuid = this.store?.getUserByUUID(id);
            if (byUuid) level = Math.max(level, parseLevel(byUuid.level) ?? LEVEL.PUBLIC);
            else {
                // A grant stored before the account uuid was known.
                const legacy = this.store?.getUser(name);
                if (legacy && !normalizeUuid(legacy.uuid)) {
                    level = Math.max(level, parseLevel(legacy.level) ?? LEVEL.PUBLIC);
                }
            }
        } else {
            // No uuid at all: the name is the only key left, and only for a
            // server that cannot tell the account apart.
            const byName = this.store?.getUser(name);
            if (byName) level = Math.max(level, parseLevel(byName.level) ?? LEVEL.PUBLIC);
        }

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
