'use strict';

// `import <name>` renders a voxel model stored as JSON in data/models/<name>.json
// as block displays at the bot's position. `import off <name>` removes them.
// `import list` lists available models.
//
// Model file format: a JSON array of objects:
//   { "x": 0, "y": 0, "z": 0, "block": "minecraft:stone" }
// or { "x":0, "y":0, "z":0, "color": "#ff0000" } (nearest block is picked).
// Optional: "scale" (number, default 1).

const fs = require('node:fs');
const path = require('node:path');

const NAME = /^[A-Za-z0-9_-]{1,32}$/;

const PALETTE = [
    ['white_wool', 234, 236, 230], ['light_gray_wool', 142, 142, 134],
    ['gray_wool', 62, 66, 71], ['black_wool', 20, 21, 26],
    ['brown_wool', 114, 71, 40], ['red_wool', 160, 39, 34],
    ['orange_wool', 240, 118, 19], ['yellow_wool', 248, 197, 39],
    ['lime_wool', 93, 168, 24], ['green_wool', 73, 91, 36],
    ['cyan_wool', 21, 119, 136], ['light_blue_wool', 58, 142, 217],
    ['blue_wool', 53, 57, 157], ['purple_wool', 107, 45, 157],
    ['magenta_wool', 189, 68, 174], ['pink_wool', 237, 141, 163],
    ['white_concrete', 207, 213, 214], ['stone', 127, 127, 127],
    ['quartz_block', 236, 232, 224], ['iron_block', 220, 220, 224],
    ['gold_block', 249, 236, 79], ['coal_block', 16, 19, 24],
    ['oak_planks', 164, 127, 78], ['terracotta', 150, 92, 66],
    ['sand', 219, 207, 163], ['glass', 180, 210, 220]
];

function nearestBlock(r, g, b) {
    let best = PALETTE[0][0];
    let bestD = Infinity;
    for (const [name, pr, pg, pb] of PALETTE) {
        const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
        if (d < bestD) { bestD = d; best = name; }
    }
    return best;
}

function colorToBlock(color) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(color).trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return nearestBlock((n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
}

function modelsDir() {
    return path.join(process.cwd(), 'data', 'models');
}

module.exports = {
    name: 'import',
    aliases: ['imp'],
    description: 'Render a voxel model JSON file as block displays at the bot',
    usage: 'import <name> | import off <name> | import list',
    level: 'trusted',
    ai: 'import <name>: renders the voxel model in data/models/<name>.json as block displays at the bot. import off <name>: removes it. import list: lists models. Trusted rank.',

    async execute(ctx) {
        const first = String(ctx.args[0] || '').trim();
        if (first.toLowerCase() === 'list') {
            let files = [];
            try { files = fs.readdirSync(modelsDir()).filter(f => f.endsWith('.json')); } catch { files = []; }
            if (!files.length) return ctx.reply('No models in data/models/.');
            return ctx.reply('Models: ' + files.map(f => f.replace(/\.json$/, '')).join(', '));
        }
        if (first.toLowerCase() === 'off') {
            const name = String(ctx.args[1] || '').trim();
            if (!NAME.test(name)) return ctx.reply('Usage: ' + ctx.prefix + this.usage);
            const tag = `vbot_import_${name}`;
            ctx.run(`kill @e[type=minecraft:block_display,tag=${tag}]`);
            return ctx.reply(`Removed model ${name}.`);
        }
        const name = first;
        if (!NAME.test(name)) return ctx.reply('Usage: ' + ctx.prefix + this.usage);

        const file = path.join(modelsDir(), name + '.json');
        let raw;
        try { raw = fs.readFileSync(file, 'utf8'); } catch { return ctx.reply(`Model file not found: ${file}`); }
        let voxels;
        try { voxels = JSON.parse(raw); } catch (e) { return ctx.reply('Invalid JSON: ' + e.message); }
        if (!Array.isArray(voxels)) return ctx.reply('Model must be a JSON array.');

        const tag = `vbot_import_${name}`;
        ctx.run(`kill @e[type=minecraft:block_display,tag=${tag}]`);

        const botName = (ctx.bot && ctx.bot.server && ctx.bot.server.username) || '';
        const at = botName ? `execute at ${botName} run ` : '';

        let count = 0;
        for (const v of voxels) {
            if (!v || typeof v.x !== 'number' || typeof v.y !== 'number' || typeof v.z !== 'number') continue;
            const scale = (typeof v.scale === 'number' && v.scale > 0) ? v.scale : 1;
            let block = v.block ? String(v.block).replace(/^minecraft:/, '') : null;
            if (!block && v.color) block = colorToBlock(v.color);
            if (!block) block = 'stone';
            const x = Number(v.x);
            const y = Number(v.y);
            const z = Number(v.z);
            const cmd = `${at}summon minecraft:block_display ~ ~ ~ {Tags:["${tag}"],block_state:{Name:"minecraft:${block}"},transformation:{translation:[${x.toFixed(3)}f,${y.toFixed(3)}f,${z.toFixed(3)}f],scale:[${scale}f,${scale}f,${scale}f]},brightness:{sky:15,block:15}}`;
            ctx.run(cmd);
            count++;
        }
        return ctx.reply(`Imported ${count} blocks as model ${name}.`);
    }
};
