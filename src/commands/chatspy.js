'use strict';

// Show player chat from another server on this one. Trusted only.

const chatsync = require('../chatsync');

module.exports = {
    name: 'chatspy',
    aliases: ['cs'],
    description: 'Show player chat from another server on this one',
    usage: 'chatspy [<server>|off]',
    level: 'trusted',

    async execute(ctx) {
        const here = ctx.bot?.id || 'this server';
        const what = String(ctx.args[0] || '').trim().toLowerCase();

        if (!what) {
            const sources = chatsync.spyList(here);
            return ctx.reply(sources.length
                ? `Chatspy on ${here}: ${sources.join(', ')}`
                : `Chatspy is off on ${here}.`);
        }

        if (what === 'off') {
            chatsync.clearSpies(here);
            return ctx.reply(`Chatspy turned off on ${here}.`);
        }

        if (!(ctx.bots instanceof Map) || !ctx.bots.has(what)) {
            const available = ctx.bots instanceof Map
                ? [...ctx.bots.keys()].filter(id => id !== here).join(', ')
                : '';
            return ctx.reply(`No server "${what}". Available: ${available || 'none'}`);
        }
        if (what === here) return ctx.reply('That is this server.');

        const on = chatsync.toggleSpy(here, what);
        return ctx.reply(on
            ? `Chat from ${what} will now show on ${here}.`
            : `Chat from ${what} is no longer shown on ${here}.`);
    }
};
