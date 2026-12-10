'use strict';

// Run a Minecraft command on another server, or on every configured bot. The
// command is not a vbot command: it goes over the target bot's core command
// block, the same door `cb` uses, so the server receives it as one of its own
// commands. Replies are not read back; use the target server's chat for that.

module.exports = {
    name: 'netcmd',
    aliases: ['nc'],
    description: 'Run a Minecraft command on another server, or on all of them',
    usage: 'netcmd <server|all> <command...>',
    level: 'admin',

    async execute(ctx) {
        const id = String(ctx.args[0] || '').trim().toLowerCase();
        const command = ctx.args.slice(1).join(' ').trim().replace(/^\/+/, '');
        if (!id || !command) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        if (!(ctx.bots instanceof Map) || !ctx.bots.size) {
            return ctx.reply('No servers configured.');
        }

        const everywhere = id === 'all';
        const targets = everywhere ? [...ctx.bots.values()] : [ctx.bots.get(id)];
        if (!targets[0]) {
            return ctx.reply(`No server "${id}". Available: all, ${[...ctx.bots.keys()].join(', ')}`);
        }

        // Each bot runs it through its own registry, so a bot that is offline or
        // has no core yet is reported instead of pretending the command went out.
        const sent = [];
        const skipped = [];
        for (const target of targets) {
            const name = target?.id || 'unknown';
            const registry = target?.registry || ctx.bot?.registry;
            const ran = target && target.state === 'ready' && registry?.runCommand
                ? registry.runCommand(target, command)
                : false;

            (ran ? sent : skipped).push(name);
        }

        if (!sent.length) {
            return ctx.reply(`No server took /${command}: ${skipped.join(', ')}`);
        }

        const where = everywhere ? `all ${sent.length} server(s)` : sent[0];
        const left = skipped.length ? ` Skipped: ${skipped.join(', ')}.` : '';
        return ctx.reply(`Sent /${command} to ${where}.${left}`);
    }
};
