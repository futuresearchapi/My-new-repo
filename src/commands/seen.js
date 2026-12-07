'use strict';

const { onlineOn } = require('../presence');

function timeAgo(ms) {
    const diff = Math.max(0, Date.now() - ms);
    const units = [
        ['year', 31536000000],
        ['month', 2592000000],
        ['day', 86400000],
        ['hour', 3600000],
        ['minute', 60000],
        ['second', 1000]
    ];
    const parts = [];
    let rest = diff;
    for (const [label, size] of units) {
        const count = Math.floor(rest / size);
        if (count > 0) {
            parts.push(`${count} ${label}${count === 1 ? '' : 's'}`);
            rest -= count * size;
        }
        if (parts.length === 2) break;
    }
    return parts.length ? `${parts.join(' ')} ago` : 'just now';
}

module.exports = {
    name: 'seen',
    aliases: ['s'],
    description: 'Show when and on which server a player was last seen',
    usage: 'seen <player>',
    level: 'public',

    async execute(ctx) {
        const wanted = ctx.argString.trim();
        if (!wanted) return ctx.reply(`Usage: ${ctx.prefix}seen <player>`);
        const name = await ctx.resolveName(wanted);

        // Every bot is asked, not just the one this was typed on: a player is
        // online wherever any of them holds them, and on several at once.
        const bots = ctx.bots instanceof Map ? ctx.bots : new Map([[ctx.bot?.id, ctx.bot]]);
        const live = onlineOn(bots, name);
        if (live.length) {
            const places = live
                .map(entry => (entry.vanished ? `${entry.id} (vanished)` : entry.id))
                .join(', ');
            return ctx.reply(`${live[0].name} is online on ${places}.`);
        }

        const player = ctx.store.getPlayer(name);
        const [latest] = ctx.store.serversFor(name);
        const seenAt = latest?.last_seen ?? player?.last_seen ?? null;
        if (!seenAt) return ctx.reply(`No record of ${name}.`);

        const date = new Date(seenAt).toISOString().replace('T', ' ').slice(0, 16);
        const where = latest ? ` on ${latest.server_id}` : '';
        return ctx.reply(`${player?.name || name} was last seen${where} ${timeAgo(seenAt)} (${date} UTC).`);
    }
};
