'use strict';

// The drivable car, ported from Command-Casual's One-Command-Creations:
// https://github.com/Command-Casual/One-Command-Creations/blob/main/car.txt
//
// The copied creation uses falling command blocks and repeating command blocks,
// which do not survive on a server that clears command blocks after they run.
// The port keeps the same car shape and controls, and runs them through the bot
// core blocks instead:
// - the 17 block displays and the invisible horse are summoned once in front
//   of the player who asked, each tagged for that player;
// - a timer teleports the displays to the horse, which copies the horse's
//   rotation too, the way the repeating block pair did;
// - `car clear` or a player leaving kills that player's car and stops its loop.
//
// The watch loop keeps the car alive on a server that removes non-player
// entities (the /de command) and on a server with a per-chunk entity limit.
// When the horse or the last body piece goes missing, the car is summoned
// again in front of the rider, and the rider is put back on the horse if they
// were riding it.
//
// No command uses `execute`: the server cancels `execute ... run summon`,
// `execute ... run tp` and similar. The horse already carries the 0.4 movement
// speed in its NBT, so no per-tick speed command is needed either.

const playerdata = require('./playerdata');

const CAR_TICK_MS = 100;
const CAR_CHECK_EVERY = 3;

// The car body pieces, exactly as in the copied creation. Each piece is the NBT
// after `summon block_display ~ ~1 ~ {`; the spawn adds the owner tag.
const DISPLAY_PARTS = [
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,1f,6f],translation:[-1.5f,1f,-2.5f]},block_state:{id:red_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,1f,6f],translation:[-1.5f,0.5f,-2.5f]},block_state:{id:smooth_stone_slab}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-1.6f,0f,-1.5f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[0.6f,0f,-1.5f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[0.6f,0f,1.5f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-1.6f,0f,1.5f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,1f,2f],translation:[-1.5f,2f,-0.5f]},block_state:{id:glass}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,0.1f,2f],translation:[-1.5f,3f,-0.5f]},block_state:{id:red_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,0.5f,1f],translation:[-1.5f,2f,-1.5f]},block_state:{id:red_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,0.6f,0.5f],translation:[-1.5f,2.5f,-1f]},block_state:{id:red_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,0.6f,0.1f],translation:[-0.5f,1.2f,3.5f]},block_state:{id:deepslate_tiles}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-1.5f,1f,3.5f]},block_state:{id:bamboo_button,properties:{facing:\"south\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[0.5f,1f,3.5f]},block_state:{id:bamboo_button,properties:{facing:\"south\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[0.6f,0.6f,0.6f],translation:[-1.65f,0.2f,-1.3f]},block_state:{id:smooth_stone}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[0.6f,0.6f,0.6f],translation:[-1.65f,0.2f,1.7f]},block_state:{id:smooth_stone}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[0.6f,0.6f,0.6f],translation:[1.05f,0.2f,-1.3f]},block_state:{id:smooth_stone}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[0.6f,0.6f,0.6f],translation:[1.05f,0.2f,1.7f]},block_state:{id:smooth_stone}",
];

const HORSE_BODY = "NoAI:1b,equipment:{saddle:{id:saddle}},attributes:[{id:\"minecraft:movement_speed\",base:0.4},{id:\"minecraft:max_health\",base:60},{id:\"minecraft:jump_strength\",base:0}],active_effects:[{id:invisibility,duration:-1,show_particles:0b}],Silent:1b,DeathLootTable:\"minecraft:empty\"";

// The tank model from Command-Casual's tank.txt: 21 hull and track pieces, plus
// one gun barrel that follows the rider when they are seated. The gun barrel
// carries a 1.5 block upward translation so it sits at the rider's eye height
// when the plain tp command puts it at the rider.
const TANK_PARTS = [
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,1f,3f],translation:[-1.5f,0f,-1.5f]},block_state:{id:green_terracotta}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,1f,5f],translation:[-1.5f,1f,-2.5f]},block_state:{id:green_terracotta}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,2f,4f],translation:[-1.5f,2f,-2.5f]},block_state:{id:green_terracotta}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,5f],translation:[-2.5f,1f,-2.5f]},block_state:{id:polished_deepslate_slab,properties:{type:\"top\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,5f],translation:[1.5f,1f,-2.5f]},block_state:{id:polished_deepslate_slab,properties:{type:\"top\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,5f],translation:[1.5f,0f,-2.5f]},block_state:{id:polished_deepslate_slab,properties:{type:\"bottom\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,5f],translation:[-2.5f,0f,-2.5f]},block_state:{id:polished_deepslate_slab,properties:{type:\"bottom\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[1.5f,0f,2.5f]},block_state:{id:polished_deepslate_stairs,properties:{half:\"top\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-2.5f,0f,2.5f]},block_state:{id:polished_deepslate_stairs,properties:{half:\"top\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-2.5f,1f,2.5f]},block_state:{id:polished_deepslate_stairs}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[1.5f,1f,2.5f]},block_state:{id:polished_deepslate_stairs}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[1.5f,1f,-3.5f]},block_state:{id:polished_deepslate_stairs,properties:{facing:\"south\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-2.5f,1f,-3.5f]},block_state:{id:polished_deepslate_stairs,properties:{facing:\"south\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-2.5f,0f,-3.5f]},block_state:{id:polished_deepslate_stairs,properties:{facing:\"south\",half:\"top\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[1.5f,0f,-3.5f]},block_state:{id:polished_deepslate_stairs,properties:{facing:\"south\",half:\"top\"}}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[1.5f,0.5f,-2.5f]},block_state:{id:chiseled_polished_blackstone}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[1.5f,0.5f,1.5f]},block_state:{id:chiseled_polished_blackstone}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[1.5f,0.5f,-0.5f]},block_state:{id:chiseled_polished_blackstone}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-2.5f,0.5f,-0.5f]},block_state:{id:chiseled_polished_blackstone}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-2.5f,0.5f,-2.5f]},block_state:{id:chiseled_polished_blackstone}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-2.5f,0.5f,1.5f]},block_state:{id:chiseled_polished_blackstone}"
];

const TANK_GUN = "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,6f],translation:[-0.5f,1.5f,-0.5f]},block_state:{id:polished_deepslate}";

const TANK_HORSE_BODY = "NoAI:1b,equipment:{saddle:{id:\"minecraft:saddle\",count:1,components:{\"minecraft:equippable\":{slot:\"saddle\",asset_id:\"empty\"}}}},attributes:[{id:\"minecraft:movement_speed\",base:0.05},{id:\"minecraft:max_health\",base:100},{id:\"minecraft:jump_strength\",base:0},{id:\"minecraft:step_height\",base:2}],active_effects:[{id:invisibility,duration:-1,show_particles:0b}],Silent:1b,DeathLootTable:\"minecraft:empty\"";

// The Mario car is a normal car with a different, red and blue kart body.
const MARIO_PARTS = [
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,1f,5f],translation:[-1.5f,1f,-2.5f]},block_state:{id:red_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[3f,0.5f,5f],translation:[-1.5f,0.5f,-2.5f]},block_state:{id:blue_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-1.7f,0f,-1.7f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[0.7f,0f,-1.7f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[0.7f,0f,1.7f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,1f,1f],translation:[-1.7f,0f,1.7f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[2.4f,1f,1.2f],translation:[-1.2f,1.4f,0.2f]},block_state:{id:blue_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1f,0.4f,1.8f],translation:[-0.5f,2f,-0.9f]},block_state:{id:white_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[0.2f,0.8f,0.2f],translation:[0f,1.6f,-3f]},block_state:{id:yellow_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[1.6f,0.2f,0.8f],translation:[-0.8f,2f,-2.7f]},block_state:{id:red_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[0.3f,0.5f,0.3f],translation:[-1.2f,2.2f,-2.7f]},block_state:{id:black_concrete}",
    "transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],scale:[0.3f,0.5f,0.3f],translation:[0.9f,2.2f,-2.7f]},block_state:{id:black_concrete}"
];

const MARIO_HORSE_BODY = "NoAI:1b,equipment:{saddle:{id:saddle}},attributes:[{id:\"minecraft:movement_speed\",base:0.45},{id:\"minecraft:max_health\",base:60},{id:\"minecraft:jump_strength\",base:0}],active_effects:[{id:invisibility,duration:-1,show_particles:0b}],Silent:1b,DeathLootTable:\"minecraft:empty\"";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const lower = value => String(value || '').trim().toLowerCase();
const number = value => Number(Number(value).toFixed(3));
const TRIPLE = /\[\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*\]/;

function parseTriple(output) {
    const match = TRIPLE.exec(String(output || ''));
    if (!match) return null;
    return { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) };
}

// A safe scoreboard tag that belongs to one player only.
function tagFor(name, uuid = null) {
    let hash = 2166136261;
    for (const char of String(uuid || name || '').toLowerCase()) {
        hash ^= char.codePointAt(0);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `vcar_${(hash >>> 0).toString(36)}`;
}

function displaySummon(tag, body, x, y, z, extraTag = null) {
    const extra = Array.isArray(extraTag) ? extraTag : (extraTag ? [extraTag] : []);
    const tags = [tag, ...extra].map(value => `"${value}"`).join(',');
    return `summon minecraft:block_display ${number(x)} ${number(y)} ${number(z)} {Tags:[${tags}],${body}}`;
}

function horseSummon(tag, x, y, z, yaw = 0, body = HORSE_BODY) {
    return `summon minecraft:horse ${number(x)} ${number(y)} ${number(z)} `
        + `{Tags:["${tag}"],Rotation:[${number(yaw)}f,0f],${body}}`;
}

class Cars {
    constructor({ bot, logger }) {
        this.bot = bot;
        this.log = logger;
        this.players = new Map();
        this.timer = null;
        this.ticks = 0;
        this.watching = false;
    }

    // Every command goes through the core command blocks. Never through chat.
    run(command) {
        const core = this.bot?.core;
        if (!core || core.ready !== true || typeof core.run !== 'function') return false;
        return Boolean(core.run(String(command).replace(/^\/+/, '')));
    }

    // Direct summon commands at the computed spot. No execute. The last body
    // piece carries a second tag so the watch loop can tell a full car from a
    // spawn cut short by the chunk entity limit.
    spawnCommands(tag, lastTag, x, y, z, yaw = 0, record = null) {
        if (record?.kind === 'tank') {
            return [
                horseSummon(tag, x, y, z, yaw, TANK_HORSE_BODY),
                ...TANK_PARTS.map((body, index) => displaySummon(
                    tag, body, x, y, z,
                    [record.bodyTag, ...(index === TANK_PARTS.length - 1 ? [lastTag] : [])]
                )),
                displaySummon(tag, TANK_GUN, x, y, z, record.gunTag)
            ];
        }
        if (record?.kind === 'mario') {
            return [
                horseSummon(tag, x, y, z, yaw, MARIO_HORSE_BODY),
                ...MARIO_PARTS.map((body, index) => displaySummon(
                    tag, body, x, y, z,
                    index === MARIO_PARTS.length - 1 ? lastTag : null
                ))
            ];
        }
        return [
            horseSummon(tag, x, y, z, yaw),
            ...DISPLAY_PARTS.map((body, index) => displaySummon(
                tag, body, x, y, z,
                index === DISPLAY_PARTS.length - 1 ? lastTag : null
            ))
        ];
    }

    // The displays go to the tagged horse, then take only the horse's yaw with
    // pitch 0, so looking up or down does not tilt the car. The rotate form of
    // execute is allowed on the server (it only blocks summon and tp there).
    tickCommands(record) {
        const tag = typeof record === 'string' ? record : record.tag;
        if (typeof record === 'object' && record?.kind === 'tank') {
            const selector = JSON.stringify(record.name);
            return [
                `tp @e[type=minecraft:block_display,tag=${record.bodyTag}] @n[type=minecraft:horse,tag=${tag}]`,
                `execute as @e[type=minecraft:block_display,tag=${record.bodyTag}] rotated as @n[type=minecraft:horse,tag=${tag}] run rotate @s ~ 0`,
                `tp @e[type=minecraft:block_display,tag=${record.gunTag}] @n[type=minecraft:horse,tag=${tag}]`,
                `execute as @e[type=minecraft:block_display,tag=${record.gunTag}] rotated as @n[type=minecraft:horse,tag=${tag}] run rotate @s ~ 0`,
                `tp @e[type=minecraft:block_display,tag=${record.gunTag}] @a[name=${selector},nbt={RootVehicle:{Entity:{id:"minecraft:horse"}}}]`
            ];
        }
        return [
            `tp @e[type=minecraft:block_display,tag=${tag}] @n[type=minecraft:horse,tag=${tag}]`,
            `execute as @e[type=minecraft:block_display,tag=${tag}] rotated as @n[type=minecraft:horse,tag=${tag}] run rotate @s ~ 0`
        ];
    }

    // The tank drives slowly unless the rider is near. Holding left or right
    // stops the horse, the same as the copied tank creation.
    tankSpeedCommands(record) {
        const tag = record.tag;
        const predicate = input => `{entity:"this",predicate:{"minecraft:type_specific/player":{input:{${input}:1b}}},type:"minecraft:entity_properties"}`;
        const target = `@n[type=minecraft:horse,tag=${tag},distance=..1]`;
        return [
            `execute as @a at @s run attribute ${target} minecraft:movement_speed base set 0.05`,
            `execute as @a at @s if predicate ${predicate('left')} run attribute ${target} minecraft:movement_speed base set 0`,
            `execute as @a at @s if predicate ${predicate('right')} run attribute ${target} minecraft:movement_speed base set 0`
        ];
    }

    // Writes are paced by the core; retry a little before giving up.
    async send(command) {
        for (let attempt = 0; attempt < 40; attempt++) {
            if (this.run(command)) return true;
            await sleep(15);
        }
        return false;
    }

    playerEntry(name, uuid = null) {
        const key = lower(uuid || name);
        const online = this.bot?.online;
        if (online?.has?.(key)) return online.get(key);
        for (const [id, entry] of online || []) {
            if (lower(entry?.name || id) === lower(name)) return entry;
        }
        return { name: String(name || '').trim(), uuid: uuid || this.bot?.uuidFor?.(String(name || '').trim()) || null };
    }

    findRecord(name, uuid = null) {
        const entry = this.playerEntry(name, uuid);
        const ids = [uuid, entry?.uuid, entry?.name, name, this.bot?.uuidFor?.(String(name || '').trim())];
        for (const id of ids) {
            if (!id) continue;
            const record = this.players.get(lower(id));
            if (record) return record;
        }
        return null;
    }

    // Reads where the owner stands and summons a full car there.
    async summon(tag, lastTag, name, selector, record = null) {
        const ctx = { bot: this.bot, username: name };
        const address = selector || name;
        const [pos, rot] = await Promise.all([
            playerdata.exactPosition(ctx, address),
            playerdata.rotation(ctx, address)
        ]);
        if (!pos) return { ok: false, error: 'Could not read your position. Try again.' };

        // Three blocks in front of the player, at their own height, so the car
        // is visible and stands on the floor they stand on.
        const yaw = Number.isFinite(rot?.yaw) ? rot.yaw : 0;
        const rad = yaw * Math.PI / 180;
        const x = pos.x - Math.sin(rad) * 3;
        const z = pos.z + Math.cos(rad) * 3;
        const y = pos.y;

        const commands = this.spawnCommands(tag, lastTag, x, y, z, yaw, record);
        for (const command of commands) {
            if (!(await this.send(command))) return { ok: true, pending: true };
        }
        return { ok: true };
    }

    async spawn(name, uuid = null, selector = null, kind = 'car') {
        if (this.bot?.core?.ready !== true) return { ok: false, error: 'The bot is not ready yet.' };
        const entry = this.playerEntry(name, uuid);
        const target = entry?.name || String(name || '').trim();
        if (!target) return { ok: false, error: 'No player name.' };

        // One car per player: a new spawn replaces the old one.
        this.clear(target, uuid);

        const tag = tagFor(target, uuid || entry?.uuid);
        const record = {
            key: lower(uuid || entry?.uuid || target),
            name: target,
            selector: selector || target,
            tag,
            lastTag: `${tag}_last`,
            kind: kind === 'tank' || kind === 'mario' ? kind : 'car',
            busy: false,
            riding: false
        };
        if (record.kind === 'tank') {
            record.bodyTag = `${tag}_body`;
            record.gunTag = `${tag}_gun`;
        }
        // Keep the record before summoning: the server may wipe the new
        // entities at once, and the watch loop has to bring them back.
        this.players.set(record.key, record);
        this.ensureTimer();

        const result = await this.summon(record.tag, record.lastTag, record.name, record.selector, record);
        if (!result.ok) {
            this.clear(target, uuid);
            return result;
        }
        return { ok: true, name: target, tag };
    }

    isOnline(name) {
        const online = this.bot?.online;
        if (!online || online.size === 0) return true;
        const key = lower(name);
        if (online.has?.(key)) return true;
        for (const [id, entry] of online) {
            if (lower(entry?.name || id) === key) return true;
        }
        return false;
    }

    // true: the entity data came back, false: it did not, null: no answer at
    // all yet so nothing should be touched.
    hasData(output) {
        const text = String(output || '').trim();
        if (!text) return null;
        return /entity data:/i.test(text);
    }

    // One Passengers answer tells if the horse exists and if someone rides it.
    // "Found no elements matching Passengers" is a horse with an empty seat;
    // any other failed data answer means the horse was not found.
    horseState(output) {
        const text = String(output || '').trim();
        if (!text) return { exists: null, riding: null };
        if (/entity data:/i.test(text)) {
            return { exists: true, riding: !/\[\s*\]\s*$/.test(text) };
        }
        if (/found no elements|no elements matching|does not have|no data at that path|path/i.test(text)) {
            return { exists: true, riding: false };
        }
        return { exists: false, riding: null };
    }

    // Brings the car back when /de or the entity limits removed it.
    async watch() {
        if (this.watching) return;
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        if (typeof this.bot.core.runTracked !== 'function') return;
        if (this.players.size === 0) return;
        this.watching = true;
        try {
            for (const record of [...this.players.values()]) {
                if (record.busy || !this.isOnline(record.name)) continue;
                const [horseOut, lastOut] = await Promise.all([
                    this.bot.core.runTracked(
                        `data get entity @e[type=minecraft:horse,tag=${record.tag},limit=1] Passengers`,
                        { delay: 80, timeout: 1200 }
                    ),
                    this.bot.core.runTracked(
                        `data get entity @e[type=minecraft:block_display,tag=${record.lastTag},limit=1] UUID`,
                        { delay: 80, timeout: 1200 }
                    )
                ]).catch(() => [null, null]);
                const horse = this.horseState(horseOut);
                const body = this.hasData(lastOut);
                // A missing horse keeps the last riding state, so a rider put
                // off by /de is put back on the new horse after the repair.
                if (horse.exists === true) record.riding = horse.riding;
                if (horse.exists !== false && body !== false) {
                    if (record.kind === 'tank') await this.checkShell(record);
                    continue;
                }

                record.busy = true;
                try {
                    // Remove any half of the old car that is still standing.
                    this.run(`kill @e[type=minecraft:horse,tag=${record.tag}]`);
                    this.run(`kill @e[type=minecraft:block_display,tag=${record.tag}]`);
                    const result = await this.summon(
                        record.tag, record.lastTag, record.name, record.selector, record
                    );
                    if (!result.ok) {
                        this.log?.debug?.(`car repair: ${result.error}`);
                    } else if (record.riding) {
                        // Put the rider back on the new horse after the summon
                        // commands had a moment to run.
                        await sleep(150);
                        const mounted = await this.send(
                            `ride ${record.selector || record.name} mount `
                            + `@e[type=minecraft:horse,tag=${record.tag},limit=1]`
                        );
                        if (!mounted) this.log?.debug?.('car repair: could not remount the rider');
                    }
                } finally {
                    record.busy = false;
                }
            }
        } finally {
            this.watching = false;
        }
    }

    // A trident that lands near the tank becomes a TNT shell that keeps the
    // trident's motion, the same as the copied creation. The trident lookup is
    // done at the tank so the bot does not need to know where the tank stands.
    async checkShell(record) {
        if (record.kind !== 'tank') return false;
        const core = this.bot?.core;
        if (!core || typeof core.runTracked !== 'function') return false;
        const base = `execute at @e[type=minecraft:horse,tag=${record.tag},limit=1] `
            + 'run data get entity @e[type=minecraft:trident,distance=..3,limit=1]';
        const [posOut, motionOut] = await Promise.all([
            core.runTracked(`${base} Pos`, { delay: 80, timeout: 1200 }).catch(() => null),
            core.runTracked(`${base} Motion`, { delay: 80, timeout: 1200 }).catch(() => null)
        ]);
        const pos = parseTriple(posOut);
        if (!pos) return false;
        const motion = parseTriple(motionOut) || { x: 0, y: 0, z: 0 };
        const shell = `${record.tag}_shell`;
        const fired = this.run(
            `summon minecraft:tnt ${number(pos.x)} ${number(pos.y)} ${number(pos.z)} `
            + `{Tags:["${shell}"],Motion:[${number(motion.x)}d,${number(motion.y)}d,${number(motion.z)}d]}`
        );
        if (!fired) return false;
        this.run(
            `execute at @e[type=minecraft:horse,tag=${record.tag},limit=1] `
            + 'run kill @e[type=minecraft:trident,distance=..3,limit=1]'
        );
        return true;
    }

    clear(name, uuid = null) {
        const record = this.findRecord(name, uuid);
        if (!record) return false;
        this.run(`kill @e[type=minecraft:horse,tag=${record.tag}]`);
        this.run(`kill @e[type=minecraft:block_display,tag=${record.tag}]`);
        if (record.kind === 'tank') this.run(`kill @e[type=minecraft:tnt,tag=${record.tag}_shell]`);
        this.players.delete(record.key);
        if (this.players.size === 0) this.stopTimer();
        return true;
    }

    // A player who leaves gives up their car, the same as `car clear`.
    left(name, uuid = null) {
        return this.clear(name, uuid);
    }

    has(name, uuid = null) {
        return Boolean(this.findRecord(name, uuid));
    }

    ensureTimer() {
        if (this.timer) return;
        this.timer = setInterval(() => this.tick(), CAR_TICK_MS);
        this.timer.unref?.();
    }

    stopTimer() {
        if (!this.timer) return;
        clearInterval(this.timer);
        this.timer = null;
    }

    tick() {
        if (this.players.size === 0) {
            this.stopTimer();
            return;
        }
        if (this.bot?.state !== 'ready' || this.bot?.core?.ready !== true) return;
        for (const record of this.players.values()) {
            for (const command of this.tickCommands(record)) this.run(command);
            if (record.kind === 'tank' && this.ticks % 2 === 0) {
                for (const command of this.tankSpeedCommands(record)) this.run(command);
            }
        }
        this.ticks += 1;
        if (this.ticks % CAR_CHECK_EVERY === 0) {
            this.watch().catch(error => this.log?.debug?.(`car watch failed: ${error.message}`));
        }
    }

    destroy() {
        this.stopTimer();
        this.players.clear();
        this.watching = false;
    }
}

module.exports = {
    Cars, tagFor, displaySummon, horseSummon,
    DISPLAY_PARTS, TANK_PARTS, MARIO_PARTS
};
