'use strict';

// Parkour courses: normal (static) and progressive (grows ahead from the start).
//
// Both modes track the player's position: landing on a block plays a note that
// rises with every jump, checkpoints (gold) save progress, falling teleports
// back to the last checkpoint, and the diamond end block of a normal course
// plays a victory sound and clears the course.
//
// Progressive mode picks its direction once from the player's starting yaw and
// builds from the start block in that direction (it does not turn to follow the
// player around). Old blocks behind are removed, and the course clears itself
// when the player gets too far away.

const playerdata = require('./playerdata');

const BLOCK = 'minecraft:blue_terracotta';
const CHECKPOINT = 'minecraft:gold_block';
const FINISH = 'minecraft:diamond_block';
const AIR = 'air';

const TICK_MS = 50;              // one game tick after a new block is stood on
const IDLE_TICK_MS = 3000;     // slow tracking when no new block was touched
const TOUCH_WINDOW_MS = 5000;  // fast tracking lasts this long after a new touch
const WRITE_RETRY_MS = 25;     // wait before retrying a command the core paced
const AHEAD = 10;              // keep this many jumps past the furthest reached
const KEEP_BEHIND = 4;         // keep this many jumps behind the player on the course
const MAX_BLOCKS = 24;         // blocks kept in the world at one time
const FAR_AWAY = 32;           // farther than this from every block is "too far"
const FAR_AWAY_TICKS = 2;      // ticks in a row before the course is removed
const GET_POS_ATTEMPTS = 3;
const CHECKPOINT_EVERY = 5;    // a checkpoint every N jumps

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const between = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const horizontal = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

// The way a yaw points on the x/z plane. 0 is south (+z), 90 is west (-x),
// 180 is north (-z) and 270 is east (+x).
function directionFor(yaw) {
    const value = ((Number(yaw) || 0) % 360 + 360) % 360;
    if (value >= 135 && value <= 225) return { x: 0, z: -1 };
    if (value >= 225 && value <= 315) return { x: 1, z: 0 };
    if (value >= 315 || value <= 45) return { x: 0, z: 1 };
    return { x: -1, z: 0 };
}

function keyOf(x, y, z) {
    return `${x} ${y} ${z}`;
}

function sameSpot(a, b) {
    return !!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z;
}

function selectorOf(ctx) {
    return playerdata.selectorFor(ctx, ctx.self);
}

// Whether a (forward, side, up) gap is makeable with a normal sprint jump on
// 1x1 blocks. The old pkgen rolled these independently (2-4 / -2..2 / -1..1),
// which produced gaps that needed a frame-perfect jump. Keep every jump well
// inside the sprint reach so a normal jump clears it.
function isReachable(forward, side, up) {
    const absSide = Math.abs(side);
    if (forward < 2 || forward > 3) return false;
    if (absSide > 1) return false;
    // A straight 3-block gap is easy on the flat and with a drop. Climbing it
    // needs the full sprint timing, so never ask for that.
    if (forward === 3) return up <= 0 && absSide === 0;
    // Climbing a 2-block gap is fine straight; a side step while climbing is
    // the awkward edge, so keep climbs straight.
    if (up === 1) return absSide === 0;
    // A flat or dropping 2-block gap allows one block of strafe.
    return true;
}

function nextOffset() {
    for (let tries = 0; tries < 24; tries++) {
        const forward = between(2, 3);
        const side = between(-1, 1);
        const up = between(-1, 1);
        if (!isReachable(forward, side, up)) continue;
        return { forward, side, up };
    }
    return { forward: 2, side: 0, up: 0 };
}

class ParkourSession {
    constructor(ctx, { mode = 'progressive', fixedDir = null, totalJumps = 0 } = {}) {
        this.ctx = ctx;
        this.mode = mode; // 'progressive' | 'normal'
        this.fixedDir = fixedDir;
        this.totalJumps = totalJumps;
        this.blocks = [];      // {x,y,z,type}, in generation order
        this.keys = new Map(); // key -> block
        this.active = true;
        this.misses = 0;
        this.farTicks = 0;
        this.score = 0;        // rising sound pitch step
        this.checkpointScore = 0;
        this.visited = new Set();
        this.checkpoint = null; // {x,y,z}
        this.startBlock = null;
        this.lastAbove = null;  // last block the player was standing on
        this.progressIndex = 0; // furthest course index the player has reached
        this.jumpIndex = 0;     // how many jumps generated (checkpoint spacing)
        this.queue = [];        // commands the core refused, retried in order
        this.pumping = null;
        this.lastTouchAt = Date.now(); // fast tracking until the window runs out
    }

    // Fast tracking for 5 seconds after a new course block is stood on, then
    // slow tracking every 3 seconds until another new block is touched.
    tickDelay() {
        return Date.now() - this.lastTouchAt < TOUCH_WINDOW_MS ? TICK_MS : IDLE_TICK_MS;
    }

    async run() {
        while (this.active) {
            try {
                await this.tick();
            } catch {
                this.misses++;
                if (this.misses >= GET_POS_ATTEMPTS) {
                    this.finish('I lost your position, so I removed the parkour.');
                }
            }
            if (!this.active) break;
            await sleep(this.tickDelay());
        }
    }

    // The entity the client is tracking for the player. Its position is kept
    // from the server's own movement packets, so reading it has no command
    // round trip and no lag.
    trackedEntity() {
        const entities = this.ctx.bot?.entities;
        if (!entities || typeof entities.byUuid !== 'function') return null;
        const bot = this.ctx.bot;
        let uuid = String(this.ctx.uuid || '').trim();
        if (!uuid) {
            const online = typeof bot.onlinePlayer === 'function'
                ? bot.onlinePlayer(this.ctx.username)
                : bot.online?.get?.(String(this.ctx.username || '').toLowerCase());
            uuid = String(online?.uuid || bot.uuidFor?.(this.ctx.username) || '').trim();
        }
        const entity = uuid ? entities.byUuid(uuid) : null;
        if (!entity || ![entity.x, entity.y, entity.z].every(Number.isFinite)) return null;
        return entity;
    }

    // The player's block position and yaw. The tracked entity is the live
    // answer; the command read is only the fallback when no entity is tracked.
    async pose() {
        const entity = this.trackedEntity();
        if (entity) {
            return {
                spot: { x: Math.floor(entity.x), y: Math.floor(entity.y), z: Math.floor(entity.z) },
                yaw: Number(entity.yaw) || 0
            };
        }
        for (let attempt = 0; attempt < GET_POS_ATTEMPTS; attempt++) {
            const spot = await playerdata.position(this.ctx, this.ctx.self);
            const look = await playerdata.rotation(this.ctx, this.ctx.self);
            if (spot && look) return { spot, yaw: Number(look.yaw) || 0 };
            if (typeof this.ctx.bot?.core?.refill === 'function') this.ctx.bot.core.refill('pkgen');
            await sleep(400);
        }
        return null;
    }

    // Sends a command at once. The core paces writes, so when it refuses one
    // the command waits in the queue and is retried shortly instead of being
    // lost. Sounds and teleports go to the front so they stay on time.
    dispatch(command, { front = false } = {}) {
        if (this.ctx.run(command)) return true;
        if (front) this.queue.unshift(command);
        else this.queue.push(command);
        this.startPump();
        return false;
    }

    startPump() {
        if (this.pumping) return this.pumping;
        // Start on the next microtask so `this.pumping` is set before the loop
        // can finish and clear it again.
        this.pumping = Promise.resolve().then(async () => {
            try {
                while (this.queue.length) {
                    if (this.ctx.run(this.queue[0])) {
                        this.queue.shift();
                        continue;
                    }
                    await sleep(WRITE_RETRY_MS);
                }
            } finally {
                this.pumping = null;
            }
        });
        return this.pumping;
    }

    // Waits until every queued command has gone out.
    async flush() {
        while (this.queue.length || this.pumping) {
            if (this.pumping) await this.pumping;
            else await this.startPump();
        }
    }

    place(x, y, z, type = BLOCK) {
        const key = keyOf(x, y, z);
        if (this.keys.has(key)) return this.keys.get(key);
        const block = { x, y, z, type };
        this.keys.set(key, block);
        this.blocks.push(block);
        this.dispatch(`setblock ${x} ${y} ${z} ${type}`);
        return block;
    }

    remove(block) {
        this.keys.delete(keyOf(block.x, block.y, block.z));
        this.dispatch(`setblock ${block.x} ${block.y} ${block.z} ${AIR}`);
    }

    sound(sound, volume = 1, pitch = 1) {
        const target = selectorOf(this.ctx);
        this.dispatch(`execute at ${target} run playsound ${sound} master ${target} ~ ~ ~ ${volume} ${pitch}`, { front: true });
    }

    blockTypeForNext() {
        this.jumpIndex++;
        if (this.mode === 'normal' && this.jumpIndex >= this.totalJumps) return FINISH;
        if (this.jumpIndex % CHECKPOINT_EVERY === 0) return CHECKPOINT;
        return BLOCK;
    }

    indexOfBlock(block) {
        if (!block) return -1;
        return this.blocks.findIndex(entry => sameSpot(entry, block));
    }

    // One more jump from the last block, in the fixed start direction.
    // Progressive courses never turn with the player: only the start yaw counts.
    grow() {
        const last = this.blocks[this.blocks.length - 1];
        if (!last) return null;
        const dir = this.fixedDir || { x: 0, z: 1 };
        const { forward, side, up } = nextOffset();
        const x = last.x + dir.x * forward + dir.z * side;
        const y = last.y + up;
        const z = last.z + dir.z * forward + dir.x * side;
        const type = this.blockTypeForNext();
        return this.place(x, y, z, type);
    }

    // Grow from the course tip until enough jumps sit past the furthest reached
    // block. Distance to the living player is ignored on purpose: walking off
    // sideways must not bend or extend the path.
    ensureAhead() {
        for (let step = 0; step < AHEAD + 2; step++) {
            if (this.blocks.length - 1 - this.progressIndex >= AHEAD) break;
            const before = this.blocks.length;
            this.grow();
            if (this.blocks.length === before) break;
        }
    }

    // Recompute how far along the remaining course the player has reached.
    syncProgress() {
        const index = this.indexOfBlock(this.lastAbove);
        this.progressIndex = index >= 0 ? index : 0;
    }

    // Drop blocks that are far behind the player along the course order. The
    // current checkpoint stays so a fall can still teleport back to it.
    trim() {
        this.syncProgress();
        let dropBefore = Math.max(0, this.progressIndex - KEEP_BEHIND);
        while (dropBefore > 0 && this.blocks.length > 0) {
            const first = this.blocks[0];
            if (sameSpot(first, this.checkpoint)) break;
            this.blocks.shift();
            this.remove(first);
            dropBefore--;
        }

        while (this.blocks.length > MAX_BLOCKS) {
            const first = this.blocks[0];
            if (sameSpot(first, this.checkpoint)) break;
            this.blocks.shift();
            this.remove(first);
        }
        this.syncProgress();
    }

    standingOn(spot) {
        // The block the player is standing on is one below their feet.
        return this.keys.get(keyOf(spot.x, spot.y - 1, spot.z)) || null;
    }

    pitchFor(score) {
        // Minecraft caps playsound pitch at 2.0.
        return Math.min(2.0, 0.5 + score * 0.05);
    }

    onLand(block) {
        const id = keyOf(block.x, block.y, block.z);
        const index = this.indexOfBlock(block);
        if (index >= 0) this.progressIndex = Math.max(this.progressIndex, index);
        this.lastAbove = block;
        if (this.visited.has(id)) return;
        this.visited.add(id);
        this.lastTouchAt = Date.now();
        this.score++;

        if (block.type === CHECKPOINT) {
            this.checkpoint = { x: block.x, y: block.y, z: block.z };
            this.checkpointScore = this.score;
            this.sound('minecraft:block.note_block.bell', 1, this.pitchFor(this.score));
            this.ctx.reply(`Checkpoint! (${this.score})`);
            return;
        }

        if (block.type === FINISH) {
            this.sound('minecraft:entity.player.levelup', 1, 1);
            this.sound('minecraft:ui.toast.challenge_complete', 1, 1);
            this.finish('Parkour complete! Nice job.');
            return;
        }

        this.sound('minecraft:block.note_block.pling', 1, this.pitchFor(this.score));
    }

    isFallen(spot) {
        const ref = this.checkpoint || this.startBlock;
        if (ref && spot.y <= ref.y - 3) return true;
        if (this.lastAbove && spot.y <= this.lastAbove.y - 4) return true;
        return false;
    }

    teleportToCheckpoint() {
        const cp = this.checkpoint || this.startBlock;
        if (!cp) return;
        const target = selectorOf(this.ctx);
        this.dispatch(`tp ${target} ${cp.x + 0.5} ${cp.y + 1} ${cp.z + 0.5}`, { front: true });
        // Let the player replay the blocks from this checkpoint with rising sounds.
        const keep = keyOf(cp.x, cp.y, cp.z);
        for (const key of [...this.visited]) {
            if (key !== keep) this.visited.delete(key);
        }
        this.visited.delete(keep);
        this.score = this.checkpointScore;
        this.lastAbove = this.keys.get(keep) || null;
        const index = this.indexOfBlock(cp);
        if (index >= 0) this.progressIndex = index;
    }

    async tick() {
        const pose = await this.pose();
        if (!pose) {
            this.misses++;
            if (this.misses >= GET_POS_ATTEMPTS) {
                this.finish('I lost your position, so I removed the parkour.');
            }
            return;
        }
        this.misses = 0;

        const { spot } = pose;
        if (!this.blocks.length) {
            this.startBlock = { x: spot.x, y: spot.y - 1, z: spot.z };
            this.place(this.startBlock.x, this.startBlock.y, this.startBlock.z, CHECKPOINT);
            this.checkpoint = { ...this.startBlock };
            this.lastAbove = this.keys.get(keyOf(this.startBlock.x, this.startBlock.y, this.startBlock.z));
        }

        // Falling is handled before "too far": otherwise a fall that respawns
        // the player away from the course would clear instead of teleporting.
        if (this.isFallen(spot)) {
            this.sound('minecraft:entity.player.hurt', 1, 0.8);
            this.teleportToCheckpoint();
            return;
        }

        if (this.mode === 'progressive') {
            const near = this.blocks.some(block => horizontal(block, spot) <= FAR_AWAY);
            if (near) {
                this.farTicks = 0;
            } else if (++this.farTicks >= FAR_AWAY_TICKS) {
                this.finish('You went too far from the parkour, so I removed it.');
                return;
            }
        }

        const landed = this.standingOn(spot);
        if (landed) {
            this.onLand(landed);
            if (!this.active) return;
        }

        if (this.mode === 'progressive') {
            this.ensureAhead();
            this.trim();
        }
    }

    clear() {
        for (const block of this.blocks) this.remove(block);
        this.blocks = [];
        this.keys.clear();
    }

    finish(message) {
        if (!this.active) return;
        this.active = false;
        sessions.delete(this.ctx.bot);
        this.clear();
        if (message) this.ctx.reply(message);
    }

    // A stop from the player cleans up right away.
    stop() {
        this.finish(null);
    }
}

// One course per bot at a time: two timers would place blocks on each other.
const sessions = new WeakMap();

function start(ctx, options = {}) {
    stop(ctx);
    const session = new ParkourSession(ctx, options);
    sessions.set(ctx.bot, session);
    Promise.resolve().then(() => session.run());
    return session;
}

function current(ctx) {
    return sessions.get(ctx.bot) || null;
}

function stop(ctx) {
    const session = sessions.get(ctx.bot);
    if (session) session.stop();
    sessions.delete(ctx.bot);
}

module.exports = {
    ParkourSession, ProgressiveParkour: ParkourSession, directionFor, nextOffset, isReachable,
    start, current, stop, BLOCK, CHECKPOINT, FINISH, CHECKPOINT_EVERY,
    TICK_MS, IDLE_TICK_MS, TOUCH_WINDOW_MS
};
