'use strict';

// A server that talks too much is taken out of the console and Discord for a
// while. Lines are counted in a sliding window; when the window holds more than
// `limit` lines, the server is silenced for `silenceMs`. When that silence ends
// and the server is still too busy, it is silenced again, for as long as it
// keeps spamming.

const WINDOW_MS = 10000;
const LIMIT = 30;
const SILENCE_MS = 10 * 60 * 1000;

class SpamGuard {
    constructor({
        windowMs = WINDOW_MS,
        limit = LIMIT,
        silenceMs = SILENCE_MS,
        now = Date.now
    } = {}) {
        this.windowMs = windowMs;
        this.limit = limit;
        this.silenceMs = silenceMs;
        this.now = now;
        this.times = [];
        this.silentUntil = 0;
    }

    // Records one server line and says whether the server is silent now.
    // `changed` is true on the line that starts or ends a silence, so the
    // caller can log it once.
    note() {
        const now = this.now();
        while (this.times.length && now - this.times[0] >= this.windowMs) {
            this.times.shift();
        }
        this.times.push(now);
        // Only the newest limit + 1 timestamps matter: if any limit + 1 lines
        // fall inside the window, these do too.
        if (this.times.length > this.limit + 1) {
            this.times.splice(0, this.times.length - (this.limit + 1));
        }

        if (now < this.silentUntil) return { silent: true, changed: false };

        if (this.times.length > this.limit) {
            this.silentUntil = now + this.silenceMs;
            return { silent: true, changed: true };
        }

        if (this.silentUntil) {
            this.silentUntil = 0;
            return { silent: false, changed: true };
        }

        return { silent: false, changed: false };
    }
}

module.exports = { SpamGuard, WINDOW_MS, LIMIT, SILENCE_MS };
