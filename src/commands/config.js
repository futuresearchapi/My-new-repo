'use strict';

// The settings an admin may change while the bot runs, and the command that
// changes them.
//
// Only the keys in EDITABLE are touched: it is a short list of switches with a
// live effect, not the whole config file. Nothing is written to config.json, so
// a change lasts for this run - the file stays the record of what the bot is
// meant to do on the next start.
//
// A module that copies its settings at construction is told to re-read them
// through `applyConfig`, so `config selfCare.enabled off` stops self care now
// rather than after a restart.

// path, kind, what it does. `kind` is 'boolean', 'number' or 'text'; an entry
// with `choices` only takes one of them.
const EDITABLE = [
    ['selfCare.enabled', 'boolean', 'op, creative, command spy and vanish asks'],
    ['selfCare.creative', 'boolean', 'ask for creative and stay in it'],
    ['selfCare.commandSpy', 'boolean', 'turn command spy on'],
    ['selfCare.vanish', 'boolean', 'vanish when the server allows it'],
    ['selfCare.unmute', 'boolean', 'undo a mute the server puts on the bot'],
    ['selfCare.recoverWorld', 'boolean', 'come back from the end or the nether'],
    ['selfCare.gamemode', 'text', 'ask for creative with a packet or a command', ['packet', 'command']],
    ['selfCare.chatCommands', 'boolean', 'send op and gamemode as chat lines'],
    ['bot.reply', 'text', 'how replies are sent', ['tellraw', 'chat']],
    ['bot.inGamePrefixes', 'boolean', 'let chat lines start commands'],
    ['chat.trustUnsigned', 'text', 'trust chat the server did not sign', ['auto', 'true', 'false']],
    ['list.scanMs', 'number', 'how often @a is asked who is online'],
    ['ai.enabled', 'boolean', 'the ai command'],
    ['cloops.enabled', 'boolean', 'persistent command loops'],
    ['filterGuard.enabled', 'boolean', 'leave and change address when deopped in a loop'],
    ['core.enabled', 'boolean', 'run commands through core command blocks'],
    ['core.refill.enabled', 'boolean', 'rebuild the core when it is damaged'],
    ['core.minicore.method', 'text', 'how the bot gets its own block down', ['fill', 'place', 'oneshot']],
    ['core.minicore.hotbarSlot', 'number', 'hotbar slot (0-8) the command block is held in'],
    ['core.minicore.removeMs', 'number', 'oneshot: how long the block stands before it is broken']
];

const PER_PAGE = 8;

function get(object, key) {
    return key.split('.').reduce((value, part) => (value === null || value === undefined ? value : value[part]), object);
}

function set(object, key, value) {
    const parts = key.split('.');
    const last = parts.pop();
    let target = object;
    for (const part of parts) {
        if (!target[part] || typeof target[part] !== 'object') target[part] = {};
        target = target[part];
    }
    target[last] = value;
}

function show(value) {
    if (value === undefined) return '(unset)';
    if (typeof value === 'string') return value === '' ? '""' : value;
    return String(value);
}

function parse(entry, raw) {
    const [key, kind, , choices] = entry;
    const text = String(raw ?? '').trim();

    if (kind === 'boolean') {
        if (/^(1|on|true|yes|enable|enabled)$/i.test(text)) return { value: true };
        if (/^(0|off|false|no|disable|disabled)$/i.test(text)) return { value: false };
        return { error: `${key} is on or off (true/false)` };
    }

    if (kind === 'number') {
        const number = Number(text);
        if (!Number.isFinite(number)) return { error: `${key} takes a number` };
        if (key === 'core.minicore.hotbarSlot' && (number < 0 || number > 8)) {
            return { error: 'core.minicore.hotbarSlot is 0 to 8' };
        }
        if (number < 0) return { error: `${key} cannot be negative` };
        return { value: Math.floor(number) };
    }

    if (choices && !choices.includes(text.toLowerCase())) {
        return { error: `${key} is one of: ${choices.join(', ')}` };
    }
    return { value: choices ? text.toLowerCase() : text };
}

// A module that cached its settings is told to read them again. Nothing else
// needs telling: the rest read `config` when they use it.
function applyTo(bot, key) {
    const config = bot?.config;
    if (!config) return;
    if (key.startsWith('selfCare.') || key === 'selfCare.enabled') {
        bot.selfCare?.applyConfig?.(config.selfCare);
    }
    if (key.startsWith('core.')) {
        bot.core?.applyConfig?.(config.core);
    }
}

function format(entry, config) {
    const [key, kind, about, choices] = entry;
    const value = show(get(config, key));
    const type = choices ? `[${choices.join('|')}]` : kind === 'boolean' ? '[on|off]' : '';
    return `&7${key} &f= &a${value} &8${type} &7${about}`;
}

module.exports = {
    name: 'config',
    aliases: ['cfg'],
    description: 'Show or change the settings that can be changed while the bot runs',
    usage: 'config [list [page] | <key> [value]]',
    level: 'admin',

    async execute(ctx) {
        const config = ctx.bot?.config;
        if (!config) return ctx.reply('No config loaded.');

        const first = String(ctx.args[0] ?? '').toLowerCase();

        if (!first || first === 'list') {
            const pages = Math.max(1, Math.ceil(EDITABLE.length / PER_PAGE));
            const page = Math.min(Math.max(Number(ctx.args[1]) || 1, 1), pages);
            const slice = EDITABLE.slice((page - 1) * PER_PAGE, page * PER_PAGE);
            return ctx.reply(
                `&7editable settings &8(${page}/${pages}, ${EDITABLE.length} total)\n` +
                slice.map(entry => format(entry, config)).join('\n') +
                `\n&8${ctx.prefix}config list ${page < pages ? page + 1 : 1} for the rest`
            );
        }

        const entry = EDITABLE.find(item => item[0].toLowerCase() === first);
        if (!entry) {
            return ctx.reply(`&7${first} is not editable. &f${ctx.prefix}config list&7 shows what is.`);
        }

        const [key] = entry;
        // One word is a question, two or more is a change.
        if (ctx.args.length < 2) {
            return ctx.reply(format(entry, config));
        }

        const parsed = parse(entry, ctx.args.slice(1).join(' '));
        if (parsed.error) return ctx.reply(`&c${parsed.error}`);

        set(config, key, parsed.value);
        applyTo(ctx.bot, key);
        ctx.logger?.info(`config ${key} = ${show(parsed.value)} by ${ctx.username || 'unknown'}`);
        return ctx.reply(`&7${key} &f= &a${show(get(config, key))}`);
    }
};

module.exports.EDITABLE = EDITABLE;
module.exports.get = get;
module.exports.set = set;
module.exports.parse = parse;
