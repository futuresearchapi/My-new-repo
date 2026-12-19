'use strict';

// Portal guns: two sticks per player, one for each portal in a pair.
//
// Right-clicking a gun is seen through the `minecraft.used` scoreboard stats:
// the bot asks who used a gun with a tellraw selector line, then reads that
// player's position and look direction and casts a ray through the loaded
// chunks. A hit opens a colored portal on the wall, floor or ceiling. Walking
// into a portal teleports the player out of its partner.
//
// Portal spots are kept in memory only and are gone after a restart. The gun
// colors are picked from the player name, so the same player gets the same
// colors every time without saving anything.

const tellraw = require('./minecraft/tellraw');
const playerdata = require('./playerdata');
const { stripColors } = require('./minecraft/text');

const MAX_DISTANCE = 36;
const STEP = 0.05;
const TRIGGER_MS = 300;
const TELEPORT_MS = 320;
const AMBIENT_MS = 700;
const RESET_MS = 350;
const SHOT_COOLDOWN_MS = 450;
const HALF_W = 0.45;
const HALF_H = 0.9;
const HALF_FLAT = 0.45;
const DEPTH = 0.3;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clean = value => stripColors(String(value || '')).trim();
const lower = value => clean(value).toLowerCase();

function hashName(name) {
    let hash = 2166136261;
    for (const char of String(name || '')) {
        hash ^= char.codePointAt(0);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash >>> 0;
}

function hslToHex(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let rgb;
    if (h < 60) rgb = [c, x, 0];
    else if (h < 120) rgb = [x, c, 0];
    else if (h < 180) rgb = [0, c, x];
    else if (h < 240) rgb = [0, x, c];
    else if (h < 300) rgb = [x, 0, c];
    else rgb = [c, 0, x];
    return '#' + rgb.map(value => Math.round((value + m) * 255).toString(16).padStart(2, '0')).join('');
}

function colorsFor(name) {
    const hash = hashName(lower(name));
    const hue = hash % 360;
    const second = (hue + 110 + ((hash >>> 9) % 140)) % 360;
    return [
        hslToHex(hue, 0.85, 0.58),
        hslToHex(second, 0.85, 0.58)
    ];
}

function rgb(hex) {
    const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex));
    if (!match) return [255, 85, 85];
    return [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)];
}

function number(value) {
    return Number(value.toFixed(3));
}

function yawForNormal(normal) {
    // Minecraft yaw 0 looks toward +Z, 90 toward -X.
    return Math.round(Math.atan2(-normal.x, normal.z) * 180 / Math.PI * 100) / 100;
}

function directionFrom(yaw, pitch) {
    const yawRad = Number(yaw) * Math.PI / 180;
    const pitchRad = Number(pitch) * Math.PI / 180;
    const cosPitch = Math.cos(pitchRad);
    return {
        x: -Math.sin(yawRad) * cosPitch,
        y: -Math.sin(pitchRad),
        z: Math.cos(yawRad) * cosPitch
    };
}

function basisFor(normal) {
    if (normal.y !== 0) {
        return {
            right: { x: 1, y: 0, z: 0 },
            up: { x: 0, y: 0, z: 1 },
            halfW: HALF_FLAT,
            halfH: HALF_FLAT
        };
    }
    return {
        right: { x: 0, y: 0, z: 1 },
        up: { x: 0, y: 1, z: 0 },
        halfW: HALF_W,
        halfH: HALF_H
    };
}

function particleCommand(color, point, count = 3, scale = 1.2) {
    const [r, g, b] = rgb(color);
    return `particle dust{color:[${r},${g},${b}],scale:${scale}} `
        + `${number(point.x)} ${number(point.y)} ${number(point.z)} 0 0 0 0 ${Math.min(10, Math.max(1, count))} force`;
}

function soundCommand(sound, point, volume = 1, pitch = 1) {
    return `playsound ${sound} master @a ${number(point.x)} ${number(point.y)} ${number(point.z)} ${volume} ${pitch}`;
}

class PortalGuns {
    constructor({ bot, logger }) {
        this.bot = bot;
        this.log = logger;
        this.players = new Map();
        this.chunks = new Map();
        this.client = null;
        this.timers = [];
        this.lastReset = { 0: 0, 1: 0 };
        this.shotAt = new Map();
        this.chunkData = null;
        this.objectivesReady = false;
        this.animations = new Map();
    }

    run(command) {
        if (typeof this.bot?.chat !== 'function') return false;
        return Boolean(this.bot.chat('/' + String(command).replace(/^\/+/, '')));
    }

    bindClient(client) {
        if (!client || this.client === client) return;
        this.client = client;
        this.chunks.clear();
        const Factory = this.chunkFactory();
        this.chunkFactoryFn = Factory;
        client.on('map_chunk', packet => this.onChunk(packet));
        client.on('map_chunk_bulk', packet => this.onChunk(packet));
        client.on('block_change', packet => this.onBlockChange(packet));
        client.on('multi_block_change', packet => this.onMultiBlockChange(packet));
    }

    chunkFactory() {
        if (this.chunkFactoryFn !== undefined && this.chunkVersion === this.bot?.client?.version) {
            return this.chunkFactoryFn;
        }
        this.chunkVersion = this.bot?.client?.version;
        try {
            // eslint-disable-next-line global-require
            this.chunkFactoryFn = require('prismarine-chunk')(this.chunkVersion);
        } catch {
            this.chunkFactoryFn = null;
        }
        return this.chunkFactoryFn;
    }

    onChunk(packet) {
        if (!packet || !packet.chunkData) return;
        const factory = this.chunkFactory();
        if (!factory) return;
        try {
            const chunk = new factory();
            chunk.load(packet.chunkData, packet.bitMap || 0);
            this.chunks.set(`${Number(packet.x)},${Number(packet.z)}`, chunk);
        } catch (error) {
            this.log?.debug?.(`portal chunk load failed: ${error.message}`);
        }
    }

    onBlockChange(packet) {
        const location = packet?.location;
        if (!location) return;
        const chunk = this.chunks.get(`${Math.floor(location.x / 16)},${Math.floor(location.z / 16)}`);
        if (!chunk) return;
        const state = packet.type ?? packet.state ?? packet.blockId;
        if (typeof state !== 'number') return;
        try {
            chunk.setBlockStateId?.({ x: location.x & 15, y: location.y, z: location.z & 15 }, state);
        } catch { /* a stale chunk is not fatal */ }
    }

    onMultiBlockChange(packet) {
        const section = packet?.chunkCoordinates;
        if (!section || !Array.isArray(packet.records)) return;
        const chunk = this.chunks.get(`${Math.floor(section.x)},${Math.floor(section.z)}`);
        if (!chunk) return;
        for (const record of packet.records) {
            if (typeof record !== 'number') continue;
            const x = section.x * 16 + ((record >>> 8) & 0xF);
            const y = (Number(section.y) || 0) * 16 + (record & 0xF);
            const z = section.z * 16 + ((record >>> 4) & 0xF);
            try {
                chunk.setBlockStateId?.({ x: x & 15, y, z: z & 15 }, record >>> 12);
            } catch { /* ignore */ }
        }
    }

    blockAt(x, y, z) {
        const chunk = this.chunks.get(`${Math.floor(x / 16)},${Math.floor(z / 16)}`);
        if (!chunk) return null;
        try {
            return chunk.getBlock({ x: ((x % 16) + 16) % 16, y, z: ((z % 16) + 16) % 16 });
        } catch {
            return null;
        }
    }

    // A block the portal can stick to: full cube, not liquid or air.
    solidAt(x, y, z) {
        const block = this.blockAt(x, y, z);
        if (!block) return null;
        const name = String(block.name || '').replace(/^minecraft:/, '');
        const bbox = block.boundingBox ?? block.shape;
        const full = bbox === 'block' || (Array.isArray(bbox) && bbox.every(v => Number(v) === 0));
        return { solid: Boolean(name && full && name !== 'air' && !name.includes('water') && !name.includes('lava')), name };
    }

    onReady() {
        this.destroyTimers();
        this.objectivesReady = false;
        this.timers.push(setInterval(() => this.triggerPoll(), TRIGGER_MS));
        this.timers.push(setInterval(() => this.teleportPoll(), TELEPORT_MS));
        this.timers.push(setInterval(() => this.ambientPoll(), AMBIENT_MS));
        for (const timer of this.timers) timer.unref?.();
    }

    destroy() {
        this.destroyTimers();
        this.players.clear();
        this.chunks.clear();
        this.chunkFactoryFn = undefined;
        this.chunkVersion = undefined;
        this.objectivesReady = false;
        this.animations.clear();
        this.shotAt.clear();
        this.client = null;
    }

    destroyTimers() {
        for (const timer of this.timers) clearInterval(timer);
        this.timers = [];
    }

    ensureObjectives() {
        if (this.objectivesReady) return true;
        if (this.bot?.core?.ready !== true) return false;
        this.objectivesReady = Boolean(
            this.run('scoreboard objectives add vpg1 minecraft.used:minecraft.carrot_on_a_stick')
            && this.run('scoreboard objectives add vpg2 minecraft.used:minecraft.warped_fungus_on_a_stick')
        );
        if (this.objectivesReady) {
            this.run('scoreboard players reset * vpg1');
            this.run('scoreboard players reset * vpg2');
        }
        return this.objectivesReady;
    }

    hasOtherPlayers() {
        const botName = lower(this.bot?.server?.username || this.bot?.username || '');
        for (const [key, entry] of this.bot?.online || []) {
            if (lower(entry?.name || key) !== botName) return true;
        }
        return false;
    }

    triggerPoll() {
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (!this.hasOtherPlayers()) return;
        if (!this.ensureObjectives()) return;
        // The selector resolves to the player names that used a gun. The line
        // comes back through chat and noteLine handles it.
        for (const [slot, objective] of [[0, 'vpg1'], [1, 'vpg2']]) {
            // The same raw JSON selector shape the player scan uses: it works
            // on every version, and the selector resolves to player names.
            const component = JSON.stringify({
                text: `[VPG${slot + 1}] `,
                extra: [{ selector: `@a[scores={${objective}=1..}]` }]
            });
            this.run(`tellraw ${this.bot.server?.username || this.bot.username || '@a'} ${component}`);
        }
    }

    noteLine(line) {
        const text = clean(line);
        const match = /^\[VPG([12])\]\s*(.*)$/.exec(text);
        if (!match) return false;
        const slot = Number(match[1]) - 1;
        const names = match[2].split(/\s*,\s*/).map(part => clean(part)).filter(Boolean);
        const botName = lower(this.bot?.server?.username || this.bot?.username || '');
        for (const name of names) {
            if (!name || lower(name) === botName) continue;
            this.shoot(name, slot).catch(error => this.log?.debug?.(`portal shot failed: ${error.message}`));
        }
        if (names.length) this.resetObjective(slot);
        return true;
    }

    resetObjective(slot) {
        const now = Date.now();
        if (now - this.lastReset[slot] < RESET_MS) return;
        this.lastReset[slot] = now;
        this.run(`scoreboard players reset * vpg${slot + 1}`);
    }

    playerEntry(name) {
        const key = lower(name);
        const online = this.bot?.online;
        if (online?.has?.(key)) return online.get(key);
        for (const [id, entry] of online || []) {
            if (lower(entry?.name || id) === key) return entry;
        }
        return { name: clean(name), uuid: this.bot?.uuidFor?.(clean(name)) || null };
    }

    selectorFor(entry, fallback) {
        const version = this.bot?.client?.version || null;
        const uuid = entry?.uuid;
        if (uuid && tellraw.uuidSupported(version)) return tellraw.uuidSelector(uuid);
        return clean(entry?.name || fallback);
    }

    privateMessage(entry, fallback, text) {
        const target = this.selectorFor(entry, fallback);
        if (!target) return;
        const command = tellraw.command(target, { text, color: 'red' }, this.bot?.client?.version);
        this.bot?.chat?.(command);
    }

    async lookup(name, entry) {
        const selector = this.selectorFor(entry, name);
        const ctx = { bot: this.bot, username: entry?.name || name };
        const pos = await playerdata.exactPosition(ctx, selector);
        if (!pos) return null;
        const rotation = await playerdata.rotation(ctx, selector) || { yaw: 0, pitch: 0 };
        return { pos, rotation };
    }

    raycast(eye, dir) {
        let last = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) };
        for (let dist = STEP; dist <= MAX_DISTANCE; dist += STEP) {
            const x = eye.x + dir.x * dist;
            const y = eye.y + dir.y * dist;
            const z = eye.z + dir.z * dist;
            const cell = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
            if (cell.x === last.x && cell.y === last.y && cell.z === last.z) continue;

            const info = this.solidAt(cell.x, cell.y, cell.z);
            if (info === null) return null; // the chunk is not loaded: do not guess
            if (info.solid) {
                const dx = last.x - cell.x;
                const dy = last.y - cell.y;
                const dz = last.z - cell.z;
                let normal;
                const choices = [];
                if (dx) choices.push({ axis: 'x', value: dx, weight: Math.abs(dir.x) });
                if (dy) choices.push({ axis: 'y', value: dy, weight: Math.abs(dir.y) });
                if (dz) choices.push({ axis: 'z', value: dz, weight: Math.abs(dir.z) });
                choices.sort((a, b) => b.weight - a.weight);
                const pick = choices[0] || { axis: 'y', value: 1 };
                if (pick.axis === 'x') normal = { x: pick.value, y: 0, z: 0 };
                else if (pick.axis === 'y') normal = { x: 0, y: pick.value, z: 0 };
                else normal = { x: 0, y: 0, z: pick.value };
                return { block: cell, normal, hit: { x, y, z }, distance: dist };
            }
            last = cell;
        }
        return null;
    }

    makePortal(owner, slot, color, hit) {
        const { block, normal, hit: point } = hit;
        const basis = basisFor(normal);
        let center;
        if (normal.y !== 0) {
            // Face center of the floor or ceiling block.
            center = {
                x: block.x + 0.5 + normal.x * 0.5,
                y: block.y + 0.5 + normal.y * 0.5,
                z: block.z + 0.5 + normal.z * 0.5
            };
        } else {
            // A wall portal stands two blocks tall from the bottom of the hit block.
            center = {
                x: block.x + 0.5 + normal.x * 0.5,
                y: block.y + HALF_H,
                z: block.z + 0.5 + normal.z * 0.5
            };
        }
        center.x += normal.x * 0.03;
        center.y += normal.y * 0.03;
        center.z += normal.z * 0.03;

        // Selector boxes count a full block per dx/dy/dz, so the trigger
        // volume is one block wide and two blocks tall on a wall.
        const wall = normal.y === 0;
        const half = {
            x: Math.abs(basis.right.x) * 0.5 + Math.abs(basis.up.x) * (wall ? 1 : 0.5) + Math.abs(normal.x) * 0.5,
            y: Math.abs(basis.right.y) * 0.5 + Math.abs(basis.up.y) * (wall ? 1 : 0.5) + Math.abs(normal.y) * 0.5,
            z: Math.abs(basis.right.z) * 0.5 + Math.abs(basis.up.z) * (wall ? 1 : 0.5) + Math.abs(normal.z) * 0.5
        };
        const box = {
            minX: center.x - half.x, minY: center.y - half.y, minZ: center.z - half.z,
            maxX: center.x + half.x, maxY: center.y + half.y, maxZ: center.z + half.z
        };

        let exit;
        if (normal.y > 0) {
            exit = { x: center.x, y: center.y + 1.2, z: center.z };
        } else if (normal.y < 0) {
            exit = { x: center.x, y: center.y - 3.0, z: center.z };
        } else {
            exit = {
                x: center.x + normal.x * 1.5,
                y: center.y - HALF_H,
                z: center.z + normal.z * 1.5,
                yaw: yawForNormal(normal),
                pitch: 0
            };
        }

        return {
            owner, slot, color, block, normal, center, basis, box, exit,
            hit: point,
            id: `${owner}:${slot}:${Date.now()}`
        };
    }

    playerRecord(name, entry) {
        const key = lower(entry?.uuid || entry?.name || name);
        let record = this.players.get(key);
        if (!record) {
            const display = clean(entry?.name || name);
            record = { key, name: display, colors: colorsFor(display), portals: [null, null] };
            this.players.set(key, record);
        }
        return record;
    }

    portalOutline(portal, scale = 1, count = 4) {
        const commands = [];
        const steps = 4;
        for (let i = 0; i < steps; i++) {
            const angle = (Math.PI * 2 * i) / steps + Math.PI / 4;
            const right = Math.cos(angle) * portal.basis.halfW * scale;
            const up = Math.sin(angle) * portal.basis.halfH * scale;
            const point = {
                x: portal.center.x + portal.basis.right.x * right + portal.basis.up.x * up,
                y: portal.center.y + portal.basis.right.y * right + portal.basis.up.y * up,
                z: portal.center.z + portal.basis.right.z * right + portal.basis.up.z * up
            };
            commands.push(particleCommand(portal.color, point, count, 1.1));
        }
        return commands;
    }

    animateOpen(portal) {
        const token = portal.id;
        this.animations.set(`${portal.owner}:${portal.slot}`, token);
        (async () => {
            const frames = [0.18, 0.38, 0.6, 0.82, 1];
            for (let i = 0; i < frames.length; i++) {
                if (this.animations.get(`${portal.owner}:${portal.slot}`) !== token) return;
                for (const command of this.portalOutline(portal, frames[i], 3)) {
                    this.run(command);
                    await sleep(15);
                }
                await sleep(45);
            }
            if (this.animations.get(`${portal.owner}:${portal.slot}`) !== token) return;
            this.run(soundCommand('minecraft:entity.enderman.teleport', portal.center, 0.8, 1.2));
        })().catch(error => this.log?.debug?.(`portal animation failed: ${error.message}`));
    }

    async shoot(name, slot) {
        const entry = this.playerEntry(name);
        const key = lower(entry.name || name);
        const cooldownKey = `${key}:${slot}`;
        const now = Date.now();
        if (now - (this.shotAt.get(cooldownKey) || 0) < SHOT_COOLDOWN_MS) return;
        this.shotAt.set(cooldownKey, now);

        const spot = await this.lookup(entry.name || name, entry);
        if (!spot) {
            this.log?.debug?.(`portal: no position for ${entry.name || name}`);
            return;
        }

        // Only our own sticks count. A plain carrot on a stick still raises
        // the same stat, so the held item name is checked when it is readable.
        const held = await playerdata.selectedItemName(
            { bot: this.bot, username: entry.name || name },
            this.selectorFor(entry, name)
        );
        if (held && !/portal gun/i.test(held)) return;

        const eye = { x: spot.pos.x, y: spot.pos.y + 1.62, z: spot.pos.z };
        const dir = directionFrom(spot.rotation.yaw, spot.rotation.pitch);
        const hit = this.raycast(eye, dir);
        if (!hit) {
            this.privateMessage(entry, name, 'No solid wall in range.');
            return;
        }

        const record = this.playerRecord(name, entry);
        const color = record.colors[slot];
        const portal = this.makePortal(record.key, slot, color, hit);

        // A quick line of dust along the shot, then the opening animation.
        const trailSteps = Math.min(10, Math.max(2, Math.ceil(hit.distance / 3)));
        (async () => {
            for (let i = 1; i <= trailSteps; i++) {
                const t = i / trailSteps;
                const point = {
                    x: eye.x + (hit.hit.x - eye.x) * t,
                    y: eye.y + (hit.hit.y - eye.y) * t,
                    z: eye.z + (hit.hit.z - eye.z) * t
                };
                this.run(particleCommand(color, point, 2, 0.9));
                await sleep(18);
            }
        })().catch(() => {});

        this.run(soundCommand('minecraft:entity.arrow.shoot', eye, 0.8, 1.1));
        record.portals[slot] = portal;
        this.animations.set(`${record.key}:${slot}`, portal.id);
        this.animateOpen(portal);
    }

    tpCommand(portal, destination) {
        const { box } = portal;
        const exit = destination.exit;
        // The selector box spans x..x+dx+1, so subtract one from each span.
        const selector = `@a[x=${number(box.minX)},y=${number(box.minY)},z=${number(box.minZ)},`
            + `dx=${number(box.maxX - box.minX - 1)},dy=${number(box.maxY - box.minY - 1)},`
            + `dz=${number(box.maxZ - box.minZ - 1)}]`;
        const place = `${number(exit.x)} ${number(exit.y)} ${number(exit.z)}`;
        const rotation = Number.isFinite(exit.yaw) ? ` ${number(exit.yaw)} ${number(exit.pitch || 0)}` : '';
        return `tp ${selector} ${place}${rotation}`;
    }

    teleportPoll() {
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (!this.hasOtherPlayers()) return;
        for (const record of this.players.values()) {
            const [first, second] = record.portals;
            if (!first || !second) continue;
            // Entering one portal puts the player at the partner's exit.
            this.run(this.tpCommand(first, second));
            this.run(this.tpCommand(second, first));
        }
    }

    ambientPoll() {
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (!this.hasOtherPlayers()) return;
        for (const record of this.players.values()) {
            for (const portal of record.portals) {
                if (!portal) continue;
                for (const command of this.portalOutline(portal, 1, 2)) this.run(command);
            }
        }
    }

    giveCommand(target, color, label, item) {
        const name = `{text:"${label}",color:"${color}",italic:false}`;
        return `give ${target} minecraft:${item}[minecraft:item_name=${name},`
            + 'minecraft:enchantment_glint_override=true,minecraft:max_stack_size=1] 1';
    }

    give(name) {
        if (!name) return { ok: false, error: 'No player name.' };
        if (this.bot?.core?.ready !== true) return { ok: false, error: 'The bot is not ready yet.' };
        const entry = this.playerEntry(name);
        const target = entry.name || clean(name);
        const record = this.playerRecord(name, entry);
        this.ensureObjectives();
        const okFirst = this.run(this.giveCommand(target, record.colors[0], 'Portal Gun I', 'carrot_on_a_stick'));
        const okSecond = this.run(this.giveCommand(target, record.colors[1], 'Portal Gun II', 'warped_fungus_on_a_stick'));
        if (!okFirst || !okSecond) return { ok: false, error: 'The guns could not be given.' };
        return { ok: true, name: target, colors: record.colors };
    }

    clear(name) {
        const entry = this.playerEntry(name);
        const key = lower(entry?.uuid || entry?.name || name);
        const record = this.players.get(key);
        if (!record) return false;
        record.portals = [null, null];
        this.animations.delete(`${record.key}:0`);
        this.animations.delete(`${record.key}:1`);
        return true;
    }

    status(name) {
        const entry = this.playerEntry(name);
        const key = lower(entry?.uuid || entry?.name || name);
        const record = this.players.get(key);
        return record ? record.portals.map(Boolean) : [false, false];
    }
}

module.exports = { PortalGuns, colorsFor, directionFrom, basisFor, yawForNormal };
