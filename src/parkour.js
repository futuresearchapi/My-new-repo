'use strict';

// Progressive parkour: the course grows in front of the player and the blocks
// behind them are removed. When the player is too far from every remaining
// block, the whole course is removed and the mode stops.
//
// Blocks are placed one below the player's feet, like the plain `pkgen`: the
// player stands on the froglight. The player's position and yaw are read from
// the server every tick, and the player stays in control: nothing is teleported.

const playerdata = require('./playerdata');

const BLOCK = 'minecraft:pearlescent_froglight';
const AIR = 'air';

const TICK_MS = 1000;
const AHEAD = 10;              // keep jumps this far in front of the player
const REMOVE_BEHIND = 14;      // a block farther than this from the player goes
const MAX_BLOCKS = 16;         // blocks kept in the world at one time
const KEEP_NEAR_PLAYER = 4;    // never remove a block this close
const FAR_AWAY = 32;           // farther than this from every block is "too far"
const FAR_AWAY_TICKS = 2;      // ticks in a row before the course is removed
const GET_POS_ATTEMPTS = 3;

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

class ProgressiveParkour {
    constructor(ctx) {
        this.ctx = ctx;
        this.blocks = [];
        this.keys = new Set();
        this.active = true;
        this.misses = 0;
        this.farTicks = 0;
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
            await sleep(TICK_MS);
        }
    }

    // The player's block position and yaw, retried a few times: the core can
    // miss the first answer right after it starts.
    async pose() {
        for (let attempt = 0; attempt < GET_POS_ATTEMPTS; attempt++) {
            const spot = await playerdata.position(this.ctx, this.ctx.self);
            const look = await playerdata.rotation(this.ctx, this.ctx.self);
            if (spot && look) return { spot, yaw: Number(look.yaw) || 0 };
            if (typeof this.ctx.bot?.core?.refill === 'function') this.ctx.bot.core.refill('pkgen');
            await sleep(400);
        }
        return null;
    }

    place(x, y, z) {
        const key = `${x} ${y} ${z}`;
        if (this.keys.has(key)) return;
        this.keys.add(key);
        this.blocks.push({ x, y, z });
        this.ctx.run(`setblock ${x} ${y} ${z} ${BLOCK}`);
    }

    remove(block) {
        this.keys.delete(`${block.x} ${block.y} ${block.z}`);
        this.ctx.run(`setblock ${block.x} ${block.y} ${block.z} ${AIR}`);
    }

    // One more jump from the last block, in the direction the player faces now.
    grow(yaw) {
        const last = this.blocks[this.blocks.length - 1];
        if (!last) return;
        const dir = directionFor(yaw);
        const forward = between(2, 4);
        const side = between(-2, 2);
        const up = between(-1, 1);

        this.place(
            last.x + dir.x * forward + dir.z * side,
            last.y + up,
            last.z + dir.z * forward + dir.x * side
        );
    }

    // Blocks left behind are removed: the course stays around the player, not
    // along the whole way they came. A block the player stands on stays, and so
    // does every block within reach of the last jump.
    trim(spot) {
        const kept = [];
        for (const block of this.blocks) {
            if (horizontal(block, spot) > REMOVE_BEHIND) {
                this.remove(block);
                continue;
            }
            kept.push(block);
        }
        this.blocks = kept;

        while (this.blocks.length > MAX_BLOCKS) {
            const first = this.blocks[0];
            if (horizontal(first, spot) <= KEEP_NEAR_PLAYER) break;
            this.blocks.shift();
            this.remove(first);
        }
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

        const { spot, yaw } = pose;
        if (!this.blocks.length) this.place(spot.x, spot.y - 1, spot.z);

        // "Too far" is measured from the nearest block, not from the start, so
        // a long course does not count as far away.
        const near = this.blocks.some(block => horizontal(block, spot) <= FAR_AWAY);
        if (near) {
            this.farTicks = 0;
        } else if (++this.farTicks >= FAR_AWAY_TICKS) {
            this.finish('You went too far from the parkour, so I removed it.');
            return;
        }

        for (let step = 0; step < 3; step++) {
            const last = this.blocks[this.blocks.length - 1];
            if (!last || horizontal(last, spot) >= AHEAD) break;
            this.grow(yaw);
        }

        this.trim(spot);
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

function start(ctx) {
    stop(ctx);
    const session = new ProgressiveParkour(ctx);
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

module.exports = { ProgressiveParkour, directionFor, start, current, stop, BLOCK };
