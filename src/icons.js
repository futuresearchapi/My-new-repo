'use strict';

// Inline icons for chat lines.
//
// Minecraft 1.21.9 added the object text component: one sprite from a texture
// atlas, drawn as an 8x8 character. Nothing is installed on the client, and a
// sprite that is animated in the game (a clock, a compass, a command block)
// keeps its animation in chat.
//
// An older server cannot draw one, so every icon also has a text fallback.

const { spritesSupported } = require('./minecraft/tellraw');

// atlas is the atlas folder name, sprite is the path inside it. `fallback` is
// the character used when the server is too old for an object component.
const ICONS = {
    // info
    version: { atlas: 'items', sprite: 'item/name_tag', fallback: '»' },
    restart: { atlas: 'items', sprite: 'item/redstone', fallback: '!' },
    bots: { atlas: 'items', sprite: 'item/armor_stand', fallback: 'b' },
    node: { atlas: 'items', sprite: 'item/knowledge_book', fallback: 'n' },
    uptime: { atlas: 'items', sprite: 'item/clock', fallback: 't' },

    // info server
    server: { atlas: 'items', sprite: 'item/compass', fallback: 's' },
    core: { atlas: 'blocks', sprite: 'block/command_block_front', fallback: 'c' },
    connected: { atlas: 'blocks', sprite: 'block/redstone_lamp_on', fallback: '•' },
    ram: { atlas: 'items', sprite: 'item/chest', fallback: 'r' },
    cpu: { atlas: 'items', sprite: 'item/repeater', fallback: 'p' },
    load: { atlas: 'items', sprite: 'item/comparator', fallback: 'l' },

    // lists
    online: { atlas: 'blocks', sprite: 'block/redstone_lamp_on', fallback: '+' },
    offline: { atlas: 'blocks', sprite: 'block/redstone_lamp', fallback: '-' },
    alts: { atlas: 'items', sprite: 'item/name_tag', fallback: '>' },
    server: { atlas: 'items', sprite: 'item/compass', fallback: 's' },
    player: { atlas: 'items', sprite: 'item/armor_stand', fallback: 'p' },
    address: { atlas: 'items', sprite: 'item/map', fallback: 'i' },
    page: { atlas: 'items', sprite: 'item/book', fallback: '»' },
    ping: { atlas: 'items', sprite: 'item/clock', fallback: 't' },
    rank: { atlas: 'items', sprite: 'item/shield', fallback: '*' },
    warn: { atlas: 'items', sprite: 'item/barrier', fallback: '!' }
};

const DEFAULT = { atlas: 'items', sprite: 'item/paper', fallback: '»' };

// A part ready for ctx.reply. It is a sprite on a current server and plain
// coloured text on an old one, so one line of code covers both.
function icon(name, version) {
    const chosen = ICONS[name] || DEFAULT;
    if (spritesSupported(version)) {
        return {
            atlas: `minecraft:${chosen.atlas}`,
            sprite: `minecraft:${chosen.sprite}`,
            fallback: chosen.fallback
        };
    }
    return { text: chosen.fallback, color: 'dark_gray' };
}

module.exports = { ICONS, icon };
