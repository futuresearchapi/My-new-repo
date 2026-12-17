'use strict';

const fs = require('node:fs');
const path = require('node:path');

function escapeMini(text) {
    return String(text ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/</g, '\\<');
}

function serverNameOf(bot) {
    return escapeMini(bot?.id || bot?.server?.host || 'server');
}

function joinLines(player, server) {
    const name = escapeMini(player);
    return [
        `<gradient:#55FFFF:#00AAAA><bold>[+]</bold></gradient> ` +
        `<gradient:#FFFFFF:#AAFFFF>${name}</gradient> <dark_gray>→</dark_gray> ` +
        `<gradient:#FFD700:#FF8C00>${server}</gradient>`,
        `<gradient:#FFFF55:#FFAA00>${name}</gradient> <green>joined the game</green>`
    ];
}

function leaveLines(player, server) {
    const name = escapeMini(player);
    return [
        `<gradient:#FF55FF:#AA00AA><bold>[-]</bold></gradient> ` +
        `<gradient:#FFFFFF:#FFAAAA>${name}</gradient> <dark_gray>←</dark_gray> ` +
        `<gradient:#FFD700:#FF8C00>${server}</gradient>`,
        `<gradient:#FFFF55:#FF5555>${name}</gradient> <red>left the game</red>`
    ];
}

class JoinAnnouncer {
    constructor({ bot, storePath, logger }) {
        this.bot = bot;
        this.storePath = storePath;
        this.log = logger;
    }

    loadAll() {
        try {
            if (!fs.existsSync(this.storePath)) return {};
            const raw = fs.readFileSync(this.storePath, 'utf8');
            if (!raw.trim()) return {};
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (error) {
            this.log?.warn?.(`joins: could not read ${this.storePath} (${error.message})`);
            return {};
        }
    }

    saveAll(all) {
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
        fs.writeFileSync(this.storePath, `${JSON.stringify(all, null, 4)}\n`, 'utf8');
    }

    getServerData() {
        const all = this.loadAll();
        const raw = all[this.bot.id];
        return { enabled: Boolean(raw && raw.enabled === true) };
    }

    updateServerData(updateFn) {
        const all = this.loadAll();
        const data = this.getServerData();
        updateFn(data);
        all[this.bot.id] = { ...(all[this.bot.id] || {}), enabled: data.enabled === true };
        this.saveAll(all);
        return { enabled: all[this.bot.id].enabled === true };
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
        if (next) this.on();
        else this.off();
        return next;
    }

    visible() {
        return Boolean(
            this.isEnabled() &&
            this.bot &&
            !this.bot.destroyed &&
            this.bot.state === 'ready'
        );
    }

    announce(lines) {
        for (const line of lines) {
            try {
                this.bot.chat(`/bcmm ${line}`);
            } catch (error) {
                this.log?.debug?.(`join announce failed: ${error?.message || error}`);
            }
        }
        return true;
    }

    announceJoin(player) {
        if (!this.visible()) return false;
        const name = String(player ?? '').trim();
        if (!name) return false;
        const self = String(this.bot?.server?.username || '').toLowerCase();
        if (self && name.toLowerCase() === self) return false;
        return this.announce(joinLines(name, serverNameOf(this.bot)));
    }

    announceLeave(player) {
        if (!this.visible()) return false;
        const name = String(player ?? '').trim();
        if (!name) return false;
        const self = String(this.bot?.server?.username || '').toLowerCase();
        if (self && name.toLowerCase() === self) return false;
        return this.announce(leaveLines(name, serverNameOf(this.bot)));
    }
}

module.exports = { JoinAnnouncer, joinLines, leaveLines };
