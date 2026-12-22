'use strict';

// The chat model behind `ai`. It speaks the OpenAI chat-completions protocol,
// which is what NVIDIA NIM (integrate.api.nvidia.com) serves, so moving to
// another compatible endpoint is only config.ai.baseUrl and config.ai.model.
//
// The key never lives in config.json: it is read from the environment, which
// src/env.js fills from .env. Several keys may be given (NVIDIA_API_KEY,
// NVIDIA_API_KEY2, ...); one that is rejected or rate limited is skipped for a
// while and the next is used.

const DEFAULT_BASE_URL = 'https://integrate.api.nvidia.com/v1';
const DEFAULT_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b';
const KEY_COOLDOWN_MS = 60000;
const MAX_HISTORY_MESSAGES = 100;

function readKeys(env = process.env, name = 'NVIDIA_API_KEY') {
    const keys = [];
    const add = value => {
        const text = String(value ?? '').trim();
        if (!text || keys.includes(text)) return;
        // An HTTP header cannot carry a non-ASCII value, so a key with a smart
        // quote pasted into it is reported as missing instead of failing later.
        if ([...text].some(char => char.codePointAt(0) > 255)) return;
        keys.push(text);
    };
    add(env[name]);
    for (let index = 2; index <= 9; index++) {
        add(env[`${name}${index}`]);
        add(env[`${name}_${index}`]);
    }
    return keys;
}

// A server without a reasoning parser hands the thinking trace back inside
// content, sometimes with a closing marker and sometimes wrapped in a tag. The
// player asked for an answer, not the trace, so keep only what follows it.
function stripReasoning(value) {
    const text = String(value ?? '')
        .replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '');
    const marker = text.toLowerCase().lastIndexOf('</think>');
    return marker === -1 ? text : text.slice(marker + '</think>'.length);
}

// The thinking trace, whichever way the endpoint sends it: a separate
// reasoning_content field, a wrapped <think> tag, or text before a closing
// marker inside content.
function reasoningText(message) {
    if (!message || typeof message !== 'object') return '';
    const out = [];
    for (const field of ['reasoning_content', 'reasoning', 'thinking']) {
        const value = message[field];
        if (typeof value === 'string' && value.trim()) out.push(value.trim());
        else if (value && typeof value === 'object' && typeof value.content === 'string' && value.content.trim()) {
            out.push(value.content.trim());
        }
    }

    const content = String(message.content ?? '');
    const tagPattern = /<(think|thinking|reasoning)>([\s\S]*?)<\/\1>/gi;
    let match;
    while ((match = tagPattern.exec(content))) {
        if (match[2].trim()) out.push(match[2].trim());
    }

    const withoutTags = content.replace(tagPattern, '');
    const marker = withoutTags.toLowerCase().lastIndexOf('</think>');
    if (marker !== -1) {
        const before = withoutTags.slice(0, marker).trim();
        if (before) out.push(before);
    }

    return [...new Set(out)].join('\n').trim();
}

function cleanAnswer(value) {
    return String(value ?? '')
        .replace(/```[a-z]*\n?/gi, '')
        .replace(/```/g, '')
        .replace(/\r/g, '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .join('\n')
        .trim();
}

const ARG_PAIR = /<arg_key>\s*([^<]+?)\s*<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi;

// Every balanced {...} in the text, parsed as JSON when it is JSON. Walking the
// braces (rather than using a regex) is what lets a nested "arguments" object
// survive, which is the shape a tool call is usually printed in.
function jsonObjects(text) {
    const source = String(text ?? '');
    const found = [];
    for (let start = 0; start < source.length; start++) {
        if (source[start] !== '{') continue;
        let depth = 0;
        let quoted = false;
        let escaped = false;
        for (let index = start; index < source.length; index++) {
            const char = source[index];
            if (quoted) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') quoted = false;
                continue;
            }
            if (char === '"') quoted = true;
            else if (char === '{') depth += 1;
            else if (char === '}') {
                depth -= 1;
                if (depth === 0) {
                    try {
                        found.push({ value: JSON.parse(source.slice(start, index + 1)), start, end: index + 1 });
                    } catch {
                        // Not JSON, or cut off mid-object: nothing to recover.
                    }
                    start = index;
                    break;
                }
            }
        }
    }
    return found;
}

// Either {name, arguments} or the OpenAI shape {function: {name, arguments}}.
function callFromObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const name = value.name ?? value.tool ?? value.tool_name ?? value.function?.name;
    let args = value.arguments ?? value.parameters ?? value.args ?? value.input ?? value.function?.arguments;
    if (typeof args === 'string') {
        try {
            args = JSON.parse(args);
        } catch {
            return null;
        }
    }
    if (typeof name !== 'string' || !name.trim()) return null;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    return { name: name.trim(), args };
}

// Smaller models sometimes print a tool call as text instead of using the
// tool_calls field:
//   run_bot_command<arg_key>command</arg_key><arg_value>ping</arg_value>
//   <tool_call>{"name":"run_bot_command","arguments":{"command":"list"}}</tool_call>
//   {"name": "run_bot_command", "arguments": {"command": "list"}}
// The server's own parser is the first line of defence; this is the second, so
// a call the model clearly meant is run instead of being shown as chat.
function inlineCalls(content, tools) {
    const text = String(content ?? '');
    const names = new Set(tools.map(tool => tool?.function?.name).filter(Boolean));
    if (!names.size) return [];

    const found = [];
    const add = (name, args) => {
        if (!names.has(name) || !args || typeof args !== 'object' || Array.isArray(args)) return;
        const key = `${name}:${JSON.stringify(args)}`;
        if (found.some(call => call.key === key)) return;
        found.push({ key, name, args });
    };

    for (const { value } of jsonObjects(text)) {
        const call = callFromObject(value);
        if (call) add(call.name, call.args);
    }

    // The older <arg_key>/<arg_value> form carries the tool name as plain text
    // next to the arguments, so the name is looked for in the same text.
    for (const tool of tools) {
        const name = tool?.function?.name;
        if (!name || !text.includes(name)) continue;
        const args = {};
        ARG_PAIR.lastIndex = 0;
        let match;
        while ((match = ARG_PAIR.exec(text))) args[match[1].trim()] = match[2].trim();
        if (Object.keys(args).length) add(name, args);
    }

    return found.map((call, index) => ({
        id: `inline_${Date.now()}_${index}`,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) }
    }));
}

// Whatever the model said is chat text; a call it embedded there is not. Both
// the tags and the JSON are cut out, so a reply that reads "calling "
// does not hand the player the raw call as well as running it.
function stripToolMarkup(value, tools) {
    const names = (tools || []).map(tool => tool?.function?.name).filter(Boolean);
    let text = String(value ?? '')
        .replace(/[A-Za-z_][\w.-]*\s*<arg_key>[\s\S]*?<\/arg_value>/gi, ' ')
        .replace(/<\/?tool_calls?>/gi, ' ')
        .replace(/<\/?arg_(?:key|value)>/gi, ' ');
    if (!names.length) return text.replace(/[ \t]+/g, ' ').trim();

    const known = new Set(names);
    if (text.includes('{')) {
        const spans = jsonObjects(text)
            .filter(({ value: object }) => {
                const call = callFromObject(object);
                return call && known.has(call.name);
            })
            .reverse();
        for (const span of spans) text = `${text.slice(0, span.start)} ${text.slice(span.end)}`;
    }

    const pattern = new RegExp(`\\b(?:${names.join('|')})\\b\\s*[<{]`, 'i');
    return text
        .split('\n')
        .filter(line => !pattern.test(line))
        .join('\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

class AIClient {
    constructor({ config = {}, logger = console, env = process.env } = {}) {
        this.config = config && typeof config === 'object' ? config : {};
        this.logger = logger;
        this.baseUrl = String(this.config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.models = [];
        const wanted = [
            this.config.model || DEFAULT_MODEL,
            ...(Array.isArray(this.config.fallbackModels) ? this.config.fallbackModels : [])
        ];
        for (const model of wanted) {
            const text = String(model ?? '').trim();
            if (text && !this.models.includes(text)) this.models.push(text);
        }
        this.keys = readKeys(env, String(this.config.apiKeyEnv || 'NVIDIA_API_KEY'));
        this.cooling = new Map();
        // Thinking is on unless config says otherwise: the models here are fast
        // enough for it, and it is what keeps a small model from answering the
        // wrong question. A server that ignores the flag simply ignores it.
        this.thinking = this.config.enableThinking !== false;
    }

    get enabled() {
        return this.config.enabled !== false;
    }

    get configured() {
        return this.keys.length > 0;
    }

    get model() {
        return this.models[0];
    }

    async request(model, messages, tools, apiKey, options = {}) {
        const thinking = options.thinking ?? this.thinking;
        const timeout = Math.max(1000, Number(this.config.timeoutMs) || (thinking ? 45000 : 30000));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        timer.unref?.();

        try {
            const templateArgs = { enable_thinking: thinking };
            // NVIDIA NIM asks for this whenever reasoning and tools are used
            // together: without it the server can drop the tool call from the
            // reply, and the model that wanted to run a command ends up
            // looking like it only talked about it.
            if (thinking && tools.length) templateArgs.force_nonempty_content = true;

            const body = {
                model,
                messages,
                temperature: Number.isFinite(Number(this.config.temperature))
                    ? Number(this.config.temperature)
                    : 0.6,
                // Reasoning tokens count against this on the endpoints that
                // put the thinking inside the completion, so leave room for an
                // answer (and a tool call) on top of it rather than cutting the
                // reply off at a sentence.
                max_tokens: Math.max(64, Number(this.config.maxTokens) || (thinking ? 2000 : 700)),
                stream: false,
                chat_template_kwargs: templateArgs
            };
            if (tools.length) {
                body.tools = tools;
                body.tool_choice = 'auto';
            }

            const response = await fetch(`${this.baseUrl}/chat/completions`, {
                method: 'POST',
                signal: controller.signal,
                headers: {
                    authorization: `Bearer ${apiKey}`,
                    'content-type': 'application/json'
                },
                body: JSON.stringify(body)
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                const detail = data?.error?.message || data?.message ||
                    (typeof data?.detail === 'string' ? data.detail : '');
                const error = new Error(detail || `AI endpoint answered HTTP ${response.status}`);
                error.status = response.status;
                throw error;
            }

            const choice = data?.choices?.[0];
            const message = choice?.message;
            // A reasoning trace that fills the budget leaves a cut-off sentence
            // where the answer (or the tool call) should be. One retry with the
            // thinking off gets the whole budget for the real reply.
            if (String(choice?.finish_reason ?? '') === 'length' && thinking) {
                this.logger?.warn?.('[ai] the reply ran into max_tokens; asking again without thinking');
                return this.request(model, messages, tools, apiKey, { thinking: false });
            }

            const hasCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
            if (!message || (!String(message.content ?? '').trim() && !hasCalls)) {
                throw new Error('the model returned no answer');
            }
            return message;
        } catch (error) {
            if (error.name === 'AbortError') {
                throw new Error(`the request timed out after ${Math.round(timeout / 1000)}s`);
            }
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    // A key that was refused or rate limited is parked for a minute; the next
    // one answers instead, so a single exhausted key does not take the command
    // down.
    async requestWithKeys(model, messages, tools) {
        let last = null;
        for (const key of this.keys) {
            if ((this.cooling.get(key) ?? 0) > Date.now()) continue;
            try {
                return await this.request(model, messages, tools, key);
            } catch (error) {
                last = error;
                if (error.status === 401 || error.status === 403 || error.status === 429) {
                    this.cooling.set(key, Date.now() + KEY_COOLDOWN_MS);
                    continue;
                }
                throw error;
            }
        }
        throw last ?? new Error('every API key is cooling down after a failure');
    }

    async message(messages, tools) {
        if (!this.keys.length) throw new Error('no API key is configured');
        const failures = [];
        for (const model of this.models) {
            try {
                return await this.requestWithKeys(model, messages, tools);
            } catch (error) {
                failures.push(`${model}: ${error.message}`);
                this.logger?.warn?.(`[ai] ${model} failed: ${error.message}`);
            }
        }
        throw new Error(failures.join('; ') || 'no model is configured');
    }

    // One question, and as many tool rounds as config.ai.maxToolRounds allows.
    // `runTool(name, args)` returns what the model is told the tool returned.
    // `examples` are real turns that set the voice; they sit before the history
    // and are never cut by the history window, so the persona cannot fade.
    async ask({ system, question, history = [], examples = [], tools = [], runTool, onText, onTrace, maxRounds }) {
        const messages = [
            { role: 'system', content: String(system || '') },
            ...examples,
            ...history.slice(-MAX_HISTORY_MESSAGES),
            { role: 'user', content: String(question || '') }
        ];

        const limit = Math.max(0, Math.min(12, Number(maxRounds ?? this.config.maxToolRounds) || 4));
        let usedTool = false;

        for (let round = 0; round <= limit; round++) {
            const useTools = round < limit && tools.length > 0;
            let reply;
            try {
                reply = await this.message(messages, useTools ? tools : []);
            } catch (error) {
                if (usedTool) return `I ran that, but the model stopped answering: ${error.message}`;
                throw error;
            }

            const thought = reasoningText(reply);
            if (thought && typeof onTrace === 'function') {
                try {
                    onTrace(thought);
                } catch {
                    // A trace callback must never break the answer.
                }
            }

            const calls = [
                ...(Array.isArray(reply.tool_calls) ? reply.tool_calls : []),
                ...inlineCalls(reply.content, tools)
            ];

            if (!calls.length) {
                const answer = stripToolMarkup(cleanAnswer(stripReasoning(reply.content)), tools);
                if (answer) return answer;
                return usedTool ? 'Done.' : 'I did not get an answer for that.';
            }

            // The model may talk and act in the same turn: whatever it said
            // alongside the calls is meant for the player, so it goes out now
            // rather than being swallowed by the history.
            const said = stripToolMarkup(cleanAnswer(stripReasoning(reply.content)), tools);
            if (said && typeof onText === 'function') {
                try {
                    await onText(said);
                } catch {
                    // The player's chat failing is not the model's problem.
                }
            }

            messages.push({ role: 'assistant', content: reply.content ?? null, tool_calls: calls });

            for (const call of calls.slice(0, 4)) {
                const name = call.function?.name;
                let args = {};
                try {
                    args = JSON.parse(call.function?.arguments || '{}');
                } catch {
                    args = {};
                }
                let result;
                try {
                    result = await runTool(name, args);
                } catch (error) {
                    result = { ok: false, error: error?.message || String(error) };
                }
                usedTool = true;
                if (typeof onTrace === 'function') {
                    try {
                        onTrace(`used ${name} ${JSON.stringify(args).slice(0, 240)}`);
                    } catch {
                        // A trace callback must never break the answer.
                    }
                }
                messages.push({
                    role: 'tool',
                    tool_call_id: call.id || `call_${round}`,
                    content: JSON.stringify(result ?? { ok: true })
                });
            }
        }

        return 'That took too many steps; ask me for one thing at a time.';
    }
}

module.exports = { AIClient, DEFAULT_BASE_URL, DEFAULT_MODEL, readKeys, inlineCalls, stripReasoning, reasoningText };
