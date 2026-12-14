'use strict';

const { COLOR } = require('../style');

// Chess, ported from HermitBot's ChessPlugin: `chess challenge <player>`,
// `chess resign`, `chess enable` and `chess disable`.
//
// The board is built on the ground in front of the challenger, from white and
// black concrete with a head as every piece. A click is a thrown item: white
// throws a firework rocket and black a snowball, so the item that lands on a
// square says who clicked it. The reference put a token in the item's data, but
// the server never sends that data of a projectile to other clients, so a token
// can never be read here. The item type can.

const playerdata = require('../playerdata');
const { Board, Game } = require('../chess');
const { uuidSelector, uuidSupported } = require('../minecraft/tellraw');

const NAME = /^[A-Za-z0-9_]{1,16}$/;
const games = new WeakMap();
const disabled = new WeakMap();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The entity id of a thrown item, so the bot knows a sighting of it is a click.
function projectileId(bot, name) {
    const cache = bot.chessProjectileIds || (bot.chessProjectileIds = {});
    if (name in cache) return cache[name];
    let id = null;
    try {
        const data = require('minecraft-data')(bot.client?.version || bot.version);
        id = data.entitiesByName?.[name]?.id ?? null;
    } catch { /* no data, no clicks */ }
    cache[name] = id;
    return id;
}

// Hands one player the item they throw at a square.
function giveItem(run, player, item) {
    run(`minecraft:item replace entity ${player} weapon.offhand with ${item} 1`);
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

        const spot = await playerdata.position(ctx, ctx.self);
        if (!spot) return ctx.reply('Failed to get your position');

        const botPos = { x: spot.x, y: spot.y - 5, z: spot.z };
        // The board lies on the ground a few blocks in front of the player, so
        // the pieces are in view instead of under their feet.
        const origin = { x: spot.x - 4, y: spot.y - 1, z: spot.z - 10 };

        ctx.run(`tp ${bot.server?.username || bot.id} ${botPos.x} ${botPos.y} ${botPos.z}`);

        // Both players are addressed by uuid: a nick or a renamed profile makes
        // every command that names them reach nobody.
        const version = ctx.bot?.client?.version || null;
        const opponentSelector = opponent.uuid && uuidSupported(version)
            ? uuidSelector(opponent.uuid)
            : opponent.name;
        const selectorFor = player => (String(player).toLowerCase() === String(ctx.username).toLowerCase()
            ? ctx.self
            : opponentSelector);

        const board = new Board(null, origin);
        const game = new Game({
            version,
            run: command => ctx.run(command),
            white: { name: ctx.username, uuid: ctx.uuid },
            black: { name: opponent.name, uuid: opponent.uuid },
            board,
            announce: text => ctx.reply(text),
            actionbar: (player, text) => ctx.run(`title ${selectorFor(player)} actionbar ${JSON.stringify({ text })}`),
            sound: player => {
                const entity = bot.entities?.byUuid(player === ctx.username ? ctx.uuid : opponent.uuid);
                const at = entity || { x: origin.x, y: origin.y, z: origin.z };
                ctx.run(`playsound minecraft:block.note_block.bell player ${selectorFor(player)} ${at.x} ${at.y} ${at.z} 1`);
            }
        });
        board.game = game;
        games.set(bot, game);

        game.setup();
        ctx.reply(`● ${ctx.username} ● vs ● ${opponent.name} ●`);

        // White throws a firework, black throws a snowball: the item that lands
        // on a square tells the bot who clicked it.
        const players = [
            { name: ctx.username, selector: ctx.self, item: 'firework_rocket' },
            { name: opponent.name, selector: opponentSelector, item: 'snowball' }
        ];
        ctx.reply('Throw the item in your offhand at a square to move. '
            + `${players[0].name} throws a firework, ${players[1].name} throws a snowball.`);

        let running = true;
        const supply = setInterval(() => {
            if (!running) return;
            for (const player of players) giveItem(command => ctx.run(command), player.selector, player.item);
        }, 1000);
        supply.unref?.();

        const seen = new Set();
        const watch = setInterval(() => {
            if (!running) return;
            for (const player of players) {
                const id = projectileId(bot, player.item);
                if (id === null) continue;
                for (const entity of bot.entities?.ofType(id) || []) {
                    if (seen.has(entity.id)) continue;
                    const x = Math.floor(entity.x);
                    const y = Math.floor(entity.z);
                    // A throw that misses the board is not a click.
                    if (x < origin.x || x > origin.x + 7 || y < origin.z || y > origin.z + 7) continue;
                    seen.add(entity.id);
                    ctx.run(`kill @e[type=${player.item},x=${entity.x},y=${entity.y},z=${entity.z},distance=..2]`);
                    const interaction = game.interactions.find(entry => entry.player.name === player.name);
                    try {
                        interaction?.run({ x, y });
                    } catch (error) {
                        ctx.logger?.debug?.(`chess click failed: ${error.message}`);
                    }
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
            clearInterval(supply);
            clearInterval(watch);
            games.delete(bot);
            ctx.run('kill @e[type=firework_rocket]');
            ctx.run('kill @e[type=snowball]');
            // Keep the board in the world for a bit, as the reference does.
            await sleep(5000);
        }

        return undefined;
    }
};
