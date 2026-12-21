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
const CAR_CHECK_EVERY = 5;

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

const HORSE_BODY = "NoAI:1b,Invulnerable:1b,equipment:{saddle:{id:saddle}},attributes:[{id:\"minecraft:movement_speed\",base:0.4},{id:\"minecraft:max_health\",base:60},{id:\"minecraft:jump_strength\",base:0}],active_effects:[{id:invisibility,duration:-1,show_particles:0b}],Silent:1b,DeathLootTable:\"minecraft:empty\"";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const lower = value => String(value || '').trim().toLowerCase();
const number = value => Number(Number(value).toFixed(3));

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
    const tags = extraTag ? `"${tag}","${extraTag}"` : `"${tag}"`;
    return `summon minecraft:block_display ${number(x)} ${number(y)} ${number(z)} {Tags:[${tags}],${body}}`;
}

function horseSummon(tag, x, y, z, yaw = 0) {
    return `summon minecraft:horse ${number(x)} ${number(y)} ${number(z)} `
        + `{Tags:["${tag}"],Rotation:[${number(yaw)}f,0f],${HORSE_BODY}}`;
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
    spawnCommands(tag, lastTag, x, y, z, yaw = 0) {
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
    tickCommands(tag) {
        return [
            `tp @e[type=minecraft:block_display,tag=${tag}] @n[type=minecraft:horse,tag=${tag}]`,
            `execute as @e[type=minecraft:block_display,tag=${tag}] rotated as @n[type=minecraft:horse,tag=${tag}] run rotate @s ~ 0`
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
    async summon(tag, lastTag, name, selector) {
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

        const commands = this.spawnCommands(tag, lastTag, x, y, z, yaw);
        for (const command of commands) {
            if (!(await this.send(command))) return { ok: true, pending: true };
        }
        return { ok: true };
    }

    async spawn(name, uuid = null, selector = null) {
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
            busy: false,
            riding: false
        };
        // Keep the record before summoning: the server may wipe the new
        // entities at once, and the watch loop has to bring them back.
        this.players.set(record.key, record);
        this.ensureTimer();

        const result = await this.summon(record.tag, record.lastTag, record.name, record.selector);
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

    // true: the entity answered, false: the server said it is gone, null: no
    // clear answer yet so nothing should be touched.
    answered(output) {
        const text = String(output || '').trim();
        if (!text) return null;
        if (/no entity|no player|not found|error/i.test(text)) return false;
        return true;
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
                const horse = this.answered(horseOut);
                const body = this.answered(lastOut);
                // One query tells both that the horse is there and whether
                // someone rides it. A missing horse keeps the last state.
                if (horse === true) {
                    record.riding = !/\[\s*\]\s*$/.test(String(horseOut || '').trim());
                }
                if (horse !== false && body !== false) continue;

                record.busy = true;
                try {
                    // Remove any half of the old car that is still standing.
                    this.run(`kill @e[type=minecraft:horse,tag=${record.tag}]`);
                    this.run(`kill @e[type=minecraft:block_display,tag=${record.tag}]`);
                    const result = await this.summon(
                        record.tag, record.lastTag, record.name, record.selector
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

module.exports = { Cars, tagFor, displaySummon, horseSummon };
