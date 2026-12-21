'use strict';

// Trivia. `trivia` asks a random question, `trivia <a-d>` answers it, and
// `trivia stop` drops the current question. Choice letters are clickable.

const trivia = require('../trivia');

module.exports = {
    name: 'trivia',
    aliases: ['quiz'],
    description: 'Answer a random trivia question',
    usage: 'trivia [start|stop|<a-d>]',
    level: 'public',

    async execute(ctx) {
        const arg = String(ctx.args[0] || '').trim();
        const bot = ctx.bot || {};

        if (arg.toLowerCase() === 'stop') {
            trivia.stop(bot);
            return ctx.reply('Trivia stopped.');
        }

        if (!arg) {
            const item = trivia.start(bot);
            return ctx.reply(trivia.questionParts(item, ctx.prefix || ''));
        }

        const result = trivia.answer(bot, arg, {
            name: ctx.account || ctx.username,
            uuid: ctx.uuid
        });
        if (result.status === 'none') return ctx.reply('No trivia question is open. Run trivia to get one.');
        if (result.status === 'bad') {
            return (typeof ctx.help === 'function' ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`));
        }

        const { item } = result;
        if (result.status === 'correct') {
            return ctx.reply(`&aCorrect! &fThe answer is ${trivia.label(item.answer)}: ${item.choices[item.answer]}.`);
        }
        return ctx.reply(`&cWrong. &fThe answer is ${trivia.label(item.answer)}: ${item.choices[item.answer]}.`);
    }
};
