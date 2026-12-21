'use strict';

// Hangman, ported from plobot's hangman plugin.
//
// The rules are the reference's: the word is picked from a list, a guess is one
// capital letter said in chat with no prefix at all, a right letter fills every
// place it belongs to, a wrong one costs a guess, and the max number of wrong
// guesses is kept in a file so it survives a restart.
//
// The game state is global, exactly like the reference's `bot.hangman`: one
// game at a time, shared by whoever is playing.

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const WORDS_FILE = path.join(DATA_DIR, 'hangman-words.txt');
const GUESSES_FILE = path.join(DATA_DIR, 'hangman-guesses.txt');
const DEFAULT_WORDS = [
    'APPLE', 'BANANA', 'CHERRY', 'DOLPHIN', 'ELEPHANT', 'FALCON', 'GARDEN', 'HAMMER',
    'ISLAND', 'JUNGLE', 'KETTLE', 'LADDER', 'MAGNET', 'NEEDLE', 'ORANGE', 'PENGUIN',
    'QUARTZ', 'RABBIT', 'SADDLE', 'TURTLE', 'UMBRELLA', 'VILLAGE', 'WALNUT', 'YELLOW',
    'ZEBRA', 'ANCHOR', 'BRIDGE', 'CANDLE', 'DRAGON', 'ENGINE', 'FOSSIL', 'GRAVEL',
    'HARBOR', 'IGLOO', 'JACKET', 'KITTEN', 'LANTERN', 'MIRROR', 'NEBULA', 'OCEAN',
    'PUZZLE', 'QUIVER', 'ROCKET', 'SILVER', 'TUNNEL', 'URCHIN', 'VIOLIN', 'WIZARD',
    'YOGURT', 'ZIGZAG', 'BASKET', 'CACTUS', 'DONKEY', 'EMBER', 'FOREST', 'GLOBE',
    'HONEY', 'IRON', 'JELLY', 'KOALA', 'LEMON', 'MELON', 'NOODLE', 'OTTER',
    'PEBBLE', 'QUILT', 'RIBBON', 'SPIDER', 'TOAST', 'VELVET', 'WHALE', 'YACHT'
];

function ensureWords() {
    if (fs.existsSync(WORDS_FILE)) return;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(WORDS_FILE, `${DEFAULT_WORDS.join('\n')}\n`);
}

function readWords() {
    ensureWords();
    return fs.readFileSync(WORDS_FILE, 'utf-8').split('\n').filter(Boolean);
}

function readMaxGuesses() {
    try {
        const value = fs.readFileSync(GUESSES_FILE, 'utf-8').trim();
        return Number.parseInt(value, 10) || 6;
    } catch {
        return 6;
    }
}

const game = {
    word: '',
    guessedWord: '',
    incorrectGuesses: [],
    remainingGuesses: 6,
    numberOfGuesses: 6
};

// Called once when a game finishes (win or loss), before the next game starts.
let finishHandler = null;
function setFinishHandler(handler) {
    finishHandler = typeof handler === 'function' ? handler : null;
}

// maxGuesses lets a caller start one game with its own limit, without
// changing the saved limit used by normal games.
function startGame(maxGuesses) {
    const words = readWords();
    game.word = words[Math.floor(Math.random() * words.length)];
    game.guessedWord = '_'.repeat(game.word.length);
    game.incorrectGuesses = [];
    game.remainingGuesses = Number.isInteger(maxGuesses) ? maxGuesses : game.numberOfGuesses;
}

game.numberOfGuesses = readMaxGuesses();
startGame();

function setMaxGuesses(value) {
    game.numberOfGuesses = value;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(GUESSES_FILE, String(game.numberOfGuesses));
}

// The answer to one letter. `null` means the letter was already known.
function guess(letter) {
    if (game.incorrectGuesses.includes(letter) || game.guessedWord.includes(letter)) return null;

    let updated = false;
    const letters = game.guessedWord.split('');
    for (let i = 0; i < game.word.length; i++) {
        const character = game.word[i];
        if (!/^[A-Za-z]$/.test(character)) {
            letters[i] = character;
        } else if (character.toUpperCase() === letter) {
            letters[i] = character;
            updated = true;
        }
    }

    if (updated) {
        game.guessedWord = letters.join('');
        return `Correct! Current word: ${game.guessedWord}`;
    }

    game.incorrectGuesses.push(letter);
    game.remainingGuesses--;
    return `Wrong! Current word: ${game.guessedWord}\nIncorrect guesses: ${game.incorrectGuesses.join('')}`;
}

function isGameOver() {
    return game.remainingGuesses <= 0 || game.guessedWord === game.word;
}

function result() {
    if (game.remainingGuesses <= 0) return `Game Over! The word was: ${game.word}`;
    if (game.guessedWord === game.word) return `Congratulations! You guessed the word: ${game.word}`;
    return null;
}

// One chat line that carries no bot prefix. True when it was a hangman guess,
// so the line is not tried as a command afterwards.
function handleChat({ bot, parsed, registry, prefix }) {
    const said = String(parsed?.message ?? '').trim();
    if (!/^[A-Z]$/.test(said)) return false;

    const answer = guess(said);
    if (answer === null) return false;
    registry.reply(bot, parsed.username, answer, 'hangman', null, '@a');

    if (isGameOver()) {
        const won = game.guessedWord === game.word;
        const word = game.word;
        registry.reply(bot, parsed.username, result(), 'hangman', null, '@a');
        const handler = finishHandler;
        finishHandler = null;
        if (handler) {
            try {
                handler({ bot, username: parsed.username, uuid: parsed.uuid, won, word, registry });
            } catch { /* a bad handler must not break the game */ }
        }
        startGame();
    }
    // A guess is just a letter: it never doubles as a command.
    return true;
}

module.exports = {
    game,
    guess,
    startGame,
    setMaxGuesses,
    setFinishHandler,
    handleChat,
    isGameOver,
    result,
    GUESSES_FILE,
    WORDS_FILE
};
