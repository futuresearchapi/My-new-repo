'use strict';

function intervalText(ms) {
    const minutes = Math.max(1, Math.round(Number(ms) / 60000));
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

module.exports = {
    name: 'cleaner',
    aliases: ['servercleaner', 'autoclean'],
    description: 'Toggle the automatic server cleaner or set its interval (admin only)',
    usage: 'cleaner [on|off|toggle|status|run|interval <minutes>]',
    level: 'admin',

    async execute(ctx) {
        const cleaner = ctx.bot?.cleaner;
        if (!cleaner) return ctx.reply('Server cleaner is not available.');

        const sub = String(ctx.args[0] || 'status').toLowerCase();

        if (sub === 'status') {
            const data = cleaner.getServerData();
            return ctx.reply(
                `Server cleaner is ${data.enabled ? 'on' : 'off'} for ${ctx.bot.id}; ` +
                `it runs every ${intervalText(data.intervalMs)} or sooner when the server lags.`
            );
        }

        if (sub === 'interval' || sub === 'time' || sub === 'every') {
            const raw = ctx.args[1];
            const minutes = Number(raw);
            if (raw === undefined || !Number.isFinite(minutes) || minutes < 1) {
                return ctx.reply(`Usage: ${ctx.prefix}cleaner interval <minutes>`);
            }
            const data = cleaner.setIntervalMinutes(minutes);
            if (!data) return ctx.reply('The interval must be at least 1 minute.');
            if (ctx.bots instanceof Map) {
                for (const bot of ctx.bots.values()) {
                    if (bot !== ctx.bot) bot?.cleaner?.start?.();
                }
            }
            return ctx.reply(
                `Server cleaner interval for all servers set to ${intervalText(data.intervalMs)}.`
            );
        }

        if (sub === 'on' || sub === 'enable') {
            cleaner.on();
            const data = cleaner.getServerData();
            return ctx.reply(
                `Server cleaner enabled for ${ctx.bot.id}; it runs every ${intervalText(data.intervalMs)}.`
            );
        }

        if (sub === 'off' || sub === 'disable') {
            cleaner.off();
            return ctx.reply(`Server cleaner disabled for ${ctx.bot.id}.`);
        }

        if (sub === 'toggle') {
            const enabled = cleaner.toggle();
            if (!enabled) return ctx.reply(`Server cleaner disabled for ${ctx.bot.id}.`);
            const data = cleaner.getServerData();
            return ctx.reply(
                `Server cleaner enabled for ${ctx.bot.id}; it runs every ${intervalText(data.intervalMs)}.`
            );
        }

        if (sub === 'run' || sub === 'now') {
            const result = await cleaner.runNow();
            if (!result.ok) return ctx.reply(`Server cleaner failed: ${result.error}`);
            return ctx.reply(
                `Server cleaner done: ${result.entities} entity command(s), ` +
                `${result.storages} storage(s), ${result.scoreboards} scoreboard(s).`
            );
        }

        return ctx.help(this.name);
    }
};
