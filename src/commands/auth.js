'use strict';

const { COLOR } = require('../style');

const { levelName } = require('../permissions');

module.exports = {
    name: 'auth',
    aliases: ['validate', 'val'],
    description: 'Redeem an auth token or authenticator-app code to store your rank',
    usage: 'auth <token|code>',
    level: 'public',

    async execute(ctx) {
        if (!ctx.args.length) {
            (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            return;
        }

        const clean = String(ctx.args[0] || '').trim();
        const granted = ctx.tokens ? ctx.tokens.verify(clean) : null;
        if (granted !== null) {
            // The rank is stored under the account name with its uuid, so it is still
            // found when the player is showing a nick or a renamed profile.
            ctx.permissions.grant(ctx.account || ctx.username, granted, 'token', ctx.uuid);
            ctx.reply(`&a[Auth] &fYou have been authenticated as &e${levelName(granted)}&f.`);
            return;
        }

        // A 6-digit code from an authenticator app (issued with `authgen`). The
        // code is only valid for the account the secret was issued to.
        if (ctx.authSecrets && /^\d{6}$/.test(clean)) {
            const result = ctx.authSecrets.verifyCode(ctx.account || ctx.username, clean, {
                uuid: ctx.uuid,
                requireUuid: true
            });
            if (result.ok) {
                ctx.permissions.grant(ctx.account || ctx.username, result.entry.rank, 'totp', ctx.uuid);
                ctx.reply(`&a[Auth] &fYou have been authenticated as &e${levelName(result.entry.rank)}&f.`);
                return;
            }
            if (result.reason === 'wrong_account') {
                ctx.reply('&c[Auth] &fThat code belongs to a different Minecraft account.');
                return;
            }
        }

        ctx.reply('Invalid or expired token.');
    }
};
