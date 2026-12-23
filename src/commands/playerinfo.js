'use strict';

const { COLOR } = require('../style');

// Everything known about one player in one block: rank, uuid, whether they are
// online (and vanished), where they stand right now, when they were last seen,
// which servers they have been on, and how many addresses the record holds.
//
// Live position comes from the server, not from the bot's own memory: a tracked
// `data get entity <name> Pos` is the only way to see where someone else stands,
// and it just answers nothing for a player the world no longer carries.

const { levelName } = require('../permissions');
const { withNotice } = require('../notice');
const playerdata = require('../playerdata');

const NAME = /^[A-Za-z0-9_.-]{1,16}$/;
const POSITION = /\[\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*\]/;

function stamp(ms) {
    if (!ms) return 'unknown';
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function ago(ms) {
    if (!ms) return 'unknown';
    const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (seconds < 90) return `${seconds}s ago`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 90) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
}

// Rounds to one decimal: a position is read for "where", not for a measurement.
function positionOf(output) {
    const match = POSITION.exec(String(output || ''));
    if (!match) return null;
    return match.slice(1, 4).map(value => Math.round(Number(value) * 10) / 10).join(' ');
}

module.exports = {
    name: 'playerinfo',
    aliases: ['getplayer', 'pinfo'],
    description: 'Rank, uuid, presence, position and history of one player',
    usage: 'playerinfo [player]',
    level: 'public',

    async execute(ctx) {
        const wanted = String(ctx.args[0] || ctx.username || '').trim();
        if (!wanted) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        const resolved = typeof ctx.resolveName === 'function' ? await ctx.resolveName(wanted) : wanted;
        const target = NAME.test(resolved) ? resolved : (NAME.test(wanted) ? wanted : resolved);
        if (!NAME.test(target)) return ctx.reply(`That is not a Minecraft name: ${target}`);

        const key = target.toLowerCase();
        // The name typed may be the nick or the account behind it.
        const online = typeof ctx.bot.onlinePlayer === 'function'
            ? ctx.bot.onlinePlayer(target)
            : ctx.bot.online instanceof Map ? ctx.bot.online.get(key) : null;
        const record = ctx.store?.getPlayer?.(target) || null;
        const uuid = online?.uuid || record?.uuid || null;
        const level = ctx.permissions.levelFor({ name: target, uuid });

        const lines = [];
        const vanished = online?.vanished === true;
        lines.push(`&bplayer: &f${online?.name || record?.name || target}`);
        lines.push(`&brank: &f${levelName(level)}`);
        lines.push(`&buuid: &f${uuid || 'unknown'}`);

        if (online) {
            lines.push(`&bonline: &ayes${vanished ? ' &8(vanished)' : ''} on ${ctx.bot.id}`);
        } else {
            lines.push(`&bonline: &cno${record ? ` &8(last seen ${ago(record.last_seen)})` : ''}`);
        }

        if (online && ctx.bot.core?.ready === true) {
            const output = await withNotice(
                ctx,
                `Asking the server where ${online.name} stands...`,
                () => ctx.bot.core.runTracked(
                    `data get entity ${playerdata.selectorFor(ctx, online.name, online.uuid)} Pos`
                )
            );
            const position = positionOf(output);
            lines.push(`&bposition: &f${position || 'not reported'}`);
        }

        if (record) {
            lines.push(`&bfirst seen: &f${stamp(record.first_seen)}`);
            if (record.version) lines.push(`&bversion: &f${record.version} &8(${ago(record.version_at)})`);
        }

        const servers = ctx.store?.serversFor?.(target) || [];
        if (servers.length) {
            const shown = servers
                .slice(0, 4)
                .map(server => `${server.server_id} (${ago(server.last_seen)})`);
            lines.push(`&bservers: &f${shown.join(', ')}`);
        }

        // Only this server's addresses: another server masks them its own way,
        // so its rows say nothing about this one.
        const ips = (ctx.store?.serverIpsFor?.(target) || [])
            .filter(row => row.server_id === String(ctx.bot?.id));
        const where = ctx.bot?.id ? ` on ${ctx.bot.id}` : ' on record';
        lines.push(`&baddresses: &f${ips.length}&8${where}${ips.length ? ` &8(${ctx.prefix}alts ${target})` : ''}`);

        ctx.reply(lines.join('\n'));
    }
};
