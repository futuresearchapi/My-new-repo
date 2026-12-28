'use strict';

const { COLOR } = require('../style');

// A simple parkour course, ported from HermitBot's ParkourGenPlugin: the player's
// block and the way they face decide the first direction, then jumps step
// forward with a little sideways and up/down, marking every landing with
// pearlescent froglight. Offsets are filtered so each gap is sprint-jumpable.
//
// `pkgen <length>` builds a normal course: gold blocks are checkpoints, the last
// block is diamond, and landing on blocks plays a rising note. Falling teleports
// you back to the last checkpoint; stepping on the diamond plays a victory sound
// and removes the course.
//
// `pkgen progressive` builds from the start in the initial direction (not
// following the player around), removes old blocks behind, and clears itself
// when the player gets too far from the course, or with `pkgen stop`.
//
// The player's rotation is read with `data get entity <name> Rotation`, the same
// way the reference reads it, and the attempt is retried a few times because a
// command block can miss the first answer right after a refill.

const playerdata = require('../playerdata');
const parkour = require('../parkour');

const GET_POS_ATTEMPTS = 3;
const BLOCK = parkour.BLOCK;
const CHECKPOINT = parkour.CHECKPOINT;
const FINISH = parkour.FINISH;
const CHECKPOINT_EVERY = parkour.CHECKPOINT_EVERY;
const nextOffset = parkour.nextOffset;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

module.exports = {
    name: 'pkgen',
    description: 'Generate a simple parkour course',
    usage: 'pkgen <length> | pkgen progressive | pkgen stop',
    level: 'public',

    async execute(ctx) {
        const first = String(ctx.args[0] || '').toLowerCase();

        if (first === 'stop' || first === 'off') {
            if (!parkour.current(ctx)) return ctx.reply('No parkour is running.');
            parkour.stop(ctx);
            return ctx.reply('Stopped the parkour and removed it.');
        }

        // Get pose for both modes (need the start direction).
        let spot = null;
        let rotation = null;
        for (let attempt = 0; attempt < GET_POS_ATTEMPTS; attempt++) {
            spot = await playerdata.position(ctx, ctx.self);
            rotation = await playerdata.rotation(ctx, ctx.self);
            if (spot && rotation) break;
            if (typeof ctx.bot?.core?.refill === 'function') ctx.bot.core.refill('pkgen');
            await sleep(500);
            ctx.run('gamerule send_command_feedback true');
        }

        if (!spot || !rotation) return ctx.reply("Couldn't get your position");
        const dir = parkour.directionFor(rotation.yaw);

        if (first === 'progressive' || first === 'prog') {
            if (parkour.current(ctx)) return ctx.reply('Parkour is already running. Use pkgen stop to end it.');
            const session = parkour.start(ctx, { mode: 'progressive', fixedDir: dir });
            const startBlock = { x: spot.x, y: spot.y - 1, z: spot.z };
            session.startBlock = startBlock;
            session.checkpoint = { ...startBlock };
            session.place(startBlock.x, startBlock.y, startBlock.z, CHECKPOINT);
            session.lastAbove = { ...startBlock, type: CHECKPOINT };
            session.visited.add(`${startBlock.x} ${startBlock.y} ${startBlock.z}`);
            session.ensureAhead();
            return ctx.reply('Progressive parkour started. Building from the start in one direction, with gold checkpoints. '
                + 'Step on blocks for rising sounds; fall to teleport back to your checkpoint. '
                + 'It clears when you get too far. Use pkgen stop to end it.');
        }

        const jumps = Number.parseInt(ctx.args[0], 10);
        if (!Number.isFinite(jumps) || jumps < 0 || jumps > 1000) {
            return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        }

        if (parkour.current(ctx)) parkour.stop(ctx);

        // Normal mode: generate the full course, then track it with a session.
        const session = parkour.start(ctx, { mode: 'normal', fixedDir: dir, totalJumps: jumps });

        let x = spot.x;
        let y = spot.y - 1;
        let z = spot.z;

        const startBlock = { x, y, z };
        session.startBlock = startBlock;
        session.checkpoint = { ...startBlock };
        session.place(x, y, z, CHECKPOINT);
        session.lastAbove = { x, y, z, type: CHECKPOINT };
        session.visited.add(`${x} ${y} ${z}`);

        for (let i = 0; i < jumps; i++) {
            const last = i === jumps - 1;
            const { forward, side, up } = nextOffset();
            x += dir.x * forward + dir.z * side;
            z += dir.z * forward + dir.x * side;
            y += up;

            let type = BLOCK;
            if (last) type = FINISH;
            else if ((i + 1) % CHECKPOINT_EVERY === 0) type = CHECKPOINT;
            session.place(x, y, z, type);
        }

        // The core paces writes. Wait until every block of the course has gone
        // out before saying it is done, so the whole course is built.
        await session.flush();

        return ctx.reply(`Generated ${jumps} parkour jumps. Gold = checkpoint, diamond = finish. `
            + `Step on blocks for rising sounds; fall to teleport back to checkpoint. Use pkgen stop to remove.`);
    }
};
