'use strict';

// Link two servers so both see each other's player chat. Trusted only.

const chatsync = require('../chatsync');

module.exports = {
    name: 'chatlink',
    aliases: ['chatl'],
    description: 'Link two servers so both see each other\'s chat',
    usage: 'chatlink [<server>|off [<server>]]',
    level: 'trusted',

    async execute(ctx) {
        const here = ctx.bot?.id || 'this server';
        const first = String(ctx.args[0] || '').trim().toLowerCase();
        const second = String(ctx.args[1] || '').trim().toLowerCase();

        if (!first) {
            const partners = chatsync.linkList(here);
            return ctx.reply(partners.length
                ? `Chatlink on ${here}: ${partners.join(', ')}`
                : `Chatlink is off on ${here}.`);
        }

        if (first === 'off') {
            if (second) {
                const removed = chatsync.unlinkBots(here, second);
                return ctx.reply(removed
                    ? `Unlinked ${here} and ${second}.`
                    : `${here} is not linked to ${second}.`);
            }
            const removed = chatsync.clearLinks(here);
            return ctx.reply(removed.length
                ? `Unlinked ${here} from ${removed.join(', ')}.`
                : `${here} has no chat links.`);
        }

        if (!(ctx.bots instanceof Map) || !ctx.bots.has(first)) {
            const available = ctx.bots instanceof Map
                ? [...ctx.bots.keys()].filter(id => id !== here).join(', ')
                : '';
            return ctx.reply(`No server "${first}". Available: ${available || 'none'}`);
        }
        if (first === here) return ctx.reply('That is this server.');

        if (!chatsync.linkBots(here, first)) {
            return ctx.reply(`${here} and ${first} are already linked.`);
        }
        return ctx.reply(`Linked ${here} and ${first}. Both servers now see each other's chat.`);
    }
};
