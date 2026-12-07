'use strict';

// `km <player>`: give the player invisibility and rebuild their skin as a 3D
// voxel statue made of block displays. `km off [player]` removes the
// invisibility and kills every display that belongs to them.
//
// The skin is fetched from Mojang, decoded, and each visible surface pixel
// becomes one block display coloured by the nearest block in a small palette.

const NAME = /^[A-Za-z0-9_]{1,16}$/;

const VS = 0.125; // voxel size in blocks (1 skin pixel)

// A small palette of blocks with approximate RGB colours. Nearest colour wins.
const PALETTE = [
    ['white_wool', 234, 236, 230], ['light_gray_wool', 142, 142, 134],
    ['gray_wool', 62, 66, 71], ['black_wool', 20, 21, 26],
    ['brown_wool', 114, 71, 40], ['red_wool', 160, 39, 34],
    ['orange_wool', 240, 118, 19], ['yellow_wool', 248, 197, 39],
    ['lime_wool', 93, 168, 24], ['green_wool', 73, 91, 36],
    ['cyan_wool', 21, 119, 136], ['light_blue_wool', 58, 142, 217],
    ['blue_wool', 53, 57, 157], ['purple_wool', 107, 45, 157],
    ['magenta_wool', 189, 68, 174], ['pink_wool', 237, 141, 163],
    ['white_concrete', 207, 213, 214], ['light_gray_concrete', 125, 125, 115],
    ['gray_concrete', 54, 57, 61], ['black_concrete', 8, 10, 15],
    ['brown_concrete', 96, 60, 43], ['red_concrete', 142, 33, 33],
    ['orange_concrete', 224, 97, 1], ['yellow_concrete', 240, 175, 21],
    ['lime_concrete', 94, 168, 24], ['green_concrete', 73, 91, 36],
    ['cyan_concrete', 21, 119, 136], ['light_blue_concrete', 36, 127, 214],
    ['blue_concrete', 44, 46, 143], ['purple_concrete', 103, 44, 145],
    ['magenta_concrete', 169, 48, 159], ['pink_concrete', 214, 101, 143],
    ['quartz_block', 236, 232, 224], ['sand', 219, 207, 163],
    ['terracotta', 150, 92, 66], ['oak_planks', 164, 127, 78],
    ['iron_block', 220, 220, 224], ['gold_block', 249, 236, 79],
    ['copper_block', 184, 107, 79], ['coal_block', 16, 19, 24]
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

// --- PNG decode (8-bit, non-interlaced; types 0/2/3/6) ----------------------
const zlib = require('node:zlib');

function decodePng(buf) {
    if (buf[0] !== 0x89 || buf.toString('ascii', 1, 4) !== 'PNG') throw new Error('not a png');
    let off = 8;
    let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
    const idat = [];
    let plte = null;
    let trns = null;
    while (off < buf.length) {
        const len = buf.readUInt32BE(off); off += 4;
        const type = buf.toString('ascii', off, off + 4); off += 4;
        const data = buf.subarray(off, off + len); off += len;
        off += 4; // crc
        if (type === 'IHDR') {
            width = data.readUInt32BE(0); height = data.readUInt32BE(4);
            bitDepth = data[8]; colorType = data[9]; interlace = data[12];
        } else if (type === 'PLTE') {
            plte = data;
        } else if (type === 'tRNS') {
            trns = data;
        } else if (type === 'IDAT') {
            idat.push(data);
        } else if (type === 'IEND') {
            break;
        }
    }
    if (bitDepth !== 8) throw new Error('only 8-bit png supported');
    if (interlace !== 0) throw new Error('interlaced png not supported');
    const inflated = zlib.inflateSync(Buffer.concat(idat));

    const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 1;
    const stride = width * bpp;
    const out = new Uint8Array(width * height * 4);

    let src = 0;
    const prev = new Uint8Array(stride);
    const cur = new Uint8Array(stride);
    for (let y = 0; y < height; y++) {
        const filter = inflated[src++];
        for (let i = 0; i < stride; i++) cur[i] = inflated[src++];
        // unfilter
        for (let i = 0; i < stride; i++) {
            const left = i >= bpp ? cur[i - bpp] : 0;
            const up = prev[i];
            const upLeft = i >= bpp ? prev[i - bpp] : 0;
            let val = cur[i];
            if (filter === 1) val += left;
            else if (filter === 2) val += up;
            else if (filter === 3) val += Math.floor((left + up) / 2);
            else if (filter === 4) {
                const p = left + up - upLeft;
                const pa = Math.abs(p - left);
                const pb = Math.abs(p - up);
                const pc = Math.abs(p - upLeft);
                const pred = pa <= pb && pa <= pc ? left : (pb <= pc ? up : upLeft);
                val += pred;
            }
            cur[i] = val & 0xff;
        }
        // convert to RGBA
        for (let x = 0; x < width; x++) {
            const di = (y * width + x) * 4;
            if (colorType === 6) {
                out[di] = cur[x * 4];
                out[di + 1] = cur[x * 4 + 1];
                out[di + 2] = cur[x * 4 + 2];
                out[di + 3] = cur[x * 4 + 3];
            } else if (colorType === 2) {
                out[di] = cur[x * 3];
                out[di + 1] = cur[x * 3 + 1];
                out[di + 2] = cur[x * 3 + 2];
                out[di + 3] = 255;
            } else if (colorType === 0) {
                out[di] = cur[x];
                out[di + 1] = cur[x];
                out[di + 2] = cur[x];
                out[di + 3] = 255;
            } else if (colorType === 3) {
                const idx = cur[x];
                const pi = idx * 3;
                out[di] = plte ? plte[pi] : 0;
                out[di + 1] = plte ? plte[pi + 1] : 0;
                out[di + 2] = plte ? plte[pi + 2] : 0;
                let a = 255;
                if (trns && idx < trns.length) a = trns[idx];
                out[di + 3] = a;
            }
        }
        // copy cur -> prev
        prev.set(cur);
    }
    return { width, height, data: out };
}

function sample(skin, u, v, size) {
    // average a size x size block starting at (u,v), clamped
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    for (let dy = 0; dy < size; dy++) {
        for (let dx = 0; dx < size; dx++) {
            const x = Math.min(skin.width - 1, Math.max(0, u + dx));
            const y = Math.min(skin.height - 1, Math.max(0, v + dy));
            const i = (y * skin.width + x) * 4;
            r += skin.data[i]; g += skin.data[i + 1]; b += skin.data[i + 2]; a += skin.data[i + 3];
            n++;
        }
    }
    return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n), a: Math.round(a / n) };
}

// --- skin UV -> voxel faces -----------------------------------------------
// Each part: { base: [vx,vy,vz], size: [w,h,d], faces: [ {axis, fixed, u0,v0, w,h, flipU?, flipV? } ] }
// axis: which axis is fixed ('x'|'y'|'z'); the two free axes follow (u along first, v along second).
// We'll just enumerate faces manually per part.

function partFaces(base, size, uvs) {
    // uvs: object with keys front/back/top/bottom/right/left -> [u0,v0]
    const [W, H, D] = size;
    const [bx, by, bz] = base;
    const faces = [];
    // front: z = D-1, +Z, u along x, v along y (flipped)
    faces.push({ fixed: 'z', coord: bz + D - 1, uAxis: 'x', vAxis: 'y', w: W, h: H,
        u0: uvs.front[0], v0: uvs.front[1], flipU: false, flipV: true });
    // back: z = 0, -Z
    faces.push({ fixed: 'z', coord: bz, uAxis: 'x', vAxis: 'y', w: W, h: H,
        u0: uvs.back[0], v0: uvs.back[1], flipU: true, flipV: true });
    // top: y = H-1, +Y
    faces.push({ fixed: 'y', coord: by + H - 1, uAxis: 'x', vAxis: 'z', w: W, h: D,
        u0: uvs.top[0], v0: uvs.top[1], flipU: false, flipV: false });
    // bottom: y = 0, -Y
    faces.push({ fixed: 'y', coord: by, uAxis: 'x', vAxis: 'z', w: W, h: D,
        u0: uvs.bottom[0], v0: uvs.bottom[1], flipU: false, flipV: true });
    // right: x = W-1, +X
    faces.push({ fixed: 'x', coord: bx + W - 1, uAxis: 'z', vAxis: 'y', w: D, h: H,
        u0: uvs.right[0], v0: uvs.right[1], flipU: false, flipV: true });
    // left: x = 0, -X
    faces.push({ fixed: 'x', coord: bx, uAxis: 'z', vAxis: 'y', w: D, h: H,
        u0: uvs.left[0], v0: uvs.left[1], flipU: true, flipV: true });
    return { base, size, faces };
}

// UV tables (u0,v0) for each face, Steve layout (4-wide arms).
const HEAD_UV = {
    front: [8, 8], back: [24, 8], top: [8, 0], bottom: [16, 0],
    right: [0, 8], left: [16, 8]
};
const BODY_UV = {
    front: [20, 20], back: [32, 20], top: [20, 16], bottom: [28, 16],
    right: [16, 20], left: [28, 20]
};
const ARM_R_UV = { // right arm
    front: [44, 20], back: [52, 20], top: [44, 16], bottom: [48, 16],
    right: [40, 20], left: [48, 20]
};
const ARM_L_UV = { // left arm
    front: [36, 52], back: [44, 52], top: [36, 48], bottom: [40, 48],
    left: [32, 52], right: [40, 52]
};
const ARM_R_UV_ALEX = { front: [44, 20], back: [52, 20], top: [44, 16], bottom: [48, 16], right: [40, 20], left: [48, 20] };
const ARM_L_UV_ALEX = { front: [36, 52], back: [44, 52], top: [36, 48], bottom: [40, 48], left: [32, 52], right: [40, 52] };
const LEG_R_UV = {
    front: [4, 20], back: [12, 20], top: [4, 16], bottom: [8, 16],
    right: [0, 20], left: [8, 20]
};
const LEG_L_UV = {
    front: [20, 52], back: [28, 52], top: [20, 48], bottom: [24, 48],
    left: [16, 52], right: [24, 52]
};

function buildVoxels(skin) {
    // Detect Alex (slim) arms: the 4th column of the right arm front is empty.
    let alex = true;
    for (let v = 20; v < 32; v++) {
        const i = (v * 64 + 47) * 4 + 3; // alpha at (47, v)
        if (skin.data[i] > 128) { alex = false; break; }
    }
    const armR = alex ? ARM_R_UV_ALEX : ARM_R_UV;
    const armL = alex ? ARM_L_UV_ALEX : ARM_L_UV;
    const armW = alex ? 3 : 4;

    const parts = [
        partFaces([-4, 24, -2], [8, 8, 8], HEAD_UV),
        partFaces([-4, 12, 0], [8, 12, 4], BODY_UV),
        partFaces([4, 12, 0], [armW, 12, 4], armR),
        partFaces([-4 - armW, 12, 0], [armW, 12, 4], armL),
        partFaces([0, 0, 0], [4, 12, 4], LEG_R_UV),
        partFaces([-4, 0, 0], [4, 12, 4], LEG_L_UV)
    ];

    const displays = [];
    for (const part of parts) {
        for (const face of part.faces) {
            const [W, H, D] = part.size;
            for (let vi = 0; vi < face.h; vi++) {
                for (let ui = 0; ui < face.w; ui++) {
                    const su = face.u0 + (face.flipU ? (face.w - 1 - ui) : ui) * 1;
                    const sv = face.v0 + (face.flipV ? (face.h - 1 - vi) : vi) * 1;
                    const c = sample(skin, su, sv, 1);
                    if (c.a < 128) continue;

                    // voxel coordinate (geometry in natural order; flips apply to
                    // texture sampling only, computed above in su/sv)
                    let vx = 0, vy = 0, vz = 0;
                    const uVal = ui;
                    const vVal = vi;
                    if (face.fixed === 'x') {
                        vx = face.coord;
                        if (face.uAxis === 'z') vz = uVal; else vz = 0;
                        if (face.vAxis === 'y') vy = vVal; else vy = 0;
                    } else if (face.fixed === 'y') {
                        vy = face.coord;
                        if (face.uAxis === 'x') vx = uVal; else vx = 0;
                        if (face.vAxis === 'z') vz = vVal; else vz = 0;
                    } else { // z
                        vz = face.coord;
                        if (face.uAxis === 'x') vx = uVal; else vx = 0;
                        if (face.vAxis === 'y') vy = vVal; else vy = 0;
                    }

                    // part base offset
                    vx += part.base[0];
                    vy += part.base[1];
                    vz += part.base[2];

                    const x = (vx + 0.5) * VS;
                    const y = (vy + 0.5) * VS;
                    const z = (vz + 0.5) * VS;
                    const block = nearestBlock(c.r, c.g, c.b);
                    displays.push({ block, x, y, z });
                }
            }
        }
    }
    return displays;
}

async function fetchSkin(name) {
    const profRes = await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`);
    if (!profRes.ok) throw new Error('name not found on Mojang');
    const prof = await profRes.json();
    const uuid = prof.id;
    const sessRes = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${uuid}`);
    if (!sessRes.ok) throw new Error('profile fetch failed');
    const sess = await sessRes.json();
    const prop = (sess.properties || []).find(p => p.name === 'textures');
    if (!prop) throw new Error('no textures property');
    const tex = JSON.parse(Buffer.from(prop.value, 'base64').toString('utf8'));
    const skinUrl = tex?.textures?.SKIN?.url;
    if (!skinUrl) throw new Error('no skin url');
    const imgRes = await fetch(skinUrl);
    if (!imgRes.ok) throw new Error('skin download failed');
    const buf = Buffer.from(await imgRes.arrayBuffer());
    return { uuid, buf };
}

module.exports = {
    name: 'km',
    aliases: [],
    description: 'Make a player invisible and rebuild their skin as a 3D block-display statue',
    usage: 'km <player> | km off [player]',
    level: 'trusted',
    ai: 'km <player>: gives the player invisibility and builds a 3D block-display statue of their skin where they stand. km off <player>: clears invisibility and removes the statue. Trusted rank.',

    async execute(ctx) {
        const first = String(ctx.args[0] || '').trim();
        if (first.toLowerCase() === 'off') {
            const target = String(ctx.args[1] || ctx.username || '').trim();
            if (!NAME.test(target)) return ctx.reply('That is not a Minecraft name.');
            const tag = `vbot_km_${target.toLowerCase()}`;
            ctx.run(`effect clear ${target} minecraft:invisibility`);
            ctx.run(`kill @e[type=minecraft:block_display,tag=${tag}]`);
            return ctx.reply(`${target}: invisibility cleared, statue removed.`);
        }

        const target = first || ctx.username;
        if (!NAME.test(target)) return ctx.reply('Usage: ' + ctx.prefix + this.usage);

        const tag = `vbot_km_${target.toLowerCase()}`;
        // remove previous
        ctx.run(`kill @e[type=minecraft:block_display,tag=${tag}]`);
        ctx.run(`effect give ${target} minecraft:invisibility infinite 255 true`);

        ctx.reply(`Building ${target}'s skin statue...`);

        let skin;
        try {
            skin = await fetchSkin(target);
        } catch (e) {
            return ctx.reply(`Could not fetch skin: ${e.message}`);
        }
        let decoded;
        try {
            decoded = decodePng(skin.buf);
        } catch (e) {
            return ctx.reply(`Could not decode skin: ${e.message}`);
        }

        const displays = buildVoxels(decoded);
        // summon each
        for (const d of displays) {
            const cmd = `execute at ${target} run summon minecraft:block_display ~ ~ ~ {Tags:["${tag}"],block_state:{Name:"minecraft:${d.block}"},transformation:{translation:[${d.x.toFixed(4)}f,${d.y.toFixed(4)}f,${d.z.toFixed(4)}f],scale:[${VS}f,${VS}f,${VS}f]},brightness:{sky:15,block:15}}`;
            ctx.run(cmd);
        }
        return ctx.reply(`${target}: ${displays.length} blocks placed (invisibility applied).`);
    },
    // Exposed for offline testing.
    decodePng,
    buildVoxels,
    nearestBlock
};
