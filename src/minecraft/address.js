'use strict';

// A Minecraft address is not always a host with an A record. play.norat.pw and
// alt.norat.pw have none at all: the only way in is their _minecraft._tcp SRV
// record, which is what a client looks up before it dials.
//
// minecraft-protocol follows that record itself, but only on its own default
// connect path - anything that hands the client a socket (the WARP proxy) skips
// it, and then the name is resolved by the far end, where it does not exist.

const dns = require('node:dns');
const net = require('node:net');

const TIMEOUT_MS = 3000;
const DEFAULT_PORT = 25565;

function resolveSrv(host, timeoutMs = TIMEOUT_MS) {
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
        dns.resolveSrv(`_minecraft._tcp.${host}`, (error, records) => {
            clearTimeout(timer);
            if (error || !Array.isArray(records) || !records.length) return resolve(null);

            // Lowest priority wins; weight breaks the tie, as the record means.
            const [best] = records
                .slice()
                .sort((a, b) => (a.priority - b.priority) || (b.weight - a.weight));
            const name = String(best?.name || '').replace(/\.$/, '');
            const port = Number(best?.port);
            if (!name || !Number.isInteger(port) || port < 1 || port > 65535) return resolve(null);
            resolve({ host: name, port });
        });
    });
}

function cleanHost(value) {
    return String(value || '').trim().replace(/\.+$/, '').toLowerCase();
}

// Where to dial, and nothing else: the name to say hello with stays the caller's
// business. A non-default port is the operator saying exactly where to go, and
// an IP has nothing to look up.
async function resolveServerAddress({ host, port } = {}) {
    const name = String(host || '').trim();
    const number = Number(port) > 0 ? Math.floor(Number(port)) : DEFAULT_PORT;
    if (!name || net.isIP(name) || number !== DEFAULT_PORT) return { host: name, port: number };
    return (await resolveSrv(name)) || { host: name, port: number };
}

// Whether a name can be dialled at all. A listed hostname normally has an A
// record; one whose domain has gone stale does not, and the list still knows
// the address it last reached the server on.
function canResolve(host, timeoutMs = TIMEOUT_MS) {
    if (!host) return Promise.resolve(false);
    if (net.isIP(host)) return Promise.resolve(true);
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
        dns.lookup(host, error => {
            clearTimeout(timer);
            resolve(!error);
        });
    });
}

// Both halves of a connection, decided once:
//  - the host and port to dial, and
//  - the name to say in the handshake.
// A listed server is authoritative for both, because the list is what knows the
// hostname its ping reaches, the port it is registered on, and the address
// players type to get to it (`raw.address`, or `raw.forced_hostname` when the
// operator set one). That is why a server like chipmunk needs nothing written
// by hand: it is registered as kaboom.chipmunk.land, reached at
// u0.chipmunk.land:17891, and neither name is the one it is filed under.
//
// Without a listed entry the SRV record is what a client would follow, and the
// name the operator wrote is the one a player would type.
async function resolveRoute({ host, port, fakeHost, listed = null, lookupHost = canResolve } = {}) {
    const name = cleanHost(host);
    const number = Number(port) > 0 ? Math.floor(Number(port)) : DEFAULT_PORT;
    const typed = cleanHost(fakeHost);

    if (listed && listed.host) {
        const resolved = await lookupHost(listed.host);
        return {
            host: resolved ? listed.host : (listed.ip || listed.host),
            port: listed.port || number,
            fakeHost: typed || listed.fakeHost || name,
            via: 'list'
        };
    }

    const target = await resolveServerAddress({ host: name, port: number });
    return {
        host: target.host,
        port: target.port,
        fakeHost: typed || name,
        via: target.host === name && target.port === number ? 'direct' : 'srv'
    };
}

// What a reply, a log line or a click-to-copy is allowed to say about where a
// bot is dialled. A hidden server keeps its address out of every one of them:
// the name is all anyone gets, and the config is the only place the address
// lives.
function serverLabel(server) {
    if (!server) return '?';
    if (server.hidden) return String(server.id || 'hidden');
    return `${server.host || '?'}:${server.port || '?'}`;
}

module.exports = {
    DEFAULT_PORT,
    canResolve,
    cleanHost,
    resolveRoute,
    resolveServerAddress,
    resolveSrv,
    serverLabel
};
