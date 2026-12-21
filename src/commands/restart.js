'use strict';

// Owner-only full restart. The cores are cleared first so no command blocks are
// left behind, then the process exits with a non-stop code so the supervisor
// starts a fresh process and loads the current files from disk.

const RESTART_EXIT_CODE = 43;
const EXIT_DELAY_MS = 1500;

module.exports = {
    name: 'restart',
    aliases: ['rs'],
    description: 'Clear the cores and restart the bot process to load the current files',
    usage: 'restart',
    level: 'owner',

    async execute(ctx) {
        const core = ctx.bot.core;
        const cleared = [];
        if (core?.fillItem?.clear?.()) cleared.push('mini core');
        if (core?.clear?.()) cleared.push('core');

        ctx.reply(
            `Cleared ${cleared.length ? `the ${cleared.join(' and ')}` : 'nothing that was still standing'} ` +
            '- restarting the bot to load the current files.'
        );

        // Hold the process open for the reply and the cleanup fills, then exit
        // non-zero so the supervisor starts it again.
        setTimeout(() => process.exit(RESTART_EXIT_CODE), EXIT_DELAY_MS);
    }
};

module.exports.RESTART_EXIT_CODE = RESTART_EXIT_CODE;
