'use strict';

// Sit on an invisible interaction entity, the way plobot's sit plugin does it:
// summon the entity where the player stands, then make them ride it. `sit stop`
// dismounts and removes the mount again.
//
// The entity is tagged per player, so two people sitting at once do not fight
// over the same mount.

const NAME = /^[A-Za-z0-9_]{1,16}$/;

module.exports = {
    name: 'sit',
    description: 'Sit on an invisible interaction entity (sit stop to get up)',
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
        const tag = `vbot_sit_${target.toLowerCase()}`;

        if (stop) {
            ctx.run(`ride ${target} dismount`);
            ctx.run(`execute at ${target} run kill @e[type=minecraft:interaction,tag=${tag},limit=1,sort=nearest]`);
            return ctx.reply(`${target} is up.`);
        }

        ctx.run(`execute at ${target} run summon minecraft:interaction ~ ~ ~ {Tags:["${tag}"],width:0.0f,height:0.0f}`);
        ctx.run(`execute at ${target} run ride ${target} mount @e[type=minecraft:interaction,tag=${tag},limit=1,sort=nearest]`);
        return ctx.reply(`${target} sits.`);
    }
};
