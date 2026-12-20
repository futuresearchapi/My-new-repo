'use strict';

const tellraw = require('../minecraft/tellraw');
const playerdata = require('../playerdata');

// Sit on an invisible interaction entity. The entity is tagged `vsit_<name>`
// for the player who sits, so two players sitting at once each keep their own
// seat. The bot reads the player's position first and summons the interaction
// with a plain summon command: the server cancels `execute ... run summon`.
//
// The player is selected the same way tellraw selects a player (by uuid when
// the server supports it), so a nick or a rename still mounts the right player.

const NAME = /^[A-Za-z0-9_]{1,16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const clean = value => String(value || '').trim();
const lower = value => clean(value).toLowerCase();
const number = value => Number(Number(value).toFixed(3));

module.exports = {
    name: 'sit',
    description: 'Sit on an invisible seat (sit stop to get up)',
    usage: 'sit [player|stop]',
    level: 'public',

    async execute(ctx) {
        const asked = clean(ctx.args?.[0]);
        const stop = asked.toLowerCase() === 'stop';
        const rawTarget = stop
            ? clean(ctx.args?.[1] || ctx.username)
            : (asked || clean(ctx.username));
        const target = typeof ctx.resolveName === 'function'
            ? await ctx.resolveName(rawTarget)
            : rawTarget;

        if (!NAME.test(target)) return ctx.reply('That is not a Minecraft name.');

        const version = ctx.bot?.client?.version || ctx.client?.version || null;
        const self = lower(target) === lower(ctx.username);
        const targetUuid = self && UUID.test(String(ctx.uuid || ''))
            ? String(ctx.uuid)
            : (ctx.bot?.uuidFor?.(target) || '');
        const player = UUID.test(targetUuid) && tellraw.uuidSupported(version)
            ? tellraw.uuidSelector(targetUuid)
            : target;
        const tag = `vsit_${lower(target)}`;

        if (stop) {
            ctx.run(`ride ${player} dismount`);
            ctx.run(`kill @e[type=minecraft:interaction,tag=${tag}]`);
            return ctx.reply(`${target} is up.`);
        }

        // Read the feet position so the seat can be summoned without execute.
        const pos = await playerdata.exactPosition({ bot: ctx.bot, username: target }, player);
        if (!pos) return ctx.reply('Could not read your position. Try again.');

        // Replace an older seat for the same player, then sit on the new one.
        ctx.run(`ride ${player} dismount`);
        ctx.run(`kill @e[type=minecraft:interaction,tag=${tag}]`);
        ctx.run(
            `summon minecraft:interaction ${number(pos.x)} ${number(pos.y)} ${number(pos.z)} `
            + `{Tags:["${tag}"],width:0.0f,height:0.0f,NoGravity:1b}`
        );
        ctx.run(`ride ${player} mount @e[type=minecraft:interaction,limit=1,tag=${tag}]`);
        return ctx.reply(`${target} sits.`);
    }
};
