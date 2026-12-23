'use strict';

// Where another player stands, and which way they look.
//
// The server is the only place a command can see this: `data get entity <name>
// Pos` answers with the entity data as one line, and the numbers are read from
// it. Everything here goes through the core like any other command, so it works
// on a server that blocks chat commands.
//
// A command block can miss the first answer right after a refill, or while the
// server is busy, so a read is tried a few times before it gives up. That is
// what used to stop a chess game with "Failed to get your position".

const { uuidSelector, uuidSupported } = require('./minecraft/tellraw');

const TRIPLE = /\[\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*\]/;
const PAIR = /\[\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*\]/;
const QUOTED = /entity data:\s*"([^"]*)"/;

const ATTEMPTS = 3;
const RETRY_MS = 250;
const BARE_UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function dataOf(ctx, command, delay = 150) {
    const core = ctx.bot?.core;
    if (!core || core.ready !== true || typeof core.runTracked !== 'function') return '';
    try {
        return String((await core.runTracked(command, { delay })) ?? '');
    } catch {
        return '';
    }
}

// An answer that says the player is not there will not change on a retry.
const MISSING = /no (?:entity|player) (?:was |could be )?found|that player does not exist/i;

async function read(ctx, command, parse, delay = 150) {
    const core = ctx.bot?.core;
    if (!core || core.ready !== true || typeof core.runTracked !== 'function') return null;

    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const output = await dataOf(ctx, command, delay);
        const value = parse(output);
        if (value) return value;
        if (MISSING.test(output)) return null;
        if (attempt === ATTEMPTS - 1) return null;

        // A silent answer is often a block that has just been placed, so the
        // core is filled again before the next try.
        try {
            if (typeof core.refill === 'function') core.refill('playerdata');
        } catch { /* a refill is never fatal */ }
        await sleep(RETRY_MS);
    }
    return null;
}

function parsePosition(output) {
    const match = TRIPLE.exec(output);
    if (!match) return null;
    return {
        x: Math.floor(Number(match[1])),
        y: Math.floor(Number(match[2])),
        z: Math.floor(Number(match[3]))
    };
}

// The exact numbers, for a ray that needs the eye position, not a block.
function parseExactPosition(output) {
    const match = TRIPLE.exec(output);
    if (!match) return null;
    return {
        x: Number(match[1]),
        y: Number(match[2]),
        z: Number(match[3])
    };
}

// The target of a server command: a uuid selector when the account is known,
// the same way replies and titles target a player. A name can be a nick or a
// renamed profile; the uuid never changes. A selector already given is kept.
function selectorFor(ctx, name, uuid = null) {
    const text = String(name || '').trim();
    if (!text || text.startsWith('@')) return text;
    const bot = ctx?.bot;
    let id = String(uuid || '').trim();
    if (!id) {
        const same = text === String(ctx?.username || '') || text === String(ctx?.account || '');
        if (same && ctx?.uuid) id = String(ctx.uuid);
    }
    if (!id) {
        const online = typeof bot?.onlinePlayer === 'function'
            ? bot.onlinePlayer(text)
            : (bot?.online instanceof Map ? bot.online.get(text.toLowerCase()) : null);
        id = String(online?.uuid || bot?.uuidFor?.(text) || '').trim();
    }
    const version = bot?.client?.version || bot?.config?.minecraft?.version || ctx?.client?.version || null;
    return id && BARE_UUID.test(id) && uuidSupported(version) ? uuidSelector(id) : text;
}

// Block coordinates, the way `getPosition` gives them to the reference plugins:
// the block the player's feet are in. A server can refuse the uuid selector it
// was given, so the name of the player who asked is tried as well.
async function position(ctx, name) {
    const found = await read(ctx, `data get entity ${selectorFor(ctx, name)} Pos`, parsePosition);
    if (found) return found;

    const asked = String(ctx.username || '');
    if (!asked || asked === String(name)) return null;
    return read(ctx, `data get entity ${selectorFor(ctx, asked, ctx.uuid)} Pos`, parsePosition);
}

async function exactPosition(ctx, name) {
    const found = await read(ctx, `data get entity ${selectorFor(ctx, name)} Pos`, parseExactPosition);
    if (found) return found;

    const asked = String(ctx.username || '');
    if (!asked || asked === String(name)) return null;
    return read(ctx, `data get entity ${selectorFor(ctx, asked, ctx.uuid)} Pos`, parseExactPosition);
}

// [yaw, pitch] in degrees, exactly as the entity stores them.
async function rotation(ctx, name) {
    return read(ctx, `data get entity ${name} Rotation`, output => {
        const match = PAIR.exec(output);
        if (!match) return null;
        return { yaw: Number(match[1]), pitch: Number(match[2]) };
    });
}

// The dimension identifier, for example "minecraft:the_nether".
async function dimension(ctx, name) {
    const parse = output => {
        const match = /"([a-z0-9_.-]+:[a-z0-9_./-]+)"/i.exec(output)
            || /Dimension:\s*"?([a-z0-9_.-]+:[a-z0-9_./-]+)"?/i.exec(output);
        return match ? match[1].toLowerCase() : null;
    };
    const found = await read(ctx, `data get entity ${name} Dimension`, parse, 120);
    if (found) return found;
    const asked = String(ctx.username || '');
    if (!asked || asked === String(name)) return null;
    return read(ctx, `data get entity ${asked} Dimension`, parse, 120);
}

// The `minecraft:item_name` component of the item a player holds, or null.
// The whole held stack is read, because a server may print a plain string or a
// text component, and the name sits inside both. This runs every tick of a
// snake game, so it is read once without a retry.
async function selectedItemName(ctx, name) {
    const output = await dataOf(ctx, `data get entity ${name} SelectedItem`);
    const named = /minecraft:item_name[^:]*:\s*(?:"([^"]*)"|\{[^{}]*"?text"?\s*:\s*"([^"]*)")/.exec(output);
    if (named) return named[1] || named[2] || null;
    // Older servers keep the name in the item's display name instead.
    const match = QUOTED.exec(output);
    return match ? match[1] : null;
}

module.exports = { position, exactPosition, rotation, dimension, selectedItemName, selectorFor };
