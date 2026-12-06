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

// Smaller models sometimes print a tool call as text instead of using the
// tool_calls field:
//   run_bot_command<arg_key>command</arg_key><arg_value>ping</arg_value>
// Turn that back into a real call so the command still runs.
function inlineCalls(content, tools) {
    const text = String(content ?? '');
    const calls = [];
    for (const tool of tools) {
        const name = tool?.function?.name;
        if (!name || !text.includes(name)) continue;
        const args = {};
        ARG_PAIR.lastIndex = 0;
        let match;
        while ((match = ARG_PAIR.exec(text))) args[match[1].trim()] = match[2].trim();
        if (!Object.keys(args).length) continue;
        calls.push({
            id: `inline_${Date.now()}_${calls.length}`,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) }
        });
    }
    return calls;
}

function stripToolMarkup(value, tools) {
    const names = (tools || []).map(tool => tool?.function?.name).filter(Boolean);
    if (!names.length) return value;
    const pattern = new RegExp(`<\\/?tool_call>|<\\/?arg_(?:key|value)>|\\b(?:${names.join('|')})\\b\\s*[<{]`, 'i');
    return String(value ?? '')
        .split('\n')
        .filter(line => !pattern.test(line))
        .join('\n')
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

    async request(model, messages, tools, apiKey) {
        const timeout = Math.max(1000, Number(this.config.timeoutMs) || (this.thinking ? 45000 : 30000));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        timer.unref?.();

        try {
            const body = {
                model,
                messages,
                temperature: Number.isFinite(Number(this.config.temperature))
                    ? Number(this.config.temperature)
                    : 0.6,
                // Reasoning tokens count against this on the endpoints that
                // put the thinking inside the completion, so leave room for an
                // answer on top of it rather than cutting the reply off.
                max_tokens: Math.max(64, Number(this.config.maxTokens) || (this.thinking ? 1000 : 700)),
                stream: false,
                chat_template_kwargs: { enable_thinking: this.thinking }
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

            const message = data?.choices?.[0]?.message;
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
    async ask({ system, question, history = [], examples = [], tools = [], runTool, maxRounds }) {
        const messages = [
            { role: 'system', content: String(system || '') },
            ...examples,
            ...history.slice(-Math.max(0, Number(this.config.historyMessages) || 20)),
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

            const calls = [
                ...(Array.isArray(reply.tool_calls) ? reply.tool_calls : []),
                ...inlineCalls(reply.content, tools)
            ];

            if (!calls.length) {
                const answer = stripToolMarkup(cleanAnswer(reply.content), tools);
                if (answer) return answer;
                return usedTool ? 'Done.' : 'I did not get an answer for that.';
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

module.exports = { AIClient, DEFAULT_BASE_URL, DEFAULT_MODEL, readKeys };
