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
const platform = require('../platform');

const TIMEOUT_MS = 3000;
const DEFAULT_PORT = 25565;

// Lowest priority wins; weight breaks the tie, as the record means.
function bestSrvRecord(records) {
    if (!Array.isArray(records) || !records.length) return null;
    const [best] = records
        .slice()
        .sort((a, b) => (a.priority - b.priority) || (b.weight - a.weight));
    const name = String(best?.name || '').replace(/\.$/, '');
    const port = Number(best?.port);
    if (!name || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: name, port };
}

function querySrv(host, resolve, timeoutMs) {
    return new Promise(done => {
        const timer = setTimeout(() => done(null), timeoutMs);
        timer.unref?.();
        resolve(`_minecraft._tcp.${host}`, (error, records) => {
            clearTimeout(timer);
            done(error ? null : bestSrvRecord(records));
        });
    });
}

// Android has no /etc/resolv.conf, and c-ares reads one: on Termux a build
// without it resolves no SRV record at all. The system resolver still answers
// ordinary lookups (dns.lookup goes through it), so only this query needs the
// nameservers spelled out.
function publicResolve(name, callback) {
    const resolver = new dns.Resolver();
    resolver.setServers(platform.PUBLIC_DNS_SERVERS);
    resolver.resolveSrv(name, callback);
}

async function resolveSrv(host, timeoutMs = TIMEOUT_MS) {
    const found = await querySrv(host, (name, callback) => dns.resolveSrv(name, callback), timeoutMs);
    if (found) return found;
    if (!platform.detect().android) return null;
    return querySrv(host, publicResolve, timeoutMs);
}

function cleanHost(value) {
    return String(value || '').trim().replace(/\.+$/, '').toLowerCase();
}

// A v3 onion name does not exist in DNS at all: there is no address for this
// machine to look up, no SRV record to follow and nothing to dial. Only Tor can
// turn the name into a meeting point, which is why such a server is never
// connected to directly.
function isOnion(host) {
    return cleanHost(host).endsWith('.onion');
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

// Every address a name has. A literal address is already the answer; a name is
// looked up here rather than left to net.connect, because the address family a
// machine cannot reach has to be known before a socket is built.
function lookupAddresses(host, timeoutMs = TIMEOUT_MS) {
    const name = String(host || '').trim().replace(/\.+$/, '');
    if (!name) return Promise.resolve([]);

    const family = net.isIP(name);
    if (family) return Promise.resolve([{ address: name, family }]);

    return new Promise(resolve => {
        const timer = setTimeout(() => resolve([]), timeoutMs);
        timer.unref?.();
        dns.lookup(name, { all: true }, (error, list) => {
            clearTimeout(timer);
            if (error || !Array.isArray(list)) return resolve([]);
            resolve(list.filter(entry => entry && entry.address));
        });
    });
}

// The addresses worth dialling, in the order worth trying: the one the route
// resolved to, then the name the server is filed under, with every IPv4 address
// ahead of the IPv6 ones. A server reached through an SRV record can point at a
// name that only has an AAAA record while the name players type still has an A
// record, and a machine with no IPv6 route then dials what it can reach instead
// of failing on what it cannot.
async function dialTargets({ route = null, host, port, lookup = lookupAddresses } = {}) {
    const wanted = [];
    const add = async (name, targetPort) => {
        const literal = net.isIP(String(name || '').trim().replace(/\.+$/, ''));
        if (!name) return;
        // An address is already an address; nothing is looked up for it.
        const entries = literal ? [{ address: name, family: literal }] : await lookup(name);
        for (const entry of entries) {
            const address = String(entry.address || '').trim();
            const family = Number(entry.family) || net.isIP(address);
            if (!address) continue;
            const number = Number(targetPort) > 0 ? Math.floor(Number(targetPort)) : DEFAULT_PORT;
            if (wanted.some(item => item.host === address && item.port === number)) continue;
            wanted.push({ host: address, port: number, family });
        }
    };

    await add(route?.host, route?.port || port);
    await add(host, port);

    return wanted
        .map((item, index) => ({ item, index }))
        .sort((a, b) => (a.item.family - b.item.family) || (a.index - b.index))
        .map(({ item }) => item);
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

    // An onion name is dialled as written, through Tor, with no lookup of any
    // kind: asking DNS about it only costs time and can never answer.
    if (isOnion(name)) {
        return { host: name, port: number, fakeHost: typed || name, via: 'onion' };
    }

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

// The name a server is shown by. A server with no name falls back to its
// address, or to its id when the address is hidden.
function serverName(server) {
    if (!server) return '?';
    const name = String(server.name || '').trim();
    if (name) return name;
    return serverLabel(server);
}

// The address a click can copy. A hidden server has none to give out.
function serverAddress(server) {
    if (!server || server.hidden) return null;
    return serverLabel(server);
}

module.exports = {
    DEFAULT_PORT,
    canResolve,
    cleanHost,
    dialTargets,
    isOnion,
    lookupAddresses,
    resolveRoute,
    resolveServerAddress,
    resolveSrv,
    publicResolve,
    bestSrvRecord,
    serverAddress,
    serverLabel,
    serverName
};
