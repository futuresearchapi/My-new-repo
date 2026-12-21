'use strict';

// Trivia questions and the open question per bot. The `trivia` command and
// the automatic chat game share this, so a button or typed answer works the
// same for both.

const games = new WeakMap();

const QUESTIONS = [
    { q: 'How many sides does a hexagon have?', choices: ['5', '6', '7', '8'], answer: 1 },
    { q: 'Which planet is closest to the Sun?', choices: ['Venus', 'Earth', 'Mercury', 'Mars'], answer: 2 },
    { q: 'What is the chemical symbol for gold?', choices: ['Go', 'Gd', 'Au', 'Ag'], answer: 2 },
    { q: 'How many players are on a soccer team on the field?', choices: ['9', '10', '11', '12'], answer: 2 },
    { q: 'What is the largest ocean on Earth?', choices: ['Atlantic', 'Indian', 'Arctic', 'Pacific'], answer: 3 },
    { q: 'Which Minecraft mob explodes when close to a player?', choices: ['Zombie', 'Creeper', 'Skeleton', 'Spider'], answer: 1 },
    { q: 'How many legs does a spider have?', choices: ['6', '8', '10', '12'], answer: 1 },
    { q: 'What is the capital of Japan?', choices: ['Osaka', 'Kyoto', 'Tokyo', 'Seoul'], answer: 2 },
    { q: 'What does CPU stand for?', choices: ['Central Processing Unit', 'Computer Power Unit', 'Central Program Utility', 'Core Processing Unit'], answer: 0 },
    { q: 'Which gas do plants take from the air?', choices: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Hydrogen'], answer: 2 },
    { q: 'How many minutes are in one hour?', choices: ['30', '45', '60', '90'], answer: 2 },
    { q: 'What is the hardest natural substance?', choices: ['Iron', 'Diamond', 'Quartz', 'Gold'], answer: 1 },
    { q: 'Which animal is known as the king of the jungle?', choices: ['Tiger', 'Elephant', 'Lion', 'Gorilla'], answer: 2 },
    { q: 'What is 7 x 8?', choices: ['48', '54', '56', '64'], answer: 2 },
    { q: 'In which year did the first Minecraft release come out?', choices: ['2009', '2011', '2013', '2015'], answer: 1 },
    { q: 'What is the freezing point of water in Celsius?', choices: ['-10', '0', '10', '32'], answer: 1 },
    { q: 'Which planet has the most moons?', choices: ['Jupiter', 'Saturn', 'Uranus', 'Neptune'], answer: 1 },
    { q: 'What is the main language spoken in Brazil?', choices: ['Spanish', 'Portuguese', 'French', 'English'], answer: 1 },
    { q: 'How many bits are in a byte?', choices: ['4', '8', '16', '32'], answer: 1 },
    { q: 'Which tool is used to mine diamond in Minecraft?', choices: ['Stone pickaxe', 'Iron pickaxe', 'Diamond pickaxe', 'Any pickaxe'], answer: 2 }
];

function label(index) {
    return String.fromCharCode(65 + index);
}

function parseAnswer(value) {
    const text = String(value || '').trim().toLowerCase();
    if (!text) return -1;
    if (/^[a-d]$/.test(text)) return text.charCodeAt(0) - 97;
    if (/^[1-4]$/.test(text)) return Number(text) - 1;
    return -1;
}

function pickQuestion() {
    return QUESTIONS[Math.floor(Math.random() * QUESTIONS.length)];
}

function questionParts(item, prefix = '') {
    const parts = [
        { text: 'Trivia: ', color: 'gold', bold: true },
        { text: `${item.q}\n`, color: 'yellow' }
    ];
    item.choices.forEach((choice, index) => {
        parts.push({
            text: `[${label(index)}]`,
            color: 'aqua',
            click: { action: 'suggest_command', value: `${prefix}trivia ${label(index)}` },
            hover: { text: 'Pick this answer' }
        });
        parts.push({ text: ` ${choice}${index < item.choices.length - 1 ? '   ' : ''}`, color: 'gray' });
    });
    return parts;
}

// options.onCorrect(result) and options.onWrong(result) are called once when
// the answer closes the question; result has item, correct and player.
function start(bot, options = {}) {
    const item = pickQuestion();
    games.set(bot, {
        item,
        onCorrect: typeof options.onCorrect === 'function' ? options.onCorrect : null,
        onWrong: typeof options.onWrong === 'function' ? options.onWrong : null
    });
    return item;
}

function current(bot) {
    return games.get(bot) || null;
}

function stop(bot) {
    return games.delete(bot);
}

function answer(bot, value, player = null) {
    const game = games.get(bot);
    if (!game) return { status: 'none' };
    const picked = parseAnswer(value);
    if (picked < 0) return { status: 'bad' };
    games.delete(bot);
    const correct = picked === game.item.answer;
    const callback = correct ? game.onCorrect : game.onWrong;
    if (callback) {
        try {
            callback({ item: game.item, correct, player });
        } catch { /* a bad callback must not break the game */ }
    }
    return { status: correct ? 'correct' : 'wrong', item: game.item };
}

module.exports = {
    QUESTIONS,
    label,
    parseAnswer,
    pickQuestion,
    questionParts,
    start,
    current,
    stop,
    answer
};
