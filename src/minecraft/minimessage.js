'use strict';

const tellraw = require('./tellraw');

function escapeText(value) {
    return String(value ?? '').replace(/</g, '\\<');
}

function styleTags(c) {
    const tags = [];
    if (c.bold) tags.push('bold');
    if (c.italic) tags.push('italic');
    if (c.underlined) tags.push('underlined');
    if (c.strikethrough) tags.push('strikethrough');
    if (c.obfuscated) tags.push('obfuscated');
    return tags;
}

function convertClick(click, opts) {
    if (!click || !click.action) return '';
    const action = click.action;
    const value = click.value;
    if (action === 'suggest_command') {
        if (!click.noToken && opts.clickTokens && typeof opts.clickTokens.register === 'function') {
            const suggestion = String(value || '').trim();
            const runFn = typeof opts.runSuggestion === 'function'
                ? opts.runSuggestion
                : (s, clicker) => (opts.bot && typeof opts.bot.runSuggestion === 'function'
                    ? opts.bot.runSuggestion(s, clicker) : null);
            if (suggestion && opts.bot && typeof opts.bot.runSuggestion === 'function') {
                const token = opts.clickTokens.register(opts.source || 'reply',
                    clicker => runFn(suggestion, clicker), { player: opts.player });
                return `run_command:'${token}'`;
            }
        }
        return `suggest_command:'${String(value || '').replace(/'/g, "\\'")}'`;
    }
    if (action === 'run_command') {
        return `run_command:'${String(value || '').replace(/'/g, "\\'")}'`;
    }
    if (action === 'copy_to_clipboard') {
        return `copy_to_clipboard:'${String(value || '').replace(/'/g, "\\'")}'`;
    }
    if (action === 'open_url') {
        return `open_url:'${String(value || '').replace(/'/g, "\\'")}'`;
    }
    if (action === 'change_page') {
        return `change_page:${Number(value) || 0}`;
    }
    return `${action}:'${String(value || '').replace(/'/g, "\\'")}'`;
}

function convertHover(hover, opts) {
    if (!hover) return '';
    let text = (hover && typeof hover === 'object' && hover.text !== undefined) ? hover.text : hover;
    const converted = toMiniMessage(text, opts);
    const body = converted.replace(/\n/g, '<newline>');
    const hasSingle = body.includes("'");
    const hasDouble = body.includes('"');
    const quote = (hasSingle && !hasDouble) ? '"' : "'";
    const escaped = body.replace(new RegExp(quote === "'" ? "\\'" : '\\"', 'g'), '\\' + quote);
    return `<hover:show_text:${quote}${escaped}${quote}>`;
}

function toMiniMessage(text, opts) {
    opts = opts || {};
    if (text === null || text === undefined) return '';
    if (Array.isArray(text)) {
        return text.map(part => toMiniMessage(part, opts)).join('');
    }
    if (typeof text === 'string') {
        const parts = tellraw.colorize(text);
        if (parts) {
            return parts.map(part => toMiniMessage(part, opts)).join('');
        }
        return escapeText(text);
    }
    if (typeof text !== 'object') return escapeText(text);

    const c = text;
    let inner = '';
    if (c.text !== undefined) inner += escapeText(c.text);
    if (Array.isArray(c.extra)) {
        inner += c.extra.map(part => toMiniMessage(part, opts)).join('');
    }

    let result = inner;
    if (c.color) {
        result = `<color:${c.color}>${result}</color>`;
    }
    for (const tag of styleTags(c)) {
        result = `<${tag}>${result}</${tag}>`;
    }
    if (c.hover) {
        const hoverTag = convertHover(c.hover, opts);
        result = `${hoverTag}${result}</hover>`;
    }
    if (c.click) {
        const clickVal = convertClick(c.click, opts);
        if (clickVal) {
            result = `<click:${clickVal}>${result}</click>`;
        }
    }
    if (c.insertion) {
        result = `<insertion:'${String(c.insertion).replace(/'/g, "\\'")}'>${result}</insertion>`;
    }
    return result;
}

module.exports = { toMiniMessage, escapeText };
