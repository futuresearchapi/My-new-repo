'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_JOIN_LIMIT = 5;
const DEFAULT_JOIN_WINDOW_MS = 10000;
const DEFAULT_SPAM_LIMIT = 45;
const DEFAULT_SPAM_WINDOW_MS = 60000;
const KICK_COOLDOWN_MS = 30000;
const MUTE_COOLDOWN_MS = 60000;

// Settings are global, so every bot shares one copy in memory: the file is read
// once and written only when a setting changes.
const SETTINGS_CACHE = new Map();

class Antibot {
    constructor({ bot, storePath, logger }) {
        this.bot = bot;
        this.storePath = storePath;
        this.log = logger;
        this.recentJoins = [];
        this.chatTimes = new Map();
        this.kicking = false;
        this.lastKickAt = 0;
        this.lastMute = new Map();
    }

    loadAll() {
        const key = path.resolve(this.storePath);
        if (SETTINGS_CACHE.has(key)) return SETTINGS_CACHE.get(key);
        let value = {};
        try {
            if (fs.existsSync(this.storePath)) {
                const raw = fs.readFileSync(this.storePath, 'utf8');
                if (raw.trim()) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object') value = parsed;
                }
            }
        } catch (error) {
            this.log?.warn?.(`antibot: could not read ${this.storePath} (${error.message})`);
        }
        SETTINGS_CACHE.set(key, value);
        return value;
    }

    saveAll(all) {
        const value = all && typeof all === 'object' ? all : {};
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
        fs.writeFileSync(this.storePath, `${JSON.stringify(value, null, 4)}\n`, 'utf8');
        SETTINGS_CACHE.set(path.resolve(this.storePath), value);
    }

    // Settings are global: one file for every server.
    getServerData() {
        const raw = this.loadAll();
        return {
            enabled: raw.enabled !== false,
            joinLimit: Number.isFinite(Number(raw.joinLimit)) && Number(raw.joinLimit) > 0
                ? Math.floor(Number(raw.joinLimit)) : DEFAULT_JOIN_LIMIT,
            joinWindowMs: Number.isFinite(Number(raw.joinWindowMs)) && Number(raw.joinWindowMs) > 0
                ? Math.floor(Number(raw.joinWindowMs)) : DEFAULT_JOIN_WINDOW_MS,
            spamLimit: Number.isFinite(Number(raw.spamLimit)) && Number(raw.spamLimit) > 0
                ? Math.floor(Number(raw.spamLimit)) : DEFAULT_SPAM_LIMIT,
            spamWindowMs: Number.isFinite(Number(raw.spamWindowMs)) && Number(raw.spamWindowMs) > 0
                ? Math.floor(Number(raw.spamWindowMs)) : DEFAULT_SPAM_WINDOW_MS
        };
    }

    saveSettings(settings) {
        const current = this.loadAll();
        const next = { ...current, ...settings };
        this.saveAll(next);
        return this.getServerData();
    }

    updateServerData(updateFn) {
        const data = this.getServerData();
        updateFn(data);
        return this.saveSettings({
            enabled: data.enabled !== false,
            joinLimit: data.joinLimit,
            joinWindowMs: data.joinWindowMs,
            spamLimit: data.spamLimit,
            spamWindowMs: data.spamWindowMs
        });
    }

    isEnabled() {
        return this.getServerData().enabled;
    }

    on() {
        this.updateServerData(data => { data.enabled = true; });
        return true;
    }

    off() {
        this.updateServerData(data => { data.enabled = false; });
        return true;
    }

    toggle() {
        const next = !this.isEnabled();
        if (next) this.on(); else this.off();
        return next;
    }

    settings() {
        return this.getServerData();
    }

    setJoin(limit, windowMs) {
        const value = Math.floor(Number(limit));
        if (!Number.isFinite(value) || value < 1) return null;
        const window = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
            ? Math.floor(Number(windowMs)) : null;
        const data = this.getServerData();
        data.joinLimit = value;
        if (window) data.joinWindowMs = window;
        return this.saveSettings({
            enabled: data.enabled,
            joinLimit: data.joinLimit,
            joinWindowMs: data.joinWindowMs,
            spamLimit: data.spamLimit,
            spamWindowMs: data.spamWindowMs
        });
    }

    setSpam(limit, windowMs) {
        const value = Math.floor(Number(limit));
        if (!Number.isFinite(value) || value < 1) return null;
        const window = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
            ? Math.floor(Number(windowMs)) : null;
        const data = this.getServerData();
        data.spamLimit = value;
        if (window) data.spamWindowMs = window;
        return this.saveSettings({
            enabled: data.enabled,
            joinLimit: data.joinLimit,
            joinWindowMs: data.joinWindowMs,
            spamLimit: data.spamLimit,
            spamWindowMs: data.spamWindowMs
        });
    }

    pruneJoins() {
        const settings = this.getServerData();
        const cutoff = Date.now() - settings.joinWindowMs;
        this.recentJoins = this.recentJoins.filter(entry => entry.at >= cutoff);
    }

    async noteJoin(name, uuid = null) {
        const settings = this.getServerData();
        if (!settings.enabled) return false;
        const bot = this.bot;
        if (!bot || bot.destroyed || bot.state !== 'ready') return false;
        const clean = String(name || '').trim();
        if (!clean) return false;
        const self = String(bot.server?.username || '').toLowerCase();
        if (self && clean.toLowerCase() === self) return false;

        this.pruneJoins();
        if (!this.recentJoins.some(entry => entry.name.toLowerCase() === clean.toLowerCase())) {
            this.recentJoins.push({ name: clean, uuid, at: Date.now() });
        }

        if (this.recentJoins.length < settings.joinLimit) return false;
        if (this.kicking) return false;
        if (Date.now() - this.lastKickAt < KICK_COOLDOWN_MS) return false;

        const targets = this.recentJoins.map(entry => entry.name);
        this.kicking = true;
        this.lastKickAt = Date.now();
        try {
            this.log?.warn?.(`antibot: ${targets.length} joins in ${settings.joinWindowMs}ms, kicking with tp`);
            const kick = require('./commands/kick');
            for (const target of targets) {
                try {
                    const ctx = {
                        bot,
                        args: [target, '--method', 'tp'],
                        prefix: '',
                        run: command => bot.chat(`/${command}`),
                        reply: () => {}
                    };
                    await kick.execute(ctx);
                } catch (error) {
                    this.log?.warn?.(`antibot: kick ${target} failed (${error?.message || error})`);
                }
                try { bot.chat(`/mute ${target} 1h bot flood`); } catch { /* best effort */ }
            }
        } finally {
            this.recentJoins = [];
            this.kicking = false;
        }
        return true;
    }

    noteChat(name, message) {
        const settings = this.getServerData();
        if (!settings.enabled) return false;
        const bot = this.bot;
        if (!bot || bot.destroyed || bot.state !== 'ready') return false;
        const clean = String(name || '').trim();
        if (!clean) return false;
        const self = String(bot.server?.username || '').toLowerCase();
        if (self && clean.toLowerCase() === self) return false;
        if (!message || !String(message).trim()) return false;

        const key = clean.toLowerCase();
        const now = Date.now();
        const cutoff = now - settings.spamWindowMs;
        const list = (this.chatTimes.get(key) || []).filter(time => time >= cutoff);
        list.push(now);
        this.chatTimes.set(key, list);

        if (list.length < settings.spamLimit) return false;
        const lastMute = this.lastMute.get(key) || 0;
        if (now - lastMute < MUTE_COOLDOWN_MS) return false;
        this.lastMute.set(key, now);
        this.chatTimes.set(key, []);
        try { bot.chat(`/deop ${clean}`); } catch { /* best effort */ }
        try { bot.chat(`/mute ${clean} 1h spam bot detected`); } catch { /* best effort */ }
        this.log?.warn?.(`antibot: deopped and muted ${clean} for spam (${list.length} messages in ${settings.spamWindowMs}ms)`);
        return true;
    }

    destroy() {
        this.recentJoins = [];
        this.chatTimes.clear();
        this.lastMute.clear();
    }
}

module.exports = { Antibot, DEFAULT_JOIN_LIMIT, DEFAULT_JOIN_WINDOW_MS, DEFAULT_SPAM_LIMIT, DEFAULT_SPAM_WINDOW_MS };
