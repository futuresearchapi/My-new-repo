'use strict';

// A command block in the hand, out of packets alone.
//
// The only packet that puts an item into a slot is `set_creative_slot`. A
// server takes it only from a player it already has in creative mode - it is
// the same packet the creative inventory screen sends - so this is not a way
// past a permission: a server that keeps the bot in survival ignores it, and
// `give` says so with a false return rather than pretending.
//
// The item is `minecraft:command_block`, which is the impulse block, and it
// carries its block entity data: `Command` is what it runs and `auto:1b` is
// "Always Active", so it runs on being placed with no redstone and no button.
// The block is broken again `ttlMs` later - 200ms by default - so what was put
// down is gone shortly after it ran instead of standing there.
//
// Placing is the same `block_place` the mini core uses: the top face of the
// block under the cell, so the block lands beside the bot at its feet. In
// creative the break is one `block_dig`; the item is not used up, so the same
// call can run again.

const HOTBAR_FIRST = 36;        // window slot of hotbar slot 0
const DEFAULT_TTL_MS = 200;     // how long the block stands after it runs
const MAX_COMMAND = 32000;      // a command block's own limit

// The block entity data the item carries. `id` names the block entity the
// component belongs to; `auto` is what makes an impulse block run by itself.
function blockEntityData({ command = '', auto = true, trackOutput = true } = {}) {
    return {
        type: 'compound',
        value: {
            id: { type: 'string', value: 'minecraft:command_block' },
            Command: {
                type: 'string',
                value: String(command || '').replace(/^\//, '').slice(0, MAX_COMMAND)
            },
            auto: { type: 'byte', value: auto ? 1 : 0 },
            TrackOutput: { type: 'byte', value: trackOutput ? 1 : 0 },
            Powered: { type: 'byte', value: 0 },
            conditionMet: { type: 'byte', value: 1 },
            SuccessCount: { type: 'int', value: 0 }
        }
    };
}

// A slot payload for `set_creative_slot`. 1.20.5 moved the item's data out of
// a single `nbt` field and into components, so the two shapes are not the same
// packet with a different key: the modern one counts its components itself.
function creativeSlotItem({ itemId, modern, nbt, count = 1 }) {
    if (modern) {
        return {
            itemCount: count,
            itemId,
            addedComponentCount: 1,
            removedComponentCount: 0,
            components: [{ type: 'block_entity_data', data: nbt }],
            removeComponents: []
        };
    }
    return { itemCount: count, itemId, nbt };
}

// Whether the protocol this client speaks carries item components. The server's
// own data answers when it is there; otherwise the version decides.
function usesComponents(mcd, version) {
    if (mcd && typeof mcd.supportFeature === 'function') {
        try {
            return Boolean(mcd.supportFeature('itemsWithComponents'));
        } catch {
            // Fall through to the version.
        }
    }
    const match = /^(\d+)\.(\d+)/.exec(String(version || ''));
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    // Components arrived in 1.20.5, which no data version names as a minor.
    return major > 1 || (major === 1 && minor >= 21);
}

class OneShot {
    constructor({ bot, logger = null, slot = 0, ttlMs = DEFAULT_TTL_MS, command = 'say hi' } = {}) {
        this.bot = bot;
        this.log = logger;
        this.slot = Math.min(Math.max(Math.floor(Number(slot)) || 0, 0), 8);
        this.ttlMs = Number(ttlMs) >= 0 ? Number(ttlMs) : DEFAULT_TTL_MS;
        this.command = String(command || 'say hi');
        this.sequence = 1;
        this.timer = null;
        this.placedAt = null;
    }

    get version() {
        return this.bot?.client?.version || this.bot?.version || null;
    }

    // Nothing goes out without a socket: a bot that cannot write gets a false
    // return, not a packet that was never sent.
    get usable() {
        return typeof this.bot?.write === 'function';
    }

    data() {
        if (this.mcd === undefined) {
            try {
                // eslint-disable-next-line global-require
                this.mcd = require('minecraft-data')(this.version) || null;
            } catch {
                this.mcd = null;
            }
        }
        return this.mcd;
    }

    // The block's item id as this server numbers it. The login registries are
    // the authority - a proxy can hand out its own numbers - and the bundled
    // data is only the fallback.
    itemId() {
        const registered = this.bot?.registries?.item;
        if (registered && typeof registered.get === 'function') {
            const id = registered.get('command_block');
            if (Number.isInteger(id)) return id;
        }
        return this.data()?.itemsByName?.command_block?.id ?? null;
    }

    // One `set_creative_slot`: the item appears in the hotbar slot without a
    // command being run. Returns false when the packet cannot be built, which
    // includes a server that will not take it.
    give(command = this.command, { auto = true } = {}) {
        if (!this.usable) return false;
        const itemId = this.itemId();
        if (!Number.isInteger(itemId)) return false;

        const item = creativeSlotItem({
            itemId,
            modern: usesComponents(this.data(), this.version),
            nbt: blockEntityData({ command, auto })
        });

        try {
            const sent = this.bot?.write?.('set_creative_slot', {
                slot: HOTBAR_FIRST + this.slot,
                item
            });
            return sent !== false;
        } catch (error) {
            this.log?.debug?.(`the creative slot packet was refused: ${error?.message || error}`);
            return false;
        }
    }

    feet() {
        const position = this.bot?.position;
        if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
        return {
            x: Math.floor(position.x),
            y: Math.floor(position.y),
            z: Math.floor(position.z)
        };
    }

    // The cell the block lands in: beside the bot at its feet, on top of the
    // block it stands on, which is the face that is always there.
    cell() {
        const at = this.feet();
        return at ? { x: at.x + 1, y: at.y, z: at.z } : null;
    }

    place(cell = this.cell()) {
        if (!cell || !this.usable) return false;
        const support = { x: cell.x, y: cell.y - 1, z: cell.z };
        this.bot.write?.('held_item_slot', { slotId: this.slot });
        const sent = this.bot?.write?.('block_place', {
            hand: 0,
            location: support,
            direction: 1,
            cursorX: 0.5,
            cursorY: 1,
            cursorZ: 0.5,
            insideBlock: false,
            worldBorderHit: false,
            sequence: this.sequence++
        });
        if (sent === false) return false;
        this.placedAt = { ...cell };
        return true;
    }

    // Creative breaks a block with the start of the dig; the cancel that
    // follows leaves no half-broken block behind if the server did not take it.
    dig(cell = this.placedAt || this.cell()) {
        if (!cell) return false;
        const target = { ...cell };
        const first = this.bot?.write?.('block_dig', {
            status: 0,
            location: target,
            face: 1,
            sequence: this.sequence++
        });
        if (first === false) return false;
        this.bot.write?.('block_dig', {
            status: 1,
            location: target,
            face: 1,
            sequence: this.sequence++
        });
        this.placedAt = null;
        return true;
    }

    cancel() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        return this.placedAt ? this.dig() : false;
    }

    // The whole thing: the item, the placement, the run, and the break `ttlMs`
    // later. Returns the cell the block went into, or null when the item could
    // not be given at all.
    run(command = this.command, { ttlMs = this.ttlMs } = {}) {
        const cell = this.cell();
        if (!cell) return null;
        if (!this.give(command)) return null;
        if (!this.place(cell)) return null;

        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = null;
            this.dig(cell);
        }, Math.max(0, Number(ttlMs) || 0));
        this.timer.unref?.();

        return { ...cell };
    }

    destroy() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.placedAt = null;
    }
}

module.exports = {
    OneShot,
    blockEntityData,
    creativeSlotItem,
    usesComponents,
    HOTBAR_FIRST,
    DEFAULT_TTL_MS
};
