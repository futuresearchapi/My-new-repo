'use strict';

// Fast mode: the server is filtering the bot with a spam of deop and gamemode
// spectator (and often teleports), so normal self care and core writes fail.
// After five failed op or creative asks in a short window the bot switches here:
// it spams op and creative for itself through chat and leaves the core alone.
// The server takes only one chat command per tick, so every spam tick sends at
// most one line: op, then the queued normal command right after an op, or the
// creative ask. A command only counts as done while the bot is opped and no
// error comes back. Commands that flood the server or need a rank above public
// wait until fast mode ends, and the whole mode stops once op and creative stay
// put long enough that the filter has stopped.

const stripColors = require('./minecraft/text').stripColors;

const DEFAULT_FAILURES = 5;
const DEFAULT_WINDOW_MS = 15000;
const DEFAULT_SPAM_MS = 100;
const DEFAULT_SETTLE_MS = 2000;
const DEFAULT_QUEUE_LIMIT = 2000;
const COMMAND_SETTLE_MS = 300;
const MAX_TRIES = 5;
const QUEUE_FLUSH_MS = 25;

// Commands that spawn long command loops or entities are held back in fast
// mode, together with every command above public rank.
const BLOCKED_COMMANDS = new Set(['portal', 'portalgun', 'pg', 'car']);

// Error lines mean the command did not run: no op, no permission, bad command.
const FAILURE = /(?:unknown or incomplete command|unknown command|you do not have permission|no permission|incorrect argument|unexpected error|not opped|you are not op|you are not allowed|invalid command|command failed|cannot use this command|you must be (?:an? )?(?:op|operator)|must be an opped player in creative mode)/i;

// Lines that prove the bot is opped even when the server sends no entity status.
const OP_CONFIRMED = /(?:made .+ a server operator|already is an operator|you are now (?:an? )?op)/i;

class FastMode {
    constructor({ bot, config = {}, logger }) {
        this.bot = bot;
        this.log = logger;
        this.config = config || {};
        this.enabled = this.config.enabled !== false;
        this.failuresNeeded = number(this.config.failures, DEFAULT_FAILURES);
        this.windowMs = number(this.config.windowMs, DEFAULT_WINDOW_MS);
        this.spamMs = number(this.config.spamMs, DEFAULT_SPAM_MS);
        this.settleMs = number(this.config.settleMs, DEFAULT_SETTLE_MS);
        this.queueLimit = number(this.config.queueLimit, DEFAULT_QUEUE_LIMIT);

        this.active = false;
        this.failureTimes = [];
        this.spamTimer = null;
        this.flushTimer = null;
        this.cleanSince = null;
        this.startedAt = 0;
        this.spamCount = 0;
        this.commandCount = 0;
        // Queued commands: { text, tries, deferred, at }.
        this.entries = [];
        // The command sent in chat and waiting to be sure it ran.
        this.pending = null;
        // Which chat line went out last: op, gamemode or command.
        this.lastChatKind = null;
        this.opProofAt = 0;

        this.onDisconnect = () => this.cancel('disconnected');
        this.onChat = event => this.onLine(event?.line);
        bot.on('disconnect', this.onDisconnect);
        bot.on('chat', this.onChat);
    }

    // One failed op or creative ask. Five inside the window turn fast mode on.
    noteFailure(kind, now = Date.now()) {
        if (!this.enabled || this.active) return false;
        this.failureTimes.push({ at: now, kind: String(kind || 'op') });
        this.failureTimes = this.failureTimes.filter(item => now - item.at <= this.windowMs);
        if (this.failureTimes.length < this.failuresNeeded) return false;
        const count = this.failureTimes.length;
        this.start(`${count} failed op/creative asks in ${Math.round((now - this.failureTimes[0].at) / 1000)}s`);
        return true;
    }

    // Spams op and creative through chat, without checking the bot's state.
    // The core is not used at all while the filter is active.
    start(reason = 'filter') {
        if (!this.enabled || this.active) return false;
        if (!this.bot?.client || this.bot.state !== 'ready') return false;
        this.active = true;
        this.startedAt = Date.now();
        this.spamCount = 0;
        this.commandCount = 0;
        this.cleanSince = null;
        this.failureTimes = [];
        this.pending = null;
        this.lastChatKind = null;
        this.opProofAt = 0;
        this.bot.core?.setFastMode?.(true);
        this.log?.warn?.(`fast mode on: ${reason}`);
        this.spamTimer = setInterval(() => this.spam(), this.spamMs);
        this.spamTimer.unref?.();
        this.spam();
        return true;
    }

    // A normal command while fast mode is on: it waits in the queue and goes
    // out in chat right after an op confirmation.
    queueCommand(command) {
        const text = String(command || '').trim().replace(/^\//, '');
        if (!text) return false;
        if (this.entries.length >= this.queueLimit) {
            const index = this.entries.findIndex(entry => entry !== this.entries[0]);
            this.entries.splice(index > 0 ? index : 0, 1);
        }
        this.entries.push({ text, tries: 0, deferred: false, at: Date.now() });
        return true;
    }

    // Kept as the name core.run calls into.
    queue(command) {
        return this.queueCommand(command);
    }

    opConfirmed(now = Date.now()) {
        const care = this.bot.selfCare;
        if (!care) return true;
        if (care.opLevel > 0) return true;
        return now - this.opProofAt < 5000;
    }

    // One tick sends at most one chat command: the server drops a second one
    // sent in the same tick, and that is what kept creative and queued
    // commands from landing while op was being asked for.
    spam(now = Date.now()) {
        if (!this.active || this.bot?.destroyed || this.bot?.state !== 'ready') return;
        const name = this.bot.server?.username || this.bot.client?.username || '@s';
        const self = name && name !== '@s';
        const send = message => (typeof this.bot.sendChat === 'function' ? this.bot.sendChat(`/${message}`) : false);

        // The tp kick payload ends in a kill. A dead client's commands do not
        // run, so every tick also asks to respawn; the server ignores it while
        // the bot is alive.
        this.bot.write?.('client_command', { actionId: 0 });

        // Op and creative holding for the settle time means the filter is gone.
        if (this.checkFilterGone(now)) return;

        this.processPending(now);

        const care = this.bot.selfCare;
        const opOk = this.opConfirmed(now);
        const creativeOk = !care || care.gamemode === 1;
        const entry = !this.pending ? this.entries.find(item => !item.deferred) : null;

        let action = null;
        if (!opOk) {
            action = 'op';
        } else if (entry && this.lastChatKind === 'op') {
            // Right after the op went out on the previous tick.
            action = 'command';
        } else if (!creativeOk) {
            action = 'gamemode';
        } else {
            action = this.lastChatKind === 'op' ? 'gamemode' : 'op';
        }

        if (action === 'command' && entry) {
            entry.tries += 1;
            this.pending = { entry, text: entry.text, sentAt: now, failed: false };
            this.lastChatKind = 'command';
            if (!send(entry.text)) this.pending = null;
            return;
        }
        if (action === 'gamemode') {
            this.lastChatKind = 'gamemode';
            send(self ? `gamemode creative ${name}` : 'gamemode creative');
        } else {
            this.lastChatKind = 'op';
            send(self ? `op ${name}` : 'op @s[type=player]');
        }
        this.spamCount += 1;
    }

    processPending(now = Date.now()) {
        if (!this.pending) return;
        if (this.pending.failed) {
            this.attemptFailed();
        } else if (now - this.pending.sentAt >= COMMAND_SETTLE_MS) {
            this.confirmPending();
        }
    }

    confirmPending() {
        const entry = this.pending.entry;
        this.pending = null;
        const index = this.entries.indexOf(entry);
        if (index !== -1) this.entries.splice(index, 1);
        this.commandCount += 1;
        this.log?.debug?.(`fast mode ran /${entry.text} in chat`);
    }

    attemptFailed() {
        const entry = this.pending.entry;
        this.pending = null;
        if (entry.tries >= MAX_TRIES) {
            entry.deferred = true;
            this.log?.warn?.(
                `fast mode: /${entry.text} did not run after ${entry.tries} tries; held for the core when fast mode ends`
            );
        }
    }

    // An error line means the command did not run. An op confirmation is kept
    // as proof for the tick that sends the queued command.
    onLine(raw) {
        const text = stripColors(String(raw || '')).replace(/\x1b\[[0-9;]*m/g, '').trim();
        if (!text) return false;
        if (OP_CONFIRMED.test(text)) this.opProofAt = Date.now();
        if (this.active && this.pending && FAILURE.test(text)) {
            this.pending.failed = true;
            return true;
        }
        return false;
    }

    // The filter has stopped when op and creative hold without a deop or a
    // spectator switch for the settle time.
    checkFilterGone(now = Date.now()) {
        if (!this.active) return false;
        const care = this.bot.selfCare;
        const clean = Boolean(care && this.opConfirmed(now) && care.gamemode === 1);
        if (!clean) {
            this.cleanSince = null;
            return false;
        }
        if (this.cleanSince === null) {
            this.cleanSince = now;
            return false;
        }
        if (now - this.cleanSince < this.settleMs) return false;
        this.stop('op and creative are stable again');
        return true;
    }

    stop(reason = 'stopped') {
        if (!this.active) return false;
        this.active = false;
        if (this.spamTimer) clearInterval(this.spamTimer);
        this.spamTimer = null;
        this.cleanSince = null;
        this.pending = null;
        this.bot.core?.setFastMode?.(false);
        this.log?.warn?.(
            `fast mode off: ${reason} (${this.spamCount} op/creative burst(s), ${this.commandCount} chat command(s))`
        );
        this.startFlush();
        return true;
    }

    // Drains what is left of the queue through the core now that it is normal
    // again. A command that cannot go yet stays at the head for the next pass.
    startFlush() {
        if (this.flushTimer) return;
        if (!this.entries.length) return;
        const core = this.bot.core;
        if (!core) return;
        this.flushTimer = setInterval(() => {
            if (this.active || this.bot?.destroyed || this.bot?.state !== 'ready') return;
            if (!this.entries.length) {
                clearInterval(this.flushTimer);
                this.flushTimer = null;
                return;
            }
            const head = this.entries[0];
            const cell = core.run?.(head.text);
            if (!cell) return;
            this.entries.shift();
            this.commandCount += 1;
        }, QUEUE_FLUSH_MS);
        this.flushTimer.unref?.();
    }

    // A disconnect or shutdown ends the spam now. The queue goes with it: the
    // commands were for the old connection.
    cancel(reason = 'cancelled') {
        if (!this.active && !this.flushTimer) return false;
        const wasActive = this.active;
        this.active = false;
        if (this.spamTimer) clearInterval(this.spamTimer);
        this.spamTimer = null;
        if (this.flushTimer) clearInterval(this.flushTimer);
        this.flushTimer = null;
        this.cleanSince = null;
        this.pending = null;
        this.bot?.core?.setFastMode?.(false);
        this.entries = [];
        if (wasActive) {
            this.log?.warn?.(
                `fast mode off: ${reason} (${this.spamCount} op/creative burst(s), ${this.commandCount} chat command(s))`
            );
        }
        return wasActive;
    }

    status() {
        return {
            active: this.active,
            failures: this.failureTimes.length,
            need: this.failuresNeeded,
            spamCount: this.spamCount,
            commands: this.commandCount,
            queued: this.entries.length,
            pending: this.pending?.text || null,
            since: this.startedAt
        };
    }

    destroy() {
        this.cancel('destroyed');
        this.bot.removeListener('disconnect', this.onDisconnect);
        this.bot.removeListener('chat', this.onChat);
    }
}

function number(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

module.exports = {
    FastMode,
    BLOCKED_COMMANDS,
    DEFAULT_FAILURES,
    DEFAULT_WINDOW_MS,
    DEFAULT_SPAM_MS,
    DEFAULT_SETTLE_MS,
    QUEUE_FLUSH_MS
};
