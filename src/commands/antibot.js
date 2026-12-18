'use strict';

function msText(ms) {
    const seconds = Math.max(1, Math.round(Number(ms) / 1000));
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

module.exports = {
    name: 'antibot',
    aliases: ['ab', 'antibots'],
    description: 'Toggle the antibot or set its join and spam limits (admin only)',
    usage: 'antibot [on|off|toggle|status|joins <limit> [seconds]|spam <limit> [seconds]]',
    level: 'admin',

    async execute(ctx) {
        const antibot = ctx.bot?.antibot;
        if (!antibot) return ctx.reply('Antibot is not available.');

        const sub = String(ctx.args[0] || 'status').toLowerCase();

        if (sub === 'status') {
            const settings = antibot.settings();
            return ctx.reply(
                `Antibot is ${settings.enabled ? 'on' : 'off'}: ` +
                `${settings.joinLimit} joins in ${msText(settings.joinWindowMs)}, ` +
                `${settings.spamLimit} messages in ${msText(settings.spamWindowMs)}.`
            );
        }

        if (sub === 'on' || sub === 'enable') {
            antibot.on();
            return ctx.reply('Antibot enabled.');
        }

        if (sub === 'off' || sub === 'disable') {
            antibot.off();
            return ctx.reply('Antibot disabled.');
        }

        if (sub === 'toggle') {
            const enabled = antibot.toggle();
            return ctx.reply(enabled ? 'Antibot enabled.' : 'Antibot disabled.');
        }

        if (sub === 'joins' || sub === 'join') {
            const limit = Number(ctx.args[1]);
            const seconds = ctx.args[2] !== undefined ? Number(ctx.args[2]) : undefined;
            const windowMs = Number.isFinite(seconds) ? seconds * 1000 : undefined;
            const data = antibot.setJoin(limit, windowMs);
            if (!data) return ctx.reply('Usage: antibot joins <limit> [seconds]');
            return ctx.reply(
                `Antibot join limit set to ${data.joinLimit} in ${msText(data.joinWindowMs)}.`
            );
        }

        if (sub === 'spam') {
            const limit = Number(ctx.args[1]);
            const seconds = ctx.args[2] !== undefined ? Number(ctx.args[2]) : undefined;
            const windowMs = Number.isFinite(seconds) ? seconds * 1000 : undefined;
            const data = antibot.setSpam(limit, windowMs);
            if (!data) return ctx.reply('Usage: antibot spam <limit> [seconds]');
            return ctx.reply(
                `Antibot spam limit set to ${data.spamLimit} in ${msText(data.spamWindowMs)}.`
            );
        }

        return ctx.help(this.name);
    }
};
