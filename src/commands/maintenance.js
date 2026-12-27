'use strict';

module.exports = {
    name: 'maintenance',
    aliases: ['maint'],
    description: 'Toggle maintenance mode (public players become nobody; only trusted+ can use the bot)',
    usage: 'maintenance [on|off|status]',
    level: 'owner',

    async execute(ctx) {
        const permissions = ctx.permissions;
        if (!permissions || typeof permissions.isMaintenance !== 'function') {
            return ctx.reply('Maintenance mode is not available.');
        }

        const sub = String(ctx.args[0] || '').toLowerCase();
        if (sub === 'status') {
            return ctx.reply(`Maintenance mode is ${permissions.isMaintenance() ? 'on' : 'off'}.`);
        }
        if (sub === 'on' || sub === 'off') {
            const on = permissions.setMaintenance(sub === 'on');
            return ctx.reply(on
                ? 'Maintenance mode is now on. Only trusted, admin and owner can use the bot.'
                : 'Maintenance mode is now off. Public players can use the bot again.');
        }
        if (sub) {
            return typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix}${this.usage}`);
        }

        const on = permissions.toggleMaintenance();
        return ctx.reply(on
            ? 'Maintenance mode is now on. Only trusted, admin and owner can use the bot.'
            : 'Maintenance mode is now off. Public players can use the bot again.');
    }
};
