'use strict';

const { COLOR } = require('../style');

// Translate text, the way noratbot's translate command does. The source language
// is detected; the caller gives the target. No key and no dependency: the same
// public endpoint the browser translation widget uses.
//
// The endpoint is shared and does rate-limit callers. A 429 is not an answer,
// so the lookup waits out Retry-After (or a short backoff when the header is
// missing) and asks again before giving up.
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

const MAX_ATTEMPTS = 3;
const RETRY_CAP_MS = 10000;
const BACKOFF_MS = [1000, 3000];

function parseInvocation(args) {
    const to = String(args[0] || '').trim().toLowerCase();
    const text = args.slice(1).join(' ').trim();
    if (!to || !text || !LANG.test(to)) return null;
    return { to, text };
}

function defaultSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// The wait before the next attempt: whatever the server asked for, never more
// than the cap, and a growing backoff when the rate limit came without a hint.
function retryDelayMs(error, attempt) {
    const asked = Number(error?.retryAfterMs) || 0;
    const fallback = BACKOFF_MS[attempt] || BACKOFF_MS[BACKOFF_MS.length - 1];
    return Math.min(asked || fallback, RETRY_CAP_MS);
}

async function requestTranslation(url, { sleep = defaultSleep } = {}) {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await getJson(url, { timeoutMs: TIMEOUT_MS });
        } catch (error) {
            if (error?.status !== 429 || attempt >= MAX_ATTEMPTS - 1) throw error;
            await sleep(retryDelayMs(error, attempt));
        }
    }
}

module.exports = {
    name: 'translate',
    aliases: ['tr'],
    description: 'Translate text (the source language is detected)',
    usage: 'translate <language> <text>',
    level: 'public',

    async execute(ctx) {
        const parsed = parseInvocation(ctx.args);
        if (!parsed) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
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
                () => requestTranslation(url)
            );
            translated = Array.isArray(data?.[0])
                ? data[0].map(part => part?.[0] || '').join('').trim()
                : '';
        } catch (error) {
            if (error?.status === 429) {
                return ctx.reply('Translation is rate limited right now. Try again in a minute.');
            }
            return ctx.reply(`Translation failed: ${error?.message || error}`);
        }

        if (!translated) return ctx.reply('No translation came back.');
        return ctx.reply(
            `→ ${parsed.to}: ${translated.slice(0, MAX_OUTPUT)}\noriginal: ${parsed.text}`
        );
    }
};

module.exports.parseInvocation = parseInvocation;
module.exports.requestTranslation = requestTranslation;
module.exports.retryDelayMs = retryDelayMs;
