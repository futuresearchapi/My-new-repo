'use strict';

const { COLOR } = require('../style');

// A Wikipedia summary for a search, the way noratbot's wikipedia command works.
// One API call: search, then the intro extract of the top result, plain text with
// a clickable "read more" link.
//
// Public, with a short cooldown because the API is a shared external service.

const { getJson } = require('../http');
const { retryAfter } = require('../cooldown');
const { withNotice } = require('../notice');

const MAX_QUERY = 200;
const MAX_EXTRACT = 500;
const TIMEOUT_MS = 6000;
const COOLDOWN_MS = 3000;
const USER_AGENT = 'vbot/0.1 (Minecraft bot; +https://github.com/beeferxss/vbot)';

function searchUrl(query) {
    return 'https://en.wikipedia.org/w/api.php?action=query&format=json&generator=search' +
        `&gsrsearch=${encodeURIComponent(query)}&gsrlimit=1` +
        '&prop=extracts|info&inprop=url&exintro=1&explaintext=1&redirects=1';
}

function pageFrom(data) {
    const pages = data?.query?.pages;
    if (!pages || typeof pages !== 'object') return null;

    const page = Object.values(pages)[0];
    if (!page || page.missing !== undefined) return null;

    return {
        title: String(page.title || ''),
        extract: String(page.extract || '').replace(/\s+/g, ' ').trim(),
        url: String(page.fullurl || (page.title
            ? `https://en.wikipedia.org/wiki/${encodeURIComponent(page.title)}`
            : ''))
    };
}

module.exports = {
    name: 'wikipedia',
    aliases: ['wiki'],
    description: 'Look up a Wikipedia article',
    usage: 'wikipedia <query>',
    level: 'public',

    async execute(ctx) {
        const query = String(ctx.argString || '').trim();
        if (!query) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        if (query.length > MAX_QUERY) return ctx.reply(`Keep the query under ${MAX_QUERY} characters.`);

        const wait = retryAfter(ctx.username, COOLDOWN_MS);
        if (wait) return ctx.reply(`Wait ${wait}s before searching again.`);

        let page;
        try {
            page = pageFrom(await withNotice(
                ctx,
                `Looking up ${query}...`,
                () => getJson(searchUrl(query), {
                    timeoutMs: TIMEOUT_MS,
                    headers: { 'user-agent': USER_AGENT }
                })
            ));
        } catch (error) {
            return ctx.reply(`Wikipedia failed: ${error?.message || error}`);
        }

        if (!page) return ctx.reply(`No article found for ${query}.`);

        const parts = [
            { text: 'wiki ', color: COLOR.heading },
            {
                text: page.title,
                color: COLOR.label,
                click: { action: 'open_url', value: page.url },
                hover: { text: page.url }
            },
            {
                text: `\n${page.extract ? page.extract.slice(0, MAX_EXTRACT) : 'No summary available.'}`,
                color: COLOR.note
            }
        ];
        if (page.url) {
            parts.push({
                text: '\nread more',
                color: COLOR.label,
                underlined: true,
                click: { action: 'open_url', value: page.url }
            });
        }

        ctx.reply(parts);
    }
};

module.exports.searchUrl = searchUrl;
module.exports.pageFrom = pageFrom;
