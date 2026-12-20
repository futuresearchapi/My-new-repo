'use strict';

// The drivable car, ported from Command-Casual's One-Command-Creations:
// https://github.com/Command-Casual/One-Command-Creations/blob/main/car.txt
//
// The copied creation uses falling command blocks and repeating command blocks,
// which do not survive on a server that clears command blocks after they run.
// The port keeps the same car shape and controls, and runs them through the bot
// core blocks instead:
// - the 17 block displays and the invisible horse are summoned once at the
//   player who asked, each tagged for that player;
// - a timer moves the displays to the horse and sets the horse's speed from
//   the left and right keys, the way the repeating block pair did;
// - `car clear` or a player leaving kills that player's car and stops its loop.

const CAR_TICK_MS = 100;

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

const lower = value => String(value || '').trim().toLowerCase();

// A safe scoreboard tag that belongs to one player only.
function tagFor(name, uuid = null) {
    let hash = 2166136261;
    for (const char of String(uuid || name || '').toLowerCase()) {
        hash ^= char.codePointAt(0);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `vcar_${(hash >>> 0).toString(36)}`;
}

function displaySummon(tag, body) {
    return `summon minecraft:block_display ~ ~ ~ {Tags:["${tag}"],${body}}`;
}

function horseSummon(tag) {
    return `summon minecraft:horse ~ ~ ~ {Tags:["${tag}"],${HORSE_BODY}}`;
}

class Cars {
    constructor({ bot, logger }) {
        this.bot = bot;
        this.log = logger;
        this.players = new Map();
        this.timer = null;
    }

    // Every command goes through the core command blocks. Never through chat.
    run(command) {
        const core = this.bot?.core;
        if (!core || core.ready !== true || typeof core.run !== 'function') return false;
        return Boolean(core.run(String(command).replace(/^\/+/, '')));
    }

    // The base spot: three blocks in front of the player at their own height,
    // so the car is visible and stands on the player's floor.
    base(selector) {
        return `execute at ${selector} rotated ~ 0 positioned ^ ^ ^3 run `;
    }

    spawnCommands(selector, tag) {
        const base = this.base(selector);
        return [
            base + horseSummon(tag),
            ...DISPLAY_PARTS.map(body => base + displaySummon(tag, body))
        ];
    }

    tickCommands(tag) {
        return [
            `execute as @e[type=minecraft:block_display,tag=${tag}] at @s run tp @s @n[type=minecraft:horse,tag=${tag}]`,
            `execute as @e[type=minecraft:block_display,tag=${tag}] rotated as @n[type=minecraft:horse,tag=${tag}] run rotate @s ~ 0`,
            `execute as @a at @s run attribute @n[type=minecraft:horse,tag=${tag},distance=..1] minecraft:movement_speed base set 0.4`,
            `execute as @a at @s if predicate {entity:"this",predicate:{"minecraft:type_specific/player":{input:{left:1b}}},type:"minecraft:entity_properties"} run attribute @n[type=minecraft:horse,tag=${tag},distance=..1] minecraft:movement_speed base set 0`,
            `execute as @a at @s if predicate {entity:"this",predicate:{"minecraft:type_specific/player":{input:{right:1b}}},type:"minecraft:entity_properties"} run attribute @n[type=minecraft:horse,tag=${tag},distance=..1] minecraft:movement_speed base set 0`
        ];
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

    spawn(name, uuid = null, selector = null) {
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
            tag
        };
        const address = selector || target;
        const commands = this.spawnCommands(address, tag);
        let ok = true;
        for (const command of commands) {
            if (!this.run(command)) ok = false;
        }
        if (!ok) {
            this.run(`kill @e[type=minecraft:horse,tag=${tag}]`);
            this.run(`kill @e[type=minecraft:block_display,tag=${tag}]`);
            return { ok: false, error: 'The car could not be spawned; the core is not ready.' };
        }
        this.players.set(record.key, record);
        this.ensureTimer();
        return { ok: true, name: target, tag };
    }

    clear(name, uuid = null) {
        const record = this.findRecord(name, uuid);
        if (!record) return false;
        this.run(`kill @e[type=minecraft:horse,tag=${record.tag}]`);
        this.run(`kill @e[type=minecraft:block_display,tag=${record.tag}]`);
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
            for (const command of this.tickCommands(record.tag)) this.run(command);
        }
    }

    destroy() {
        this.stopTimer();
        this.players.clear();
    }
}

module.exports = { Cars, tagFor, displaySummon, horseSummon };
