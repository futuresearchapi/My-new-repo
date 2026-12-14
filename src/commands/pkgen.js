'use strict';

const { COLOR } = require('../style');

// A simple parkour course, ported from HermitBot's ParkourGenPlugin: the player's
// block and the way they face decide the first direction, then jumps step
// forward 2-4 blocks, sideways -2..2, and up or down one, marking every landing
// with pearlescent froglight.
//
// `pkgen progressive` builds the course as the player moves: new jumps appear in
// front of them and old ones are removed behind them. It stops by itself when
// the player is too far from the course, or with `pkgen stop`.
//
// The player's rotation is read with `data get entity <name> Rotation`, the same
// way the reference reads it, and the attempt is retried a few times because a
// command block can miss the first answer right after a refill.

const playerdata = require('../playerdata');
const parkour = require('../parkour');

const GET_POS_ATTEMPTS = 3;
const BLOCK = parkour.BLOCK;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const between = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

module.exports = {
    name: 'pkgen',
    description: 'Generate a simple parkour course',
    usage: 'pkgen <length> | pkgen progressive | pkgen stop',
    level: 'public',

    async execute(ctx) {
        const first = String(ctx.args[0] || '').toLowerCase();

        if (first === 'stop' || first === 'off') {
            if (!parkour.current(ctx)) return ctx.reply('No progressive parkour is running.');
            parkour.stop(ctx);
            return ctx.reply('Stopped the progressive parkour and removed it.');
        }

        if (first === 'progressive' || first === 'prog') {
            if (parkour.current(ctx)) return ctx.reply('Progressive parkour is already running. Use pkgen stop to end it.');
            parkour.start(ctx);
            return ctx.reply('Progressive parkour started. Move forward and I will build ahead of you and remove the blocks behind you. '
                + 'It stops when you get too far from it. Use pkgen stop to end it.');
        }

        const jumps = Number.parseInt(ctx.args[0], 10);
        if (!Number.isFinite(jumps) || jumps < 0 || jumps > 256) {
            return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        }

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

        let x = spot.x;
        let y = spot.y - 1;
        let z = spot.z;

        const dir = parkour.directionFor(rotation.yaw);

        for (let i = 0; i < jumps; i++) {
            ctx.run(`setblock ${x} ${y} ${z} ${BLOCK}`);

            const straightOffset = between(2, 4);
            const sideOffset = between(-2, 2);
            const yOffset = between(-1, 1);

            x += dir.x * straightOffset + dir.z * sideOffset;
            z += dir.z * straightOffset + dir.x * sideOffset;
            y += yOffset;
        }

        return ctx.reply(`Generated ${jumps} parkour jumps`);
    }
};
