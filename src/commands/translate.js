'use strict';

// Translate text, the way noratbot's translate command does. The source language
// is detected; the caller gives the target. No key and no dependency: the same
// public endpoint the browser translation widget uses.
//
// Public, but with a short per-player cooldown - it is a shared external service.

const { getJson } = require('../http');
const { retryAfter } = require('../cooldown');
const { withNotice } = require('../notice');

const MAX_INPUT = 500;
const MAX_OUTPUT = 600;
const TIMEOUT_MS = 6000;
const COOLDOWN_MS = 5000;
const LANG = /^[a-z]{2,3}(?:-[a-z]{2,4})?$/i;

function parseInvocation(args) {
    const to = String(args[0] || '').trim().toLowerCase();
    const text = args.slice(1).join(' ').trim();
    if (!to || !text || !LANG.test(to)) return null;
    return { to, text };
}

module.exports = {
    name: 'translate',
    aliases: ['tr'],
    description: 'Translate text (the source language is detected)',
    usage: 'translate <language> <text>',
    level: 'public',

    async execute(ctx) {
        const parsed = parseInvocation(ctx.args);
        if (!parsed) return ctx.reply(`Usage: ${ctx.prefix}${this.usage}`);
        if (parsed.text.length > MAX_INPUT) {
            return ctx.reply(`Keep it under ${MAX_INPUT} characters.`);
        }

        const wait = retryAfter(ctx.username, COOLDOWN_MS);
        if (wait) return ctx.reply(`Wait ${wait}s before translating again.`);

        const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto' +
            `&tl=${encodeURIComponent(parsed.to)}&dt=t&q=${encodeURIComponent(parsed.text)}`;

        let translated = '';
        try {
            const data = await withNotice(
                ctx,
                `Translating to ${parsed.to}...`,
                () => getJson(url, { timeoutMs: TIMEOUT_MS })
            );
            translated = Array.isArray(data?.[0])
                ? data[0].map(part => part?.[0] || '').join('').trim()
                : '';
        } catch (error) {
            return ctx.reply(`Translation failed: ${error?.message || error}`);
        }

        if (!translated) return ctx.reply('No translation came back.');
        return ctx.reply(
            `→ ${parsed.to}: ${translated.slice(0, MAX_OUTPUT)}\noriginal: ${parsed.text}`
        );
    }
};

module.exports.parseInvocation = parseInvocation;
