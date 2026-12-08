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
const WRITE_DELAY_MS = 200;     // time for a placed block to exist before it is written into
const CELL_WAIT_MS = 100;         // how long one candidate cell gets to show a block
const CELL_GAP_MS = 30;          // between one candidate and the next
const MAX_COMMAND = 32000;      // a command block's own limit
const AIR = 0;                  // air's block state number in every version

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
function creativeSlotItem({ itemId, modern, nbt = null, count = 1 }) {
    if (modern) {
        return {
            itemCount: count,
            itemId,
            addedComponentCount: nbt ? 1 : 0,
            removedComponentCount: 0,
            components: nbt ? [{ type: 'block_entity_data', data: nbt }] : [],
            removeComponents: []
        };
    }
    return nbt ? { itemCount: count, itemId, nbt } : { itemCount: count, itemId };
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
        // Whether the item that went into the slot holds the command already.
        this.carried = false;
        // Cells waiting on an answer from the server, by cell key.
        this.waiting = new Map();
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

    // A serializer for this exact version, used to find out whether a slot
    // payload can be written at all before it goes near the socket: 1.21.5
    // changed the component and this library cannot encode it, and a packet that
    // cannot be built is not a packet the server refuses - it is one that never
    // leaves.
    serializer() {
        if (this.ser !== undefined) return this.ser;
        try {
            // eslint-disable-next-line global-require
            const protocol = require('minecraft-protocol');
            this.ser = protocol.createSerializer({ state: 'play', isServer: false, version: this.version });
        } catch {
            this.ser = null;
        }
        return this.ser;
    }

    encodable(slot, item) {
        const serializer = this.serializer();
        if (!serializer) return true;
        try {
            serializer.createPacketBuffer({ name: 'set_creative_slot', params: { slot, item } });
            return true;
        } catch {
            return false;
        }
    }

    // The item shapes to try, most useful first. The first carries the command
    // and `auto` in the block's own data, so the block runs as it is placed. The
    // second is the bare block: 1.21.5 changed how that component is written and
    // this library cannot encode it there, so the command goes in over the wire
    // after the placement instead - still impulse, still automatic.
    items(command, auto) {
        const itemId = this.itemId();
        if (!Number.isInteger(itemId)) return [];
        const modern = usesComponents(this.data(), this.version);
        return [
            creativeSlotItem({ itemId, modern, nbt: blockEntityData({ command, auto }) }),
            creativeSlotItem({ itemId, modern })
        ];
    }

    // One `set_creative_slot`: the item appears in the hotbar slot without a
    // command being run. Returns false when no shape could be sent, which
    // includes a server that will not take the packet at all.
    give(command = this.command, { auto = true } = {}) {
        if (!this.usable) return false;
        const slot = HOTBAR_FIRST + this.slot;
        this.carried = false;

        const items = this.items(command, auto);
        for (let index = 0; index < items.length; index++) {
            // A shape this protocol cannot carry is skipped, so the version that
            // has no block-entity component falls through to the bare block and
            // the command is written in after the placement.
            if (!this.encodable(slot, items[index])) {
                this.log?.debug?.(`creative slot shape ${index} cannot be encoded on ${this.version}`);
                continue;
            }
            try {
                const sent = this.bot.write('set_creative_slot', { slot, item: items[index] });
                if (sent === false) return false;
                // The first shape is the one that holds the command; the fallback
                // does not, so the caller has to write it after placing.
                this.carried = index === 0 && Boolean(command);
                return true;
            } catch (error) {
                this.log?.debug?.(`creative slot shape ${index} refused: ${error?.message || error}`);
            }
        }
        return false;
    }

    // The command written into a block that is already there: impulse (mode 2)
    // with the automatic flag, the same write the mini core uses.
    write(cell, command) {
        if (!cell || !this.usable) return false;
        try {
            const sent = this.bot.write('update_command_block', {
                location: { x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) },
                command: String(command || '').replace(/^\//, '').slice(0, MAX_COMMAND),
                mode: 2,
                flags: 0b101
            });
            return sent !== false;
        } catch (error) {
            this.log?.debug?.(`the command block write was refused: ${error?.message || error}`);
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

    // Every cell beside the bot worth trying, in the order they are tried. A
    // cell with nothing under it takes no block, and the spot beside a bot is
    // not always a spot a block can go, so the next one is asked instead of the
    // whole thing failing because of where it happens to stand.
    candidates() {
        const at = this.feet();
        if (!at) return [];
        const offsets = [
            [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
            [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
            [0, 1, 0], [1, 1, 0], [-1, 1, 0]
        ];
        return offsets.map(([dx, dy, dz]) => ({ x: at.x + dx, y: at.y + dy, z: at.z + dz }));
    }

    // The cells beside the feet are where a block is *wanted*, and the empty cell
    // beside the bot is the first thing tried: its own top face is a surface the
    // world has whenever there is ground at all, and the block lands level with
    // the feet where nothing else is standing. Below that, the four side faces of
    // the block the bot stands on, which put a block into the ground beside it for
    // a world whose ground beside the bot is missing. Each attempt carries where
    // to click and which face, and no cell is offered twice.
    attempts() {
        const at = this.feet();
        if (!at) return [];
        const out = [];
        const seen = new Set();
        const add = attempt => {
            const key = `${attempt.cell.x}:${attempt.cell.y}:${attempt.cell.z}`;
            if (seen.has(key)) return;
            seen.add(key);
            out.push(attempt);
        };
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
            const cell = { x: at.x + dx, y: at.y, z: at.z + dz };
            add({ cell, click: { x: cell.x, y: cell.y - 1, z: cell.z }, direction: 1 });
        }
        const ground = { x: at.x, y: at.y - 1, z: at.z };
        for (const [dx, dz, direction] of [[1, 0, 5], [-1, 0, 4], [0, 1, 3], [0, -1, 2]]) {
            add({ cell: { x: at.x + dx, y: at.y - 1, z: at.z + dz }, click: ground, direction });
        }
        for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0]]) {
            const cell = { x: at.x + dx, y: at.y + 1, z: at.z + dz };
            add({ cell, click: { x: cell.x, y: cell.y - 1, z: cell.z }, direction: 1 });
        }
        return out;
    }

    // Resolves true when the server shows a block at the cell, false when it is
    // still air after `ms`. The answer arrives as a block update, which is why
    // the bot hands those to `noteBlockChange`.
    waitFor(cell, ms = CELL_WAIT_MS) {
        const key = `${Math.floor(cell.x)}:${Math.floor(cell.y)}:${Math.floor(cell.z)}`;
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.waiting.delete(key);
                resolve(false);
            }, ms);
            timer.unref?.();
            this.waiting.set(key, landed => {
                clearTimeout(timer);
                resolve(landed);
            });
        });
    }

    // Whether a block state number names one of the bot's own blocks. A state
    // that names anything else is not a placement of this item: the server made
    // some other block of the creative slot packet, which is what a proxy does
    // with an item id that belongs to another protocol version.
    isOwnState(state) {
        if (typeof state === 'string') return state.includes('command_block');
        if (state === null || state === undefined || state === AIR) return false;
        const byState = this.data()?.blocksByStateId?.[state];
        if (!byState) return true; // no palette for this version: trust the number
        return String(byState.name || '').includes('command_block');
    }

    stateName(state) {
        if (typeof state === 'string') return state;
        return this.data()?.blocksByStateId?.[state]?.name || `block state ${state}`;
    }

    // A block update is the only proof that a placement landed, and only a
    // command block is that proof: the ground that was already in the cell, or
    // some other block a proxy made of the item, is not a placement.
    noteBlockChange(packet) {
        const location = packet?.location || packet?.position;
        if (!location) return false;
        const key = `${Math.floor(location.x)}:${Math.floor(location.y)}:${Math.floor(location.z)}`;
        const settle = this.waiting.get(key);
        if (!settle) return false;
        const type = packet.type ?? packet.state ?? packet.blockId;
        if (type === AIR || type === 'minecraft:air' || type === 'air') return false;
        if (!this.isOwnState(type)) {
            this.log?.warn?.(`the block at ${key} is ${this.stateName(type)}, not a command block: the item id may be wrong for this server`);
            return false;
        }
        this.waiting.delete(key);
        settle(true);
        return true;
    }

    // `target` is either a cell or one of `attempts()`: where the block goes and,
    // when the attempt says so, which block is clicked and on which face.
    place(target = this.cell()) {
        if (!target || !this.usable) return false;
        const cell = { ...(target.cell || target) };
        const support = target.click ? { ...target.click } : { x: cell.x, y: cell.y - 1, z: cell.z };
        const direction = Number.isInteger(target.direction) ? target.direction : 1;
        this.bot.write?.('held_item_slot', { slotId: this.slot });
        const sent = this.bot?.write?.('block_place', {
            hand: 0,
            location: support,
            direction,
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

    // The whole thing: the item, a placement that actually landed, the run, and
    // the break `ttlMs` after it ran. Resolves with the cell the block went into,
    // or null when no cell beside the bot took a block.
    //
    // Cells are tried in turn until one answers. Each one is only waited on for
    // a moment: the server sends a block update for the cell it took, and air
    // for one it did not, so a spot with nothing under it costs a quarter of a
    // second instead of the whole run.
    async run(command = this.command, { ttlMs = this.ttlMs } = {}) {
        const attempts = this.attempts();
        if (!attempts.length) return null;
        const gave = this.give(command);
        if (!gave) return null;

        for (const attempt of attempts) {
            const cell = attempt.cell;
            if (!this.place(attempt)) continue;
            const landed = await this.waitFor(cell);
            if (!landed) {
                // The placement did not take (or the block update never came):
                // break whatever may have landed so it does not stay behind.
                this.dig(cell);
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, CELL_GAP_MS);
                    timer.unref?.();
                });
                continue;
            }

            // Where the item could not carry the command, it goes into the block
            // now; the 200ms starts after that, not after the placement.
            if (!this.carried && command) {
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, WRITE_DELAY_MS);
                    timer.unref?.();
                });
                this.write(cell, command);
            }

            this.placedAt = { ...cell };
            if (this.timer) clearTimeout(this.timer);
            this.timer = setTimeout(() => {
                this.timer = null;
                this.dig(cell);
            }, Math.max(0, Number(ttlMs) || 0));
            this.timer.unref?.();
            return { ...cell };
        }
        return null;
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
