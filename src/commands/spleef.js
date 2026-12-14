'use strict';

const { COLOR } = require('../style');

// Spleef, ported from HermitBot's SpleefPlugin: `spleef` creates a game, `spleef
// join` joins it, `spleef start` (the creator only) builds the arena and runs
// the countdown, and `spleef modifier ...` stacks effects and attributes on the
// players. Messages, timings, arena size and height are the reference's.

const { Game, Player, Effect, Attribute } = require('../spleef');

const games = new WeakMap();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clean = value => String(value || '').toLowerCase().replace(/^minecraft:/, '');

// The reference asks the server which effects and attributes exist by sending a
// command suggestion. The same answer is in the protocol data for the version
// the bot speaks, so a name is checked against that instead.
function catalog(bot) {
    if (bot.spleefCatalog) return bot.spleefCatalog;
    let effects = new Set();
    let attributes = new Set();
    try {
        const data = require('minecraft-data')(bot.client?.version || bot.version);
        effects = new Set(Object.keys(data.effectsByName || {}).map(clean));
        attributes = new Set(Object.keys(data.attributesByName || {}).map(clean));
    } catch { /* a version without data leaves both empty */ }
    bot.spleefCatalog = { effects, attributes };
    return bot.spleefCatalog;
}

module.exports = {
    name: 'spleef',
    description: 'Play spleef!',
    usage: 'spleef [start|join|players|modifier ...]',
    level: 'public',

    async execute(ctx) {
        const bot = ctx.bot;
        const run = command => ctx.run(command);
        const announce = text => ctx.reply(text);
        const sub = String(ctx.args[0] || '').toLowerCase();

        if (sub === 'modifier') return modifiers(ctx, bot);

        if (sub === 'join') {
            const game = games.get(bot);
            if (!game) return ctx.reply(`No spleef game is about to start, create one with ${ctx.prefix}spleef`);
            if (game.started) return ctx.reply('The game already started, wait for another');
            if (game.players.some(player => player.name.toLowerCase() === ctx.username.toLowerCase())) {
                return ctx.reply('You already joined');
            }
            game.players.push(new Player({ uuid: ctx.uuid, name: ctx.username }));
            return ctx.reply(`${ctx.username} has joined the spleef game`);
        }

        if (sub === 'players') {
            const game = games.get(bot);
            if (!game) return ctx.reply('There is no spleef game about to start');
            return ctx.reply('Players in spleef:' + game.players.map(player => `\n- ${player.name}`).join(''));
        }

        if (sub === 'start') {
            const game = games.get(bot);
            if (!game) return ctx.reply(`No spleef game is about to start, create one with ${ctx.prefix}spleef`);
            if (game.starter.name.toLowerCase() !== ctx.username.toLowerCase()) {
                return ctx.reply(`${game.starter.name} is the only player who can start this game, `
                    + `wait for them to do so or override it with ${ctx.prefix}spleef.`);
            }
            if (game.started || game.countdownStarted) return ctx.reply('The game has already started');

            // The arena is above the world's normal build height, so the height
            // watch must not drag the bot back down while the game runs.
            bot.gameActive = true;
            try {
                game.countdownStarted = true;
                await game.buildArena();
                await game.startSequence();
                while (!game.tick()) await sleep(50);

                if (game.players.length === 1) {
                    const winner = game.players[0];
                    game.eliminate(winner);
                    ctx.reply(`Game over, ${winner.name} won!`);
                    ctx.run(`gamemode creative ${winner.name}`);
                    for (const name of game.annoyed) ctx.run(`gamemode creative ${name}`);
                } else {
                    ctx.reply('Game over, there were no winners.');
                }

                game.destroyArena();
                games.delete(bot);
            } catch (error) {
                ctx.reply(`Something bad happened, spleef is over: ${error.message}`);
                game.destroyArena();
                games.delete(bot);
                throw error;
            } finally {
                bot.gameActive = false;
            }
            return undefined;
        }

        // Plain `spleef` creates a game, as in the reference.
        const existing = games.get(bot);
        if (existing) {
            if (existing.started || existing.countdownStarted) {
                return ctx.reply("There's already an ongoing game, wait for it to be over");
            }
            if (Date.now() - existing.creationTime < 60_000) {
                return ctx.reply(`${existing.starter.name} just created a game, join it or wait a minute to override`);
            }
        }

        const game = new Game({
            bot,
            run,
            announce,
            starter: new Player({ uuid: ctx.uuid, name: ctx.username })
        });
        games.set(bot, game);
        ctx.reply('Game created');
        ctx.reply(`${ctx.username}, once you're ready, run ${ctx.prefix}spleef start.`);
        ctx.reply(`A spleef game is starting! Run ${ctx.prefix}spleef join to join!`);
        return undefined;
    }
};

function modifiers(ctx, bot) {
    const [action, name, value] = ctx.args.slice(1);
    const lists = bot.spleefModifiers || { effects: [], attributes: [] };
    bot.spleefModifiers = lists;
    const { effects, attributes } = catalog(bot);
    const modifier = clean(name);

    if (action === 'list') {
        const lines = ['Spleef modifiers:'];
        if (lists.effects.length) {
            lines.push('Effects:');
            for (const effect of lists.effects) lines.push(` - ${effect.effect}: ${effect.level}`);
        }
        if (lists.attributes.length) {
            if (lists.effects.length) lines.push('');
            lines.push('Attributes:');
            for (const attribute of lists.attributes) lines.push(` - ${attribute.attribute}: ${attribute.value}`);
        }
        return ctx.reply(lines.join('\n'));
    }

    if (action === 'clear') {
        lists.effects = [];
        lists.attributes = [];
        return ctx.reply('Cleared effects');
    }

    if (action === 'apply') {
        const game = games.get(bot);
        for (const effect of lists.effects) effect.apply();
        if (game) {
            for (const player of game.players) {
                for (const attribute of lists.attributes) attribute.apply(player);
            }
        }
        return ctx.reply('Modifiers reapplied');
    }

    if (action === 'remove') {
        if (effects.has(modifier)) {
            const before = lists.effects.length;
            lists.effects = lists.effects.filter(effect => effect.effect !== modifier);
            return ctx.reply(before === lists.effects.length ? `There is no effect ${modifier}` : `Removed effect ${modifier}`);
        }
        if (attributes.has(modifier)) {
            const before = lists.attributes.length;
            lists.attributes = lists.attributes.filter(attribute => attribute.attribute !== modifier);
            return ctx.reply(before === lists.attributes.length
                ? `There is no attribute ${modifier}`
                : `Removed attribute ${modifier}`);
        }
        return ctx.reply(`${modifier} is not a known effect or attribute`);
    }

    if (action !== 'set') return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

    const number = Number(value);
    if (!Number.isFinite(number)) return ctx.reply(`${ctx.prefix}spleef modifier set <modifier> <value>`);

    const run = command => ctx.run(command);
    if (effects.has(modifier)) {
        if (number < 0 || number > 255) return ctx.reply('Effects can only be between 0 and 255');
        const found = lists.effects.find(effect => effect.effect === modifier);
        if (found) {
            const before = found.level;
            found.level = Math.trunc(number);
            return ctx.reply(`Changed value of effect ${modifier} from ${before} to ${found.level}`);
        }
        lists.effects.push(new Effect({ run, effect: modifier, level: Math.trunc(number) }));
        return ctx.reply(`Added effect ${modifier} with value ${Math.trunc(number)}`);
    }
    if (attributes.has(modifier)) {
        const found = lists.attributes.find(attribute => attribute.attribute === modifier);
        if (found) {
            const before = found.value;
            found.value = number;
            return ctx.reply(`Changed value of attribute ${modifier} from ${before} to ${number}`);
        }
        lists.attributes.push(new Attribute({ run, attribute: modifier, value: number }));
        return ctx.reply(`Added attribute ${modifier} with value ${number}`);
    }
    return ctx.reply(`${modifier} is not a known effect or attribute`);
}
