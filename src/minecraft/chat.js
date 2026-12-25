'use strict';

const { flatten, stripColors, toAnsi } = require('./text');
const { normalizeUuid } = require('./uuid');

const mcData = require('minecraft-data');

// A tellraw the bot sends for relayed user text carries this value in a hidden
// component field. When the server echoes it back as system chat it is marked
// plain, so the text is shown but never parsed or run as a bot command.
const PLAIN_MARKER = '__vbot_plain_text__';

function hasPlainMarker(value, depth = 0) {
    if (value === null || value === undefined || depth > 64) return false;
    if (typeof value === 'string') return value === PLAIN_MARKER;
    if (Array.isArray(value)) return value.some(item => hasPlainMarker(item, depth + 1));
    if (typeof value !== 'object') return false;
    return Object.values(value).some(child => hasPlainMarker(child, depth + 1));
}

// Translate components carry a key such as "advMode.setCommand.success"; the
// matching en_us table ships with minecraft-data, so it is resolved locally for
// whichever version this bot is running.
const languageCache = new Map();

function languageFor(version) {
    if (!version) return null;

    const key = String(version);
    if (languageCache.has(key)) return languageCache.get(key);

    let language = null;
    try {
        language = mcData(key)?.language || null;
    } catch {
        language = null;
    }

    languageCache.set(key, language);
    return language;
}

// Packet field names differ across protocol versions, so probe the known ones.
function chatTextFromPacket(packet, lang = null) {
    if (!packet) return '';
    if (typeof packet === 'string') return packet;

    const candidates = [
        packet.message,
        packet.plainMessage,
        packet.signedChat,
        packet.unsignedChat,
        packet.content,
        packet.unsignedChatContent,
        packet.formattedMessage,
        packet.body?.content
    ];

    for (const candidate of candidates) {
        const text = flatten(candidate, lang);
        if (text) return text;
    }
    return '';
}

// A player_chat packet also carries the decorated display name (rank prefix,
// colours). Only the message component may be used for the body, or the rank
// prefix would be printed instead of what the player actually said.
function messageAnsi(packet, message, lang) {
    const styled = toAnsi(packet.unsignedChatContent ?? packet.body?.content ?? null, lang);
    if (styled && stripColors(styled).trim() === message) return styled;
    return message;
}

// The server decorates player chat itself: rank prefix, name colour, message
// colours. Relaying that component keeps every colour it chose instead of
// inventing one, so the line in Discord looks like the line in game.
function decoratedName(packet, lang, username) {
    for (const candidate of [packet.networkName, packet.senderName, packet.message]) {
        const ansi = toAnsi(candidate, lang);
        const plain = stripColors(ansi).trim();
        if (!plain) continue;
        // An undecorated name adds nothing; the <name> framing below is clearer.
        if (plain === username) continue;
        return ansi;
    }
    return '';
}

function playerAnsi(packet, lang, username, message) {
    // Newer servers send the whole decorated line ready to print.
    const full = toAnsi(packet.formattedMessage, lang);
    if (full && stripColors(full).includes(message)) return full;

    // The same line usually arrives as unsignedChatContent, decoration and all:
    // rank prefix, coloured name, separator and the message. It is only the
    // message alone on some servers, which is why the body is compared first.
    const unsigned = toAnsi(packet.unsignedChatContent, lang);
    const unsignedPlain = stripColors(unsigned).trim();
    if (unsigned && unsignedPlain !== message && unsignedPlain.includes(message)) return unsigned;

    const body = messageAnsi(packet, message, lang);
    const name = decoratedName(packet, lang, username);
    if (name) return `${name} ${body}`;
    return username ? `<${username}> ${body}` : body;
}

// A packet can carry the same line more than once: a plugin puts the rank
// prefix in `message` and the whole line in another field. Taking whichever
// field came first relayed a bare `[OP] Name` and dropped what was said, so the
// field that renders the most text wins.
function fullestCandidate(packet, lang = null) {
    let best = null;

    for (const candidate of [
        packet.content,
        packet.message,
        packet.unsignedChatContent,
        packet.signedChat,
        packet.formattedMessage,
        packet.body?.content
    ]) {
        if (!candidate) continue;
        const ansi = toAnsi(candidate, lang);
        if (!ansi) continue;
        const plain = stripColors(ansi).trim();
        if (!plain) continue;
        if (!best || plain.length > best.plain.length) best = { ansi, plain };
    }

    return best;
}

// Display names arrive decorated by rank plugins ("[ADMIN] Alex"), so reduce
// them to the account name the server actually knows.
function senderName(component) {
    const text = stripColors(flatten(component)).trim();
    if (!text) return '';
    const stripped = text.replace(/^(?:\[[^\]]{0,32}\]\s*)+/, '').trim();
    const match = stripped.match(/^[A-Za-z0-9_.*-]{1,32}/);
    return match ? match[0] : '';
}

// A line that did not come from a player can keep its sender beside the message
// instead of inside it: profileless chat names it in `name`, disguised chat in
// `senderName`, and the chat type repeats it for both. Without reading it a
// `/say hello` from the console printed `hello` and dropped the `[Server]`.
function systemSender(packet, lang = null) {
    for (const candidate of [packet.name, packet.senderName, packet.type?.name]) {
        const text = stripColors(flatten(candidate, lang)).trim();
        if (text) return text;
    }
    return '';
}

const PATTERNS = [
    /^<([A-Za-z0-9_.*-]{1,32})>\s?(.*)$/,
    /^(?:\[[^\]]{1,32}\]\s*)*([A-Za-z0-9_.*-]{1,32})\s*[:»›>]\s+(.*)$/,
    /^(?:\[[^\]]{1,32}\]\s*)*([A-Za-z0-9_.*-]{1,32})\s*[,]\s+(.*)$/
];

// Returns { username, message } for player chat, or null for server output.
function parseChatLine(line) {
    const clean = stripColors(line).replace(/\s+$/, '');
    if (!clean) return null;

    for (const pattern of PATTERNS) {
        const match = clean.match(pattern);
        if (!match) continue;
        const message = match[2].trim();
        if (!message) continue;
        return { username: match[1], message };
    }
    return null;
}

// A message is only as trustworthy as the packet that carried it:
//
//  - player_chat is the server telling us "account X sent this", with the sender
//    uuid attached, so the name is not taken from text we could be tricked by.
//  - system_chat is free-form text. Anyone able to print a line - /sudo, a
//    plugin, a rank prefix, a tellraw - can make it look like player chat, so it
//    is reported as unverified and never grants a stored rank.
//
// `real` says the packet is the chat packet of a player: player_chat on 1.19+,
// and the old chat packet on the versions before them, where a formatted line is
// all the server sends. Everything else is printed text, which is what a custom
// chat plugin sends through tellraw, so a rank is only used for a real packet.
function chatEventFromPacket(event, packet, lang = null) {
    if (!packet) return null;

    if (event === 'player_chat') {
        const username = senderName(packet.networkName ?? packet.senderName);
        const message = typeof packet.plainMessage === 'string' && packet.plainMessage
            ? packet.plainMessage
            : stripColors(flatten(packet.unsignedChatContent, lang)).trim();
        if (!message) return null;

        return {
            line: username ? `<${username}> ${message}` : message,
            ansi: playerAnsi(packet, lang, username, message),
            message,
            username,
            uuid: normalizeUuid(packet.senderUuid ?? packet.sender),
            verified: true,
            real: true
        };
    }

    const best = fullestCandidate(packet, lang);
    const text = best ? best.plain : stripColors(chatTextFromPacket(packet, lang)).trim();
    if (!text) return null;

    // The sender is put back on the line when the packet carries one and the
    // message does not already name it, so server output reads like it does in
    // game: `[Server] hello` rather than `hello`.
    const sender = systemSender(packet, lang);
    const prefix = sender && !text.includes(sender) ? `[${sender}] ` : '';
    const styled = best ? best.ansi : text;
    return {
        line: `${prefix}${text}`,
        ansi: `${prefix}${styled}`,
        message: text,
        username: '',
        uuid: null,
        verified: false,
        real: event === 'chat',
        // Relayed user text is marked on the wire and is never a command.
        plain: hasPlainMarker(packet)
    };
}

module.exports = { chatTextFromPacket, chatEventFromPacket, languageFor, parseChatLine, senderName, systemSender, PLAIN_MARKER, hasPlainMarker };
