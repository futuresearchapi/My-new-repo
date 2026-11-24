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
        const presence = bot?.online instanceof Map ? bot.online.get(key) : null;
        if (!presence) continue;
        found.push({
            id: String(bot.id),
            name: presence.name || name,
            vanished: presence.vanished === true
        });
    }
    return found.sort((a, b) => a.id.localeCompare(b.id));
}

module.exports = { onlineOn };
