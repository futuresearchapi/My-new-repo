'use strict';

// Guess the number. `guess` starts a game with a number from 1 to 100,
// `guess <number>` makes a guess, and `guess stop` ends the game.

const games = new WeakMap();
const MIN = 1;
const MAX = 100;

module.exports = {
    name: 'guess',
    aliases: ['guessnumber', 'gn'],
    description: 'Guess a number from 1 to 100',
    usage: 'guess [start|stop|<number>]',
    level: 'public',

    async execute(ctx) {
        const arg = String(ctx.args[0] || '').trim().toLowerCase();
        const bot = ctx.bot || {};

        if (arg === 'stop') {
            games.delete(bot);
            return ctx.reply('Number game stopped.');
        }

        if (!arg || arg === 'start' || arg === 'new') {
            const number = MIN + Math.floor(Math.random() * (MAX - MIN + 1));
            games.set(bot, { number, tries: 0 });
            return ctx.reply(`&6Guess the number! &fI picked a number from ${MIN} to ${MAX}. Run guess <number> to try.`);
        }

        const game = games.get(bot);
        if (!game) return ctx.reply(`No game is running. Run ${ctx.prefix || ''}guess to start one.`);

        const value = Number.parseInt(arg, 10);
        if (!Number.isInteger(value) || value < MIN || value > MAX) {
            return ctx.reply(`Guess a number from ${MIN} to ${MAX}.`);
        }

        game.tries += 1;
        if (value === game.number) {
            games.delete(bot);
            return ctx.reply(`&aCorrect! &fThe number was ${game.number}. You got it in ${game.tries} ${game.tries === 1 ? 'try' : 'tries'}.`);
        }
        if (value < game.number) return ctx.reply(`&eHigher! &f(Try ${game.tries})`);
        return ctx.reply(`&eLower! &f(Try ${game.tries})`);
    }
};
