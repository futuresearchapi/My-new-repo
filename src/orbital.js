'use strict';

// Orbital Strike Cannon, ported from Command-Casual's
// orbital_strike_cannon.txt:
// https://github.com/Command-Casual/One-Command-Creations/blob/main/orbital_strike_cannon.txt
//
// The copied creation uses falling and repeating command blocks to steer a
// marker along the player's look direction, then drops TNT from height 130.
// This port does the same job through the bot core blocks:
// - `orbital` gives the player the two rods, "Stab Shot" and "Nuke Shot";
// - right-clicking a rod is seen through the `minecraft.used:fishing_rod`
//   scoreboard, and the bot casts the shot along the player's view;
// - a Stab Shot summons three TNT at the impact column at height 130;
// - a Nuke Shot summons a spiral of TNT around the impact column at height 130.
//
// Every entity command is a plain `summon` at computed coordinates, never
// `execute ... run summon`, and there are no falling or repeating blocks.

const playerdata = require('./playerdata');
const { directionFrom } = require('./portals');
const { stripColors } = require('./minecraft/text');

const TRIGGER_MS = 120;
const COOLDOWN_MS = 400;
const MAX_DISTANCE = 120;
const DROP_HEIGHT = 130;
const NUKE_COUNT = 16;
const NUKE_START_RADIUS = 4;
const NUKE_STEP_RADIUS = 2.2;
const NUKE_GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clean = value => stripColors(String(value || '')).trim();
const lower = value => clean(value).toLowerCase();
const number = value => Number(Number(value).toFixed(3));

function pointAt(eye, dir, distance) {
    return {
        x: eye.x + dir.x * distance,
        y: eye.y + dir.y * distance,
        z: eye.z + dir.z * distance
    };
}

function tagFor(name, uuid = null) {
    let hash = 2166136261;
    for (const char of String(uuid || name || '').toLowerCase()) {
        hash ^= char.codePointAt(0);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `vorb_${(hash >>> 0).toString(36)}`;
}

function itemName(label) {
    const color = 'red';
    return `{text:"${label}",color:"${color}",italic:false}`;
}

function rodStack(label) {
    return `minecraft:fishing_rod[minecraft:item_name=${itemName(label)},`
        + 'minecraft:damage=99999,minecraft:max_stack_size=1]';
}

class Orbital {
    constructor({ bot, logger }) {
        this.bot = bot;
        this.log = logger;
        this.players = new Map();
        this.timer = null;
        this.objectivesReady = false;
        this.shotAt = new Map();
        this.shooting = false;
    }

    run(command) {
        const core = this.bot?.core;
        if (!core || core.ready !== true || typeof core.run !== 'function') return false;
        return Boolean(core.run(String(command).replace(/^\/+/, '')));
    }

    playerEntry(name, uuid = null) {
        const key = lower(uuid || name);
        const online = this.bot?.online;
        if (online?.has?.(key)) return online.get(key);
        for (const [id, entry] of online || []) {
            if (lower(entry?.name || id) === lower(name)) return entry;
        }
        return {
            name: clean(name),
            uuid: uuid || this.bot?.uuidFor?.(clean(name)) || null
        };
    }

    findRecord(name, uuid = null) {
        const entry = this.playerEntry(name, uuid);
        const ids = [uuid, entry?.uuid, entry?.name, name, this.bot?.uuidFor?.(clean(name))];
        for (const id of ids) {
            if (!id) continue;
            const record = this.players.get(lower(id));
            if (record) return record;
        }
        return null;
    }

    ensureObjectives() {
        if (this.objectivesReady) return true;
        if (this.bot?.core?.ready !== true) return false;
        this.objectivesReady = this.run('scoreboard objectives add vorb minecraft.used:minecraft.fishing_rod');
        if (this.objectivesReady) this.run('scoreboard players reset * vorb');
        return this.objectivesReady;
    }

    ensureTimer() {
        if (this.timer) return;
        this.timer = setInterval(() => this.triggerPoll(), TRIGGER_MS);
        this.timer.unref?.();
    }

    stopTimer() {
        if (!this.timer) return;
        clearInterval(this.timer);
        this.timer = null;
    }

    hasHolder() {
        for (const record of this.players.values()) {
            if (record.holding) return true;
        }
        return false;
    }

    give(name) {
        if (!name) return { ok: false, error: 'No player name.' };
        if (this.bot?.core?.ready !== true) return { ok: false, error: 'The bot is not ready yet.' };
        const entry = this.playerEntry(name);
        const target = entry.name || clean(name);
        const key = lower(entry.uuid || entry.name || target);
        if (!this.ensureObjectives()) return { ok: false, error: 'Could not prepare the orbital objective.' };

        const tag = tagFor(target, entry.uuid);
        const first = this.run(`give ${target} ${rodStack('Stab Shot')} 1`);
        const second = this.run(`give ${target} ${rodStack('Nuke Shot')} 1`);
        if (!first || !second) return { ok: false, error: 'The rods could not be given.' };
        this.run(`scoreboard players set ${target} vorb 0`);

        this.players.set(key, {
            key,
            name: target,
            selector: target,
            uuid: entry.uuid || null,
            tag,
            holding: true
        });
        this.ensureTimer();
        return { ok: true, name: target, tag };
    }

    clear(name, uuid = null) {
        const record = this.findRecord(name, uuid);
        if (!record) return false;
        const target = record.name || clean(name);
        this.run(`clear ${target} minecraft:fishing_rod[minecraft:item_name=${itemName('Stab Shot')}]`);
        this.run(`clear ${target} minecraft:fishing_rod[minecraft:item_name=${itemName('Nuke Shot')}]`);
        this.run(`scoreboard players set ${target} vorb 0`);
        this.players.delete(record.key);
        this.shotAt.delete(record.key);
        if (this.players.size === 0) this.stopTimer();
        return true;
    }

    // A player who leaves is forgotten. The rods stay in their inventory, the
    // same way the copied creation's rods do, and are inert until they run
    // orbital again.
    left(name, uuid = null) {
        const record = this.findRecord(name, uuid);
        if (!record) return false;
        this.run(`scoreboard players set ${record.name} vorb 0`);
        this.players.delete(record.key);
        this.shotAt.delete(record.key);
        if (this.players.size === 0) this.stopTimer();
        return true;
    }

    triggerPoll() {
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (!this.hasHolder()) return;
        if (!this.ensureObjectives()) return;
        const component = JSON.stringify({
            text: '[VORB] ',
            extra: [{ selector: '@a[scores={vorb=1..}]' }]
        });
        this.run(`tellraw ${this.bot.server?.username || this.bot.username || '@a'} ${component}`);
    }

    noteLine(line) {
        const text = clean(line);
        const match = /^\[VORB\]\s*(.*)$/.exec(text);
        if (!match) return false;
        const names = match[1].split(/\s*,\s*/).map(part => clean(part)).filter(Boolean);
        const botName = lower(this.bot?.server?.username || this.bot?.username || '');
        for (const name of names) {
            if (!name || lower(name) === botName) continue;
            const record = this.findRecord(name);
            if (!record || !record.holding) continue;
            this.run(`scoreboard players set ${record.name} vorb 0`);
            this.shoot(record).catch(error => this.log?.debug?.(`orbital shot failed: ${error.message}`));
        }
        return true;
    }

    async lookup(record) {
        const ctx = { bot: this.bot, username: record.name };
        const selector = record.selector || record.name;
        let [pos, rotation, dimension] = await Promise.all([
            playerdata.exactPosition(ctx, selector),
            playerdata.rotation(ctx, selector),
            playerdata.dimension(ctx, selector)
        ]);
        if (!pos) pos = await playerdata.exactPosition(ctx, selector);
        if (!rotation) rotation = await playerdata.rotation(ctx, selector);
        if (!dimension) dimension = await playerdata.dimension(ctx, selector);
        if (!pos) return null;
        return {
            pos,
            rotation: rotation || { yaw: 0, pitch: 0 },
            dimension: dimension || null
        };
    }

    async shotKind(record) {
        const ctx = { bot: this.bot, username: record.name };
        const selector = record.selector || record.name;
        let name = await playerdata.selectedItemName(ctx, selector);
        if (!name || !/Stab Shot|Nuke Shot/i.test(String(name))) {
            const core = this.bot?.core;
            if (core && typeof core.runTracked === 'function') {
                const out = await core.runTracked(
                    `data get entity ${selector} SelectedItem`,
                    { delay: 80, timeout: 1200 }
                ).catch(() => '');
                const match = /Stab Shot|Nuke Shot/i.exec(String(out || ''));
                if (match) name = match[0];
            }
        }
        if (!name) return null;
        if (/nuke/i.test(String(name))) return 'nuke';
        if (/stab/i.test(String(name))) return 'stab';
        return null;
    }

    async impact(record, spot) {
        const eye = { x: spot.pos.x, y: spot.pos.y + 1.62, z: spot.pos.z };
        const dir = directionFrom(spot.rotation.yaw, spot.rotation.pitch);
        const guns = this.bot?.portalGuns;
        const sameWorld = !spot.dimension || !guns?.worldName || spot.dimension === guns.worldName;
        let hit = null;
        if (guns && typeof guns.raycast === 'function' && sameWorld) {
            hit = guns.raycast(eye, dir);
            if (hit && guns.lastRayMissing > 0 && typeof guns.serverRaycast === 'function') {
                hit = await guns.serverRaycast(
                    this.playerEntry(record.name, record.uuid),
                    record.selector || record.name,
                    eye, dir, spot.dimension || guns.worldName,
                    Math.min(MAX_DISTANCE, hit.distance + 0.1)
                );
            } else if (!hit && guns.lastRayMissing > 0 && typeof guns.serverRaycast === 'function') {
                hit = await guns.serverRaycast(
                    this.playerEntry(record.name, record.uuid),
                    record.selector || record.name,
                    eye, dir, spot.dimension || guns.worldName
                );
            }
        } else if (guns && typeof guns.serverRaycast === 'function' && !sameWorld) {
            hit = await guns.serverRaycast(
                this.playerEntry(record.name, record.uuid),
                record.selector || record.name,
                eye, dir, spot.dimension
            );
        }
        return hit ? hit.hit : pointAt(eye, dir, MAX_DISTANCE);
    }

    spawnStab(record, point) {
        const x = number(point.x);
        const z = number(point.z);
        const tag = `${record.tag}_stab`;
        let fired = 0;
        for (let i = 0; i < 3; i++) {
            if (this.run(`summon minecraft:tnt ${x} ${DROP_HEIGHT} ${z} {Tags:["${tag}"]}`)) fired += 1;
        }
        this.run(`playsound minecraft:entity.arrow.shoot master @a ${x} ${DROP_HEIGHT} ${z} 0.8 1.1`);
        return fired;
    }

    nukeSpots(point) {
        const spots = [];
        for (let i = 0; i < NUKE_COUNT; i++) {
            const angle = i * NUKE_GOLDEN_ANGLE;
            const radius = NUKE_START_RADIUS + i * NUKE_STEP_RADIUS;
            spots.push({
                x: point.x + Math.cos(angle) * radius,
                z: point.z + Math.sin(angle) * radius
            });
        }
        return spots;
    }

    spawnNuke(record, point) {
        const tag = `${record.tag}_nuke`;
        let fired = 0;
        for (const spot of this.nukeSpots(point)) {
            const x = number(spot.x);
            const z = number(spot.z);
            if (this.run(`summon minecraft:tnt ${x} ${DROP_HEIGHT} ${z} {Tags:["${tag}"],fuse:80s}`)) fired += 1;
        }
        const x = number(point.x);
        const z = number(point.z);
        this.run(`playsound minecraft:entity.firework_rocket.launch master @a ${x} ${DROP_HEIGHT} ${z} 1 0.8`);
        return fired;
    }

    async shoot(record) {
        const now = Date.now();
        if (now - (this.shotAt.get(record.key) || 0) < COOLDOWN_MS) return false;
        this.shotAt.set(record.key, now);

        const kind = await this.shotKind(record);
        if (!kind) return false;
        const spot = await this.lookup(record);
        if (!spot) {
            this.log?.debug?.(`orbital: no position for ${record.name}`);
            return false;
        }
        const point = await this.impact(record, spot);
        if (kind === 'nuke') {
            this.spawnNuke(record, point);
        } else {
            this.spawnStab(record, point);
        }
        return true;
    }

    async send(command) {
        for (let attempt = 0; attempt < 40; attempt++) {
            if (this.run(command)) return true;
            await sleep(15);
        }
        return false;
    }

    destroy() {
        this.stopTimer();
        this.players.clear();
        this.shotAt.clear();
        this.objectivesReady = false;
        this.shooting = false;
    }
}

module.exports = { Orbital, tagFor, rodStack, NUKE_COUNT };
