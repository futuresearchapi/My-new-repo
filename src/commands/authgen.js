'use strict';

// Trusted+: make an authenticator-app enrollment for a player and send it to
// them privately in Minecraft. The clickable message can copy the standard
// otpauth:// link, or open it through https://linkopen.app/1/<encoded link>,
// because Minecraft refuses open_url buttons whose URL is not http or https.
// They add it to their authenticator app, then run `auth <6-digit code>` in
// game. The code only works on the account it was issued to.

const tellraw = require('../minecraft/tellraw');
const { LEVEL, levelName, parseLevel } = require('../permissions');
const { normalizeUuid } = require('../minecraft/uuid');
const { otpauthUri } = require('../auth/totp');

function targetUuid(ctx, name) {
    const accounts = ctx.bots instanceof Map ? [...ctx.bots.values()] : (ctx.bot ? [ctx.bot] : []);
    for (const bot of accounts) {
        const online = typeof bot.onlinePlayer === 'function' ? bot.onlinePlayer(name) : null;
        if (online) return normalizeUuid(online.uuid || (typeof bot.uuidFor === 'function' ? bot.uuidFor(name) : null));
    }
    const row = ctx.store?.getPlayer?.(name);
    return normalizeUuid(row?.uuid || ctx.bot?.uuidFor?.(name) || null);
}

function linkButtons(uri) {
    return [
        {
            text: '[open authenticator app]',
            color: 'green',
            underlined: true,
            click: { action: 'open_url', value: `https://linkopen.app/1/${encodeURIComponent(uri)}` },
            hover: { text: 'Click to open the otpauth link in your authenticator app' }
        },
        { text: ' or ', color: 'gray' },
        {
            text: '[copy]',
            color: 'green',
            underlined: true,
            click: { action: 'copy_to_clipboard', value: uri },
            hover: { text: 'Click to copy the otpauth link' }
        }
    ];
}

function runnerComponent(entry) {
    const uri = otpauthUri({ name: entry.name, rank: levelName(entry.rank), secret: entry.secret });
    return [
        { text: '[Auth] ', color: 'aqua' },
        { text: `You gave ${entry.name} ${levelName(entry.rank)}. `, color: 'gray' },
        ...linkButtons(uri),
        { text: ` then give it to ${entry.name}; they run auth <6-digit code>.`, color: 'gray' }
    ];
}

function sendLink(ctx, name, uuid, entry) {
    const accounts = ctx.bots instanceof Map ? [...ctx.bots.values()] : (ctx.bot ? [ctx.bot] : []);
    const bot = accounts.find(candidate => candidate?.state === 'ready' && candidate.onlinePlayer?.(name));
    if (!bot) return false;

    const uri = otpauthUri({ name: entry.name, rank: levelName(entry.rank), secret: entry.secret });
    const version = bot.client?.version || ctx.config?.minecraft?.version || null;
    const target = uuid && tellraw.uuidSupported(version) ? tellraw.uuidSelector(uuid) : name;
    const component = [
        { text: '[Auth] ', color: 'aqua' },
        { text: `${entry.name}, you were given ${levelName(entry.rank)}. `, color: 'gray' },
        ...linkButtons(uri),
        { text: ' then run auth <6-digit code>.', color: 'gray' }
    ];
    try {
        return bot.chat(tellraw.command(target, component, version)) !== false;
    } catch (error) {
        ctx.logger?.debug?.(`authgen link failed: ${error?.message || error}`);
        return false;
    }
}

module.exports = {
    name: 'authgen',
    aliases: ['ag', 'totpgen', 'totp'],
    description: 'Give a player an authenticator-app auth link (up to your rank)',
    usage: 'authgen <name> <rank>',
    level: 'trusted',

    async execute(ctx) {
        const name = String(ctx.args[0] || '').trim();
        const rankArg = String(ctx.args[1] || '').trim().toLowerCase();
        if (!name || !rankArg) {
            return (typeof ctx.help === 'function' ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage}`));
        }
        if (!/^[A-Za-z0-9_.-]{1,16}$/.test(name)) return ctx.reply('That is not a Minecraft name.');
        const rank = parseLevel(rankArg);
        if (rank === null || rank === LEVEL.PUBLIC) {
            return ctx.reply('Rank must be trusted, admin or owner.');
        }
        // You cannot generate a rank above your own.
        if (rank > ctx.level) {
            return ctx.reply(
                `&c[Auth] &fYou are ${ctx.levelName || levelName(ctx.level)}, so you cannot give ${levelName(rank)}.`
            );
        }
        if (!ctx.authSecrets) return ctx.reply('The auth secrets store is not loaded.');

        const accounts = ctx.bots instanceof Map ? [...ctx.bots.values()] : (ctx.bot ? [ctx.bot] : []);
        const online = accounts.some(bot => bot?.state === 'ready' && bot.onlinePlayer?.(name));
        if (!online) {
            return ctx.reply(`&c[Auth] &f${name} is not online on any server, so the link was not sent.`);
        }

        const uuid = targetUuid(ctx, name);
        // A rank below your own cannot be used to touch someone above you.
        if (typeof ctx.permissions?.levelFor === 'function') {
            const current = ctx.permissions.levelFor({ name, uuid }) ?? LEVEL.PUBLIC;
            if (current > ctx.level) {
                return ctx.reply(
                    `&c[Auth] &f${name} is ${levelName(current)}; you cannot change a rank above your own.`
                );
            }
        }
        let entry;
        try {
            entry = ctx.authSecrets.issue({
                name,
                uuid,
                rank,
                createdBy: ctx.account || ctx.username
            });
        } catch (error) {
            return ctx.reply(`&c[Auth] &f${error.message}`);
        }

        if (!sendLink(ctx, name, uuid, entry)) {
            ctx.authSecrets.remove(entry.id);
            return ctx.reply(`&c[Auth] &fCould not send the auth link to ${name}.`);
        }

        // The player who ran the command also gets the link, so they can hand
        // the code to the recipient.
        ctx.reply(runnerComponent(entry));
        return true;
    }
};

module.exports.targetUuid = targetUuid;
module.exports.sendLink = sendLink;
module.exports.runnerComponent = runnerComponent;
