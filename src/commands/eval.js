'use strict';

// JavaScript on the running process, for the owner. Both reference bots have
// one (noratbot's eval, NitoriBot's servereval), and on a bot like this it is the
// difference between a missing command and a two-line fix.
//
// It is not a security boundary: anything that can run as owner can already do
// everything through the bot. `vm` keeps the obvious globals out (no require, no
// process) and every synchronous run has a timeout, but the owner is trusted.
//
// No state is kept between calls: each eval gets a fresh context, so a mistake
// cannot leave a variable behind for the next one.

const vm = require('node:vm');
const util = require('node:util');

const RUN_TIMEOUT_MS = 2000;
const MAX_RESULT = 1500;
const MAX_TIMER_MS = 5000;

function show(value) {
    if (typeof value === 'string') return value;
    return util.inspect(value, { depth: 2, breakLength: 120, maxArrayLength: 30 });
}

function limit(text) {
    const value = String(text ?? '');
    return value.length > MAX_RESULT ? `${value.slice(0, MAX_RESULT)}…` : value;
}

module.exports = {
    name: 'eval',
    aliases: ['js'],
    description: 'Run JavaScript on the bot process (owner only)',
    usage: 'eval <code>',
    level: 'owner',

    async execute(ctx) {
        const code = String(ctx.argString || '').trim();
        if (!code) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        const output = [];
        // A block body, not an expression: console.log returns undefined, and an
        // arrow that returned Array.push's length would echo it as the result.
        const log = (...args) => {
            output.push(args.map(show).join(' '));
        };
        const timers = new Set();

        const sandbox = {
            bot: ctx.bot,
            bots: ctx.bots,
            store: ctx.store,
            config: ctx.config,
            permissions: ctx.permissions,
            registry: ctx.bot?.registry,
            logger: ctx.logger,
            ctx,
            console: { log, info: log, warn: log, error: log, debug: log },
            util,
            Array, Object, String, Number, Boolean, Date, Math, JSON, RegExp,
            Map, Set, Promise, Error, RangeError, TypeError, ReferenceError, SyntaxError,
            parseInt, parseFloat, isNaN, isFinite,
            setTimeout: (fn, ms) => {
                const timer = setTimeout(fn, Math.min(Number(ms) || 0, MAX_TIMER_MS));
                timers.add(timer);
                timer.unref?.();
                return timer;
            },
            setInterval: (fn, ms) => {
                const timer = setInterval(fn, Math.min(Number(ms) || 0, MAX_TIMER_MS));
                timers.add(timer);
                timer.unref?.();
                return timer;
            },
            clearTimeout: timer => {
                timers.delete(timer);
                return clearTimeout(timer);
            },
            clearInterval: timer => {
                timers.delete(timer);
                return clearInterval(timer);
            }
        };

        let result;
        try {
            const context = vm.createContext(sandbox);
            const script = new vm.Script(code, { filename: 'eval' });
            result = script.runInContext(context, { timeout: RUN_TIMEOUT_MS });
        } catch (error) {
            const lines = output.length ? [`${output.join('\n')}\n`] : [];
            return ctx.reply(limit(`${lines.join('')}eval: ${error?.message || error}`));
        }

        // A promise is awaited for the same window as synchronous work; one that
        // is still running after that is reported instead of holding the reply.
        if (result && typeof result.then === 'function') {
            const settled = await Promise.race([
                Promise.resolve(result).then(value => ({ value })),
                new Promise(resolve => {
                    const timer = setTimeout(() => resolve({ pending: true }), RUN_TIMEOUT_MS);
                    timer.unref?.();
                })
            ]);
            result = settled.pending ? '(promise still pending)' : settled.value;
        }

        const lines = [...output];
        if (result !== undefined) lines.push(`=> ${show(result)}`);
        return ctx.reply(limit(lines.length ? lines.join('\n') : 'eval: no output'));
    }
};
