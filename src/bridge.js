'use strict';

// The out-of-band command bridge.
//
// Chat attestation lets a client prove a chat line; this goes one step further
// and moves the whole exchange off chat. A client mod (chipmunkmod) announces
// itself, the bot learns which command prefixes that client will capture, and
// from then on:
//
//   client -> bot   the player typed "\\help" and the mod sent it here instead
//                   of to chat, so no server ever sees the line;
//   bot -> client   the reply (colours, hovers, buttons) is sent here and the
//                   client prints it locally, so no tellraw is issued.
//
// Transport is the extras plugin, the same relay chat-attestation uses:
//
//   extras:message = <channel name> <16-byte sender UUID> <payload>
//
// The server attaches the sender UUID, so a payload cannot claim to be from
// someone else. That is what makes a bridged command as trustworthy as signed
// chat for rank purposes.
//
// Two logical channels keep the directions apart, because extras forwards a
// message to every player registered on the channel:
//
//   vbot/bridge/v1:control   bot -> client   hello, ready, replies
//   vbot/bridge/v1:commands  client -> bot   identify, commands
//
// Handshake (per player, and repeated when a player joins or every minute):
//
//   bot   -> hello     { id, bot, prefixes }
//   client-> identify  { id, mod, version, key }   key = raw P-256 point
//   both derive AES-256-GCM key = HKDF(ECDH, salt=id, info=bridge id)
//   bot   -> ready     { id }
//
// The client only starts capturing its bot prefix after `ready`, so a bot that
// does not speak this protocol changes nothing for the player.

const crypto = require('node:crypto');
const { normalizeUuid } = require('./minecraft/uuid');

const MINECRAFT_REGISTER = 'minecraft:register';
const EXTRAS_REGISTER = 'extras:register';
const EXTRAS_UNREGISTER = 'extras:unregister';
const EXTRAS_MESSAGE = 'extras:message';
const EXTRAS_CHANNELS = [EXTRAS_REGISTER, EXTRAS_UNREGISTER, EXTRAS_MESSAGE];

const CONTROL_CHANNEL = 'vbot/bridge/v1:control';
const COMMANDS_CHANNEL = 'vbot/bridge/v1:commands';

const PROTOCOL = 1;
const MOD_ID = 'chipmunkmod';
const HKDF_INFO = 'vbot-bridge/v1';
// One plugin message is small; a long reply is split into JSON text chunks and
// reassembled by the client before it parses.
const CHUNK_BYTES = 8000;
// A challenge is only good for a handshake that is already in flight.
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
// Commands are relayed by the server, so a stale one is a replay.
const COMMAND_SKEW_MS = 2 * 60 * 1000;
const SESSION_TTL_MS = 15 * 60 * 1000;
const HELLO_REPEAT_MS = 60 * 1000;
const JOIN_DEBOUNCE_MS = 1500;
// A player cannot type faster than this; a client loop must not become a bot loop.
const COMMAND_MIN_INTERVAL_MS = 250;

// SPKI DER header of an uncompressed P-256 point; the 65 raw bytes follow it.
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

const toBase64 = value => Buffer.from(value).toString('base64');

function fromBase64(value) {
    try {
        return Buffer.from(String(value || ''), 'base64');
    } catch {
        return null;
    }
}

// extras' string format: ASCII bytes with the MSB of the last byte set.
function encodeString(value) {
    const bytes = Buffer.from(String(value), 'ascii');
    if (!bytes.length || bytes.length > 255) throw new Error('an extras string is 1-255 ascii bytes');
    bytes[bytes.length - 1] |= 0x80;
    return bytes;
}

function proxyRegisterData() {
    return Buffer.from(EXTRAS_CHANNELS.join('\0'), 'utf8');
}

// extras' string format, read back: the first byte with the MSB set ends it.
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

function rawPoint(publicKey) {
    const der = publicKey.export({ type: 'spki', format: 'der' });
    return der.subarray(der.length - 65);
}

function peerKey(raw) {
    if (!Buffer.isBuffer(raw) || raw.length !== 65 || raw[0] !== 4) return null;
    try {
        return crypto.createPublicKey({
            key: Buffer.concat([P256_SPKI_PREFIX, raw]),
            format: 'der',
            type: 'spki'
        });
    } catch {
        return null;
    }
}

class Bridge {
    constructor({ bot, config, logger }) {
        this.bot = bot;
        this.logger = logger;
        this.config = config?.bot?.bridge || {};
        this.enabled = this.config.enabled !== false;
        this.prefixes = Array.isArray(config?.bot?.prefixes) ? config.bot.prefixes.slice() : [];

        // uuid -> { uuid, name, key, prefixes, mod, version, at, lastCommandAt }
        this.sessions = new Map();
        // challenge id -> { privateKey, at }
        this.challenges = new Map();
        this.client = null;
        this.listener = null;
        this.started = false;
        this.registered = false;
        this.helloAt = 0;
        this.joinTimer = null;
        this.repeatTimer = null;
    }

    // ---- connection -------------------------------------------------------

    bind(client) {
        if (!this.enabled || !client) return false;
        if (this.client === client && this.listener) return true;

        this.stop();
        this.client = client;
        this.listener = packet => this.onCustomPayload(packet);
        client.on('custom_payload', this.listener);
        // A player who just joined may be running the mod: ask again, once the
        // join burst has settled.
        client.on('player_info', this.onPlayerInfo);
        client.on('player_info_update', this.onPlayerInfo);
        client.on('player_remove', this.onPlayerRemove);
        this.playerListeners = true;
        return true;
    }

    start() {
        if (!this.enabled) return false;
        const client = this.bot?.client;
        if (!client) return false;
        if (this.client !== client) this.bind(client);

        this.started = true;
        this.handshake();
        this.hello();
        if (!this.repeatTimer) {
            this.repeatTimer = setInterval(() => this.hello(), HELLO_REPEAT_MS);
            this.repeatTimer.unref?.();
        }
        return true;
    }

    stop() {
        if (this.client && this.listener) {
            this.client.removeListener?.('custom_payload', this.listener);
        }
        if (this.client && this.playerListeners) {
            this.client.removeListener?.('player_info', this.onPlayerInfo);
            this.client.removeListener?.('player_info_update', this.onPlayerInfo);
            this.client.removeListener?.('player_remove', this.onPlayerRemove);
            this.playerListeners = false;
        }
        if (this.joinTimer) clearTimeout(this.joinTimer);
        if (this.repeatTimer) clearInterval(this.repeatTimer);
        this.joinTimer = null;
        this.repeatTimer = null;
        this.client = null;
        this.listener = null;
        this.started = false;
        this.registered = false;
        this.sessions.clear();
        this.challenges.clear();
    }

    destroy() {
        this.stop();
    }

    handshake() {
        if (!this.enabled || !this.started || this.registered) return false;
        this.registered = true;
        // A proxy forwards a plugin message only for a channel the client
        // registered, so the extras set goes first.
        this.bot.write?.(MINECRAFT_REGISTER, proxyRegisterData());
        this.bot.write?.(EXTRAS_REGISTER, encodeString(COMMANDS_CHANNEL));
        this.logger?.debug?.('bridge: listening on ' + COMMANDS_CHANNEL);
        return true;
    }

    // ---- handshake --------------------------------------------------------

    onPlayerInfo = () => {
        if (this.joinTimer) return;
        this.joinTimer = setTimeout(() => {
            this.joinTimer = null;
            this.hello();
        }, JOIN_DEBOUNCE_MS);
        this.joinTimer.unref?.();
    };

    onPlayerRemove = packet => {
        const gone = new Set();
        for (const list of [packet?.players, packet?.entries, packet?.data]) {
            if (!Array.isArray(list)) continue;
            for (const entry of list) {
                const uuid = normalizeUuid(entry?.uuid ?? entry);
                if (uuid) gone.add(uuid);
                if (typeof entry?.name === 'string') gone.add(entry.name.toLowerCase());
            }
        }
        if (!gone.size) return;
        for (const [uuid, session] of this.sessions) {
            if (gone.has(uuid) || gone.has(session.name)) {
                this.sessions.delete(uuid);
                this.logger?.debug?.(`bridge: ${session.name} left, session dropped`);
            }
        }
    };

    // Asks every player running the mod to identify itself. The reply carries
    // the prefixes that client will capture, so nothing is assumed about them.
    hello() {
        if (!this.enabled || !this.started || !this.client) return false;
        this.helloAt = Date.now();

        const id = crypto.randomBytes(8).toString('hex');
        let keypair;
        try {
            keypair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        } catch (error) {
            this.logger?.warn?.(`bridge: could not create a handshake key: ${error.message}`);
            return false;
        }
        this.challenges.set(id, { privateKey: keypair.privateKey, at: Date.now() });
        this.pruneChallenges();

        // The hello carries the ephemeral public point; the client answers with
        // its own in `identify`, and both sides derive the same AES key from
        // the challenge id. That is the whole handshake.
        return this.send(CONTROL_CHANNEL, {
            v: PROTOCOL,
            t: 'hello',
            id,
            bot: this.bot?.username ?? null,
            prefixes: this.prefixes,
            key: toBase64(rawPoint(keypair.publicKey))
        });
    }

    pruneChallenges() {
        const now = Date.now();
        for (const [id, entry] of this.challenges) {
            if (now - entry.at > CHALLENGE_TTL_MS) this.challenges.delete(id);
        }
        for (const [uuid, session] of this.sessions) {
            if (now - session.at > SESSION_TTL_MS && !session.active) this.sessions.delete(uuid);
        }
    }

    onIdentify(sender, frame) {
        const challenge = this.challenges.get(String(frame.id || ''));
        if (!challenge) {
            this.logger?.debug?.('bridge: identify for an unknown challenge; ignored');
            return false;
        }
        if (frame.mod !== MOD_ID) {
            // Anything but a SkidMod client is not something this bridge can
            // speak to; its chat keeps going through the server.
            this.logger?.debug?.(`bridge: ${sender} identifies as ${frame.mod}, not ${MOD_ID}`);
            return false;
        }

        const peer = peerKey(fromBase64(frame.key));
        if (!peer) {
            this.logger?.debug?.(`bridge: ${sender} sent no usable key`);
            return false;
        }

        let shared;
        try {
            shared = crypto.diffieHellman({ privateKey: challenge.privateKey, publicKey: peer });
        } catch (error) {
            this.logger?.debug?.(`bridge: handshake with ${sender} failed: ${error.message}`);
            return false;
        }

        const name = this.nameForUuid(sender);
        if (!name) {
            this.logger?.debug?.(`bridge: ${sender} is not a listed player; ignored`);
            return false;
        }

        const key = Buffer.from(crypto.hkdfSync(
            'sha256',
            shared,
            Buffer.from(String(frame.id), 'utf8'),
            Buffer.from(HKDF_INFO, 'utf8'),
            32
        ));

        const prefixes = Array.isArray(frame.prefixes)
            ? frame.prefixes.map(prefix => String(prefix)).filter(Boolean)
            : this.prefixes;

        const previous = this.sessions.get(sender);
        this.challenges.delete(String(frame.id));
        this.sessions.set(sender, {
            uuid: sender,
            name,
            key,
            // A hello every minute replaces the key, and a reply already on its
            // way was sealed with the old one, so it is still accepted.
            previousKey: previous?.key ?? null,
            prefixes,
            mod: frame.mod,
            version: typeof frame.version === 'string' ? frame.version : null,
            at: Date.now(),
            lastCommandAt: 0,
            active: true
        });

        this.logger?.info?.(`bridge: ${name} is compatible (${frame.mod} ${frame.version || '?'})`);
        // Only after this does the client start capturing its prefix, so a
        // client whose bot is not answering leaves chat alone.
        return this.send(CONTROL_CHANNEL, { v: PROTOCOL, t: 'ready', id: frame.id, bot: this.bot?.username ?? null });
    }

    // ---- frames -----------------------------------------------------------

    onCustomPayload(packet) {
        if (!this.enabled || !packet?.channel) return;
        if (packet.channel !== EXTRAS_MESSAGE) return;

        const data = Buffer.isBuffer(packet.data) ? packet.data : Buffer.from(packet.data || []);
        const inner = readString(data, 0);
        if (!inner || inner.value !== COMMANDS_CHANNEL) return;
        if (inner.offset + 16 > data.length) return;

        const sender = normalizeUuid(data.subarray(inner.offset, inner.offset + 16));
        if (!sender) return;
        const payload = data.subarray(inner.offset + 16);

        let frame;
        try {
            frame = JSON.parse(payload.toString('utf8'));
        } catch {
            return;
        }
        if (!frame || frame.v !== PROTOCOL) return;

        if (frame.t === 'identify') return void this.onIdentify(sender, frame);
        if (frame.t === 'cmd') return void this.onCommand(sender, frame);
    }

    onCommand(sender, frame) {
        const session = this.sessions.get(sender);
        if (!session) return;

        const plain = this.decrypt(session.key, frame.d)
            ?? (session.previousKey ? this.decrypt(session.previousKey, frame.d) : null);
        if (plain === null) {
            this.logger?.debug?.(`bridge: could not decrypt a command from ${session.name}`);
            return;
        }

        let body;
        try {
            body = JSON.parse(plain);
        } catch {
            return;
        }

        const text = String(body?.text ?? '').trim();
        if (!text || text.startsWith('/')) return;
        if (Number.isFinite(body?.at) && Math.abs(Date.now() - Number(body.at)) > COMMAND_SKEW_MS) {
            this.logger?.debug?.(`bridge: stale command from ${session.name} dropped`);
            return;
        }
        if (!this.prefixes.some(prefix => text.toLowerCase().startsWith(prefix.toLowerCase()))) return;

        const now = Date.now();
        if (now - session.lastCommandAt < COMMAND_MIN_INTERVAL_MS) return;
        session.lastCommandAt = now;
        session.at = now;

        const parsed = { username: session.name, message: text, uuid: sender };
        this.logger?.debug?.(`bridge: ${session.name} ran ${text}`);
        Promise.resolve()
            .then(() => this.bot.registry.dispatch({
                bot: this.bot,
                parsed,
                // extras attaches the sender UUID server-side, so the name on
                // this line is as good as signed chat, and the rank counts.
                verified: true,
                real: true,
                bridge: true
            }))
            .catch(error => this.logger?.error?.(`bridge command failed: ${error.message}`));
    }

    // ---- replies ----------------------------------------------------------

    sessionFor(username) {
        const key = String(username || '').toLowerCase();
        if (!key) return null;
        for (const session of this.sessions.values()) {
            if (session.name === key) return session;
        }
        return null;
    }

    canReply(username) {
        return this.enabled && Boolean(this.sessionFor(username));
    }

    // What is known about a player's client, and nothing secret: the key stays
    // inside the session. `attest` prints this next to a player's lines.
    clientFor(username) {
        const session = this.sessionFor(username);
        if (!session) return null;
        return {
            name: session.name,
            mod: session.mod,
            version: session.version,
            prefixes: session.prefixes.slice(),
            since: session.at
        };
    }

    // Sends a reply component to one compatible player. Returns false when the
    // player has no session, so the caller falls back to tellraw.
    reply(username, component, source = 'reply') {
        const session = this.sessionFor(username);
        if (!session) return false;

        const shaped = shapeForClient(component, session.prefixes);
        const text = JSON.stringify({ source: String(source || 'reply'), component: shaped });
        const bytes = Buffer.from(text, 'utf8');
        const group = crypto.randomBytes(4).toString('hex');
        const count = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));

        for (let index = 0; index < count; index++) {
            const slice = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
            const sealed = this.encrypt(session.key, slice);
            if (!sealed) return false;
            this.send(CONTROL_CHANNEL, {
                v: PROTOCOL,
                t: 'reply',
                g: group,
                i: index,
                n: count,
                d: sealed
            });
        }
        return true;
    }

    // ---- crypto -----------------------------------------------------------

    encrypt(key, bytes) {
        try {
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
            const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
            return toBase64(Buffer.concat([iv, body, cipher.getAuthTag()]));
        } catch (error) {
            this.logger?.warn?.(`bridge: encrypt failed: ${error.message}`);
            return null;
        }
    }

    decrypt(key, encoded) {
        const sealed = fromBase64(encoded);
        if (!sealed || sealed.length < 12 + 16) return null;
        try {
            const iv = sealed.subarray(0, 12);
            const tag = sealed.subarray(sealed.length - 16);
            const body = sealed.subarray(12, sealed.length - 16);
            const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
            decipher.setAuthTag(tag);
            return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
        } catch {
            return null;
        }
    }

    // ---- output -----------------------------------------------------------

    send(channel, frame) {
        const data = Buffer.from(JSON.stringify(frame), 'utf8');
        const target = this.bot?.client;
        if (!target) return false;
        try {
            this.bot.write?.(EXTRAS_MESSAGE, Buffer.concat([encodeString(channel), data]));
            return true;
        } catch (error) {
            this.logger?.debug?.(`bridge: could not send on ${channel}: ${error.message}`);
            return false;
        }
    }

    nameForUuid(uuid) {
        const wanted = normalizeUuid(uuid);
        if (!wanted) return null;
        for (const [key, player] of this.bot.online || new Map()) {
            if (normalizeUuid(player?.uuid) === wanted) return key;
        }
        for (const [name, known] of this.bot.known || new Map()) {
            if (normalizeUuid(known) === wanted) return name;
        }
        return null;
    }

    summary() {
        return {
            enabled: this.enabled,
            started: this.started,
            registered: this.registered,
            prefixes: this.prefixes,
            compatible: [...this.sessions.values()].map(session => ({
                name: session.name,
                mod: session.mod,
                version: session.version,
                since: session.at
            }))
        };
    }
}

// A bridge reply is a neutral component (the same shape tellraw.js takes), so
// the client has to be able to turn it into chat itself. Clicks that were meant
// to be typed back at the bot become a `run_command` of that exact chat line:
// the client intercepts it before the server sees it, so one click runs the
// command over the bridge. Nothing here uses a click token, because a token's
// echo line only exists when tellraw goes through the server.
function shapeForClient(component, prefixes) {
    if (Array.isArray(component)) return component.map(part => shapeForClient(part, prefixes));
    if (!component || typeof component !== 'object') return component;

    const out = { ...component };
    const click = out.click;
    if (click && typeof click === 'object') {
        const value = typeof click.value === 'string' ? click.value : null;
        const isCommand = click.action === 'run_command' || click.action === 'suggest_command';
        if (isCommand && value && prefixes.some(prefix => value.startsWith(prefix))) {
            out.click = { action: 'run_command', value };
        } else if (click.action === 'suggest_command' && value) {
            out.click = { action: 'suggest_command', value };
        } else if (click.action === 'run_command') {
            // A token or a server command has no meaning on a client that never
            // talks to the server for it; keep the text, drop the button.
            delete out.click;
        }
    }
    if (Array.isArray(out.extra)) out.extra = out.extra.map(part => shapeForClient(part, prefixes));
    return out;
}

module.exports = {
    Bridge,
    CONTROL_CHANNEL,
    COMMANDS_CHANNEL,
    PROTOCOL,
    MOD_ID,
    CHUNK_BYTES,
    encodeString,
    shapeForClient
};
