'use strict';

module.exports = {
    name: 'announcejoins',
    aliases: ['joinannounce', 'announcejoin', 'joins', 'aj'],
    description: 'Toggle join and leave announcements for this server',
    usage: 'announcejoins',
    level: 'admin',

    async execute(ctx) {
        const announcer = ctx.bot?.joinAnnouncer;
        if (!announcer) return ctx.reply('Join announcements are not available.');

        const enabled = announcer.toggle();
        return ctx.reply(enabled
            ? `Join and leave announcements enabled for ${ctx.bot.id}.`
            : `Join and leave announcements disabled for ${ctx.bot.id}.`);
    }
};
