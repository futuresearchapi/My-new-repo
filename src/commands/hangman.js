'use strict';

const { COLOR } = require('../style');

// Hangman's command half, ported from plobot: `hangman` shows the allowed number
// of wrong guesses, `hangman <n>` changes it (for the next game). The guessing
// half is a chat listener in src/hangman.js, because a guess is one capital
// letter with no prefix at all.

const hangman = require('../hangman');

module.exports = {
    name: 'hangman',
    description: 'Play Hangman with the bot',
    usage: 'hangman [start|max guesses]',
    level: 'public',
    hover: [
        'Guess a letter by saying one capital letter, with no prefix',
        'hangman shows the number of wrong guesses allowed',
        'hangman <newMaxGuesses> changes it'
    ],

    onLoad(registry) {
        registry.chatHooks.push(({ bot, parsed, raw, quiet }) => {
            if (raw || quiet) return false;
            if (!parsed?.username) return false;
            return hangman.handleChat({ bot, parsed, registry });
        });
    },

    async execute(ctx) {
        const asked = String(ctx.args[0] || '').trim();
        // A word is picked when the module loads, but a game only really starts
        // when someone says so.
        if (asked.toLowerCase() === 'start' || asked.toLowerCase() === 'new') {
            hangman.startGame();
            return ctx.reply('A new game of hangman has started. Guess a letter by saying one capital letter.');
        }
        if (asked) {
            const value = Number.parseInt(asked, 10);
            if (!Number.isFinite(value) || value < 1) return ctx.reply('That is not a number of guesses.');
            hangman.setMaxGuesses(value);
            return ctx.reply(`The number of incorrect guesses allowed has been set to ${hangman.game.numberOfGuesses}. `
                + 'This change will take effect after the current game.');
        }

        return ctx.reply(`Number of incorrect guesses allowed: ${hangman.game.numberOfGuesses}\n`
            + `This can be changed (see "${ctx.prefix}help hangman").`);
    }
};
