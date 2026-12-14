'use strict';

const { NAMES, levelName } = require('../permissions');
const { COLOR } = require('../style');

const RANK_COLOR = { public: COLOR.note, trusted: COLOR.good, admin: COLOR.bad, owner: 'light_purple' };
const COMMAND_COLOR = COLOR.label;

function usageOf(prefix, command) {
    return `${prefix}${command.usage || command.name}`;
}

// The other names a command answers to, so a short one is discoverable from the
// list instead of only from the source.
function aliasesOf(prefix, command) {
    if (!command.aliases?.length) return '';
    return `\naliases: ${command.aliases.map(alias => `${prefix}${alias}`).join(', ')}`;
}

// Clicking a command name opens its help instead of running it: nothing fires
// by accident, and the entry is a real button (the registry turns every
// suggestion into one).
function clickable(prefix, command) {
    return {
        text: command.name,
        color: COMMAND_COLOR,
        click: { action: 'suggest_command', value: `${prefix}help ${command.name}` },
        hover: { text: `${usageOf(prefix, command)}\n${command.description || 'no description'}${detailsOf(command)}${aliasesOf(prefix, command)}\nclick to open its help` }
    };
}

// A command that holds a set of variants - servercrash's methods, say - names
// them on its own. `hover` may be a string or a function of no arguments, and
// its lines are indented so they read as part of the entry, not as a new one.
function detailsLines(command) {
    const extra = typeof command.hover === 'function' ? command.hover() : command.hover;
    if (!extra) return [];
    return String(extra).split('\n').map(line => `  ${line}`);
}

function detailsOf(command) {
    const lines = detailsLines(command);
    return lines.length ? `\n${lines.join('\n')}` : '';
}

module.exports = {
    name: 'help',
    aliases: ['commands', 'h'],
    description: 'List the commands you can use',
    usage: 'help [command]',
    level: 'public',

    async execute(ctx) {
        const registry = ctx.bot.registry;

        if (ctx.args.length) {
            const command = registry.find(ctx.args[0]);
            if (!command) {
                ctx.reply(`No command "${ctx.args[0]}".`);
                return;
            }
            // A command above the asker's rank is not theirs to read: say what
            // it needs and stop, rather than showing them what it does.
            if (command.level > ctx.level) {
                ctx.reply(`${command.name} needs ${levelName(command.level)}; you are ${ctx.levelName}.`);
                return;
            }

            const usage = usageOf(ctx.prefix, command);
            // Suggest the command itself, ready to type, instead of copying the
            // usage line with its placeholders in it.
            const suggest = `${ctx.prefix}${command.name}`;
            const parts = [
                {
                    text: usage,
                    color: COMMAND_COLOR,
                    click: { action: 'suggest_command', value: suggest, noToken: true },
                    hover: { text: 'Click to suggest this command' }
                },
                { text: ' — ', color: COLOR.hint },
                { text: command.description || 'no description', color: COLOR.note },
                { text: ` [${levelName(command.level)}]`, color: RANK_COLOR[levelName(command.level)] }
            ];

            // The same variants the list's hover names, so opening the help is
            // not a step backwards from hovering it. The label is the one word
            // that stays aqua, as on the server's own pages.
            if (command.aliases?.length) {
                parts.push({ text: '\naliases: ', color: COLOR.label });
                parts.push({
                    text: command.aliases.map(alias => `${ctx.prefix}${alias}`).join(', '),
                    color: COLOR.hint
                });
            }

            const details = detailsLines(command);
            if (details.length) parts.push({ text: `\n${details.join('\n')}`, color: COLOR.hint });

            ctx.reply(parts);
            return;
        }

        // Only what the asker can actually run: their rank and the ones below
        // it. A rank above theirs is not listed at all.
        const all = registry.listFor(ctx.level);
        const parts = [
            { text: 'Commands', color: COLOR.heading },
            { text: ` (${all.length})`, color: COLOR.hint }
        ];

        for (const rank of NAMES) {
            const group = all.filter(command => levelName(command.level) === rank);
            if (!group.length) continue;

            parts.push({ text: `\n${rank}: `, color: RANK_COLOR[rank] });
            group.forEach((command, index) => {
                if (index) parts.push({ text: ' ', color: COLOR.hint });
                parts.push(clickable(ctx.prefix, command));
            });
        }

        ctx.reply(parts);
    }
};
