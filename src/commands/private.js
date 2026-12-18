'use strict';

module.exports = {
    name: 'private',
    aliases: ['priv'],
    description: 'Toggle private mode so /invsee and /icu control on you are stopped',
    usage: 'private [on|off|status]',
    level: 'public',

    async execute(ctx) {
        const guard = ctx.bot?.privateMode;
        if (!guard) return ctx.reply('Private mode is not available.');

        const target = { name: ctx.account || ctx.username, uuid: ctx.uuid };
        const sub = String(ctx.args[0] || '').toLowerCase();

        if (sub === 'status') {
            return ctx.reply(`Your private mode is ${guard.isPrivate(target) ? 'on' : 'off'}.`);
        }
        if (sub === 'on' || sub === 'off') {
            const on = guard.setPrivate(target, sub === 'on');
            return ctx.reply(on
                ? 'Your private mode is now on.'
                : 'Your private mode is now off.');
        }
        if (sub) {
            return typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix}${this.usage}`);
        }

        const on = guard.toggle(target);
        return ctx.reply(on
            ? 'Your private mode is now on. Invsee and control attempts on you will be stopped.'
            : 'Your private mode is now off.');
    }
};
