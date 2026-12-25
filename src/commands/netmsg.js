'use strict';

const { COLOR } = require('../style');

const { routeComponent, send } = require('../netchat');

module.exports = {
    name: 'netmsg',
    aliases: ['nm'],
    description: 'Send a message to every connected server',
    usage: 'netmsg <message>',
    level: 'public',

    async execute(ctx) {
        const message = ctx.argString.trim();
        if (!message) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        const from = ctx.username;
        const component = routeComponent({ from, fromServer: ctx.bot?.server, message });

        let sent = 0;
        for (const bot of ctx.bots.values()) {
            if (send(bot, component)) sent += 1;
        }

        if (!sent) ctx.reply('No server could take the message.');
    }
};
