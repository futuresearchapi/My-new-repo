'use strict';

// `import <name>` renders a model as block displays at the bot.
// Supports:
//   - data/models/<name>.json : array of {x,y,z,block|color,scale}
//   - data/models/<name>.obj  : a real 3D model (with optional .mtl), voxelized
// `import off <name>` removes them. `import list` lists available models.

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
    ['sand', 219, 207, 163], ['glass', 180, 210, 220],
    ['red_concrete', 142, 33, 33], ['blue_concrete', 44, 46, 143]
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

function modelsDir() { return path.join(process.cwd(), 'data', 'models'); }

// ---- OBJ / MTL parsing ----------------------------------------------------
function parseMtl(text) {
    const mats = {};
    let cur = null;
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(/\s+/);
        const key = parts[0];
        if (key === 'newmtl') { cur = parts[1]; mats[cur] = { r: 200, g: 200, b: 200 }; }
        else if (key === 'Kd' && cur) {
            mats[cur] = { r: Math.round(parseFloat(parts[1]) * 255),
                          g: Math.round(parseFloat(parts[2]) * 255),
                          b: Math.round(parseFloat(parts[3]) * 255) };
        }
    }
    return mats;
}

function parseObj(text) {
    const verts = [];
    const tris = []; // {a,b,c, mat}
    let mat = null;
    const mats = {};
    // material library resolved by caller
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(/\s+/);
        const key = parts[0];
        if (key === 'v') {
            verts.push({ x: parseFloat(parts[1]), y: parseFloat(parts[2]), z: parseFloat(parts[3]) });
        } else if (key === 'usemtl') {
            mat = parts[1];
        } else if (key === 'f') {
            // triangulate fan
            const idxs = parts.slice(1).map(tok => {
                const i = parseInt(tok.split('/')[0], 10);
                return i < 0 ? verts.length + i : i - 1;
            });
            for (let i = 1; i + 1 < idxs.length; i++) {
                tris.push({ a: idxs[0], b: idxs[i], c: idxs[i + 1], mat });
            }
        }
    }
    return { verts, tris };
}

// ---- Voxelization (solid, via ray casting along +Y) ------------------------
function voxelizeObj(objText, mtlText) {
    const { verts, tris } = parseObj(objText);
    const mats = mtlText ? parseMtl(mtlText) : {};
    // normalize
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const v of verts) {
        minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x);
        minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y);
        minZ = Math.min(minZ, v.z); maxZ = Math.max(maxZ, v.z);
    }
    const dim = Math.max(maxX - minX, maxY - minY, maxZ - minZ) || 1;
    const TARGET = 16;
    const scale = TARGET / dim;
    const nv = verts.map(v => ({
        x: (v.x - minX) * scale,
        y: (v.y - minY) * scale,
        z: (v.z - minZ) * scale
    }));
    const W = Math.ceil((maxX - minX) * scale) + 1;
    const H = Math.ceil((maxY - minY) * scale) + 1;
    const D = Math.ceil((maxZ - minZ) * scale) + 1;
    // cap
    const cap = 24;
    const w = Math.min(W, cap), h = Math.min(H, cap), d = Math.min(D, cap);

    // triangles in voxel space
    const T = tris.map(t => ({
        a: nv[t.a], b: nv[t.b], c: nv[t.c],
        color: (mats[t.mat] || { r: 180, g: 180, b: 180 })
    }));

    // ray-triangle intersection (Moller-Trumbore), ray along +Y at (x+0.5, *, z+0.5)
    function intersectY(tri, x, z) {
        const { a, b, c } = tri;
        const e1 = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
        const e2 = { x: c.x - a.x, y: c.y - a.y, z: c.z - a.z };
        // ray dir = (0,1,0); pvec = dir x e2 = (-e2.z, 0, e2.x)
        const px = -e2.z, py = 0, pz = e2.x;
        const det = e1.x * px + e1.y * py + e1.z * pz;
        if (Math.abs(det) < 1e-9) return null;
        const inv = 1 / det;
        const tvec = { x: x + 0.5 - a.x, y: 0 - a.y, z: z + 0.5 - a.z }; // ray origin y arbitrary; use param
        // Actually ray origin is (x+0.5, -inf, z+0.5); we solve for y. Use standard: t = (origin - a) dot pvec * inv, but origin y cancels via qvec.
        const u = (tvec.x * px + tvec.y * py + tvec.z * pz) * inv;
        if (u < 0 || u > 1) return null;
        const qvec = {
            x: tvec.y * e1.z - tvec.z * e1.y,
            y: tvec.z * e1.x - tvec.x * e1.z,
            z: tvec.x * e1.y - tvec.y * e1.x
        };
        const v = ( (x+0.5 - a.x) * 0 + 0 + (z+0.5 - a.z) * 0 ) ; // placeholder
        // v = qvec dot dir (0,1,0) * inv
        const vv = qvec.y * inv;
        if (vv < 0 || u + vv > 1) return null;
        // t = qvec dot e2 * inv  (distance along dir = y)
        const t = (qvec.x * e2.x + qvec.y * e2.y + qvec.z * e2.z) * inv;
        // t is the y coordinate of hit (since dir is unit Y and origin y=0? we used tvec with origin y=0? Need origin at y=0)
        // Recompute t properly: t = ((origin - a) . qvec?) Let's redo below.
        return t;
    }

    // Simpler robust approach: for each triangle, instead of ray, just mark surface voxels,
    // then fill interior per (x,z) by scanning y.
    // We'll collect hit y's per (x,z) by testing each triangle for intersection with vertical line.
    const hits = Array.from({ length: w }, () => Array.from({ length: d }, () => []));
    for (const tri of T) {
        // bounding box of triangle in voxel space
        const xs = [tri.a.x, tri.b.x, tri.c.x];
        const ys = [tri.a.y, tri.b.y, tri.c.y];
        const zs = [tri.a.z, tri.b.z, tri.c.z];
        const x0 = Math.max(0, Math.floor(Math.min(...xs)));
        const x1 = Math.min(w - 1, Math.ceil(Math.max(...xs)));
        const z0 = Math.max(0, Math.floor(Math.min(...zs)));
        const z1 = Math.min(d - 1, Math.ceil(Math.max(...zs)));
        for (let x = x0; x <= x1; x++) {
            for (let z = z0; z <= z1; z++) {
                // intersect vertical line (x+0.5, *, z+0.5) with triangle
                const yh = intersectVertical(tri, x + 0.5, z + 0.5);
                if (yh !== null) hits[x][z].push({ y: yh, color: tri.color });
            }
        }
    }

    function intersectVertical(tri, x, z) {
        const { a, b, c } = tri;
        // barycentric / plane
        const e1x = b.x - a.x, e1y = b.y - a.y, e1z = b.z - a.z;
        const e2x = c.x - a.x, e2y = c.y - a.y, e2z = c.z - a.z;
        // normal
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        if (Math.abs(ny) < 1e-9) return null; // parallel to Y
        // plane: n . (P - a) = 0; P = (x, y, z)
        const t = (nx * (x - a.x) + ny * (0 - a.y) + nz * (z - a.z)) / ny;
        // t = y such that ... solve: ny*(y - a.y) + nx*(x-a.x)+nz*(z-a.z)=0
        const y = a.y - (nx * (x - a.x) + nz * (z - a.z)) / ny;
        // check inside triangle via barycentric in 3D (project to xz)
        const denom = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
        if (Math.abs(denom) < 1e-9) return null;
        const u = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / denom;
        const v = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / denom;
        if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) return null;
        return y;
    }

    // fill
    const grid = []; // array of {block} or null
    for (let x = 0; x < w; x++) {
        grid[x] = [];
        for (let y = 0; y < h; y++) {
            grid[x][y] = new Array(d).fill(null);
        }
    }
    for (let x = 0; x < w; x++) {
        for (let z = 0; z < d; z++) {
            const hs = hits[x][z].map(h => h.y).sort((a, b) => a - b);
            const colors = hits[x][z];
            // pair intersections
            for (let i = 0; i + 1 < hs.length; i += 2) {
                const y0 = Math.max(0, Math.ceil(hs[i]));
                const y1 = Math.min(h - 1, Math.floor(hs[i + 1]));
                // pick color from the triangle at lower intersection
                const lower = hits[x][z].reduce((acc, cur) => (Math.abs(cur.y - hs[i]) < Math.abs(acc.y - hs[i]) ? cur : acc), hits[x][z][0]);
                const block = nearestBlock(lower.color.r, lower.color.g, lower.color.b);
                for (let y = y0; y <= y1; y++) {
                    grid[x][y][z] = block;
                }
            }
        }
    }

    // convert to voxel list (centered, origin at 0)
    const voxels = [];
    for (let x = 0; x < w; x++) {
        for (let y = 0; y < h; y++) {
            for (let z = 0; z < d; z++) {
                if (grid[x][y][z]) {
                    voxels.push({ x, y, z, block: grid[x][y][z] });
                }
            }
        }
    }
    // center
    const cx = w / 2, cy = 0, cz = d / 2;
    return voxels.map(v => ({ x: v.x - cx, y: v.y, z: v.z - cz, block: v.block }));
}

module.exports = {
    name: 'import',
    aliases: ['imp'],
    description: 'Render a 3D model or voxel JSON as block displays at the bot',
    usage: 'import <name> | import off <name> | import list',
    level: 'trusted',
    ai: 'import <name>: renders data/models/<name>.json or .obj as block displays at the bot. import off <name>: removes. import list: lists models. Trusted rank.',

    async execute(ctx) {
        const first = String(ctx.args[0] || '').trim();
        if (first.toLowerCase() === 'list') {
            let files = [];
            try { files = fs.readdirSync(modelsDir()); } catch { files = []; }
            const names = new Set(files.map(f => f.replace(/\.(json|obj|mtl)$/, '')).filter(Boolean));
            if (!names.size) return ctx.reply('No models in data/models/.');
            return ctx.reply('Models: ' + [...names].join(', '));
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

        const dir = modelsDir();
        const objPath = path.join(dir, name + '.obj');
        const jsonPath = path.join(dir, name + '.json');

        const tag = `vbot_import_${name}`;
        ctx.run(`kill @e[type=minecraft:block_display,tag=${tag}]`);

        let voxels = null;
        if (fs.existsSync(objPath)) {
            const objText = fs.readFileSync(objPath, 'utf8');
            let mtlText = null;
            const mtlPath = path.join(dir, name + '.mtl');
            if (fs.existsSync(mtlPath)) mtlText = fs.readFileSync(mtlPath, 'utf8');
            // also handle mtllib reference
            const mtllibMatch = objText.match(/^mtllib\s+(.+)$/m);
            if (mtllibMatch && !mtlText) {
                const ref = path.join(dir, mtllibMatch[1].trim());
                if (fs.existsSync(ref)) mtlText = fs.readFileSync(ref, 'utf8');
            }
            voxels = voxelizeObj(objText, mtlText);
        } else if (fs.existsSync(jsonPath)) {
            let raw;
            try { raw = fs.readFileSync(jsonPath, 'utf8'); } catch { return ctx.reply(`Cannot read ${jsonPath}`); }
            let arr;
            try { arr = JSON.parse(raw); } catch (e) { return ctx.reply('Invalid JSON: ' + e.message); }
            if (!Array.isArray(arr)) return ctx.reply('Model must be a JSON array.');
            voxels = arr.filter(v => v && typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number')
                .map(v => {
                    const scale = (typeof v.scale === 'number' && v.scale > 0) ? v.scale : 1;
                    let block = v.block ? String(v.block).replace(/^minecraft:/, '') : null;
                    if (!block && v.color) block = colorToBlock(v.color);
                    if (!block) block = 'stone';
                    return { x: v.x * scale, y: v.y * scale, z: v.z * scale, block };
                });
        } else {
            return ctx.reply(`Model file not found: ${objPath} or ${jsonPath}`);
        }

        const botName = (ctx.bot && ctx.bot.server && ctx.bot.server.username) || '';
        const at = botName ? `execute at ${botName} run ` : '';

        let count = 0;
        for (const v of voxels) {
            const cmd = `${at}summon minecraft:block_display ~ ~ ~ {Tags:["${tag}"],block_state:{Name:"minecraft:${v.block}"},transformation:{translation:[${Number(v.x).toFixed(3)}f,${Number(v.y).toFixed(3)}f,${Number(v.z).toFixed(3)}f],scale:[1f,1f,1f]},brightness:{sky:15,block:15}}`;
            ctx.run(cmd);
            count++;
        }
        return ctx.reply(`Imported ${count} blocks as model ${name}.`);
    }
};
