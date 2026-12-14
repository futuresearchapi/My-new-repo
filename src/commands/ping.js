'use strict';

const { COLOR } = require('../style');

// Without an argument: the bot's own connection latency. With a name: that
// player's ping, read from `/ms <player>` at the moment the command runs — the
// same output a player sees when they type it themselves.

const { withNotice } = require('../notice');

module.exports = {
    name: 'ping',
    aliases: ['pong', 'p'],
    description: 'Show the bot\'s latency, or a player\'s ping',
    usage: 'ping [player]',
    level: 'public',

    async execute(ctx) {
        const target = String(ctx.args[0] || '').trim();
        if (target) {
            const lookup = ctx.bot.pingLookup;
            if (!lookup?.usable) {
                ctx.reply('Player ping lookup is off in config (ping.command).');
                return;
            }

            const found = await withNotice(
                ctx,
                `Asking the server for ${target}'s ping...`,
                () => lookup.lookup(target, { force: true })
            );
            if (!found) {
                ctx.reply(`Could not read ${target}'s ping.`);
                return;
            }
            ctx.reply(`${found.name}'s ping is ${found.ms}ms.`);
            return;
        }

        const latency = ctx.client?.latency;
        const measured = Number.isFinite(latency) && latency > 0 ? `${Math.round(latency)}ms` : 'unknown';
        const uptime = formatUptime(process.uptime());
        ctx.reply(`pong — ${measured}, up ${uptime}`);
    }
};

function formatUptime(seconds) {
    const total = Math.floor(seconds);
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const parts = [];
    if (days) parts.push(`${days}d`);
    if (hours || days) parts.push(`${hours}h`);
    parts.push(`${minutes}m`);
    return parts.join(' ');
}
