'use strict';

// A simple parkour course, ported from HermitBot's ParkourGenPlugin: the player's
// block and the way they face decide the first direction, then jumps step
// forward 2-4 blocks, sideways -2..2, and up or down one, marking every landing
// with pearlescent froglight.
//
// The player's rotation is read with `data get entity <name> Rotation`, the same
// way the reference reads it, and the attempt is retried a few times because a
// command block can miss the first answer right after a refill.

const playerdata = require('../playerdata');

const GET_POS_ATTEMPTS = 3;
const BLOCK = 'minecraft:pearlescent_froglight';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const between = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

module.exports = {
    name: 'pkgen',
    description: 'Generate a simple parkour course',
    usage: 'pkgen <length>',
    level: 'public',

    async execute(ctx) {
        const jumps = Number.parseInt(ctx.args[0], 10);
        if (!Number.isFinite(jumps) || jumps < 0 || jumps > 256) {
            return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        }

        let spot = null;
        let rotation = null;
        for (let attempt = 0; attempt < GET_POS_ATTEMPTS; attempt++) {
            spot = await playerdata.position(ctx, ctx.username);
            rotation = await playerdata.rotation(ctx, ctx.username);
            if (spot && rotation) break;
            if (typeof ctx.bot?.core?.refill === 'function') ctx.bot.core.refill('pkgen');
            await sleep(500);
            ctx.run('gamerule send_command_feedback true');
        }

        if (!spot || !rotation) return ctx.reply("Couldn't get your position");

        let x = spot.x;
        let y = spot.y - 1;
        let z = spot.z;

        // NORTH = negative Z, EAST = positive X, SOUTH = positive Z,
        // WEST = negative X. `==` everywhere in the reference because edge cases
        // do not matter.
        const yaw = rotation.yaw;
        let xMultiplier;
        let zMultiplier;
        if (yaw >= 135 || yaw <= -135) {
            xMultiplier = 0;
            zMultiplier = -1;
        } else if (yaw >= -135 && yaw <= -45) {
            xMultiplier = 1;
            zMultiplier = 0;
        } else if (yaw >= -45 && yaw <= 45) {
            xMultiplier = 0;
            zMultiplier = 1;
        } else {
            xMultiplier = -1;
            zMultiplier = 0;
        }

        for (let i = 0; i < jumps; i++) {
            ctx.run(`setblock ${x} ${y} ${z} ${BLOCK}`);

            const straightOffset = between(2, 4);
            const sideOffset = between(-2, 2);
            const yOffset = between(-1, 1);

            x += xMultiplier * straightOffset;
            z += zMultiplier * straightOffset;

            x += zMultiplier * sideOffset;
            z += xMultiplier * sideOffset;

            y += yOffset;
        }

        return ctx.reply(`Generated ${jumps} parkour jumps`);
    }
};
