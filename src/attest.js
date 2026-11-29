'use strict';

// Chat attestation, the scheme the ChipmunkMod circle uses: a client mod signs
// every message it sends, a server-side plugin relays the signature on a plugin
// channel, and a published manifest maps signing keys to the names they claim.
// The relayed blob is filed under a 16-byte SHA3-224 hash of the message text,
// so a signature can be tied to the exact line it belongs to.
//
// The relay is the extras plugin, not a vanilla channel. Its protocol
// (kso/extras-messaging-spec, messaging-lib) is:
//
//   1. the client registers `extras:register`, `extras:unregister` and
//      `extras:message` with the proxy as soon as it is logged in - one plain
//      UTF-8 list, names separated by NUL, no trailing NUL. Without that the
//      proxy drops every extras packet, so the plugin never hears about the
//      channel and nothing is ever relayed. A server does not have to announce
//      its channels first, and the ones that do may announce an empty list, so
//      this is not waited for;
//   2. the client sends `extras:register` with the channel name, a string whose
//      last byte has 0x80 set instead of a length prefix;
//   3. the server sends `extras:message` = channel string, 16-byte sender UUID,
//      then the payload.
//
// The payload itself starts with the 16-byte content hash, followed by:
// [1B compressed length][zstd message when compressed][64B signature]
// [16B key hash][2B nonce][8B expiry]. The signature covers nonce, expiry and
// the message, in that order.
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
const { parseChatLine } = require('./minecraft/chat');
const { normalizeUuid } = require('./minecraft/uuid');

const CHANNEL = 'chat-attestation/v1:stream';
const MINECRAFT_REGISTER = 'minecraft:register';
const EXTRAS_REGISTER = 'extras:register';
const EXTRAS_UNREGISTER = 'extras:unregister';
const EXTRAS_MESSAGE = 'extras:message';
// The channels the extras plugin speaks. A proxy forwards a plugin message only
// for a channel the client registered with it, so all three are registered
// before the plugin can relay anything.
const EXTRAS_CHANNELS = [EXTRAS_REGISTER, EXTRAS_UNREGISTER, EXTRAS_MESSAGE];
const DEFAULT_MANIFEST_URL = 'https://optmstc.dev/key-manifest-v1.json';
const HASH_BYTES = 16;
const LINE_TTL_MS = 2 * 60 * 1000;
const LINE_LIMIT = 800;
const VERDICT_LIMIT = 80;
// A payload that arrives before the chat line it belongs to waits this long.
const PENDING_TTL_MS = 60 * 1000;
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

function hash16(buffer) {
    return crypto.createHash('sha3-224').update(buffer).digest().subarray(0, HASH_BYTES);
}

// The extras string format: ASCII bytes with the MSB of the last byte set. It
// has no length prefix, so a channel name is 1-255 bytes.
function encodeString(value) {
    const bytes = Buffer.from(String(value), 'ascii');
    if (!bytes.length || bytes.length > 255) throw new Error('an extras string is 1-255 ascii bytes');
    bytes[bytes.length - 1] |= 0x80;
    return bytes;
}

function readString(buffer, offset = 0) {
    const bytes = [];
    for (let index = offset; index < buffer.length; index++) {
        const byte = buffer[index];
        bytes.push(byte & 0x7f);
        if (byte & 0x80) return { value: Buffer.from(bytes).toString('ascii'), offset: index + 1 };
        if (bytes.length > 255) break;
    }
    return null;
}

// What the client answers the proxy's `minecraft:register` with. NUL separated,
// no trailing NUL: an empty name is not a channel.
function proxyRegisterData() {
    return Buffer.from(EXTRAS_CHANNELS.join('\0'), 'utf8');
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

// [1B compressed length][zstd msg when compressed][64B sig][16B key hash]
// [2B nonce][8B expiry]. A compressed message needs zstd to be readable, so on a
// node without it the payload is reported as undecodable instead of invalid.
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

        // content hash (hex) -> { text, username, uuid, at }
        this.lines = new Map();
        // `hash: sender uuid` -> { payload, sender, hex, at }, waiting for a line
        this.payloads = new Map();
        // key hash (hex) -> { raw, claims: Set }
        this.keys = new Map();
        // newest first
        this.verdicts = [];
        // signature -> when it was first seen, so a replay is recognised
        this.used = new Map();

        this.stats = {
            payloads: 0,
            verified: 0,
            invalid: 0,
            unclaimed: 0,
            unknownKey: 0,
            expired: 0,
            replayed: 0,
            undecodable: 0
        };
        this.started = false;
        // The proxy announced its channels and the client answered.
        this.handshaked = false;
        // `extras:register` for our channel has been sent on this connection.
        this.registered = false;
        this.announced = [];
        this.client = null;
        this.listener = null;
        this.loading = null;
        this.lastLoad = null;
    }

    // Wires the channel listener before anything is sent, so the proxy's
    // announcement is not missed. Called once per connection.
    bind(client) {
        if (!this.enabled || !client) return false;
        if (this.client === client && this.listener) return true;

        this.stop();
        this.client = client;
        this.listener = packet => this.onCustomPayload(packet);
        client.on('custom_payload', this.listener);
        this.started = true;
        this.handshaked = false;
        this.registered = false;
        return true;
    }

    // Called on login: a connection whose handshake already completed gets its
    // channel registration now.
    start() {
        if (!this.enabled) return false;
        const client = this.bot?.client;
        if (!client) return false;
        if (this.client !== client) this.bind(client);

        this.started = true;
        // Logged in: the connection is playable, so the extras channels are
        // registered now. Waiting for the server to announce them first left the
        // registration unsent on every server that announces nothing.
        this.handshake();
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
        this.handshaked = false;
        this.registered = false;
    }

    destroy() {
        this.stop();
        this.lines.clear();
        this.payloads.clear();
        this.verdicts = [];
        this.used.clear();
    }

    // `extras:register` with the channel name, no length limit (the library's
    // default of Short.MAX_VALUE omits that field). Once per connection.
    register() {
        if (!this.enabled || !this.handshaked) return false;
        this.bot.write?.('custom_payload', {
            channel: EXTRAS_REGISTER,
            data: encodeString(CHANNEL)
        });
        this.registered = true;
        return true;
    }

    // The proxy may list the channels it can carry. The list is only logged:
    // servers answer with an empty list as often as a full one, and a plugin
    // message for a channel the client did not register is dropped either way,
    // so the registration is sent on login rather than in reply to this.
    onAnnouncement(data) {
        this.announced = data.toString('utf8').split('\0').map(name => name.trim()).filter(Boolean);
        if (!this.enabled || !this.started || this.handshaked) return;
        this.handshake();
    }

    // `minecraft:register` for the extras set, then `extras:register` for the
    // attestation channel. Once per connection: while the proxy is still in its
    // configuration phase a plugin message is not accepted, so this only runs
    // once the client is logged in, and the announcement path cannot run early.
    handshake() {
        if (!this.enabled || !this.started || this.handshaked) return false;
        this.handshaked = true;
        this.bot.write?.('custom_payload', {
            channel: MINECRAFT_REGISTER,
            data: proxyRegisterData()
        });
        this.register();
        this.logger?.debug?.('attestation: extras channels registered');
        return true;
    }

    onCustomPayload(packet) {
        if (!this.enabled || !packet?.channel) return;
        const data = Buffer.isBuffer(packet.data) ? packet.data : Buffer.from(packet.data || []);

        if (packet.channel === MINECRAFT_REGISTER) return this.onAnnouncement(data);
        if (packet.channel === EXTRAS_MESSAGE) return this.onExtrasMessage(data);
        if (packet.channel === CHANNEL) return this.onBlob(data, null);
    }

    // extras:message = channel string, sender UUID, payload.
    onExtrasMessage(data) {
        const inner = readString(data, 0);
        if (!inner || inner.value !== CHANNEL) return;
        if (inner.offset + 16 > data.length) return;
        this.onBlob(data.subarray(inner.offset + 16), data.subarray(inner.offset, inner.offset + 16));
    }

    onBlob(data, sender) {
        if (!this.enabled || !Buffer.isBuffer(data)) return;
        if (data.length < HASH_BYTES + 2) return;

        const contentHash = data.subarray(0, HASH_BYTES);
        const payload = parsePayload(data.subarray(HASH_BYTES));
        if (!payload) {
            if (data[HASH_BYTES] > 0 && typeof zlib.zstdDecompressSync !== 'function') this.stats.undecodable++;
            else this.stats.invalid++;
            return;
        }

        this.stats.payloads++;
        payload.sender = sender ? Buffer.from(sender) : null;
        const hex = contentHash.toString('hex');
        const senderUuid = normalizeUuid(payload.sender) || '';
        // Two players can say the same words, so a payload is keyed by its
        // sender as well as the hash. A line that already arrived answers here.
        const cached = this.lines.get(`${hex}:${senderUuid}`);
        if (cached) return this.finish(payload, cached, hex);

        // A re-printed line (custom chat through tellraw) carries no uuid, so it
        // is filed under the empty one. Its payload still belongs to it: the
        // line was already here, and nothing else can claim it.
        const anonymous = this.lines.get(`${hex}:`);
        if (anonymous) return this.finish(payload, anonymous, hex);

        // Arbitrary custom chat formats ("›››", "»», " - ", ...) are not known
        // ahead of time, so a line that arrived earlier is scanned substring by
        // substring until one hashes to this payload.
        for (const [lineKey, record] of this.lines) {
            if (record.uuid && senderUuid && record.uuid !== senderUuid) continue;
            if (!record.uuid && senderUuid && this.lines.has(`${hex}:${senderUuid}`)) continue;
            let matched = null;
            for (let i = 0; i < record.text.length && !matched; i++) {
                for (let j = i + 1; j <= record.text.length; j++) {
                    const sub = record.text.slice(i, j).trim();
                    if (sub && hash16(Buffer.from(sub, 'utf8')).toString('hex') === hex) { matched = sub; break; }
                }
            }
            if (matched) return this.finish(payload, { ...record, text: matched }, hex);
        }

        this.payloads.set(`${hex}:${senderUuid}`, { payload, sender: senderUuid, hex, at: Date.now() });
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
        const text = String(line);
        const candidates = new Set([text]);
        if (parsed?.message) candidates.add(String(parsed.message));
        for (const candidate of [...candidates]) {
            const cut = candidate.lastIndexOf('› ');
            if (cut !== -1) candidates.add(candidate.slice(cut + 2).trim());
            const colon = candidate.indexOf(': ');
            if (colon !== -1 && colon < 40) candidates.add(candidate.slice(colon + 2).trim());
            const angle = candidate.lastIndexOf('> ');
            if (angle !== -1) candidates.add(candidate.slice(angle + 2).trim());
        }

        // The sender is the packet's when it has one. A line a chat plugin
        // reprinted carries only text, so the name and the body are read back
        // off it - the same fallback the reference client uses. Without the
        // body, a re-printed line whose separator is not one of the cuts above
        // ("Name » hello", "<Name> hello") could never be matched.
        const extracted = parsed?.username ? null : parseChatLine(text);
        let username = parsed?.username || extracted?.username || '';
        // Custom chat formats are arbitrary, so a line may carry a name that
        // parseChatLine does not recognise. If a loaded key claims a name that
        // appears in the line, attribute the line to it so a valid signature can
        // still be reported as verified.
        if (!username) {
            const lower = text.toLowerCase();
            outer: for (const entry of this.keys.values()) {
                for (const claim of entry.claims) {
                    if (claim && lower.includes(claim)) { username = claim; break outer; }
                }
            }
        }
        const uuid = normalizeUuid(parsed?.uuid) || '';
        if (extracted?.message) candidates.add(String(extracted.message));

        const now = Date.now();

        // A payload may have arrived before this line, and the custom chat format
        // is unknown, so scan the line's substrings for any pending payload.
        this.matchPendingPayloads(text, { username, uuid, at: now });
        for (const candidate of candidates) {
            const clean = candidate.trim();
            if (!clean) continue;
            const hex = hash16(Buffer.from(clean, 'utf8')).toString('hex');
            const record = { text: clean, username, uuid, at: now };
            this.lines.set(`${hex}:${uuid}`, record);
            this.drain(hex, record);
        }
        this.prune();
    }

    // A payload may only be spent on a line from the player who sent it, and a
    // line without a uuid (a reprinted system line) may spend the newest payload
    // for that text - but not one another player's own line is waiting for.
    drain(hex, record) {
        for (const [key, entry] of this.payloads) {
            if (entry.hex !== hex) continue;
            if (record.uuid && entry.sender && entry.sender !== record.uuid) continue;
            if (!record.uuid && entry.sender && this.lines.has(`${hex}:${entry.sender}`)) continue;
            this.payloads.delete(key);
            this.finish(entry.payload, record, hex);
        }
    }

    // A payload may have arrived before its line, and the custom chat format is
    // not known in advance, so every substring of the line is hashed and checked
    // against the pending payloads. A 128-bit hash makes a coincidental match
    // negligible, and the sender is still verified before spending a payload.
    matchPendingPayloads(lineText, base) {
        if (!this.payloads.size) return;
        const subs = new Set();
        for (let i = 0; i < lineText.length; i++) {
            for (let j = i + 1; j <= lineText.length; j++) {
                const sub = lineText.slice(i, j).trim();
                if (sub) subs.add(sub);
            }
        }
        for (const [key, entry] of [...this.payloads.entries()]) {
            if (!this.payloads.has(key)) continue;
            let matched = null;
            for (const sub of subs) {
                if (hash16(Buffer.from(sub, 'utf8')).toString('hex') === entry.hex) { matched = sub; break; }
            }
            if (!matched) continue;
            const record = { text: matched, username: base.username, uuid: base.uuid, at: base.at };
            if (record.uuid && entry.sender && entry.sender !== record.uuid) continue;
            if (!record.uuid && entry.sender && this.lines.has(`${entry.hex}:${entry.sender}`)) continue;
            this.payloads.delete(key);
            this.finish(entry.payload, record, entry.hex);
        }
    }

    prune() {
        const now = Date.now();
        if (this.lines.size > LINE_LIMIT) {
            const old = [...this.lines.entries()]
                .sort((a, b) => a[1].at - b[1].at);
            for (const [key] of old.slice(0, this.lines.size - LINE_LIMIT)) this.lines.delete(key);
        }
        for (const [key, entry] of this.payloads) {
            if (now - entry.at > PENDING_TTL_MS) this.payloads.delete(key);
        }
        for (const [hex, id] of this.used) {
            if (now - id > 60 * 60 * 1000) this.used.delete(hex);
        }
    }

    finish(payload, record, contentHashHex) {
        // Not compressed: the message travels with the payload and no line is
        // needed to verify it. Compressed: the text has to come from the cache.
        if (!payload.message) payload.message = Buffer.from(record.text, 'utf8');

        const verdict = this.verify(payload, record.username);
        const text = payload.message.toString('utf8');
        this.verdicts.unshift({
            at: Date.now(),
            status: verdict.status,
            text,
            key: payload.keyHash.toString('hex'),
            claimed: verdict.claimed,
            expiry: payload.expiry,
            sender: payload.sender ? normalizeUuid(payload.sender) : null,
            senderName: record.username || null,
            hash: contentHashHex
        });
        if (this.verdicts.length > VERDICT_LIMIT) this.verdicts.length = VERDICT_LIMIT;

        if (verdict.status === STATUS.VERIFIED) this.stats.verified++;
        else if (verdict.status === STATUS.INVALID) this.stats.invalid++;
        else if (verdict.status === STATUS.UNVERIFIED) this.stats.unclaimed++;
        else if (verdict.status === STATUS.NO_KEY) this.stats.unknownKey++;
        else if (verdict.status === STATUS.EXPIRED) this.stats.expired++;
        else if (verdict.status === STATUS.STALE) this.stats.replayed++;

        this.logger?.debug?.(`attestation: ${verdict.status} for "${text.slice(0, 60)}"`);
    }

    verify(payload, senderName) {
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
        // A valid signature is not a verified name: the key has to claim the name
        // the line came from. That is what the manifest is for.
        const named = Boolean(senderName) && claimed.includes(String(senderName).toLowerCase());
        return {
            status: named ? STATUS.VERIFIED : STATUS.UNVERIFIED,
            claimed: claimed.length ? claimed : null
        };
    }

    // The newest verdicts for a player: by a name the key claims, or by the name
    // the line is from when the caller passed one.
    recentFor(name, limit = 4) {
        const key = String(name || '').toLowerCase();
        if (!key) return [];
        return this.verdicts
            .filter(record => (record.claimed || []).includes(key) || record.senderName?.toLowerCase() === key)
            .slice(0, limit);
    }

    summary() {
        return {
            enabled: this.enabled,
            started: this.started,
            handshaked: this.handshaked,
            registered: this.registered,
            keys: this.keys.size,
            loadedAt: this.lastLoad,
            pending: this.payloads.size,
            ...this.stats
        };
    }
}

module.exports = {
    Attestation,
    STATUS,
    CHANNEL,
    EXTRAS_CHANNELS,
    encodeString,
    readString,
    proxyRegisterData,
    hash16,
    parsePayload
};
