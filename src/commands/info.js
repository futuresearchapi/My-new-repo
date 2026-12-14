'use strict';

// Two pages about the bot itself, one setting per line.
//
//   info          the version, the commit, and whether the files on disk are
//                 still the ones this process loaded
//   info server   the server, the core, the connection, memory and host load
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

// Only the bots that hold a live connection count here. A configured bot that
// is down is not one of them; `info server` shows the whole list.
function connectedBots(ctx) {
    const bots = ctx.bots instanceof Map
        ? [...ctx.bots.values()]
        : (ctx.bot ? [ctx.bot] : []);
    return bots.filter(bot => bot?.state === 'ready').length;
}

function allBots(ctx) {
    if (ctx.bots instanceof Map && ctx.bots.size) return ctx.bots.size;
    return 1;
}

function serverInfo(ctx) {
    const bot = ctx.bot;
    const memory = process.memoryUsage();
    const load = os.loadavg().map(value => value.toFixed(2)).join('/');
    const address = serverLabel(bot.server);
    const ready = bot.core?.ready === true;
    const since = bot.connectedAt;

    ctx.reply([
        `&7server: &f${bot.id} on ${address}`,
        `&7core: ${ready ? '&aready' : '&cnot ready'}`,
        since
            ? `&7connected: &f${formatDuration((Date.now() - since) / 1000)}`
            : '&7connected: &cnot connected',
        `&7bots: &f${allBots(ctx)}`,
        `&7ram: &f${megabytes(memory.rss)} &8(heap ${megabytes(memory.heapUsed)}/${megabytes(memory.heapTotal)})`,
        `&7cpu cores: &f${os.cpus().length}`,
        `&7load: &f${load}`
    ].join('\n'));
}

function botInfo(ctx) {
    const build = commit();
    const restarted = restartState();

    ctx.reply([
        `&7version: &fvbot v${version()}${build.commit ? ` &8(${build.commit})` : ''}`,
        `&7needs restart: ${restarted.changed ? '&ctrue' : '&afalse'}` +
            ` &8(${restarted.changed ? 'the code on disk is newer' : 'the code matches'})`,
        `&7bots: &f${connectedBots(ctx)} &8connected`,
        `&7node: &f${process.version}`,
        `&7uptime: &f${formatDuration(process.uptime())}`
    ].join('\n'));
}

module.exports = {
    name: 'info',
    aliases: ['i'],
    description: 'Show bot and host system information',
    usage: 'info [server]',
    level: 'public',
    hover: 'server: server, core, connection, memory and host load\n' +
        'No argument: version, commit, and whether a restart is needed to run the code on disk',

    async execute(ctx) {
        const sub = String(ctx.args?.[0] || '').toLowerCase();
        if (!sub || sub === 'bot') return botInfo(ctx);
        if (sub === 'server') return serverInfo(ctx);
        return ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`);
    }
};
