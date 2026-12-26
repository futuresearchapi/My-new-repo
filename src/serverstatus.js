'use strict';

// Minecraft server-list status: one direct status ping per server, and the
// icon shown beside it. The icons are the game's own server_list sprites,
// written in MiniMessage sprite markup so they survive both the /bcmm
// broadcast and a plain text component. Discord cannot draw sprites, so it
// gets a short coloured word instead.

const net = require('node:net');
const mc = require('minecraft-protocol');
const { COLOR } = require('./style');
const { dialTargets, resolveRoute } = require('./minecraft/address');
const { listedRoute } = require('./discovery');

const DEFAULT_PING_TIMEOUT_MS = 1500;
const DEFAULT_PORT = 25565;
const MAX_PACKET = 2 * 1024 * 1024;

// Vanilla Minecraft thresholds: under 150 ms is five bars, and so on.
const PING_THRESHOLDS = Object.freeze([150, 300, 600, 1000]);

const SPRITES = Object.freeze({
    5: '<sprite:"minecraft:gui":server_list/ping_5>',
    4: '<sprite:"minecraft:gui":server_list/ping_4>',
    3: '<sprite:"minecraft:gui":server_list/ping_3>',
    2: '<sprite:"minecraft:gui":server_list/ping_2>',
    1: '<sprite:"minecraft:gui":server_list/ping_1>',
    unreachable: '<sprite:"minecraft:gui":server_list/unreachable>'
});

const PINGING_FRAMES = Object.freeze([
    '<sprite:"minecraft:gui":server_list/pinging_1>',
    '<sprite:"minecraft:gui":server_list/pinging_2>',
    '<sprite:"minecraft:gui":server_list/pinging_3>',
    '<sprite:"minecraft:gui":server_list/pinging_4>',
    '<sprite:"minecraft:gui":server_list/pinging_5>'
]);

// ansi is the colour code Discord's ANSI block uses for the same state.
const SIGNALS = Object.freeze({
    ping5: { level: 'good', bars: 5, color: COLOR.good, ansi: 32, label: 'good', sprite: SPRITES[5] },
    ping4: { level: 'good', bars: 4, color: COLOR.good, ansi: 32, label: 'good', sprite: SPRITES[4] },
    ping3: { level: 'medium', bars: 3, color: 'yellow', ansi: 33, label: 'okay', sprite: SPRITES[3] },
    ping2: { level: 'poor', bars: 2, color: COLOR.bad, ansi: 31, label: 'slow', sprite: SPRITES[2] },
    ping1: { level: 'poor', bars: 1, color: COLOR.bad, ansi: 31, label: 'slow', sprite: SPRITES[1] },
    // Connected, but the status ping gave no answer. Show full bars.
    unknown: { level: 'unknown', bars: 5, color: COLOR.hint, ansi: 33, label: 'no ping', sprite: SPRITES[5] },
    // The bot is not on this server: show the red X.
    unreachable: { level: 'offline', bars: 0, color: COLOR.bad, ansi: 31, label: 'unreachable', sprite: SPRITES.unreachable }
});

function copyOf(signal) {
    return { ...signal };
}

// A measured latency in ms to the matching ping sprite. Anything without a
// real latency is the full-bars sprite when the bot is connected.
function classifyPing(ms) {
    const value = typeof ms === 'number' ? ms : Number(ms);
    if (ms === null || ms === undefined || !Number.isFinite(value) || value < 0) return copyOf(SIGNALS.unknown);
    if (value < PING_THRESHOLDS[0]) return copyOf(SIGNALS.ping5);
    if (value < PING_THRESHOLDS[1]) return copyOf(SIGNALS.ping4);
    if (value < PING_THRESHOLDS[2]) return copyOf(SIGNALS.ping3);
    if (value < PING_THRESHOLDS[3]) return copyOf(SIGNALS.ping2);
    return copyOf(SIGNALS.ping1);
}

// connected is the bot's own state. A server the bot is not on shows the red X
// even when its status ping has a measured latency.
function signalFor(status, connected = true) {
    if (connected === false) return copyOf(SIGNALS.unreachable);
    if (!status || status.online !== true || !Number.isFinite(status.ms)) return copyOf(SIGNALS.unknown);
    return classifyPing(status.ms);
}

function formatPing(status) {
    if (!status || status.online !== true || !Number.isFinite(status.ms)) return 'offline';
    return `online ${Math.max(0, Math.round(status.ms))}ms`;
}

function ansiSignal(status, connected = true) {
    const signal = signalFor(status, connected);
    return `\x1b[${signal.ansi}m${signal.label}\x1b[0m`;
}

function offlineResult() {
    return { online: false, ms: null, players: { online: 0, max: 0 }, sample: [], version: null };
}

function writeVarInt(value) {
    let rest = Number(value) >>> 0;
    const bytes = [];
    do {
        let byte = rest & 0x7f;
        rest >>>= 7;
        if (rest !== 0) byte |= 0x80;
        bytes.push(byte);
    } while (rest !== 0);
    return Buffer.from(bytes);
}

function readVarInt(buffer, offset = 0) {
    let result = 0;
    let shift = 0;
    let position = offset;
    while (position < buffer.length) {
        const byte = buffer[position++];
        result |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) return { value: result, next: position };
        shift += 7;
        if (shift > 35) return { error: true };
    }
    return null;
}

function mcString(value) {
    const body = Buffer.from(String(value), 'utf8');
    return Buffer.concat([writeVarInt(body.length), body]);
}

function handshakePacket(hostname, port, protocol) {
    const payload = Buffer.concat([
        writeVarInt(0x00),
        writeVarInt(protocol),
        mcString(hostname),
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
        writeVarInt(1)
    ]);
    return Buffer.concat([writeVarInt(payload.length), payload]);
}

const STATUS_REQUEST = Buffer.from([0x01, 0x00]);

let dataCache = null;
function protocolFor(version) {
    const supported = Array.isArray(mc.supportedVersions) ? mc.supportedVersions : [];
    const latest = mc.defaultVersion || supported[supported.length - 1];
    const wanted = version || latest;
    if (!dataCache) {
        try { dataCache = require('minecraft-data'); } catch { dataCache = null; }
    }
    for (const name of [wanted, latest]) {
        if (!name || !dataCache) continue;
        try {
            const data = dataCache(name);
            const protocol = Number(data?.version?.version);
            if (Number.isInteger(protocol) && protocol >= 0) return protocol;
        } catch { /* try the next one */ }
    }
    return 0;
}

function parseStatusResponse(buffer) {
    const length = readVarInt(buffer, 0);
    if (!length) return null;
    if (length.error || length.value < 0 || length.value > MAX_PACKET) throw new Error('bad packet length');
    if (buffer.length < length.next + length.value) return null;

    const body = buffer.subarray(length.next, length.next + length.value);
    const packetId = readVarInt(body, 0);
    if (!packetId || packetId.error || packetId.value !== 0x00) throw new Error('not a status response');

    const stringLength = readVarInt(body, packetId.next);
    if (!stringLength || stringLength.error || stringLength.value < 0 || stringLength.value > MAX_PACKET) {
        throw new Error('bad status string length');
    }
    const start = stringLength.next;
    const end = start + stringLength.value;
    if (end > body.length) throw new Error('short status response');

    const parsed = JSON.parse(body.subarray(start, end).toString('utf8'));
    if (!parsed || typeof parsed !== 'object') throw new Error('bad status JSON');
    return parsed;
}

// One TCP status exchange: handshake, status request, one JSON response. The
// round trip is measured from sending the request to reading the full answer.
function statusExchange({ host, port, hostname, protocol, timeoutMs }) {
    return new Promise(resolve => {
        let settled = false;
        let buffer = Buffer.alloc(0);
        let started = 0;
        let socket;

        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { socket?.destroy(); } catch { /* already closed */ }
            resolve(result);
        };

        const timer = setTimeout(() => finish(offlineResult()), timeoutMs);

        try {
            socket = net.createConnection({ host, port });
        } catch {
            finish(offlineResult());
            return;
        }

        socket.on('error', () => finish(offlineResult()));
        socket.on('close', () => finish(offlineResult()));
        socket.on('connect', () => {
            started = Date.now();
            const hello = Buffer.concat([
                handshakePacket(hostname, port, protocol),
                STATUS_REQUEST
            ]);
            socket.write(hello);
        });
        socket.on('data', chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length > MAX_PACKET) {
                finish(offlineResult());
                return;
            }
            let info;
            try {
                info = parseStatusResponse(buffer);
            } catch {
                finish(offlineResult());
                return;
            }
            if (!info) return;

            const online = Number(info?.players?.online);
            const max = Number(info?.players?.max);
            const sample = Array.isArray(info?.players?.sample)
                ? info.players.sample
                    .map(entry => (entry && typeof entry.name === 'string' ? entry.name : null))
                    .filter(Boolean)
                : [];

            finish({
                online: true,
                ms: Math.max(0, Math.round(Date.now() - started)),
                players: {
                    online: Number.isFinite(online) ? Math.max(0, Math.trunc(online)) : 0,
                    max: Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 0
                },
                sample,
                version: typeof info?.version?.name === 'string' ? info.version.name : null
            });
        });
    });
}

function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('timeout'));
        }, Math.max(1, ms));
        Promise.resolve(promise).then(value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        }, error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
    });
}

// Legacy injectable ping used only by callers that pass their own `ping`.
function injectedPing(server, { ping, timeoutMs }) {
    const host = String(server?.host || '').trim();
    const rawPort = Number(server?.port);
    const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;
    const started = Date.now();
    return new Promise(resolve => {
        let settled = false;
        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => finish(offlineResult()), timeoutMs);
        let attempt;
        try {
            attempt = ping({
                host,
                port,
                closeTimeout: timeoutMs,
                noPongTimeout: timeoutMs
            });
        } catch {
            finish(offlineResult());
            return;
        }
        Promise.resolve(attempt).then(info => {
            const latency = Number.isFinite(info?.latency) ? info.latency : Date.now() - started;
            const online = Number(info?.players?.online);
            const max = Number(info?.players?.max);
            finish({
                online: true,
                ms: Math.max(0, Math.round(latency)),
                players: {
                    online: Number.isFinite(online) ? Math.max(0, Math.trunc(online)) : 0,
                    max: Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 0
                },
                sample: [],
                version: null
            });
        }, () => finish(offlineResult()));
    });
}

// One status request at the address and port the bot would dial. The route is
// resolved the same way the bot resolves it (server list entry, then SRV), and
// every failure is an offline answer, never an error for the caller.
async function pingServer(server, {
    ping, version, timeoutMs = DEFAULT_PING_TIMEOUT_MS,
    resolve = resolveRoute, lookup = dialTargets
} = {}) {
    const host = String(server?.host || '').trim();
    const rawPort = Number(server?.port);
    const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;
    if (!host) return offlineResult();

    const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.floor(Number(timeoutMs))
        : DEFAULT_PING_TIMEOUT_MS;

    if (typeof ping === 'function') return injectedPing(server, { ping, timeoutMs: limit });

    const deadline = Date.now() + limit;
    let route;
    try {
        route = await withTimeout(resolve({
            host,
            port,
            fakeHost: server?.fakeHost,
            listed: listedRoute(host)
        }), limit);
    } catch {
        return offlineResult();
    }
    if (!route?.host) return offlineResult();

    let targets = [{ host: route.host, port: Number(route.port) || port }];
    try {
        const remaining = deadline - Date.now();
        if (remaining > 0) {
            const list = await withTimeout(lookup({
                route,
                host,
                port
            }), remaining);
            if (Array.isArray(list) && list.length) targets = list;
        }
    } catch { /* fall back to the resolved route itself */ }

    const protocol = protocolFor(version);
    const hostname = route.fakeHost || host;
    for (const target of targets) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const answer = await statusExchange({
            host: target.host,
            port: target.port,
            hostname,
            protocol,
            timeoutMs: remaining
        });
        if (answer.online) return answer;
    }
    return offlineResult();
}

module.exports = {
    DEFAULT_PING_TIMEOUT_MS,
    PING_THRESHOLDS,
    PINGING_FRAMES,
    SIGNALS,
    SPRITES,
    ansiSignal,
    classifyPing,
    formatPing,
    pingServer,
    protocolFor,
    signalFor
};
