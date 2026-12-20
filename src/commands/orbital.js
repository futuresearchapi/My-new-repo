'use strict';

// Give the two Orbital Strike Cannon rods. Right-click a rod to call a strike
// at the block you look at. The shots are run by src/orbital.js through the
// core command blocks.
module.exports = {
    name: 'orbital',
    aliases: ['strike', 'orbitalstrike', 'cannon'],
    description: 'Get the Orbital Strike Cannon rods (Stab Shot and Nuke Shot)',
    usage: 'orbital [clear]',
    level: 'public',
    hover: 'orbital        get the Stab Shot and Nuke Shot rods\norbital clear  remove your rods',

    async execute(ctx) {
        const orbital = ctx.bot?.orbital;
        if (!orbital) return ctx.reply('The orbital cannon is not available.');

        const sub = String(ctx.args?.[0] || '').toLowerCase();
        if (sub === 'clear' || sub === 'remove') {
            const cleared = orbital.clear(ctx.username, ctx.uuid || null);
            return ctx.reply(cleared ? 'Removed your orbital rods.' : 'You have no orbital rods.');
        }
        if (sub) {
            return (typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`));
        }

        const result = orbital.give(ctx.account || ctx.username, ctx.uuid || null);
        if (!result.ok) return ctx.reply(result.error || 'Could not give the orbital rods.');
        return ctx.reply(`Gave ${result.name} the Stab Shot and Nuke Shot. Right-click a rod to fire.`);
    }
};
