'use strict';

// The bot's own command block, one of two ways.
//
// `minicore.method` is `fill` - the old way - or `place`, the default. Fill
// puts a small cube down with one `/fill`: `miniSize` blocks on a side, two by
// default, standing above the bot's head, named green, nothing taken out of the
// inventory. Place puts a single block from the bot's hand on the ground beside
// it, from the hotbar slot in `minicore.hotbarSlot`, and writes the refill
// command straight into it.
//
// Either way there is exactly one job: somewhere to run the `/fill` that
// rebuilds the main area when no core block is left to run it. Commands
// themselves never go into the mini core; they are written straight into the
// main core with `update_command_block`, which the server accepts whatever the
// distance to the block.
//
// A placed block is an impulse block with `auto` set: the command written into
// it runs once, and the command stays in the block afterwards. Break it and put
// it back and the same fill runs again - re-arming the core is one block, no
// command line. In fill mode every command is a single `update_command_block`
// into one of the cube's cells, exactly how the main core's own blocks are
// written, and a command is taken back out after its ticks.
//
// A cell only counts once the server has shown a command block there - the block
// update that comes with the fill or the placement, or the answer to a block
// query. Until then the cube is only planned, and nothing is written into it, so
// a server that drops the fill cannot swallow commands silently. A cell that
// turns to air, or to anything that is not a command block, is gone and the
// mini core is put back.
//
// The mini core stays where it was built, like the main core does; it is filled
// again there when blocks go missing, and only moved once the bot is further
// away than MOVE_LIMIT. Nothing is dug up in fill mode: a fill puts it down and
// a fill takes it away. A placed block is dug and put back, because it was put
// there by hand.

const { OneShot } = require('./commandblock');

const BLOCK = 'repeating_command_block';
const ONESHOT_REMOVE_MS = 200;  // a one-shot block stands this long after it runs
const SIDE = 2;                 // blocks on a side: 2 x 2 x 2, enough to hold a refill
const MAX_SIDE = 16;            // a cube this big is 4096 blocks; anything wider is a mistake
const MOVE_LIMIT = 64;          // the cube is only rebuilt once the bot is this far
const MINI_RETRY_MS = 60000;    // a cube that did not land is not asked for again for a while
const MINI_FILL_MS = 2000;      // one fill on its way at a time
// A fill is all or nothing. The block updates that put the cube down can carry
// state ids from another protocol version when a proxy sits in front of the
// server, so for a moment after a fill a block at one of its cells is the cube
// whatever number the server gave it.
const MINI_CONFIRM_MS = 15000;
const STEP_MS = 120;            // gap between the commands of one operation
const PLACE_AFTER_BREAK_MS = 90; // a block cannot go into a cell that still holds one
const COMMAND_TTL_MS = 500;     // how long a written command keeps running before it is emptied
const AIR = 0;                  // air's block state number in every version

const tellraw = require('./minecraft/tellraw');

function cellKey(cell) {
    return `${Math.floor(cell.x)}:${Math.floor(cell.y)}:${Math.floor(cell.z)}`;
}

// Like a positive number, but zero is a real value: it keeps the commands in
// the blocks instead of emptying them.
function ttl(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function sameCell(a, b) {
    if (!a || !b) return false;
    return Math.floor(a.x) === Math.floor(b.x)
        && Math.floor(a.y) === Math.floor(b.y)
        && Math.floor(a.z) === Math.floor(b.z);
}

// A block change packet carries the new block state as a number on every version
// this handles; air is 0.
function blockState(packet) {
    const state = packet?.type ?? packet?.state ?? packet?.blockId;
    if (state === 'minecraft:air' || state === 'air') return AIR;
    const number = Number(state);
    return Number.isFinite(number) ? number : null;
}

// update_command_block carries the block's own mode.
function blockMode(block) {
    if (/chain_command_block$/.test(block)) return 0;
    if (/repeating_command_block$/.test(block)) return 1;
    return 2;
}

class MiniCore {
    constructor({ bot, logger, data = null, config = {} }) {
        this.bot = bot;
        this.log = logger;
        this.data = data;
        this.block = String(config.block || BLOCK);
        // `method` decides how the mini core gets its one place to run from:
        // `fill` puts a cube down with a command, `place` puts a single block
        // from the bot's hand. Fill is the old behaviour and stays available.
        const methodWanted = String(config.method || '').toLowerCase();
        this.method = methodWanted === 'fill' ? 'fill'
            : (methodWanted === 'oneshot' || methodWanted === 'one-shot') ? 'oneshot'
            : 'place';
        this.hotbarSlot = Math.min(Math.max(Math.floor(Number(config.hotbarSlot)) || 0, 0), 8);
        // A placed block is an impulse block: it runs its command once and stays
        // there with the command in it, so breaking and placing it again runs the
        // same fill a second time. The filled cube is repeating, as before.
        this.mode = this.method === 'fill' ? blockMode(this.block) : 2;
        this.placeSequence = 1;
        this.placedAt = null;
        // Place mode: a command waiting for its block to appear. The server shows
        // a block after the placement, and the command goes in the moment it does.
        this.queued = null;
        // The cube's own name, as a raw SNBT component: it is written into the fill,
        // so every block of the cube is named the same way.
        this.name = config.name ? String(config.name) : null;
        // A cube on a side, so the mini core is size x size x size: `miniSize`
        // directly, or the cube root of the old `itemCount` for a config that
        // still asks for a number of blocks.
        const count = Math.floor(Number(config.itemCount));
        const wanted = Math.floor(Number(config.miniSize))
            || (Number.isFinite(count) && count > 0 ? Math.round(Math.cbrt(count)) : SIDE);
        this.side = this.method === 'fill' ? Math.min(Math.max(wanted, 1), MAX_SIDE) : 1;
        this.count = this.method === 'fill' ? this.side ** 3 : 1;
        this.stepMs = Number(config.stepMs) > 0 ? Number(config.stepMs) : STEP_MS;
        // A repeating command block keeps running what it holds every tick, so a
        // command is taken back out once it has had its ticks. Zero keeps the
        // commands running, for a cube that is meant to refill on its own.
        this.commandTtlMs = ttl(config.commandTtlMs, COMMAND_TTL_MS);
        // `oneshot` only: how long the block stands after its command has run,
        // and the helper that gives it and breaks it. The block is put in the
        // inventory by packet, so nothing has to be there before the first
        // refill.
        this.removeMs = Number(config.removeMs) >= 0 ? Number(config.removeMs) : ONESHOT_REMOVE_MS;
        this.oneShot = this.method === 'oneshot'
            ? new OneShot({ bot, logger, slot: this.hotbarSlot, ttlMs: this.removeMs })
            : null;
        // `oneshot`: the block was broken by us after it ran, so nothing is
        // missing until the world says something is. Damage clears it again and
        // the next refill places a fresh block.
        this.spent = false;
        // Cells whose removal was our own doing (the oneshot block running and
        // being broken again), so the air update that follows is not damage.
        this.ownRemovals = new Set();
        this.clearTimers = new Map();
        // The cells the server has shown a command block in, by cell.
        this.slots = new Map();
        this.turn = 0;            // which cell the next command goes to
        // Where the cube is: the corner it was built from and its cells.
        this.box = null;
        this.boxKey = null;
        this.flushedAt = 0;       // when the fill for this cube was last sent
        this.retryUntil = 0;      // a fill that did not land is not repeated before this
        this.broken = false;
        this.destroyed = false;
    }

    // Any cell of the cube the server has shown is up.
    get standing() {
        for (const slot of this.slots.values()) {
            if (slot.confirmed) return true;
        }
        return false;
    }

    // Cells that are standing and not still running a command: a command can go
    // into one of these without waiting.
    get ready() {
        const now = Date.now();
        let free = 0;
        for (const slot of this.slots.values()) {
            if (slot.confirmed && !(slot.busyUntil > now)) free += 1;
        }
        return free;
    }

    get usable() {
        if (this.broken) return false;
        if (Date.now() < this.retryUntil) return false;
        return Boolean(this.bot) && typeof this.bot.write === 'function';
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

    // The cube sits over the bot's head, so filling it never puts a block where
    // the bot stands: size x size x size, one level above its head. The placed
    // method is one block on the ground beside the bot instead: it is put down
    // against the block under it, which is the only face that is always there.
    boxFor(at) {
        if (this.method !== 'fill') {
            const cell = { x: at.x + 1, y: at.y, z: at.z };
            return { min: { ...cell }, max: { ...cell }, cells: [{ ...cell }] };
        }

        const side = this.side;
        const low = at.y + 2;
        const min = {
            x: at.x - Math.floor(side / 2),
            y: low,
            z: at.z - Math.floor(side / 2)
        };
        const max = { x: min.x + side - 1, y: low + side - 1, z: min.z + side - 1 };
        const cells = [];
        for (let y = min.y; y <= max.y; y++) {
            for (let x = min.x; x <= max.x; x++) {
                for (let z = min.z; z <= max.z; z++) cells.push({ x, y, z });
            }
        }
        return { min, max, cells };
    }

    // The cube currently planned or built, worked out from where the bot stands.
    current() {
        const at = this.feet();
        if (!at) return this.box;
        const key = `${at.x}:${at.y}:${at.z}`;
        if (this.box && this.boxKey === key) return this.box;
        if (this.box && !this.moved(at)) return this.box;
        if (this.box) this.forget();
        this.box = this.boxFor(at);
        this.boxKey = key;
        return this.box;
    }

    // Cells the cube has that the server has shown a command block in.
    cells() {
        return [...this.slots.values()].filter(slot => slot.confirmed).map(slot => ({ ...slot.cell }));
    }

    // Cells worth asking the server about: the ones standing, and while a fill is
    // still unanswered, the ones it was meant to put down.
    watchCells() {
        const confirmed = this.cells();
        if (confirmed.length) return confirmed;
        const box = this.current();
        if (!box) return [];
        if (!this.flushedAt || Date.now() - this.flushedAt > MINI_RETRY_MS) return [];
        return box.cells.map(cell => ({ ...cell }));
    }

    inBox(cell) {
        const box = this.current();
        if (!box || !cell) return false;
        const x = Math.floor(cell.x), y = Math.floor(cell.y), z = Math.floor(cell.z);
        return x >= box.min.x && x <= box.max.x
            && y >= box.min.y && y <= box.max.y
            && z >= box.min.z && z <= box.max.z;
    }

    moved(at) {
        if (!this.box) return true;
        const centre = {
            x: (this.box.min.x + this.box.max.x) / 2,
            y: (this.box.min.y + this.box.max.y) / 2,
            z: (this.box.min.z + this.box.max.z) / 2
        };
        return Math.hypot(at.x - centre.x, at.y - centre.y, at.z - centre.z) > MOVE_LIMIT;
    }

    // The cell a placed block lives in: the one the server has shown, or the one
    // the last placement was aimed at.
    placedCell() {
        const shown = this.cells();
        if (shown.length) return shown[0];
        if (this.placedAt) return { ...this.placedAt };
        return this.current()?.cells?.[0] || null;
    }

    // Place mode: one block from the bot's hand, on the ground beside it. The
    // item in the configured hotbar slot is the block; nothing is taken from
    // another slot and nothing is crafted. The block comes with the command
    // written into it a moment later, so it is a working command block as soon
    // as the server confirms it.
    //
    // A block that is already standing is broken and put back - that is the
    // re-arm, and it runs the fill in the block again. The placement waits a
    // moment for the break to land, because a block cannot be placed into a cell
    // that still holds one.
    place() {
        if (this.method === 'fill' || !this.usable) return false;
        // `oneshot`: the block comes from the server, not from a slot the bot
        // filled, so the cell can be chosen freely. Each attempt takes the next
        // one, because a spot beside the bot is not always one a block fits.
        if (this.method === 'oneshot') this.rotate();
        const box = this.current();
        if (!box) return false;
        const cell = box.cells[0];
        if (this.standing) {
            const target = this.placedAt && sameCell(this.placedAt, cell) ? this.placedAt : cell;
            if (!this.dig(target)) return false;
            const timer = setTimeout(() => this.placeAt(cell), PLACE_AFTER_BREAK_MS);
            timer.unref?.();
            return true;
        }
        // Put down and not shown yet: the placement is on its way, not a reason
        // to place a second block somewhere else.
        if (this.placedAt) return true;
        return this.placeAt(cell);
    }

    // The next cell beside the bot, as the one the block goes into.
    rotate() {
        const cells = this.oneShot?.candidates?.() || [];
        if (!cells.length) return false;
        const cell = cells[this.turn++ % cells.length];
        this.box = { min: { ...cell }, max: { ...cell }, cells: [{ ...cell }] };
        const at = this.feet();
        this.boxKey = at ? `${at.x}:${at.y}:${at.z}` : this.boxKey;
        return true;
    }

    placeAt(cell) {
        // `oneshot`: the block is not in the inventory - the creative slot packet
        // puts it there first, with the command it is about to run and `auto`
        // set. A server that will not take that packet leaves nothing to place,
        // and the core falls back to chat.
        if (this.method === 'oneshot' && !this.giveItem()) return false;
        const support = { x: cell.x, y: cell.y - 1, z: cell.z };
        this.bot.write('held_item_slot', { slotId: this.hotbarSlot });
        const sent = this.bot.write('block_place', {
            hand: 0,
            location: support,
            // The top face: the block lands in the cell above the support.
            direction: 1,
            cursorX: 0.5,
            cursorY: 1,
            cursorZ: 0.5,
            insideBlock: false,
            worldBorderHit: false,
            sequence: this.placeSequence++
        });
        if (sent === false) return false;
        this.placedAt = { ...cell };
        this.flushedAt = Date.now();
        // `oneshot`: the command is written once the block appears, but the server
        // does not always send that block update (a proxy, an unwatched chunk, a
        // teleport that moved the bot away). Fall back to writing it after a
        // short delay so the block is not left empty.
        if (this.method === 'oneshot') {
            const target = { ...cell };
            const timer = setTimeout(() => {
                if (this.method !== 'oneshot' || !this.queued) return;
                if (this.writeAll(target, this.queued, null, { keep: true })) this.queued = null;
            }, 200);
            timer.unref?.();
        }
        return true;
    }

    // Puts the command block in the hotbar slot by packet. The command that is
    // already waiting for the block goes into the item, so the block runs it as
    // it is placed; anything written later replaces it.
    giveItem(command = null) {
        if (!this.oneShot) return false;
        const text = command ?? this.queued?.[0] ?? '';
        const given = this.oneShot.give(text);
        if (!given) {
            this.log?.debug?.('the creative slot packet was not taken; there is no block to place');
        }
        return given;
    }

    // Breaks the placed block so that placing it again runs its command a second
    // time. Creative does not use the item up; in survival the drop would have to
    // be picked up, which the bot does not do.
    dig(cell) {
        const target = cell || this.placedAt || this.current()?.cells?.[0];
        if (!target) return false;

        const first = this.bot.write('block_dig', {
            status: 0,
            location: target,
            face: 1,
            sequence: this.placeSequence++
        });
        if (first === false) return false;
        this.bot.write('block_dig', {
            status: 1,
            location: target,
            face: 1,
            sequence: this.placeSequence++
        });
        this.slots.clear();
        this.placedAt = null;
        return true;
    }

    // The whole cube in one command. The core runs it through a block that is
    // still standing, or as chat; either way one command puts the mini core down.
    // `force` hands the command out even when no cell of the cube answered - the
    // case a fill that went into a block that was not there leaves behind - and
    // skips the rate limit, because the caller is about to send it another way.
    fillCommand({ force = false } = {}) {
        if (this.method === 'place' || this.method === 'oneshot') return null;
        if (!force && !this.usable) return null;
        const at = this.feet();
        if (!at) return null;

        const box = this.current();
        if (!box) return null;
        // Every cell already shown standing: there is nothing to fill, and a
        // fill that is still on its way is not sent twice.
        if (!force && this.slots.size >= this.count && this.standing) return null;
        if (!force && this.flushedAt && Date.now() - this.flushedAt < MINI_FILL_MS) return null;

        this.flushedAt = Date.now();
        return `fill ${box.min.x} ${box.min.y} ${box.min.z} ` +
            `${box.max.x} ${box.max.y} ${box.max.z} ${this.blockSpec()}`;
    }

    // A fill that has not been answered yet. Its block updates are the cube even
    // when the state ids belong to another protocol version.
    fillPending() {
        return Boolean(this.flushedAt) && Date.now() - this.flushedAt <= MINI_CONFIRM_MS;
    }

    // The block as the fill writes it, with the name the cube is given. NBT text
    // components changed in 1.21.5: a name used to be a JSON string wrapped in
    // quotes, and is now the component written inline.
    blockSpec() {
        if (!this.name) return this.block;
        if (!tellraw.isModern(this.bot?.client?.version)) {
            return `${this.block}{CustomName:'${this.name.replace(/'/g, "\\'")}'}`;
        }

        let component = this.name;
        try {
            component = JSON.parse(this.name);
        } catch {
            // Already SNBT; use it as written.
            return `${this.block}{CustomName:${this.name}}`;
        }
        return `${this.block}{CustomName:${tellraw.snbt(component)}}`;
    }

    // The cube is not all there: a fill has not been answered at all, or cells of
    // it are gone. A cube with a hole in it is filled again where it stands, so a
    // few broken blocks are enough - the whole of it does not have to be gone.
    needsFill() {
        if (!this.usable) return false;
        // A one-shot block that ran and was broken is not damage: there is
        // nothing to fill until the world reports something missing.
        if (this.method === 'oneshot' && this.spent) return false;
        if (!this.standing) return true;
        return this.slots.size < this.count;
    }

    // Cells of the cube the server has not shown a command block in.
    missingCells() {
        const box = this.current();
        if (!box) return [];
        return box.cells.filter(cell => !this.slots.get(cellKey(cell))?.confirmed);
    }

    // The fill did not land: the cube is not asked for again for a while, and the
    // core falls back to a block of its own or to chat.
    refused() {
        this.clearPendingCommands();
        this.retryUntil = Date.now() + MINI_RETRY_MS;
        this.box = null;
        this.boxKey = null;
        this.slots.clear();
        return true;
    }

    // A fill that was lost has been asked for another way, so the cube is worth
    // trusting again at once: the refusal only exists to stop a loop of block
    // writes, not to keep the cube off for a minute after a chat fill.
    recover() {
        this.retryUntil = 0;
        return true;
    }

    // The cube moved: the old cells are not watched any more. Nothing is dug up.
    forget() {
        if (this.box && this.slots.size) {
            this.log?.debug?.('the mini core is left behind and built again where the bot stands now');
        }
        this.clearPendingCommands();
        this.slots.clear();
        this.box = null;
        this.boxKey = null;
        this.turn = 0;
        this.queued = null;
        this.spent = false;
        // Nothing has been filled for the place the bot stands in now.
        this.flushedAt = 0;
    }

    // The server has shown a command block at this cell.
    confirm(cell) {
        if (!this.inBox(cell)) return false;
        const key = cellKey(cell);
        const slot = this.slots.get(key);
        if (slot) {
            slot.confirmed = true;
            slot.cell = { x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) };
            this.flushQueued(slot);
            this.filled();
            return true;
        }
        const added = {
            cell: { x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) },
            confirmed: true,
            busyUntil: 0
        };
        this.slots.set(key, added);
        this.flushQueued(added);
        this.filled();
        return true;
    }

    // The whole cube has answered: no fill is waiting any more.
    filled() {
        if (this.slots.size < this.count) return false;
        this.flushedAt = 0;
        return true;
    }

    // Place mode: the block is there, so the command that was waiting for it goes
    // in and runs. It stays in the block, so breaking and putting the block back
    // runs the same fill a second time.
    flushQueued(slot) {
        if (!this.queued || (this.method !== 'place' && this.method !== 'oneshot') || !slot?.confirmed) return false;
        const [first, ...rest] = this.queued;
        this.queued = null;
        if (!first) return false;
        if (!this.write(slot.cell, first)) return false;
        rest.forEach((command, index) => {
            const timer = setTimeout(() => this.write(slot.cell, command), this.stepMs * (index + 1));
            timer.unref?.();
        });
        slot.busyUntil = Date.now() + this.stepMs * rest.length;
        if (this.method === 'oneshot') this.scheduleRemove(slot.cell);
        return true;
    }

    // A fill puts the whole cube down at once, so one cell answering as a command
    // block is the answer for all of them.
    confirmAll() {
        const box = this.current();
        if (!box) return 0;
        for (const cell of box.cells) this.confirm(cell);
        return box.cells.length;
    }

    // A cell of the cube that is no longer a command block is gone, and a cell
    // that is gone runs nothing: its slot is dropped, so the next fill puts the
    // cube back instead of a command being written into air. A deletion that
    // sends no block update at all (a WorldEdit fill, a /setblock from the
    // console) is only ever noticed this way.
    gone(cell) {
        const key = cellKey(cell);
        const slot = this.slots.get(key);
        if (!slot) return false;
        // Real damage: a one-shot core is wanted again.
        this.spent = false;
        const pending = this.clearTimers.get(key);
        if (pending) clearTimeout(pending);
        this.clearTimers.delete(key);
        this.slots.delete(key);
        return true;
    }

    // The whole cube at once: a deletion that sends nothing is a bulk edit, and a
    // bulk edit takes every block of the mini core with it.
    goneAll() {
        const count = this.slots.size;
        if (!count) return 0;
        this.spent = false;
        this.clearPendingCommands();
        this.slots.clear();
        return count;
    }

    // A block update only says the state number. The bot's own blocks are command
    // blocks on every version, so a state that names anything else is not one of
    // them.
    isOwnState(state) {
        if (state === null || state === undefined) return false;
        if (state === AIR) return false;
        const byState = this.mcd()?.blocksByStateId?.[state];
        if (!byState) return true; // no palette for this version: trust the number
        return String(byState.name || '').includes('command_block');
    }

    mcd() {
        if (this.data === null) {
            try {
                // eslint-disable-next-line global-require
                this.data = require('minecraft-data')(this.bot?.client?.version || this.bot?.version);
            } catch {
                this.data = false;
            }
        }
        return this.data || null;
    }

    // A block update at one of the cube's cells is the server's answer about it:
    // a command block means the fill landed there, and anything else means that
    // block is not there any more. While a fill is still waiting, the position is
    // trusted as well as the state: a proxy can hand the client state ids from
    // another protocol version, where the same number names an unrelated block.
    noteBlockChange(packet) {
        const location = packet?.location;
        if (!location) return false;
        const state = blockState(packet);
        if (state === null) return false;
        const key = cellKey(location);
        const slot = this.slots.get(key);
        const pending = this.fillPending();

        if (slot) {
            if (state === AIR) {
                // Our own removal of a oneshot block is not damage: the block ran
                // and was broken on purpose, and the air that follows is expected.
                if (this.ownRemovals.has(key)) {
                    this.ownRemovals.delete(key);
                    this.slots.delete(key);
                    return false;
                }
                this.slots.delete(key);
                this.spent = false;
                return true;
            }
            if (this.isOwnState(state) || pending) {
                slot.confirmed = true;
                this.filled();
                return false;
            }
            this.slots.delete(key);
            return true;
        }

        // Air at a cell the cube was never shown is not the fill: it is the
        // place the fill was meant to go, still empty.
        if (state === AIR) return false;

        if (this.inBox(location) && (this.isOwnState(state) || pending)) {
            this.confirm(location);
            return false;
        }
        return false;
    }

    // Keeps a cell out of the rotation for a moment: it holds a command that has
    // to run before anything is written over it.
    busy(cell, ms = 500) {
        const slot = this.slots.get(cellKey(cell));
        if (!slot) return false;
        slot.busyUntil = Math.max(slot.busyUntil || 0, Date.now() + ms);
        return true;
    }

    // Writes commands into the mini core, one of its blocks at a time, taken in
    // turn: a block that is still running the command before is passed over, so
    // back-to-back commands are spread over the whole cube. Returns the cell the
    // commands were written to, or null when no cell of the cube is standing.
    run(...commands) {
        const list = commands
            .flat()
            .map(command => String(command || '').trim())
            .filter(Boolean);
        if (!list.length) return null;
        if (!this.usable) return null;
        if (typeof this.bot.write !== 'function') return null;
        // One placed block, no rotation: the command goes into it, or waits for
        // the block to show up when it was just put down.
        if (this.method === 'place' || this.method === 'oneshot') return this.runPlaced(list);

        const cells = this.cells();
        if (!cells.length) return null;
        const now = Date.now();

        for (let step = 0; step < cells.length; step++) {
            const index = (this.turn + step) % cells.length;
            const key = cellKey(cells[index]);
            const slot = this.slots.get(key);
            if (!slot || !slot.confirmed) continue;
            if (slot.busyUntil > now) continue;

            this.turn = (index + 1) % cells.length;
            if (!this.writeAll(slot.cell, list, slot)) return null;
            return slot.cell;
        }

        // Every cell is still running something: the command takes the one that is
        // free first, so a burst is not one block wide.
        let soonest = null;
        for (const slot of this.slots.values()) {
            if (!slot.confirmed) continue;
            if (!soonest || slot.busyUntil < soonest.busyUntil) soonest = slot;
        }
        if (!soonest || !this.writeAll(soonest.cell, list, soonest)) return null;
        return soonest.cell;
    }

    // The command for the placed block. Written straight in once the server has
    // shown the block; before that it waits, and confirm() runs it. Nothing is
    // ever cleared out of a placed block: the fill that lives in it is what a
    // break and place runs again.
    runPlaced(list) {
        const cell = this.placedCell();
        if (!cell) return null;
        const slot = this.slots.get(cellKey(cell));
        if (!slot?.confirmed) {
            this.queued = list;
            this.placedAt = { ...cell };
            return cell;
        }
        if (slot.busyUntil > Date.now()) {
            this.queued = list;
            return cell;
        }
        return this.writeAll(cell, list, slot, { keep: true }) ? cell : null;
    }

    // Writes the commands of one operation into the block, one step at a time, so
    // a `setblock air` and the `setblock` that follows it never land in the same
    // tick. Once the last one has had its ticks the command is taken back out:
    // a repeating block would otherwise keep running it forever. A placed block
    // is left holding its command instead - that is what re-arms it.
    writeAll(cell, commands, slot = null, { keep = false } = {}) {
        const list = [...commands];
        if (!list.length) return true;
        if (!this.write(cell, list.shift())) return false;
        const steps = list.length;
        list.forEach((command, index) => {
            const timer = setTimeout(() => this.write(cell, command), this.stepMs * (index + 1));
            timer.unref?.();
        });
        if (slot) {
            slot.busyUntil = Date.now() + this.stepMs * steps;
        }
        if (!keep) this.scheduleClear(cell, this.stepMs * steps);
        // The command is in the block and the block has run it: a one-shot block
        // has done its job and is broken again.
        if (this.method === 'oneshot') this.scheduleRemove(cell);
        return true;
    }

    // `oneshot`: the block is dug up again once it has run, so nothing of the
    // bot's is left standing between refills. `spent` keeps the next watchdog
    // pass from calling the gap damage and placing a new block on a loop.
    scheduleRemove(cell) {
        if (this.method !== 'oneshot' || !cell) return null;
        const key = cellKey(cell);
        const pending = this.clearTimers.get(key);
        if (pending) clearTimeout(pending);

        const target = { x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) };
        const timer = setTimeout(() => {
            this.clearTimers.delete(key);
            if (!this.usable) return;
            // Mark this removal as our own before digging, so the air update
            // that follows is not mistaken for damage.
            this.ownRemovals.add(key);
            this.bot.write?.('block_dig', { status: 0, location: target, face: 1, sequence: this.placeSequence++ });
            this.bot.write?.('block_dig', { status: 1, location: target, face: 1, sequence: this.placeSequence++ });
            this.slots.delete(key);
            if (this.placedAt && sameCell(this.placedAt, target)) this.placedAt = null;
            this.spent = true;
            // Drop the own-removal marker after a while in case no block update
            // ever arrives for the cell.
            const cleanup = setTimeout(() => this.ownRemovals.delete(key), 2000);
            cleanup.unref?.();
        }, Math.max(0, this.removeMs));
        timer.unref?.();
        this.clearTimers.set(key, timer);
        return timer;
    }

    // Empties the command again once it has run for its ticks.
    scheduleClear(cell, afterMs = 0) {
        if (!this.commandTtlMs || !cell) return null;
        const key = cellKey(cell);
        const pending = this.clearTimers.get(key);
        if (pending) clearTimeout(pending);

        const timer = setTimeout(() => {
            this.clearTimers.delete(key);
            if (!this.usable) return;
            this.write(cell, '');
        }, Math.max(0, Number(afterMs) || 0) + this.commandTtlMs);
        timer.unref?.();
        this.clearTimers.set(key, timer);
        return timer;
    }

    clearPendingCommands() {
        for (const timer of this.clearTimers.values()) clearTimeout(timer);
        this.clearTimers.clear();
    }

    // Writes one command into the block: the same packet the core uses for its
    // own blocks, with `auto` so the block runs it without redstone.
    write(cell, command) {
        const sent = this.bot.write('update_command_block', {
            location: cell,
            command: String(command || '').replace(/^\//, '').slice(0, 32000),
            mode: this.mode,
            flags: 0b101
        });
        return sent !== false;
    }

    // The cube goes away in one fill of air, through a block that is still
    // standing or, with none left, as chat. Nothing is dug up: a fill put it
    // there and a fill takes it away. A placed block is broken instead, because
    // it was put there by hand.
    clear() {
        if (this.method !== 'fill') {
            const cell = this.placedAt || this.current()?.cells?.[0] || null;
            const dug = cell ? this.dig(cell) : false;
            this.forget();
            return dug;
        }

        const box = this.current();
        if (!box) return false;
        const command = `fill ${box.min.x} ${box.min.y} ${box.min.z} ` +
            `${box.max.x} ${box.max.y} ${box.max.z} minecraft:air`;
        const written = this.run(command);
        if (!written) this.bot?.core?.chatRun?.(command);
        this.forget();
        return Boolean(written) || typeof this.bot?.core?.chatRun === 'function';
    }

    destroy() {
        this.destroyed = true;
        this.oneShot?.destroy?.();
        this.clearPendingCommands();
        this.slots.clear();
        this.box = null;
        this.boxKey = null;
        this.turn = 0;
        this.queued = null;
        this.flushedAt = 0;
        this.retryUntil = 0;
    }
}

module.exports = { MiniCore, blockMode, BLOCK, SIDE, MOVE_LIMIT, MINI_RETRY_MS };
