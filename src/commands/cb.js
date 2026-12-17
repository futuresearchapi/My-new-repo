'use strict';

const { cleanName } = require('../filter');
const { levelName } = require('../permissions');

// One command per online player: `$name` and `$uuid` are replaced per player,
// and `$regex:pattern` narrows who the command runs on. The bot itself is never
// a target. Without any placeholder the command runs once. Every run goes
// through runTracked, so the command block's output comes back.
const MAX_PLAYERS = 100;
const PER_PLAYER = /\$(?:name|uuid)\b/i;

function onlinePlayers(bot) {
    const online = bot.online instanceof Map ? [...bot.online.values()] : [];
    const self = cleanName(bot.server?.username);
    return online.filter(player => player?.name && cleanName(player.name) !== self);
}

function outputText(output) {
    if (output === null || output === undefined) return '';
    return String(output).replace(/\s+/g, ' ').trim();
}

module.exports = {
    name: 'cb',
    aliases: ['c'],
    description: 'Run a command through the core, read the output back, and replace $name or $uuid',
    usage: 'cb <command>',
    level: 'public',
    hover: [
        'Placeholders: $name and $uuid, replaced for each online player',
        '$regex:pattern filters which online players are used',
        'The command is always run with runTracked, and its output is shown.'
    ],

    async execute(ctx) {
        const bot = ctx.bot;
        const core = bot?.core;
        if (!core) return ctx.reply('Core is not loaded.');

        let template = String(ctx.argString ?? '').trim().replace(/^\/+/, '');
        if (!template) return ctx.reply(core.miniStatusParts());
        if (core.ready !== true || typeof core.runTracked !== 'function') {
            return ctx.reply('Core is not ready.');
        }

        const filter = /\$regex:(\S+)/i.exec(template);
        if (filter) {
            try {
                new RegExp(filter[1], 'i');
            } catch {
                return ctx.reply(`Invalid regex: ${filter[1]}`);
            }
            template = template.replace(/\$regex:\S+/i, '').replace(/\s+/g, ' ').trim();
            if (!template) return ctx.help(this.name);
        }

        const usesName = /\$name\b/i.test(template);
        const usesUuid = /\$uuid\b/i.test(template);

        if (!filter && !usesName && !usesUuid) {
            const started = Date.now();
            const output = await core.runTracked(template);
            const took = `${Date.now() - started}ms`;
            const text = outputText(output);
            if (output === null || output === undefined) {
                return ctx.reply(`Ran in a core block as ${levelName(ctx.level)} (${took}), but the block did not answer.`);
            }
            if (!text) {
                return ctx.reply(`Ran in a core block as ${levelName(ctx.level)} (${took}). It printed nothing.`);
            }
            const shown = text.length > 400 ? `${text.slice(0, 400)}...` : text;
            return ctx.reply(`Ran in a core block as ${levelName(ctx.level)} (${took}).\n&7output: &f${shown}`);
        }

        let players = onlinePlayers(bot);
        if (!players.length) return ctx.reply('Nobody else is online.');

        if (filter) {
            const pattern = new RegExp(filter[1], 'i');
            players = players.filter(player => pattern.test(player.name));
            if (!players.length) return ctx.reply(`Nobody online matches $regex:${filter[1]}.`);
            if (!usesName && !usesUuid) template = `${template} $name`;
        }

        const targets = players.slice(0, MAX_PLAYERS);
        const lines = [];
        let answered = 0;
        const started = Date.now();
        for (const player of targets) {
            const name = player.name;
            const uuid = player.uuid || (typeof bot.uuidFor === 'function' ? bot.uuidFor(name) : null) || 'unknown';
            const command = template.replace(/\$name\b/gi, name).replace(/\$uuid\b/gi, uuid);
            const output = await core.runTracked(command);
            const text = outputText(output);
            if (output === null || output === undefined) {
                lines.push(`${name}: &8no answer`);
            } else {
                answered += 1;
                lines.push(`${name}: &f${text || '&8(no output)'}`);
            }
        }

        if (!answered) return ctx.reply('The core could not take the command.');
        const took = `${Date.now() - started}ms`;
        const shown = lines.slice(0, 12);
        const rest = lines.length > shown.length ? `\n&8(+${lines.length - shown.length} more)` : '';
        return ctx.reply(
            `Ran on ${targets.length}/${players.length} player(s) as ${levelName(ctx.level)} (${took}).\n` +
            `&7output:\n${shown.join('\n')}${rest}`
        );
    }
};
