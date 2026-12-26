'use strict';

const { serverLabel } = require('../minecraft/address');
const { icon } = require('../icons');
const { COLOR } = require('../style');
const { formatPing, pingServer, signalFor } = require('../serverstatus');

function onlinePlayers(bot) {
    const names = [];
    if (bot.online instanceof Map) {
        for (const player of bot.online.values()) {
            if (player?.name) names.push(player.name);
        }
    }
    return names.sort((a, b) => a.localeCompare(b));
}

module.exports = {
    name: 'servers',
    aliases: ['ss', 'sv'],
    description: 'List servers with their ping status and online player count (hover for names)',
    usage: 'servers',
    level: 'public',

    async execute(ctx) {
        const bots = ctx.bots;
        if (!bots || !bots.size) return ctx.reply('No servers configured.');

        const entries = [...bots.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const version = ctx.bot?.client?.version;
        const ping = typeof ctx.ping === 'function' ? ctx.ping : undefined;
        const timeoutMs = ctx.pingTimeoutMs;
        // Every server is asked at once, so one silent server costs the list one
        // short timeout instead of a wait per server.
        const statuses = await Promise.all(entries.map(bot => pingServer(bot.server, { ping, timeoutMs })));

        const parts = [
            { text: 'servers', color: COLOR.note },
            { text: ` (${entries.length} configured)`, color: COLOR.hint }
        ];

        for (let index = 0; index < entries.length; index++) {
            const bot = entries[index];
            const status = statuses[index];
            const signal = signalFor(status);
            const online = status.online === true;
            const connected = bot.state === 'ready';
            const players = connected ? onlinePlayers(bot) : [];
            const address = serverLabel(bot.server);
            const names = players.length
                ? players.slice(0, 20).join(', ') + (players.length > 20 ? ` (+${players.length - 20} more)` : '')
                : '(none)';
            const pingText = formatPing(status);
            const hover = `${address}\n${pingText}\nplayers online (${players.length}):\n${names}`;

            parts.push({ text: '\n' });
            parts.push(icon(online ? 'online' : 'offline', version));
            parts.push({ text: ' ' });
            parts.push({ text: signal.bars, color: signal.color });
            parts.push({ text: ' ' });
            parts.push({
                text: bot.id,
                color: online ? COLOR.label : COLOR.hint,
                // A hidden server has nothing to copy: the click is left off
                // rather than handing the address back under the name.
                ...(bot.server?.hidden ? {} : { click: { action: 'copy_to_clipboard', value: address } }),
                hover: { text: hover }
            });
            parts.push({ text: ': ', color: COLOR.hint });
            parts.push({
                text: `${pingText}, `
                    + `${players.length} player${players.length === 1 ? '' : 's'}`,
                color: online ? COLOR.note : COLOR.bad,
                hover: { text: hover }
            });
        }

        ctx.reply(parts);
    }
};
