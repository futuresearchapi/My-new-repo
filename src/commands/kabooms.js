'use strict';

const { COLOR } = require('../style');

// The server list the bot joins from, shown to a player: every server the API
// carries, with its name, the address to type, premium or offline mode, the auth
// plugin in front of it, whether it is down, and the players/version of its last
// ping.
//
// The list is not the only source. `kabooms <server>` and `kabooms ping` ask the
// servers themselves with the same status ping `mcserver` uses, so a player
// reading a stale last_success sees what the server answers now.

const mc = require('minecraft-protocol');
const { DEFAULT_URL, addressOf, entryRoute, fetchList } = require('../discovery');
const { withNotice } = require('../notice');
const { motdOf, summaryParts } = require('./mcserver');

const LIST_TIMEOUT_MS = 10000;
const CLOSE_TIMEOUT_MS = 8000;
const PONG_TIMEOUT_MS = 3000;
const PING_WORDS = ['ping', 'status'];

function listUrl(config) {
    const url = config?.minecraft?.discovery?.url;
    return typeof url === 'string' && url.trim() ? url.trim() : DEFAULT_URL;
}

function whereOf(entry) {
    const address = addressOf(entry);
    if (!address) return '?';
    return `${address.host}${address.port === 25565 ? '' : `:${address.port}`}`;
}

function nameOf(entry) {
    return String(entry?.metadata?.name || '').trim() || whereOf(entry);
}

function modeOf(entry) {
    const premium = entry?.metadata?.premium === true;
    return { text: premium ? 'premium' : 'offline', color: premium ? COLOR.bad : COLOR.good };
}

function apiPing(entry) {
    return entry?.metadata?.ping?.data || null;
}

function lastSeen(entry) {
    const at = Number(entry?.metadata?.ping?.last_success);
    if (!Number.isFinite(at) || at <= 0) return 'never';
    return `${new Date(at).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

// Everything the list itself knows about one server, one fact per line: it is
// what a hover shows, so nothing has to be guessed from the one-line summary.
function detailOf(entry) {
    const metadata = entry?.metadata || {};
    const route = entryRoute(entry);
    const ping = apiPing(entry) || {};
    const lines = [`address: ${whereOf(entry)}`];

    if (route?.fakeHost && route.fakeHost !== route.host) lines.push(`answers as: ${route.fakeHost}`);
    lines.push(metadata.premium === true ? 'premium: paid accounts only' : 'premium: no (offline mode)');
    if (metadata.auth_plugin) lines.push(`auth plugin: ${metadata.auth_plugin}`);
    if (metadata.down === true) lines.push('down: yes');
    if (ping.version?.name) {
        lines.push(`version: ${ping.version.name}${ping.version.protocol ? ` (protocol ${ping.version.protocol})` : ''}`);
    }
    if (ping.players) lines.push(`players: ${ping.players.online ?? 0}/${ping.players.max ?? 0}`);
    lines.push(`last ping: ${lastSeen(entry)}`);
    return lines.join('\n');
}

function pingEntry(entry) {
    const address = addressOf(entry);
    if (!address) throw new Error('the list has no address for it');
    return mc.ping({
        host: address.host,
        port: address.port,
        closeTimeout: CLOSE_TIMEOUT_MS,
        noPongTimeout: PONG_TIMEOUT_MS
    });
}

function matches(entry, query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return true;
    const name = nameOf(entry).toLowerCase();
    const route = entryRoute(entry);
    return name.includes(needle)
        || whereOf(entry).toLowerCase().includes(needle)
        || String(route?.registered || '').includes(needle);
}

// The closest name wins: an exact server name, then an exact address, and only
// then a name that merely contains what was typed.
function findEntry(entries, query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return null;
    return entries.find(entry => nameOf(entry).toLowerCase() === needle)
        || entries.find(entry => whereOf(entry).toLowerCase() === needle)
        || entries.find(entry => String(entryRoute(entry)?.registered || '') === needle)
        || entries.find(entry => matches(entry, needle))
        || null;
}

// One line of a mass ping, built from what the server answered rather than from
// the list: players, version and latency are its own.
async function pingLine(entry) {
    const hover = [whereOf(entry), detailOf(entry)].join('\n');
    try {
        const info = await pingEntry(entry);
        const players = info?.players || {};
        const version = info?.version?.name || 'unknown';
        const latency = Number.isFinite(info?.latency) ? `${info.latency}ms` : '?';
        const motd = motdOf(info);
        const detail = [hover, motd ? `motd: ${motd}` : ''].filter(Boolean).join('\n');

        return [
            { text: `\n${nameOf(entry)}`, color: COLOR.label, hover: { text: detail } },
            { text: ' - ', color: COLOR.hint },
            { text: `${players.online ?? 0}/${players.max ?? 0} online`, color: COLOR.good, hover: { text: detail } },
            { text: ` - ${version} - ${latency}`, color: COLOR.note }
        ];
    } catch (error) {
        return [
            { text: `\n${nameOf(entry)}`, color: COLOR.hint, hover: { text: hover } },
            { text: ' - ', color: COLOR.hint },
            { text: 'no answer', color: COLOR.bad, hover: { text: `${hover}\n${error?.message || error}` } }
        ];
    }
}

module.exports = {
    name: 'kabooms',
    aliases: ['kbm'],
    description: 'List the Kaboom servers from the server list, or ping one',
    usage: 'kabooms [ping|<server>]',
    level: 'public',

    async execute(ctx) {
        let args = ctx.args.slice();
        const pingAll = PING_WORDS.includes(String(args[0] || '').toLowerCase());
        if (pingAll) args = args.slice(1);
        const query = args.join(' ').trim();

        let list;
        try {
            list = await withNotice(
                ctx,
                'Reading the server list...',
                () => fetchList({ url: listUrl(ctx.config), timeoutMs: LIST_TIMEOUT_MS })
            );
        } catch (error) {
            return ctx.reply(`Could not read the server list: ${error?.message || error}`);
        }

        const entries = list
            .filter(entry => entryRoute(entry))
            .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
        if (!entries.length) return ctx.reply('The server list has no servers on it.');

        // Every listed server asked directly, in parallel: the API's last ping
        // can be hours old, this is what each server answers right now.
        if (pingAll) {
            const targets = entries.filter(entry => matches(entry, query));
            if (!targets.length) return ctx.reply(`No listed server matches "${query}".`);

            const lines = await withNotice(
                ctx,
                `Pinging ${targets.length} server(s)...`,
                () => Promise.all(targets.map(pingLine))
            );
            const parts = [{ text: `Kabooms ping (${targets.length})`, color: COLOR.heading }];
            for (const line of lines) parts.push(...line);
            return ctx.reply(parts);
        }

        // One server: the list's facts around the ping it answers now.
        if (query) {
            const entry = findEntry(entries, query);
            if (!entry) return ctx.reply(`No listed server matches "${query}".`);

            const address = addressOf(entry);
            const started = Date.now();
            let info;
            try {
                info = await withNotice(ctx, `Pinging ${nameOf(entry)}...`, () => pingEntry(entry));
            } catch (error) {
                return ctx.reply(`${nameOf(entry)} (${whereOf(entry)}) did not answer: ${error?.message || error}`);
            }

            const metadata = entry.metadata || {};
            const parts = [{ text: nameOf(entry), color: COLOR.heading }, { text: ' ' }, modeOf(entry)];
            if (metadata.auth_plugin) parts.push({ text: ` auth ${metadata.auth_plugin}`, color: 'yellow' });
            parts.push({ text: '\n' }, ...summaryParts(address, info, Date.now() - started));
            return ctx.reply(parts);
        }

        const parts = [
            { text: `Kabooms (${entries.length})`, color: COLOR.heading },
            { text: ` - ${ctx.prefix}kabooms <server>, or ${ctx.prefix}kabooms ping`, color: COLOR.hint }
        ];

        for (const entry of entries) {
            const metadata = entry.metadata || {};
            const ping = apiPing(entry) || {};
            const players = ping.players || {};
            const address = whereOf(entry);
            const hover = detailOf(entry);
            // The list's word on it is only a claim: a server it marks down can
            // be up again by now, which is what the ping modes are for.
            const up = metadata.down !== true;
            const copy = { action: 'copy_to_clipboard', value: address };

            parts.push({
                text: `\n${nameOf(entry)}`,
                color: up ? COLOR.label : COLOR.hint,
                click: copy,
                hover: { text: hover }
            });
            parts.push({ text: ' - ', color: COLOR.hint });
            parts.push({ text: address, color: COLOR.note, click: copy, hover: { text: hover } });
            parts.push({ text: ' - ', color: COLOR.hint });
            parts.push(modeOf(entry));

            if (metadata.auth_plugin) {
                parts.push({ text: ` - auth ${metadata.auth_plugin}`, color: 'yellow' });
            }
            if (!up) {
                parts.push({ text: ' - down', color: COLOR.bad });
            } else {
                const count = Number(players.online) || 0;
                parts.push({ text: ` - ${count} online`, color: count > 0 ? COLOR.good : COLOR.note });
            }
            if (ping.version?.name) parts.push({ text: ` - ${ping.version.name}`, color: COLOR.hint });
        }

        ctx.reply(parts);
    }
};

module.exports.listUrl = listUrl;
module.exports.detailOf = detailOf;
module.exports.findEntry = findEntry;
module.exports.matches = matches;
module.exports.nameOf = nameOf;
module.exports.pingEntry = pingEntry;
module.exports.whereOf = whereOf;
