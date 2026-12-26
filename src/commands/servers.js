'use strict';

const { serverLabel } = require('../minecraft/address');
const { COLOR } = require('../style');
const { signalFor } = require('../serverstatus');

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
    description: 'List servers with their online player count (hover for names)',
    usage: 'servers',
    level: 'public',

    async execute(ctx) {
        const bots = ctx.bots;
        if (!bots || !bots.size) return ctx.reply('No servers configured.');

        const entries = [...bots.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const parts = [
            { text: 'servers', color: COLOR.note },
            { text: ` (${entries.length} configured)`, color: COLOR.hint }
        ];

        for (const bot of entries) {
            const online = bot.state === 'ready';
            const signal = signalFor(online);
            const players = online ? onlinePlayers(bot) : [];
            const address = serverLabel(bot.server);
            const names = players.length
                ? players.slice(0, 20).join(', ') + (players.length > 20 ? ` (+${players.length - 20} more)` : '')
                : '(none)';
            const hover = `${address}\n${online ? 'online' : 'offline'}\nplayers online (${players.length}):\n${names}`;

            parts.push({ text: '\n' });
            // The sprite markup stays whole in the component text: no colour or
            // other wrapper around it that could break the sprite font.
            parts.push({ text: signal.sprite });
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
                text: `${online ? 'connected' : 'unavailable'}, `
                    + `${players.length} player${players.length === 1 ? '' : 's'}`,
                color: online ? COLOR.note : COLOR.bad,
                hover: { text: hover }
            });
        }

        ctx.reply(parts);
    }
};
