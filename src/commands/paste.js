'use strict';

const { COLOR } = require('../style');

// Named text kept in the database and read back in chat, the way plobot's paste
// works: no arguments lists what is stored, one argument shows a paste, and two
// or more create or replace one. Nothing is ever deleted by a reader, and
// replacing a paste you did not write needs admin.
//
// Pastes are for notes that have to be readable in game - a config line, a
// command someone keeps retyping - not for files: the content is one line and
// the count is capped.

const { LEVEL } = require('../permissions');

const NAME = /^[A-Za-z0-9_.-]{1,24}$/;
const MAX_CONTENT = 400;
const MAX_PASTES = 200;
const LIST_LIMIT = 24;

module.exports = {
    name: 'paste',
    description: 'Named notes: list, read, create or replace, delete',
    usage: 'paste [name [content...]] | paste del <name>',
    level: 'public',

    async execute(ctx) {
        const store = ctx.store;
        if (!store || typeof store.getPaste !== 'function') {
            return ctx.reply('Paste storage is not loaded.');
        }

        const mention = name => `${ctx.prefix}paste ${name}`;
        const [first, ...rest] = ctx.args;

        if (!first) {
            const pastes = store.pasteNames();
            if (!pastes.length) {
                return ctx.reply(`No pastes yet. Create one with ${ctx.prefix}paste <name> <content>.`);
            }
            const shown = pastes
                .slice(0, LIST_LIMIT)
                .map(paste => `&b${paste.name}&7 ${paste.size}b by ${paste.author}`);
            if (pastes.length > LIST_LIMIT) shown.push(`... and ${pastes.length - LIST_LIMIT} more`);
            return ctx.reply(`&7pastes (&f${pastes.length}&7):\n${shown.join('\n')}`);
        }

        const sub = String(first).toLowerCase();
        if (sub === 'del' || sub === 'delete' || sub === 'remove') {
            const name = String(rest[0] || '');
            if (!NAME.test(name)) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            const paste = store.getPaste(name);
            if (!paste) return ctx.reply(`No paste named ${name}.`);
            const author = String(paste.author || '').toLowerCase();
            if (ctx.level < LEVEL.ADMIN && author !== String(ctx.username || '').toLowerCase()) {
                return ctx.reply(`${name} was written by ${paste.author}; only an admin can delete it.`);
            }
            store.deletePaste(name);
            return ctx.reply(`Deleted ${name}.`);
        }

        if (!NAME.test(first)) return ctx.reply(`A paste name is letters, numbers, _ . - (${first} is not).`);

        const content = rest.join(' ').trim();

        if (!content) {
            const paste = store.getPaste(first);
            if (!paste) return ctx.reply(`No paste named ${first}. ${mention(first)} <content> creates it.`);
            return ctx.reply(`&b${paste.name}&7 by ${paste.author}:\n&f${paste.content}`);
        }

        if (ctx.level < LEVEL.TRUSTED) {
            return ctx.reply('Creating a paste needs the trusted rank.');
        }
        if (content.length > MAX_CONTENT) {
            return ctx.reply(`Keep a paste under ${MAX_CONTENT} characters (this one is ${content.length}).`);
        }

        const existing = store.getPaste(first);
        if (!existing && store.pasteNames().length >= MAX_PASTES) {
            return ctx.reply(`There are already ${MAX_PASTES} pastes; delete one first.`);
        }

        store.putPaste(first, content, ctx.username || 'unknown');
        return ctx.reply(existing ? `Replaced ${first}.` : `Created ${first}. Read it with ${mention(first)}.`);
    }
};
