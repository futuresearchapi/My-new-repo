'use strict';

// Who is online. A name opens its own addresses (`alts`), a UUID copies itself,
// and shift-clicking a UUID puts it in the chat box. Ported from the reference
// bot's list command: one page of eight, previous/next as clickable buttons.
//
// `list <server>` reads another bot's player list and `list all` reads every one
// of them, so one command answers for the whole run instead of only the server it
// was typed on.
//
// Clicks are suggestions here; the registry turns every suggestion into a real
// button, so clicking a page arrow runs the command instead of pasting it.

const { head } = require('../icons');
const { COLOR, marker, pageOf } = require('../style');

const PER_PAGE = 8;
const NAME_COLOURS = [COLOR.label, COLOR.good, COLOR.heading, 'light_purple', 'yellow'];

function playersOf(bot) {
    if (!(bot?.online instanceof Map) || !bot.online.size) return [];
    return [...bot.online.values()]
        // An online-mode UUID can be unknown until the tab list says it; the
        // player is still online, so they are still listed.
        .filter(player => player && player.name)
        .sort((a, b) => a.name.localeCompare(b.name));
}

// The same players, tagged with the bot they were seen on: a name alone is not
// unique across servers, and the hover has to say which one it is.
function entriesOf(bot) {
    return playersOf(bot).map(player => ({ ...player, bot, server: bot.id }));
}

// `2`, `alpha`, `alpha 2`, `all 2`: the number is the page, the other word is
// the scope. A server id that is a number is not a thing worth supporting.
function parseArgs(args) {
    let page = 1;
    let scope = null;
    for (const arg of args || []) {
        const text = String(arg);
        if (/^\d+$/.test(text)) page = Number.parseInt(text, 10);
        else if (!scope) scope = text.toLowerCase();
    }
    return { page, scope };
}

function botsFor(ctx, scope) {
    if (scope === 'all') {
        const bots = ctx.bots instanceof Map ? [...ctx.bots.values()] : [ctx.bot];
        return bots.filter(Boolean);
    }
    if (!scope) return [ctx.bot];
    const found = ctx.bots instanceof Map ? ctx.bots.get(scope) : null;
    return found ? [found] : null;
}

module.exports = {
    name: 'list',
    description: 'List online players with clickable UUIDs (optionally a server, or all)',
    usage: 'list [server|all] [page]',
    level: 'public',
    aliases: ['players', 'l'],

    async execute(ctx) {
        const { page: askedPage, scope } = parseArgs(ctx.args);
        const bots = botsFor(ctx, scope);

        if (!bots) {
            const available = ctx.bots instanceof Map ? [...ctx.bots.keys()].join(', ') : 'none';
            return ctx.reply(`No server "${scope}". Available: ${available}`);
        }

        const online = bots
            .flatMap(entriesOf)
            .sort((a, b) => (a.server || '').localeCompare(b.server || '') || a.name.localeCompare(b.name));

        if (!online.length) {
            return ctx.reply(scope === 'all'
                ? 'No players online on any server.'
                : scope ? `No players online on ${scope}.` : 'No players online.');
        }

        const pages = Math.max(1, Math.ceil(online.length / PER_PAGE));
        const page = Math.min(Math.max(Number.isFinite(askedPage) ? askedPage : 1, 1), pages);

        const start = (page - 1) * PER_PAGE;
        const shown = online.slice(start, start + PER_PAGE);

        // Everyone the bot knows to be online, including vanished players who
        // are missing from the tab list but still answer to @a.
        const vanishedCount = online.filter(player => player.vanished === true).length;
        const where = scope === 'all'
            ? ` across ${bots.length} servers`
            : scope ? ` on ${scope}` : '';

        const parts = [
            { text: `Online${where} `, color: COLOR.heading },
            { text: `(${online.length}`, color: COLOR.note },
            { text: vanishedCount ? `, ${vanishedCount} vanished` : '', color: COLOR.hint },
            { text: pages > 1 ? `, page ${page}/${pages})` : ')', color: COLOR.note },
            { text: '\n' }
        ];

        shown.forEach((player, index) => {
            if (index > 0) parts.push({ text: '\n' });
            const bot = player.bot || ctx.bot;
            const uuid = player.uuid;
            const ip = bot.ipLookup ? bot.ipLookup.ipFor(player.name) : null;
            const known = bot.versions?.versionFor?.(player.name);
            const vanished = player.vanished === true;
            const server = player.server || 'unknown';
            // The name shown is whatever the profile shows now; the account
            // behind it is what a rename (`/nick`, Extras' `/username`) hides.
            const real = typeof bot.accountFor === 'function'
                ? bot.accountFor(player.name, uuid)
                : null;
            const realLine = real && real.toLowerCase() !== player.name.toLowerCase()
                ? `real name: ${real}\n`
                : '';

            const isNick = Boolean(real) && real.toLowerCase() !== player.name.toLowerCase();
            // The face goes before the name. A nick shows the head of the real
            // account, because that is the skin the client can find.
            parts.push(marker());
            const face = head(real || player.name, bot.client?.version);
            if (face) parts.push(face, { text: ' ', color: COLOR.hint });
            parts.push({
                text: player.name,
                color: vanished
                    ? COLOR.hint
                    : isNick
                        ? COLOR.bad
                        : NAME_COLOURS[(start + index) % NAME_COLOURS.length],
                // The name is the way into its addresses: the click runs the
                // alts command as the player who clicked it, with their rank.
                hover: {
                    text: `${player.name}\n${realLine}${uuid || 'uuid unknown'}\nserver: ${server}\nip: ${ip || 'not known yet'}\n` +
                        `version: ${known?.version || 'unknown'}\n` +
                        `click: the addresses of ${player.name}` +
                        (vanished ? '\nvanished: hidden from the tab list' : '')
                },
                click: { action: 'suggest_command', value: `${ctx.prefix}alts ${player.name}` }
            });
            // Only when the list spans servers: on one server the id is already
            // in the header, and on a mixed page it is the whole point.
            if (scope === 'all') parts.push({ text: ` [${server}]`, color: COLOR.hint });
            if (vanished) parts.push({ text: ' (vanish)', color: COLOR.hint, italic: true });
            parts.push({ text: ' - ', color: COLOR.hint });
            parts.push(uuid
                ? {
                    text: uuid,
                    color: 'blue',
                    // Shift-clicking a chat line puts its insertion in the chat
                    // box, so the UUID is there to edit.
                    insertion: uuid,
                    hover: { text: 'Click to copy the UUID\nShift-click to put it in the chat box' },
                    click: { action: 'copy_to_clipboard', value: uuid }
                }
                : { text: 'uuid unknown', color: COLOR.hint });
        });

        if (pages > 1) {
            parts.push({ text: '\n' });
            const scopeArg = scope ? ` ${scope}` : '';
            if (page > 1) {
                parts.push({
                    text: '◀ ',
                    color: COLOR.label,
                    hover: { text: 'Previous page' },
                    click: { action: 'suggest_command', value: `${ctx.prefix}list${scopeArg} ${page - 1}` }
                });
            }
            parts.push(pageOf(page, pages));
            if (page < pages) {
                parts.push({
                    text: ' ▶',
                    color: COLOR.label,
                    hover: { text: 'Next page' },
                    click: { action: 'suggest_command', value: `${ctx.prefix}list${scopeArg} ${page + 1}` }
                });
            }
        }

        ctx.reply(parts);
    }
};

module.exports.playersOf = playersOf;
module.exports.parseArgs = parseArgs;
