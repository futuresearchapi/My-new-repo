'use strict';

// Portal guns: two guns per player, one for each portal in a pair.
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

const MAX_DISTANCE = 120;
const STEP = 0.05;
const PROBE_STEP = 0.9;
const PROBE_BATCH = 15;
const TRIGGER_MS = 120;
const TELEPORT_MS = 140;
const AMBIENT_MS = 700;
const RESET_MS = 150;
const SHOT_COOLDOWN_MS = 350;
const HALF_W = 0.45;
const HALF_H = 0.9;
const HALF_FLAT = 0.45;
const DEPTH = 0.3;
// Both guns use the vanilla spyglass model, a hand-held device that fits a
// portal gun better than the stick items they are built on.
const GUN_MODEL = 'minecraft:spyglass';
// Each portal is a 12-point ring with a darker particle fill inside. The
// ring uses the bright example dust colors, and the fill uses a darker shade
// so the outline and the inside stay apart.
const PORTAL_COLORS = [
    { outline: '0.2,0.2,1', fill: '0.04,0.04,0.45' },
    { outline: '1,0.5,0.1', fill: '0.5,0.18,0.02' }
];
const DUST_SCALE = 2;
// The fill is the player's own gun color, darkened so the ring stands out.
const FILL_SHADE = 0.3;
const GUN_CHECK_MS = 2500;
const CROSS_TIMEOUT_MS = 2000;
const GUN_ITEMS = [
    { item: 'carrot_on_a_stick', label: 'Portal Gun I' },
    { item: 'warped_fungus_on_a_stick', label: 'Portal Gun II' }
];
const OUTLINE_POINTS = 12;
const OUTLINE_COUNT = 8;
const FILL_COUNT = 80;
const FILL_INSET = 0.85;
const FILL_DEPTH = 0.03;
const ZERO_SPREAD = { x: 0, y: 0, z: 0 };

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

function number(value) {
    return Number(value.toFixed(3));
}

// A gun color as a Minecraft dust color, "r,g,b" in 0..1.
function hexDust(hex, shade = 1) {
    const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!match) return null;
    const value = parseInt(match[1], 16);
    return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255]
        .map(part => number(part * shade)).join(',');
}

// Outline and dark fill for one gun color, or null when the value is not hex.
function dustPalette(hex) {
    const outline = hexDust(hex, 1);
    if (!outline) return null;
    return { outline, fill: hexDust(hex, FILL_SHADE) };
}

// Essentials world names for the three vanilla dimensions. Other worlds keep
// their vanilla key without the namespace.
function bukkitWorld(dimension) {
    const key = String(dimension || '').replace(/^minecraft:/, '').toLowerCase();
    if (key === 'overworld') return 'world';
    if (key === 'the_nether' || key === 'nether') return 'world_nether';
    if (key === 'the_end' || key === 'end') return 'world_the_end';
    return key || 'world';
}

function separateWorlds(first, second) {
    if (!first || !second) return false;
    return first !== second;
}

// Vanilla `clear ... 0` only counts matching items. Its answer tells how many
// the player still carries, or null when the answer cannot be read.
function parseClearCount(output) {
    const text = String(output || '');
    const found = /Found (\d+) matching item/i.exec(text);
    if (found) return Number(found[1]);
    if (/no items? (?:were )?found/i.test(text)) return 0;
    return null;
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

// An orthonormal basis on the surface the portal is placed on. Walls stand
// upright and follow the wall axis. Floors and ceilings lie flat, and turn
// around the normal with the player's facing so they rotate with the surface.
function basisFor(normal, look) {
    if (normal.y !== 0) {
        let fx = Number(look?.x) || 0;
        let fz = Number(look?.z) || 0;
        let len = Math.hypot(fx, fz);
        if (len < 1e-4) { fx = 0; fz = 1; len = 1; }
        fx /= len; fz /= len;
        return {
            right: { x: fz, y: 0, z: -fx },
            up: { x: fx, y: 0, z: fz },
            halfW: HALF_FLAT,
            halfH: HALF_FLAT
        };
    }
    // Walls that face along X use Z as their width axis, and walls that face
    // along Z use X, so the portal lies flat against the wall surface.
    return {
        right: normal.x !== 0 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        halfW: HALF_W,
        halfH: HALF_H
    };
}

// Reads one numeric field from an anonymous NBT compound.
function nbtNumber(node, key) {
    let value = node;
    while (value && value.type && value.value !== undefined) value = value.value;
    if (!value || typeof value !== 'object') return null;
    let field = value[key];
    while (field && typeof field === 'object' && field.type && field.value !== undefined) {
        field = field.value;
    }
    return typeof field === 'number' ? field : null;
}

function pointAt(eye, dir, distance) {
    return {
        x: eye.x + dir.x * distance,
        y: eye.y + dir.y * distance,
        z: eye.z + dir.z * distance
    };
}

// The entry face and point where a ray first enters a block.
function rayBoxHit(eye, dir, block) {
    let near = -Infinity;
    let far = Infinity;
    let axis = 'y';
    let sign = -1;
    for (const name of ['x', 'y', 'z']) {
        const min = block[name];
        const max = min + 1;
        const origin = eye[name];
        const delta = dir[name];
        if (Math.abs(delta) < 1e-9) {
            if (origin < min || origin > max) return null;
            continue;
        }
        let t1 = (min - origin) / delta;
        let t2 = (max - origin) / delta;
        if (t1 > t2) {
            const swap = t1;
            t1 = t2;
            t2 = swap;
        }
        if (t1 > near) {
            near = t1;
            axis = name;
            sign = delta > 0 ? -1 : 1;
        }
        if (t2 < far) far = t2;
        if (near > far) return null;
    }
    if (!Number.isFinite(near) || near < 0) return null;
    const normal = { x: 0, y: 0, z: 0 };
    normal[axis] = sign;
    return { normal, hit: pointAt(eye, dir, near), distance: near };
}

function particleCommand(dustColor, point, count = OUTLINE_COUNT, scale = DUST_SCALE, spread = ZERO_SPREAD) {
    const total = Math.min(300, Math.max(1, Math.round(count)));
    return `particle minecraft:dust{color:[${dustColor}],scale:${scale}} `
        + `${number(point.x)} ${number(point.y)} ${number(point.z)} `
        + `${number(spread.x)} ${number(spread.y)} ${number(spread.z)} 0 ${total} force`;
}

function soundCommand(sound, point, volume = 1, pitch = 1, minVolume = null) {
    return `playsound ${sound} master @a ${number(point.x)} ${number(point.y)} ${number(point.z)} ${volume} ${pitch}`
        + (minVolume === null ? '' : ` ${minVolume}`);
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
        this.visualQueue = [];
        this.visualDraining = false;
        this.dimensionById = [];
        this.dimensionByName = new Map();
        this.worldName = null;
        this.worldOptions = null;
        this.lastRayMissing = 0;
        this.gunChecking = false;
        this.crossPending = new Map();
        this.crossSeq = 0;
        this.crossAskAt = new Map();
    }

    // Every command goes through the core command blocks. Never through chat.
    run(command) {
        const core = this.bot?.core;
        if (!core || core.ready !== true || typeof core.run !== 'function') return false;
        return Boolean(core.run(String(command).replace(/^\/+/, '')));
    }

    // Particles and sounds share one queue. The core allows a burst of 20
    // writes and then about 100 per second; two 12-point circles plus an
    // opening animation used to hit that limit and drop the tail of portal 2.
    // The queue sends every point, waits when the core is paced, and stops
    // as soon as nobody holds a gun.
    enqueueVisual(commands, key = null, front = false) {
        const items = [];
        for (const entry of commands) {
            if (!entry) continue;
            if (typeof entry === 'string') items.push({ command: entry, key });
            else if (entry.command) items.push({ command: entry.command, key: entry.key ?? key, wait: entry.wait });
        }
        if (items.length === 0) return;
        if (front) this.visualQueue.unshift(...items);
        else this.visualQueue.push(...items);
        this.drainVisual();
    }

    dropVisual(key) {
        if (!key) return;
        this.visualQueue = this.visualQueue.filter(item => item.key !== key);
    }

    visualPending(key) {
        return this.visualQueue.some(item => item.key === key);
    }

    async drainVisual() {
        if (this.visualDraining) return;
        this.visualDraining = true;
        try {
            while (this.visualQueue.length > 0) {
                if (!this.hasGunHolder()) {
                    this.visualQueue.length = 0;
                    break;
                }
                const item = this.visualQueue.shift();
                let tries = 0;
                while (this.hasGunHolder() && this.bot?.core?.ready === true && tries < 50) {
                    if (this.run(item.command)) break;
                    tries += 1;
                    await sleep(8);
                }
                const wait = Number.isFinite(item.wait) ? Math.max(14, item.wait) : 14;
                await sleep(wait);
            }
        } finally {
            this.visualDraining = false;
        }
    }

    bindClient(client) {
        if (!client || this.client === client) return;
        this.client = client;
        this.chunks.clear();
        this.dimensionById = [];
        this.dimensionByName.clear();
        this.worldName = null;
        this.worldOptions = null;
        const Factory = this.chunkFactory();
        this.chunkFactoryFn = Factory;
        client.on('map_chunk', packet => this.onChunk(packet));
        client.on('map_chunk_bulk', packet => this.onChunk(packet));
        client.on('block_change', packet => this.onBlockChange(packet));
        client.on('multi_block_change', packet => this.onMultiBlockChange(packet));
        client.on('registry_data', packet => this.noteRegistry(packet));
        client.on('login', packet => this.noteWorld(packet?.worldState));
        client.on('respawn', packet => this.noteWorld(packet?.worldState));
    }

    // The dimension registry carries the real height and floor of each world.
    // Using the overworld height everywhere broke every chunk in a 256-high
    // world (the nether, the end, and servers with custom world heights).
    noteRegistry(packet) {
        const id = String(packet?.id || '').replace(/^minecraft:/, '');
        if (id !== 'dimension_type' || !Array.isArray(packet.entries)) return;
        this.dimensionById = [];
        this.dimensionByName.clear();
        for (const entry of packet.entries) {
            const value = entry?.value;
            const minY = nbtNumber(value, 'min_y');
            const worldHeight = nbtNumber(value, 'height');
            const key = String(entry?.key || '').replace(/^minecraft:/, '');
            const info = Number.isFinite(minY) && Number.isFinite(worldHeight)
                ? { minY, worldHeight, key }
                : { minY: -64, worldHeight: 384, key };
            this.dimensionById.push(info);
            if (key) this.dimensionByName.set(key, info);
        }
    }

    noteWorld(state) {
        if (!state) return;
        const rawName = String(state.name || '').replace(/^minecraft:/, '');
        let info = this.dimensionByName.get(rawName) || null;
        if (!info && Number.isInteger(state.dimension)) info = this.dimensionById[state.dimension] || null;
        if (!info) {
            if (/nether/.test(rawName) || /(^|_)end($|_)/.test(rawName)) info = { minY: 0, worldHeight: 256, key: rawName };
            else if (rawName) info = { minY: -64, worldHeight: 384, key: rawName };
        }
        const name = info?.key || rawName || this.worldName;
        if (name && this.worldName && name !== this.worldName) this.chunks.clear();
        if (name) this.worldName = `minecraft:${name}`;
        if (info) this.worldOptions = { minY: info.minY, worldHeight: info.worldHeight };
    }

    chunkOptions() {
        const options = this.worldOptions
            ? [this.worldOptions]
            : [{ minY: -64, worldHeight: 384 }];
        const seen = new Set(options.map(item => `${item.minY}:${item.worldHeight}`));
        for (const item of [
            { minY: -64, worldHeight: 384 },
            { minY: 0, worldHeight: 256 },
            { minY: 0, worldHeight: 384 },
            { minY: -64, worldHeight: 256 },
            { minY: -64, worldHeight: 320 },
            { minY: 0, worldHeight: 512 }
        ]) {
            const id = `${item.minY}:${item.worldHeight}`;
            if (!seen.has(id)) { seen.add(id); options.push(item); }
        }
        return options;
    }

    chunkMatchesBot(chunk, cx, cz) {
        const pos = this.bot?.position;
        if (!pos) return false;
        if (Math.floor(pos.x / 16) !== cx || Math.floor(pos.z / 16) !== cz) return false;
        try {
            const x = Math.floor(pos.x) & 15;
            const z = Math.floor(pos.z) & 15;
            const y = Math.floor(pos.y);
            const below = chunk.getBlock({ x, y: y - 1, z });
            const belowBbox = below?.boundingBox ?? below?.shape;
            return belowBbox === 'block' || belowBbox === undefined;
        } catch {
            return false;
        }
    }

    loadChunk(packet, factory) {
        const cx = Number(packet.x);
        const cz = Number(packet.z);
        const known = this.worldOptions;
        let fallback = null;
        for (const options of this.chunkOptions()) {
            let chunk;
            try {
                chunk = new factory(options);
                chunk.load(packet.chunkData, packet.bitMap || 0);
            } catch {
                continue;
            }
            if (known && options === known) return chunk;
            if (this.chunkMatchesBot(chunk, cx, cz)) return chunk;
            if (!fallback) fallback = chunk;
        }
        return fallback;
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
            const chunk = this.loadChunk(packet, factory);
            if (!chunk) throw new Error('no height fits the chunk');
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

    // A block the portal can stick to: solid, not air or a liquid. Parsers
    // that do not fill in a bounding box still count as solid when the name
    // is a real block.
    solidAt(x, y, z) {
        const block = this.blockAt(x, y, z);
        if (!block) return null;
        const name = String(block.name || '').replace(/^minecraft:/, '');
        if (!name || /^(air|cave_air|void_air|water|lava|bubble_column|flowing_water|flowing_lava)$/.test(name)) {
            return { solid: false, name };
        }
        const bbox = block.boundingBox ?? block.shape;
        const full = bbox === 'block'
            || (Array.isArray(bbox) && bbox.every(v => Number(v) === 0))
            || bbox === undefined;
        return { solid: Boolean(full || !block.transparent), name };
    }

    onReady() {
        this.destroyTimers();
        this.objectivesReady = false;
        this.timers.push(setInterval(() => this.triggerPoll(), TRIGGER_MS));
        this.timers.push(setInterval(() => this.teleportPoll(), TELEPORT_MS));
        this.timers.push(setInterval(() => this.ambientPoll(), AMBIENT_MS));
        this.timers.push(setInterval(() => {
            this.checkGuns().catch(error => this.log?.debug?.(`portal gun check failed: ${error.message}`));
        }, GUN_CHECK_MS));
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
        this.crossPending.clear();
        this.crossAskAt.clear();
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

    // True only while some player has been given a portal gun and has not run
    // portal clear. Until then no portal command runs at all.
    holdsSlot(record, slot) {
        if (!record) return false;
        if (Array.isArray(record.slots)) return Boolean(record.slots[slot]);
        return Boolean(record.gun);
    }

    holdsGun(record) {
        return this.holdsSlot(record, 0) || this.holdsSlot(record, 1);
    }

    hasGunHolder() {
        for (const record of this.players.values()) {
            if (this.holdsGun(record)) return true;
        }
        return false;
    }

    hasAnyPortal() {
        for (const record of this.players.values()) {
            if (record.portals.some(Boolean)) return true;
        }
        return false;
    }

    triggerPoll() {
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (!this.hasGunHolder()) return;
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
        const cross = /^\[VPT(\d+)\]\s*(.*)$/.exec(text);
        if (cross) {
            this.handleCrossLine(cross[1], cross[2]);
            return true;
        }
        const match = /^\[VPG([12])\]\s*(.*)$/.exec(text);
        if (!match) return false;
        const slot = Number(match[1]) - 1;
        const names = match[2].split(/\s*,\s*/).map(part => clean(part)).filter(Boolean);
        const botName = lower(this.bot?.server?.username || this.bot?.username || '');
        for (const name of names) {
            if (!name || lower(name) === botName) continue;
            // Only a player who still holds that gun can shoot it. A picked up
            // gun does not make a new holder.
            const record = this.findRecord(name);
            if (!record || !this.holdsSlot(record, slot)) continue;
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
        this.run(tellraw.command(target, { text, color: 'red' }, this.bot?.client?.version));
    }

    // One read for position, rotation and world. The queries go at the same
    // time so a shot waits for one round trip, not three. A failed read is
    // tried once more on its own before giving up.
    async lookup(name, entry) {
        const selector = this.selectorFor(entry, name);
        const ctx = { bot: this.bot, username: entry?.name || name };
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

    // Steps a point along the shot until it reaches a solid block. Missing
    // chunks are passed over instead of ending the shot; lastRayMissing tells
    // the caller that a server-side probe is needed to confirm the ray.
    raycast(eye, dir) {
        let last = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) };
        let missing = 0;
        this.lastRayMissing = 0;
        for (let dist = STEP; dist <= MAX_DISTANCE; dist += STEP) {
            const point = pointAt(eye, dir, dist);
            const cell = { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) };
            if (cell.x === last.x && cell.y === last.y && cell.z === last.z) continue;

            const info = this.solidAt(cell.x, cell.y, cell.z);
            if (info === null) {
                missing += 1;
                last = cell;
                continue;
            }
            if (info.solid) {
                const dx = last.x - cell.x;
                const dy = last.y - cell.y;
                const dz = last.z - cell.z;
                const normal = { x: 0, y: 0, z: 0 };
                const choices = [];
                if (dx) choices.push({ axis: 'x', value: dx, weight: Math.abs(dir.x) });
                if (dy) choices.push({ axis: 'y', value: dy, weight: Math.abs(dir.y) });
                if (dz) choices.push({ axis: 'z', value: dz, weight: Math.abs(dir.z) });
                choices.sort((a, b) => b.weight - a.weight);
                const pick = choices[0] || { axis: 'y', value: 1 };
                normal[pick.axis] = pick.value > 0 ? 1 : -1;
                this.lastRayMissing = missing;
                return { block: cell, normal, hit: point, distance: dist, direction: { ...dir } };
            }
            last = cell;
        }
        this.lastRayMissing = missing;
        return null;
    }

    // Server-side fallback for shots that the client cannot see: another
    // world, or a server whose chunks did not parse. Small batches of points
    // along the ray ask the server if the block there is solid. The first hit
    // stops the marker; a miss runs to the reach limit.
    async serverRaycast(entry, fallbackName, eye, dir, dimension, maxDistance = MAX_DISTANCE) {
        const core = this.bot?.core;
        if (!core || core.ready !== true || typeof core.runTracked !== 'function') return null;
        const selector = this.selectorFor(entry, fallbackName);
        const dim = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/i.test(String(dimension || ''))
            ? dimension
            : (this.worldName || 'minecraft:overworld');
        const check = [
            'unless block ~ ~ ~ minecraft:air',
            'unless block ~ ~ ~ minecraft:cave_air',
            'unless block ~ ~ ~ minecraft:void_air',
            'unless block ~ ~ ~ minecraft:water',
            'unless block ~ ~ ~ minecraft:lava',
            'unless block ~ ~ ~ minecraft:short_grass',
            'unless block ~ ~ ~ minecraft:tall_grass',
            'unless block ~ ~ ~ minecraft:fern',
            'unless block ~ ~ ~ minecraft:large_fern',
            'unless block ~ ~ ~ minecraft:dead_bush',
            'unless block ~ ~ ~ minecraft:snow',
            'unless block ~ ~ ~ minecraft:fire'
        ].join(' ');
        const limit = Math.max(0.05, Math.min(MAX_DISTANCE, Number(maxDistance) || MAX_DISTANCE));
        const distances = [];
        for (let dist = PROBE_STEP / 2; dist <= limit; dist += PROBE_STEP) distances.push(dist);
        if (distances.length === 0 || distances[distances.length - 1] < limit - 0.01) distances.push(limit);

        for (let start = 0; start < distances.length; start += PROBE_BATCH) {
            const batch = distances.slice(start, start + PROBE_BATCH);
            const answers = await Promise.all(batch.map(async dist => {
                const point = pointAt(eye, dir, dist);
                const command = `execute in ${dim} positioned ${number(point.x)} ${number(point.y)} ${number(point.z)} `
                    + `${check} run data get entity ${selector} UUID`;
                const output = await core.runTracked(command, { delay: 80, timeout: 1200 });
                return output && !/no entity|not found|error/i.test(output) ? dist : null;
            }));
            const hitDist = answers.filter(value => value !== null).sort((a, b) => a - b)[0];
            if (hitDist === undefined) continue;
            const point = pointAt(eye, dir, hitDist);
            const block = { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) };
            const boxHit = rayBoxHit(eye, dir, block);
            if (boxHit) {
                return { block, normal: boxHit.normal, hit: boxHit.hit, distance: boxHit.distance, direction: { ...dir } };
            }
            const normal = { x: 0, y: 0, z: 0 };
            const axis = Math.abs(dir.x) >= Math.abs(dir.z) ? 'x' : 'z';
            normal[axis] = (axis === 'x' ? dir.x : dir.z) > 0 ? -1 : 1;
            return { block, normal, hit: point, distance: hitDist, direction: { ...dir } };
        }
        return null;
    }

    makePortal(owner, slot, color, hit) {
        const { block, normal, hit: point } = hit;
        const basis = basisFor(normal, hit.look || hit.direction || null);
        let center;
        if (normal.y !== 0) {
            // Face center of the floor or ceiling block.
            center = {
                x: block.x + 0.5 + normal.x * 0.5,
                y: block.y + 0.5 + normal.y * 0.5,
                z: block.z + 0.5 + normal.z * 0.5
            };
        } else {
            // A wall portal stands two blocks tall. Start it at the hit block.
            // A level shot at eye height lands on the block just above a
            // standing player's feet; only then pull it down one block so the
            // player can walk in without a jump. A shot aimed higher keeps the
            // height it hit, so shooting up places the portal up there.
            let baseY = block.y;
            if (hit.hit && hit.direction && Number.isFinite(hit.distance)) {
                const feet = Math.floor(hit.hit.y - hit.direction.y * hit.distance - 1.62 + 1e-3);
                if (baseY === feet + 1) baseY = feet;
            }
            center = {
                x: block.x + 0.5 + normal.x * 0.5,
                y: baseY + HALF_H,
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

        const lookYaw = hit.look && Math.hypot(hit.look.x || 0, hit.look.z || 0) > 1e-4
            ? Math.round(Math.atan2(-hit.look.x, hit.look.z) * 180 / Math.PI * 100) / 100
            : null;
        let exit;
        if (normal.y > 0) {
            exit = { x: center.x, y: center.y + 1.2, z: center.z, yaw: lookYaw, pitch: 0 };
        } else if (normal.y < 0) {
            exit = { x: center.x, y: center.y - 3.0, z: center.z, yaw: lookYaw, pitch: 0 };
        } else {
            exit = {
                x: center.x + normal.x * 1.5,
                y: center.y - HALF_H,
                z: center.z + normal.z * 1.5,
                yaw: yawForNormal(normal),
                pitch: 0
            };
        }

        const palette = dustPalette(color) || PORTAL_COLORS[slot] || PORTAL_COLORS[0];
        return {
            owner, slot, color: palette.outline, outline: palette.outline, fill: palette.fill,
            world: hit.world || null,
            block, normal, center, basis, box, exit,
            hit: point,
            id: `${owner}:${slot}:${Date.now()}`
        };
    }

    playerRecord(name, entry) {
        const key = lower(entry?.uuid || entry?.name || name);
        let record = this.players.get(key);
        if (!record) {
            const display = clean(entry?.name || name);
            record = { key, name: display, colors: colorsFor(display), gun: false, portals: [null, null] };
            this.players.set(key, record);
        }
        return record;
    }

    portalPalette(portal) {
        const fallback = PORTAL_COLORS[portal.slot] || PORTAL_COLORS[0];
        return {
            outline: portal.outline || fallback.outline,
            fill: portal.fill || fallback.fill
        };
    }

    // A dense darker cloud inside the ring. The spread follows the portal
    // plane so wall portals fill their tall oval and floor or ceiling portals
    // fill a one block circle.
    portalFill(portal, count = FILL_COUNT) {
        const { basis, normal } = portal;
        const halfW = basis.halfW * FILL_INSET;
        const halfH = basis.halfH * FILL_INSET;
        const spread = {
            x: Math.abs(basis.right.x) * halfW + Math.abs(basis.up.x) * halfH + Math.abs(normal.x) * FILL_DEPTH,
            y: Math.abs(basis.right.y) * halfW + Math.abs(basis.up.y) * halfH + Math.abs(normal.y) * FILL_DEPTH,
            z: Math.abs(basis.right.z) * halfW + Math.abs(basis.up.z) * halfH + Math.abs(normal.z) * FILL_DEPTH
        };
        return particleCommand(this.portalPalette(portal).fill, portal.center, count, DUST_SCALE, spread);
    }

    // 12 dust points around the portal edge. Walls get the tall oval inside
    // their two block box; floor and ceiling portals stay inside one block.
    portalOutline(portal, count = OUTLINE_COUNT) {
        const commands = [];
        const dust = this.portalPalette(portal).outline;
        for (let i = 0; i < OUTLINE_POINTS; i++) {
            const angle = (Math.PI * 2 * i) / OUTLINE_POINTS;
            const right = Math.cos(angle) * portal.basis.halfW;
            const up = Math.sin(angle) * portal.basis.halfH;
            const point = {
                x: portal.center.x + portal.basis.right.x * right + portal.basis.up.x * up,
                y: portal.center.y + portal.basis.right.y * right + portal.basis.up.y * up,
                z: portal.center.z + portal.basis.right.z * right + portal.basis.up.z * up
            };
            commands.push(particleCommand(dust, point, count, DUST_SCALE, ZERO_SPREAD));
        }
        return commands;
    }

    portalVisuals(portal) {
        return [this.portalFill(portal), ...this.portalOutline(portal)];
    }

    openingVisuals(portal) {
        return [
            { command: soundCommand('minecraft:block.end_portal.spawn', portal.center, 0.3, 1, 0.3), wait: 14 },
            ...this.portalVisuals(portal)
        ];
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
            this.privateMessage(entry, entry.name || name, 'Could not read your position. Try again.');
            return;
        }

        const eye = { x: spot.pos.x, y: spot.pos.y + 1.62, z: spot.pos.z };
        const { yaw, pitch } = spot.rotation;
        const dir = directionFrom(yaw, pitch);
        const yawRad = Number(yaw) * Math.PI / 180;
        const look = Math.hypot(dir.x, dir.z) > 1e-4
            ? { x: dir.x, z: dir.z }
            : { x: -Math.sin(yawRad), z: Math.cos(yawRad) };

        // The client ray is instant when the player is in the bot's world and
        // the chunks parsed. Otherwise the server checks the ray in batches.
        // A hit the client found after crossing missing chunks is checked with
        // the server too: the block in front of the player may be in a chunk
        // the bot never loaded, so the client ray would pass through it and
        // land on the first loaded block behind it.
        const sameWorld = !spot.dimension || !this.worldName || spot.dimension === this.worldName;
        let hit = null;
        if (sameWorld) {
            hit = this.raycast(eye, dir);
            if (hit && this.lastRayMissing > 0) {
                hit = await this.serverRaycast(
                    entry, entry.name || name, eye, dir, spot.dimension || this.worldName,
                    Math.min(MAX_DISTANCE, hit.distance + 0.1)
                );
            } else if (!hit && this.lastRayMissing > 0) {
                hit = await this.serverRaycast(entry, entry.name || name, eye, dir, spot.dimension || this.worldName);
            }
        } else {
            hit = await this.serverRaycast(entry, entry.name || name, eye, dir, spot.dimension);
        }

        const record = this.playerRecord(name, entry);
        const color = record.colors[slot] || (PORTAL_COLORS[slot] || PORTAL_COLORS[0]).outline;
        const portalKey = `${record.key}:${slot}`;
        let portal = null;
        if (hit) {
            hit.look = look;
            hit.world = spot.dimension || this.worldName || null;
            portal = this.makePortal(record.key, slot, color, hit);
            record.portals[slot] = portal;
            this.dropVisual(portalKey);
        }

        // The dust marker always travels along the shot. It stops at the wall
        // it hit, or at the gun's reach limit when the shot hits nothing.
        const end = hit ? hit.hit : pointAt(eye, dir, MAX_DISTANCE);
        const trailDistance = hit ? hit.distance : MAX_DISTANCE;
        const trailSteps = Math.min(12, Math.max(2, Math.ceil(trailDistance / 5)));
        const visuals = [soundCommand('minecraft:entity.arrow.shoot', eye, 0.8, 1.1)];
        for (let i = 1; i <= trailSteps; i++) {
            const t = i / trailSteps;
            const point = {
                x: eye.x + (end.x - eye.x) * t,
                y: eye.y + (end.y - eye.y) * t,
                z: eye.z + (end.z - eye.z) * t
            };
            visuals.push(particleCommand(color, point, 2, DUST_SCALE, ZERO_SPREAD));
        }
        if (portal) visuals.push(...this.openingVisuals(portal));
        this.enqueueVisual(visuals, portalKey, true);
    }

    boxSelector(box, prefix = '@e') {
        // The selector box spans x..x+dx+1, so subtract one from each span.
        return `${prefix}[x=${number(box.minX)},y=${number(box.minY)},z=${number(box.minZ)},`
            + `dx=${number(box.maxX - box.minX - 1)},dy=${number(box.maxY - box.minY - 1)},`
            + `dz=${number(box.maxZ - box.minZ - 1)}]`;
    }

    tpCommand(portal, destination) {
        const selector = this.boxSelector(portal.box, '@e');
        const exit = destination.exit;
        const place = `${number(exit.x)} ${number(exit.y)} ${number(exit.z)}`;
        const rotation = Number.isFinite(exit.yaw) ? ` ${number(exit.yaw)} ${number(exit.pitch || 0)}` : '';
        return `tp ${selector} ${place}${rotation}`;
    }

    // Asking the server who stands in a portal box gives player names, which
    // is what Essentials' tppos needs for a cross-world hop.
    crossAsk(source, destination, pairKey) {
        const now = Date.now();
        for (const [id, job] of this.crossPending) {
            if (now - job.at > CROSS_TIMEOUT_MS) this.crossPending.delete(id);
        }
        if (now - (this.crossAskAt.get(pairKey) || 0) < 600) return;
        this.crossAskAt.set(pairKey, now);
        const id = String(++this.crossSeq);
        this.crossPending.set(id, { source, destination, at: now });
        const component = JSON.stringify({
            text: `[VPT${id}] `,
            extra: [{ selector: this.boxSelector(source.box, '@a') }]
        });
        const botName = this.bot?.server?.username || this.bot?.username || '@a';
        const dimension = source.world || 'minecraft:overworld';
        this.run(`execute in ${dimension} run tellraw ${botName} ${component}`);
    }

    handleCrossLine(token, raw) {
        const job = this.crossPending.get(token);
        this.crossPending.delete(token);
        if (!job) return;
        const destination = job.destination;
        const exit = destination?.exit;
        if (!exit) return;
        const names = String(raw || '').split(/\s*,\s*/).map(part => clean(part)).filter(Boolean);
        const botName = lower(this.bot?.server?.username || this.bot?.username || '');
        const world = bukkitWorld(destination.world);
        const dimension = destination.world || 'minecraft:overworld';
        for (const name of names) {
            if (!name || lower(name) === botName) continue;
            this.run(`essentials:tppos ${name} ${number(exit.x)} ${number(exit.y)} ${number(exit.z)} ${world}`);
            if (Number.isFinite(exit.yaw)) {
                this.run(`execute in ${dimension} run tp ${name} ${number(exit.x)} ${number(exit.y)} ${number(exit.z)} ${number(exit.yaw)} ${number(exit.pitch || 0)}`);
            }
        }
    }

    teleportPoll() {
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (!this.hasGunHolder() || !this.hasAnyPortal()) return;
        for (const record of this.players.values()) {
            const [first, second] = record.portals;
            if (!first || !second) continue;
            // A pair in two worlds cannot use plain tp, so it asks the server
            // who is in the box and moves players with Essentials tppos.
            if (separateWorlds(first.world, second.world)) {
                this.crossAsk(first, second, `${record.key}:0`);
                this.crossAsk(second, first, `${record.key}:1`);
                continue;
            }
            // Entering one portal puts the entity at the partner's exit.
            this.run(this.tpCommand(first, second));
            this.run(this.tpCommand(second, first));
        }
    }

    ambientPoll() {
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (!this.hasGunHolder() || !this.hasAnyPortal()) return;
        for (const record of this.players.values()) {
            for (const portal of record.portals) {
                if (!portal) continue;
                const key = `${record.key}:${portal.slot}`;
                if (this.visualPending(key)) continue;
                this.enqueueVisual(this.portalVisuals(portal), key);
            }
        }
    }

    gunName(label, color) {
        return `{text:"${label}",color:"${color}",italic:false}`;
    }

    giveCommand(target, color, label, item) {
        const name = this.gunName(label, color);
        return `give ${target} minecraft:${item}[minecraft:item_name=${name},`
            + `minecraft:item_model="${GUN_MODEL}",`
            + 'minecraft:enchantment_glint_override=true,minecraft:max_stack_size=1] 1';
    }

    clearGunCommand(target, color, label, item) {
        const name = this.gunName(label, color);
        return `clear ${target} minecraft:${item}[minecraft:item_name=${name}]`;
    }

    // Counts how many of a gun the player still carries without taking any.
    gunCountCommand(target, record, slot) {
        const { item, label } = GUN_ITEMS[slot] || GUN_ITEMS[0];
        const color = record.colors?.[slot] || record.colors?.[0] || '#ffffff';
        const name = this.gunName(label, color);
        return `clear ${target} minecraft:${item}[minecraft:item_name=${name}] 0`;
    }

    // Turns one gun off when its item is gone, and closes that portal. The
    // player stays a holder while the other gun remains.
    closeSlot(record, slot) {
        if (!Array.isArray(record.slots)) {
            record.slots = [Boolean(record.gun), Boolean(record.gun)];
        }
        record.slots[slot] = false;
        record.portals[slot] = null;
        const key = `${record.key}:${slot}`;
        this.animations.delete(key);
        this.dropVisual(key);
        record.gun = record.slots[0] || record.slots[1];
        if (!record.gun) record.portals = [null, null];
    }

    // Reads each holder's inventory through the core. A dropped gun, or one
    // another player picked up, is gone from the holder and turns off here.
    async checkGuns() {
        if (this.gunChecking) return;
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (typeof this.bot.core.runTracked !== 'function') return;
        if (!this.hasGunHolder()) return;
        this.gunChecking = true;
        try {
            for (const record of [...this.players.values()]) {
                if (!this.holdsGun(record)) continue;
                const target = record.name || record.key;
                for (const slot of [0, 1]) {
                    if (!this.holdsSlot(record, slot)) continue;
                    let output = null;
                    try {
                        output = await this.bot.core.runTracked(
                            this.gunCountCommand(target, record, slot),
                            { delay: 120, timeout: 1500 }
                        );
                    } catch { output = null; }
                    if (!this.holdsSlot(record, slot)) continue;
                    if (parseClearCount(output) === 0) this.closeSlot(record, slot);
                }
            }
        } finally {
            this.gunChecking = false;
        }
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
        record.gun = true;
        record.slots = [true, true];
        return { ok: true, name: target, colors: record.colors };
    }

    findRecord(name, uuid = null) {
        const entry = this.playerEntry(name);
        const ids = [uuid, entry?.uuid, entry?.name, name, this.bot?.uuidFor?.(clean(name))];
        for (const id of ids) {
            if (!id) continue;
            const record = this.players.get(lower(id));
            if (record) return record;
        }
        return null;
    }

    // A player who leaves gives up the guns and open portals, the same as
    // portal clear. Only a player who still holds a gun runs the clear commands.
    left(name, uuid = null) {
        const record = this.findRecord(name, uuid);
        if (!record || !this.holdsGun(record)) return false;
        return this.clear(name, uuid);
    }

    clear(name, uuid = null) {
        const entry = this.playerEntry(name);
        const record = this.findRecord(name, uuid);
        if (!record) return false;
        const target = entry?.name || record.name || clean(name);
        const hadGun = this.holdsGun(record);
        this.run(this.clearGunCommand(target, record.colors[0], 'Portal Gun I', 'carrot_on_a_stick'));
        this.run(this.clearGunCommand(target, record.colors[1], 'Portal Gun II', 'warped_fungus_on_a_stick'));
        record.gun = false;
        record.slots = [false, false];
        record.portals = [null, null];
        this.animations.delete(`${record.key}:0`);
        this.animations.delete(`${record.key}:1`);
        this.dropVisual(`${record.key}:0`);
        this.dropVisual(`${record.key}:1`);
        return hadGun || Boolean(target);
    }

    status(name) {
        const record = this.findRecord(name);
        return record ? record.portals.map(Boolean) : [false, false];
    }
}

module.exports = { PortalGuns, colorsFor, dustPalette, bukkitWorld, directionFrom, basisFor, yawForNormal };
