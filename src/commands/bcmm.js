'use strict';

// `bcmm <minimessage>` broadcasts a MiniMessage-formatted line to the whole
// server through Kaboom's Extras plugin (`/broadcastminimessage`). Useful for
// coloured, gradient or otherwise rich broadcasts that plain tellraw cannot do
// as concisely. Kaboom only: the command is ignored on servers without Extras.

module.exports = {
    name: 'bcmm',
    aliases: ['broadcastmm', 'broadcastminimessage'],
    description: 'Broadcast a MiniMessage-formatted line to the whole server (Kaboom Extras)',
    usage: 'bcmm <minimessage>',
    level: 'trusted',
    ai: 'bcmm <minimessage>: broadcasts a MiniMessage (e.g. <red>hi</red>, <gradient:red:blue>text</gradient>) to everyone via Kaboom Extras. Trusted rank.',

    async execute(ctx) {
        const message = ctx.argString || ctx.args.join(' ').trim();
        if (!message) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        ctx.run(`bcmm ${message}`);
        return ctx.reply('Broadcasted.');
    }
};
