'use strict';

const { COLOR } = require('../style');

const { levelName } = require('../permissions');
const { icon } = require('../icons');

module.exports = {
    name: 'core',
    aliases: ['co'],
    description: 'Run a command through the core command blocks, or manage it',
    usage: 'core [status|reset|refill|<command>]',
    level: 'public',

    async execute(ctx) {
        const core = ctx.bot.core;
        if (!core) {
            ctx.reply('Core is not loaded.');
            return;
        }

        const first = String(ctx.args[0] || 'status').toLowerCase();

        if (first === 'status' || !ctx.argString) {
            ctx.reply([
                icon(core.ready ? 'core' : 'warn', ctx.bot?.client?.version),
                { text: ' ' },
                ...core.miniStatusParts()
            ]);
            return;
        }

        if (first === 'reset') {
            const placed = core.reset(ctx.bot.position);
            ctx.reply(placed ? core.statusParts() : 'No position seen yet; move the bot first.');
            return;
        }

        if (first === 'refill') {
            // Forced, so it runs even while another refill is settling. It goes
            // through a block, or as chat only when the config allows that.
            const started = core.refill('command', { force: true });
            ctx.reply(started ? 'Refilling the core.' : 'Core refill is disabled or the area is not placed.');
            return;
        }

        // A tracked run also asks the server for the block's LastOutput, so the
        // answer is what the command printed instead of a bare "ran". The
        // block only keeps the last line it printed, which is a property of
        // command blocks, not of this command.
        if (core.ready === true && typeof core.runTracked === 'function') {
            const started = Date.now();
            const output = await core.runTracked(ctx.argString);
            const took = `${Date.now() - started}ms`;
            const text = output === null ? '' : String(output).replace(/\s+/g, ' ').trim();

            if (output === null) {
                ctx.reply(`Ran in a core block as ${levelName(ctx.level)} (${took}), but the block did not answer.`);
                return;
            }
            if (!text) {
                ctx.reply(`Ran in a core block as ${levelName(ctx.level)} (${took}). It printed nothing.`);
                return;
            }
            const shown = text.length > 400 ? `${text.slice(0, 400)}...` : text;
            ctx.reply(`Ran in a core block as ${levelName(ctx.level)} (${took}).\n&7output: &f${shown}`);
            return;
        }

        const cell = core.run(ctx.argString);
        if (!cell) {
            ctx.reply('Could not write to the core.');
            return;
        }
        ctx.logger.debug(`core ran "${ctx.argString}" at ${cell.x} ${cell.y} ${cell.z}`);
        ctx.reply(`Ran in a core block as ${levelName(ctx.level)}.`);
    }
};
