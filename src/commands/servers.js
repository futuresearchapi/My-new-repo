'use strict';

const { serverLabel } = require('../minecraft/address');
const { icon } = require('../icons');
const { COLOR } = require('../style');
const { formatPing, pingServer, signalFor } = require('../serverstatus');

function playerNames(status) {
    const names = status?.online === true && Array.isArray(status.sample)
        ? status.sample.filter(Boolean).map(String)
        : [];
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
        const version = ctx.bot?.client?.version || ctx.config?.minecraft?.version;
        const ping = typeof ctx.ping === 'function' ? ctx.ping : undefined;
        const timeoutMs = ctx.pingTimeoutMs;
        // Every server is asked directly, at once, so one silent server costs
        // the list one short timeout instead of a wait per server.
        const statuses = await Promise.all(entries.map(bot => pingServer(bot.server, { ping, version, timeoutMs })));

        const parts = [
            { text: 'servers', color: COLOR.note },
            { text: ` (${entries.length} configured)`, color: COLOR.hint }
        ];

        for (let index = 0; index < entries.length; index++) {
            const bot = entries[index];
            const status = statuses[index];
            const connected = bot.state === 'ready';
            const signal = signalFor(status, connected);
            const online = status.online === true;
            const playerCount = online ? Math.max(0, Math.trunc(Number(status.players?.online) || 0)) : 0;
            const players = playerNames(status);
            const address = serverLabel(bot.server);
            const names = players.length
                ? players.slice(0, 20).join(', ') + (players.length > 20 ? ` (+${players.length - 20} more)` : '')
                : '(none)';
            const pingText = formatPing(status);
            const hover = `${address}\n${pingText}\nplayers online (${playerCount}):\n${names}`;

            parts.push({ text: '\n' });
            parts.push(icon(online ? 'online' : 'offline', version));
            parts.push({ text: ' ' });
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
                text: `${pingText}, `
                    + `${playerCount} player${playerCount === 1 ? '' : 's'}`,
                color: online ? COLOR.note : COLOR.bad,
                hover: { text: hover }
            });
        }

        ctx.reply(parts);
    }
};
