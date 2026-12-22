'use strict';

// `bruhify <text>` shows the text above everyone's hotbar (the action bar) in a
// rainbow that cycles over time. Running it again replaces the old title, and
// running it with no arguments clears it. One loop runs per bot, because the
// title is sent to @a and there is nothing per player to keep apart.

const tellraw = require('../minecraft/tellraw');

// Ten frames a second looks like a smooth slide on the client.
const TICK_MS = 100;
const OFFSET_STEP = 10;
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

// Everyone on the server reads the same title, so one command reaches them all.
const TARGET = '@a';

function stopLoop(bot) {
    if (bot.bruhifyTimer) clearInterval(bot.bruhifyTimer);
    bot.bruhifyTimer = null;
}

module.exports = {
    name: 'bruhify',
    description: 'Show rainbow text above everyone\'s hotbar (no text clears it)',
    usage: 'bruhify [text]',
    level: 'public',

    async execute(ctx) {
        const bot = ctx.bot;
        const version = bot?.client?.version || ctx.client?.version || ctx.config?.minecraft?.version || null;

        // An older loop goes before anything new is sent, so two loops never
        // fight over the same action bar.
        stopLoop(bot);

        const text = String(ctx.argString ?? (ctx.args || []).join(' ')).trim();
        if (!text) {
            const sent = ctx.run(`title ${TARGET} actionbar ${tellraw.payload({ text: '' }, version)}`);
            if (sent === false) return ctx.reply('Core is not ready; the title was not cleared.');
            return ctx.reply('Cleared the title above the hotbar.');
        }

        let offset = 0;
        const send = () => {
            if (bot.destroyed) {
                stopLoop(bot);
                return;
            }
            const ok = ctx.run(`title ${TARGET} actionbar ${tellraw.payload(rainbowParts(text, offset), version)}`);
            if (ok === false) {
                stopLoop(bot);
                return;
            }
            offset = (offset + OFFSET_STEP) % 360;
        };

        // The first frame goes out with the command; only a frame the core
        // accepted starts the repeat.
        const first = ctx.run(`title ${TARGET} actionbar ${tellraw.payload(rainbowParts(text, 0), version)}`);
        if (first === false) return ctx.reply('Core is not ready; the title was not shown.');

        offset = OFFSET_STEP;
        bot.bruhifyTimer = setInterval(send, TICK_MS);
        bot.bruhifyTimer.unref?.();

        return ctx.reply(`Showing "${text}" above the hotbar for everyone.`);
    }
};
