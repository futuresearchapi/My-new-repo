'use strict';

// Two pages about the bot itself.
//
//   info          the version, the commit, and whether the files on disk are
//                 still the ones this process loaded
//   info server   the connection, ping, memory and host load it always showed
//
// The deploy copies files to the host but does not restart the bot, so the
// answer to "restart needed?" comes from comparing a fingerprint of the code
// taken at start-up with the one on disk now.

const os = require('node:os');
const { serverLabel } = require('../minecraft/address');
const { formatDuration } = require('./uptime');
const { version, commit, restartState } = require('../version');

function megabytes(bytes) {
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function serverInfo(ctx) {
    const bot = ctx.bot;
    const memory = process.memoryUsage();
    const load = os.loadavg().map(value => value.toFixed(2)).join('/');
    const ping = typeof bot.client?.latency === 'number' && bot.client.latency > 0
        ? `${Math.round(bot.client.latency)}ms`
        : 'n/a';
    const uptime = bot.connectedAt
        ? `${Math.round((Date.now() - bot.connectedAt) / 1000)}s connected`
        : 'not connected';
    const address = serverLabel(bot.server);

    ctx.reply(
        `${bot.id} (${address}) | ${bot.state} | ${uptime} | ping ${ping}` +
        ` | bots ${ctx.bots?.size ?? 1}` +
        ` | ram ${megabytes(memory.rss)} (heap ${megabytes(memory.heapUsed)}/${megabytes(memory.heapTotal)})` +
        ` | cpu ${os.cpus().length} cores, load ${load}` +
        ` | process ${Math.round(process.uptime())}s`
    );
}

function botInfo(ctx) {
    const build = commit();
    const restarted = restartState();
    const parts = [
        `vbot v${version()}${build.commit ? ` (${build.commit})` : ''}`,
        restarted.changed
            ? `code on disk is newer (${restarted.current}); restart needed`
            : 'code on disk matches the running code',
        `node ${process.version}`,
        `process up ${formatDuration(process.uptime())}`,
        `bots ${ctx.bots?.size ?? 1}`
    ];
    ctx.reply(parts.join(' | '));
}

module.exports = {
    name: 'info',
    aliases: ['i'],
    description: 'Show bot and host system information',
    usage: 'info [server]',
    level: 'public',
    hover: 'server: connection, ping, memory and host load\n' +
        'No argument: version, commit, and whether a restart is needed to run the code on disk',

    async execute(ctx) {
        const sub = String(ctx.args?.[0] || '').toLowerCase();
        if (!sub || sub === 'bot') return botInfo(ctx);
        if (sub === 'server') return serverInfo(ctx);
        return ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`);
    }
};
