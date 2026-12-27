'use strict';

// @mention pings. There is no command: a player who types @name in chat is
// answered with a sound and an action bar line on the mentioned player only.
//
// A bot is a client, so it cannot write another player's clientbound packets.
// Both pings go through the server instead: `/playsound <target>` makes the
// server send the play_sound packet to that player, and `/title <target>
// actionbar` makes it send the action bar (set_action_bar_text) packet. Nothing
// is broadcast to chat, and no other player hears or sees it.

const tellraw = require('./minecraft/tellraw');
const { stripColors } = require('./minecraft/text');
const { normalizeUuid } = require('./minecraft/uuid');

const SOUND = 'minecraft:entity.player.levelup';
const NAME = /^[A-Za-z0-9_]{1,16}$/;
const MAX_SENDER = 48;

// Every @token in a message, with the surrounding punctuation dropped and
// duplicates folded case-insensitively. A token inside an email address
// (`name@example.com`) is not a mention.
function extractMentions(text) {
    const source = String(text ?? '');
    const found = [];
    const seen = new Set();
    const pattern = /@([A-Za-z0-9_][A-Za-z0-9_.-]{0,31})/g;
    let match;
    while ((match = pattern.exec(source)) !== null) {
        const before = match.index > 0 ? source[match.index - 1] : '';
        if (/[A-Za-z0-9_@]/.test(before)) continue;
        const token = match[1].replace(/[.-]+$/, '');
        if (!token) continue;
        const key = token.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(token);
    }
    return found;
}

// Every name a player answers to right now: the tab-list name, the account
// name behind a nick or rename, and the nick the /realname cache already knows.
function aliasesFor(bot, player) {
    const names = new Set();
    const add = value => {
        const text = String(value ?? '').trim();
        if (text) names.add(text.toLowerCase());
    };

    add(player?.name);

    const uuid = normalizeUuid(player?.uuid);
    let account = null;
    try {
        account = typeof bot?.accountFor === 'function'
            ? bot.accountFor(player?.name, player?.uuid || null)
            : null;
    } catch {
        account = null;
    }
    add(account);

    if (uuid && bot?.sessionNames instanceof Map) add(bot.sessionNames.get(uuid));

    if (uuid) {
        try {
            for (const row of bot?.store?.playersByUUID?.(uuid) || []) add(row?.name);
            add(bot?.store?.accountNameByUUID?.(uuid)?.name);
        } catch { /* a store lookup never blocks a ping */ }
    }

    if (bot?.renames instanceof Map) {
        for (const change of bot.renames.values()) {
            if (!change) continue;
            const changed = normalizeUuid(change.uuid);
            if (uuid && changed && changed !== uuid) continue;
            if (!uuid && changed) continue;
            add(change.from);
            add(change.to);
        }
    }

    const real = account || player?.name;
    if (real && typeof bot?.realNames?.knownNicks === 'function') {
        try {
            for (const nick of bot.realNames.knownNicks(real)) add(nick);
        } catch { /* the cache is best effort */ }
    }

    return names;
}

// The name a server command can select for this player. A nick with marks in it
// cannot be selected, so the account name is used instead.
function selectorFor(bot, player) {
    const shown = String(player?.name ?? '').trim();
    if (NAME.test(shown)) return shown;

    let account = null;
    try {
        account = typeof bot?.accountFor === 'function'
            ? bot.accountFor(shown, player?.uuid || null)
            : null;
    } catch {
        account = null;
    }
    const name = String(account ?? '').trim();
    return NAME.test(name) ? name : null;
}

function isSender(player, aliases, senderKey, senderUuid) {
    const uuid = normalizeUuid(player?.uuid);
    if (senderUuid && uuid && senderUuid === uuid) return true;
    return Boolean(senderKey && aliases.has(senderKey));
}

// The online players a message mentions, in first-match order. The sender is
// never pinged, and an offline or unknown @name matches nobody.
function resolveTargets(bot, message, sender, options = {}) {
    const tokens = extractMentions(message);
    if (!tokens.length) return [];

    const senderKey = stripColors(String(sender ?? '')).trim().toLowerCase();
    const senderUuid = normalizeUuid(options.uuid);
    const online = bot?.online instanceof Map ? bot.online.values() : [];
    const targets = [];
    const seen = new Set();

    for (const player of online) {
        if (!player?.name) continue;
        const aliases = aliasesFor(bot, player);
        if (!tokens.some(token => aliases.has(token.toLowerCase()))) continue;
        if (isSender(player, aliases, senderKey, senderUuid)) continue;

        const key = normalizeUuid(player.uuid) || String(player.name).toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(player);
    }
    return targets;
}

// The online player a single name stands for, matched the same way a mention
// matches: tab-list name, real account name, nick or rename. Null when nobody
// online answers to it.
function resolvePlayer(bot, name) {
    const key = stripColors(String(name ?? '')).trim().toLowerCase();
    if (!key) return null;

    const online = bot?.online instanceof Map ? bot.online.values() : [];
    for (const player of online) {
        if (!player?.name) continue;
        if (aliasesFor(bot, player).has(key)) return player;
    }
    return null;
}

class MentionPing {
    constructor({ bot, logger }) {
        this.bot = bot;
        this.log = logger;
    }

    handle(sender, message, options = {}) {
        const targets = resolveTargets(this.bot, message, sender, options);
        for (const player of targets) this.ping(player, sender);
        return targets;
    }

    ping(player, sender) {
        const selector = selectorFor(this.bot, player);
        if (!selector) return false;

        const who = stripColors(String(sender ?? '')).trim().slice(0, MAX_SENDER) || 'Someone';

        // Reuse the bot's existing per-player sound path: it runs through the
        // core command block and reaches only the named player.
        let sounded = false;
        if (typeof this.bot?.playSound === 'function') {
            try {
                sounded = this.bot.playSound('mention', selector) !== false;
            } catch (error) {
                this.log?.debug?.(`mention sound to ${selector} failed: ${error.message}`);
            }
        }
        if (!sounded) {
            const volume = 1;
            const pitch = 1;
            try {
                this.bot?.chat?.(
                    `/execute at ${selector} run playsound ${SOUND} master ${selector} ~ ~ ~ ${volume} ${pitch}`
                );
            } catch (error) {
                this.log?.debug?.(`mention sound to ${selector} failed: ${error.message}`);
            }
        }

        const component = { text: `${who} mentioned you`, color: 'aqua' };
        const version = this.bot?.client?.version || this.bot?.config?.minecraft?.version || null;
        try {
            this.bot?.chat?.(`/title ${selector} actionbar ${tellraw.payload(component, version)}`);
        } catch (error) {
            this.log?.debug?.(`mention action bar to ${selector} failed: ${error.message}`);
        }
        return true;
    }
}

module.exports = { MentionPing, aliasesFor, extractMentions, resolvePlayer, resolveTargets, selectorFor, SOUND };
