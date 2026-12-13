'use strict';

// Where another player stands, and which way they look.
//
// The server is the only place a command can see this: `data get entity <name>
// Pos` answers with the entity data as one line, and the numbers are read from
// it. Everything here goes through the core like any other command, so it works
// on a server that blocks chat commands.

const TRIPLE = /\[\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*\]/;
const PAIR = /\[\s*(-?[\d.]+)[dDfF]?\s*,\s*(-?[\d.]+)[dDfF]?\s*\]/;
const QUOTED = /entity data:\s*"([^"]*)"/;

async function dataOf(ctx, command) {
    const core = ctx.bot?.core;
    if (!core || core.ready !== true || typeof core.runTracked !== 'function') return '';
    try {
        return String((await core.runTracked(command)) ?? '');
    } catch {
        return '';
    }
}

// Block coordinates, the way `getPosition` gives them to the reference plugins:
// the block the player's feet are in.
async function position(ctx, name) {
    const output = await dataOf(ctx, `data get entity ${name} Pos`);
    const match = TRIPLE.exec(output);
    if (!match) return null;
    return {
        x: Math.floor(Number(match[1])),
        y: Math.floor(Number(match[2])),
        z: Math.floor(Number(match[3]))
    };
}

// [yaw, pitch] in degrees, exactly as the entity stores them.
async function rotation(ctx, name) {
    const output = await dataOf(ctx, `data get entity ${name} Rotation`);
    const match = PAIR.exec(output);
    if (!match) return null;
    return { yaw: Number(match[1]), pitch: Number(match[2]) };
}

// The `minecraft:item_name` component of the item a player holds, or null.
// The whole held stack is read, because a server may print a plain string or a
// text component, and the name sits inside both.
async function selectedItemName(ctx, name) {
    const output = await dataOf(ctx, `data get entity ${name} SelectedItem`);
    const named = /minecraft:item_name[^:]*:\s*(?:"([^"]*)"|\{[^{}]*"?text"?\s*:\s*"([^"]*)")/.exec(output);
    if (named) return named[1] || named[2] || null;
    // Older servers keep the name in the item's display name instead.
    const match = QUOTED.exec(output);
    return match ? match[1] : null;
}

module.exports = { position, rotation, selectedItemName };
