'use strict';

// Chat attestation, the scheme the ChipmunkMod circle uses: a client mod signs
// every message it sends, a server-side plugin relays the signature on a plugin
// channel, and a published manifest maps signing keys to the names they claim.
// The relayed blob is filed under a 16-byte SHA3-224 hash of the message text,
// so a signature can be tied to the exact line it belongs to.
//
// This module only receives and verifies. Without the server plugin there are no
// payloads and every line is simply unsigned, which is not an error: it is the
// answer for most servers. Nothing here changes who may run what command; it
// answers the question "did the player whose name is on this line sign it?".
//
// The manifest is the trust root. A key that is not in it can still produce a
// valid signature, but nothing says the key belongs to the name it claims.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { getJson } = require('./http');

const CHANNEL = 'chat-attestation/v1:stream';
// minecraft:register and minecraft:unregister were removed from the protocol in
// 1.20.5 (protocol 766). A client that still sends one is not understood there,
// and a proxy answers it by closing the connection - which is why a join on a
// server that did not tolerate it ended a moment after the login. From 766 on a
// channel needs no announcing.
const DEFAULT_MANIFEST_URL = 'https://optmstc.dev/key-manifest-v1.json';
const LAST_REGISTER_PROTOCOL = 765;
const HASH_BYTES = 16;
const LINE_TTL_MS = 2 * 60 * 1000;
const LINE_LIMIT = 800;
const VERDICT_LIMIT = 80;
const PENDING_TTL_MS = 10000;
// Ed25519SubjectPublicKeyInfo header; the 32 raw key bytes follow it.
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');

const STATUS = {
    VERIFIED: 'verified',
    UNVERIFIED: 'valid-but-unclaimed',
    NO_KEY: 'unknown-key',
    INVALID: 'invalid-signature',
    EXPIRED: 'expired',
    STALE: 'replayed',
    UNSIGNED: 'unsigned'
};

// Whether this version still has the vanilla channel registration. Unknown data
// means no: a packet nobody asked for is worth less than a connection.
function hasLegacyRegister(version) {
    try {
        const protocol = require('minecraft-data')(version)?.version?.version;
        return Number.isFinite(protocol) && protocol <= LAST_REGISTER_PROTOCOL;
    } catch {
        return false;
    }
}

function hash16(buffer) {
    return crypto.createHash('sha3-224').update(buffer).digest().subarray(0, HASH_BYTES);
}

function rawPublicKey(raw) {
    if (raw.length !== 32) return null;
    try {
        return crypto.createPublicKey({
            key: Buffer.concat([ED25519_SPKI, raw]),
            format: 'der',
            type: 'spki'
        });
    } catch {
        return null;
    }
}

// extras:message wraps the real channel name and the sender's UUID in front of
// what chat-attestation sends: a length-prefixed ASCII string (the last byte
// carries the 0x80 terminator bit), then 16 bytes of UUID, then the blob.
function readPrefixedString(buffer, offset) {
    const bytes = [];
    for (let index = offset; index < buffer.length; index++) {
        const byte = buffer[index];
        bytes.push(byte & 0x7f);
        if (byte & 0x80) return { value: Buffer.from(bytes).toString('ascii'), offset: index + 1 };
        if (bytes.length > 255) break;
    }
    return null;
}

// [1B compressed length][zstd msg when compressed][64B sig][16B key hash]
// [2B nonce][8B expiry]
function parsePayload(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 91) return null;

    let offset = 0;
    const compressedLength = buffer.readUInt8(offset++);
    let message = null;

    if (compressedLength > 0) {
        if (offset + compressedLength > buffer.length - 90) return null;
        const compressed = buffer.subarray(offset, offset + compressedLength);
        offset += compressedLength;
        try {
            message = typeof zlib.zstdDecompressSync === 'function'
                ? zlib.zstdDecompressSync(compressed)
                : null;
        } catch {
            return null;
        }
        if (!message) return null;
    }

    const signature = buffer.subarray(offset, offset + 64);
    offset += 64;
    const keyHash = buffer.subarray(offset, offset + 16);
    offset += 16;
    const nonce = buffer.subarray(offset, offset + 2);
    offset += 2;
    const expiry = Number(buffer.readBigUInt64BE(offset));

    return { message, signature, keyHash, nonce, expiry };
}

class Attestation {
    constructor({ bot, config, logger, dataDir = null }) {
        this.bot = bot;
        this.logger = logger;
        this.config = config?.chat?.attestation || {};
        this.enabled = this.config.enabled !== false;
        this.manifestUrls = Array.isArray(this.config.manifestUrls) && this.config.manifestUrls.length
            ? this.config.manifestUrls
            : [DEFAULT_MANIFEST_URL];
        this.manifestFile = this.config.manifestFile
            || (dataDir ? path.join(dataDir, 'key-manifest.json') : null);

        // message hash (hex) -> { text, at }
        this.lines = new Map();
        // message hash (hex) -> parsed payload waiting for its line
        this.pending = new Map();
        // key hash (hex) -> { raw, claims: Set, manifests: Set }
        this.keys = new Map();
        // newest first
        this.verdicts = [];
        // signature -> when it was first seen, so a replay is recognised
        this.used = new Map();

        this.stats = { payloads: 0, verified: 0, invalid: 0, unclaimed: 0, unknownKey: 0, expired: 0 };
        this.started = false;
        this.client = null;
        this.listener = null;
        this.loading = null;
        this.lastLoad = null;
    }

    // Registers the channel and listens for payloads. Safe to call on every
    // login: a new connection gets its own listener and the old one is gone.
    start() {
        if (!this.enabled) return false;
        const client = this.bot?.client;
        if (!client) return false;

        if (this.client === client && this.listener) {
            this.register();
            return true;
        }

        this.client = client;
        this.listener = packet => this.onPayload(packet);
        client.on('custom_payload', this.listener);
        this.register();
        this.started = true;
        this.load().catch(error => this.logger?.warn?.(`attestation manifest: ${error.message}`));
        return true;
    }

    stop() {
        if (this.client && this.listener) {
            this.client.removeListener?.('custom_payload', this.listener);
        }
        this.client = null;
        this.listener = null;
        this.started = false;
    }

    destroy() {
        this.stop();
        this.lines.clear();
        this.pending.clear();
        this.verdicts = [];
        this.used.clear();
    }

    // Old and new ways to say "I understand this channel": minecraft:register
    // for the vanilla mechanism, extras:register for the wrapper that carries
    // the sender along with the payload.
    register() {
        const version = this.bot?.client?.version || this.bot?.config?.minecraft?.version;
        // On 1.20.5 and newer the vanilla registration no longer exists, so the
        // packet is skipped instead of being sent into a protocol that does not
        // have it. extras:register is the wrapper's own channel and is still a
        // plain plugin message.
        if (hasLegacyRegister(version)) {
            const name = Buffer.from(`${CHANNEL}\0`, 'utf8');
            this.bot.write?.('custom_payload', { channel: 'minecraft:register', data: name });
        }

        const bytes = Buffer.from(CHANNEL, 'ascii');
        bytes[bytes.length - 1] |= 0x80;
        const data = Buffer.alloc(bytes.length + 2);
        bytes.copy(data);
        data.writeInt16BE(1115, bytes.length);
        this.bot.write?.('custom_payload', { channel: 'extras:register', data });
    }

    async load() {
        if (this.loading) return this.loading;
        // The manifest changes rarely; a reconnect does not need a refetch.
        if (this.keys.size && this.lastLoad && Date.now() - this.lastLoad < 10 * 60 * 1000) {
            return this.keys.size;
        }
        this.loading = (async () => {
            const manifests = [];
            if (this.manifestFile && fs.existsSync(this.manifestFile)) {
                try {
                    manifests.push(JSON.parse(fs.readFileSync(this.manifestFile, 'utf8')));
                } catch (error) {
                    this.logger?.warn?.(`attestation manifest file: ${error.message}`);
                }
            }
            for (const url of this.manifestUrls) {
                try {
                    manifests.push(await getJson(url, { timeoutMs: 8000 }));
                } catch (error) {
                    this.logger?.debug?.(`attestation manifest ${url}: ${error.message}`);
                }
            }
            this.applyManifests(manifests);
            return this.keys.size;
        })().finally(() => {
            this.loading = null;
            this.lastLoad = Date.now();
        });
        return this.loading;
    }

    applyManifests(manifests) {
        this.keys.clear();
        for (const manifest of manifests) {
            const claims = manifest?.key_to_claims;
            if (!claims || typeof claims !== 'object') continue;
            for (const [encoded, names] of Object.entries(claims)) {
                let raw;
                try {
                    raw = Buffer.from(encoded, 'base64');
                } catch {
                    continue;
                }
                if (raw.length !== 32) continue;
                const hex = hash16(raw).toString('hex');
                const entry = this.keys.get(hex) || { raw, claims: new Set() };
                for (const name of Array.isArray(names) ? names : []) {
                    if (typeof name === 'string' && name) entry.claims.add(name.toLowerCase());
                }
                this.keys.set(hex, entry);
            }
        }
        if (this.keys.size) this.logger?.info?.(`attestation: ${this.keys.size} key(s) from manifest`);
    }

    claimsFor(keyHex) {
        return this.keys.get(keyHex)?.claims || new Set();
    }

    // Chat lines are cached by hash so a payload that arrives before or after
    // its line can still be matched. Every plausible body is cached: servers
    // decorate the line differently, and the signature covers the message only.
    noteLine(line, parsed = null) {
        if (!this.enabled || !line) return;
        const candidates = new Set([String(line)]);
        if (parsed?.message) {
            candidates.add(String(parsed.message));
            candidates.add(String(line).trim());
        }
        for (const text of [...candidates]) {
            const cut = text.lastIndexOf('› ');
            if (cut !== -1) candidates.add(text.slice(cut + 2).trim());
            const colon = text.indexOf(': ');
            if (colon !== -1 && colon < 40) candidates.add(text.slice(colon + 2).trim());
            const angle = text.lastIndexOf('> ');
            if (angle !== -1) candidates.add(text.slice(angle + 2).trim());
        }

        const now = Date.now();
        for (const text of candidates) {
            const clean = text.trim();
            if (!clean) continue;
            const hex = hash16(Buffer.from(clean, 'utf8')).toString('hex');
            if (!this.lines.has(hex)) this.lines.set(hex, { text: clean, at: now });
            this.resolvePending(hex);
        }
        this.prune();
    }

    resolvePending(hex) {
        const waiting = this.pending.get(hex);
        if (!waiting) return;
        this.pending.delete(hex);
        this.finish(waiting.payload, hex);
    }

    prune() {
        const now = Date.now();
        if (this.lines.size > LINE_LIMIT) {
            const old = [...this.lines.entries()]
                .filter(([, value]) => now - value.at > LINE_TTL_MS)
                .sort((a, b) => a[1].at - b[1].at);
            for (const [hex] of old.slice(0, this.lines.size - LINE_LIMIT)) this.lines.delete(hex);
        }
        for (const [hex, id] of this.used) {
            if (now - id > 60 * 60 * 1000) this.used.delete(hex);
        }
    }

    onPayload(packet) {
        if (!this.enabled || !packet?.data) return;
        const data = Buffer.isBuffer(packet.data) ? packet.data : Buffer.from(packet.data);

        let blob = null;
        let sender = null;

        if (packet.channel === CHANNEL) {
            blob = data;
        } else if (packet.channel === 'extras:message') {
            const inner = readPrefixedString(data, 0);
            if (!inner || inner.value !== CHANNEL) return;
            if (inner.offset + 16 > data.length) return;
            sender = data.subarray(inner.offset, inner.offset + 16);
            blob = data.subarray(inner.offset + 16);
        } else {
            return;
        }

        if (blob.length < HASH_BYTES + 2) return;
        const contentHash = blob.subarray(0, HASH_BYTES);
        const payload = parsePayload(blob.subarray(HASH_BYTES));
        if (!payload) {
            this.stats.invalid++;
            return;
        }

        this.stats.payloads++;
        const hex = contentHash.toString('hex');
        payload.sender = sender;
        this.finish(payload, hex);
    }

    finish(payload, contentHashHex) {
        const hex = contentHashHex;
        const cached = this.lines.get(hex);

        // Not compressed: the message travels with the payload and no line is
        // needed to verify it. Compressed: the text has to come from the cache.
        if (!payload.message) {
            if (!cached) {
                if (!this.pending.has(hex)) {
                    this.pending.set(hex, { payload, at: Date.now() });
                    setTimeout(() => this.pending.delete(hex), PENDING_TTL_MS).unref?.();
                }
                return;
            }
            payload.message = Buffer.from(cached.text, 'utf8');
        }

        const verdict = this.verify(payload);
        const text = payload.message.toString('utf8');
        const record = {
            at: Date.now(),
            status: verdict.status,
            text,
            key: payload.keyHash.toString('hex'),
            claimed: verdict.claimed,
            expiry: payload.expiry,
            sender: payload.sender ? payload.sender.toString('hex') : null
        };

        this.verdicts.unshift(record);
        if (this.verdicts.length > VERDICT_LIMIT) this.verdicts.length = VERDICT_LIMIT;

        if (verdict.status === STATUS.VERIFIED) this.stats.verified++;
        else if (verdict.status === STATUS.INVALID) this.stats.invalid++;
        else if (verdict.status === STATUS.UNVERIFIED) this.stats.unclaimed++;
        else if (verdict.status === STATUS.NO_KEY) this.stats.unknownKey++;
        else if (verdict.status === STATUS.EXPIRED) this.stats.expired++;

        this.logger?.debug?.(`attestation: ${verdict.status} for "${text.slice(0, 60)}"`);
    }

    verify(payload) {
        const keyHex = payload.keyHash.toString('hex');

        if (Date.now() > payload.expiry) return { status: STATUS.EXPIRED, claimed: null };

        // The signature is over nonce, expiry and the message, in that order.
        const signatureHex = `${keyHex}:${payload.signature.toString('hex')}`;
        if (this.used.has(signatureHex)) return { status: STATUS.STALE, claimed: null };

        const entry = this.keys.get(keyHex);
        if (!entry) return { status: STATUS.NO_KEY, claimed: null };

        const expiry = Buffer.alloc(8);
        expiry.writeBigUInt64BE(BigInt(payload.expiry), 0);
        const signed = Buffer.concat([payload.nonce, expiry, payload.message]);

        let valid = false;
        try {
            valid = crypto.verify(null, signed, rawPublicKey(entry.raw), payload.signature);
        } catch {
            valid = false;
        }
        if (!valid) return { status: STATUS.INVALID, claimed: null };

        this.used.set(signatureHex, Date.now());
        const claimed = [...entry.claims];
        return {
            status: claimed.length ? STATUS.VERIFIED : STATUS.UNVERIFIED,
            claimed: claimed.length ? claimed : null
        };
    }

    // The newest verdicts for a player: by a name the key claims, or by the name
    // the line is from when the caller passed one.
    recentFor(name, limit = 4) {
        const key = String(name || '').toLowerCase();
        if (!key) return [];
        return this.verdicts
            .filter(record => (record.claimed || []).includes(key))
            .slice(0, limit);
    }

    summary() {
        return {
            enabled: this.enabled,
            started: this.started,
            keys: this.keys.size,
            loadedAt: this.lastLoad,
            pending: this.pending.size,
            ...this.stats
        };
    }
}

module.exports = {
    Attestation,
    STATUS,
    CHANNEL,
    hasLegacyRegister,
    hash16,
    parsePayload,
    readPrefixedString
};
