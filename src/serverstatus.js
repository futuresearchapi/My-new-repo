'use strict';

// Minecraft server-list status: one status ping per server, and the signal
// shown beside it. The bars are block characters the Minecraft font can draw;
// the same bars are used in Discord through an ANSI code block, because
// Discord has no coloured text outside one.

const mc = require('minecraft-protocol');
const { COLOR } = require('./style');

const DEFAULT_PING_TIMEOUT_MS = 1500;
const DEFAULT_PORT = 25565;
const GOOD_MAX_MS = 80;
const MEDIUM_MAX_MS = 200;

const SIGNAL_BARS = Object.freeze({
    good: '▂▄▆█',
    medium: '▂▄▆▁',
    poor: '▂▄▁▁',
    offline: '××××'
});

// ansi is the colour code Discord's ANSI block uses for the same state.
const SIGNALS = Object.freeze({
    good: { level: 'good', color: COLOR.good, ansi: 32, bars: SIGNAL_BARS.good },
    medium: { level: 'medium', color: 'yellow', ansi: 33, bars: SIGNAL_BARS.medium },
    poor: { level: 'poor', color: COLOR.bad, ansi: 31, bars: SIGNAL_BARS.poor },
    offline: { level: 'offline', color: COLOR.bad, ansi: 31, bars: SIGNAL_BARS.offline }
});

function copyOf(signal) {
    return { ...signal };
}

// A latency in ms to the matching signal tier. Anything without a real latency
// is offline, so a missing or late answer never looks like a fast server.
function classifyPing(ms) {
    const value = typeof ms === 'number' ? ms : Number(ms);
    if (ms === null || ms === undefined || !Number.isFinite(value) || value < 0) return copyOf(SIGNALS.offline);
    if (value <= GOOD_MAX_MS) return copyOf(SIGNALS.good);
    if (value <= MEDIUM_MAX_MS) return copyOf(SIGNALS.medium);
    return copyOf(SIGNALS.poor);
}

function signalFor(status) {
    if (!status || status.online !== true || !Number.isFinite(status.ms)) return copyOf(SIGNALS.offline);
    return classifyPing(status.ms);
}

function formatPing(status) {
    if (!status || status.online !== true || !Number.isFinite(status.ms)) return 'offline';
    return `online ${Math.max(0, Math.round(status.ms))}ms`;
}

function ansiSignal(status) {
    const signal = signalFor(status);
    return `\x1b[${signal.ansi}m${signal.bars}\x1b[0m`;
}

// One status request at the address and port. A short timeout covers both the
// library's own close/pong timers and a promise that never settles, and every
// failure becomes an offline answer instead of an error for the caller.
function pingServer(server, { ping, timeoutMs = DEFAULT_PING_TIMEOUT_MS } = {}) {
    const host = String(server?.host || '').trim();
    const rawPort = Number(server?.port);
    const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;
    if (!host) return Promise.resolve({ online: false, ms: null });

    const run = typeof ping === 'function' ? ping : mc.ping;
    const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.floor(Number(timeoutMs))
        : DEFAULT_PING_TIMEOUT_MS;
    const started = Date.now();

    return new Promise(resolve => {
        let settled = false;
        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => finish({ online: false, ms: null }), limit);
        timer.unref?.();

        let attempt;
        try {
            attempt = run({
                host,
                port,
                closeTimeout: limit,
                noPongTimeout: limit
            });
        } catch {
            finish({ online: false, ms: null });
            return;
        }

        Promise.resolve(attempt).then(info => {
            const latency = Number.isFinite(info?.latency) ? info.latency : Date.now() - started;
            finish({ online: true, ms: Math.max(0, Math.round(latency)) });
        }, () => finish({ online: false, ms: null }));
    });
}

module.exports = {
    DEFAULT_PING_TIMEOUT_MS,
    GOOD_MAX_MS,
    MEDIUM_MAX_MS,
    SIGNAL_BARS,
    ansiSignal,
    classifyPing,
    formatPing,
    pingServer,
    signalFor
};
