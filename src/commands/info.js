'use strict';

// Two pages about the bot itself, one setting per line.
//
//   info          the version, the commit, and whether the files on disk are
//                 still the ones this process loaded
//   info server   the server, the core, the connection, memory and host load
//
// Each line starts with an atlas sprite (an animated one where the game has
// one), so the pages read like a list. A server older than 1.21.9 gets a plain
// character instead.
//
// The deploy copies files to the host but does not restart the bot, so the
// answer to "restart needed?" comes from comparing a fingerprint of the code
// taken at start-up with the one on disk now.

const os = require('node:os');
const { serverLabel } = require('../minecraft/address');
const { formatDuration } = require('./uptime');
const { version, commit, restartState } = require('../version');
const { icon } = require('../icons');
const { COLOR, marker } = require('../style');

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

// "&7label: &fvalue" with an icon in front, on its own line.
function lines(ctx) {
    const parts = [];
    const version = ctx.bot?.client?.version;
    // The first part of every line is its label; it takes the label colour so
    // no call has to repeat it.
    const add = (name, first, ...rest) => {
        parts.push(marker(), icon(name, version), { text: ' ', color: COLOR.hint },
            { ...first, color: COLOR.label }, ...rest, { text: '\n' });
    };
    return { parts, add };
}

function serverInfo(ctx) {
    const bot = ctx.bot;
    const memory = process.memoryUsage();
    const load = os.loadavg().map(value => value.toFixed(2)).join('/');
    const address = serverLabel(bot.server);
    const ready = bot.core?.ready === true;
    const since = bot.connectedAt;

    const { parts, add } = lines(ctx);
    add('server', { text: 'server: ', color: COLOR.note }, { text: `${bot.id} on ${address}`, color: COLOR.value });
    add('core', { text: 'core: ', color: COLOR.note },
        ready ? { text: 'ready', color: COLOR.good } : { text: 'not ready', color: COLOR.bad });
    add('connected', { text: 'connected: ', color: COLOR.note },
        since
            ? { text: formatDuration((Date.now() - since) / 1000), color: COLOR.value }
            : { text: 'not connected', color: COLOR.bad });
    add('bots', { text: 'bots: ', color: COLOR.note }, { text: String(allBots(ctx)), color: COLOR.value });
    add('ram', { text: 'ram: ', color: COLOR.note },
        { text: `${megabytes(memory.rss)} `, color: COLOR.value },
        { text: `(heap ${megabytes(memory.heapUsed)}/${megabytes(memory.heapTotal)})`, color: COLOR.hint });
    add('cpu', { text: 'cpu cores: ', color: COLOR.note }, { text: String(os.cpus().length), color: COLOR.value });
    add('load', { text: 'load: ', color: COLOR.note }, { text: load, color: COLOR.value });

    ctx.reply(parts);
}

function botInfo(ctx) {
    const build = commit();
    const restarted = restartState();

    const { parts, add } = lines(ctx);
    add('version', { text: 'version: ', color: COLOR.note },
        { text: `vbot v${version()}`, color: COLOR.value },
        ...(build.commit ? [{ text: ` (${build.commit})`, color: COLOR.hint }] : []));
    add('restart', { text: 'needs restart: ', color: COLOR.note },
        restarted.changed ? { text: 'true', color: COLOR.bad } : { text: 'false', color: COLOR.good },
        {
            text: restarted.changed ? ' (the code on disk is newer)' : ' (the code matches)',
            color: COLOR.hint
        });
    add('bots', { text: 'bots: ', color: COLOR.note },
        { text: `${connectedBots(ctx)} `, color: COLOR.value },
        { text: 'connected', color: COLOR.hint });
    add('node', { text: 'node: ', color: COLOR.note }, { text: process.version, color: COLOR.value });
    add('uptime', { text: 'uptime: ', color: COLOR.note },
        { text: formatDuration(process.uptime()), color: COLOR.value });

    ctx.reply(parts);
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
