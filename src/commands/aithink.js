'use strict';

// Show the thinking behind the AI's last reply. Trusted and higher only: the
// `[show thinking]` button is sent privately to trusted players, and this
// command checks the rank again when the button is clicked.

const ai = require('./ai');

module.exports = {
    name: 'aithink',
    aliases: ['aithinking'],
    description: 'Show the thinking behind the AI\'s last reply',
    usage: 'aithink',
    level: 'trusted',

    async execute(ctx) {
        const entry = ai.thinkingFor(ctx);
        if (!entry) {
            return ctx.reply('No thinking is saved for you. Ask the AI something first.');
        }

        const lines = String(entry.text).split(/\n+/).map(line => line.trim()).filter(Boolean);
        ctx.reply(`&b[ai thinking]&r &7${lines.length} line${lines.length === 1 ? '' : 's'} from the last reply`);
        for (const line of lines.slice(0, 80)) ctx.reply(`&7${line.slice(0, 800)}`);
        if (lines.length > 80) ctx.reply(`&7... ${lines.length - 80} more line(s) not shown.`);
    }
};
