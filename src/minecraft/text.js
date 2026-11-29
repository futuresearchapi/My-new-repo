'use strict';

// Components arrive as a JSON string, a component object, or an array of
// components depending on protocol version and packet, so decode first.
function decode(component) {
    if (typeof component !== 'string') return component;
    const trimmed = component.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return component;
    try {
        return JSON.parse(trimmed);
    } catch {
        return component;
    }
}

// A component can be a heap bomb: a translate key with N placeholders, whose
// argument is the same key again N deep, expands to N^depth characters from a
// few hundred bytes (16^8 is four billion). Every render is capped, and the cap
// is shared by the whole line, so nothing past it is ever built. The depth and
// node caps also stop a deeply nested or very wide component from being walked.
const MAX_TEXT = 8192;
const MAX_DEPTH = 128;
const MAX_NODES = 20000;

function newState() {
    return { budget: MAX_TEXT, depth: 0, nodes: 0 };
}

function take(text, state) {
    if (!text || !state || state.budget <= 0) return '';
    const value = String(text);
    if (value.length > state.budget) {
        const out = value.slice(0, state.budget);
        state.budget = 0;
        return out;
    }
    state.budget -= value.length;
    return value;
}

// NBT-shaped text arrives from minecraft-protocol as prismarine-nbt nodes
// ({ type: 'compound', value: { text: { type: 'string', value: 'hi' } } }),
// not as plain components, so unwrap them before flattening.
function unwrapNbt(value, depth = 0, state = null) {
    if (depth > MAX_DEPTH) return null;
    if (state && state.nodes >= MAX_NODES) return null;
    if (value === null || typeof value !== 'object') return value;
    if (state) state.nodes += 1;
    if (Array.isArray(value)) return value.map(child => unwrapNbt(child, depth + 1, state));

    if (typeof value.type === 'string' && 'value' in value) {
        const inner = value.value;
        if (value.type === 'compound') {
            const out = {};
            for (const [key, child] of Object.entries(inner || {})) out[key] = unwrapNbt(child, depth + 1, state);
            return out;
        }
        if (value.type === 'list') {
            const items = inner && Array.isArray(inner.value) ? inner.value : [];
            return items.map(child => unwrapNbt(child, depth + 1, state));
        }
        if (value.type === 'byte') return Boolean(inner);
        return unwrapNbt(inner, depth + 1, state);
    }

    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = unwrapNbt(child, depth + 1, state);
    return out;
}

// Flattens a Minecraft chat component into plain text. A translate component
// carries a key and arguments, not the sentence, so the version's language
// table turns "advMode.setCommand.success" into "Command set: %s". Without a
// table the key is shown, which is what the client would print for a string it
// has no translation for.
function flatten(component, lang = null, state = null) {
    state = state || newState();
    if (state.budget <= 0 || state.depth > MAX_DEPTH || state.nodes >= MAX_NODES) return '';

    component = unwrapNbt(decode(component), 0, state);
    if (component === null || component === undefined) return '';
    if (typeof component === 'string') return take(component, state);
    if (typeof component === 'number' || typeof component === 'boolean') return take(String(component), state);
    if (typeof component !== 'object') return '';

    state.nodes += 1;
    state.depth += 1;
    try {
        if (Array.isArray(component)) {
            let out = '';
            for (const child of component) {
                if (state.budget <= 0 || state.nodes >= MAX_NODES) break;
                out += flatten(child, lang, state);
            }
            return out;
        }

        let out = '';
        let argsDone = false;

        if (typeof component.text === 'string') {
            out += interpolate(component.text, component.with, lang, state);
        } else if (typeof component.translate === 'string') {
            const args = Array.isArray(component.with) ? component.with : [];
            const template = lang ? lang[component.translate] : null;

            // Some servers and plugins send the format string as the translate key
            // ("[%s] %s › %s") instead of a real key, so a missing key is used as
            // the template rather than printed with the arguments glued after it.
            const resolved = typeof template === 'string';
            const format = resolved ? template : component.translate;
            out += interpolate(format, args, lang, state);
            // Without a table, a key that has placeholders is a format in its own
            // right; one that has none keeps its arguments appended so nothing is
            // silently lost.
            argsDone = resolved || /%%|%(?:\d+\$)?[sd]/.test(format);
        } else if (typeof component.keybind === 'string') {
            out += take(component.keybind, state);
        } else if (typeof component.selector === 'string') {
            out += take(component.selector, state);
        } else if (component[''] !== undefined) {
            // A plugin can write literal text under an empty key, and the client
            // draws it as if it were `text`. Essentials' `/sudo <player> c:<msg>`
            // puts the message there, so without this the line stops at the rank
            // prefix and the name.
            out += flatten(component[''], lang, state);
        }

        const args = Array.isArray(component.with) ? component.with : [];
        if (!argsDone && args.length && typeof component.text !== 'string') {
            for (const child of args) {
                if (state.budget <= 0 || state.nodes >= MAX_NODES) break;
                out += flatten(child, lang, state);
            }
        }
        if (component.extra && state.budget > 0 && state.nodes < MAX_NODES) {
            out += flatten(component.extra, lang, state);
        }

        return out;
    } finally {
        state.depth -= 1;
    }
}

// Minecraft has both positional (%s, %d) and indexed (%1$s) placeholders. The
// literal parts are charged to the same budget as the arguments, so a template
// full of placeholders cannot run past the cap either.
function interpolate(template, args, lang = null, state = null) {
    const text = String(template);
    if (!Array.isArray(args) || !args.length) return take(text, state);

    let index = 0;
    let last = 0;
    let out = '';
    const pattern = /%%|%(?:(\d+)\$)?[sd]/g;
    let match;
    while ((match = pattern.exec(text))) {
        if (!state || state.budget <= 0) break;
        out += take(text.slice(last, match.index), state);
        last = pattern.lastIndex;
        if (match[0] === '%%') {
            out += take('%', state);
            continue;
        }
        const at = match[1] ? Number(match[1]) - 1 : index++;
        if (at < args.length) out += flatten(args[at], lang, state);
    }
    if (!state || state.budget > 0) out += take(text.slice(last), state);
    return out;
}

// A translate component is a format string, and each argument is drawn with the
// colours it carries. Flattening first would paint the whole line in the
// format's own style, which is how a ChipmunkMod line lost its green name: the
// format is "[%s] %s › %s" in dark grey, with a green name argument.
function translateRuns(component, lang = null) {
    if (typeof component.translate !== 'string') return null;

    const args = Array.isArray(component.with) ? component.with : [];
    if (!args.length) return null;

    const template = lang ? lang[component.translate] : null;
    const format = typeof template === 'string' ? template : component.translate;
    if (!/%%|%(?:\d+\$)?[sd]/.test(format)) return null;

    const runs = [];
    let index = 0;
    let literal = '';
    const flush = () => {
        if (!literal) return;
        runs.push({ text: literal });
        literal = '';
    };

    for (const token of format.split(/(%%|%(?:\d+\$)?[sd])/)) {
        if (!token) continue;
        if (token === '%%') {
            literal += '%';
            continue;
        }

        const placeholder = /^%(?:(\d+)\$)?[sd]$/.exec(token);
        if (!placeholder) {
            literal += token;
            continue;
        }

        flush();
        const at = placeholder[1] ? Number(placeholder[1]) - 1 : index++;
        if (at < args.length) runs.push({ arg: args[at] });
    }
    flush();

    return runs;
}

function stripColors(text) {
    return String(text ?? '').replace(/\u00a7./g, '').replace(/\x1b\[[0-9;]*m/g, '');
}

const NAMED_COLORS = {
    black: '#000000',
    dark_blue: '#0000aa',
    dark_green: '#00aa00',
    dark_aqua: '#00aaaa',
    dark_red: '#aa0000',
    dark_purple: '#aa00aa',
    gold: '#ffaa00',
    gray: '#aaaaaa',
    dark_gray: '#555555',
    blue: '#5555ff',
    green: '#55ff55',
    aqua: '#55ffff',
    red: '#ff5555',
    light_purple: '#ff55ff',
    yellow: '#ffff55',
    white: '#ffffff'
};

// Colours are rendered as truecolor ANSI, the way a client does, and only
// reduced to the sixteen terminal colours on the way into Discord.
function ansiRgb(color) {
    if (!color || typeof color !== 'string') return null;
    const key = color.toLowerCase();
    const hex = NAMED_COLORS[key] || (/^#[0-9a-f]{6}$/.test(key) ? key : null);
    if (!hex) return null;

    return [
        parseInt(hex.slice(1, 3), 16),
        parseInt(hex.slice(3, 5), 16),
        parseInt(hex.slice(5, 7), 16)
    ];
}

function ansiTruecolor([red, green, blue]) {
    return `\x1b[38;2;${red};${green};${blue}m`;
}

// Legacy servers put colours in the text as §-codes; they are turned into the
// same ANSI the relay already understands instead of being stripped.
const LEGACY_COLORS = {
    '0': '#000000', '1': '#0000aa', '2': '#00aa00', '3': '#00aaaa', '4': '#aa0000', '5': '#aa00aa',
    '6': '#ffaa00', '7': '#aaaaaa', '8': '#555555', '9': '#5555ff', a: '#55ff55', b: '#55ffff',
    c: '#ff5555', d: '#ff55ff', e: '#ffff55', f: '#ffffff'
};

// Bold, italic, underline, blink (how a terminal can fake obfuscated) and
// strikethrough, plus the reset.
const LEGACY_STYLES = { k: 5, l: 1, m: 9, n: 4, o: 3, r: 0 };

function legacyAnsi(text) {
    return String(text ?? '').replace(/\u00a7([0-9a-fk-or])/gi, (_, code) => {
        const key = code.toLowerCase();
        if (key in LEGACY_STYLES) return `\x1b[${LEGACY_STYLES[key]}m`;
        const rgb = ansiRgb(LEGACY_COLORS[key]);
        return rgb ? ansiTruecolor(rgb) : '';
    });
}

const PLAIN_STYLE = {
    color: null,
    bold: false,
    italic: false,
    underlined: false,
    strikethrough: false,
    obfuscated: false
};

// A component only overrides what it sets; everything else comes from its
// parent, which is how the client draws a line.
function styleOf(component, inherited) {
    const style = { ...inherited };
    const color = component.color;

    if (typeof color === 'string') {
        if (color.toLowerCase() === 'reset') {
            Object.assign(style, PLAIN_STYLE);
        } else {
            const rgb = ansiRgb(color);
            if (rgb) style.color = rgb;
        }
    }

    for (const flag of ['bold', 'italic', 'underlined', 'strikethrough', 'obfuscated']) {
        if (typeof component[flag] === 'boolean') style[flag] = component[flag];
    }

    return style;
}

function styleAnsi(style) {
    const flags = [];
    if (style.bold) flags.push(1);
    if (style.italic) flags.push(3);
    if (style.underlined) flags.push(4);
    if (style.obfuscated) flags.push(5);
    if (style.strikethrough) flags.push(9);

    if (!style.color && !flags.length) return '';

    // Styling without a colour has to clear whatever colour came before it.
    let out = style.color ? ansiTruecolor(style.color) : '\x1b[39m';
    for (const flag of flags) out += `\x1b[${flag}m`;
    return out;
}

function pushAnsi(text, prefix, out) {
    const value = legacyAnsi(text).replace(/\u00a7./g, '');
    if (!value) return;
    out.push([value, prefix]);
}

function collectAnsi(component, inherited, out, lang = null, state = null) {
    state = state || newState();
    if (state.budget <= 0 || state.depth > MAX_DEPTH || state.nodes >= MAX_NODES) return;

    component = unwrapNbt(decode(component), 0, state);
    if (component === null || component === undefined) return;

    if (Array.isArray(component)) {
        for (const child of component) {
            if (state.budget <= 0 || state.nodes >= MAX_NODES) break;
            collectAnsi(child, inherited, out, lang, state);
        }
        return;
    }

    if (typeof component !== 'object') {
        const text = flatten(component, lang, state);
        if (text) pushAnsi(text, styleAnsi(inherited), out);
        return;
    }

    state.nodes += 1;
    state.depth += 1;
    try {
        const style = styleOf(component, inherited);

        const runs = translateRuns(component, lang);
        if (runs) {
            for (const run of runs) {
                if (state.budget <= 0) break;
                if ('text' in run) {
                    const text = take(run.text, state);
                    if (text) pushAnsi(text, styleAnsi(style), out);
                } else {
                    collectAnsi(run.arg, style, out, lang, state);
                }
            }
            for (const child of Array.isArray(component.extra) ? component.extra : []) {
                if (state.budget <= 0 || state.nodes >= MAX_NODES) break;
                collectAnsi(child, style, out, lang, state);
            }
            return;
        }

        if (Array.isArray(component.extra) && component.extra.length) {
            const base = { ...component };
            delete base.extra;
            const text = flatten(base, lang, state);
            if (text) pushAnsi(text, styleAnsi(style), out);
            for (const child of component.extra) {
                if (state.budget <= 0 || state.nodes >= MAX_NODES) break;
                collectAnsi(child, style, out, lang, state);
            }
            return;
        }

        const text = flatten(component, lang, state);
        if (text) pushAnsi(text, styleAnsi(style), out);
    } finally {
        state.depth -= 1;
    }
}

// Renders a chat component as a single ANSI-styled line: the colours and styles
// the server sent, as 24-bit escapes, which both terminals and Discord read.
function toAnsi(component, lang = null) {
    const parts = [];
    collectAnsi(component, PLAIN_STYLE, parts, lang, newState());
    if (!parts.length) return '';

    const styled = parts.some(([text, prefix]) => prefix || text.includes('\x1b['));

    // A part with no style of its own is drawn in the client's default colour,
    // not in whatever the part before it left behind. Without a reset the
    // message after a coloured name comes out in the name's colour.
    let out = '';
    let styledRun = false;
    for (const [text, prefix] of parts) {
        if (prefix) {
            out += prefix;
            styledRun = true;
        } else if (styledRun) {
            out += '\x1b[0m';
            styledRun = false;
        }

        out += text;
        if (text.includes('\x1b[')) styledRun = true;
    }

    return out + (styled ? '\x1b[0m' : '');
}

// Tellraw wants the colour name or hex as written, not the ANSI escapes the
// relay uses, so parts keep the component's own value and its own inheritance.
const PART_FLAGS = ['bold', 'italic', 'underlined', 'strikethrough', 'obfuscated'];

const LEGACY_COLOR_NAMES = {
    '0': 'black', '1': 'dark_blue', '2': 'dark_green', '3': 'dark_aqua', '4': 'dark_red',
    '5': 'dark_purple', '6': 'gold', '7': 'gray', '8': 'dark_gray', '9': 'blue',
    a: 'green', b: 'aqua', c: 'red', d: 'light_purple', e: 'yellow', f: 'white'
};

const LEGACY_FLAGS = { k: 'obfuscated', l: 'bold', m: 'strikethrough', n: 'underlined', o: 'italic' };

function partStyle(component, inherited) {
    const style = { ...inherited };
    const color = component.color;

    if (typeof color === 'string') {
        const key = color.toLowerCase();
        if (key === 'reset') Object.assign(style, PLAIN_STYLE);
        else if (NAMED_COLORS[key] || /^#[0-9a-f]{6}$/i.test(key)) style.color = color;
    }

    for (const flag of PART_FLAGS) {
        if (typeof component[flag] === 'boolean') style[flag] = component[flag];
    }

    return style;
}

// A colour code clears formatting, a formatting code adds to it, exactly as the
// client reads a legacy MOTD ("§a§lHi §rplain").
function legacyParts(text, base, out, state = null) {
    const source = take(String(text ?? ''), state);
    let style = { ...base };
    let buffer = '';

    const flush = () => {
        if (buffer) out.push({ text: buffer, style });
        buffer = '';
    };

    for (let index = 0; index < source.length; index++) {
        const code = source[index] === '\u00a7' ? source[index + 1]?.toLowerCase() : null;

        if (code && (code === 'r' || LEGACY_COLOR_NAMES[code] || LEGACY_FLAGS[code])) {
            flush();
            if (code === 'r') style = { ...base };
            else if (LEGACY_COLOR_NAMES[code]) style = { ...base, color: LEGACY_COLOR_NAMES[code] };
            else style = { ...style, [LEGACY_FLAGS[code]]: true };
            index++;
            continue;
        }

        buffer += source[index];
    }

    flush();
}

function collectParts(component, inherited, out, lang = null, state = null) {
    state = state || newState();
    if (state.budget <= 0 || state.depth > MAX_DEPTH || state.nodes >= MAX_NODES) return;

    component = unwrapNbt(decode(component), 0, state);
    if (component === null || component === undefined) return;

    if (Array.isArray(component)) {
        for (const child of component) {
            if (state.budget <= 0 || state.nodes >= MAX_NODES) break;
            collectParts(child, inherited, out, lang, state);
        }
        return;
    }

    if (typeof component !== 'object') {
        legacyParts(flatten(component, lang, state), inherited, out, state);
        return;
    }

    state.nodes += 1;
    state.depth += 1;
    try {
        const style = partStyle(component, inherited);

        const runs = translateRuns(component, lang);
        if (runs) {
            for (const run of runs) {
                if (state.budget <= 0) break;
                if ('text' in run) legacyParts(run.text, style, out, state);
                else collectParts(run.arg, style, out, lang, state);
            }
            for (const child of Array.isArray(component.extra) ? component.extra : []) {
                if (state.budget <= 0 || state.nodes >= MAX_NODES) break;
                collectParts(child, style, out, lang, state);
            }
            return;
        }

        if (Array.isArray(component.extra) && component.extra.length) {
            const base = { ...component };
            delete base.extra;
            legacyParts(flatten(base, lang, state), style, out, state);
            for (const child of component.extra) {
                if (state.budget <= 0 || state.nodes >= MAX_NODES) break;
                collectParts(child, style, out, lang, state);
            }
            return;
        }

        legacyParts(flatten(component, lang, state), style, out, state);
    } finally {
        state.depth -= 1;
    }
}

// The component as tellraw parts: the same colours and styles a client draws,
// with runs of identical styling merged so the command stays short.
function toParts(component, lang = null) {
    const collected = [];
    collectParts(component, PLAIN_STYLE, collected, lang, newState());

    const parts = [];
    for (const { text, style } of collected) {
        if (!text) continue;

        const part = { text };
        if (style.color) part.color = style.color;
        for (const flag of PART_FLAGS) if (style[flag]) part[flag] = true;

        const last = parts[parts.length - 1];
        const same = last && Object.keys(part).every(key => key === 'text' || last[key] === part[key]) &&
            Object.keys(last).length === Object.keys(part).length;
        if (same) last.text += text;
        else parts.push(part);
    }

    return parts;
}

module.exports = { flatten, stripColors, toAnsi, toParts, unwrapNbt, MAX_TEXT };
