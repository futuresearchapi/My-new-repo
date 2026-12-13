'use strict';

// Snake in the world, ported from HermitBot's SnakePlugin.
//
// A 16x16 board of black concrete is built on the ground four blocks in front
// of the player, in the direction they look. The board is one block thick, so
// the pieces sit on top of it and are easy to see. Four diamond swords named
// West, South, North and East go into hotbar slots 6-9. The game reads the held
// item's name every tick (300 ms) to know which way the snake goes, and redraws
// only the cells that changed: head, tail, apple, air.
//
// The player stays where they are: nothing is dug out, so a game cannot drop the
// player into a hole or bury the board under the ground.

const playerdata = require('../playerdata');

const BOARD_SIZE = 16;
const BOARD = 'black_concrete';
const APPLE = 'shroomlight';
const SNAKE_HEAD = 'lime_terracotta';
const SNAKE_TAIL = 'green_terracotta';
const AIR = 'air';
const TICK_MS = 300;
const GAP = 4;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const randomCell = () => Math.floor(Math.random() * BOARD_SIZE);

// The board is laid out in the player's view: `right` runs across the screen
// and `forward` runs away from the player. Cell 0,0 is the near left corner.
function axesFor(yaw) {
    const quadrant = Math.round((((Number(yaw) || 0) % 360) + 360) % 360 / 90) % 4;
    if (quadrant === 1) return { forward: [-1, 0], right: [0, -1] }; // west
    if (quadrant === 2) return { forward: [0, -1], right: [1, 0] };  // north
    if (quadrant === 3) return { forward: [1, 0], right: [0, 1] };   // east
    return { forward: [0, 1], right: [-1, 0] };                      // south
}

class Game {
    constructor(ctx, player, spot, yaw) {
        this.ctx = ctx;
        // The selector, not the name: a nick or a renamed profile breaks names.
        this.player = player;
        const { forward, right } = axesFor(yaw);
        this.forward = forward;
        this.right = right;
        // Near left corner of the board, one block above the player's feet.
        this.corner = {
            x: spot.x + forward[0] * GAP - right[0] * (BOARD_SIZE / 2),
            y: spot.y,
            z: spot.z + forward[1] * GAP - right[1] * (BOARD_SIZE / 2)
        };
        this.over = false;
        this.length = 3;
        this.appleX = randomCell();
        this.appleY = randomCell();
        this.headX = BOARD_SIZE / 2 - 1;
        this.headY = BOARD_SIZE / 2 - 1;
        this.previousPositions = [];
        this.firstTickHappened = false;
    }

    // World position of a cell: x is across the screen, y is away from the
    // player, and `lift` is 0 for the floor or 1 for the pieces.
    world(cellX, cellY, lift) {
        return {
            x: this.corner.x + this.right[0] * cellX + this.forward[0] * cellY,
            y: this.corner.y + lift,
            z: this.corner.z + this.right[1] * cellX + this.forward[1] * cellY
        };
    }

    buildBoard() {
        const a = this.world(0, 0, 0);
        const b = this.world(BOARD_SIZE - 1, BOARD_SIZE - 1, 0);
        this.ctx.run(`fill ${Math.min(a.x, b.x)} ${a.y} ${Math.min(a.z, b.z)} `
            + `${Math.max(a.x, b.x)} ${a.y} ${Math.max(a.z, b.z)} ${BOARD}`);

        let slot = 5;
        for (const direction of ['West', 'South', 'North', 'East']) {
            this.ctx.run(`minecraft:item replace entity ${this.player} container.${slot++} `
                + `with minecraft:diamond_sword[minecraft:item_name="${direction}"] 1`);
        }
    }

    destroyBoard() {
        const a = this.world(0, 0, 0);
        const b = this.world(BOARD_SIZE - 1, BOARD_SIZE - 1, 1);
        this.ctx.run(`fill ${Math.min(a.x, b.x)} ${Math.min(a.y, b.y)} ${Math.min(a.z, b.z)} `
            + `${Math.max(a.x, b.x)} ${Math.max(a.y, b.y)} ${Math.max(a.z, b.z)} air`);
    }

    // Every block that changed this tick, as [cellX, cellY, block] pieces.
    tick(direction) {
        const blocks = [];
        if (!this.firstTickHappened) {
            this.firstTickHappened = true;
            blocks.push([this.appleX, this.appleY, APPLE]);
            blocks.push([this.headX, this.headY, SNAKE_HEAD]);
            return blocks;
        }

        this.previousPositions.push([this.headX, this.headY]);
        blocks.push([this.headX, this.headY, SNAKE_TAIL]);

        // North is away from the player on their screen, east is to the right.
        if (direction === 'NORTH') this.headY++;
        else if (direction === 'EAST') this.headX++;
        else if (direction === 'SOUTH') this.headY--;
        else if (direction === 'WEST') this.headX--;

        blocks.push([this.headX, this.headY, SNAKE_HEAD]);

        if (this.headX < 0 || this.headY < 0 || this.headX >= BOARD_SIZE || this.headY >= BOARD_SIZE) {
            this.over = true;
        } else {
            for (const [x, y] of this.previousPositions) {
                if (this.headX === x && this.headY === y) {
                    this.over = true;
                    break;
                }
            }
        }

        if (!this.over && this.appleX === this.headX && this.appleY === this.headY) {
            this.appleX = randomCell();
            this.appleY = randomCell();
            this.length++;
            blocks.push([this.appleX, this.appleY, APPLE]);
        }

        while (this.previousPositions.length >= this.length) {
            const [x, y] = this.previousPositions.shift();
            blocks.push([x, y, AIR]);
        }

        return blocks;
    }
}

// One game per bot at a time: two running at once would fight over the player's
// hotbar and the board under them.
const running = new WeakSet();

module.exports = {
    name: 'snake',
    description: 'Play snake!',
    usage: 'snake',
    level: 'public',

    async execute(ctx) {
        if (running.has(ctx.bot)) return ctx.reply('A snake game is already running on this bot.');
        running.add(ctx.bot);

        let game = null;
        try {
            const spot = await playerdata.position(ctx, ctx.self);
            if (!spot) {
                running.delete(ctx.bot);
                return ctx.reply('Failed to get your position');
            }
            const look = await playerdata.rotation(ctx, ctx.self);

            game = new Game(ctx, ctx.self, spot, look?.yaw ?? 0);
            game.buildBoard();
            ctx.reply('The board is on the ground in front of you, 4 blocks away. '
                + 'Hold the sword in hotbar slot 6, 7, 8 or 9 to steer West, South, North or East.');

            let direction = 'EAST';
            while (!game.over) {
                const held = await playerdata.selectedItemName(ctx, ctx.self);
                if (held === 'North') direction = 'NORTH';
                else if (held === 'East') direction = 'EAST';
                else if (held === 'South') direction = 'SOUTH';
                else if (held === 'West') direction = 'WEST';

                for (const [x, y, block] of game.tick(direction)) {
                    const at = game.world(x, y, 1);
                    ctx.run(`setblock ${at.x} ${at.y} ${at.z} ${block}`);
                }

                await sleep(TICK_MS);
            }

            ctx.reply(`Game over! Your snake was ${game.length} blocks long.`);
            game.destroyBoard();
        } catch (error) {
            if (game) game.destroyBoard();
            throw error;
        } finally {
            running.delete(ctx.bot);
        }
    }
};
