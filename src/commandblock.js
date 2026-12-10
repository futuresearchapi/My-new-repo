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
// A block update comes back over the network, so a very short wait only works
// on a server next door. A 100ms wait timed out on a far server, the block was
// dug before it had landed, and the delayed block then stayed standing with no
// command in it. 500ms covers a slow connection without a long pause.
const CELL_WAIT_MS = 500;         // how long one candidate cell gets to show a block
const CELL_GAP_MS = 30;          // between one candidate and the next
const MAX_COMMAND = 32000;      // a command block's own limit
const AIR = 0;                  // air's block state number in every version
const RUN_WAIT_MS = 1500;       // time a written command gets to show it ran
const EARLY_WAIT_MS = 350;      // time an item-carried command gets to run on its own
const QUERY_TIMEOUT_MS = 300;   // time the server gets to answer an NBT query
const QUERY_GAP_MS = 100;       // between two NBT queries for the same cell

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

// The block's NBT comes back typed on 1.20.2+ and plain before that; both are
// read as plain JS here. Only the fields that say the block ran are needed.
function simplifyNbt(node) {
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(simplifyNbt);
    if (typeof node.type === 'string' && 'value' in node) {
        const value = node.value;
        if (node.type === 'compound') {
            const out = {};
            for (const key of Object.keys(value || {})) out[key] = simplifyNbt(value[key]);
            return out;
        }
        if (node.type === 'list') {
            const items = value && Array.isArray(value.value) ? value.value : [];
            const type = value && value.type;
            return items.map(item => (type === 'compound' && item && typeof item === 'object'
                ? simplifyNbt({ type: 'compound', value: item })
                : simplifyNbt(item)));
        }
        return value;
    }
    return node;
}

function findKey(node, wanted) {
    if (!node || typeof node !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(node, wanted)) return node[wanted];
    for (const value of Object.values(node)) {
        const found = findKey(value, wanted);
        if (found !== undefined) return found;
    }
    return undefined;
}

// What a block's NBT says about the command it holds: whether it has run, and
// whether the block is even there any more.
function commandRunInfo(nbt) {
    const value = simplifyNbt(nbt);
    if (!value || typeof value !== 'object') return { ran: false, gone: true };
    const success = findKey(value, 'SuccessCount');
    const last = findKey(value, 'LastOutput');
    const command = findKey(value, 'Command');
    const ran = (typeof success === 'number' && success > 0)
        || (last !== undefined && last !== null && last !== '' && last !== '{}');
    const gone = command === undefined && success === undefined && last === undefined;
    return { ran, gone };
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
        // Transaction ids for the NBT queries that read a block's output. They
        // start well above the core's own numbering so the two never mix.
        this.queryId = 2_000_000;
    }

    // The bot can ask a block what it holds only when it has a real client to
    // catch the answer; a test bot without one cannot read the output.
    get canQuery() {
        return Boolean(this.bot?.client && typeof this.bot.client.on === 'function'
            && typeof this.bot.write === 'function');
    }

    // Asks the server for the block's NBT and resolves with the raw answer, or
    // null when the server does not answer. Same route as `runTracked` uses.
    queryBlock(cell, timeout = QUERY_TIMEOUT_MS) {
        if (!this.canQuery || !cell) return Promise.resolve(null);
        const transactionId = this.queryId++;
        return new Promise(resolve => {
            const finish = nbt => {
                clearTimeout(timer);
                this.bot.client.removeListener?.('nbt_query_response', onResponse);
                resolve(nbt === undefined ? null : nbt);
            };
            const onResponse = packet => {
                if (!packet || packet.transactionId !== transactionId) return;
                finish(packet.nbt);
            };
            const timer = setTimeout(() => finish(undefined), timeout);
            timer.unref?.();
            this.bot.client.on('nbt_query_response', onResponse);
            let sent = false;
            try {
                sent = this.bot.write('query_block_nbt', {
                    transactionId,
                    location: { x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) }
                });
            } catch {
                sent = false;
            }
            if (sent === false) finish(undefined);
        });
    }

    // Whether the block has run its command. True when it ran, false when the
    // server says it has not, and null when the output cannot be read at all.
    async waitForRun(cell, timeout = RUN_WAIT_MS) {
        if (!this.canQuery) return null;
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            const nbt = await this.queryBlock(cell);
            if (nbt === null) return null; // the server does not answer queries
            const info = commandRunInfo(nbt);
            if (info.ran || info.gone) return true;
            await new Promise(resolve => {
                const timer = setTimeout(resolve, QUERY_GAP_MS);
                timer.unref?.();
            });
        }
        return false;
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

    // The one cell the block goes into. Same place every time, so the check is
    // one look at one cell instead of a search over many.
    candidates() {
        const cell = this.cell();
        return cell ? [cell] : [];
    }

    // Where the block can go, best first. The cell beside the feet is the usual
    // one: it stands on the floor under it. Over an edge that floor is air, so
    // the block under the bot is used instead - its side faces are always there
    // when the bot stands on something - and the block lands on the ground
    // beside the bot. A cell that already holds a block is skipped by the
    // server, so the next attempt gets its turn.
    attempts() {
        const cell = this.cell();
        const at = this.feet();
        if (!cell || !at) return [];
        const below = { x: at.x, y: at.y - 1, z: at.z };
        return [
            { cell, click: { x: cell.x, y: cell.y - 1, z: cell.z }, direction: 1 },
            { cell: { x: at.x + 1, y: at.y - 1, z: at.z }, click: below, direction: 5 },
            { cell: { x: at.x - 1, y: at.y - 1, z: at.z }, click: below, direction: 4 },
            { cell: { x: at.x, y: at.y - 1, z: at.z - 1 }, click: below, direction: 2 },
            { cell: { x: at.x, y: at.y - 1, z: at.z + 1 }, click: below, direction: 3 }
        ];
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
    // or null when the one cell beside the bot did not take a block.
    //
    // The command is only trusted once the block says it ran: a proxy can drop the
    // item's own block data, and then the command is written in over the wire. The
    // break waits for that, so a block is not taken away before its command ran.
    async run(command = this.command, { ttlMs = this.ttlMs } = {}) {
        const attempts = this.attempts();
        if (!attempts.length) return null;
        const gave = this.give(command);
        if (!gave) return null;

        for (const attempt of attempts) {
            const cell = attempt.cell;
            if (!this.place(attempt)) continue;
            let landed = await this.waitFor(cell);
            // Some servers do not announce a placement the client already
            // knows about. The block itself is the proof: ask about the cell
            // before calling the placement lost, so the fill is not sent as
            // chat over a missing block update.
            if (!landed && this.canQuery) {
                const nbt = await this.queryBlock(cell);
                if (nbt !== null && !commandRunInfo(nbt).gone) landed = true;
            }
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

            // The item may hold the command already, but a proxy can drop that
            // data and leave an empty block. The block is asked what it ran; if
            // it has not run, the command is written in over the wire.
            let ran = false;
            if (this.carried) {
                ran = await this.waitForRun(cell, EARLY_WAIT_MS) === true;
            }
            if (!ran) {
                if (!this.carried) {
                    await new Promise(resolve => {
                        const timer = setTimeout(resolve, WRITE_DELAY_MS);
                        timer.unref?.();
                    });
                }
                this.write(cell, command);
                // A server that does not answer queries cannot say the command
                // ran; the block still gets its time and is broken afterwards.
                ran = await this.waitForRun(cell, RUN_WAIT_MS) !== false;
            }

            this.placedAt = { ...cell };
            if (this.timer) clearTimeout(this.timer);
            // Break only after the command has had its time to run. When the
            // output cannot be read, the block still gets its ttl and is then
            // broken, so the next placement has the cell free.
            const wait = ran ? Math.max(0, Number(ttlMs) || 0)
                : Math.max(Number(ttlMs) || 0, RUN_WAIT_MS);
            this.timer = setTimeout(() => {
                this.timer = null;
                this.dig(cell);
            }, wait);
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
