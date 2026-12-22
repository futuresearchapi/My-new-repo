'use strict';

// Authenticator-app auth for `authgen` and `auth`.
//
// `authgen <name> <rank>` (owner only) makes a base32 TOTP secret, saves it
// with the target's name, uuid and rank, and sends the target a private link
// with the secret in the URL fragment. The target adds it to any standard TOTP
// authenticator app, then runs `auth <6-digit code>` in Minecraft. The code
// only works for the account the secret was issued to: a different Minecraft
// account is refused, even with a valid code.
//
// The secrets file lives in data/ but is gitignored and excluded from the
// deploy workflow's data backup, so it never reaches the repository.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { LEVEL, levelName, parseLevel } = require('../permissions');
const { normalizeUuid } = require('../minecraft/uuid');

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30000;
const DIGITS = 6;
const SKEW_STEPS = 1;
const SECRET_BYTES = 20;

function base32Encode(buffer) {
    let bits = 0;
    let value = 0;
    let out = '';
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += BASE32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
    return out;
}

function base32Decode(text) {
    const clean = String(text || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (const char of clean) {
        const index = BASE32.indexOf(char);
        if (index === -1) continue;
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}

function generateSecret() {
    return base32Encode(crypto.randomBytes(SECRET_BYTES));
}

// RFC 6238 TOTP with SHA-1, 6 digits and a 30 second step, which is what
// standard authenticator apps expect.
function totpCode(secret, step) {
    const key = base32Decode(secret);
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = crypto.createHmac('sha1', key).update(counter).digest();
    const offset = digest[digest.length - 1] & 15;
    const number = ((digest[offset] & 127) << 24)
        | (digest[offset + 1] << 16)
        | (digest[offset + 2] << 8)
        | digest[offset + 3];
    return String(number % 10 ** DIGITS).padStart(DIGITS, '0');
}

function stepAt(now = Date.now()) {
    return Math.floor(now / STEP_MS);
}

// Returns the matching step, or null. A small skew is allowed so a phone clock
// that is a little off still works.
function verifyTotp(secret, code, { now = Date.now() } = {}) {
    const clean = String(code || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(clean) || !secret) return null;
    const current = stepAt(now);
    for (let offset = -SKEW_STEPS; offset <= SKEW_STEPS; offset++) {
        const step = current + offset;
        const expected = totpCode(secret, step);
        if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean))) return step;
    }
    return null;
}

function otpauthUri({ name, rank = null, secret, issuer = 'vbot' }) {
    const label = `${issuer}${rank ? ` (${rank})` : ''}: ${name}`;
    const params = new URLSearchParams({
        secret,
        issuer,
        algorithm: 'SHA1',
        digits: String(DIGITS),
        period: String(STEP_MS / 1000)
    });
    return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

class AuthSecrets {
    constructor({ file, logger = null } = {}) {
        this.file = file;
        this.logger = logger;
        this.entries = new Map();
        this.load();
    }

    load() {
        if (!this.file) return;
        try {
            const raw = fs.readFileSync(this.file, 'utf8');
            const parsed = JSON.parse(raw);
            for (const [key, old] of Object.entries(parsed?.entries || {})) {
                if (!old?.name || !old?.secret) continue;
                // Older files were keyed by name. Each entry now has its own id,
                // so one player can hold several codes (trusted, admin, ...).
                const entry = { ...old, id: old.id || String(key) };
                this.entries.set(String(entry.id), entry);
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') this.logger?.warn?.(`could not read auth secrets: ${error.message}`);
        }
    }

    save() {
        if (!this.file) return;
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const entries = Object.fromEntries(this.entries);
            const body = JSON.stringify({ version: 1, entries }, null, 2);
            fs.writeFileSync(this.file, body, { mode: 0o600 });
            try { fs.chmodSync(this.file, 0o600); } catch { /* windows */ }
        } catch (error) {
            this.logger?.error?.(`could not save auth secrets: ${error.message}`);
            throw error;
        }
    }

    get(name) {
        const wanted = String(name || '').toLowerCase();
        if (!wanted) return null;
        for (const entry of this.entries.values()) {
            if (String(entry.name || '').toLowerCase() === wanted) return entry;
        }
        return null;
    }

    getById(id) {
        return this.entries.get(String(id || '')) || null;
    }

    // Every call adds a new code; a player can have one per rank (or several of
    // the same rank) and each one stays valid on its own.
    issue({ name, uuid = null, rank, createdBy = null }) {
        const cleanName = String(name || '').trim();
        if (!/^[A-Za-z0-9_.-]{1,16}$/.test(cleanName)) throw new Error('That is not a Minecraft name.');
        const level = typeof rank === 'number' ? rank : parseLevel(rank);
        if (level === null || level === LEVEL.PUBLIC) throw new Error('Rank must be trusted, admin or owner.');
        const entry = {
            id: crypto.randomBytes(6).toString('hex'),
            name: cleanName,
            uuid: normalizeUuid(uuid),
            rank: level,
            rankName: levelName(level),
            secret: generateSecret(),
            createdBy: createdBy ? String(createdBy) : null,
            createdAt: Date.now(),
            lastStep: 0
        };
        this.entries.set(entry.id, entry);
        this.save();
        return entry;
    }

    remove(idOrName) {
        const key = String(idOrName || '');
        if (this.entries.has(key)) {
            this.entries.delete(key);
            this.save();
            return true;
        }
        let removed = false;
        for (const [id, entry] of [...this.entries]) {
            if (String(entry.name || '').toLowerCase() === key.toLowerCase()) {
                this.entries.delete(id);
                removed = true;
            }
        }
        if (removed) this.save();
        return removed;
    }

    // Shared by the website login (no Minecraft uuid yet) and `auth` in game.
    // In game the account must match: a different account is refused even when
    // the code is right. Each code works once; the next code is 30 s later.
    verifyCode(name, code, { uuid = null, requireUuid = false, now = Date.now() } = {}) {
        const cleanName = String(name || '').trim().toLowerCase();
        const incomingUuid = normalizeUuid(uuid);
        const pool = new Map();
        for (const entry of this.entries.values()) {
            if (String(entry.name || '').toLowerCase() === cleanName) pool.set(entry.id, entry);
        }
        if (incomingUuid) {
            for (const entry of this.entries.values()) {
                if (entry.uuid && entry.uuid === incomingUuid) pool.set(entry.id, entry);
            }
        }
        if (!pool.size) return { ok: false, reason: 'invalid' };

        let wrongAccount = false;
        let replayed = false;
        let invalid = false;
        for (const entry of pool.values()) {
            const step = verifyTotp(entry.secret, code, { now });
            if (step === null) {
                invalid = true;
                continue;
            }
            if (requireUuid && entry.uuid && entry.uuid !== incomingUuid) {
                wrongAccount = true;
                continue;
            }
            if (step <= (Number(entry.lastStep) || 0)) {
                replayed = true;
                continue;
            }

            entry.lastStep = step;
            try {
                this.save();
            } catch {
                // If the step cannot be saved, do not accept the code: replay
                // protection must survive a restart.
                return { ok: false, reason: 'storage' };
            }
            return { ok: true, entry };
        }

        if (wrongAccount) return { ok: false, reason: 'wrong_account' };
        if (replayed) return { ok: false, reason: 'replayed' };
        if (invalid) return { ok: false, reason: 'invalid' };
        return { ok: false, reason: 'invalid' };
    }

    list() {
        return [...this.entries.values()].map(entry => ({
            name: entry.name,
            uuid: entry.uuid,
            rank: entry.rankName || levelName(entry.rank),
            createdBy: entry.createdBy,
            createdAt: entry.createdAt
        }));
    }
}

module.exports = {
    AuthSecrets,
    base32Encode,
    base32Decode,
    generateSecret,
    totpCode,
    verifyTotp,
    otpauthUri,
    STEP_MS
};
