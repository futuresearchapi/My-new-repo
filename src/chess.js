'use strict';

// Chess, ported from HermitBot's ChessPlugin: Board, Piece, Game and the
// interaction item.
//
// The board is an 8x8 floor of white and black concrete, the pieces stand on
// player heads with the reference's own textures, and a click on a square is
// read the way the reference reads it: the player is given a firework rocket in
// the offhand, its token changes every second, and the firework it throws at a
// square is matched by that token. The bot watches the firework entities its
// client is shown and uses the firework's position as the clicked square.
//
// Everything about the rules - moves, castling, en passant, promotion, check,
// stalemate, the board colours - is the reference's code, not a rewrite.

const PIECE_TYPES = ['ROOK', 'KNIGHT', 'BISHOP', 'KING', 'QUEEN', 'PAWN'];
const AIR = 'air';

const COLORS = {
    PLAIN_LIGHT: 'white_concrete',
    PLAIN_DARK: 'black_concrete',
    LAST_MOVE_LIGHT: 'iron_block',
    LAST_MOVE_DARK: 'netherite_block',
    MOVE_LIGHT: 'light_blue_concrete',
    MOVE_DARK: 'cyan_concrete',
    SELECTED_LIGHT: 'lime_concrete',
    SELECTED_DARK: 'green_concrete',
    TAKE_LIGHT: 'orange_concrete',
    TAKE_DARK: 'red_concrete'
};

// The reference's head textures, unchanged.
const HEADS = {
    BLACK: {
        ROOK: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlL2QxMTU0ZTJkMzg3ZDJhMjUxMTEyNjU1ZjgxYjk3OTQyMzhjMDk5N2QyMjk1NWNmZGEzODZiMDhmNDc1ZmVjNWIifX19Cg==',
        KNIGHT: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlL2NiYzJiY2MzNWM2N2JhMzk3MGM4ZjRmZjJmMzE0Yjg5ZjJmZTIwYzQ2NDA5YzUyZTliYWMxMmZhNzkzY2E0NGMifX19Cg==',
        BISHOP: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlL2MyOGRmMjAwYjg3MjNjYjYxN2Y0YjI1YzMyNmZmNThhYWNhNmFkNTkwNzI4YTMyYzkxMzZlZmY1YjRiOWZkOTUifX19Cg==',
        KING: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlLzMzY2IzYWYxNDg1MTRkZGIxNGFhOGExYmY4NmNhNTFmOTYxNTQyNmVkZjM2YmM4ZmMwZTIxYWViZWRlNmU5NjQifX19Cg==',
        QUEEN: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlLzlmYTcyNWRiMDA3YjM5NDZmNjJhNGNhMjdkMTc1NmJiNWFjMmRlNGExMDE3NGNiNWNjNTVlMWJkNThmMjQwMmYifX19Cg==',
        PAWN: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlLzNlMzZiOTdiZTgyMmM0OTBlOTEwOTEwNGRkM2RmYjRhYjQ5NjY1N2E4NDA1NTJjZmRkMzRjZDZjYjQyZDFhOGUifX19Cg=='
    },
    WHITE: {
        ROOK: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlLzEyYWM1NDJiZGEzOWQ2NDliNzliODc4MzRmYWI1M2QzMTMzMTZlN2VmYWU1ZDhiMzJmMWIxNWVmYWM2MDM0MDAifX19Cg==',
        KNIGHT: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlLzU1YjU1YTgyYWE2NGQxZWU4MjZmZTAyNTBlNzhhNjI3MGJlMDk2OWViYTc3YWE1ZDM3YmQ3YWYwYzVjMmZlZDcifX19Cg==',
        BISHOP: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlL2QyMDkzOWRmMWVjOTc1ZTAxY2QyOGM5OWRlOGEwNGE3ZTUxOWFiMGE3MGE1Mjg1NGYwNmE2NGI0MTMxMzY4ZGMifX19Cg==',
        KING: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlL2Q1YTg4NGE4YTk4MzNiY2U4ZGFmMjFiN2IwMTM5ZmU3YTIxZTZkZWRkYzdmNjg1YmQ2NWJkMGM0NDk3YjkzOTkifX19Cg==',
        QUEEN: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlL2Y3N2M2ZTg0Y2Y5M2YwYjcwNTFlNGRiNWRmODMxNjA3MTM0YjVjM2Y1NzhmNDJmODg4NDQ0YTIxMmU5NDMwYjcifX19Cg==',
        PAWN: 'eyJ0ZXh0dXJlcyI6eyJTS0lOIjp7InVybCI6Imh0dHBzOi8vdGV4dHVyZXMubWluZWNyYWZ0Lm5ldC90ZXh0dXJlL2U1NzBhOWEwZGJjNDA0ZTg0ZjdlN2Q0MTJmN2YzYzIzOTk3YTI2NTNhNzMwMmIyNzUyODEzMTAwN2U4NzJmZDcifX19Cg=='
    }
};

const isNewHeadFormat = (version) => {
    if (!version) return false;
    const parts = String(version).split('.').map(n => parseInt(n, 10) || 0);
    const major = parts[0] || 0;
    const minor = parts[1] || 0;
    const patch = parts[2] || 0;
    if (major > 1) return true;
    if (major === 1 && minor > 20) return true;
    if (major === 1 && minor === 20 && patch >= 5) return true;
    return false;
};

const headBlock = (isWhite, type, version = null) => {
    const texture = HEADS[isWhite ? 'WHITE' : 'BLACK'][type];
    // Both players stand on the same side of the board, so every head faces
    // them instead of one side looking at the back of its pieces.
    const rotation = 0;
    if (isNewHeadFormat(version)) {
        return `player_head[rotation=${rotation},profile={properties:[{name:"textures",value:"${texture}"}]}]`;
    }
    // Before 1.20.5 a skull's owner is a block entity tag, and it has its own
    // shape: the property is `Value` with a capital letter.
    return `player_head[rotation=${rotation}]{SkullOwner:{Properties:{textures:[{Value:"${texture}"}]}}}`;
};

const same = (a, b) => Boolean(a && b && a.x === b.x && a.y === b.y);
const key = (x, y) => `${x}:${y}`;

class Board {
    constructor(game, origin) {
        this.game = game;
        this.origin = origin;
        this.pieces = [];

        const line = (isWhite, y) => {
            this.pieces.push(new Piece(this, 'ROOK', isWhite, 0, y));
            this.pieces.push(new Piece(this, 'KNIGHT', isWhite, 1, y));
            this.pieces.push(new Piece(this, 'BISHOP', isWhite, 2, y));
            this.pieces.push(new Piece(this, 'QUEEN', isWhite, 3, y));
            this.pieces.push(new Piece(this, 'KING', isWhite, 4, y));
            this.pieces.push(new Piece(this, 'BISHOP', isWhite, 5, y));
            this.pieces.push(new Piece(this, 'KNIGHT', isWhite, 6, y));
            this.pieces.push(new Piece(this, 'ROOK', isWhite, 7, y));
        };
        line(false, 0);
        for (let i = 0; i < 8; i++) this.pieces.push(new Piece(this, 'PAWN', false, i, 1));
        line(true, 7);
        for (let i = 0; i < 8; i++) this.pieces.push(new Piece(this, 'PAWN', true, i, 6));
    }

    block(x, y, z, block) {
        this.game.run(`setblock ${x} ${y} ${z} ${block}`);
    }

    place() {
        const { x, y, z } = this.origin;
        this.game.run(`fill ${x} ${y} ${z} ${x + 7} ${y} ${z + 7} ${COLORS.PLAIN_LIGHT}`);
        this.game.run(`fill ${x} ${y + 1} ${z} ${x + 7} ${y + 1} ${z + 7} ${AIR}`);
        for (let px = 0; px < 8; px++) {
            for (let py = 0; py < 8; py++) {
                if ((px % 2) === (py % 2)) continue;
                this.block(x + px, y, z + py, COLORS.PLAIN_DARK);
            }
        }
        for (const piece of this.pieces) piece.place();
    }

    getPiece(x, y, overridePiece = null, overridePosition = null) {
        if (overridePiece && overridePosition) {
            if (x === overridePosition.x && y === overridePosition.y) return overridePiece;
            if (x === overridePiece.x && y === overridePiece.y) return null;
        }
        return this.pieces.find(piece => piece.x === x && piece.y === y) || null;
    }

    removePiece(x, y) {
        const index = this.pieces.findIndex(piece => piece.x === x && piece.y === y);
        if (index >= 0) this.pieces.splice(index, 1);
    }

    contains(x, y) {
        return x >= 0 && x <= 7 && y >= 0 && y <= 7;
    }

    color(x, y, color) {
        if (!this.contains(x, y)) throw new Error('Not in board');
        const light = (x % 2) === (y % 2);
        const lastMove = this.game.lastMoveFrom !== null
            && (same(this.game.lastMoveFrom, { x, y }) || same(this.game.lastMoveTo, { x, y }));

        let block;
        if (color === 'PLAIN') block = lastMove
            ? (light ? COLORS.LAST_MOVE_LIGHT : COLORS.LAST_MOVE_DARK)
            : (light ? COLORS.PLAIN_LIGHT : COLORS.PLAIN_DARK);
        else if (color === 'SELECTED') block = light ? COLORS.SELECTED_LIGHT : COLORS.SELECTED_DARK;
        else if (color === 'MOVE') block = light ? COLORS.MOVE_LIGHT : COLORS.MOVE_DARK;
        else block = light ? COLORS.TAKE_LIGHT : COLORS.TAKE_DARK;

        this.block(this.origin.x + x, this.origin.y, this.origin.z + y, block);
    }
}

class Piece {
    constructor(board, type, isWhite, x, y) {
        this.board = board;
        this.type = type;
        this.isWhite = isWhite;
        this.x = x;
        this.y = y;
        this.moved = false;
        this.canBeEnPassant = false;
    }

    getBlock() {
        return headBlock(this.isWhite, this.type, this.board?.game?.version);
    }

    promote(type) {
        if (this.type !== 'PAWN') throw new Error('Promoting non-pawn');
        this.type = type;
        this.board.block(this.board.origin.x + this.x, this.board.origin.y + 1, this.board.origin.z + this.y, this.getBlock());
        this.board.game.updateState();
    }

    place() {
        this.board.block(this.board.origin.x + this.x, this.board.origin.y + 1, this.board.origin.z + this.y, this.getBlock());
    }

    move(position) {
        const valid = this.getValidMoves();
        if (!valid.some(move => move.x === position.x && move.y === position.y)) throw new Error('Not a valid move');

        const from = { x: this.x, y: this.y };
        this.board.block(this.board.origin.x + this.x, this.board.origin.y + 1, this.board.origin.z + this.y, AIR);

        // En passant: a pawn moving diagonally into an empty square takes the
        // pawn that passed it.
        if (this.type === 'PAWN'
            && (position.y === this.y + 1 || position.y === this.y - 1)
            && (position.x === this.x + 1 || position.x === this.x - 1)
            && this.board.getPiece(position.x, position.y) === null) {
            this.board.removePiece(position.x, this.y);
            this.board.block(this.board.origin.x + position.x, this.board.origin.y + 1, this.board.origin.z + this.y, AIR);
        }

        this.board.removePiece(position.x, position.y);

        this.x = position.x;
        this.y = position.y;
        this.board.block(this.board.origin.x + this.x, this.board.origin.y + 1, this.board.origin.z + this.y, this.getBlock());

        if (!this.moved && this.type === 'KING') {
            if (position.x === 2) {
                const rook = this.board.getPiece(0, position.y);
                if (!rook) throw new Error('Castle without rook');
                if (rook.moved) throw new Error('Castle with rook that moved');
                this.board.block(this.board.origin.x + rook.x, this.board.origin.y + 1, this.board.origin.z + rook.y, AIR);
                rook.x = 3;
                this.board.block(this.board.origin.x + rook.x, this.board.origin.y + 1, this.board.origin.z + rook.y, rook.getBlock());
            } else if (position.x === 6) {
                const rook = this.board.getPiece(7, position.y);
                if (!rook) throw new Error('Castle without rook');
                if (rook.moved) throw new Error('Castle with rook that moved');
                this.board.block(this.board.origin.x + rook.x, this.board.origin.y + 1, this.board.origin.z + rook.y, AIR);
                rook.x = 5;
                this.board.block(this.board.origin.x + rook.x, this.board.origin.y + 1, this.board.origin.z + rook.y, rook.getBlock());
            }
        }

        if (!this.moved && this.type === 'PAWN' && (this.y === 3 || this.y === 4)) this.canBeEnPassant = true;

        const oldFrom = this.board.game.lastMoveFrom;
        const oldTo = this.board.game.lastMoveTo;
        this.board.game.lastMoveFrom = from;
        this.board.game.lastMoveTo = position;

        this.board.game.updateState();

        this.board.color(from.x, from.y, 'PLAIN');
        this.board.color(position.x, position.y, 'PLAIN');
        if (oldFrom) {
            this.board.color(oldFrom.x, oldFrom.y, 'PLAIN');
            this.board.color(oldTo.x, oldTo.y, 'PLAIN');
        }

        this.moved = true;
    }

    getValidMoves(overridePiece = null, overridePosition = null, depth = 0) {
        // This piece is captured in the imagined position, so it cannot move.
        if (overridePosition && this.x === overridePosition.x && this.y === overridePosition.y) return [];

        const moves = [];
        const forwards = this.isWhite ? -1 : 1;
        const board = this.board;

        if (this.type === 'PAWN') {
            if (board.getPiece(this.x, this.y + forwards, overridePiece, overridePosition) === null) {
                moves.push({ x: this.x, y: this.y + forwards });
                if (!this.moved && board.getPiece(this.x, this.y + forwards * 2, overridePiece, overridePosition) === null) {
                    moves.push({ x: this.x, y: this.y + forwards * 2 });
                }
            }

            for (const side of [1, -1]) {
                const diagonal = board.getPiece(this.x + side, this.y + forwards, overridePiece, overridePosition);
                if (diagonal && diagonal.isWhite !== this.isWhite) {
                    moves.push({ x: this.x + side, y: this.y + forwards });
                    continue;
                }
                const beside = board.getPiece(this.x + side, this.y, overridePiece, overridePosition);
                if (beside && beside.isWhite !== this.isWhite && beside.canBeEnPassant) {
                    moves.push({ x: this.x + side, y: this.y + forwards });
                }
            }
        } else if (this.type === 'ROOK') {
            this.progressive([[0, 1], [1, 0], [-1, 0], [0, -1]], moves, overridePiece, overridePosition);
        } else if (this.type === 'KING') {
            this.single([[0, 1], [1, 1], [-1, 1], [1, 0], [-1, 0], [1, -1], [-1, -1], [0, -1]],
                moves, overridePiece, overridePosition);

            if (!this.moved && !board.game.inCheck(this.isWhite, null, null, depth)) {
                const right = board.getPiece(6, this.y, overridePiece, overridePosition) === null
                    && board.getPiece(5, this.y, overridePiece, overridePosition) === null
                    && board.getPiece(7, this.y, overridePiece, overridePosition) !== null
                    && !board.getPiece(7, this.y, overridePiece, overridePosition).moved
                    && !board.game.inCheck(this.isWhite, this, { x: 5, y: this.y }, depth);
                if (right) moves.push({ x: 6, y: this.y });

                const left = board.getPiece(3, this.y, overridePiece, overridePosition) === null
                    && board.getPiece(2, this.y, overridePiece, overridePosition) === null
                    && board.getPiece(1, this.y, overridePiece, overridePosition) === null
                    && board.getPiece(0, this.y, overridePiece, overridePosition) !== null
                    && !board.getPiece(0, this.y, overridePiece, overridePosition).moved
                    && !board.game.inCheck(this.isWhite, this, { x: 3, y: this.y }, depth);
                if (left) moves.push({ x: 2, y: this.y });
            }
        } else if (this.type === 'QUEEN') {
            this.progressive([[0, 1], [1, 1], [-1, 1], [1, 0], [-1, 0], [1, -1], [-1, -1], [0, -1]],
                moves, overridePiece, overridePosition);
        } else if (this.type === 'BISHOP') {
            this.progressive([[1, 1], [-1, 1], [1, -1], [-1, -1]], moves, overridePiece, overridePosition);
        } else if (this.type === 'KNIGHT') {
            this.single([[1, 2], [-1, 2], [2, 1], [-2, 1], [-2, -1], [2, -1], [1, -2], [-1, -2]],
                moves, overridePiece, overridePosition);
        }

        return moves.filter(move => !board.game.inCheck(this.isWhite, this, move, depth));
    }

    progressive(deltas, moves, overridePiece, overridePosition) {
        const startX = this === overridePiece ? overridePosition.x : this.x;
        const startY = this === overridePiece ? overridePosition.y : this.y;

        for (const [dx, dy] of deltas) {
            let x = startX;
            let y = startY;
            for (;;) {
                x += dx;
                y += dy;
                if (!this.board.contains(x, y)) break;
                const piece = this.board.getPiece(x, y, overridePiece, overridePosition);
                if (!piece) {
                    moves.push({ x, y });
                    continue;
                }
                if (piece.isWhite === this.isWhite) break;
                moves.push({ x, y });
                break;
            }
        }
    }

    single(deltas, moves, overridePiece, overridePosition) {
        const startX = this === overridePiece ? overridePosition.x : this.x;
        const startY = this === overridePiece ? overridePosition.y : this.y;

        for (const [dx, dy] of deltas) {
            const x = startX + dx;
            const y = startY + dy;
            if (!this.board.contains(x, y)) continue;
            const piece = this.board.getPiece(x, y, overridePiece, overridePosition);
            if (!piece || piece.isWhite !== this.isWhite) moves.push({ x, y });
        }
    }
}

class Game {
    constructor({ run, white, black, board, announce, actionbar, sound, version }) {
        this.run = run;
        this.version = version || null;
        this.white = white;
        this.black = black;
        this.board = board;
        this.announce = announce;
        this.actionbar = actionbar;
        this.sound = sound;
        this.board.game = this;
        this.ended = false;
        this.lastMove = Date.now();
        this.selected = null;
        this.isWhiteTurn = true;
        this.whitePawnPromotionX = null;
        this.blackPawnPromotionX = null;
        this.lastMoveFrom = null;
        this.lastMoveTo = null;
        this.interactions = [];
    }

    minorAnnouncement(message, toWhite) {
        const player = toWhite ? this.white : this.black;
        this.actionbar(player.name, message);
        this.sound(player.name);
    }

    majorAnnouncement(message) {
        this.announce(message);
    }

    setup() {
        this.board.place();
        this.interactions.push({
            player: this.white,
            run: position => this.interaction(true, position)
        });
        this.interactions.push({
            player: this.black,
            run: position => this.interaction(false, position)
        });
    }

    // Which way a click on a square goes.
    interaction(fromWhite, position) {
        if (this.isWhiteTurn !== fromWhite && this.white.name !== this.black.name) return;
        const x = position.x - this.board.origin.x;
        const y = position.y - this.board.origin.z;

        if (this.whitePawnPromotionX !== null || this.blackPawnPromotionX !== null) {
            const white = this.whitePawnPromotionX !== null;
            const pawnX = white ? this.whitePawnPromotionX : this.blackPawnPromotionX;
            const piece = this.board.getPiece(pawnX, white ? 0 : 7);
            if (!piece) throw new Error('Pawn promotion on null piece');

            const type = white
                ? ({ '-1': 'QUEEN', '-2': 'KNIGHT', '-3': 'ROOK', '-4': 'BISHOP' })[String(y)]
                : ({ 8: 'QUEEN', 9: 'KNIGHT', 10: 'ROOK', 11: 'BISHOP' })[String(y)];
            if (!type) return;

            piece.promote(type);
            for (const offset of white ? [-1, -2, -3, -4] : [8, 9, 10, 11]) {
                this.board.block(this.board.origin.x + piece.x, this.board.origin.y + 1, this.board.origin.z + offset, AIR);
            }
            if (white) this.whitePawnPromotionX = null;
            else this.blackPawnPromotionX = null;
            return;
        }

        if (!this.board.contains(x, y)) return;

        const target = this.board.getPiece(x, y);
        if (target && target.isWhite === this.isWhiteTurn) {
            this.select(target);
            return;
        }
        if (!this.selected) return;

        const wasSelected = this.selected;
        this.select(null);
        try {
            wasSelected.move({ x, y });
            this.lastMove = Date.now();
        } catch {
            this.select(null);
        }
    }

    select(piece) {
        if (this.selected) {
            for (const move of this.selected.getValidMoves()) this.board.color(move.x, move.y, 'PLAIN');
            this.board.color(this.selected.x, this.selected.y, 'PLAIN');
        }
        this.selected = piece;

        if (!piece) return;
        for (const move of piece.getValidMoves()) {
            const at = this.board.getPiece(move.x, move.y);
            const take = at !== null && at.isWhite !== piece.isWhite;
            this.board.color(move.x, move.y, take ? 'TAKE' : 'MOVE');
        }
        this.board.color(piece.x, piece.y, 'SELECTED');
    }

    updateState() {
        // A pawn on the last rank is promoted by clicking a piece.
        for (let x = 0; x <= 7; x++) {
            const black = this.board.getPiece(x, 7);
            if (black && black.type === 'PAWN') {
                this.minorAnnouncement('Promote your pawn!', false);
                this.blackPawnPromotionX = x;
                this.board.block(this.board.origin.x + x, this.board.origin.y + 1, this.board.origin.z + 8, headBlock(false, 'QUEEN', this.board?.game?.version));
                this.board.block(this.board.origin.x + x, this.board.origin.y + 1, this.board.origin.z + 9, headBlock(false, 'KNIGHT', this.board?.game?.version));
                this.board.block(this.board.origin.x + x, this.board.origin.y + 1, this.board.origin.z + 10, headBlock(false, 'ROOK', this.board?.game?.version));
                this.board.block(this.board.origin.x + x, this.board.origin.y + 1, this.board.origin.z + 11, headBlock(false, 'BISHOP', this.board?.game?.version));
                return;
            }
            const white = this.board.getPiece(x, 0);
            if (white && white.type === 'PAWN') {
                this.minorAnnouncement('Promote your pawn!', true);
                this.whitePawnPromotionX = x;
                this.board.block(this.board.origin.x + x, this.board.origin.y + 1, this.board.origin.z - 1, headBlock(true, 'QUEEN', this.board?.game?.version));
                this.board.block(this.board.origin.x + x, this.board.origin.y + 1, this.board.origin.z - 2, headBlock(true, 'KNIGHT', this.board?.game?.version));
                this.board.block(this.board.origin.x + x, this.board.origin.y + 1, this.board.origin.z - 3, headBlock(true, 'ROOK', this.board?.game?.version));
                this.board.block(this.board.origin.x + x, this.board.origin.y + 1, this.board.origin.z - 4, headBlock(true, 'BISHOP', this.board?.game?.version));
                return;
            }
        }

        let whiteKing = false;
        let blackKing = false;
        let whiteValidMove = false;
        let blackValidMove = false;

        for (const piece of this.board.pieces) {
            if (piece.type === 'KING') {
                if (piece.isWhite) whiteKing = true;
                else blackKing = true;
            }
            if (piece.getValidMoves().length) {
                if (piece.isWhite) whiteValidMove = true;
                else blackValidMove = true;
            }
            if (piece.isWhite !== this.isWhiteTurn) piece.canBeEnPassant = false;
        }

        if (!whiteKing || !whiteValidMove) {
            this.majorAnnouncement(this.inCheck(true, null, null, 0) ? `${this.black.name} wins!` : 'Stalemate!');
            this.ended = true;
        }
        if (!blackKing || !blackValidMove) {
            this.majorAnnouncement(this.inCheck(false, null, null, 0) ? `${this.white.name} wins!` : 'Stalemate!');
            this.ended = true;
        }

        if (!this.ended) this.minorAnnouncement("It's your turn.", !this.isWhiteTurn);
        this.isWhiteTurn = !this.isWhiteTurn;
    }

    inCheck(white, overridePiece = null, overridePosition = null, depth = 0) {
        if (depth >= 1) return false;

        const king = this.board.pieces.find(piece => piece.isWhite === white && piece.type === 'KING') || null;
        if (!king) return false;

        for (const piece of this.board.pieces) {
            if (piece.isWhite === white) continue;
            for (const move of piece.getValidMoves(overridePiece, overridePosition, depth + 1)) {
                if (king === overridePiece ? same(move, overridePosition) : same(move, { x: king.x, y: king.y })) return true;
            }
        }
        return false;
    }
}

module.exports = { Board, Piece, Game, PIECE_TYPES, headBlock, key };
