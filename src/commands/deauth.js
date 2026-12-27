'use strict';

const net = require('node:net');

function formatList(items, empty = '(none)') {
    if (!items.length) return empty;
    return items.join(', ');
}

function resolvePlayer(ctx, value) {
    const raw = String(value || '').trim();
    const online = ctx.bot?.onlinePlayer?.(raw) || null;
    const uuid = online?.uuid
        || (typeof ctx.bot?.uuidFor === 'function' ? ctx.bot.uuidFor(raw) : null)
        || ctx.store?.getPlayer?.(raw)?.uuid
        || null;
    const name = (typeof ctx.bot?.accountFor === 'function' && ctx.bot.accountFor(raw, uuid))
        || online?.name
        || raw;
    return { name, uuid };
}

module.exports = {
    name: 'deauth',
    aliases: ['unauth'],
    description: 'Block a player, IP or nick from using the bot (persisted nobody list)',
    usage: 'deauth <list|clear|add|remove|player|ip|nick> [player|ip|nick] <value>',
    level: 'owner',

    async execute(ctx) {
        const permissions = ctx.permissions;
        if (!permissions || typeof permissions.deauthData !== 'function') {
            return ctx.reply('Deauth is not available.');
        }

        const args = ctx.args || [];
        const first = String(args[0] || 'list').toLowerCase();

        if (first === 'list' || first === 'status') {
            const data = permissions.deauthData();
            const players = data.players.map(entry => entry.name || entry.uuid);
            return ctx.reply(
                `Maintenance: ${data.maintenance ? 'on' : 'off'}\n` +
                `Players: ${formatList(players)}\n` +
                `IPs: ${formatList(data.ips)}\n` +
                `Nicks: ${formatList(data.nicks)}`
            );
        }

        if (first === 'clear') {
            const count = permissions.clearDeauth();
            return ctx.reply(`Cleared ${count} deauth entry(ies).`);
        }

        if (first === 'remove' || first === 'del' || first === 'rm' || first === 'unban') {
            const second = String(args[1] || '').toLowerCase();
            let kind = 'any';
            let value;
            if (['player', 'ip', 'nick'].includes(second)) {
                kind = second;
                value = args.slice(2).join(' ').trim();
            } else {
                value = args.slice(1).join(' ').trim();
            }
            if (!value) {
                return typeof ctx.help === 'function'
                    ? ctx.help(this.name)
                    : ctx.reply(`Usage: ${ctx.prefix}${this.usage}`);
            }
            const result = permissions.removeDeauth(kind, value);
            if (!result.removed) {
                return ctx.reply(`Not found in deauth list: ${value}`);
            }
            return ctx.reply(`Removed ${value} from deauth (${result.kinds.join(', ')}).`);
        }

        let kind = null;
        let value = '';
        if (first === 'add') {
            const second = String(args[1] || '').toLowerCase();
            if (['player', 'ip', 'nick'].includes(second)) {
                kind = second;
                value = args.slice(2).join(' ').trim();
            } else {
                value = args.slice(1).join(' ').trim();
                kind = net.isIP(value) ? 'ip' : 'player';
            }
        } else if (['player', 'ip', 'nick'].includes(first)) {
            kind = first;
            value = args.slice(1).join(' ').trim();
        } else {
            return typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix}${this.usage}`);
        }

        if (!value) {
            return typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix}${this.usage}`);
        }

        let result;
        if (kind === 'player') {
            const target = resolvePlayer(ctx, value);
            result = permissions.addDeauth('player', target.name, { uuid: target.uuid });
            if (!result.ok) return ctx.reply(result.reason);
            const label = result.entry.name || result.entry.uuid;
            return ctx.reply(result.added
                ? `Added player ${label} to deauth list.`
                : `Player ${label} is already on the deauth list.`);
        }

        result = permissions.addDeauth(kind, value);
        if (!result.ok) return ctx.reply(result.reason);
        return ctx.reply(result.added
            ? `Added ${kind} ${result.value} to deauth list.`
            : `${kind} ${result.value} is already on the deauth list.`);
    }
};
