'use strict';

// Make the bot talk. NitoriBot and noratbot both have this; vbot deliberately
// sends its replies as tellraw, so this is the one command that puts plain text
// in the server's chat. `--all` says it on every connected server at once.
//
// Text that starts with a slash is sent as a chat command: the client writes it
// as a command packet, the server runs it as this bot. It never goes near the
// core.

const MAX_CHAT = 256;

module.exports = {
    name: 'echo',
    aliases: ['say'],
    description: 'Make the bot say something in chat, or send a /command (--all: every server)',
    usage: 'echo [--all] <message|/command>',
    level: 'trusted',

    async execute(ctx) {
        const args = [...(ctx.args || [])];
        const at = args.indexOf('--all');
        const all = at !== -1;
        if (all) args.splice(at, 1);

        const text = args.join(' ').trim();
        if (!text) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        const command = text.startsWith('/');
        const line = command ? text : text.replace(/\s+/g, ' ');
        if (!command && line.length > MAX_CHAT) {
            return ctx.reply(`Keep it under ${MAX_CHAT} characters.`);
        }

        const bots = all
            ? (ctx.bots instanceof Map ? [...ctx.bots.values()] : [ctx.bot])
            : [ctx.bot];

        const said = [];
        for (const bot of bots) {
            if (!bot || bot.state !== 'ready' || typeof bot.sendChat !== 'function') continue;
            if (bot.sendChat(line)) said.push(bot.id || 'this server');
        }

        if (!said.length) {
            return ctx.reply(all ? 'No connected server could take it.' : 'This bot is not connected.');
        }
        return ctx.reply(`${command ? 'Ran' : 'Said'} on ${said.join(', ')}.`);
    }
};
