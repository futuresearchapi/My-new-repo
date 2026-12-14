'use strict';

// Tellraw components.
//
// Java 1.21.5 renamed the interactive fields and switched command arguments to
// SNBT: clickEvent/value became click_event/command, hoverEvent/contents became
// hover_event/value. The old shape still renders, but its clicks do nothing, so
// the shape has to follow the server version.
//
// Components here are plain objects with neutral fields:
//   { text, color, bold, italic, underlined,
//     click: { action, value },
//     hover: { text },
//     extra: [ ...components ] }

const MODERN_MAJOR = 1;
const MODERN_MINOR = 21;
const MODERN_PATCH = 5;

// Only the actions the bot uses; each has its own payload field in 1.21.5+.
const CLICK_FIELD = {
    open_url: 'url',
    run_command: 'command',
    suggest_command: 'command',
    copy_to_clipboard: 'value',
    change_page: 'page'
};

function isModern(version) {
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version ?? ''));
    if (!match) return true; // unknown: assume a current server

    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3] || 0);

    if (major !== MODERN_MAJOR) return major > MODERN_MAJOR;
    if (minor !== MODERN_MINOR) return minor > MODERN_MINOR;
    return patch >= MODERN_PATCH;
}

// A sprite is named by its full id: "block/stone" is minecraft:block/stone.
function namespaced(value, fallback = 'minecraft:items') {
    const name = String(value || fallback).trim();
    return name.includes(':') ? name : `minecraft:${name}`;
}

function quote(value) {
    return `'${String(value)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\n/g, '\\n')}'`;
}

function snbt(component) {
    if (Array.isArray(component)) return `[${component.map(snbt).join(',')}]`;

    const c = component || {};
    const parts = [];
    // An object component is one atlas sprite, or one player head, drawn in
    // place of a character.
    if (c.sprite) parts.push("object:'atlas'");
    else if (c.head) parts.push("object:'player'");
    else if (c.text !== undefined) parts.push(`text:${quote(c.text)}`);
    if (c.sprite) {
        parts.push(`atlas:${quote(namespaced(c.atlas, 'minecraft:blocks'))}`);
        parts.push(`sprite:${quote(namespaced(c.sprite))}`);
        // Shown by the console, a narrator, or a client that cannot draw it.
        if (c.fallback) parts.push(`fallback:{text:${quote(c.fallback)}}`);
        // No dark drop shadow behind a picture.
        parts.push('shadow_color:0');
    }
    if (c.head) {
        // A name is enough: the client looks the skin up the way a player head
        // item does.
        parts.push(`player:{name:${quote(c.head.name)}}`);
        if (c.head.hat === false) parts.push('hat:0b');
        parts.push('shadow_color:0');
    }
    if (c.color) parts.push(`color:${quote(c.color)}`);
    if (c.bold) parts.push('bold:1b');
    if (c.italic) parts.push('italic:1b');
    if (c.underlined) parts.push('underlined:1b');
    if (c.strikethrough) parts.push('strikethrough:1b');
    if (c.obfuscated) parts.push('obfuscated:1b');

    if (c.insertion) parts.push(`insertion:${quote(c.insertion)}`);

    if (c.click) {
        const field = CLICK_FIELD[c.click.action] || 'value';
        const payload = field === 'page' ? Number(c.click.value) : quote(c.click.value);
        parts.push(`click_event:{action:${quote(c.click.action)},${field}:${payload}}`);
    }

    if (c.hover) {
        parts.push(`hover_event:{action:'show_text',value:{text:${quote(c.hover.text)}}}`);
    }

    if (c.extra) parts.push(`extra:[${c.extra.map(snbt).join(',')}]`);

    return `{${parts.join(',')}}`;
}

function json(component) {
    if (Array.isArray(component)) return component.map(json);

    const c = component || {};
    const out = {};
    if (c.sprite) {
        out.type = 'object';
        out.object = 'atlas';
        out.atlas = namespaced(c.atlas, 'minecraft:blocks');
        out.sprite = namespaced(c.sprite);
        if (c.fallback) out.fallback = { text: String(c.fallback) };
    } else if (c.head) {
        out.type = 'object';
        out.object = 'player';
        out.player = { name: String(c.head.name) };
        if (c.head.hat === false) out.hat = false;
    } else if (c.text !== undefined) out.text = String(c.text);
    if (c.color) out.color = c.color;
    if (c.bold) out.bold = true;
    if (c.italic) out.italic = true;
    if (c.underlined) out.underlined = true;
    if (c.strikethrough) out.strikethrough = true;
    if (c.obfuscated) out.obfuscated = true;

    // Shift-clicking a chat line inserts this into the chat box.
    if (c.insertion) out.insertion = String(c.insertion);

    if (c.click) {
        // The pre-1.21.5 JSON shape always used "value".
        out.clickEvent = { action: c.click.action, value: String(c.click.value) };
    }

    if (c.hover) {
        out.hoverEvent = { action: 'show_text', contents: { text: c.hover.text } };
    }

    if (c.extra) out.extra = c.extra.map(json);

    return out;
}

// The component as it goes into the tellraw command.
function payload(component, version) {
    return isModern(version) ? snbt(component) : JSON.stringify(json(component));
}

function command(target, component, version) {
    return `/tellraw ${target} ${payload(component, version)}`;
}

// The target for a reply to one player. A name can be a nick or a renamed
// profile, and tellraw to that name reaches nobody; the uuid of the account
// never changes, so the server picks the player with that uuid.
//
// The `uuid("...")` shape arrived in 1.20.5. An older server needs the name.
function uuidSelector(uuid) {
    return `@p[nbt={UUID:uuid("${uuid}")}]`;
}

function uuidSupported(version) {
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version || ''));
    if (!match) return true;
    const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
    if (major !== 1) return major > 1;
    if (minor !== 20) return minor > 20;
    return patch >= 5;
}

// One command can hold only one chat line. A longer command is cut by the
// server in the middle of the JSON, and the rest shows up as plain text in
// chat, so a long message is sent as several whole commands instead.
const COMMAND_LIMIT = 256;

// Every piece of text with the style it inherits, in reading order, so a
// message can be packed into commands part by part.
function flatten(component, inherited = {}) {
    const out = [];
    const walk = (current, style) => {
        if (Array.isArray(current)) {
            for (const part of current) walk(part, style);
            return;
        }
        if (!current || typeof current !== 'object') return;

        const own = { ...style };
        for (const key of ['color', 'bold', 'italic', 'underlined', 'strikethrough', 'obfuscated']) {
            if (current[key] !== undefined) own[key] = current[key];
        }

        const text = current.text === undefined ? '' : String(current.text);
        if (text) {
            out.push({
                ...own,
                text,
                ...(current.click ? { click: current.click } : {}),
                ...(current.hover ? { hover: current.hover } : {})
            });
        } else if (current.sprite) {
            out.push({
                ...own,
                atlas: current.atlas,
                sprite: current.sprite,
                ...(current.click ? { click: current.click } : {}),
                ...(current.hover ? { hover: current.hover } : {})
            });
        } else if (current.head) {
            out.push({
                ...own,
                head: current.head,
                ...(current.click ? { click: current.click } : {}),
                ...(current.hover ? { hover: current.hover } : {})
            });
        }
        if (Array.isArray(current.extra)) {
            for (const part of current.extra) walk(part, own);
        }
    };
    walk(component, inherited);
    return out;
}

// Commands that carry the whole component, each one short enough to arrive as
// a single line. The text is never cut out of the message: only the split
// point between parts moves.
function commands(target, component, version, limit = COMMAND_LIMIT) {
    const parts = flatten(component);
    if (!parts.length) return [command(target, component, version)];

    const render = group => command(target, group.length === 1 ? group[0] : group, version);

    const out = [];
    let group = [];
    const flush = () => {
        if (!group.length) return;
        out.push(render(group));
        group = [];
    };

    for (const part of parts) {
        // A button starts its own line when the message does not fit on one:
        // then the words the button belongs to stay beside it.
        if (group.length && part.click && out.length === 0
            && render(parts).length > limit) {
            flush();
        }
        if (group.length && render([...group, part]).length > limit) flush();

        // A sprite or a head has no characters to cut, so it always stays whole.
        if (part.sprite || part.head) {
            group.push(part);
            continue;
        }

        // A part that cannot fit even on its own is cut by characters, and the
        // pieces before the last lose a button or a hover that would not work.
        if (render([part]).length > limit) {
            let rest = part.text;
            while (rest) {
                let take = rest.length;
                while (take > 1
                    && render([{ ...part, text: rest.slice(0, take) }]).length > limit) take--;
                const piece = { ...part, text: rest.slice(0, take) };
                if (take < rest.length) {
                    delete piece.click;
                    delete piece.hover;
                }
                out.push(render([piece]));
                rest = rest.slice(take);
            }
            continue;
        }

        group.push(part);
    }
    flush();

    return out;
}

function text(value, style = {}) {
    return { text: String(value), ...style };
}

const COLOR_CODES = {
    0: 'black', 1: 'dark_blue', 2: 'dark_green', 3: 'dark_aqua',
    4: 'dark_red', 5: 'dark_purple', 6: 'gold', 7: 'gray',
    8: 'dark_gray', 9: 'blue', a: 'green', b: 'aqua', c: 'red',
    d: 'light_purple', e: 'yellow', f: 'white'
};

const FORMAT_CODES = { l: 'bold', o: 'italic', n: 'underlined', m: 'strikethrough', k: 'obfuscated' };

// Whether the server can draw an atlas sprite in chat. The object component
// arrived in 1.21.9; an unknown version gets the plain text fallback.
function spritesSupported(version) {
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version ?? ''));
    if (!match) return false;

    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3] || 0);

    if (major !== 1) return major > 1;
    if (minor !== 21) return minor > 21;
    return patch >= 9;
}

// Turns "&aReady &7- 12ms" (or the section-sign form) into coloured parts, so
// ordinary text replies can carry colour without building components by hand.
// Returns null when there is nothing to convert.
function colorize(value) {
    const source = String(value ?? '');
    if (!/[&\u00a7][0-9a-fk-or]/i.test(source)) return null;

    const parts = [];
    let style = {};
    let buffer = '';

    const flush = () => {
        if (!buffer) return;
        parts.push({ text: buffer, ...style });
        buffer = '';
    };

    for (let index = 0; index < source.length; index++) {
        const char = source[index];
        const code = char === '&' || char === '\u00a7' ? source[index + 1]?.toLowerCase() : null;

        if (code && (code === 'r' || COLOR_CODES[code] || FORMAT_CODES[code])) {
            flush();
            if (code === 'r') style = {};
            else if (COLOR_CODES[code]) style = { color: COLOR_CODES[code] };
            else style = { ...style, [FORMAT_CODES[code]]: true };
            index++;
            continue;
        }

        buffer += char;
    }

    flush();
    return parts.length ? parts : null;
}

module.exports = { colorize, command, commands, flatten, isModern, json, namespaced, payload, snbt, spritesSupported, text, uuidSelector, uuidSupported, COMMAND_LIMIT };
