'use strict';

// The lookups the chat model can run itself, besides the bot's own commands:
// the Kaboom wiki, a web search, a page fetch, and a small JavaScript sandbox.
//
// Nothing here is cached. The wiki and the search are asked on every call, so
// an answer is what those sites say now rather than something the bot learned
// earlier and kept.

const { spawn } = require('node:child_process');

const USER_AGENT = 'vbot/0.1 (Minecraft bot; +https://github.com/beeferxss/vbot)';
const WIKI_BASE = 'https://kaboom.wiki';
const FETCH_TIMEOUT_MS = 12000;
const FETCH_MAX_BYTES = 400000;
const FETCH_MAX_CHARS = 6000;
const SEARCH_TIMEOUT_MS = 10000;
const WIKI_TIMEOUT_MS = 10000;
const WIKI_MAX_PAGE_CHARS = 5000;
const SANDBOX_TIMEOUT_MS = 6000;

function decodeEntities(value) {
    return String(value ?? '')
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
}

// Markup is noise to a model, but the line breaks between blocks are not: a
// paragraph boundary becomes a newline so the text keeps its structure.
function htmlToText(html) {
    return decodeEntities(String(html ?? '')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' '))
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/\n\s*\n\s*\n+/g, '\n\n')
        .trim();
}

// MediaWiki keeps its own markup around the prose; strip it rather than send
// braces and brackets to the model.
function wikitextToText(wikitext) {
    return String(wikitext ?? '')
        .replace(/<ref[^>]*\/>/gi, '')
        .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '')
        .replace(/\{\|[\s\S]*?\|\}/g, ' ')
        .replace(/\{\{[^{}]*\}\}/g, ' ')
        .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
        .replace(/\[https?:\/\/\S+\s+([^\]]*)\]/g, '$1')
        .replace(/\[https?:\/\/\S+\]/g, '')
        .replace(/'''?/g, '')
        .replace(/^=+\s*(.*?)\s*=+$/gm, '$1')
        .replace(/^[*#:;]+\s*/gm, '- ')
        .replace(/<[^>]+>/g, '')
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/\n\s*\n\s*\n+/g, '\n\n')
        .trim();
}

// A fetch helper that stops reading at a limit, so one huge page cannot take
// the bot's memory with it.
async function fetchBody(url, { timeoutMs = FETCH_TIMEOUT_MS, headers = {}, maxBytes = FETCH_MAX_BYTES } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
        const response = await fetch(url, {
            redirect: 'follow',
            signal: controller.signal,
            headers: { 'user-agent': USER_AGENT, ...headers }
        });
        if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);

        const chunks = [];
        let size = 0;
        if (response.body) {
            const reader = response.body.getReader();
            while (size < maxBytes) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                chunks.push(Buffer.from(value));
            }
            await reader.cancel().catch(() => {});
        } else {
            chunks.push(Buffer.from(await response.arrayBuffer()));
        }

        const text = Buffer.concat(chunks).toString('utf8').slice(0, maxBytes);
        return { url: response.url || url, contentType: response.headers.get('content-type') || '', text };
    } catch (error) {
        if (error?.name === 'AbortError') throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`);
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

async function getJson(url, { headers = {}, timeoutMs = WIKI_TIMEOUT_MS } = {}) {
    const { text } = await fetchBody(url, {
        timeoutMs,
        headers: { accept: 'application/json', ...headers },
        maxBytes: 1048576
    });
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`the answer from ${url} was not JSON`);
    }
}

// ---------------------------------------------------------------------------
// Kaboom wiki
// ---------------------------------------------------------------------------

function wikiQuery(params) {
    const search = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params });
    return `${WIKI_BASE}/api.php?${search.toString()}`;
}

async function wikiSearch(query) {
    const data = await getJson(wikiQuery({ list: 'search', srsearch: query, srlimit: '5', srprop: 'snippet' }));
    return Array.isArray(data?.query?.search) ? data.query.search : [];
}

async function wikiPrefix(query) {
    const data = await getJson(wikiQuery({ list: 'allpages', apprefix: query, aplimit: '8' }));
    return (data?.query?.allpages ?? []).map(page => ({ title: page?.title, snippet: '' }));
}

async function wikiPage(title) {
    const data = await getJson(wikiQuery({ action: 'parse', prop: 'wikitext', page: title, redirects: '1' }));
    const wikitext = data?.parse?.wikitext;
    if (typeof wikitext !== 'string') return null;
    return {
        title: String(data.parse.title || title),
        text: wikitextToText(wikitext).slice(0, WIKI_MAX_PAGE_CHARS)
    };
}

async function kaboomWiki({ query, page } = {}) {
    const title = String(page ?? '').trim();
    if (title) {
        const article = await wikiPage(title);
        if (!article) return { ok: false, error: `There is no Kaboom wiki page called "${title}".` };
        return { ok: true, url: `${WIKI_BASE}/wiki/${encodeURIComponent(article.title.replace(/ /g, '_'))}`, ...article };
    }

    const text = String(query ?? '').trim();
    if (!text) return { ok: false, error: 'Give a query to search the Kaboom wiki for, or a page title.' };

    let hits = await wikiSearch(text);
    if (!hits.length) hits = await wikiPrefix(text);
    if (!hits.length) return { ok: false, error: `Nothing on the Kaboom wiki matches "${text}".` };

    // The top article is read as well as listed: a snippet alone rarely answers
    // the question, and this is the same live wiki either way.
    const first = await wikiPage(hits[0].title).catch(() => null);
    return {
        ok: true,
        query: text,
        results: hits.map(hit => ({
            title: String(hit.title ?? ''),
            snippet: wikitextToText(htmlToText(String(hit.snippet ?? ''))).slice(0, 300),
            url: `${WIKI_BASE}/wiki/${encodeURIComponent(String(hit.title ?? '').replace(/ /g, '_'))}`
        })),
        top: first
            ? {
                title: first.title,
                url: `${WIKI_BASE}/wiki/${encodeURIComponent(first.title.replace(/ /g, '_'))}`,
                text: first.text
            }
            : null
    };
}

// ---------------------------------------------------------------------------
// Web
// ---------------------------------------------------------------------------

// Bing's RSS form is a plain XML list of results, which needs no key and no
// page scraping. Anything the feed leaves out is not invented.
async function webSearch(query, { count = 8 } = {}) {
    const text = String(query ?? '').trim();
    if (!text) return { ok: false, error: 'Give something to search for.' };

    const { text: xml } = await fetchBody(
        `https://www.bing.com/search?q=${encodeURIComponent(text)}&format=rss&count=${Math.max(1, Math.min(20, count))}`,
        { timeoutMs: SEARCH_TIMEOUT_MS, headers: { accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.8' } }
    );

    const results = [];
    const itemPattern = /<item>([\s\S]*?)<\/item>/gi;
    let item;
    while ((item = itemPattern.exec(xml))) {
        const field = name => {
            const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(item[1]);
            return match ? decodeEntities(match[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')).trim() : '';
        };
        const url = field('link');
        if (!url) continue;
        results.push({ title: field('title'), url, snippet: htmlToText(field('description')).slice(0, 400) });
        if (results.length >= count) break;
    }

    if (!results.length) return { ok: false, error: `The web search for "${text}" returned no results.` };
    return { ok: true, query: text, results };
}

// A URL the model was handed is still untrusted input: only the public web is
// fetched, never this machine or a private network.
function checkedUrl(value) {
    let url;
    try {
        url = new URL(String(value ?? '').trim());
    } catch {
        throw new Error('That is not a full URL.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http and https URLs can be fetched.');

    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const privateHost = host === 'localhost'
        || host === '0.0.0.0'
        || host === '::1'
        || host.endsWith('.local')
        || host.endsWith('.internal')
        || /^127\./.test(host)
        || /^10\./.test(host)
        || /^192\.168\./.test(host)
        || /^169\.254\./.test(host)
        || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
        || /^(fc|fd|fe80)/.test(host);
    if (privateHost) throw new Error('That address is private, not on the public web.');
    return url;
}

async function webFetch({ url }) {
    const target = checkedUrl(url);
    const { text, contentType, url: finalUrl } = await fetchBody(target.toString());

    const body = /json/i.test(contentType)
        ? text.replace(/\s+/g, ' ').trim()
        : htmlToText(text);

    if (!body) return { ok: false, error: `${finalUrl} had no readable text.` };
    return {
        ok: true,
        url: finalUrl,
        contentType,
        text: body.slice(0, FETCH_MAX_CHARS),
        truncated: body.length > FETCH_MAX_CHARS
    };
}

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

// The snippet runs in a separate, permission-restricted Node process, inside a
// vm context with no require, no process and a wall-clock limit. That keeps a
// loop, a crash or a memory spike away from the bot itself; it is a small
// calculator, not a place to run anything untrusted at length.
const SANDBOX_RUNNER = `
'use strict';
const vm = require('node:vm');
function show(value, seen = new Set(), depth = 0) {
    if (value === null || value === undefined) return String(value);
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    if (typeof value === 'symbol') return value.toString();
    if (typeof value !== 'object') return String(value);
    if (seen.has(value)) return '[circular]';
    if (depth > 4) return '[deep]';
    seen.add(value);
    try {
        if (Array.isArray(value)) return '[' + value.map(v => show(v, seen, depth + 1)).join(', ') + ']';
        return '{' + Object.entries(value).map(([k, v]) => k + ': ' + show(v, seen, depth + 1)).join(', ') + '}';
    } finally {
        seen.delete(value);
    }
}
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
    const logs = [];
    const record = (...args) => logs.push(args.map(arg => show(arg)).join(' '));
    const sandboxConsole = { log: record, info: record, warn: record, error: record, debug: record };
    const context = vm.createContext({
        console: sandboxConsole,
        Math, JSON, Date, Number, String, Boolean, Array, Object, RegExp, Map, Set, WeakMap, WeakSet,
        Promise, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
        encodeURI, decodeURI, BigInt, Symbol, Error, TypeError, RangeError, Intl
    });
    let ok = true;
    let result;
    try {
        result = vm.runInContext(String(JSON.parse(raw).code ?? ''), context, { timeout: 3000, displayErrors: true });
    } catch (error) {
        ok = false;
        const name = error && error.name ? String(error.name) : 'Error';
        const message = error && error.message ? String(error.message) : String(error);
        result = (name + ': ' + message).slice(0, 600);
    }
    process.stdout.write(JSON.stringify({
        ok,
        output: logs.join('\\n').slice(0, 4000),
        result: show(result).slice(0, 2000)
    }));
});
`;

// Node before 22.13 has only --experimental-permission, and a flag it does not
// know is a hard start-up failure; the first run that hits it retries without.
let permissionFlag = '--permission';
let sandboxRunning = 0;
const SANDBOX_PARALLEL = 2;

function sandboxEnv() {
    // Only what the process needs to start: the bot's API keys have no business
    // in a child that runs model-written code.
    return {
        PATH: process.env.PATH || '',
        SystemRoot: process.env.SystemRoot || '',
        TEMP: process.env.TEMP || ''
    };
}

async function runCode({ code }) {
    const source = String(code ?? '');
    if (!source.trim()) return { ok: false, error: 'There is no code to run.' };
    if (source.length > 20000) return { ok: false, error: 'Keep the snippet under 20000 characters.' };
    // A public command can ask for this, so a burst of players cannot start a
    // node process per request.
    if (sandboxRunning >= SANDBOX_PARALLEL) return { ok: false, error: 'The sandbox is busy; try again in a moment.' };

    sandboxRunning += 1;
    try {
        const first = await spawnRunner(source, permissionFlag);
        if (first.unsupported && permissionFlag) {
            permissionFlag = '';
            return await spawnRunner(source, '');
        }
        return first;
    } finally {
        sandboxRunning -= 1;
    }
}

function spawnRunner(source, flag) {
    return new Promise(resolve => {
        const flags = [flag, '--max-old-space-size=96', '-e', SANDBOX_RUNNER].filter(Boolean);
        const child = spawn(process.execPath, flags, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: sandboxEnv()
        });

        let out = '';
        let err = '';
        let settled = false;
        const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            finish({ ok: false, error: `The sandbox was stopped after ${SANDBOX_TIMEOUT_MS / 1000}s.` });
        }, SANDBOX_TIMEOUT_MS);

        child.stdout.on('data', chunk => { out += chunk; });
        child.stderr.on('data', chunk => { if (err.length < 4000) err += chunk; });
        child.on('error', error => finish({ ok: false, error: `The sandbox did not start: ${error.message}` }));
        child.on('close', code => {
            const line = out.trim();
            if (!line) {
                const unsupported = flag && /bad option|unknown option|not allowed/i.test(err);
                return finish({
                    ok: false,
                    unsupported: Boolean(unsupported),
                    error: err.trim().slice(0, 600) || `The sandbox exited with code ${code}.`
                });
            }
            try {
                const parsed = JSON.parse(line);
                return finish({
                    ok: parsed.ok !== false,
                    output: parsed.output || '',
                    result: parsed.result || '',
                    ...(parsed.ok === false ? { error: parsed.result || parsed.output || 'the code threw' } : {})
                });
            } catch {
                return finish({ ok: false, error: line.slice(0, 600) });
            }
        });

        child.stdin.end(JSON.stringify({ code: source }));
    });
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS = [
    {
        type: 'function',
        function: {
            name: 'kaboom_wiki',
            description:
                'Search the Kaboom wiki at kaboom.wiki, live, and get the matching articles and the text of the best ' +
                'one. Use this for anything about the Kaboom server, its plugins or its commands instead of guessing. ' +
                'Pass query to search, or page to read one article by its exact title.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'What to search the wiki for, for example "command core".' },
                    page: { type: 'string', description: 'An exact article title to read instead of searching.' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'web_search',
            description:
                'Search the web and get a list of result titles, URLs and short snippets. Use it to find a page, ' +
                'then read it with web_fetch. Say where the answer came from.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'The search query.' }
                },
                required: ['query']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'web_fetch',
            description:
                'Fetch one public web page and get its readable text. Use it on a URL from web_search or one the ' +
                'player gave you. Only http and https URLs on the public internet work.',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string', description: 'The full URL to read.' }
                },
                required: ['url']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'run_code',
            description:
                'Run a short JavaScript snippet in a sandbox and get what it logged and returned, for arithmetic or ' +
                'transforming text. Synchronous code only; there is no file, network or bot access inside it.',
            parameters: {
                type: 'object',
                properties: {
                    code: { type: 'string', description: 'JavaScript to run; console.log(...) and the last expression are returned.' }
                },
                required: ['code']
            }
        }
    }
];

async function run(name, args = {}) {
    try {
        switch (name) {
            case 'kaboom_wiki':
                return await kaboomWiki(args);
            case 'web_search':
                return await webSearch(args.query);
            case 'web_fetch':
                return await webFetch(args);
            case 'run_code':
                return await runCode(args);
            default:
                return { ok: false, error: `Unknown tool "${name}".` };
        }
    } catch (error) {
        return { ok: false, error: String(error?.message || error).slice(0, 500) };
    }
}

module.exports = {
    TOOLS,
    run,
    htmlToText,
    wikitextToText,
    checkedUrl,
    kaboomWiki,
    webSearch,
    webFetch,
    runCode,
    WIKI_BASE
};
