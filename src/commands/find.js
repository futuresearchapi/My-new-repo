'use strict';

// Which server a player is on right now, or the one they were last seen on,
// and the address they were there from. `seen` is the same command under the
// name players already type: online is read live from every bot's player list,
// so a vanished player still answers; everything else comes from the per-server
// record the bots write as they see players.
//
// An address only means something next to the server that saw it, so it comes
// from `player_server_ips` (one row per name, server and address), not from the
// global list `alts` shows.

const { onlineOn } = require('../presence');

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

function dateOf(ms) {
    const date = new Date(Number(ms));
    return Number.isNaN(date.getTime()) ? 'unknown' : date.toISOString().replace('T', ' ').slice(0, 16);
}

// The newest address recorded on each server: the rows arrive newest first, so
// the first one seen for a server is the one to show.
function ipsByServer(store, name) {
    const map = new Map();
    for (const row of store?.serverIpsFor?.(name) || []) {
        if (!map.has(row.server_id)) map.set(row.server_id, row.ip);
    }
    return map;
}

module.exports = {
    name: 'find',
    aliases: ['seen', 's', 'findplayer', 'fi'],
    description: 'Show which server a player is on, or was last seen on, and their IP',
    usage: 'find <player>',
    level: 'public',

    async execute(ctx) {
        const wanted = ctx.argString.trim();
        if (!wanted) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        // A nick is not the account name, and the stored rows are under the
        // account's.
        const name = typeof ctx.resolveName === 'function' ? await ctx.resolveName(wanted) : wanted;

        const bots = ctx.bots instanceof Map ? ctx.bots : new Map([[ctx.bot?.id, ctx.bot]]);
        const live = onlineOn(bots, name);
        if (live.length) {
            const parts = [{ text: `${live[0].name} is on `, color: 'gray' }];
            live.forEach((entry, index) => {
                if (index) parts.push({ text: ', ', color: 'dark_gray' });
                parts.push({ text: entry.id, color: 'aqua' });
                if (entry.ip) {
                    parts.push({ text: ' with the ip ', color: 'gray' });
                    parts.push({ text: entry.ip, color: 'white' });
                }
                if (entry.vanished) parts.push({ text: ' (vanished)', color: 'dark_gray', italic: true });
            });
            return ctx.reply(parts);
        }

        const stored = ctx.store.serversFor(name);
        const player = ctx.store.getPlayer(name);
        const ips = ipsByServer(ctx.store, name);

        // A server record is the useful answer, but an older database may only
        // have the player row: still say when, and the last address if there is
        // one, rather than "no record".
        if (!stored.length) {
            const seenAt = player?.last_seen ?? null;
            if (!seenAt) return ctx.reply(`No record of ${name} on any server.`);
            const ip = ctx.store.ipsFor(name)[0]?.ip || null;
            const parts = [
                { text: player?.name || name, color: 'white' },
                { text: ' was last seen', color: 'gray' }
            ];
            if (ip) {
                parts.push({ text: ' from ', color: 'gray' });
                parts.push({ text: ip, color: 'white' });
            }
            parts.push({ text: ` ${timeAgo(seenAt)} (${dateOf(seenAt)} UTC).`, color: 'dark_gray' });
            return ctx.reply(parts);
        }

        const [latest, ...others] = stored;
        const parts = [
            { text: name, color: 'white' },
            { text: ' was last seen on ', color: 'gray' },
            { text: latest.server_id, color: 'aqua' }
        ];
        const latestIp = ips.get(latest.server_id) || null;
        if (latestIp) {
            parts.push({ text: ' from ', color: 'gray' });
            parts.push({ text: latestIp, color: 'white' });
        }
        parts.push({ text: ` ${timeAgo(latest.last_seen)} (${dateOf(latest.last_seen)} UTC)`, color: 'dark_gray' });

        // Every other server they were seen on, newest first, each with the
        // address recorded there.
        for (const row of others) {
            const ip = ips.get(row.server_id) || null;
            parts.push({ text: '\nalso seen on ', color: 'gray' });
            parts.push({ text: row.server_id, color: 'aqua' });
            if (ip) {
                parts.push({ text: ' from ', color: 'gray' });
                parts.push({ text: ip, color: 'white' });
            }
            parts.push({ text: ` ${timeAgo(row.last_seen)}`, color: 'dark_gray' });
        }

        ctx.reply(parts);
    }
};
