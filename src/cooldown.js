'use strict';

// A tiny per-player cooldown, one map per command that uses it. External
// lookups are shared and rate-limited, so a player cannot hammer them by
// repeating the command.

const waits = new Map();

function retryAfter(name, ms) {
    const key = String(name || '').toLowerCase() || 'unknown';
    const now = Date.now();
    const last = waits.get(key) || 0;

    if (now - last < ms) return Math.ceil((ms - (now - last)) / 1000);

    waits.set(key, now);
    if (waits.size > 200) {
        for (const [entry, at] of waits) {
            if (now - at > ms) waits.delete(entry);
        }
    }
    return 0;
}

module.exports = { retryAfter };
