'use strict';

const { COLOR } = require('../style');

// Snake in the world, ported from HermitBot's SnakePlugin.
//
// A 16x16 board of black concrete is built under the player, centred on their
// feet, so the game is right below them instead of far in front. The board is
// one block thick at their feet level, so the pieces sit on top of it at their
// feet and are easy to see. Four
// diamond swords named Left, Right, Up and Down go into hotbar slots 6-9. Up is
// away from the player on their screen, Down is towards them, and Left and Right
// match the screen. The game reads the held item's name every tick (300 ms) to
// know which way the snake goes, and redraws only the cells that changed: head,
// tail, apple, air.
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
        // Near left corner of the board: the board is centred under the
        // player's feet. Its floor is at the player's feet level, so the ground
        // under them is not touched and removing the board later leaves no
        // hole: the player only steps up one block onto the board.
        this.corner = {
            x: spot.x - right[0] * (BOARD_SIZE / 2) - forward[0] * (BOARD_SIZE / 2),
            y: spot.y,
            z: spot.z - right[1] * (BOARD_SIZE / 2) - forward[1] * (BOARD_SIZE / 2)
        };
        this.over = false;
        this.length = 3;
        // The snake starts on the near row, in the middle, and goes away from
        // the player, so the player is not inside a piece when the game begins.
        this.headX = Math.floor(BOARD_SIZE / 2);
        this.headY = 0;
        this.appleX = this.headX;
        this.appleY = this.headY;
        while (this.appleX === this.headX && this.appleY === this.headY) {
            this.appleX = randomCell();
            this.appleY = randomCell();
        }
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
        for (const direction of ['Left', 'Right', 'Up', 'Down']) {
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

        // Up is away from the player on their screen, right is to their right.
        if (direction === 'UP') this.headY++;
        else if (direction === 'RIGHT') this.headX++;
        else if (direction === 'DOWN') this.headY--;
        else if (direction === 'LEFT') this.headX--;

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
            ctx.reply('The board is under your feet. Hold a sword in hotbar slot 6, 7, 8 or 9 '
                + 'to steer Left, Right, Up (away from you) or Down (towards you).');

            let direction = 'UP';
            while (!game.over) {
                const held = await playerdata.selectedItemName(ctx, ctx.self);
                if (held === 'Up') direction = 'UP';
                else if (held === 'Right') direction = 'RIGHT';
                else if (held === 'Down') direction = 'DOWN';
                else if (held === 'Left') direction = 'LEFT';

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
