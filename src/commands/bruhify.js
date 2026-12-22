'use strict';

// `bruhify <text>` shows the text above the player's hotbar (the action bar) in
// a rainbow that cycles over time. Running it again replaces the old title, and
// running it with no arguments clears it. The timer lives on the bot so each
// player has one loop at most.

const tellraw = require('../minecraft/tellraw');

const TICK_MS = 200;
const OFFSET_STEP = 25;
const CHAR_STEP = 25;

function hslToHex(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs((h / 60) % 2 - 1));
    const m = l - c / 2;
    let r = 0;
    let g = 0;
    let b = 0;
    if (h < 60) [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    return [r, g, b]
        .map(value => Math.round((value + m) * 255).toString(16).padStart(2, '0'))
        .join('');
}

function rainbowParts(text, offset) {
    return [...String(text)].map((char, index) => ({
        text: char,
        color: `#${hslToHex((offset + index * CHAR_STEP) % 360, 1, 0.5)}`
    }));
}

function loopsFor(bot) {
    if (!(bot.bruhTitles instanceof Map)) bot.bruhTitles = new Map();
    return bot.bruhTitles;
}

module.exports = {
    name: 'bruhify',
    description: 'Show rainbow text above your hotbar (no text clears it)',
    usage: 'bruhify [text]',
    level: 'public',

    async execute(ctx) {
        const bot = ctx.bot;
        const version = bot?.client?.version || ctx.client?.version || ctx.config?.minecraft?.version || null;
        const target = ctx.self || ctx.username || '@p';
        const key = String(ctx.uuid || ctx.username || target).toLowerCase();
        const loops = loopsFor(bot);

        // Replace an older loop for this player before anything new is sent.
        if (loops.has(key)) {
            clearInterval(loops.get(key));
            loops.delete(key);
        }

        const text = String(ctx.argString ?? (ctx.args || []).join(' ')).trim();
        if (!text) {
            const sent = ctx.run(`title ${target} actionbar ${tellraw.payload({ text: '' }, version)}`);
            if (sent === false) return ctx.reply('Core is not ready; the title was not cleared.');
            return ctx.reply('Cleared the title above your hotbar.');
        }

        let offset = 0;
        const send = () => {
            if (bot.destroyed) {
                stop();
                return;
            }
            const ok = ctx.run(`title ${target} actionbar ${tellraw.payload(rainbowParts(text, offset), version)}`);
            if (ok === false) {
                stop();
                return;
            }
            offset = (offset + OFFSET_STEP) % 360;
        };
        let timer = null;
        const stop = () => {
            if (timer) clearInterval(timer);
            timer = null;
            loops.delete(key);
        };

        // The first frame goes out with the command; only a frame the core
        // accepted starts the repeat.
        const first = ctx.run(`title ${target} actionbar ${tellraw.payload(rainbowParts(text, 0), version)}`);
        if (first === false) return ctx.reply('Core is not ready; the title was not shown.');

        offset = OFFSET_STEP;
        timer = setInterval(send, TICK_MS);
        timer.unref?.();
        loops.set(key, timer);

        return ctx.reply(`Showing "${text}" above your hotbar.`);
    }
};
