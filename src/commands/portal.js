'use strict';

// Give a player their two portal guns. Each player has one pair: gun I opens
// the first portal, gun II opens the second. Right-click a gun to shoot it.
module.exports = {
    name: 'portal',
    aliases: ['portalgun', 'pg'],
    description: 'Get your two portal guns (right-click to shoot portals)',
    usage: 'portal [clear]',
    level: 'public',
    hover: 'portal        get your portal guns\nportal clear  remove your open portals',

    async execute(ctx) {
        const portalGuns = ctx.bot?.portalGuns;
        if (!portalGuns) return ctx.reply('Portal guns are not available.');

        const sub = String(ctx.args?.[0] || '').toLowerCase();
        if (sub === 'clear' || sub === 'remove') {
            const cleared = portalGuns.clear(ctx.username);
            return ctx.reply(cleared
                ? 'Removed your portal guns and closed your portals.'
                : 'You have no portal guns.');
        }
        if (sub === 'status') {
            const open = portalGuns.status(ctx.username);
            return ctx.reply(`Your portals: I ${open[0] ? 'open' : 'closed'}, II ${open[1] ? 'open' : 'closed'}.`);
        }
        if (sub && sub !== 'get' && sub !== 'give') {
            return (typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`));
        }

        const result = portalGuns.give(ctx.username);
        if (!result.ok) return ctx.reply(result.error || 'Could not give the portal guns.');
        return ctx.reply(`Gave ${result.name} two portal guns. Right-click the sticks to shoot; walk into one portal to exit the other.`);
    }
};
