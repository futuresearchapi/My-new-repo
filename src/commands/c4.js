'use strict';

// Connect Four against the bot. `connect4` starts a game, `connect4 <1-7>`
// drops your piece in that column, and the bot answers. Column numbers under
// the board are clickable. `connect4 stop` clears the board.

const games = new WeakMap();
const COLS = 7;
const ROWS = 6;

function playerKey(ctx) {
    return String(ctx.uuid || ctx.username || '').toLowerCase();
}

function emptyBoard() {
    return Array.from({ length: COLS }, () => Array(ROWS).fill(null));
}

function drop(board, col, piece) {
    for (let row = 0; row < ROWS; row++) {
        if (!board[col][row]) {
            board[col][row] = piece;
            return row;
        }
    }
    return -1;
}

function checkWin(board, piece) {
    const at = (col, row) => (col >= 0 && col < COLS && row >= 0 && row < ROWS ? board[col][row] : null);
    const directions = [[1, 0], [0, 1], [1, 1], [1, -1]];
    for (let col = 0; col < COLS; col++) {
        for (let row = 0; row < ROWS; row++) {
            if (board[col][row] !== piece) continue;
            for (const [dx, dy] of directions) {
                let count = 1;
                for (let step = 1; step < 4; step++) {
                    if (at(col + dx * step, row + dy * step) !== piece) break;
                    count++;
                }
                if (count >= 4) return true;
            }
        }
    }
    return false;
}

function full(board) {
    return board.every(column => column[ROWS - 1]);
}

// A copy of the board after a drop, or null when the column is full.
function after(board, col, piece) {
    const next = board.map(column => column.slice());
    return drop(next, col, piece) < 0 ? null : next;
}

function botColumn(board) {
    const order = [3, 2, 4, 1, 5, 0, 6];
    for (const piece of ['O', 'X']) {
        for (const col of order) {
            const next = after(board, col, piece);
            if (next && checkWin(next, piece)) return col;
        }
    }
    const open = order.filter(col => !board[col][ROWS - 1]);
    return open.length ? open[0] : -1;
}

function boardParts(ctx, board) {
    const prefix = ctx.prefix || '';
    const parts = [{ text: 'Connect Four\n', color: 'gold' }];
    for (let row = ROWS - 1; row >= 0; row--) {
        for (let col = 0; col < COLS; col++) {
            const cell = board[col][row];
            if (cell === 'X') parts.push({ text: '●', color: 'red' });
            else if (cell === 'O') parts.push({ text: '●', color: 'yellow' });
            else parts.push({ text: '·', color: 'dark_gray' });
            parts.push({ text: ' ' });
        }
        parts.push({ text: '\n' });
    }
    for (let col = 0; col < COLS; col++) {
        parts.push({
            text: String(col + 1),
            color: 'aqua',
            click: { action: 'suggest_command', value: `${prefix}connect4 ${col + 1}` },
            hover: { text: `Drop your piece in column ${col + 1}` }
        });
        parts.push({ text: ' ' });
    }
    return parts;
}

module.exports = {
    name: 'connect4',
    aliases: ['c4'],
    description: 'Play Connect Four against the bot',
    usage: 'connect4 [start|stop|<1-7>]',
    level: 'public',

    async execute(ctx) {
        const arg = String(ctx.args[0] || '').trim().toLowerCase();
        const bot = ctx.bot || {};
        const key = playerKey(ctx);

        if (arg === 'stop') {
            games.delete(bot);
            return ctx.reply('Connect Four stopped.');
        }

        let game = games.get(bot);
        if (!game || arg === 'start' || arg === 'new') {
            game = { board: emptyBoard(), player: key };
            games.set(bot, game);
            if (!arg || arg === 'start' || arg === 'new') {
                return ctx.reply([
                    ...boardParts(ctx, game.board),
                    { text: '\nYou are the red pieces. Pick a column with the buttons or run connect4 <1-7>.', color: 'gray' }
                ]);
            }
        }

        const col = Number.parseInt(arg, 10);
        if (!Number.isInteger(col) || col < 1 || col > COLS) {
            return (typeof ctx.help === 'function' ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`));
        }
        if (game.player && game.player !== key) {
            return ctx.reply('Another player has a Connect Four game running. Run connect4 start to replace it.');
        }

        const board = game.board.map(column => column.slice());
        if (drop(board, col - 1, 'X') < 0) return ctx.reply('That column is full.');

        let result = null;
        if (checkWin(board, 'X')) result = 'X';
        else if (full(board)) result = 'draw';
        else {
            const reply = botColumn(board);
            if (reply >= 0) drop(board, reply, 'O');
            if (checkWin(board, 'O')) result = 'O';
            else if (full(board)) result = 'draw';
        }

        if (result) games.delete(bot);
        else games.set(bot, { ...game, board });

        const parts = boardParts(ctx, board);
        if (result === 'X') parts.push({ text: '\nYou win!', color: 'green', bold: true });
        else if (result === 'O') parts.push({ text: '\nThe bot wins.', color: 'red', bold: true });
        else if (result === 'draw') parts.push({ text: "\nIt's a draw.", color: 'yellow', bold: true });
        return ctx.reply(parts);
    }
};
