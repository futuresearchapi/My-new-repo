'use strict';

// Turn a tellraw-style component into a MiniMessage string, so a reply can go
// out through Extras' /bcmm instead of /tellraw. The component shape is the
// same one tellraw.js builds: { text, color, bold, italic, underlined,
// strikethrough, obfuscated, click, hover, extra, sprite, atlas, head }.

// Server-list sprite tags must reach the client as-is; every other angle
// bracket is escaped so player text cannot inject MiniMessage tags.
const SPRITE_MARKUP = /<sprite:"minecraft:gui":server_list\/(?:ping_[1-5]|pinging_[1-5]|unreachable)>/g;

function escapePlain(value) {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/</g, '\\<');
}

function escapeText(value) {
    const source = String(value ?? '');
    let out = '';
    let last = 0;
    for (const match of source.matchAll(SPRITE_MARKUP)) {
        out += escapePlain(source.slice(last, match.index));
        out += match[0];
        last = match.index + match[0].length;
    }
    return out + escapePlain(source.slice(last));
}

function quoteMini(value) {
    // Single quotes around the value, the way MiniMessage examples do it.
    return `'${String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function clickTag(click) {
    if (!click || !click.action) return null;
    const action = String(click.action);
    const value = click.value === undefined ? '' : String(click.value);
    return `click:${action}:${quoteMini(value)}`;
}

function convert(part, inherited) {
    if (Array.isArray(part)) {
        return part.map(item => convert(item, inherited)).join('');
    }
    if (part === null || part === undefined) return '';
    if (typeof part !== 'object') return escapeText(part);

    const style = { ...(inherited || {}) };
    for (const key of ['color', 'bold', 'italic', 'underlined', 'strikethrough', 'obfuscated']) {
        if (part[key] !== undefined) style[key] = part[key];
    }

    let content = '';

    if (part.sprite) {
        const atlas = String(part.atlas || 'minecraft:items').replace(/^minecraft:/, '');
        const sprite = String(part.sprite).replace(/^minecraft:/, '');
        content = `<sprite:${atlas}:${sprite}>`;
    } else if (part.head) {
        const name = part.head.name;
        const hat = part.head.hat !== false;
        content = hat ? `<head:${name}>` : `<head:${name}:false>`;
    } else {
        content = escapeText(part.text === undefined ? '' : part.text);
        if (Array.isArray(part.extra)) {
            content += part.extra.map(item => convert(item, style)).join('');
        }
    }

    // Hover first, so it wraps the click and the text.
    if (part.hover) {
        const hoverText = escapeText(
            typeof part.hover === 'string' ? part.hover : (part.hover.text ?? '')
        );
        content = `<hover:show_text:${quoteMini(hoverText)}>${content}</hover>`;
    }

    const ct = clickTag(part.click);
    if (ct) {
        content = `<${ct}>${content}</click>`;
    }

    // Color, then the boolean styles.
    if (style.color) {
        content = `<color:${style.color}>${content}</color>`;
    }
    for (const [key, tag] of [
        ['bold', 'bold'],
        ['italic', 'italic'],
        ['underlined', 'underlined'],
        ['strikethrough', 'strikethrough'],
        ['obfuscated', 'obfuscated']
    ]) {
        if (style[key]) {
            content = `<${tag}>${content}</${tag}>`;
        }
    }

    return content;
}

function fromComponent(component) {
    return convert(component, {});
}

module.exports = { fromComponent, convert };
