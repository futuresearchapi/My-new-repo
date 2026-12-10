'use strict';

// Which servers a player is on right now. Every bot keeps its own player list,
// so the answer is the union across them: a name can be online on more than one
// server at once, and a vanished player is still there even though the tab list
// hides them.

function onlineOn(bots, name) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return [];

    const found = [];
    for (const bot of bots?.values?.() || []) {
        // A name may be a nick or the account behind it, so both are found.
        const presence = typeof bot?.onlinePlayer === 'function'
            ? bot.onlinePlayer(key)
            : bot?.online instanceof Map ? bot.online.get(key) : null;
        if (!presence) continue;
        // An address belongs to the server that reported it, so the per-server
        // record is preferred over the bot's global cache.
        const displayed = presence.name || name;
        const stored = bot.store?.serverIpsFor?.(displayed)?.find(row => row.server_id === String(bot.id));
        found.push({
            id: String(bot.id),
            name: displayed,
            ip: stored?.ip || bot.ipLookup?.ipFor?.(displayed) || null,
            vanished: presence.vanished === true
        });
    }
    return found.sort((a, b) => a.id.localeCompare(b.id));
}

module.exports = { onlineOn };
