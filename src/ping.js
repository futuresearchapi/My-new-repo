'use strict';

// A player's ping to the server, read from the `/ms <player>` command.
// The bot cannot see another player's latency in any packet, so the answer is
// whatever that command prints. It is fetched only when somebody asks: `ping
// <player>` runs it right away, and the `alts` hover queues it for a player who
// is online. Nobody's ping is polled in the background.

const DEFAULT_COMMAND = 'ms {player}';
const DEFAULT_CACHE_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_GAP_MS = 1000;
const MAX_QUEUE = 32;
// The command output can sit one line above what the block keeps, like viaver.
const OUTPUT_DELAY_MS = 500;

const NAME = /^[A-Za-z0-9_]{1,16}$/;
// "Ping: 42ms", "42 ms", "42ms" — the last one on the line wins, because a
// command that prints a range ("32ms - 44ms") has the current value last more
// often than not.
const PING_MS = /(\d{1,5})\s*ms\b/gi;
const PING_WORD = /\bping\b[^\d\n]{0,24}(\d{1,5})\b/i;

// The player's ping in whole milliseconds, or null when the output names none.
function parsePing(text) {
    const body = String(text || '');
    if (!body) return null;

    let last = null;
    for (const match of body.matchAll(PING_MS)) last = Number(match[1]);
    if (Number.isFinite(last) && last >= 0) return last;

    const worded = PING_WORD.exec(body);
    if (worded) {
        const value = Number(worded[1]);
        return Number.isFinite(value) ? value : null;
    }
    return null;
}

class PingLookup {
    constructor({ bot, config = {}, logger }) {
        this.bot = bot;
        this.log = logger;

        this.enabled = config.enabled !== false;
        this.template = typeof config.command === 'string' ? config.command : DEFAULT_COMMAND;
        this.cacheMs = positive(config.cacheMs, DEFAULT_CACHE_MS);
        this.timeoutMs = positive(config.timeoutMs, DEFAULT_TIMEOUT_MS);
        this.gapMs = positive(config.gapMs, DEFAULT_GAP_MS);

        this.cache = new Map();
        this.inflight = new Map();
        this.pending = [];
        this.queued = new Set();
        this.draining = false;
        this.timer = null;
        this.destroyed = false;
    }

    get usable() {
        return this.enabled && Boolean(this.template);
    }

    keyFor(name) {
        return String(name || '').trim().toLowerCase();
    }

    // Synchronous: whatever a previous ask left behind, for a hover that cannot
    // wait. Never runs the command.
    msFor(name) {
        const key = this.keyFor(name);
        if (!key) return null;
        const cached = this.cache.get(key);
        if (!cached) return null;
        if (Date.now() - cached.at > this.cacheMs) return null;
        return cached;
    }

    // Asks the server now. `force` skips the cache, which is what the command
    // does: a ping is worth re-reading every time it is asked for.
    async lookup(name, { force = false } = {}) {
        const key = this.keyFor(name);
        if (!key || !NAME.test(name) || !this.usable) return null;

        const cached = this.cache.get(key);
        if (!force && cached && Date.now() - cached.at < this.cacheMs) return cached;
        if (this.inflight.has(key)) return this.inflight.get(key);

        const run = this.ask(name)
            .then(result => {
                if (!result) return null;
                this.cache.set(key, result);
                return result;
            })
            .finally(() => this.inflight.delete(key));

        this.inflight.set(key, run);
        return run;
    }

    async ask(name) {
        const command = this.template.replace(/\{player\}/g, name);
        const core = this.bot?.core;
        if (!core || core.ready !== true || typeof core.runTracked !== 'function') {
            this.log?.debug?.(`no core for a ping lookup of ${name}`);
            return null;
        }

        let output = null;
        try {
            output = await core.runTracked(command, {
                delay: OUTPUT_DELAY_MS,
                timeout: this.timeoutMs
            });
        } catch (error) {
            this.log?.warn?.(`ping lookup of ${name} with "${this.template}" failed: ${error.message}`);
            return null;
        }

        const ms = parsePing(output || '');
        if (ms === null) {
            this.log?.debug?.(`ping lookup of ${name} found no latency in the output`);
            return null;
        }

        this.log?.debug?.(`ping of ${name}: ${ms}ms`);
        return { name, ms, at: Date.now() };
    }

    // A hover is the only thing that queues: a player who is online gets one ask
    // in the background, and the next hover reads the answer.
    queue(name) {
        if (!this.usable || this.destroyed) return false;
        const key = this.keyFor(name);
        if (!key || !NAME.test(name) || this.queued.has(key) || this.pending.length >= MAX_QUEUE) return false;

        const known = this.msFor(name);
        if (known) return false;

        this.queued.add(key);
        this.pending.push(name);
        this.drain();
        return true;
    }

    drain() {
        if (this.draining || this.destroyed) return;
        this.draining = true;

        const next = () => {
            if (this.destroyed) {
                this.draining = false;
                return;
            }

            const name = this.pending.shift();
            if (!name) {
                this.draining = false;
                return;
            }
            this.queued.delete(this.keyFor(name));

            this.lookup(name)
                .catch(error => this.log?.debug?.(`queued ping lookup of ${name} failed: ${error.message}`))
                .finally(() => {
                    if (this.destroyed) {
                        this.draining = false;
                        return;
                    }
                    this.timer = setTimeout(next, this.gapMs);
                    this.timer.unref?.();
                });
        };

        next();
    }

    destroy() {
        this.destroyed = true;
        this.pending.length = 0;
        this.queued.clear();
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.cache.clear();
    }
}

function positive(value, fallback) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

module.exports = { parsePing, PingLookup, DEFAULT_COMMAND };
