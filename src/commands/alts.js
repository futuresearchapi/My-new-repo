'use strict';

const { looksLikeIp } = require('../ip');
const { withNotice } = require('../notice');

const MAX_IPS = 8;
const MAX_ALTS = 10;
const MAX_SERVERS = 3;
const ONLINE_COLOUR = 'green';
const IP_COLOUR = 'aqua';

function timeAgo(ms) {
    if (!ms) return 'unknown';
    const diff = Math.max(0, Date.now() - Number(ms));
    const units = [['d', 86400000], ['h', 3600000], ['m', 60000], ['s', 1000]];
    for (const [label, size] of units) {
        if (diff >= size) return `${Math.floor(diff / size)}${label} ago`;
    }
    return 'just now';
}

function onlineNames(bot) {
    return new Set(bot.online instanceof Map ? bot.online.keys() : []);
}

function nameHover(bot, name, hint) {
    const known = bot?.versions?.versionFor?.(name);
    const lines = [hint];
    const servers = bot?.store?.serversFor?.(name) || [];
    if (servers.length) {
        const [latest, ...others] = servers;
        lines.push(`last seen on: ${latest.server_id} (${timeAgo(latest.last_seen)})`);
        if (others.length) {
            lines.push(`also on: ${others.slice(0, MAX_SERVERS).map(row => `${row.server_id} (${timeAgo(row.last_seen)})`).join(', ')}`);
        }
    }
    if (known?.version) {
        lines.push(known.at ? `last known version: ${known.version} (${timeAgo(known.at)})` : `last known version: ${known.version}`);
    }
    const online = bot?.online instanceof Map && bot.online.has(name.toLowerCase());
    if (online) {
        const ping = bot?.pingLookup?.msFor?.(name);
        if (ping) lines.push(`ping: ${ping.ms}ms`);
        else bot?.pingLookup?.queue?.(name);
    }
    return { text: lines.join('\n') };
}

function account({ name, prefix, bot }) {
    return {
        text: name,
        color: 'white',
        hover: nameHover(bot, name, `Show the addresses of ${name}`),
        click: { action: 'suggest_command', value: `${prefix}alts ${name}` }
    };
}

async function byPlayer(ctx, player) {
    const lookup = ctx.bot.ipLookup;
    const known = lookup ? lookup.historyFor(player) : [];
    const ips = known.length ? known : [];

    const parts = [
        { text: 'alts ', color: 'gold' },
        { text: player, color: 'white', hover: nameHover(ctx.bot, player, `Show the addresses of ${player}`) },
        { text: ips.length ? ` — ${ips.length} address(es)` : ' — no addresses stored yet', color: 'gray' }
    ];

    if (!ips.length) {
        parts.push({
            text: lookup?.usable ? '\nCould not read one back from the lookup command.' : '\nIP lookup is off in config (alts.lookupCommand).',
            color: 'dark_gray'
        });
        ctx.reply(parts);
        return;
    }

    const online = onlineNames(ctx.bot);
    for (const row of ips.slice(0, MAX_IPS)) {
        const others = ctx.store.playersForIp(row.ip)
            .filter(entry => entry.name && entry.name.toLowerCase() !== player.toLowerCase());

        parts.push({ text: '\n' });
        parts.push({
            text: row.ip,
            color: IP_COLOUR,
            hover: { text: `Show every account on ${row.ip}` },
            click: { action: 'suggest_command', value: `${ctx.prefix}alts ${row.ip}` }
        });
        parts.push({ text: ` (${timeAgo(row.last_seen)})`, color: 'dark_gray' });

        if (!others.length) {
            parts.push({ text: ' — no other accounts', color: 'dark_gray' });
            continue;
        }

        parts.push({ text: ' — also ', color: 'gray' });
        others.slice(0, MAX_ALTS).forEach((other, index) => {
            if (index) parts.push({ text: ', ', color: 'dark_gray' });
            const entryPart = account({ name: other.name, prefix: ctx.prefix, bot: ctx.bot });
            if (online.has(other.name.toLowerCase())) {
                entryPart.color = ONLINE_COLOUR;
                entryPart.hover.text += ' (online)';
            }
            parts.push(entryPart);
        });
        if (others.length > MAX_ALTS) {
            parts.push({ text: ` +${others.length - MAX_ALTS} more`, color: 'dark_gray' });
        }
    }

    ctx.reply(parts);
}

function byIp(ctx, ip) {
    const accounts = ctx.store.playersForIp(ip);
    const parts = [
        { text: 'ip ', color: 'gold' },
        { text: ip, color: IP_COLOUR },
        { text: accounts.length ? ` — ${accounts.length} account(s)` : ' — nobody seen', color: 'gray' }
    ];

    const online = onlineNames(ctx.bot);
    for (const row of accounts.slice(0, MAX_ALTS)) {
        const name = row.name || '(unknown)';
        const isOnline = online.has(name.toLowerCase());
        parts.push({ text: '\n' });
        parts.push(account({ name, prefix: ctx.prefix, bot: ctx.bot }));
        parts.push({ text: ` ${timeAgo(row.last_seen)}`, color: 'dark_gray' });
        if (isOnline) parts.push({ text: ' (online)', color: ONLINE_COLOUR });
    }

    if (accounts.length > MAX_ALTS) {
        parts.push({ text: `\n+${accounts.length - MAX_ALTS} more`, color: 'dark_gray' });
    }

    ctx.reply(parts);
}

// MiniMessage (Kaboom Extras) rendering: heads, hex colours, hover/click.
function mmColor(hex, text) { return `<color:${hex}>${text}</color>`; }

function mmByPlayer(ctx, player, ips) {
    const online = onlineNames(ctx.bot);
    let msg = `<gold>alts</gold> ${mmColor('#ffffff', player)} <gray>— ${ips.length} address(es)</gray>`;
    if (!ips.length) {
        const lookup = ctx.bot.ipLookup;
        msg += `\n<dark_gray>${lookup?.usable ? 'Could not read one back from the lookup command.' : 'IP lookup is off in config (alts.lookupCommand).'}</dark_gray>`;
        return msg;
    }
    for (const row of ips.slice(0, MAX_IPS)) {
        const others = ctx.store.playersForIp(row.ip)
            .filter(e => e.name && e.name.toLowerCase() !== player.toLowerCase());
        const ipColor = online.has(player.toLowerCase()) ? '#ffff55' : '#55ffff';
        const ipCmd = `${ctx.prefix}alts ${row.ip}`;
        const ipToken = (typeof ctx.clickToken === 'function') ? ctx.clickToken('alts', clicker => (ctx.bot?.runSuggestion ? ctx.bot.runSuggestion(ipCmd, clicker) : null)) : null;
        const ipClick = ipToken ? `run_command:'${ipToken}'` : `suggest_command:'${ipCmd}'`;
        msg += `\n<click:${ipClick}><hover:show_text:'Show every account on ${row.ip}'>${mmColor(ipColor, row.ip)}</hover></click> <dark_gray>(${timeAgo(row.last_seen)})</dark_gray>`;
        if (!others.length) { msg += ` <dark_gray>— no other accounts</dark_gray>`; continue; }
        msg += ` <gray>— also</gray> `;
        others.slice(0, MAX_ALTS).forEach((other, index) => {
            if (index) msg += `<dark_gray>, </dark_gray>`;
            const isOn = online.has(other.name.toLowerCase());
            const head = other.uuid ? `<head:${other.uuid}> ` : '';
            const nameColor = isOn ? '#55ff55' : '#ffffff';
            const cmd = `${ctx.prefix}alts ${other.name}`;
            const token = (typeof ctx.clickToken === 'function') ? ctx.clickToken('alts', clicker => (ctx.bot?.runSuggestion ? ctx.bot.runSuggestion(cmd, clicker) : null)) : null;
            const clickAttr = token ? `run_command:'${token}'` : `suggest_command:'${cmd}'`;
            msg += `${head}<click:${clickAttr}><hover:show_text:'Show the addresses of ${other.name}'>${mmColor(nameColor, other.name)}</hover></click>`;
        });
        if (others.length > MAX_ALTS) msg += ` <dark_gray>+${others.length - MAX_ALTS} more</dark_gray>`;
    }
    return msg;
}

function mmByIp(ctx, ip) {
    const accounts = ctx.store.playersForIp(ip);
    const online = onlineNames(ctx.bot);
    let msg = `<gold>ip</gold> ${mmColor('#55ffff', ip)} <gray>— ${accounts.length} account(s)</gray>`;
    for (const row of accounts.slice(0, MAX_ALTS)) {
        const name = row.name || '(unknown)';
        const isOn = online.has(name.toLowerCase());
        const head = row.uuid ? `<head:${row.uuid}> ` : '';
        const nameColor = isOn ? '#55ff55' : '#ffffff';
        const cmd = `${ctx.prefix}alts ${name}`;
        const token = (typeof ctx.clickToken === 'function') ? ctx.clickToken('alts', clicker => (ctx.bot?.runSuggestion ? ctx.bot.runSuggestion(cmd, clicker) : null)) : null;
        const clickAttr = token ? `run_command:'${token}'` : `suggest_command:'${cmd}'`;
        msg += `\n${head}<click:${clickAttr}><hover:show_text:'Show the addresses of ${name}'>${mmColor(nameColor, name)}</hover></click> <dark_gray>${timeAgo(row.last_seen)}</dark_gray>`;
        if (isOn) msg += ` <green>(online)</green>`;
    }
    if (accounts.length > MAX_ALTS) msg += `\n<dark_gray>+${accounts.length - MAX_ALTS} more</dark_gray>`;
    return msg;
}

module.exports = {
    name: 'alts',
    aliases: ['a'],
    description: 'Show the addresses behind a player, or the accounts behind an address',
    usage: 'alts <player|ip>',
    level: 'public',

    async execute(ctx) {
        const target = String(ctx.args[0] || '').trim();
        if (!target) {
            ctx.reply(`Usage: ${ctx.prefix}alts <player|ip>`);
            return;
        }

        const useMm = (ctx.config?.chat?.broadcastMethod === 'bcmm');

        if (looksLikeIp(target)) {
            if (useMm) { ctx.run(`bcmm ${mmByIp(ctx, target)}`); return; }
            byIp(ctx, target);
            return;
        }

        const lookup = ctx.bot.ipLookup;
        if (!lookup) {
            ctx.reply('IP lookup is not loaded.');
            return;
        }

        if (lookup.usable) {
            await withNotice(
                ctx,
                `Looking up the addresses of ${target}...`,
                () => lookup.lookup(target, { force: true })
            );
        }

        const ips = lookup.historyFor ? (lookup.historyFor(target) || []) : [];
        if (useMm) {
            ctx.run(`bcmm ${mmByPlayer(ctx, target, ips.length ? ips : [])}`);
            return;
        }

        await byPlayer(ctx, target);
    }
};
