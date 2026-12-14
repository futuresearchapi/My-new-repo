'use strict';

const { COLOR } = require('../style');

// Sit on an invisible armor stand, the way plobot's sit plugin does it: summon
// the stand where the player stands, then make them ride it. `sit stop` gets
// the player up and removes the stand again.
//
// The tag is the player's name and `_sit`, so two players sitting at once each
// get their own stand and a dismount removes only that player's stand.

const NAME = /^[A-Za-z0-9_]{1,16}$/;

module.exports = {
    name: 'sit',
    description: 'Sit on an invisible armor stand (sit stop to get up)',
    usage: 'sit [player|stop]',
    level: 'public',

    async execute(ctx) {
        const asked = String(ctx.args[0] || '').trim();
        const stop = asked.toLowerCase() === 'stop';
        const rawTarget = stop
            ? String(ctx.args[1] || ctx.username || '').trim()
            : (asked || ctx.username || '');
        const target = typeof ctx.resolveName === 'function' ? await ctx.resolveName(rawTarget) : rawTarget;

        if (!NAME.test(target)) return ctx.reply('That is not a Minecraft name.');
        const tag = `${target.toLowerCase()}_sit`;

        if (stop) {
            ctx.run(`ride ${target} dismount`);
            ctx.run(`execute at ${target} run kill @e[type=minecraft:armor_stand,tag=${tag},limit=1,sort=nearest]`);
            return ctx.reply(`${target} is up.`);
        }

        ctx.run(`execute at ${target} run summon minecraft:armor_stand ~ ~-2 ~ {NoGravity:1b,Invisible:1b,Tags:["${tag}"]}`);
        ctx.run(`ride ${target} mount @e[type=minecraft:armor_stand,tag=${tag},limit=1]`);
        return ctx.reply(`${target} sits.`);
    }
};
