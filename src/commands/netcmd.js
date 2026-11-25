'use strict';

// Run a vbot command against another bot. NitoriBot's netcmd had the same idea
// (the implementation there was never finished); here the command goes through
// the same registry, so aliases, ranks and help all behave as they do locally.
//
// The caller's rank travels with the command; the reply is collected and sent
// back as one block, because the target server is not where the caller is
// standing.

const { flatten } = require('../minecraft/text');
const { levelName } = require('../permissions');
const { withNotice } = require('../notice');

const MAX_OUTPUT = 3000;

module.exports = {
    name: 'netcmd',
    aliases: ['nc'],
    description: 'Run a vbot command on another server',
    usage: 'netcmd <server> <command...>',
    level: 'admin',

    async execute(ctx) {
        const id = String(ctx.args[0] || '').trim().toLowerCase();
        const body = ctx.args.slice(1).join(' ').trim();
        if (!id || !body) return ctx.reply(`Usage: ${ctx.prefix}${this.usage}`);

        if (!(ctx.bots instanceof Map) || !ctx.bots.size) {
            return ctx.reply('No servers configured.');
        }

        const target = ctx.bots.get(id);
        if (!target) {
            return ctx.reply(`No server "${id}". Available: ${[...ctx.bots.keys()].join(', ')}`);
        }

        const [label, ...args] = body.split(/\s+/);
        const registry = ctx.bot?.registry || target.registry;
        const command = registry?.find?.(label);
        if (!command) return ctx.reply(`Unknown command "${label}" on ${target.id}.`);

        if (command.level > ctx.level) {
            return ctx.reply(`${command.name} needs ${levelName(command.level)}; you are ${ctx.levelName}.`);
        }

        // The target's own bot is the context, but the caller keeps their rank,
        // name and uuid: netcmd is a way to reach another server, not a way to
        // borrow someone else's permissions.
        const output = [];
        const collect = value => output.push(value);
        const sub = {
            ...ctx,
            bot: target,
            bots: ctx.bots,
            client: target.client,
            args,
            argString: args.join(' '),
            reply: collect,
            replyPrivate: collect,
            clickToken: (source, action) => (
                target.clickTokens ? target.clickTokens.register(source, action) : null
            ),
            run: text => registry.runCommand(target, text)
        };

        try {
            await withNotice(
                ctx,
                `Running ${command.name} on ${target.id}...`,
                () => command.execute(sub)
            );
        } catch (error) {
            return ctx.reply(`netcmd ${target.id} ${command.name}: ${error?.message || error}`);
        }

        const lines = output
            .map(value => flatten(value))
            .map(text => String(text).trim())
            .filter(Boolean);

        const text = lines.join('\n').slice(0, MAX_OUTPUT);
        return ctx.reply(text || `netcmd ${target.id}: ${command.name} ran.`);
    }
};
