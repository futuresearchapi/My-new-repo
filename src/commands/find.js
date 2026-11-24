'use strict';

// Which server a player is on right now, or the one they were last seen on.
// Online is read live from every bot's player list, so a vanished player still
// answers; everything else comes from the per-server record the bots write as
// they see players, which is what `alts` shows on a name hover too.

const { onlineOn } = require('../presence');

const MAX_SERVERS = 5;

function timeAgo(ms) {
    const diff = Math.max(0, Date.now() - Number(ms || 0));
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
    name: 'find',
    aliases: ['findplayer', 'fi'],
    description: 'Show which server a player is on, or was last seen on',
    usage: 'find <player>',
    level: 'public',

    async execute(ctx) {
        const name = ctx.argString.trim();
        if (!name) return ctx.reply(`Usage: ${ctx.prefix}find <player>`);

        const live = onlineOn(ctx.bots, name);
        if (live.length) {
            const parts = [{ text: `${name} is online on `, color: 'gray' }];
            live.forEach((entry, index) => {
                if (index) parts.push({ text: ', ', color: 'dark_gray' });
                parts.push({ text: entry.id, color: 'aqua' });
                if (entry.vanished) parts.push({ text: ' (vanished)', color: 'dark_gray', italic: true });
            });
            return ctx.reply(parts);
        }

        const stored = ctx.store.serversFor(name);
        if (!stored.length) return ctx.reply(`No record of ${name} on any server.`);

        const [latest, ...others] = stored;
        const parts = [
            { text: name, color: 'white' },
            { text: ' was last seen on ', color: 'gray' },
            { text: latest.server_id, color: 'aqua' },
            { text: ` (${timeAgo(latest.last_seen)})`, color: 'dark_gray' }
        ];

        if (others.length) {
            parts.push({ text: '\nalso seen on ', color: 'gray' });
            others.slice(0, MAX_SERVERS).forEach((row, index) => {
                if (index) parts.push({ text: ', ', color: 'dark_gray' });
                parts.push({ text: row.server_id, color: 'aqua' });
                parts.push({ text: ` (${timeAgo(row.last_seen)})`, color: 'dark_gray' });
            });
            if (others.length > MAX_SERVERS) {
                parts.push({ text: ` +${others.length - MAX_SERVERS} more`, color: 'dark_gray' });
            }
        }

        ctx.reply(parts);
    }
};
