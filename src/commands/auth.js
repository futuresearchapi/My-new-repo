'use strict';

const { COLOR } = require('../style');

const { levelName } = require('../permissions');

module.exports = {
    name: 'auth',
    aliases: ['validate', 'val'],
    description: 'Redeem a short-lived auth token to store your rank',
    usage: 'auth <token>',
    level: 'public',

    async execute(ctx) {
        if (!ctx.args.length) {
            (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            return;
        }

        const granted = ctx.tokens ? ctx.tokens.verify(ctx.args[0]) : null;
        if (granted === null) {
            ctx.reply('Invalid or expired token.');
            return;
        }

        // The rank is stored under the account name with its uuid, so it is still
        // found when the player is showing a nick or a renamed profile.
        ctx.permissions.grant(ctx.account || ctx.username, granted, 'token', ctx.uuid);
        ctx.reply(`&a[Auth] &fYou have been authenticated as &e${levelName(granted)}&f.`);
    }
};
