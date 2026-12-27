'use strict';

// Two-way Discord bridge.
//
//   Minecraft -> Discord: the whole chat feed - player chat, tellraw, command
//   output, joins and leaves - is posted to that server's channel as an ANSI
//   code block. Lines are batched and the same line is only posted once.
//   Tellraw and command output are part of that feed, including the tellraw the
//   bridge itself sends for a Discord message.
//
//   Discord -> Minecraft: messages in that channel are shown in game with a
//   coloured tellraw (name, reply target, click to copy), through the core when
//   it is ready and as chat when it is not.
//
//   Slash commands: /servers, /players and /mc, which runs a vbot command with
//   the member's Discord rank.
//
// discord.js is loaded lazily, so the bot runs and the selfcheck passes when
// the dependency or the token is missing.

const tellraw = require('./minecraft/tellraw');
const { PLAIN_MARKER, parseChatLine } = require('./minecraft/chat');
const { LEVEL, levelName, parseLevel } = require('./permissions');
const { resolvePlayer } = require('./mentions');
const { ansiSignal } = require('./serverstatus');


const RELAY = Object.freeze({
    interval: 900,
    maxBuffer: 50,
    limit: 1900,
    maxRetries: 3,
    // A long line is spread over several messages, but only this many per
    // flush, so a wall of output cannot burst at Discord in one go.
    maxSends: 4,
    // A send that never settles (a shard that has gone away) must not leave the
    // relay marked as flushing, or nothing after it is ever posted again.
    sendTimeoutMs: 20000
});
const SEEN_TTL_MS = 3000;
const MC_LIMIT = 500;
// Discord -> Minecraft: a message the core cannot take right now is held and
// retried instead of being dropped, which is what makes the bridge look dead.
const OUTBOUND = Object.freeze({
    retryMs: 1000,
    maxAgeMs: 60000,
    maxQueue: 100
});

function channelFor(config, server) {
    const channels = config?.discord?.channels || {};
    const direct = server?.channelId;
    const mapped = channels?.[server?.id] ?? channels?.[String(server?.id || '').toLowerCase()];
    const id = String(direct || mapped || '').trim();
    return id || null;
}

// The channel a server's name becomes. Discord lowercases and dashes channel
// names anyway, so the bot id is what is looked for again on the next run.
function channelName(id) {
    return String(id || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 90);
}

function oneLine(text, limit) {
    return String(text ?? '')
        .replace(/\r?\n/g, ' ')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, limit);
}

function displayName(member, user) {
    return String(member?.displayName || user?.globalName || user?.username || 'unknown')
        .replace(/§/g, '')
        .slice(0, 80);
}

// The colour Discord draws a member's name in: their highest role that has one.
// `displayColor` is 0 when no role carries a colour - that is not black, it means
// "no colour" - and then the name keeps the local green instead.
function memberColor(member) {
    const value = member?.displayColor ?? member?.roles?.highest?.color;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return `#${value.toString(16).padStart(6, '0').slice(-6)}`;
    }

    const hex = String(member?.displayHexColor || member?.roles?.highest?.hexColor || '').trim();
    const match = /^#([0-9a-f]{6})$/i.exec(hex);
    if (match && match[1].toLowerCase() !== '000000') return `#${match[1].toLowerCase()}`;
    return '';
}

function formatMentions(message) {
    let text = message.content || '';

    for (const [id, role] of message.mentions?.roles ?? []) {
        text = text.split(`<@&${id}>`).join(`@${role.name || 'role'}`);
    }

    for (const [id, channel] of message.mentions?.channels ?? []) {
        text = text.split(`<#${id}>`).join(`#${channel.name || 'channel'}`);
    }

    for (const [id, user] of message.mentions?.users ?? []) {
        const name = message.mentions.members?.get(id)?.displayName
            || user.globalName
            || user.username
            || 'user';

        text = text
            .split(`<@${id}>`).join(`@${name}`)
            .split(`<@!${id}>`).join(`@${name}`);
    }

    return text.replace(/<a?:([A-Za-z0-9_~]+):\d+>/g, ':$1:');
}

function stripMarkdown(text) {
    return String(text ?? '')
        .replace(/```([\s\S]*?)```/g, '$1')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/\*\*\*(.+?)\*\*\*/g, '$1')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/~~(.+?)~~/g, '$1')
        .replace(/\|\|(.+?)\|\|/g, '$1')
        .replace(/^\s*>\s?/gm, '')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

const URL_PATTERN = /https?:\/\/[^\s<>()\[\]]+/g;

// Links are clickable in game, not just text. Chat has no other way to open a
// URL, and a pasted link is the most common thing a Discord message carries.
function linkParts(text, color = '#d4d4d4') {
    const parts = [];
    let last = 0;

    for (const match of String(text).matchAll(URL_PATTERN)) {
        if (match.index > last) parts.push({ text: text.slice(last, match.index), color });

        const url = match[0];
        parts.push({
            text: url,
            color: 'aqua',
            underlined: true,
            click: { action: 'open_url', value: url },
            hover: { text: `Open ${url}` }
        });

        last = match.index + url.length;
    }

    if (last < text.length) parts.push({ text: text.slice(last), color });
    return parts;
}

// Plain messages only carry text, so attachments and embeds are described
// instead of being dropped silently. Each attachment is a [attachment] button
// that opens its URL.
function describeMessage(message) {
    const parts = [];
    const text = stripMarkdown(formatMentions(message)).trim();
    if (text) parts.push(...linkParts(text));

    for (const attachment of message.attachments?.values?.() ?? []) {
        const url = String(attachment.url || '');
        const label = { text: ' [attachment]', color: 'aqua', underlined: true };

        if (url) {
            label.click = { action: 'open_url', value: url };
            label.hover = { text: `Open ${attachment.name || 'attachment'}` };
        }

        parts.push(label);
    }

    for (const sticker of message.stickers?.values?.() ?? []) {
        parts.push({ text: ` [sticker: ${sticker.name || 'sticker'}]`, color: '#d4d4d4' });
    }

    for (const embed of message.embeds ?? []) {
        const label = embed.title || embed.description || embed.url || 'embed';
        const text = ` [embed: ${stripMarkdown(label).slice(0, 200)}]`;

        if (embed.url) {
            parts.push({
                text,
                color: 'aqua',
                underlined: true,
                click: { action: 'open_url', value: String(embed.url) },
                hover: { text: `Open ${embed.url}` }
            });
        } else {
            parts.push({ text, color: '#d4d4d4' });
        }
    }

    return parts;
}

// Resolve a Discord reply to the author and text it quotes. A message from
// another Discord user quotes their text; a bot message may be our own chat
// relay (a Minecraft player's line) or a system line, and is parsed back to
// whichever it is. A message that cannot be found returns null so the caller
// falls back to showing the reply as a plain message.
async function repliedTo(message, botName = '') {
    const id = message.reference?.messageId;
    if (!id) return null;

    const channel = message.channel;
    let target = channel?.messages?.cache?.get?.(id);

    if (!target) {
        target = await channel?.messages?.fetch?.(id).catch(() => null);
    }

    if (!target) return null;

    if (target.author?.bot) {
        const content = stripAnsiCodes(target.content ?? '')
            .replace(/```[A-Za-z]*/g, '')
            .replace(/```/g, '');
        const lines = content
            .split(/\r?\n/)
            .map(part => part.replace(/\u00a7./g, '').trim())
            .filter(Boolean);
        if (!lines.length) return null;

        const parsed = parseChatLine(lines[0]);
        if (parsed) {
            // Keep every line of the original. A following line from the same
            // player loses its own name tag too, like the first line does.
            const rest = lines.slice(1).map(line => {
                const next = parseChatLine(line);
                return next && next.username === parsed.username ? next.message : line;
            });
            return {
                author: parsed.username,
                text: [parsed.message, ...rest].join('\n'),
                ping: parsed.username,
                authorId: String(target.author?.id || '')
            };
        }

        const name = String(botName || target.author?.username || target.author?.globalName || 'bot');
        return { author: name, text: lines.join('\n'), ping: null, authorId: String(target.author?.id || '') };
    }

    const author = displayName(target.member, target.author);
    const text = plainText(describeMessage(target)).trim();
    if (!text) return null;
    return { author, text, ping: author, authorId: String(target.author?.id || '') };
}

// Whether a Discord reply actually mentions a user. Discord puts the replied-to
// author in the mentions only when the reply option to ping is on, so a reply
// with the ping turned off does not mention anyone.
function mentionsUser(message, id) {
    const userId = String(id || '');
    if (!userId) return false;

    const mentions = message.mentions;
    if (mentions?.users?.has?.(userId)) return true;
    if (mentions?.members?.has?.(userId)) return true;

    const listed = mentions?.user_mentions ?? message.user_mentions ?? mentions?.raw?.users;
    if (Array.isArray(listed) && listed.some(user => String(user?.id ?? user) === userId)) return true;

    const content = String(message.content ?? '');
    return content.includes(`<@${userId}>`) || content.includes(`<@!${userId}>`);
}

function stripAnsiCodes(text) {
    return String(text ?? '')
        .replace(/\x1b\[[0-9;]*m/g, '')
        // Replacement characters are broken bytes from the server's own font
        // or encoding; Discord can only show them as boxes.
        .replace(/\ufffd/g, '');
}

// The same line can reach the bridge twice; normalise it to one key so it is
// only posted once.
function dedupeKey(text) {
    let key = stripAnsiCodes(text).trim();
    key = key.replace(/^(\[[^\]]+\]\s*)+/g, '');
    key = key.replace(/^<([^>]+)>\s*/, '$1: ');
    return key.replace(/\s+/g, ' ').trim();
}

// The ansi block renders 24-bit colour as-is, so the component's own colours
// and styles are passed through; only what Discord cannot show is removed.
function toDiscordAnsi(text) {
    return String(text ?? '')
        .replace(/\u00a7./g, '')
        .replace(/\ufffd/g, '');
}

// Keep user text from closing the surrounding Discord code block.
function protectFences(text) {
    return String(text ?? '').replace(/```/g, '`\u200b`\u200b`');
}

function ansiBlock(text) {
    return `\`\`\`ansi\n${protectFences(text)}\n\`\`\``;
}

// A line longer than a whole message is cut in two rather than dropped: a batch
// that takes nothing leaves the buffer untouched, so every line behind it waits
// forever and the relay stops sending for good. The cut never falls inside an
// escape sequence, or Discord would print the broken remainder as text.
function splitLine(line, limit) {
    const text = String(line ?? '');
    if (text.length <= limit) return [text, ''];

    let cut = limit;
    // Never cut inside an ANSI colour sequence, or Discord prints the broken
    // remainder as text. Move the cut to the start of the sequence if it
    // would split one.
    const started = text.lastIndexOf('\x1b', cut - 1);
    if (started >= 0) {
        const match = text.slice(started).match(/^\x1b\[[0-9;]*m/);
        if (match && started + match[0].length > cut) {
            cut = Math.max(1, started);
        }
    }

    const head = text.slice(0, cut) || text.slice(0, limit);
    return [head, text.slice(head.length)];
}

function takeBatch(lines) {
    let content = '';
    let consumed = 0;

    for (const line of lines) {
        const next = content ? `${content}\n${line}` : line;
        if (next.length > RELAY.limit) break;
        content = next;
        consumed += 1;
    }

    if (consumed) return { content, consumed, rest: '' };

    // The first line does not fit on its own.
    const [head, rest] = splitLine(lines[0], RELAY.limit);
    return { content: head, consumed: 1, rest };
}

// The rank the bot knows for the Minecraft player behind a Discord sender,
// matched to an online player the same way a mention is. Shown on the name's
// hover in game, together with the member's Discord role rank (ownerId,
// adminId, trustedId). A name with no known rank stays public.
function playerRank(bot, author) {
    const permissions = bot?.permissions || bot?.registry?.permissions;
    if (typeof permissions?.levelFor !== 'function') return LEVEL.PUBLIC;
    try {
        const player = resolvePlayer(bot, author);
        const level = permissions.levelFor({ name: player?.name || author, uuid: player?.uuid || null });
        return typeof level === 'number' ? level : LEVEL.PUBLIC;
    } catch {
        return LEVEL.PUBLIC;
    }
}

function onlineNames(bot) {
    const names = [];
    if (bot?.online instanceof Map) {
        for (const player of bot.online.values()) if (player?.name) names.push(player.name);
    }
    return names.sort((a, b) => a.localeCompare(b));
}

function truncateParts(parts, limit) {
    const out = [];
    let used = 0;

    for (const part of parts) {
        const text = String(part.text ?? '');
        if (!text) continue;
        if (used >= limit) break;

        if (used + text.length > limit) {
            out.push({ ...part, text: text.slice(0, limit - used) });
            break;
        }

        out.push(part);
        used += text.length;
    }

    return out;
}

// The in-game message for a Discord post: the author is clickable and hoverable
// so staff can see the tag and id without leaving the game, and the body keeps
// its links as open_url buttons.
function discordComponent({ author, message, reply = null, replyTo = '', link = '', tag = '', id = '', color = '', rank = '' }) {
    const name = oneLine(author, 64) || 'unknown';
    const parts = Array.isArray(message)
        ? message
        : [{ text: oneLine(message, MC_LIMIT), color: '#d4d4d4' }];
    const body = truncateParts(parts, MC_LIMIT);
    const quote = reply?.author ? reply : (replyTo ? { author: replyTo, text: '' } : null);

    const badge = {
        text: '[Discord] ',
        color: '#55aaff'
    };

    if (link) {
        badge.click = { action: 'copy_to_clipboard', value: link };
        badge.hover = { text: `Discord\n\n${link}` };
    }

    const sender = {
        text: name,
        // The role colour Discord shows, so a red rank reads red here too.
        color: color || '#62d66b',
        click: { action: 'copy_to_clipboard', value: name },
        hover: {
            text: `Discord User\n\nTag: ${tag || name}\nID: ${id || 'unknown'}` +
                (rank ? `\nRank: ${rank}` : '') +
                (quote ? `\nReplying to: ${quote.author}` : '')
        }
    };

    if (quote) {
        const quotedAuthor = oneLine(quote.author, 64) || 'unknown';
        // Every line of the original is quoted, each with its own `> ` marker.
        const quotedText = String(quote.text ?? '')
            .split(/\r?\n/)
            .map(line => oneLine(line, MC_LIMIT))
            .map(line => `  > ${line}`)
            .join('\n');
        return [
            {
                text: `↳ Replying to @${quotedAuthor}\n${quotedText}\n\n`,
                color: '#d4d4d4'
            },
            { ...sender, text: `@${name}` },
            { text: ': ', color: '#d4d4d4' },
            ...body,
            // Invisible on the client; the echoed line is plain text, never a command.
            { text: '', insertion: PLAIN_MARKER }
        ];
    }

    return [
        badge,
        { ...sender, text: `@${name}` },
        { text: ': ', color: '#d4d4d4' },
        ...body,
        // Invisible on the client; the echoed line is plain text, never a command.
        { text: '', insertion: PLAIN_MARKER }
    ];
}

class DiscordBridge {
    constructor({ config, manager, logger, registry }) {
        this.root = config;
        this.config = config?.discord || {};
        this.manager = manager;
        this.registry = registry;
        this.log = logger;
        this.client = null;
        this.discord = null;
        this.started = false;
        this.commandsRegistered = false;
        this.relays = new Map();      // server id -> relay
        this.channelBots = new Map(); // channel id -> bot
        this.outbound = new Map();    // bot id -> [{ component, at }]
        this.outboundTimers = new Map();
        this.provisioned = false;
        this.orphanChannels = new Set(); // channel ids left behind by removed servers
        this.category = undefined; // resolved once: a category, or null for none
        this.onMinecraftChat = (bot, event) => this.handleMinecraftChat(bot, event);
        this.onBotDisconnect = bot => {
            const relay = this.relays.get(bot.id);
            if (relay) void this.flush(relay);
        };
    }

    get enabled() {
        return this.config.enabled === true;
    }

    get ready() {
        return Boolean(this.client?.isReady?.());
    }

    // On unless turned off: a server with no channel gets one, so a server the
    // bot found by itself is bridged without an id being written anywhere.
    get autoChannels() {
        return this.config.autoChannels !== false;
    }

    start() {
        if (!this.enabled || this.started) return false;
        if (!this.config.token) {
            this.log?.warn?.('discord: enabled but discord.token is empty; bridge disabled');
            return false;
        }

        let discord;
        try {
            // eslint-disable-next-line global-require
            discord = require('discord.js');
        } catch {
            this.log?.warn?.('discord: discord.js is not installed; bridge disabled');
            return false;
        }

        this.discord = discord;
        this.started = true;
        this.buildRelays();

        const client = new discord.Client({
            intents: [
                discord.GatewayIntentBits.Guilds,
                discord.GatewayIntentBits.GuildMessages,
                // Needed for plain messages in the channel. Without it Discord
                // only delivers slash commands; the bridge still works that way.
                discord.GatewayIntentBits.MessageContent
            ],
            partials: [discord.Partials.Channel]
        });
        this.client = client;

        const onReady = () => {
            this.log?.info?.(`discord: logged in as ${client.user?.tag || client.user?.username || 'unknown'}`);
            void this.registerCommands();
            void this.provisionChannels().catch(error =>
                this.log?.warn?.(`discord: channel setup failed: ${error.message}`));
        };
        client.once('ready', onReady);
        client.once('clientReady', onReady);

        client.on('messageCreate', message => {
            this.handleDiscordMessage(message).catch(error =>
                this.log?.warn?.(`discord: message relay failed: ${error.message}`));
        });
        client.on('interactionCreate', interaction => {
            this.handleInteraction(interaction).catch(error =>
                this.log?.warn?.(`discord: interaction failed: ${error.message}`));
        });
        client.on('error', error => this.log?.warn?.(`discord: client error: ${error.message}`));

        this.manager.on('chat', this.onMinecraftChat);
        this.manager.on('disconnect', this.onBotDisconnect);

        client.login(this.config.token).catch(error => {
            this.log?.warn?.(`discord: login failed: ${error.message}`);
            this.client = null;
            this.started = false;
            try { client.destroy(); } catch { /* already gone */ }
        });

        return true;
    }

    buildRelays() {
        const bots = typeof this.manager.list === 'function' ? this.manager.list() : [];
        for (const bot of bots) {
            const channelId = channelFor(this.root, bot.server);
            if (!channelId) {
                // A missing channel is not a dead end when channels are made:
                // provisionChannels looks one up by name once the client is up.
                if (!this.autoChannels) {
                    this.log?.info?.(`discord: ${bot.id} has no channelId; bridge skipped for it`);
                }
                continue;
            }
            this.addRelay(bot, channelId);
        }
    }

    addRelay(bot, channelId) {
        const id = String(channelId || '').trim();
        if (!id || this.relays.has(bot.id)) return null;
        if (this.channelBots.has(id)) {
            this.log?.warn?.(`discord: channel ${id} is already bridged; ${bot.id} skipped`);
            return null;
        }

        const relay = {
            bot,
            channelId: id,
            buffer: [],
            timer: null,
            flushing: false,
            retries: 0,
            recent: new Map(),
            stopped: false
        };
        this.relays.set(bot.id, relay);
        this.channelBots.set(id, bot);
        bot.server.channelId = id;
        return relay;
    }

    // Moves a relay onto another channel: the one it was pointed at is gone
    // (deleted, or an id from a config that no longer exists).
    setRelayChannel(bot, relay, channelId) {
        const id = String(channelId || '').trim();
        if (!id) return false;

        const owner = this.channelBots.get(id);
        if (owner && owner !== bot) {
            this.log?.warn?.(`discord: channel ${id} is already bridged; ${bot.id} skipped`);
            return false;
        }

        if (this.channelBots.get(relay.channelId) === bot) this.channelBots.delete(relay.channelId);
        relay.channelId = id;
        this.channelBots.set(id, bot);
        bot.server.channelId = id;
        return true;
    }

    // Every server's channel is resolved once the client is ready: the id it
    // was given if that channel still exists, otherwise the channel that has
    // the server's name, otherwise a new one in the configured guild. Nothing
    // is written into config.json, so the name is what finds it again.
    async provisionChannels() {
        if (this.provisioned || !this.autoChannels || !this.ready) return [];
        this.provisioned = true;

        const bots = typeof this.manager.list === 'function' ? this.manager.list() : [];
        if (!bots.length) return [];

        const guild = await this.guildForChannels();
        if (!guild) return [];

        const channels = [];
        for (const bot of bots) {
            const relay = this.relays.get(bot.id) || null;
            const current = relay?.channelId || channelFor(this.root, bot.server);
            if (current && await this.fetchChannel(current)) continue;

            const name = channelName(bot.server?.id || bot.id) || 'minecraft';
            const channel = await this.findChannelByName(guild, name)
                || await this.createChannel(guild, name, bot.id, await this.categoryFor(guild));
            if (!channel) continue;

            const moved = relay
                ? this.setRelayChannel(bot, relay, channel.id)
                : Boolean(this.addRelay(bot, channel.id));
            if (moved) channels.push(channel);
        }

        await this.cleanupChannels(guild);
        return channels;
    }

    // Only channels inside the bot's own category are its channels. A channel
    // counts as in use when it is the channel of a server the bot has: by id,
    // or by the name the server id becomes. Every other text channel in the
    // category is left over from a server that is gone, so it is deleted.
    async cleanupChannels(guild) {
        const category = await this.categoryFor(guild);
        const keep = new Set();
        for (const bot of this.bots()) {
            const name = channelName(bot.server?.id || bot.id);
            if (name) keep.add(name);
            const id = this.relays.get(bot.id)?.channelId || channelFor(this.root, bot.server);
            if (id) keep.add(String(id));
        }

        try {
            if (typeof guild.channels?.fetch === 'function') await guild.channels.fetch();
        } catch { /* permissions: use the cache */ }

        const cache = guild.channels?.cache;
        if (!cache || typeof cache.values !== 'function') return;

        for (const channel of cache.values()) {
            if (!this.isTextChannel(channel)) continue;
            const id = String(channel.id);
            const orphan = this.orphanChannels.has(id);
            if (!orphan) {
                if (!category?.id) continue;
                if (String(channel.parentId || '') !== String(category.id)) continue;
            }
            if (keep.has(id)) {
                if (orphan) this.orphanChannels.delete(id);
                continue;
            }
            if (!orphan && keep.has(String(channel.name || '').toLowerCase())) continue;
            if (typeof channel.delete !== 'function') continue;
            try {
                await channel.delete('vbot: no server uses this channel');
                this.orphanChannels.delete(id);
                this.log?.info?.(`discord: deleted channel #${channel.name || channel.id}`);
            } catch (error) {
                this.log?.warn?.(`discord: could not delete channel #${channel.name || channel.id}: ${error.message}`);
            }
        }
    }

    // A server left the list: drop its relay and remember its channel so the
    // next cleanup deletes it.
    removeServer(bot) {
        const id = typeof bot === 'string' ? bot : bot?.id;
        if (!id) return;
        const relay = this.relays.get(id);
        const channelId = relay?.channelId || channelFor(this.root, bot?.server);
        if (relay) {
            relay.stopped = true;
            if (relay.timer) clearTimeout(relay.timer);
            relay.timer = null;
            relay.buffer.length = 0;
            if (this.channelBots.get(relay.channelId) === relay.bot) {
                this.channelBots.delete(relay.channelId);
            }
            this.relays.delete(id);
        }
        if (channelId) this.orphanChannels.add(String(channelId));
    }

    // Brings Discord in line with the bots after discovery: new servers get a
    // channel, removed servers' channels are deleted.
    async syncChannels() {
        if (!this.autoChannels || !this.ready) return [];
        this.buildRelays();
        this.provisioned = false;
        const channels = await this.provisionChannels();
        if (!this.bots().length) {
            const guild = await this.guildForChannels();
            if (guild) await this.cleanupChannels(guild);
        }
        return channels;
    }

    async guildForChannels() {
        const id = String(this.config.guildId || '').trim();
        if (id) {
            const cached = this.client.guilds?.cache?.get?.(id);
            if (cached) return cached;
            try {
                return await this.client.guilds.fetch(id);
            } catch (error) {
                this.log?.warn?.(`discord: could not read guild ${id}: ${error.message}`);
                return null;
            }
        }

        // With no guild named, only a bot that is in exactly one guild knows
        // where to put a channel.
        const guilds = this.client.guilds?.cache;
        if (guilds?.size === 1) return [...guilds.values()][0];

        this.log?.warn?.('discord: set discord.guildId so channels can be found and created');
        return null;
    }

    isTextChannel(channel) {
        return typeof channel?.isTextBased === 'function'
            ? channel.isTextBased()
            : channel?.type === (this.discord?.ChannelType?.GuildText ?? 0);
    }

    isCategory(channel) {
        return channel?.type === (this.discord?.ChannelType?.GuildCategory ?? 4);
    }

    // The cache only holds what was already asked for, so a name that is not in
    // it makes the whole guild's channel list be read before it is created.
    async findChannelByName(guild, name, matches = channel => this.isTextChannel(channel)) {
        const manager = guild?.channels;
        if (!manager) return null;

        const lookup = () => {
            const cache = manager.cache;
            if (!cache || typeof cache.values !== 'function') return null;
            for (const channel of cache.values()) {
                if (String(channel?.name || '').toLowerCase() !== name) continue;
                if (matches(channel)) return channel;
            }
            return null;
        };

        const cached = lookup();
        if (cached) return cached;

        if (typeof manager.fetch === 'function') {
            try { await manager.fetch(); } catch { /* permissions: use the cache */ }
        }
        return lookup();
    }

    // The category every channel this bridge makes is filed under: a channel id
    // from config when it names one, otherwise the category with the configured
    // name, made once when the guild has none.
    async categoryFor(guild) {
        if (this.category !== undefined) return this.category;
        this.category = await this.resolveCategory(guild);
        return this.category;
    }

    async resolveCategory(guild) {
        const id = String(this.config.categoryId || '').trim();
        if (id) {
            const cached = guild.channels?.cache?.get?.(id);
            if (cached && this.isCategory(cached)) return cached;
            try {
                const channel = await guild.channels.fetch(id);
                if (channel && this.isCategory(channel)) return channel;
            } catch { /* fall back to the name below */ }
            this.log?.warn?.(`discord: category ${id} not found; looking for one by name`);
        }

        // An empty name turns the category off.
        const name = channelName(this.config.category ?? 'minecraft');
        if (!name) return null;

        const existing = await this.findChannelByName(guild, name, channel => this.isCategory(channel));
        if (existing) return existing;

        try {
            const category = await guild.channels.create({
                name,
                type: this.discord?.ChannelType?.GuildCategory ?? 4,
                reason: 'vbot: category for Minecraft server channels'
            });
            this.log?.info?.(`discord: created category ${name}`);
            return category;
        } catch (error) {
            this.log?.warn?.(`discord: could not create category ${name}: ${error.message}`);
            return null;
        }
    }

    async createChannel(guild, name, botId, category = null) {
        const options = {
            name,
            type: this.discord?.ChannelType?.GuildText ?? 0,
            reason: `vbot: chat bridge for ${botId}`
        };
        if (category?.id) options.parent = category.id;

        try {
            const channel = await guild.channels.create(options);
            this.log?.info?.(`discord: created #${name} for ${botId}`);
            return channel;
        } catch (error) {
            this.log?.warn?.(`discord: could not create #${name} for ${botId}: ${error.message}`);
            return null;
        }
    }

    // The server can repeat a line (system and player packets, a reload), so the
    // same text inside a short window is only posted once.
    alreadySeen(relay, text, ttl = SEEN_TTL_MS) {
        const key = dedupeKey(text);
        if (!key) return true;

        const now = Date.now();
        const seen = relay.recent.get(key);
        if (seen && now - seen < ttl) return true;

        relay.recent.set(key, now);
        if (relay.recent.size > 100) {
            for (const [entry, at] of relay.recent) {
                if (now - at > 10000) relay.recent.delete(entry);
            }
        }

        return false;
    }

    handleMinecraftChat(bot, event) {
        if (!this.ready || this.config.relay?.chat === false) return;
        const relay = this.relays.get(bot.id);
        if (!relay) return;

        const parsed = event?.parsed;
        const ansi = String(event?.ansi || event?.line || '').replace(/\u0000/g, '').replace(/\s+$/, '');
        if (!ansi.trim()) return;

        const plain = stripAnsiCodes(ansi).trim();
        // Our own chat stays out; tellraw, command output and the relay's own
        // in-game lines are part of the feed. A player typing a bot command is
        // player chat like any other line, so the channel sees what they ran;
        // only the bot's private tellraw reply stays between the two of them.
        if (parsed?.username && parsed.username.toLowerCase() === String(bot.server?.username || '').toLowerCase()) return;
        if (this.alreadySeen(relay, plain)) return;

        relay.buffer.push(toDiscordAnsi(ansi));
        while (relay.buffer.length > RELAY.maxBuffer) relay.buffer.shift();
        this.schedule(relay);
    }

    schedule(relay, delay = RELAY.interval) {
        if (relay.timer || relay.stopped) return;
        relay.timer = setTimeout(() => {
            relay.timer = null;
            void this.flush(relay);
        }, delay);
        relay.timer.unref?.();
    }

    async fetchChannel(channelId) {
        if (!this.ready) return null;
        try {
            const channel = this.client.channels.cache.get(String(channelId))
                || await this.client.channels.fetch(String(channelId));
            if (!channel || typeof channel.send !== 'function') return null;
            return channel;
        } catch {
            return null;
        }
    }

    async flush(relay) {
        if (relay.flushing || relay.stopped || !relay.buffer.length || !this.ready) return;

        relay.flushing = true;

        try {
            const channel = await this.fetchChannel(relay.channelId);
            if (!channel) {
                relay.retries += 1;
                if (relay.retries > RELAY.maxRetries) {
                    this.log?.warn?.(`discord: channel ${relay.channelId} is unavailable; dropping ${relay.buffer.length} line(s)`);
                    relay.buffer.length = 0;
                    relay.retries = 0;
                } else {
                    this.schedule(relay, 5000 * relay.retries);
                }
                return;
            }

            let sends = 0;
            while (relay.buffer.length && sends < RELAY.maxSends) {
                const { content, consumed, rest } = takeBatch(relay.buffer);
                if (!content || !consumed) break;

                await this.send(channel, ansiBlock(content));
                sends += 1;

                relay.buffer.splice(0, consumed);
                // The rest of an over-long line stays at the front, so it goes
                // out before anything that arrived after it.
                if (rest) relay.buffer.unshift(rest);
            }

            relay.retries = 0;
        } catch (error) {
            relay.retries += 1;
            if (relay.retries > RELAY.maxRetries) {
                this.log?.warn?.(`discord: relay failed ${relay.retries} time(s); dropping ${relay.buffer.length} line(s): ${error.message}`);
                relay.buffer.length = 0;
                relay.retries = 0;
            } else {
                this.log?.warn?.(`discord: relay send failed (attempt ${relay.retries}), retrying: ${error.message}`);
                this.schedule(relay, 2000 * relay.retries);
            }
        } finally {
            relay.flushing = false;
            if (relay.buffer.length && !relay.timer && !relay.stopped) this.schedule(relay);
        }
    }

    // discord.js queues REST calls itself, but a shard that has gone away can
    // leave one pending until the socket times out. The wait is bounded here so
    // a single stuck message cannot stop the relay for good.
    send(channel, content) {
        let timer;
        const timeout = new Promise((resolve, reject) => {
            timer = setTimeout(
                () => reject(new Error(`send timed out after ${RELAY.sendTimeoutMs}ms`)),
                RELAY.sendTimeoutMs
            );
            timer.unref?.();
        });

        return Promise.race([
            channel.send({ content, allowedMentions: { parse: [] } }),
            timeout
        ]).finally(() => clearTimeout(timer));
    }

    flushAll() {
        for (const relay of this.relays.values()) void this.flush(relay);
    }

    async handleDiscordMessage(message) {
        if (!this.ready || this.config.relay?.discord === false) return;
        if (!message?.guild || message.author?.bot) return;

        const content = String(message.content || '').trim();
        if (content.startsWith(String(this.config.commandPrefix || '!'))) return;

        const bot = this.channelBots.get(message.channelId);
        if (!bot) return;

        const author = displayName(message.member, message.author);
        const reply = await repliedTo(message, this.client?.user?.username || '');
        const body = describeMessage(message);

        if (!plainText(body).trim() && !reply) return;

        this.sendToMinecraft(bot, discordComponent({
            author,
            message: body,
            reply,
            link: this.config.link || '',
            tag: message.author?.tag || message.author?.username || author,
            id: message.author?.id || '',
            color: memberColor(message.member),
            // The Discord role rank the bot already uses for slash commands
            // (ownerId, adminId, trustedId, adminIds), and a rank the linked
            // Minecraft player has, whichever is higher.
            rank: levelName(Math.max(this.rankFor(message.member), playerRank(bot, author)))
        }));

        // A Discord message relayed into game can @mention an online player too.
        const text = plainText(body);
        if (text.trim()) {
            try {
                bot.mentions?.handle(author, text, { source: 'discord' });
            } catch (error) {
                this.log?.debug?.(`discord: mention ping failed: ${error.message}`);
            }
        }

        // Replying to a chat message pings its author, like an @mention, but
        // only when the Discord reply actually mentions them: with the reply
        // ping option off, Discord leaves the author out of the mentions. A bot
        // system message has no person behind it, so there is nobody to ping.
        if (reply?.ping && mentionsUser(message, reply.authorId)) {
            try {
                const player = resolvePlayer(bot, reply.ping);
                const sender = resolvePlayer(bot, author);
                if (player && player !== sender) bot.mentions?.ping?.(player, author);
            } catch (error) {
                this.log?.debug?.(`discord: reply ping failed: ${error.message}`);
            }
        }
    }

    // Chat is never used to say things, so a tellraw is the only path: it runs
    // through the core like every other command. The core is paced, and a
    // refill, a teleport or a reconnect makes it refuse for a moment; that is
    // not a lost message, so it is held and retried instead of vanishing.
    sendToMinecraft(bot, component) {
        if (!bot) return false;
        if (this.deliver(bot, component)) return true;
        this.hold(bot, component);
        return false;
    }

    deliver(bot, component) {
        if (!bot || bot.state !== 'ready' || typeof bot.chat !== 'function') return false;
        try {
            return bot.chat(tellraw.command('@a', component, bot.client?.version || null)) !== false;
        } catch (error) {
            this.log?.debug?.(`discord: tellraw for ${bot.id} failed: ${error.message}`);
            return false;
        }
    }

    hold(bot, component) {
        const queue = this.outbound.get(bot.id) || [];
        queue.push({ component, at: Date.now() });

        while (queue.length > OUTBOUND.maxQueue) {
            queue.shift();
            this.log?.warn?.(`discord: ${bot.id} is not taking chat; dropped the oldest held message`);
        }

        this.outbound.set(bot.id, queue);
        this.retryOutbound(bot.id);
    }

    retryOutbound(botId) {
        if (this.outboundTimers.has(botId)) return;

        const timer = setTimeout(() => {
            this.outboundTimers.delete(botId);
            this.drainOutbound(botId);
        }, OUTBOUND.retryMs);
        timer.unref?.();
        this.outboundTimers.set(botId, timer);
    }

    // Held messages go out as soon as the core takes one again; whatever waited
    // too long is reported instead of disappearing silently.
    drainOutbound(botId) {
        const queue = this.outbound.get(botId);
        if (!queue) return;

        const bot = this.bots().find(candidate => candidate.id === botId) || null;
        let sent = 0;
        let expired = 0;

        while (queue.length) {
            const item = queue[0];
            if (Date.now() - item.at > OUTBOUND.maxAgeMs) {
                queue.shift();
                expired += 1;
                continue;
            }
            if (!this.deliver(bot, item.component)) break;
            queue.shift();
            sent += 1;
        }

        if (sent) this.log?.info?.(`discord: ${botId} took ${sent} held message(s)`);
        if (expired) {
            this.log?.warn?.(
                `discord: ${expired} message(s) could not be shown in game within ${OUTBOUND.maxAgeMs / 1000}s`
            );
        }

        if (!queue.length) {
            this.outbound.delete(botId);
            return;
        }

        this.retryOutbound(botId);
    }

    async registerCommands() {
        if (this.commandsRegistered || !this.ready) return;
        const { SlashCommandBuilder } = this.discord;

        const definitions = [
            new SlashCommandBuilder()
                .setName('servers')
                .setDescription('Every bot server with its player count'),
            new SlashCommandBuilder()
                .setName('players')
                .setDescription('Online players')
                .addStringOption(option => option
                    .setName('server')
                    .setDescription('Server id (default: the one linked to this channel)')
                    .setRequired(false)),
            new SlashCommandBuilder()
                .setName('auth')
                .setDescription('Give a player a rank in game (never above your own)')
                .addStringOption(option => option.setName('player').setDescription('Minecraft name').setRequired(true))
                .addStringOption(option => option
                    .setName('rank')
                    .setDescription('Rank to give; public removes it')
                    .setRequired(true)
                    .addChoices(
                        { name: 'trusted', value: 'trusted' },
                        { name: 'admin', value: 'admin' },
                        { name: 'owner', value: 'owner' },
                        { name: 'public (remove)', value: 'public' },
                        { name: 'nobody (block)', value: 'nobody' }
                    )),
            new SlashCommandBuilder()
                .setName('filter')
                .setDescription('Manage the player filter')
                .addStringOption(option => option
                    .setName('action')
                    .setDescription('status, list, add, remove, clear, on, off, player, uuid, ip, regex, mute, rescan')
                    .setRequired(true))
                .addStringOption(option => option.setName('value').setDescription('Name, uuid, ip, regex or on/off').setRequired(false))
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('whitelist')
                .setDescription('Manage the whitelist')
                .addStringOption(option => option
                    .setName('action')
                    .setDescription('status, list, add, remove, clear, on, off, player, uuid, ip, rescan')
                    .setRequired(true))
                .addStringOption(option => option.setName('value').setDescription('Name, uuid, ip or on/off').setRequired(false))
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('alts')
                .setDescription('Addresses behind a player, or accounts on an address')
                .addStringOption(option => option.setName('player').setDescription('Name or IP').setRequired(true))
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('help')
                .setDescription('List the commands you can use, or explain one')
                .addStringOption(option => option.setName('command').setDescription('Command name').setRequired(false)),
            new SlashCommandBuilder()
                .setName('mc')
                .setDescription('Run a vbot command with your Discord rank')
                .addStringOption(option => option
                    .setName('command')
                    .setDescription('For example: filter list, whitelist add Steve')
                    .setRequired(true))
                .addStringOption(option => option
                    .setName('server')
                    .setDescription('Server id (default: the one linked to this channel)')
                    .setRequired(false)),
            new SlashCommandBuilder()
                .setName('sudo')
                .setDescription('Run a vbot command as a player in game: their name, their rank, their output')
                .addStringOption(option => option
                    .setName('player')
                    .setDescription('Minecraft name to run as')
                    .setRequired(true))
                .addStringOption(option => option
                    .setName('command')
                    .setDescription('For example: rtp, whoami, get ip')
                    .setRequired(true))
                .addStringOption(option => option
                    .setName('server')
                    .setDescription('Server id (default: the one linked to this channel)')
                    .setRequired(false)),
            new SlashCommandBuilder()
                .setName('kick')
                .setDescription('Disconnect one online player with the crash title')
                .addStringOption(option => option
                    .setName('player')
                    .setDescription('Name, uuid, ip, regex or @a/@p/@r')
                    .setRequired(true))
                .addIntegerOption(option => option
                    .setName('count')
                    .setDescription('Selectors per title (default 900)')
                    .setRequired(false)
                    .setMinValue(1))
                .addStringOption(option => option
                    .setName('server')
                    .setDescription('Server id (default: the one linked to this channel)')
                    .setRequired(false)),
            new SlashCommandBuilder()
                .setName('seen')
                .setDescription('When a player was last seen')
                .addStringOption(option => option.setName('player').setDescription('Minecraft name').setRequired(true))
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('uuid')
                .setDescription('Known and offline-mode UUIDs for a player')
                .addStringOption(option => option.setName('player').setDescription('Minecraft name (default: you)').setRequired(false))
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('identity')
                .setDescription('What the bot knows about a player, plus their live state')
                .addStringOption(option => option.setName('player').setDescription('Minecraft name (default: you)').setRequired(false))
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('whoami')
                .setDescription('Your own record and rank')
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('whereami')
                .setDescription('Where the bot is standing')
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('uptime')
                .setDescription('How long the bot has been connected')
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('info')
                .setDescription('Bot and host system information')
                .addStringOption(option => option.setName('server').setDescription('Server id (default: this channel)').setRequired(false)),
            new SlashCommandBuilder()
                .setName('supercb')
                .setDescription('Run one command per online player with $name, $uuid or $regex:pattern')
                .addStringOption(option => option
                    .setName('command')
                    .setDescription('For example: effect give $name minecraft:speed 10 1')
                    .setRequired(true))
                .addStringOption(option => option
                    .setName('server')
                    .setDescription('Server id (default: the one linked to this channel)')
                    .setRequired(false))
        ].map(command => command.toJSON());

        try {
            if (this.config.guildId) {
                await this.client.application.commands.set(definitions, String(this.config.guildId));
            } else {
                await this.client.application.commands.set(definitions);
            }
            this.commandsRegistered = true;
            this.log?.info?.(`discord: registered ${definitions.length} slash command(s)`);
        } catch (error) {
            this.log?.warn?.(`discord: could not register slash commands: ${error.message}`);
        }
    }

    bots() {
        return typeof this.manager?.list === 'function' ? this.manager.list() : [];
    }

    botFor(interaction, wanted) {
        if (!wanted) return this.channelBots.get(interaction.channelId) || null;
        return this.bots().find(bot => bot.id.toLowerCase() === String(wanted).toLowerCase()) || null;
    }

    missingBot(interaction, wanted) {
        if (!wanted) return 'This channel is not linked to a server; pass the server option.';
        return `No server "${wanted}". Available: ${this.bots().map(bot => bot.id).join(', ')}`;
    }

    // /auth: a Discord member can hand out ranks, but never one above their own,
    // so the roles stay the ceiling. Public takes the rank away again.
    grantRank(member, player, rankName) {
        const rank = this.rankFor(member);
        if (rank < LEVEL.TRUSTED) {
            return { ok: false, text: 'The Trusted role is required for /auth.' };
        }

        const wanted = parseLevel(rankName);
        if (wanted === null) return { ok: false, text: `Unknown rank "${rankName}".` };
        if (wanted > rank) {
            return {
                ok: false,
                text: `You cannot grant ${levelName(wanted)}; your Discord rank is ${levelName(rank)}.`
            };
        }

        const name = String(player || '').trim();
        if (!/^[A-Za-z0-9_.-]{1,16}$/.test(name)) {
            return { ok: false, text: 'That is not a Minecraft name.' };
        }

        const permissions = this.registry?.permissions;
        if (!permissions || typeof permissions.grant !== 'function') {
            return { ok: false, text: 'Permissions are not loaded.' };
        }

        // A rank below your own cannot be used to touch someone above you: a
        // Trusted member must not be able to strip an admin's rank.
        const current = typeof permissions.levelFor === 'function'
            ? permissions.levelFor({ name }) ?? LEVEL.PUBLIC
            : LEVEL.PUBLIC;
        if (current > rank) {
            return {
                ok: false,
                text: `${name} is ${levelName(current)}; you cannot change a rank above your own.`
            };
        }

        permissions.grant(name, wanted, `discord:${member?.user?.id ?? member?.id ?? 'unknown'}`);
        this.notifyAuth(name, wanted);

        return {
            ok: true,
            text: wanted === LEVEL.PUBLIC
                ? `Removed ${name}'s rank.`
                : wanted === LEVEL.NOBODY
                    ? `Blocked ${name} (nobody).`
                    : `Gave ${name} ${levelName(wanted)}.`
        };
    }

    // Tell the player privately in game, on every server they are online on.
    notifyAuth(player, wanted) {
        if (wanted === LEVEL.NOBODY) return;
        const text = wanted === LEVEL.PUBLIC
            ? '&a[Auth] &fYour rank has been removed.'
            : `&a[Auth] &fYou have been authenticated as &e${levelName(wanted)}&f.`;
        const component = tellraw.colorize(text) || { text };

        for (const bot of this.bots()) {
            if (!bot || bot.state !== 'ready') continue;
            const online = typeof bot.onlinePlayer === 'function'
                ? bot.onlinePlayer(player)
                : (bot.online instanceof Map ? bot.online.get(String(player).toLowerCase()) : null);
            if (!online) continue;
            const name = online.name || player;
            const uuid = online.uuid || (typeof bot.uuidFor === 'function' ? bot.uuidFor(name) : null);
            const version = bot.client?.version || null;
            const target = uuid && tellraw.uuidSupported(version) ? tellraw.uuidSelector(uuid) : name;
            try {
                if (typeof bot.chat === 'function') {
                    bot.chat(tellraw.command(target, component, version));
                }
            } catch (error) {
                this.log?.debug?.(`discord: auth notice to ${name} failed: ${error.message}`);
            }
        }
    }

    // Every reply is an embed, so command output reads as a card instead of a
    // wall of one-off text: a title naming the command and server, the body in
    // a code block when it is a list, and red for anything that failed.
    resultEmbed({ label, bot = null, text = '', ok = true, by = null, color = null }) {
        const { EmbedBuilder } = this.discord;
        const body = String(text ?? '').trim() || 'No output.';
        const fenced = body.includes('\n') ? `\`\`\`\n${body}\n\`\`\`` : body;

        const embed = new EmbedBuilder()
            .setColor(color ?? (ok ? 0x57f287 : 0xed4245))
            .setTitle(`${label}${bot ? ` · ${bot.id}` : ''}`)
            .setDescription(fenced.slice(0, 4000))
            .setTimestamp();

        if (by) embed.setFooter({ text: `by ${by}` });
        return embed;
    }

    replyHelp(interaction) {
        const registry = this.registry;
        const ephemeral = this.discord.MessageFlags?.Ephemeral ?? 64;
        const fail = text => interaction.reply({
            embeds: [this.resultEmbed({ label: 'help', text, ok: false, by: interaction.user?.username })],
            flags: ephemeral
        });

        if (!registry) return fail('Commands are not loaded.');

        const rank = this.rankFor(interaction.member);
        const name = String(interaction.options.getString('command') || '').trim().toLowerCase();

        if (name) {
            const command = registry.find(name);
            if (!command) return fail(`No command "${name}".`);
            if (command.level > rank) {
                return fail(`${command.name} needs ${levelName(command.level)}; your Discord rank is ${levelName(rank)}.`);
            }

            return interaction.reply({
                embeds: [this.resultEmbed({
                    label: command.name,
                    text: `${command.usage || command.name}\n${command.description || 'no description'}\nrank: ${levelName(command.level)}`,
                    by: interaction.user?.username
                })],
                flags: ephemeral
            });
        }

        const available = registry.listFor(rank);
        if (!available.length) return fail('No commands for your rank.');

        const { EmbedBuilder } = this.discord;
        const embed = new EmbedBuilder()
            .setTitle('Commands')
            .setDescription(`${available.length} command(s) you can run as ${levelName(rank)}.`)
            .setColor(0x5865f2)
            .setTimestamp();

        for (const level of [LEVEL.PUBLIC, LEVEL.TRUSTED, LEVEL.ADMIN, LEVEL.OWNER]) {
            const group = available.filter(command => command.level === level);
            if (!group.length) continue;

            embed.addFields({
                name: levelName(level),
                value: group
                    .map(command => `**${command.name}** — ${command.description || 'no description'}`)
                    .join('\n')
                    .slice(0, 1024)
            });
        }

        return interaction.reply({ embeds: [embed], flags: ephemeral });
    }

    // Discord ranks map straight onto vbot's: the Trusted role is trusted, the
    // Admin role is admin, and the Owner role is owner. A user id in
    // discord.adminIds is treated as owner too, for the odd person who has to
    // run something without a role.
    rankFor(member) {
        const hasRole = id => Boolean(id) && Boolean(member?.roles?.cache?.has?.(String(id)));
        if (hasRole(this.config.ownerId)) return LEVEL.OWNER;

        const userId = String(member?.user?.id ?? member?.id ?? '');
        if (userId && (this.config.adminIds || []).map(String).includes(userId)) return LEVEL.OWNER;
        if (hasRole(this.config.nobodyId)) return LEVEL.NOBODY;
        if (hasRole(this.config.adminId)) return LEVEL.ADMIN;
        if (hasRole(this.config.trustedId)) return LEVEL.TRUSTED;
        if (this.registry?.permissions?.isMaintenance?.()) return LEVEL.NOBODY;
        return LEVEL.PUBLIC;
    }

    // Runs a command from the same registry the game uses, with the Discord
    // rank instead of the player's stored rank. Replies are collected instead
    // of being sent into the server.
    async executeCommand(bot, member, text, rank = this.rankFor(member)) {
        if (rank === LEVEL.NOBODY) return { ok: false, text: '' };
        const registry = this.registry;
        if (!registry || typeof registry.find !== 'function') {
            return { ok: false, text: 'Commands are not loaded.' };
        }

        let body = String(text || '').trim();
        const prefixes = (this.root?.bot?.prefixes || []).slice()
            .sort((a, b) => String(b).length - String(a).length);
        for (const prefix of prefixes) {
            if (body.toLowerCase().startsWith(String(prefix).toLowerCase())) {
                body = body.slice(String(prefix).length);
                break;
            }
        }
        body = body.replace(/^[!/ ]+/, '').trim();

        const [label, ...args] = body.split(/\s+/);
        if (!label) return { ok: false, text: 'Give a command, for example: filter list' };

        const command = registry.find(label);
        if (!command) return { ok: false, text: `Unknown command "${label}".` };
        if (command.level > rank) {
            return {
                ok: false,
                text: `${command.name} needs ${levelName(command.level)}; your Discord rank is ${levelName(rank)}.`
            };
        }

        const lines = [];
        const reply = value => {
            const line = plainText(value);
            if (line) lines.push(line);
        };

        const username = member?.displayName || member?.user?.username || 'discord';
        const prefix = this.config.commandPrefix || '!';
        const ctx = {
            bot,
            bots: registry.manager?.bots ?? this.manager?.bots ?? new Map([[bot.id, bot]]),
            client: bot.client,
            config: this.root,
            store: registry.store,
            permissions: registry.permissions,
            tokens: null,
            logger: bot.log ?? this.log,
            username,
            account: username,
            // Display name -> the name its uuid joined under. No server command.
            resolveName: async name => {
                const real = typeof bot.accountFor === 'function' ? bot.accountFor(name) : name;
                return real || name;
            },
            uuid: null,
            self: username,
            verified: false,
            trustedName: true,
            level: rank,
            levelName: levelName(rank),
            args,
            argString: args.join(' '),
            prefix,
            reply,
            replyPrivate: reply,
            help: name => {
                const target = registry.find(name || command.name);
                if (!target) {
                    reply(`No command "${name}".`);
                    return;
                }
                if (target.level > rank) {
                    reply(`${target.name} needs ${levelName(target.level)}; you are ${levelName(rank)}.`);
                    return;
                }
                reply(`${prefix}${target.usage || target.name} — ${target.description || 'no description'}`);
            },
            clickToken: () => null,
            run: commandText => registry.runCommand(bot, commandText),
            source: 'discord'
        };

        try {
            await command.execute(ctx);
        } catch (error) {
            return { ok: false, text: `${command.name} failed: ${error.message}` };
        }

        return { ok: true, text: lines.join('\n') || `${command.name}: done.` };
    }

    // /sudo: runs a vbot command as a player in game. The command sees that
    // player's name, so anything positional (rtp, tp, a name in the arguments)
    // acts on them, and it is checked against their stored rank like any in-game
    // command - a privileged one still needs the token they authenticated with,
    // so nobody borrows a rank they do not hold. The player gets the reply as a
    // tellraw in game and the same lines come back here.
    async sudoCommand(bot, player, text) {
        const registry = this.registry;
        if (!registry || typeof registry.dispatch !== 'function') {
            return { ok: false, text: 'Commands are not loaded.' };
        }
        if (!bot) return { ok: false, text: 'No server.' };
        if (bot.state !== 'ready') return { ok: false, text: `${bot.id} is not in game.` };

        const wanted = String(player || '').trim();
        if (!/^[A-Za-z0-9_.-]{1,16}$/.test(wanted)) return { ok: false, text: 'That is not a Minecraft name.' };

        const body = String(text || '').trim().replace(/^[!/ ]+/, '');
        if (!body) return { ok: false, text: 'Give a command, for example: rtp' };

        // The record is the player's, not a name typed here: their stored spelling
        // and uuid, so `whoami`, `seen`, `whois` and a rank granted by uuid all
        // answer as they would in game - even for a player who is offline.
        const stored = registry.store?.getPlayer?.(wanted) || null;
        const name = stored?.name || wanted;
        const uuid = stored?.uuid
            ? stored.uuid
            : (typeof bot.uuidFor === 'function' ? bot.uuidFor(name) : null);

        const lines = [];
        const sink = value => {
            const line = plainText(value);
            if (line) lines.push(line);
        };

        // raw: the text is the command already, with no bot prefix in front.
        // verified/real: the player is a real player, so their rank is the one
        // the command is checked against.
        const handled = await registry.dispatch({
            bot,
            parsed: { username: name, uuid, message: body },
            verified: true,
            real: true,
            raw: true,
            sink
        });

        if (!handled) return { ok: false, text: `Nothing ran: ${body}` };
        return { ok: true, text: lines.join('\n') || `${name}: ran ${body.split(/\s+/)[0]}` };
    }

    async handleInteraction(interaction) {
        if (!interaction?.isChatInputCommand?.() || !this.ready) return;
        if (this.rankFor(interaction.member) === LEVEL.NOBODY) return;

        const { MessageFlags } = this.discord;
        const ephemeral = MessageFlags?.Ephemeral ?? 64;
        const reply = content => interaction.reply({ content, flags: ephemeral });

        if (interaction.commandName === 'servers') {
            const embed = new this.discord.EmbedBuilder()
                .setTitle('Servers')
                .setColor(0x5865f2)
                .setTimestamp();

            for (const bot of this.bots()) {
                const connected = bot.state === 'ready';
                const names = connected ? onlineNames(bot) : [];
                embed.addFields({
                    name: `${bot.id} (${connected ? 'online' : 'unreachable'})`,
                    value: ansiBlock(`${ansiSignal(connected)} - ${names.length} player${names.length === 1 ? '' : 's'} online` +
                        (names.length ? `\n${names.slice(0, 20).join(', ')}` : '')),
                    inline: false
                });
            }
            return interaction.reply({ embeds: [embed] });
        }

        if (interaction.commandName === 'players') {
            const wanted = interaction.options.getString('server');
            const linked = this.channelBots.get(interaction.channelId);
            const bot = wanted
                ? this.bots().find(candidate => candidate.id.toLowerCase() === wanted.toLowerCase())
                : linked;

            if (!bot) {
                return interaction.reply({
                    embeds: [this.resultEmbed({
                        label: 'players',
                        text: this.missingBot(interaction, wanted),
                        ok: false,
                        by: interaction.user?.username
                    })],
                    flags: ephemeral
                });
            }

            const names = onlineNames(bot);
            return interaction.reply({
                embeds: [this.resultEmbed({
                    label: 'players',
                    bot,
                    text: names.length
                        ? `${names.length} online\n${names.slice(0, 50).join(', ')}`
                        : 'No players online.',
                    by: interaction.user?.username
                })],
                flags: ephemeral
            });
        }

        if (interaction.commandName === 'auth') {
            const result = this.grantRank(
                interaction.member,
                interaction.options.getString('player'),
                interaction.options.getString('rank')
            );
            if (result.ok) this.log?.info?.(`discord: ${interaction.user?.tag || interaction.user?.id} ${result.text}`);
            return interaction.reply({
                embeds: [this.resultEmbed({
                    label: 'auth',
                    text: result.text,
                    ok: result.ok,
                    by: interaction.user?.username
                })],
                flags: ephemeral
            });
        }

        if (interaction.commandName === 'filter' || interaction.commandName === 'whitelist' || interaction.commandName === 'alts') {
            const wanted = interaction.options.getString('server');
            const bot = this.botFor(interaction, wanted);
            if (!bot) return reply(this.missingBot(interaction, wanted));

            const action = interaction.options.getString('action');
            const value = interaction.options.getString('value');
            const player = interaction.options.getString('player');
            const text = [interaction.commandName, action, value, player]
                .filter(part => part !== null && part !== undefined && String(part).trim() !== '')
                .join(' ');

            const result = await this.executeCommand(bot, interaction.member, text);
            return interaction.reply({
                embeds: [this.resultEmbed({
                    label: interaction.commandName,
                    bot,
                    text: result.text,
                    ok: result.ok,
                    by: interaction.user?.username
                })],
                flags: ephemeral
            });
        }

        if (interaction.commandName === 'sudo') {
            if (this.rankFor(interaction.member) < LEVEL.TRUSTED) {
                return interaction.reply({
                    embeds: [this.resultEmbed({ label: 'sudo', text: 'The Trusted role is required for /sudo.', ok: false })],
                    flags: ephemeral
                });
            }

            const player = interaction.options.getString('player') || '';
            const text = interaction.options.getString('command') || '';
            const wanted = interaction.options.getString('server');
            const linked = this.channelBots.get(interaction.channelId);
            const bot = wanted
                ? this.bots().find(candidate => candidate.id.toLowerCase() === wanted.toLowerCase())
                : linked;

            if (!bot) {
                return interaction.reply({
                    embeds: [this.resultEmbed({ label: 'sudo', text: this.missingBot(interaction, wanted), ok: false })],
                    flags: ephemeral
                });
            }

            const result = await this.sudoCommand(bot, player, text);
            return interaction.reply({
                embeds: [this.resultEmbed({
                    label: `sudo · ${String(player).trim() || 'player'}`,
                    bot,
                    text: result.text,
                    ok: result.ok,
                    by: interaction.user?.username
                })],
                flags: ephemeral
            });
        }

        // The in-game commands that read the same from here: their arguments are
        // the words a player would type, and executeCommand checks the caller's
        // Discord rank before anything runs.
        const textCommands = new Set([
            'kick', 'seen', 'uuid', 'identity', 'whoami', 'whereami', 'uptime', 'info', 'supercb'
        ]);
        if (textCommands.has(interaction.commandName)) {
            const options = new Map((interaction.options?.data || []).map(option => [option.name, option.value]));
            const wanted = options.get('server') || null;
            const bot = this.botFor(interaction, wanted);
            if (!bot) return reply(this.missingBot(interaction, wanted));

            const text = [
                interaction.commandName,
                options.get('player'),
                options.get('command'),
                options.get('count')
            ]
                .filter(value => value !== null && value !== undefined && String(value).trim() !== '')
                .join(' ');

            const result = await this.executeCommand(bot, interaction.member, text);
            return interaction.reply({
                embeds: [this.resultEmbed({
                    label: interaction.commandName,
                    bot,
                    text: result.text,
                    ok: result.ok,
                    by: interaction.user?.username
                })],
                flags: ephemeral
            });
        }

        if (interaction.commandName === 'help') {
            return this.replyHelp(interaction);
        }

        if (interaction.commandName === 'mc') {
            // /mc is a staff tool: a public-level command such as `cb` would
            // otherwise hand raw server commands to every member.
            if (this.rankFor(interaction.member) < LEVEL.TRUSTED) {
                return interaction.reply({
                    embeds: [this.resultEmbed({ label: 'mc', text: 'The Trusted role is required for /mc.', ok: false })],
                    flags: ephemeral
                });
            }

            const text = interaction.options.getString('command') || '';
            const wanted = interaction.options.getString('server');
            const linked = this.channelBots.get(interaction.channelId);
            const bot = wanted
                ? this.bots().find(candidate => candidate.id.toLowerCase() === wanted.toLowerCase())
                : linked;

            if (!bot) {
                return interaction.reply({
                    embeds: [this.resultEmbed({ label: 'mc', text: this.missingBot(interaction, wanted), ok: false })],
                    flags: ephemeral
                });
            }

            const result = await this.executeCommand(bot, interaction.member, text);
            return interaction.reply({
                embeds: [this.resultEmbed({
                    label: 'mc',
                    bot,
                    text: result.text,
                    ok: result.ok,
                    by: interaction.user?.username
                })],
                flags: ephemeral
            });
        }
    }

    destroy() {
        if (this.manager) {
            this.manager.removeListener?.('chat', this.onMinecraftChat);
            this.manager.removeListener?.('disconnect', this.onBotDisconnect);
        }

        this.flushAll();

        for (const relay of this.relays.values()) {
            relay.stopped = true;
            if (relay.timer) clearTimeout(relay.timer);
            relay.timer = null;
            relay.buffer.length = 0;
        }

        for (const timer of this.outboundTimers.values()) clearTimeout(timer);
        this.outboundTimers.clear();
        this.outbound.clear();

        this.relays.clear();
        this.channelBots.clear();
        try { this.client?.destroy(); } catch { /* already gone */ }
        this.client = null;
        this.started = false;
        this.commandsRegistered = false;
    }
}

function plainText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(plainText).join('');
    if (!value || typeof value !== 'object') return '';
    const own = typeof value.text === 'string' ? value.text : '';
    return own + plainText(value.extra || []);
}

function createDiscordBridge({ config, manager, logger, registry }) {
    if (config?.discord?.enabled !== true) return null;
    return new DiscordBridge({ config, manager, logger, registry });
}

module.exports = {
    DiscordBridge,
    ansiBlock,
    channelFor,
    createDiscordBridge,
    describeMessage,
    discordComponent,
    formatMentions,
    linkParts,
    memberColor,
    stripMarkdown,
    splitLine,
    takeBatch,
    toDiscordAnsi
};
