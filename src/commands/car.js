'use strict';

// Spawn or clear the car from Command-Casual's car creation. The car itself is
// built and driven by src/cars.js through the core command blocks.
module.exports = {
    name: 'car',
    description: 'Spawn a drivable car at your position',
    usage: 'car [clear]',
    level: 'public',
    hover: 'car        spawn your car\ncar clear  remove your car',

    async execute(ctx) {
        const cars = ctx.bot?.cars;
        if (!cars) return ctx.reply('Cars are not available.');

        const sub = String(ctx.args?.[0] || '').toLowerCase();
        if (sub === 'clear' || sub === 'remove') {
            const cleared = cars.clear(ctx.username, ctx.uuid || null);
            return ctx.reply(cleared ? 'Cleared your car.' : 'You have no car.');
        }
        if (sub) {
            return (typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`));
        }

        const result = await cars.spawn(ctx.account || ctx.username, ctx.uuid || null, ctx.self || ctx.username);
        if (!result.ok) return ctx.reply(result.error || 'Could not spawn the car.');
        return ctx.reply(`Spawned a car for ${result.name}.`);
    }
};
