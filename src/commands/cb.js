'use strict';

module.exports = {
    name: 'cb',
    aliases: ['c'],
    description: 'Run a command through the core (no output read back)',
    usage: 'cb <command>',
    level: 'public',

    async execute(ctx) {
        const core = ctx.bot.core;
        if (!core) return ctx.reply('Core is not loaded.');

        const command = ctx.argString.replace(/^\//, '').trim();
        if (!command) return ctx.reply(core.miniStatusParts());
        // sudo is never run, whatever the rank: it would let this account act as
        // another one.
        if (ctx.blocked?.(command)) return ctx.reply('sudo is blocked; the command was not run.');

        return ctx.reply(core.run(command)
            ? 'Sent through the core.'
            : 'The core could not take that command right now.');
    }
};
