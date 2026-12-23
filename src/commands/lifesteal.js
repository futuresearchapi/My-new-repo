'use strict';

module.exports = {
    name: 'lifesteal',
    description: 'Toggle lifesteal for this server',
    usage: 'lifesteal <on|off>',
    level: 'admin',

    async execute(ctx) {
        const lifesteal = ctx.bot?.lifesteal;
        if (!lifesteal) return ctx.reply('Lifesteal is not available.');

        const sub = String(ctx.args[0] || '').toLowerCase();

        if (sub === 'on') {
            lifesteal.on();
            return ctx.reply('Lifesteal enabled.');
        }

        if (sub === 'off') {
            lifesteal.off();
            return ctx.reply('Lifesteal disabled.');
        }

        return (typeof ctx.help === 'function' ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage}`));
    }
};
