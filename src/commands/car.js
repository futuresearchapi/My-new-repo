'use strict';

// Spawn or clear a car from Command-Casual's car creation, or one of its other
// bodies: `car tank` (the tank model and its trident shell) and `car mario`
// (the same car with a Mario Kart body). The vehicles are built and driven by
// src/cars.js through the core command blocks.
module.exports = {
    name: 'car',
    description: 'Spawn a drivable car, tank or Mario Kart at your position',
    usage: 'car [clear | tank [clear] | mario [clear]]',
    level: 'public',
    hover: 'car          spawn your car\ncar tank     spawn a tank\ncar mario    spawn a Mario Kart\ncar clear    remove your vehicle',

    async execute(ctx) {
        const cars = ctx.bot?.cars;
        if (!cars) return ctx.reply('Cars are not available.');

        const sub = String(ctx.args?.[0] || '').toLowerCase();
        if (sub === 'clear' || sub === 'remove') {
            const cleared = cars.clear(ctx.username, ctx.uuid || null);
            return ctx.reply(cleared ? 'Cleared your car.' : 'You have no car.');
        }

        let kind = 'car';
        let next = 1;
        if (sub === 'tank') {
            kind = 'tank';
        } else if (sub === 'mario' || sub === 'kart' || sub === 'mariokart') {
            kind = 'mario';
        } else if (sub) {
            return (typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`));
        }

        const second = String(ctx.args?.[next] || '').toLowerCase();
        if (second === 'clear' || second === 'remove') {
            const cleared = cars.clear(ctx.username, ctx.uuid || null);
            const label = kind === 'tank' ? 'tank' : (kind === 'mario' ? 'Mario Kart' : 'car');
            return ctx.reply(cleared ? `Cleared your ${label}.` : `You have no ${label}.`);
        }
        if (ctx.args?.length > next) {
            return (typeof ctx.help === 'function'
                ? ctx.help(this.name)
                : ctx.reply(`Usage: ${ctx.prefix || ''}${this.usage}`));
        }

        const result = await cars.spawn(ctx.account || ctx.username, ctx.uuid || null, ctx.self || ctx.username, kind);
        if (!result.ok) return ctx.reply(result.error || `Could not spawn the ${kind === 'car' ? 'car' : kind}.`);
        const label = kind === 'tank' ? 'tank' : (kind === 'mario' ? 'Mario Kart' : 'car');
        return ctx.reply(`Spawned a ${label} for ${result.name}.`);
    }
};
