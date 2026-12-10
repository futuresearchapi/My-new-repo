'use strict';

// Snake in the world, ported from HermitBot's SnakePlugin.
//
// A 16x16 board of black concrete is laid around the player, the player is put
// above its middle looking straight down, and four diamond swords named West,
// South, North and East go into hotbar slots 5-8. The game reads the held item's
// name every tick (300 ms) to know which way the snake goes, and redraws only
// the cells that changed: head, tail, apple, air.
//
// The board starts 16 blocks below the player and is 16x16, exactly as the
// reference builds it.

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

class Game {
    constructor(ctx, player, playerX, playerY, playerZ) {
        this.ctx = ctx;
        this.player = player;
        this.boardStart = { x: playerX - BOARD_SIZE / 2, y: playerY - 16, z: playerZ - BOARD_SIZE / 2 };
        this.over = false;
        this.length = 3;
        this.appleX = randomCell();
        this.appleY = randomCell();
        this.headX = BOARD_SIZE / 2;
        this.headY = BOARD_SIZE / 2;
        this.previousPositions = [];
        this.firstTickHappened = false;
    }

    at(x, z) {
        return `${this.boardStart.x + x} ${this.boardStart.y} ${this.boardStart.z + z}`;
    }

    buildBoard() {
        const s = this.boardStart;
        this.ctx.run(`fill ${s.x - 1} ${s.y - 1} ${s.z - 1} ${s.x + 1 + BOARD_SIZE} ${s.y} ${s.z + 1 + BOARD_SIZE} ${BOARD}`);
        this.ctx.run(`fill ${s.x} ${s.y} ${s.z} ${s.x + BOARD_SIZE} ${s.y} ${s.z + BOARD_SIZE} ${AIR}`);
        this.ctx.run(`minecraft:tp ${this.player} ${s.x + BOARD_SIZE / 2.0} ${s.y + 16} ${s.z + BOARD_SIZE / 2.0} 180 90`);

        let slot = 5;
        for (const direction of ['West', 'South', 'North', 'East']) {
            this.ctx.run(`minecraft:item replace entity ${this.player} container.${slot++} `
                + `with minecraft:diamond_sword[minecraft:item_name="${direction}"] 1`);
        }
    }

    destroyBoard() {
        const s = this.boardStart;
        this.ctx.run(`fill ${s.x - 1} ${s.y - 1} ${s.z - 1} ${s.x + 1 + BOARD_SIZE} ${s.y} ${s.z + 1 + BOARD_SIZE} air destroy`);
    }

    // Every block that changed this tick, as [x y z block] command pieces.
    tick(direction) {
        const blocks = [];
        if (!this.firstTickHappened) {
            this.firstTickHappened = true;
            blocks.push([this.appleX, 0, this.appleY, APPLE]);
            blocks.push([this.headX, 0, this.headY, SNAKE_HEAD]);
            return blocks;
        }

        this.previousPositions.push([this.headX, this.headY]);
        blocks.push([this.headX, 0, this.headY, SNAKE_TAIL]);

        if (direction === 'NORTH') this.headY--;
        else if (direction === 'EAST') this.headX++;
        else if (direction === 'SOUTH') this.headY++;
        else if (direction === 'WEST') this.headX--;

        blocks.push([this.headX, 0, this.headY, SNAKE_HEAD]);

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
            blocks.push([this.appleX, 0, this.appleY, APPLE]);
        }

        while (this.previousPositions.length >= this.length) {
            const [x, y] = this.previousPositions.shift();
            blocks.push([x, 0, y, AIR]);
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
            const spot = await playerdata.position(ctx, ctx.username);
            if (!spot) {
                running.delete(ctx.bot);
                return ctx.reply('Failed to get your position');
            }

            game = new Game(ctx, ctx.username, spot.x, spot.y, spot.z);
            game.buildBoard();

            let direction = 'EAST';
            while (!game.over) {
                const held = await playerdata.selectedItemName(ctx, ctx.username);
                if (held === 'North') direction = 'NORTH';
                else if (held === 'East') direction = 'EAST';
                else if (held === 'South') direction = 'SOUTH';
                else if (held === 'West') direction = 'WEST';

                for (const [x, y, z, block] of game.tick(direction)) {
                    ctx.run(`setblock ${game.boardStart.x + x} ${game.boardStart.y + y} ${game.boardStart.z + z} ${block}`);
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
