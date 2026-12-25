'use strict';

// Display names are cosmetic. EssentialsX lets a player run `/nick 1234` while
// their account is still 123456, and the chat line (or a command argument) then
// carries the nick. A tellraw to the nick reaches nobody and a store lookup for
// it misses the account, so the nick is resolved back to the real name through
// the server's own /realname before it is used.
//
// /realname prints "<nick> is <real name>", one line per matching account, so a
// nick shared by two players is ambiguous and is left alone.

const { stripColors, flatten } = require('./minecraft/text');

const DEFAULT_CACHE_MS = 5 * 60 * 1000;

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

    // Stores a nick the chat line already tied to an account, so a later lookup
    // or a mention of that nick needs no server command.
    remember(nick, real) {
        const key = this.keyFor(nick);
        const name = String(real ?? '').trim();
        if (!key || !name || key === name.toLowerCase()) return false;
        this.cache.set(key, { name, at: Date.now() });
        return true;
    }

    // Every known nick that resolves to this account name, case-insensitively.
    knownNicks(real) {
        const wanted = String(real ?? '').trim().toLowerCase();
        if (!wanted) return [];
        const now = Date.now();
        const nicks = [];
        for (const [key, hit] of this.cache) {
            if (!hit || now - hit.at >= this.cacheMs) continue;
            if (String(hit.name || '').toLowerCase() === wanted) nicks.push(key);
        }
        return nicks;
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
                // undefined means the command was never asked (no ready core):
                // nothing is cached, so the next attempt can still resolve it.
                if (real === undefined) return original;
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
        // undefined (not null): nothing was asked, so the caller must not cache
        // the seen name as if it were the answer.
        if (!core || core.ready !== true || typeof core.runTracked !== 'function') return undefined;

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

// One side of a "<nick> is <real name>" line, reduced to the name itself: the
// rank tag in front ([Owner], <rank>) and the nick prefix (~) are not part of
// it, and a display name may carry both.
function cleanName(text) {
    let value = stripColors(String(text || '')).trim();
    // Tags in front of the name belong to the rank, with or without a space
    // after them: "[Owner] Alex" and "[Owner]Alex" are both Alex.
    value = value.replace(/^(?:(?:\[[^\]]*\]|<[^>]*>|\{[^}]*\})\s*)+/g, '');
    value = value.replace(/^[\s"'`\[\]{}()<>]+|[\s"'`\[\]{}()<>]+$/g, '');
    const words = value.split(/\s+/).filter(Boolean);
    const last = words.length ? words[words.length - 1] : '';
    return last.replace(/^~+/, '').trim();
}

// The command block's last output can be a JSON text component rather than a
// plain line; flatten it when it is one.
function lineText(line) {
    const raw = String(line || '').trim();
    if (raw.startsWith('{') || raw.startsWith('[')) {
        try {
            return flatten(JSON.parse(raw));
        } catch { /* plain text that merely starts with a brace */ }
    }
    return raw;
}

// Pulls the real name out of /realname output. EssentialsX prints
// "<display name> is <real name>", but the answer is always the side that is
// not the name we asked for, so the other order works too. It also matches by
// substring, so unrelated lines are ignored rather than guessed at; a nick
// carried by two accounts has no single answer and is left alone.
function parseRealName(output, queried = '') {
    const want = cleanName(queried).toLowerCase();
    if (!want) return null;

    const answers = new Set();
    for (const raw of String(output || '').split('\n')) {
        // Colour codes sit between the words, so they must go before the
        // separator can be found.
        const text = stripColors(lineText(raw));
        const at = text.toLowerCase().lastIndexOf(' is ');
        if (at === -1) continue;

        const left = cleanName(text.slice(0, at));
        const right = cleanName(text.slice(at + 4));
        if (!left || !right) continue;

        if (left.toLowerCase() === want) answers.add(right);
        else if (right.toLowerCase() === want) answers.add(left);
    }

    return answers.size === 1 ? [...answers][0] : null;
}

function positive(value, fallback) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

module.exports = { RealName, parseRealName, cleanName };
