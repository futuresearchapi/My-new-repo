'use strict';

const {
    TELEPORT_INTERVAL_MS,
    punishPayload,
    tpTargetFor,
    kickTargetFor,
    chatKick,
    rememberedChatRefs
} = require('../crash');
const { cleanName, isUuid, isIp } = require('../filter');

// One target, five shapes. `@a`, `@p` and `@r` are selectors, handed to the
// server as they are; `re:` or `/.../` is a regex over the online names;
// anything that parses as a UUID or an address is matched as one; the rest is a
// name. The command never asks the caller which kind they meant.
function parseTarget(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    // Kept for the command itself; the arguments in brackets are the server's to
    // apply, so they are passed through untouched.
    const selector = text.match(/^@([aprs])(\[[^\]]*\])?$/i);
    if (selector) return { kind: 'selector', value: `@${selector[1].toLowerCase()}${selector[2] || ''}` };
    if (text.startsWith('re:')) {
        try { return { kind: 'regex', value: new RegExp(text.slice(3), 'i') }; }
        catch { return null; }
    }
    if (text.length > 2 && text.startsWith('/') && text.endsWith('/')) {
        try { return { kind: 'regex', value: new RegExp(text.slice(1, -1), 'i') }; }
        catch { return null; }
    }
    if (isUuid(text)) return { kind: 'uuid', value: text.toLowerCase().replace(/-/g, '') };
    if (isIp(text)) return { kind: 'ip', value: text };
    return { kind: 'name', value: cleanName(text) };
}

function matches(bot, player, spec) {
    const name = cleanName(player?.name || player?.username);
    if (spec.kind === 'name') {
        if (name.toLowerCase() === spec.value.toLowerCase()) return true;
        // The target may be typed as the account name while the player shows a
        // nick, or the other way round.
        return typeof bot.onlinePlayer === 'function' && bot.onlinePlayer(spec.value) === player;
    }
    if (spec.kind === 'uuid') {
        return String(player?.uuid || '').toLowerCase().replace(/-/g, '') === spec.value;
    }
    if (spec.kind === 'ip') {
        const ips = bot.filter?.playerIps?.(player);
        if (!ips) return false;
        for (const ip of ips) if (String(ip).trim() === spec.value) return true;
        return false;
    }
    if (spec.kind === 'regex') return spec.value.test(name);
    return false;
}

// @p means nearest to the command, which runs at the core; the bot stands in
// that area, so its position picks the same player. Without positions to compare
// the first one in the list stands in.
function nearestPlayer(bot, players) {
    const at = bot.position;
    if (at && Number.isFinite(at.x) && Number.isFinite(at.z)) {
        let best = null;
        let bestDistance = Infinity;
        for (const player of players) {
            const position = player?.position;
            if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.z)) continue;
            const distance = (position.x - at.x) ** 2 + (position.z - at.z) ** 2;
            if (distance < bestDistance) {
                bestDistance = distance;
                best = player;
            }
        }
        if (best) return best;
    }
    return players[0];
}

// The item and the attribute go with every fifth turn, 2 times a second: the
// teleports and the kill are what must hit every turn, and the core writes only
// so many commands a second.
const HAND_EVERY = 5;

// The payload is one turn of `punishPayload`: nether teleport, end teleport,
// kill, an empty barrier in the mainhand and reach 0. It repeats ten times a
// second, and only the hand commands ride every fifth turn.
// It starts on `target` and keeps going until the loop says the target is gone:
// they left, the client dropped, or the server timed them out. The loop lives on
// the bot under `key`, so a second `kick` for the same target replaces the timer
// instead of leaving two of them writing, and it clears itself on the first turn
// that finds it gone.
function keepTeleporting(ctx, target, key, stillOnline, tpTarget = null) {
    const bot = ctx.bot;
    const payload = punishPayload(target, tpTarget);
    if (!payload.length) return false;
    const loops = bot.kickLoops instanceof Map
        ? bot.kickLoops
        : (bot.kickLoops = new Map());

    clearInterval(loops.get(key));

    const online = () => !bot.destroyed && stillOnline();
    let turns = 0;
    const send = () => {
        if (!online()) {
            clearInterval(loops.get(key));
            loops.delete(key);
            return;
        }
        // The first turn sends the whole payload; after that the hand commands
        // repeat at a fifth of the rate.
        const whole = turns % HAND_EVERY === 0;
        turns += 1;
        const list = whole ? payload : payload.slice(0, 3);
        for (const command of list) {
            if (!ctx.run(command)) break;
        }
    };

    // The first payload goes out with the command; only a delivery that the
    // core accepted starts the repeat.
    if (!online() || !ctx.run(payload[0])) return false;
    for (const command of payload.slice(1)) ctx.run(command);
    turns = 1;

    const timer = setInterval(send, TELEPORT_INTERVAL_MS);
    timer.unref?.();
    loops.set(key, timer);
    return true;
}

// Three names, two deliveries. `--method tp` (the default) is the nether
// teleport; `chat` is the old name for the silent oversized title and `title` is
// the name that says what it does. The flag is taken out of the line before the
// target is read, so a regex is still free to contain spaces and a player is
// still free to be called "big", "chat" or "title".
const METHODS = ['tp', 'chat', 'title'];
const CHAT_METHODS = new Set(['chat', 'title']);
const DEFAULT_METHOD = 'chat';

function parseMethod(args) {
    const rest = [];
    let asked = null;
    for (let i = 0; i < args.length; i += 1) {
        const arg = String(args[i]);
        if (arg === '--method' || arg === '-m') {
            asked = String(args[i + 1] ?? '').trim().toLowerCase();
            i += 1;
            continue;
        }
        if (arg.startsWith('--method=')) {
            asked = arg.slice('--method='.length).trim().toLowerCase();
            continue;
        }
        rest.push(arg);
    }
    return { asked, rest };
}

// The oversized system-chat packet instead of the teleport. `chatKick` sizes
// itself on the bot's own connection, so one call is all a target needs. Several
// targets are several calls, and the first refusal stops the rest instead of
// firing at a server that has already said no.
async function runChatKick(ctx, targets, tellraw = false) {
    const done = [];
    for (const target of targets) {
        const result = await chatKick(ctx, target, { tellraw });
        if (!result.ok) return { ok: false, error: result.error, done };
        done.push({
            target,
            refs: result.refs,
            chars: result.chars,
            bytes: result.bytes,
            cached: result.cached
        });
    }
    return { ok: true, done };
}

function chatReply(done, tellraw = false) {
    const first = done[0];
    const names = done.map(entry => entry.target).join(', ');
    const remembered = done.every(entry => entry.cached) ? ' (remembered)' : '';
    const kind = tellraw ? 'tellraw' : 'title';
    return `Kicking ${done.length}: oversized silent ${kind}, ${first.refs} refs ` +
        `(~${(first.bytes / 1048576).toFixed(1)} MB)${remembered} at the biggest size this server ` +
        `delivers, that connection only: ${names}`;
}

// Sent before the probe starts: sizing takes a probe per binary-search step and
// a miss waits out its timeout, so the caller hears the target and the method
// at once instead of sitting through the search.
function chatAck(method, targets) {
    const kind = method === 'chat' ? 'tellraw' : 'title';
    return `Kicking ${targets.length} with method ${method}: sizing the oversized silent ${kind} ` +
        `on this connection, then firing it at ${targets.join(', ')}...`;
}

// A size found by an earlier kick is checked, not searched for, so the greeting
// says which of the two is about to happen.
function chatAckFor(ctx, method, targets) {
    const tellraw = method === 'chat';
    const remembered = rememberedChatRefs(ctx, tellraw);
    if (!remembered) return chatAck(method, targets);
    return `Kicking ${targets.length} with method ${method}: reusing the ${remembered}-ref size ` +
        `this server delivered last time, then firing it at ${targets.join(', ')}...`;
}

module.exports = {
    name: 'kick',
    aliases: ['k'],
    description:
        'Disconnect one online player by name, IP, UUID, regex or selector. ' +
        'Methods: tp, chat, title. `kick stop` ends every kick that is still running',
    usage: 'kick <player|ip|uuid|re:pattern|/pattern/|@a|@p|@r> [--method tp|chat|title] | kick stop',
    level: 'trusted',

    async execute(ctx) {
        // `stop` takes the word, so a player named "stop" cannot be kicked by
        // name; every other target is parsed as before.
        if (String(ctx.args[0] || '').trim().toLowerCase() === 'stop') {
            const loops = ctx.bot.kickLoops instanceof Map ? ctx.bot.kickLoops : null;
            const running = loops ? loops.size : 0;
            if (loops) {
                for (const timer of loops.values()) clearInterval(timer);
                loops.clear();
            }
            return ctx.reply(running
                ? `Stopped ${running} kick${running === 1 ? '' : 's'}.`
                : 'Nothing is being kicked.');
        }

        // The whole line is the target, so a regex is free to contain spaces.
        // `--method` is taken out first and never reaches the target parser.
        const { asked, rest } = parseMethod(ctx.args);
        const method = asked || DEFAULT_METHOD;
        if (!METHODS.includes(method)) {
            return ctx.reply(`Unknown method "${asked}". Methods: ${METHODS.join(', ')}.`);
        }

        const raw = rest.join(' ').trim();
        if (!raw) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        const spec = parseTarget(raw);
        if (!spec) return ctx.reply(`Invalid regex: ${raw}`);
        if (spec.kind === 'name' && typeof ctx.resolveName === 'function') spec.value = await ctx.resolveName(spec.value);

        const bot = ctx.bot;
        if (!bot?.core) return ctx.reply('Core is not ready.');

        const online = bot.online instanceof Map ? [...bot.online.values()] : [];
        const self = cleanName(bot.server?.username);
        const everyone = online.filter(player => player?.name && cleanName(player.name) !== self);

        // A selector stays a selector in the command, so the server resolves it
        // on every tick; the list only decides when the repeat starts and stops.
        // `@a` is one loop for the whole list, and @p/@r run until the player
        // they picked at the start is gone.
        if (spec.kind === 'selector') {
            if (!everyone.length) return ctx.reply(`Nobody online matches ${spec.value}.`);

            if (CHAT_METHODS.has(method)) {
                ctx.reply(chatAckFor(ctx, method, [spec.value]));
                const result = await runChatKick(ctx, [spec.value], method === 'chat');
                if (!result.ok) return ctx.reply(result.error);
                return ctx.reply(chatReply(result.done, method === 'chat'));
            }

            const base = spec.value.slice(0, 2);
            const sent = [];
            if (base === '@a') {
                const stillOnline = () => bot.online instanceof Map &&
                    [...bot.online.keys()].some(key => key !== self);
                if (keepTeleporting(ctx, spec.value, spec.value, stillOnline, spec.value)) sent.push(spec.value);
            } else {
                const player = base === '@p'
                    ? nearestPlayer(bot, everyone)
                    : everyone[Math.floor(Math.random() * everyone.length)];
                const key = cleanName(player.name);
                const stillOnline = () => bot.online instanceof Map && bot.online.has(key);
                // Picked by the selector, then aimed at its account: the same
                // uuid target the private replies use. The teleport hop uses the
                // account name, because Essentials cannot resolve a selector.
                const target = kickTargetFor(bot, player) || spec.value;
                const tpTarget = tpTargetFor(bot, player);
                if (keepTeleporting(ctx, target, key, stillOnline, tpTarget)) {
                    sent.push(`${spec.value} (${player.name})`);
                }
            }
            if (!sent.length) return ctx.reply('Core is not ready; nothing was sent.');
            return ctx.reply(
                `Kicking ${sent.length}: the nether and end teleports, a kill, a blank barrier in the hand and reach 0, ten times a second until they leave: ${sent.join(', ')}`
            );
        }

        const hits = everyone.filter(player => matches(bot, player, spec));
        if (!hits.length) return ctx.reply(`Nobody online matches ${raw}.`);

        if (CHAT_METHODS.has(method)) {
            const names = hits.map(player => player.name);
            ctx.reply(chatAckFor(ctx, method, names));
            const result = await runChatKick(ctx, names, method === 'chat');
            if (!result.ok) return ctx.reply(result.error);
            return ctx.reply(chatReply(result.done, method === 'chat'));
        }

        // The nether teleport once per tick per match, until they are gone: a
        // client that reconnects before the server's timeout runs out is still
        // the same name in `online`, so the next teleport is already on its way.
        const sent = [];
        for (const player of hits) {
            const key = cleanName(player.name);
            const stillOnline = () => bot.online instanceof Map && bot.online.has(key);
            const target = kickTargetFor(bot, player);
            const tpTarget = tpTargetFor(bot, player);
            if (target && keepTeleporting(ctx, target, key, stillOnline, tpTarget)) {
                sent.push(player.name === target ? player.name : `${player.name} (${target})`);
            }
        }
        if (!sent.length) return ctx.reply('Core is not ready; nothing was sent.');
        return ctx.reply(
            `Kicking ${sent.length}: the nether and end teleports, a kill, a blank barrier in the hand and reach 0, ten times a second until they leave: ${sent.join(', ')}`
        );
    }
};
