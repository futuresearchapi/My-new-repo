'use strict';

const { COLOR } = require('../style');

// Force the crawling pose with a barrier one block above the player, the same
// trick plobot's crawl plugin uses. `keep` means an existing block is never
// replaced, and `crawl stop` only clears a barrier, so a real block is never
// deleted.

const NAME = /^[A-Za-z0-9_]{1,16}$/;

module.exports = {
    name: 'crawl',
    description: 'Put a barrier over a player so they crawl (crawl stop to stand up)',
    usage: 'crawl [player|stop]',
    level: 'public',

    async execute(ctx) {
        const asked = String(ctx.args[0] || '').trim();
        const stop = asked.toLowerCase() === 'stop';
        const rawTarget = stop
            ? String(ctx.args[1] || ctx.username || '').trim()
            : (asked || ctx.username || '');
        const target = typeof ctx.resolveName === 'function' ? await ctx.resolveName(rawTarget) : rawTarget;

        if (!NAME.test(target)) return ctx.reply('That is not a Minecraft name.');

        if (stop) {
            ctx.run(`execute at ${target} if block ~ ~1 ~ minecraft:barrier run setblock ~ ~1 ~ minecraft:air`);
            return ctx.reply(`${target} can stand up.`);
        }

        ctx.run(`execute at ${target} run setblock ~ ~1 ~ minecraft:barrier keep`);
        return ctx.reply(`${target} crawls.`);
    }
};
