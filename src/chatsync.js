'use strict';

// Cross-server chat: `chatspy` shows one server's player chat on another, and
// `chatlink` makes two servers see each other's player chat. Both are set per
// process with trusted commands and last until they are turned off or the bot
// restarts. Relayed lines go out as tellraw, so they never come back as real
// player chat and cannot bounce between servers.

const { routeComponent, send } = require('./netchat');
const { serverLabel } = require('./minecraft/address');

const spies = new Map(); // viewer bot id -> Set of source bot ids
const links = new Map(); // bot id -> Set of linked bot ids (stored on both sides)
const recent = new Map(); // dedupe key -> time
const DEDUPE_MS = 1500;
const MAX_MESSAGE = 256;

function addressOf(bot) {
    return serverLabel(bot?.server || {});
}

function toggleSpy(viewerId, sourceId) {
    if (!viewerId || !sourceId || viewerId === sourceId) return false;
    let sources = spies.get(viewerId);
    if (!sources) {
        sources = new Set();
        spies.set(viewerId, sources);
    }
    if (sources.has(sourceId)) {
        sources.delete(sourceId);
        if (!sources.size) spies.delete(viewerId);
        return false;
    }
    sources.add(sourceId);
    return true;
}

function clearSpies(viewerId) {
    return spies.delete(viewerId);
}

function spyList(viewerId) {
    return [...(spies.get(viewerId) || [])];
}

function isLinked(a, b) {
    return Boolean(links.get(a)?.has(b) && links.get(b)?.has(a));
}

function linkBots(a, b) {
    if (!a || !b || a === b || isLinked(a, b)) return false;
    if (!links.has(a)) links.set(a, new Set());
    if (!links.has(b)) links.set(b, new Set());
    links.get(a).add(b);
    links.get(b).add(a);
    return true;
}

function unlinkBots(a, b) {
    const left = links.get(a);
    const right = links.get(b);
    if (!left?.has(b) && !right?.has(a)) return false;
    left?.delete(b);
    right?.delete(a);
    if (left && !left.size) links.delete(a);
    if (right && !right.size) links.delete(b);
    return true;
}

function clearLinks(id) {
    const partners = [...(links.get(id) || [])];
    for (const other of partners) unlinkBots(id, other);
    links.delete(id);
    return partners;
}

function linkList(id) {
    return [...(links.get(id) || [])];
}

function reset() {
    spies.clear();
    links.clear();
    recent.clear();
}

// A line is only relayed when it came in as a real player chat packet, never
// when it is system output, a tellraw, or the bot's own echo.
function handleChat(manager, bot, event) {
    const parsed = event?.parsed;
    if (!bot || event?.real !== true || !parsed?.username || !parsed?.message) return [];

    const sourceName = String(bot.server?.username || '').toLowerCase();
    const sender = String(parsed.username).toLowerCase();
    if ((sourceName && sender === sourceName)
        || sender === 'server' || sender === 'console' || sender === 'system') return [];

    const message = String(parsed.message).replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE);
    if (!message) return [];

    const now = Date.now();
    const key = `${bot.id}|${sender}|${message}`;
    const seen = recent.get(key);
    if (seen !== undefined && now - seen < DEDUPE_MS) return [];
    recent.set(key, now);
    if (recent.size > 200) {
        for (const [entry, at] of recent) {
            if (now - at > 10000) recent.delete(entry);
        }
    }

    const targets = new Set();
    for (const id of links.get(bot.id) || []) targets.add(id);
    for (const [viewerId, sources] of spies) {
        if (sources.has(bot.id)) targets.add(viewerId);
    }

    const delivered = [];
    for (const id of targets) {
        if (id === bot.id) continue;
        const target = manager?.bots?.get(id);
        if (!target || target.state !== 'ready') continue;
        const component = routeComponent({
            from: parsed.username,
            fromAddress: addressOf(bot),
            toAddress: addressOf(target),
            message
        });
        if (send(target, component)) delivered.push(id);
    }
    return delivered;
}

module.exports = {
    toggleSpy, clearSpies, spyList,
    linkBots, unlinkBots, clearLinks, linkList, isLinked,
    handleChat, reset
};
