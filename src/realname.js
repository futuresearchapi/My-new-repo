'use strict';

// Display names are cosmetic. EssentialsX lets a player run `/nick 1234` while
// their account is still 123456, and the chat line (or a command argument) then
// carries the nick. A tellraw to the nick reaches nobody and a store lookup for
// it misses the account, so the nick is resolved back to the real name through
// the server's own /realname before it is used.
//
// /realname prints "<nick> is <real name>", one line per matching account, so a
// nick shared by two players is ambiguous and is left alone.

const { stripColors } = require('./minecraft/text');

const DEFAULT_CACHE_MS = 5 * 60 * 1000;
const LINE = /^\s*(.+?)\s+is\s+([A-Za-z0-9_.-]{1,16})\s*$/;

class RealName {
    constructor({ bot, config = {}, logger }) {
        this.bot = bot;
        this.log = logger;

        this.enabled = config.enabled !== false;
        this.template = typeof config.command === 'string' && config.command.trim()
            ? config.command.trim()
            : 'realname {player}';
        this.cacheMs = positive(config.cacheMs, DEFAULT_CACHE_MS);
        this.timeoutMs = positive(config.timeoutMs, 3000);

        // name_key -> { name, at }. The key is always lower case.
        this.cache = new Map();
        this.inflight = new Map();
        this.destroyed = false;
    }

    get usable() {
        return this.enabled && Boolean(this.template);
    }

    keyFor(name) {
        return String(name || '').trim().toLowerCase();
    }

    // Whatever is already known, for a caller that cannot wait. Null when the
    // name has not been resolved yet.
    cached(name) {
        const key = this.keyFor(name);
        if (!key) return null;
        const hit = this.cache.get(key);
        if (!hit || Date.now() - hit.at >= this.cacheMs) return null;
        return hit.name;
    }

    // Resolves a seen name to the account name. A name with no nick, or one the
    // command cannot settle, comes back unchanged.
    async resolve(name) {
        const original = String(name || '').trim();
        if (!original || !this.usable || this.destroyed) return original;

        const key = this.keyFor(original);
        const hit = this.cache.get(key);
        if (hit && Date.now() - hit.at < this.cacheMs) return hit.name;
        if (this.inflight.has(key)) return this.inflight.get(key);

        const run = this.ask(original)
            .then(real => {
                const resolved = real || original;
                this.cache.set(key, { name: resolved, at: Date.now() });
                if (real && real.toLowerCase() !== key) {
                    this.log?.info?.(`real name of ${original}: ${real}`);
                }
                return resolved;
            })
            .finally(() => this.inflight.delete(key));

        this.inflight.set(key, run);
        return run;
    }

    async ask(name) {
        const core = this.bot?.core;
        if (!core || core.ready !== true || typeof core.runTracked !== 'function') return null;

        const command = this.template.replace(/\{player\}/gi, name).replace(/^\/+/, '');
        let output;
        try {
            output = await core.runTracked(command, { delay: 250, timeout: this.timeoutMs });
        } catch (error) {
            this.log?.debug?.(`realname of ${name} failed: ${error.message}`);
            return null;
        }
        return parseRealName(output || '', name);
    }

    destroy() {
        this.destroyed = true;
        this.cache.clear();
        this.inflight.clear();
    }
}

// Pulls the real name out of /realname output. A nick that names several
// accounts has no single answer, so only an exact-nick line or a lone line is
// trusted.
function parseRealName(output, queried = '') {
    const matches = [];
    for (const line of stripColors(String(output || '')).split('\n')) {
        const match = LINE.exec(line);
        if (match) matches.push({ nick: match[1].trim(), real: match[2].trim() });
    }
    if (!matches.length) return null;

    const want = String(queried || '').trim().toLowerCase().replace(/^~+/, '');
    const exact = matches.filter(entry => entry.nick.toLowerCase().replace(/^~+/, '') === want);
    // One nick carried by two accounts has no single answer; leave it alone.
    if (exact.length === 1) return exact[0].real;
    if (exact.length > 1) return null;
    if (matches.length === 1) return matches[0].real;
    return null;
}

function positive(value, fallback) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

module.exports = { RealName, parseRealName };
