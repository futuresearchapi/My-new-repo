'use strict';

const { COLOR } = require('../style');

const { serverLabel } = require('../minecraft/address');
const playerdata = require('../playerdata');

module.exports = {
    name: 'whereami',
    aliases: ['location', 'wa'],
    description: 'Show where you are, and which bot and server answer you',
    usage: 'whereami',
    level: 'public',

    async execute(ctx) {
        const bot = ctx.bot;
        // The player's own entity, asked of the server: the bot's own position
        // says nothing about where the player stands.
        const spot = await playerdata.exactPosition(ctx, ctx.self);
        const coords = spot
            ? `${spot.x.toFixed(1)}, ${spot.y.toFixed(1)}, ${spot.z.toFixed(1)}`
            : 'position not known yet';
        const address = serverLabel(bot.server);
        ctx.reply(`${bot.id} (${address}) | ${ctx.username} at ${coords}`);
    }
};
