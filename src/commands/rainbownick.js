'use strict';

// `rainbownick <name>` gives the player who ran it a rainbow name of their own.
// The gradient is built here, one hex colour per letter over a random slice of
// the rainbow, and set through Essentials' /nick as that player with /sudo, so
// a player can only ever change themselves.

const NAME_MAX = 16;
const ARC_MIN = 40;
const ARC_MAX = 140;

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

module.exports = {
    name: 'rainbownick',
    description: 'Give yourself a rainbow-colored name',
    usage: 'rainbownick <name>',
    level: 'public',

    async execute(ctx) {
        const name = String(ctx.argString ?? (ctx.args || []).join(' ')).trim();
        if (!name) {
            return typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`);
        }
        if (name.length > NAME_MAX) {
            return ctx.reply(`Keep the name to ${NAME_MAX} characters or fewer.`);
        }
        if (/[&\u00a7]/.test(name)) {
            return ctx.reply('The name cannot contain color codes.');
        }

        // The player who asked, by account name: Essentials' /nick needs a name
        // it can resolve, not a nick or a renamed profile.
        const target = String(ctx.account || ctx.username || '').trim();
        if (!/^[A-Za-z0-9_]{1,16}$/.test(target)) {
            return ctx.reply('Could not find your player name.');
        }

        const chars = [...name];
        const start = Math.random() * 360;
        const span = ARC_MIN + Math.random() * (ARC_MAX - ARC_MIN);
        const colors = chars.map((char, index) => {
            const t = chars.length === 1 ? 0 : index / (chars.length - 1);
            return hslToHex((start + span * t) % 360, 1, 0.5);
        });
        const nick = chars.map((char, index) => `&#${colors[index]}${char}`).join('');

        const sent = ctx.run(`sudo ${target} nick ${nick}`);
        if (sent === false) return ctx.reply('Core is not ready; your name was not changed.');

        return ctx.reply([
            { text: 'Your name is now ', color: 'gray' },
            ...chars.map((char, index) => ({ text: char, color: `#${colors[index]}` }))
        ]);
    }
};
