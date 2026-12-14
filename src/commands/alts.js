'use strict';

// Who is behind an address, or what addresses are behind a name.
//
// The reference bot prints two long lists; this is the same information in one
// block: a player's addresses with the other accounts on each, or an address
// with every account that used it. Clicking an IP opens its account list and
// clicking an account opens its addresses, so you can walk a cluster.
//
// Nothing is capped: a long list is split into pages, and the page arrows are
// ordinary suggestions that the registry turns into click tokens, the same way
// `list` does it.

const { looksLikeIp } = require('../ip');
const { withNotice } = require('../notice');
const { head } = require('../icons');
const { COLOR, marker, pageOf } = require('../style');

const PER_PAGE_IPS = 8;
const PER_PAGE_ACCOUNTS = 10;
// A player's address list names only a few accounts per address; the address
// itself opens the full list, so a crowded one does not fill the chat.
const PER_IP_ACCOUNTS = 5;
// Resolving every account on a crowded address is what made `alts` crawl: one
// address can hold thousands of rows. Only enough names to fill the line are
// resolved; the rest are one click away on the address itself.
const MAX_OTHER_RESOLVES = PER_IP_ACCOUNTS * 4;
const MAX_SERVERS = 3;
const ONLINE_COLOUR = COLOR.good;
const IP_COLOUR = COLOR.heading;

function timeAgo(ms) {
    if (!ms) return 'unknown';
    const diff = Math.max(0, Date.now() - Number(ms));
    const units = [['d', 86400000], ['h', 3600000], ['m', 60000], ['s', 1000]];
    for (const [label, size] of units) {
        if (diff >= size) return `${Math.floor(diff / size)}${label} ago`;
    }
    return 'just now';
}

// Every server masks addresses its own way, so the alts run on one server show
// only what that server reported. A bot without an id (a test) falls back to
// the older global lists.
function serverIps(ctx, player) {
    const server = ctx.bot?.id;
    if (server && typeof ctx.store?.ipsForServer === 'function') {
        return ctx.store.ipsForServer(player, server);
    }
    return ctx.bot?.ipLookup?.historyFor?.(player) || ctx.store?.ipsFor?.(player) || [];
}

function accountsForIp(ctx, ip) {
    const server = ctx.bot?.id;
    if (server && typeof ctx.store?.playersForServerIp === 'function') {
        return ctx.store.playersForServerIp(server, ip);
    }
    return ctx.store?.playersForIp?.(ip) || [];
}

function serverNote(ctx) {
    return ctx.bot?.id ? ` on ${ctx.bot.id}` : '';
}

function onlineNames(bot) {
    // Bot.online is lower-case name -> { name, uuid }.
    return new Set(bot.online instanceof Map ? bot.online.keys() : []);
}

// The hover a name carries: what clicking does, the last version the player
// joined on, and — for someone who is online — their ping once it has been read.
// The version comes from the player row, so it is there for someone who is
// offline too. A ping is never polled: the hover asks for it once, and the next
// hover shows it.
function nameHover(bot, name, hint) {
    const known = bot?.versions?.versionFor?.(name);
    const lines = [hint];
    // Where the bots last saw the account online, newest server first.
    const servers = bot?.store?.serversFor?.(name) || [];
    if (servers.length) {
        const [latest, ...others] = servers;
        lines.push(`last seen on: ${latest.server_id} (${timeAgo(latest.last_seen)})`);
        if (others.length) {
            lines.push(`also on: ${others
                .slice(0, MAX_SERVERS)
                .map(row => `${row.server_id} (${timeAgo(row.last_seen)})`)
                .join(', ')}`);
        }
    }
    if (known?.version) {
        lines.push(known.at
            ? `last known version: ${known.version} (${timeAgo(known.at)})`
            : `last known version: ${known.version}`);
    }

    const online = bot?.online instanceof Map && bot.online.has(name.toLowerCase());
    if (online) {
        const ping = bot?.pingLookup?.msFor?.(name);
        if (ping) lines.push(`ping: ${ping.ms}ms`);
        else bot?.pingLookup?.queue?.(name);
    }

    return { text: lines.join('\n') };
}

// A face in front of a name. An older server gets no head, so the name still
// reads as before.
function pushFace(parts, bot, name) {
    const face = head(name, bot?.client?.version);
    if (face) parts.push(face, { text: ' ', color: COLOR.hint });
}

function account({ name, prefix, bot }) {
    return {
        text: name,
        color: COLOR.value,
        hover: nameHover(bot, name, `Show the addresses of ${name}`),
        click: { action: 'suggest_command', value: `${prefix}alts ${name}` }
    };
}

// `<target> 2` -> 2. Anything else is page one.
function requestedPage(args, index = 1) {
    const text = String((args || [])[index] || '');
    if (!/^\d+$/.test(text)) return 1;
    const page = Number.parseInt(text, 10);
    return Number.isFinite(page) && page > 0 ? page : 1;
}

function clampPage(page, pages) {
    return Math.min(Math.max(page, 1), pages);
}

// Previous/page/next, the same buttons `list` shows. The value is a suggestion,
// so the registry turns it into a click token that runs it as the clicker.
function addPager(parts, ctx, { command, page, pages }) {
    if (pages <= 1) return;
    parts.push({ text: '\n' });
    if (page > 1) {
        parts.push({
            text: '◀ ',
            color: COLOR.label,
            hover: { text: 'Previous page' },
            click: { action: 'suggest_command', value: `${ctx.prefix}${command} ${page - 1}` }
        });
    }
    parts.push(pageOf(page, pages));
    if (page < pages) {
        parts.push({
            text: ' ▶',
            color: COLOR.label,
            hover: { text: 'Next page' },
            click: { action: 'suggest_command', value: `${ctx.prefix}${command} ${page + 1}` }
        });
    }
}

async function byPlayer(ctx, player, askedPage = 1) {
    const lookup = ctx.bot.ipLookup;
    const ips = serverIps(ctx, player);
    const where = serverNote(ctx);

    const pages = Math.max(1, Math.ceil(ips.length / PER_PAGE_IPS));
    const page = clampPage(askedPage, pages);

    const parts = [{ text: 'alts ', color: COLOR.note }];
    pushFace(parts, ctx.bot, player);
    parts.push(
        { text: player, color: COLOR.value, hover: nameHover(ctx.bot, player, `Show the addresses of ${player}`) },
        {
            text: ips.length
                ? ` — ${ips.length} address(es)${where}${pages > 1 ? `, page ${page}/${pages}` : ''}`
                : ` — no addresses stored yet${where}`,
            color: COLOR.note
        }
    );

    if (!ips.length) {
        parts.push({
            text: lookup?.usable
                ? `\nCould not read one back from the lookup command.`
                : '\nIP lookup is off in config (alts.lookupCommand).',
            color: COLOR.hint
        });
        ctx.reply(parts);
        return;
    }

    const start = (page - 1) * PER_PAGE_IPS;
    const shown = ips.slice(start, start + PER_PAGE_IPS);
    const online = onlineNames(ctx.bot);
    // A name is resolved once per command, however many addresses it is on.
    const resolved = new Map();
    const resolveOnce = async name => {
        const key = String(name || '').toLowerCase();
        if (!resolved.has(key)) resolved.set(key, await ctx.resolveName(name));
        return resolved.get(key);
    };
    for (const row of shown) {
        const others = accountsForIp(ctx, row.ip)
            .filter(entry => entry.name && entry.name.toLowerCase() !== player.toLowerCase());

        parts.push({ text: '\n' }, marker());
        parts.push({
            text: row.ip,
            color: IP_COLOUR,
            hover: { text: `Show every account on ${row.ip}` },
            click: { action: 'suggest_command', value: `${ctx.prefix}alts ${row.ip}` }
        });
        parts.push({ text: ` (${timeAgo(row.last_seen)})`, color: COLOR.hint });

        if (!others.length) {
            parts.push({ text: ' — no other accounts', color: COLOR.hint });
            continue;
        }

        // A few other accounts are named here: clicking the IP itself opens
        // the full list, which is paged.
        parts.push({ text: ' — also ', color: COLOR.note });
        // A nick is not the account: show the real account name, and collapse
        // two rows that resolve to the same account into one.
        const resolvedOthers = [];
        const seenAccounts = new Set();
        let scanned = 0;
        for (const other of others) {
            if (resolvedOthers.length >= PER_IP_ACCOUNTS || scanned >= MAX_OTHER_RESOLVES) break;
            scanned += 1;
            const original = other.name;
            const real = await resolveOnce(original);
            const name = real || original;
            const key = String(name).toLowerCase();
            if (seenAccounts.has(key)) continue;
            seenAccounts.add(key);
            resolvedOthers.push({ ...other, name, nick: original });
        }
        const shownOthers = resolvedOthers;
        shownOthers.forEach((other, index) => {
            if (index) parts.push({ text: ', ', color: COLOR.hint });
            pushFace(parts, ctx.bot, other.name);
            const entryPart = account({ name: other.name, prefix: ctx.prefix, bot: ctx.bot });
            if (online.has(String(other.nick || other.name).toLowerCase())) {
                entryPart.color = ONLINE_COLOUR;
                entryPart.hover.text += ' (online)';
            }
            parts.push(entryPart);
        });
        const left = others.length - scanned;
        if (left > 0) {
            parts.push({
                text: ` +${left} more`,
                color: COLOR.note,
                hover: { text: `Click to open every account on ${row.ip}` },
                click: { action: 'suggest_command', value: `${ctx.prefix}alts ${row.ip}` }
            });
        }
    }

    addPager(parts, ctx, { command: `alts ${player}`, page, pages });
    ctx.reply(parts);
}

async function byIp(ctx, ip, askedPage = 1) {
    const rawAccounts = accountsForIp(ctx, ip);
    const where = serverNote(ctx);
    // The page is cut first: an address with thousands of rows only resolves
    // the ten names it shows, not all of them.
    const pages = Math.max(1, Math.ceil(rawAccounts.length / PER_PAGE_ACCOUNTS));
    const page = clampPage(askedPage, pages);
    const start = (page - 1) * PER_PAGE_ACCOUNTS;
    const rows = rawAccounts.slice(start, start + PER_PAGE_ACCOUNTS);
    // Nicks are not accounts: resolve each row to the real account name and
    // drop rows that collapse onto one already shown.
    const seenAccounts = new Set();
    const accounts = [];
    for (const row of rows) {
        const original = row.name || '';
        const name = await ctx.resolveName(original);
        const resolved = name || original || '(unknown)';
        const key = String(resolved).toLowerCase();
        if (seenAccounts.has(key)) continue;
        seenAccounts.add(key);
        accounts.push({ ...row, name: resolved, nick: original });
    }

    const parts = [
        { text: 'ip ', color: COLOR.heading },
        { text: ip, color: IP_COLOUR },
        {
            text: rawAccounts.length
                ? ` — ${rawAccounts.length} account(s)${where}${pages > 1 ? `, page ${page}/${pages}` : ''}`
                : ` — nobody seen${where}`,
            color: COLOR.note
        }
    ];

    const shown = accounts;
    const online = onlineNames(ctx.bot);
    for (const row of shown) {
        const name = row.name || '(unknown)';
        const isOnline = online.has(String(row.nick || row.name || name).toLowerCase());
        parts.push({ text: '\n' }, marker());
        pushFace(parts, ctx.bot, name);
        parts.push(account({ name, prefix: ctx.prefix, bot: ctx.bot }));
        parts.push({ text: ` ${timeAgo(row.last_seen)}`, color: COLOR.hint });
        if (isOnline) parts.push({ text: ' (online)', color: ONLINE_COLOUR });
    }

    addPager(parts, ctx, { command: `alts ${ip}`, page, pages });
    ctx.reply(parts);
}

module.exports = {
    name: 'alts',
    aliases: ['a'],
    description: 'Show the addresses behind a player, or the accounts behind an address',
    usage: 'alts <player|ip> [page]',
    level: 'public',

    async execute(ctx) {
        const raw = String(ctx.args[0] || '').trim();
        const page = requestedPage(ctx.args);
        if (!raw) {
            (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            return;
        }

        if (looksLikeIp(raw)) {
            await byIp(ctx, raw, page);
            return;
        }

        // A nick is not the account name: resolve it so the stored addresses of
        // the real account are the ones shown.
        const target = await ctx.resolveName(raw);

        const lookup = ctx.bot.ipLookup;
        if (!lookup) {
            ctx.reply('IP lookup is not loaded.');
            return;
        }

        if (lookup.usable && page <= 1) {
            if (serverIps(ctx, target).length) {
                // Something is already stored, so the answer does not wait on a
                // command block round trip: the page is shown now and a newer
                // answer is fetched behind it for the next look.
                lookup.refresh?.(target);
            } else {
                // The first look has nothing to show without asking.
                await withNotice(
                    ctx,
                    `Looking up the addresses of ${target}...`,
                    () => lookup.lookup(target, { force: true })
                );
            }
        }

        await byPlayer(ctx, target, page);
    }
};
