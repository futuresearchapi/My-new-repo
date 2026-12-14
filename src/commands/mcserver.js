'use strict';

const { COLOR } = require('../style');

// Server status, the same thing NitoriBot's mcserver shows: the MOTD, version,
// protocol and player count a server answers before anyone logs in. It is a
// status ping, not a session - no name is used and nothing joins.
//
// Trusted rather than public: this opens an outbound connection to whatever
// address it is given, so it is not a tool for every player in chat.

const mc = require('minecraft-protocol');
const { flatten, toParts } = require('../minecraft/text');
const { withNotice } = require('../notice');

const HOST = /^[a-z0-9.-]+$/i;
const MAX_MOTD = 200;
const MAX_SAMPLE = 6;
const CLOSE_TIMEOUT_MS = 8000;
const PONG_TIMEOUT_MS = 3000;

function parseAddress(raw) {
    const text = String(raw || '').trim()
        .replace(/^minecraft:\/\//i, '')
        .replace(/^\/+|\/+$/g, '');
    if (!text) return null;

    let host = text;
    let port = 25565;
    const match = /^([^:]+):(\d{1,5})$/.exec(text);
    if (match) {
        host = match[1];
        port = Number(match[2]);
    }

    if (!host || host.length > 253 || !HOST.test(host)) return null;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
}

function motdOf(info) {
    if (!info?.description) return '';
    const text = typeof info.description === 'string'
        ? info.description
        : flatten(info.description);
    return String(text).replace(/\s+/g, ' ').trim().slice(0, MAX_MOTD);
}

// The MOTD keeps the colours the server sent: the ping answer is the same chat
// component a client draws on the server list. Whitespace is squashed and the
// line is capped, cutting at a character rather than dropping a whole run.
function motdParts(info, max = MAX_MOTD) {
    if (!info?.description) return [];

    const parts = [];
    let left = max;
    let started = false;

    for (const part of toParts(info.description)) {
        let text = part.text.replace(/\s+/g, ' ');
        if (!started) {
            text = text.replace(/^ /, '');
            if (!text) continue;
            started = true;
        }
        if (text.length > left) text = text.slice(0, left);
        if (!text) break;

        left -= text.length;
        parts.push({ ...part, text });
        if (left <= 0) break;
    }

    const last = parts[parts.length - 1];
    if (last) last.text = last.text.replace(/ $/, '');
    return parts.filter(part => part.text);
}

// One labelled field per line, so each fact can be read on its own: the host
// first, then what the server answered, then the MOTD with its own colours.
function summaryParts(address, info, elapsedMs) {
    const players = info?.players || {};
    const version = info?.version?.name || 'unknown';
    const protocol = info?.version?.protocol ?? '?';
    const latency = Number.isFinite(info?.latency) ? info.latency : elapsedMs;
    const sample = Array.isArray(players.sample)
        ? players.sample.map(entry => entry?.name).filter(Boolean).slice(0, MAX_SAMPLE)
        : [];

    const where = `${address.host}${address.port === 25565 ? '' : `:${address.port}`}`;
    const parts = [{
        text: [
            where,
            `version: ${version} (protocol ${protocol})`,
            `players: ${players.online ?? 0}/${players.max ?? 0}`,
            `latency: ${latency}ms`
        ].join('\n')
    }];

    // The names a server chose to send; many send none even when players are on.
    if (sample.length) parts.push({ text: `\nonline: ${sample.join(', ')}` });

    const motd = motdParts(info);
    if (motd.length) parts.push({ text: '\nmotd: ' }, ...motd);
    return parts;
}

function summary(address, info, elapsedMs) {
    return summaryParts(address, info, elapsedMs).map(part => part.text).join('');
}

module.exports = {
    name: 'mcserver',
    aliases: ['srvping'],
    description: 'Ping a Minecraft server for its MOTD, version and player count',
    usage: 'mcserver <host[:port]>',
    level: 'public',

    async execute(ctx) {
        const address = parseAddress(ctx.args[0]);
        if (!address) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        const started = Date.now();
        let info;
        try {
            info = await withNotice(
                ctx,
                `Pinging ${address.host}:${address.port}...`,
                () => mc.ping({
                    host: address.host,
                    port: address.port,
                    closeTimeout: CLOSE_TIMEOUT_MS,
                    noPongTimeout: PONG_TIMEOUT_MS
                })
            );
        } catch (error) {
            const reason = error?.message || String(error);
            return ctx.reply(`Could not ping ${address.host}:${address.port}: ${reason}`);
        }

        ctx.reply(summaryParts(address, info, Date.now() - started));
    }
};

module.exports.parseAddress = parseAddress;
module.exports.summary = summary;
module.exports.summaryParts = summaryParts;
module.exports.motdOf = motdOf;
module.exports.motdParts = motdParts;
