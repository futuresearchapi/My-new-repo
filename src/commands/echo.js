'use strict';

// Make the bot talk. NitoriBot and noratbot both have this; vbot deliberately
// sends its replies as tellraw, so this is the one command that puts plain text
// in the server's chat. `--all` says it on every connected server at once.
//
// It never runs a command: text that starts with a slash is refused, because
// commands belong in the core (`cb`) where they are not a chat line.

const MAX_CHAT = 256;

module.exports = {
    name: 'echo',
    aliases: ['say'],
    description: 'Make the bot say something in chat (--all: every server)',
    usage: 'echo [--all] <message>',
    level: 'trusted',

    async execute(ctx) {
        const args = [...(ctx.args || [])];
        const at = args.indexOf('--all');
        const all = at !== -1;
        if (all) args.splice(at, 1);

        const text = args.join(' ').replace(/\s+/g, ' ').trim();
        if (!text) return ctx.reply(`Usage: ${ctx.prefix}${this.usage}`);
        if (text.startsWith('/')) {
            return ctx.reply('echo sends chat, not commands; use cb for a server command.');
        }
        if (text.length > MAX_CHAT) {
            return ctx.reply(`Keep it under ${MAX_CHAT} characters.`);
        }

        const bots = all
            ? (ctx.bots instanceof Map ? [...ctx.bots.values()] : [ctx.bot])
            : [ctx.bot];

        const said = [];
        for (const bot of bots) {
            if (!bot || bot.state !== 'ready' || typeof bot.sendChat !== 'function') continue;
            if (bot.sendChat(text)) said.push(bot.id || 'this server');
        }

        if (!said.length) {
            return ctx.reply(all ? 'No connected server could take it.' : 'This bot is not connected.');
        }
        return ctx.reply(`Said on ${said.join(', ')}.`);
    }
};
