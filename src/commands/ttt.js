'use strict';

// Tic-tac-toe against the bot. `ttt` starts a game (you are X), `ttt <1-9>`
// places your piece, and the bot answers with O. Empty cells are clickable in
// chat, so a player can play with only the mouse. `ttt stop` clears the board.

const games = new WeakMap();
const WINS = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8],
    [0, 3, 6], [1, 4, 7], [2, 5, 8],
    [0, 4, 8], [2, 4, 6]
];

function playerKey(ctx) {
    return String(ctx.uuid || ctx.username || '').toLowerCase();
}

function winner(board) {
    for (const line of WINS) {
        const [a, b, c] = line;
        if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
    }
    return board.every(cell => cell) ? 'draw' : null;
}

function move(ctx, board, index, piece) {
    const next = board.slice();
    next[index] = piece;
    return next;
}

function botMove(board) {
    const free = board.map((cell, index) => (cell ? -1 : index)).filter(index => index >= 0);
    if (!free.length) return -1;

    // Take a winning square, then block the player, then prefer the middle.
    for (const piece of ['O', 'X']) {
        for (const index of free) {
            if (winner(move(null, board, index, piece)) === piece) return index;
        }
    }
    if (free.includes(4)) return 4;
    const corners = free.filter(index => [0, 2, 6, 8].includes(index));
    const pool = corners.length ? corners : free;
    return pool[Math.floor(Math.random() * pool.length)];
}

function boardParts(ctx, board) {
    const prefix = ctx.prefix || '';
    const parts = [{ text: 'Tic-tac-toe\n', color: 'gold' }];
    for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 3; col++) {
            const index = row * 3 + col;
            const cell = board[index];
            if (cell === 'X') parts.push({ text: 'X', color: 'red', bold: true });
            else if (cell === 'O') parts.push({ text: 'O', color: 'aqua', bold: true });
            else {
                parts.push({
                    text: String(index + 1),
                    color: 'gray',
                    click: { action: 'suggest_command', value: `${prefix}ttt ${index + 1}` },
                    hover: { text: 'Place X here' }
                });
            }
            if (col < 2) parts.push({ text: ' | ', color: 'dark_gray' });
        }
        if (row < 2) parts.push({ text: '\n' });
    }
    return parts;
}

function resultText(result) {
    if (result === 'X') return '\nYou win!';
    if (result === 'O') return '\nThe bot wins.';
    if (result === 'draw') return "\nIt's a draw.";
    return '';
}

module.exports = {
    name: 'ttt',
    aliases: ['tictactoe'],
    description: 'Play tic-tac-toe against the bot',
    usage: 'ttt [start|stop|<1-9>]',
    level: 'public',

    async execute(ctx) {
        const arg = String(ctx.args[0] || '').trim().toLowerCase();
        const bot = ctx.bot || {};
        const key = playerKey(ctx);

        if (arg === 'stop') {
            games.delete(bot);
            return ctx.reply('Tic-tac-toe stopped.');
        }

        let game = games.get(bot);
        if (!game || arg === 'start' || arg === 'new') {
            game = { board: Array(9).fill(null), player: key };
            games.set(bot, game);
            if (!arg || arg === 'start' || arg === 'new') {
                return ctx.reply([
                    ...boardParts(ctx, game.board),
                    { text: '\nYou are X. Pick a square with the buttons or run ttt <1-9>.', color: 'gray' }
                ]);
            }
        }

        const cell = Number.parseInt(arg, 10);
        if (!Number.isInteger(cell) || cell < 1 || cell > 9) {
            return (typeof ctx.help === 'function' ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`));
        }
        if (game.player && game.player !== key) {
            return ctx.reply('Another player has a tic-tac-toe game running. Run ttt start to replace it.');
        }
        if (game.board[cell - 1]) return ctx.reply('That square is taken.');

        let board = move(ctx, game.board, cell - 1, 'X');
        let result = winner(board);
        if (!result) {
            const reply = botMove(board);
            if (reply >= 0) board = move(ctx, board, reply, 'O');
            result = winner(board);
        }

        if (result) games.delete(bot);
        else games.set(bot, { ...game, board });

        const parts = boardParts(ctx, board);
        const text = resultText(result);
        if (text) parts.push({ text, color: result === 'X' ? 'green' : result === 'O' ? 'red' : 'yellow', bold: true });
        return ctx.reply(parts);
    }
};
