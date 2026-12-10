'use strict';

// Chess, ported from HermitBot's ChessPlugin: `chess challenge <player>`,
// `chess resign`, `chess enable` and `chess disable`.
//
// The board is built around the challenger. Clicks are read the reference's way:
// each player is given a firework rocket with a token in its custom data, the
// token changes every second, and the firework the player throws at a square is
// matched by token and turned into a move.

const playerdata = require('../playerdata');
const { Board, Game } = require('../chess');

const NAME = /^[A-Za-z0-9_]{1,16}$/;
const games = new WeakMap();
const disabled = new WeakMap();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function tokenIn(value, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    for (const [key, entry] of Object.entries(value)) {
        if (key === 'hermit_token' || key === 'hermit_token_long') {
            const number = Number(entry?.value ?? entry);
            if (Number.isFinite(number)) return number;
        }
        const found = tokenIn(entry, seen);
        if (found !== null) return found;
    }
    return null;
}

function fireworkId(bot) {
    if (bot.chessFireworkId !== undefined) return bot.chessFireworkId;
    let id = null;
    try {
        const data = require('minecraft-data')(bot.client?.version || bot.version);
        id = data.entitiesByName?.firework_rocket?.id ?? null;
    } catch { /* no data, no fireworks */ }
    bot.chessFireworkId = id;
    return id;
}

// Hands one player the interaction rocket. The token is what makes a click
// theirs and nobody else's.
function giveRocket(run, player, token) {
    run(`minecraft:item replace entity ${player} weapon.offhand with `
        + 'firework_rocket[custom_name={text:"HermitBot Interaction",italic:0,color:gray},'
        + `fireworks={flight_duration:0},custom_data={hermit_token:${token}L},item_model="air"] 1`);
}

module.exports = {
    name: 'chess',
    description: 'Play chess!',
    usage: 'chess challenge <opponent> | resign | enable | disable',
    level: 'public',

    async execute(ctx) {
        const bot = ctx.bot;
        const sub = String(ctx.args[0] || '').toLowerCase();

        if (sub === 'enable' || sub === 'disable') {
            const set = disabled.get(bot) || new Set();
            disabled.set(bot, set);
            if (sub === 'enable') {
                set.delete(ctx.uuid);
                return ctx.reply(`Enabled chess challenges for ${ctx.username}`);
            }
            set.add(ctx.uuid);
            return ctx.reply(`Disabled chess challenges for ${ctx.username}`);
        }

        if (sub === 'resign') {
            const game = games.get(bot);
            if (!game) return ctx.reply('No game to end');
            const names = [game.white.name, game.black.name];
            if (!names.some(name => name.toLowerCase() === ctx.username.toLowerCase())) {
                return ctx.reply('Only participants can resign');
            }
            const white = game.white.name.toLowerCase() === ctx.username.toLowerCase();
            const winner = white ? game.black.name : game.white.name;
            ctx.reply(`${ctx.username} resigns, ${winner} wins!`);
            game.ended = true;
            return undefined;
        }

        if (sub !== 'challenge') return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        if (games.has(bot)) return ctx.reply('There can only be 1 ongoing game of chess');

        const opponentName = String(ctx.args[1] || '').trim();
        if (!NAME.test(opponentName)) return ctx.reply('Name a player to challenge.');
        const opponent = bot.onlinePlayer?.(opponentName) || bot.online?.get(opponentName.toLowerCase());
        if (!opponent) return ctx.reply(`Don't know player ${opponentName}, are they in vanish?`);

        if ((disabled.get(bot) || new Set()).has(opponent.uuid)) {
            return ctx.reply(`Player ${opponent.name} has disabled chess.`);
        }

        const spot = await playerdata.position(ctx, ctx.username);
        if (!spot) return ctx.reply('Failed to get your position');

        const botPos = { x: spot.x, y: spot.y - 5, z: spot.z };
        const origin = { x: spot.x - 4, y: spot.y - 1, z: spot.z - 4 };

        ctx.run(`tp ${bot.server?.username || bot.id} ${botPos.x} ${botPos.y} ${botPos.z}`);

        const board = new Board(null, origin);
        const game = new Game({
            version: ctx.bot?.client?.version || ctx.bot?.version || null,
            run: command => ctx.run(command),
            white: { name: ctx.username, uuid: ctx.uuid },
            black: { name: opponent.name, uuid: opponent.uuid },
            board,
            announce: text => ctx.reply(text),
            actionbar: (player, text) => ctx.run(`title ${player} actionbar ${JSON.stringify({ text })}`),
            sound: player => {
                const entity = bot.entities?.byUuid(player === ctx.username ? ctx.uuid : opponent.uuid);
                const at = entity || { x: origin.x, y: origin.y, z: origin.z };
                ctx.run(`playsound minecraft:block.note_block.bell player ${player} ${at.x} ${at.y} ${at.z} 1`);
            }
        });
        board.game = game;
        games.set(bot, game);

        game.setup();
        ctx.reply(`● ${ctx.username} ● vs ● ${opponent.name} ●`);

        // The rockets, one token a second each, and the firework watcher.
        const tokens = new Map();
        let running = true;
        const rockets = setInterval(() => {
            if (!running) return;
            for (const player of [ctx.username, opponent.name]) {
                const token = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
                tokens.set(token, player);
                giveRocket(command => ctx.run(command), player, token);
            }
        }, 1000);
        rockets.unref?.();

        const watch = setInterval(() => {
            if (!running) return;
            const id = fireworkId(bot);
            if (id === null) return;
            for (const entity of bot.entities?.ofType(id) || []) {
                let matched = null;
                for (const value of entity.metadata.values()) {
                    const token = tokenIn(value);
                    if (token !== null && tokens.has(token)) {
                        matched = tokens.get(token);
                        break;
                    }
                }
                if (!matched) continue;
                tokens.delete([...tokens].find(([, player]) => player === matched)?.[0]);
                ctx.run(`minecraft:kill ${entity.uuid || entity.id}`);
                const interaction = game.interactions.find(entry => entry.player.name === matched);
                try {
                    interaction?.run({ x: Math.floor(entity.x), y: Math.floor(entity.y), z: Math.floor(entity.z) });
                } catch (error) {
                    ctx.logger?.debug?.(`chess click failed: ${error.message}`);
                }
            }
        }, 100);
        watch.unref?.();

        try {
            let lastSeen = game.lastMove;
            while (!game.ended && !bot.destroyed) {
                await sleep(1000);
                if (game.lastMove !== lastSeen) lastSeen = game.lastMove;
                if (Date.now() - game.lastMove > 300_000) {
                    ctx.reply('5 minutes passed with no moves, interrupting');
                    break;
                }
            }
        } finally {
            running = false;
            clearInterval(rockets);
            clearInterval(watch);
            games.delete(bot);
            ctx.run('kill @e[type=firework_rocket]');
            // Keep the board in the world for a bit, as the reference does.
            await sleep(5000);
        }

        return undefined;
    }
};
