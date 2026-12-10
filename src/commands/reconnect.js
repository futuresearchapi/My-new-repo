'use strict';

// Same idea as NitoriBot's reconnect: drop the session and let the normal
// connect path build a fresh one. The bot's own stop/start already handles the
// watchdog, the scan timer and the reconnect state, so this only clears the
// attempt counter - a bot that had given up retrying gets a clean run.
//
// A reply is written first and the restart waits one tick, so the line is on the
// wire before a bot that is reconnecting itself closes the connection that would
// carry it.

const { LEVEL } = require('../permissions');

const FIRST_MS = 150;
const STAGGER_MS = 250;

function restart(bot) {
    try {
        bot.stop('reconnect command');
    } catch {
        // an already dead connection is still worth a fresh start
    }
    bot.destroyed = false;
    bot.attempts = 0;
    try {
        return bot.start();
    } catch {
        return false;
    }
}

module.exports = {
    name: 'reconnect',
    aliases: ['rc'],
    description: 'Reconnect one bot, or every bot with all',
    usage: 'reconnect [server|all]',
    level: 'trusted',

    async execute(ctx) {
        const target = String(ctx.args[0] || ctx.bot.id || '').trim().toLowerCase();
        if (!target) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        if (target === 'all') {
            if (ctx.level < LEVEL.ADMIN) {
                return ctx.reply('Reconnecting every server needs admin.');
            }

            const bots = ctx.bots instanceof Map ? [...ctx.bots.values()] : [ctx.bot];
            if (!bots.length) return ctx.reply('No servers configured.');

            ctx.reply(`Reconnecting ${bots.length} server(s)...`);
            bots.forEach((bot, index) => {
                const timer = setTimeout(() => restart(bot), FIRST_MS + index * STAGGER_MS);
                timer.unref?.();
            });
            return;
        }

        const bot = ctx.bots instanceof Map
            ? ctx.bots.get(target)
            : (target === String(ctx.bot.id || '').toLowerCase() ? ctx.bot : null);
        if (!bot) {
            const available = ctx.bots instanceof Map
                ? [...ctx.bots.keys()].join(', ')
                : ctx.bot.id;
            return ctx.reply(`No server "${target}". Available: ${available || 'none'}`);
        }

        ctx.reply(`Reconnecting ${bot.id}...`);
        const timer = setTimeout(() => restart(bot), FIRST_MS);
        timer.unref?.();
    }
};

module.exports.restart = restart;
