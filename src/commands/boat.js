'use strict';

const { COLOR } = require('../style');

// A boat course, ported from HermitBot's BoatCoursePlugin: a rounded square is
// drawn with a closed cubic bezier curve through sixteen points, each inner
// point pushed around by the randomness, and every step fills a strip of ice
// at the player's feet. Blue ice every tenth step keeps the course readable.
//
// Arguments are the same, in the same order, with the same defaults:
//   boat [randomness 0-16, default 1] [width 0-20, default 4] [size 1-128, default 80]

const playerdata = require('../playerdata');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const off = mul => ({
    x: Math.random() * mul - mul / 2,
    y: Math.random() * mul - mul / 2
});

// The reference's own bezier step: repeated linear interpolation from the last
// control point back to the first, which is de Casteljau's algorithm.
function bezierPoint(t, points) {
    const tmp = points.map(point => ({ ...point }));
    for (let i = points.length - 1; i > 0; i--) {
        for (let k = 0; k < i; k++) {
            tmp[k] = {
                x: tmp[k].x + (tmp[k + 1].x - tmp[k].x) * t,
                y: tmp[k].y + (tmp[k + 1].y - tmp[k].y) * t
            };
        }
    }
    return tmp[0];
}

module.exports = {
    name: 'boat',
    description: 'Make a boat course',
    usage: 'boat [randomness 0-16] [width 0-20] [size 1-128]',
    level: 'public',
    hover: ['Default randomness is 1.0', 'Default width is 4', 'Default size is 80'],

    async execute(ctx) {
        const read = (index, fallback) => {
            const value = Number.parseFloat(ctx.args[index]);
            return Number.isFinite(value) ? value : fallback;
        };

        const randomness = read(0, 1.0);
        const size = read(2, 80);
        const widthArg = read(1, 4);

        if (randomness < 0 || randomness > 16) return ctx.reply('randomness must be between 0 and 16');
        if (widthArg < 0 || widthArg > 20) return ctx.reply('width must be between 0 and 20');
        if (size < 1 || size > 128) return ctx.reply('size must be between 1 and 128');

        const width = Math.floor(widthArg / 2);

        const spot = await playerdata.position(ctx, ctx.self);
        if (!spot) return ctx.reply('Failed to get your position');

        const point = (x, y) => ({ x, y });
        const withOff = (x, y) => {
            const shift = off(randomness);
            return point(x + shift.x, y + shift.y);
        };

        const curve = [
            point(0, 0), withOff(0.3333, 0), withOff(0.6666, 0), point(1, 0),
            point(1, 0), withOff(1, 0.3333), withOff(1, 0.6666), point(1, 1),
            point(1, 1), withOff(0.6666, 1), withOff(0.3333, 1), point(0, 1),
            point(0, 1), withOff(0, 0.6666), withOff(0, 0.3333), point(0, 0)
        ];

        let blue = 0;
        // The reference's magic formula that gets just about the right amount of
        // blocks placed.
        const step = 0.05 / (size / 5.0) / (randomness + 1);
        for (let t = 0.0; t < 1.0; t += step) {
            const curvePoint = bezierPoint(t, curve);
            const x = spot.x + Math.floor(curvePoint.x * size);
            const y = spot.y - 1;
            const z = spot.z + Math.floor(curvePoint.y * size);
            ctx.run(`fill ${x - width} ${y} ${z - width} ${x + width} ${y} ${z + width} `
                + `${blue++ % 10 === 0 ? 'blue_ice' : 'packed_ice'}`);
            await sleep(10);
        }

        return ctx.reply(`Created a ${width * 2} blocks wide, roughly ${size}x${size} blocks big boat course `
            + `with randomness ${randomness}`);
    }
};
