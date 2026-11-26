'use strict';

// Servers the bot can find on its own: `minecraft.discovery` names a server
// list, and every entry on it that a bot can actually play on is added to the
// run at startup. The list is also what says which servers still exist: a
// configured server it no longer has is dropped from the run (config.json is
// not rewritten, so turning discovery off brings it back). Addresses already
// in the config are never joined twice.

const net = require('node:net');
const { randomName } = require('./config');

const DEFAULT_URL = 'https://api.optmstc.dev/server-list/v1/servers';
const FETCH_TIMEOUT_MS = 10000;
const MAX_BYTES = 4 * 1024 * 1024;
const HOST = /^[a-z0-9.-]+$/i;

function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// An entry the list marks as offline mode, up, and with nothing in front of it
// asking for a login or a registration: a bot with a random name can join as
// it is. A premium server refuses an offline account, a login plugin waits for
// a /login, and an alternative authenticator is another auth server where the
// name has to be registered first.
function joinable(entry) {
    if (!isObject(entry)) return false;
    const metadata = isObject(entry.metadata) ? entry.metadata : {};
    if (metadata.premium !== false) return false;
    if (metadata.down === true) return false;
    if (metadata.auth_plugin) return false;
    if (metadata.alternative_authenticator) return false;
    return true;
}

// The hostname is what a client types, and the list writes it with a trailing
// dot ("kbpw.de."), which does not resolve everywhere. The port the list gives
// is the one to dial; an entry with port 0 is not a server anyone can reach.
function addressOf(entry) {
    if (!isObject(entry)) return null;

    const host = String(entry.hostname || '').trim().replace(/\.+$/, '').toLowerCase();
    if (!host || host.length > 253 || !HOST.test(host)) return null;

    const port = Number(entry.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

    // A list can carry a local server (localhost, 127.0.0.1, ::1); dialling it
    // from here would reach this machine, not that server.
    if (host === 'localhost' || host === '0.0.0.0') return null;
    if (net.isIP(host) && /^(?:127\.|0\.|::1$|::ffff:127\.)/i.test(host)) return null;

    return { host, port };
}

function addressKey(host, port) {
    const name = String(host || '').trim().replace(/\.+$/, '').toLowerCase();
    const number = Number(port);
    if (!name || !Number.isInteger(number) || number < 1 || number > 65535) return null;
    return `${name}:${number}`;
}

// The address the owner registered, which is not always the hostname a client
// dials: Kaboom is registered as kaboom.pw and reached at play.kaboom.pw. It is
// only used to recognise a server the config already has, never to dial one.
function registeredHost(entry) {
    const raw = String(entry?.raw?.address || '').trim().replace(/\.+$/, '').toLowerCase();
    if (!raw || raw.length > 253 || !HOST.test(raw)) return null;
    return raw;
}

// Every key that names this entry: the hostname to dial and the address it is
// registered under, both with the same port. A configured server that matches
// either is the same server, however the operator spelled it.
function entryKeys(entry, address) {
    const keys = [addressKey(address.host, address.port)];
    const registered = registeredHost(entry);
    if (registered) keys.push(addressKey(registered, address.port));
    return keys.filter(Boolean);
}

// A bot id from the server's name: lowercase, words joined by dashes, and a
// number added when the config (or an earlier entry) already took that id.
// Ids are what a player's records are filed under, so they stay the same from
// one run to the next.
function idFor(name, host, taken) {
    const base = String(name || host || 'server')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'server';

    let id = base;
    let n = 2;
    while (taken.has(id)) id = `${base}-${n++}`;
    taken.add(id);
    return id;
}

function toServer(entry, address, takenIds) {
    const metadata = isObject(entry.metadata) ? entry.metadata : {};
    return {
        id: idFor(metadata.name, address.host, takenIds),
        enabled: true,
        host: address.host,
        port: address.port,
        // The name the server is reached under on a proxy is not always the
        // host that is dialled: the registered address is the canonical one,
        // so it is what the handshake (and any virtual host routing) uses.
        fakeHost: registeredHost(entry) || address.host,
        // These are not servers the operator picked, so they get a throwaway
        // name rather than an identity anything is tied to.
        username: randomName(),
        randomName: true,
        auth: 'offline',
        version: false,
        // No Discord channel of its own, and no address to hide: it is listed
        // publicly anyway.
        channelId: null,
        prefix: null,
        hidden: false
    };
}

async function fetchList({ url, fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('no fetch available');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
        const response = await fetchImpl(url, {
            signal: controller.signal,
            headers: { accept: 'application/json' }
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const text = await response.text();
        if (text.length > MAX_BYTES) throw new Error('the list is larger than expected');
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed)) throw new Error('the list is not an array');
        return parsed;
    } finally {
        clearTimeout(timer);
    }
}

// Appends the list's joinable servers to config.minecraft.servers and returns
// the ones that were added. A configured server at the same host and port is
// left as the operator wrote it, and an address the list itself repeats is
// only taken once. Any failure leaves the configured servers untouched: the bot
// still starts, it just starts with what the config has.
async function discoverServers({ config, logger = null, fetchImpl = globalThis.fetch } = {}) {
    const settings = isObject(config?.minecraft?.discovery) ? config.minecraft.discovery : {};
    if (settings.enabled !== true) return [];

    const url = typeof settings.url === 'string' && settings.url.trim()
        ? settings.url.trim()
        : DEFAULT_URL;

    let list;
    try {
        list = await fetchList({ url, fetchImpl, timeoutMs: Number(settings.timeoutMs) || FETCH_TIMEOUT_MS });
    } catch (error) {
        logger?.warn?.(`discovery: could not read ${url}: ${error.message}`);
        return [];
    }

    if (!Array.isArray(config.minecraft.servers)) config.minecraft.servers = [];

    // Every address the list knows, whether it can be joined now or not: a
    // server that is down is still listed, so its config entry stays.
    const dropped = [];
    if (settings.prune !== false && list.length) {
        const listed = new Set();
        for (const entry of list) {
            const address = addressOf(entry);
            if (!address) continue;
            for (const key of entryKeys(entry, address)) listed.add(key);
        }

        config.minecraft.servers = config.minecraft.servers.filter(server => {
            const key = addressKey(server?.host, server?.port);
            // A server that cannot be matched at all is left to the config
            // validation, not dropped here.
            if (!key || listed.has(key)) return true;
            dropped.push(server);
            return false;
        });
    }

    const servers = config.minecraft.servers;
    const takenIds = new Set(servers.map(server => server.id));
    const takenAddresses = new Set();
    for (const server of servers) {
        const key = addressKey(server.host, server.port);
        if (key) takenAddresses.add(key);
    }

    const added = [];
    for (const entry of list) {
        if (!joinable(entry)) continue;

        const address = addressOf(entry);
        if (!address) continue;

        const keys = entryKeys(entry, address);
        if (!keys.length || keys.some(key => takenAddresses.has(key))) continue;
        for (const key of keys) takenAddresses.add(key);

        const server = toServer(entry, address, takenIds);
        servers.push(server);
        added.push(server);
    }

    logger?.info?.(
        `discovery: ${added.length} server(s) added from ${url} ` +
        `(${list.length} listed, ${servers.length} in total` +
        `${dropped.length ? `, ${dropped.length} no longer listed` : ''})`
    );
    if (dropped.length) {
        logger?.info?.(
            `discovery: dropped for this run: ` +
            dropped.map(server => `${server.id} (${server.host}:${server.port})`).join(', ')
        );
    }
    return added;
}

module.exports = {
    DEFAULT_URL,
    FETCH_TIMEOUT_MS,
    addressKey,
    addressOf,
    discoverServers,
    fetchList,
    idFor,
    joinable,
    toServer
};
