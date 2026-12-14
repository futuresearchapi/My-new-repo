'use strict';

const fs = require('node:fs');
const path = require('node:path');
const platform = require('./platform');

// node:sqlite is asked for only when a store is opened: a runtime without it
// still gets one line saying what to install instead of a stack trace from a
// require at load time.
let DatabaseSync = null;
let sqliteChecked = false;

function databaseClass() {
    if (!sqliteChecked) {
        try {
            ({ DatabaseSync } = require('node:sqlite'));
            sqliteChecked = true;
        } catch (error) {
            // Not cached: a later open gets the same honest answer.
            throw error;
        }
    }
    return DatabaseSync;
}

// Only what has to survive a restart: who a player is, and what rank they hold.
// Counters and scratch values are deliberately not persisted.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS players (
    name_key   TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    uuid       TEXT,
    first_seen INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    version    TEXT,
    version_at INTEGER
);

CREATE TABLE IF NOT EXISTS player_ips (
    name_key   TEXT NOT NULL,
    ip         TEXT NOT NULL,
    uuid       TEXT,
    first_seen INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    PRIMARY KEY (name_key, ip)
);

CREATE TABLE IF NOT EXISTS player_servers (
    name_key   TEXT NOT NULL,
    server_id  TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    PRIMARY KEY (name_key, server_id)
);

CREATE TABLE IF NOT EXISTS player_server_ips (
    name_key   TEXT NOT NULL,
    server_id  TEXT NOT NULL,
    ip         TEXT NOT NULL,
    uuid       TEXT,
    first_seen INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    PRIMARY KEY (name_key, server_id, ip)
);

CREATE TABLE IF NOT EXISTS payload_sizes (
    server_id  TEXT NOT NULL,
    size_key   TEXT NOT NULL,
    refs       INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (server_id, size_key)
);

CREATE TABLE IF NOT EXISTS mails (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    to_key    TEXT NOT NULL,
    from_name TEXT NOT NULL,
    text      TEXT NOT NULL,
    sent_at   INTEGER NOT NULL,
    read_at   INTEGER
);

CREATE TABLE IF NOT EXISTS pastes (
    name_key   TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    content    TEXT NOT NULL,
    author     TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    name_key   TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    uuid       TEXT,
    level      INTEGER NOT NULL,
    granted_by TEXT,
    granted_at INTEGER NOT NULL
);
`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_players_uuid ON players(uuid);
CREATE INDEX IF NOT EXISTS idx_users_uuid ON users(uuid);
CREATE INDEX IF NOT EXISTS idx_player_ips_ip ON player_ips(ip);
CREATE INDEX IF NOT EXISTS idx_player_server_ips ON player_server_ips(server_id, ip);
CREATE INDEX IF NOT EXISTS idx_mails_to ON mails(to_key);
`;

const PLAYERS_COLUMNS = 'name_key, name, uuid, first_seen, last_seen';

// A server record is refreshed by the player scan, so it is only written again
// once a minute has passed: the scan itself runs far more often than that.
const SERVER_TOUCH_MS = 60000;

class Store {
    constructor(file) {
        this.file = file;
        this.db = null;
    }

    open() {
        if (path.dirname(this.file) && path.dirname(this.file) !== '.') {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
        }
        let Database = null;
        try {
            Database = databaseClass();
        } catch {
            throw new Error(platform.sqliteMessage());
        }
        this.db = new Database(this.file);
        this.db.exec('PRAGMA journal_mode = WAL');
        this.db.exec('PRAGMA foreign_keys = ON');
        this.db.exec(SCHEMA);
        this.migrate();
        this.db.exec(INDEXES);
        return this;
    }

    // Older databases carried a message counter on players and a meta table.
    // Neither is persisted any more, so drop them instead of carrying dead data.
    // The version columns are newer than the rest, so they are added in place.
    migrate() {
        let columns = this.columns('players');

        if (columns.includes('messages')) {
            this.db.exec('BEGIN');
            try {
                this.db.exec(`
                    CREATE TABLE players_trimmed (
                        name_key   TEXT PRIMARY KEY,
                        name       TEXT NOT NULL,
                        uuid       TEXT,
                        first_seen INTEGER NOT NULL,
                        last_seen  INTEGER NOT NULL
                    );
                    INSERT INTO players_trimmed (${PLAYERS_COLUMNS})
                        SELECT ${PLAYERS_COLUMNS} FROM players;
                    DROP TABLE players;
                    ALTER TABLE players_trimmed RENAME TO players;
                `);
                this.db.exec('COMMIT');
            } catch (error) {
                this.db.exec('ROLLBACK');
                throw error;
            }
            columns = this.columns('players');
        }

        this.db.exec('DROP TABLE IF EXISTS meta');

        if (!columns.includes('version')) this.db.exec('ALTER TABLE players ADD COLUMN version TEXT');
        if (!columns.includes('version_at')) this.db.exec('ALTER TABLE players ADD COLUMN version_at INTEGER');
    }

    columns(table) {
        return this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    }

    // Folds the write-ahead log into the main file so a copy of the database
    // is complete even if it is taken while this process is still running.
    checkpoint() {
        if (!this.db) return;
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }

    close() {
        if (!this.db) return;
        try {
            this.checkpoint();
        } catch {
            // closing is best effort; the file is still usable
        }
        this.db.close();
        this.db = null;
    }

    static key(name) {
        return String(name || '').trim().toLowerCase();
    }

    // Records that a player was seen, creating the row on first sight.
    touchPlayer(name, uuid = null) {
        const key = Store.key(name);
        if (!key) return null;
        const now = Date.now();
        this.db.prepare(`
            INSERT INTO players (name_key, name, uuid, first_seen, last_seen)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(name_key) DO UPDATE SET
                name      = excluded.name,
                uuid      = COALESCE(excluded.uuid, players.uuid),
                last_seen = excluded.last_seen
        `).run(key, name, uuid, now, now);
        return this.getPlayer(name);
    }

    getPlayer(name) {
        const key = Store.key(name);
        if (!key) return null;
        return this.db.prepare('SELECT * FROM players WHERE name_key = ?').get(key) || null;
    }

    setPlayerUUID(name, uuid) {
        const key = Store.key(name);
        if (!key || !uuid) return;
        this.db.prepare('UPDATE players SET uuid = ? WHERE name_key = ?').run(uuid, key);
        this.db.prepare('UPDATE users SET uuid = ? WHERE name_key = ?').run(uuid, key);
    }

    // Records a name/uuid pair seen in the player list, then carries the uuid
    // over to any stored rank for that name.
    linkPlayer(name, uuid) {
        const key = Store.key(name);
        if (!key || !uuid) return null;
        const now = Date.now();
        this.db.prepare(`
            INSERT INTO players (name_key, name, uuid, first_seen, last_seen)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(name_key) DO UPDATE SET
                name = excluded.name,
                uuid = excluded.uuid
        `).run(key, name, uuid, now, now);
        this.db.prepare('UPDATE users SET uuid = ? WHERE name_key = ?').run(uuid, key);
        return this.getPlayer(name);
    }

    getPlayerByUUID(uuid) {
        if (!uuid) return null;
        return this.db.prepare(
            'SELECT * FROM players WHERE uuid = ? ORDER BY last_seen DESC LIMIT 1'
        ).get(uuid) || null;
    }

    // The first name a uuid was seen under. A player can change the name the
    // server shows and accepts (Extras' `/username` rewrites the game profile)
    // while the account, and its uuid, stay the same; the uuid is the identity,
    // and the earliest name is the account's own.
    accountNameByUUID(uuid) {
        if (!uuid) return null;
        return this.db.prepare(`
            SELECT name, uuid FROM players WHERE uuid = ?
            ORDER BY first_seen ASC, rowid ASC LIMIT 1
        `).get(uuid) || null;
    }

    // Every stored name that shares a uuid, oldest first. Used to pick the
    // account name without a single earliest row misleading the caller when a
    // display name was stored under the account's uuid.
    playersByUUID(uuid) {
        if (!uuid) return [];
        return this.db.prepare(`
            SELECT name, uuid, first_seen, last_seen FROM players WHERE uuid = ?
            ORDER BY first_seen ASC, rowid ASC
        `).all(uuid) || [];
    }

    // An IP is the only thing that links two accounts, so it is the one extra
    // fact worth keeping. Both name and ip identify the row.
    recordIp(name, ip, uuid = null) {
        const key = Store.key(name);
        const address = String(ip || '').trim();
        if (!key || !address) return null;

        // An address is only useful next to the account that used it, so the
        // player row is created here if nothing else has seen them yet.
        if (!this.getPlayer(name)) this.touchPlayer(name, uuid);

        const now = Date.now();
        this.db.prepare(`
            INSERT INTO player_ips (name_key, ip, uuid, first_seen, last_seen)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(name_key, ip) DO UPDATE SET
                uuid      = COALESCE(excluded.uuid, player_ips.uuid),
                last_seen = excluded.last_seen
        `).run(key, address, uuid, now, now);
        return { name_key: key, ip: address };
    }

    // Which servers a player has been seen on. The pair is the key, so a player
    // is remembered on every server they visit; the newest row is where they
    // were last seen.
    recordServer(name, serverId) {
        const key = Store.key(name);
        const server = String(serverId || '').trim();
        if (!key || !server) return null;

        if (!this.getPlayer(name)) this.touchPlayer(name);

        const now = Date.now();
        this.db.prepare(`
            INSERT INTO player_servers (name_key, server_id, first_seen, last_seen)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(name_key, server_id) DO UPDATE SET
                last_seen = excluded.last_seen
            WHERE excluded.last_seen - player_servers.last_seen >= ?
        `).run(key, server, now, now, SERVER_TOUCH_MS);
        return { name_key: key, server_id: server };
    }

    serversFor(name) {
        const key = Store.key(name);
        if (!key) return [];
        return this.db.prepare(`
            SELECT server_id, first_seen, last_seen FROM player_servers
            WHERE name_key = ? ORDER BY last_seen DESC
        `).all(key);
    }

    // The address a player was seen from on one server. An address is only
    // meaningful next to the server that reported it, so this is kept apart
    // from the global player_ips list `alts` works from.
    recordServerIp(name, serverId, ip, uuid = null) {
        const key = Store.key(name);
        const server = String(serverId || '').trim();
        const address = String(ip || '').trim();
        if (!key || !server || !address) return null;

        if (!this.getPlayer(name)) this.touchPlayer(name, uuid);

        const now = Date.now();
        this.db.prepare(`
            INSERT INTO player_server_ips (name_key, server_id, ip, uuid, first_seen, last_seen)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(name_key, server_id, ip) DO UPDATE SET
                uuid      = COALESCE(excluded.uuid, player_server_ips.uuid),
                last_seen = excluded.last_seen
        `).run(key, server, address, uuid, now, now);
        return { name_key: key, server_id: server, ip: address };
    }

    serverIpsFor(name) {
        const key = Store.key(name);
        if (!key) return [];
        return this.db.prepare(`
            SELECT server_id, ip, first_seen, last_seen FROM player_server_ips
            WHERE name_key = ? ORDER BY last_seen DESC
        `).all(key);
    }

    // A measured payload size is worth keeping: finding it costs a binary search
    // of probes on a live connection, and the same server will take the same size
    // next time. It is a hint, not a promise - the caller verifies it again.
    getPayloadSize(serverId, sizeKey) {
        const server = String(serverId || '').trim();
        const key = String(sizeKey || '').trim();
        if (!server || !key) return 0;
        const row = this.db.prepare(
            'SELECT refs FROM payload_sizes WHERE server_id = ? AND size_key = ?'
        ).get(server, key);
        return Number(row?.refs || 0);
    }

    setPayloadSize(serverId, sizeKey, refs) {
        const server = String(serverId || '').trim();
        const key = String(sizeKey || '').trim();
        const value = Math.floor(Number(refs));
        if (!server || !key || !Number.isFinite(value) || value <= 0) return null;
        this.db.prepare(`
            INSERT INTO payload_sizes (server_id, size_key, refs, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(server_id, size_key) DO UPDATE SET
                refs       = excluded.refs,
                updated_at = excluded.updated_at
        `).run(server, key, value, Date.now());
        return { server_id: server, size_key: key, refs: value };
    }

    ipsFor(name) {
        const key = Store.key(name);
        if (!key) return [];
        return this.db.prepare(`
            SELECT ip, first_seen, last_seen FROM player_ips
            WHERE name_key = ? ORDER BY last_seen DESC
        `).all(key);
    }

    // The addresses a player was seen from on one server. Every server masks
    // addresses its own way, so a row from another server must never answer a
    // question about this one. `ipsFor` mixes them all; this does not.
    ipsForServer(name, serverId) {
        const key = Store.key(name);
        const server = String(serverId || '').trim();
        if (!key || !server) return [];
        return this.db.prepare(`
            SELECT ip, first_seen, last_seen FROM player_server_ips
            WHERE name_key = ? AND server_id = ? ORDER BY last_seen DESC
        `).all(key, server);
    }

    // The accounts seen from one address on one server, same rule: the answer
    // stays inside the server that reported the address.
    playersForServerIp(serverId, ip) {
        const server = String(serverId || '').trim();
        const address = String(ip || '').trim();
        if (!server || !address) return [];
        return this.db.prepare(`
            SELECT p.name, p.uuid, p.last_seen, i.first_seen AS ip_first_seen
            FROM player_server_ips i LEFT JOIN players p ON p.name_key = i.name_key
            WHERE i.server_id = ? AND i.ip = ? ORDER BY i.last_seen DESC
        `).all(server, address);
    }

    // The version a player last joined on, read from viaver. The row is created
    // here if nothing else has seen them yet, and the time is what `alts` shows
    // as "last known".
    recordVersion(name, version) {
        const key = Store.key(name);
        const text = String(version || '').trim();
        if (!key || !text) return null;

        if (!this.getPlayer(name)) this.touchPlayer(name);
        this.db.prepare('UPDATE players SET version = ?, version_at = ? WHERE name_key = ?')
            .run(text, Date.now(), key);
        return this.getPlayer(name);
    }

    playersForIp(ip) {
        const address = String(ip || '').trim();
        if (!address) return [];
        return this.db.prepare(`
            SELECT p.name, p.uuid, p.last_seen, i.first_seen AS ip_first_seen
            FROM player_ips i LEFT JOIN players p ON p.name_key = i.name_key
            WHERE i.ip = ? ORDER BY i.last_seen DESC
        `).all(address);
    }

    // Offline messages. A mailbox follows the name, like ranks do: sending to
    // "steve" reaches the player who joins as Steve, and the sender's spelling
    // is kept for the line the mailbox prints.
    sendMail(from, to, text) {
        const key = Store.key(to);
        const message = String(text || '').trim();
        if (!key || !message) return null;

        const fromName = String(from || '').trim() || 'console';
        const info = this.db.prepare(`
            INSERT INTO mails (to_key, from_name, text, sent_at, read_at)
            VALUES (?, ?, ?, ?, NULL)
        `).run(key, fromName, message, Date.now());
        return { id: Number(info.lastInsertRowid), from: fromName, text: message };
    }

    mailsFor(name) {
        const key = Store.key(name);
        if (!key) return [];
        return this.db.prepare('SELECT * FROM mails WHERE to_key = ? ORDER BY sent_at').all(key);
    }

    unreadMailCount(name) {
        const key = Store.key(name);
        if (!key) return 0;
        const row = this.db.prepare('SELECT COUNT(*) AS count FROM mails WHERE to_key = ? AND read_at IS NULL').get(key);
        return Number(row?.count || 0);
    }

    markMailsRead(name) {
        const key = Store.key(name);
        if (!key) return 0;
        const info = this.db
            .prepare('UPDATE mails SET read_at = ? WHERE to_key = ? AND read_at IS NULL')
            .run(Date.now(), key);
        return Number(info.changes || 0);
    }

    // Read mail is the default to clear; `all` takes the unread as well.
    clearMails(name, { all = false } = {}) {
        const key = Store.key(name);
        if (!key) return 0;
        const info = all
            ? this.db.prepare('DELETE FROM mails WHERE to_key = ?').run(key)
            : this.db.prepare('DELETE FROM mails WHERE to_key = ? AND read_at IS NOT NULL').run(key);
        return Number(info.changes || 0);
    }

    // Pastes are named notes, so the name is the identity: writing the same
    // name again replaces the note instead of adding a second one.
    pasteNames() {
        return this.db.prepare(`
            SELECT name, author, updated_at, length(content) AS size FROM pastes
            ORDER BY name_key
        `).all();
    }

    getPaste(name) {
        const key = Store.key(name);
        if (!key) return null;
        return this.db.prepare('SELECT * FROM pastes WHERE name_key = ?').get(key) || null;
    }

    putPaste(name, content, author) {
        const key = Store.key(name);
        if (!key) return null;
        const now = Date.now();
        this.db.prepare(`
            INSERT INTO pastes (name_key, name, content, author, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(name_key) DO UPDATE SET
                name       = excluded.name,
                content    = excluded.content,
                author     = excluded.author,
                updated_at = excluded.updated_at
        `).run(key, name, String(content), String(author || 'unknown'), now, now);
        return this.getPaste(name);
    }

    deletePaste(name) {
        const key = Store.key(name);
        if (!key) return 0;
        return Number(this.db.prepare('DELETE FROM pastes WHERE name_key = ?').run(key).changes || 0);
    }

    getUser(name) {
        const key = Store.key(name);
        if (!key) return null;
        return this.db.prepare('SELECT * FROM users WHERE name_key = ?').get(key) || null;
    }

    getUserByUUID(uuid) {
        if (!uuid) return null;
        return this.db.prepare(
            'SELECT * FROM users WHERE uuid = ? ORDER BY granted_at DESC LIMIT 1'
        ).get(uuid) || null;
    }

    setUserLevel(name, level, grantedBy = null, uuid = null) {
        const key = Store.key(name);
        if (!key) return null;
        this.db.prepare(`
            INSERT INTO users (name_key, name, uuid, level, granted_by, granted_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(name_key) DO UPDATE SET
                name       = excluded.name,
                uuid       = COALESCE(excluded.uuid, users.uuid),
                level      = excluded.level,
                granted_by = excluded.granted_by,
                granted_at = excluded.granted_at
        `).run(key, name, uuid, level, grantedBy, Date.now());
        return this.getUser(name);
    }

    // A rank is wiped under the name and under the uuid that carried it: the
    // same account may have been stored under a nick, and the uuid is what ties
    // the two rows together. Every kind of grant goes, so the next player to
    // join under that name starts at public.
    clearUserLevels(name, uuid = null) {
        const key = Store.key(name);
        if (!key) return 0;
        const info = uuid
            ? this.db.prepare(
                "UPDATE users SET level = 0, granted_by = 'left' WHERE level > 0 AND (name_key = ? OR uuid = ?)"
            ).run(key, uuid)
            : this.db.prepare(
                "UPDATE users SET level = 0, granted_by = 'left' WHERE level > 0 AND name_key = ?"
            ).run(key);
        return Number(info.changes || 0);
    }

    // A rank redeemed with `auth` belongs to the connection it was redeemed in,
    // so the start of a run is past its session: everyone it was given to starts
    // at public again. Ranks from Discord or from the config are not touched.
    clearSessionRanks() {
        const info = this.db.prepare(
            "UPDATE users SET level = 0, granted_by = 'restart' WHERE level > 0 AND granted_by = 'token'"
        ).run();
        return Number(info.changes || 0);
    }

    listUsers(level = null) {
        if (level === null) {
            return this.db.prepare('SELECT * FROM users ORDER BY level DESC, name_key').all();
        }
        return this.db.prepare('SELECT * FROM users WHERE level = ? ORDER BY name_key').all(level);
    }
}

module.exports = { Store };
