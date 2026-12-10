'use strict';

const { withNotice } = require('../notice');

module.exports = {
    name: 'tab',
    aliases: ['complete', 't'],
    description: 'Ask the server to tab-complete text',
    usage: 'tab <text>',
    level: 'trusted',

    async execute(ctx) {
        const text = ctx.argString;
        if (!text) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        if (typeof ctx.bot.tabComplete !== 'function') return ctx.reply('Tab completion is not available.');

        const matches = await withNotice(
            ctx,
            `Asking the server to complete "${text}"...`,
            () => ctx.bot.tabComplete(text)
        );
        if (!matches.length) return ctx.reply('No completions.');
        const shown = matches.slice(0, 20);
        const rest = matches.length > shown.length ? ` (+${matches.length - shown.length} more)` : '';
        ctx.reply(`Completions (${matches.length}): ${shown.join(', ')}${rest}`);
    }
};
