'use strict';

const audioDecode = require('@audio/decode');

// Songs for the music command, ported from chipmunkbot: the instruments, the
// note bookkeeping, the NBS reader and the MIDI reader.
//
// Both readers are the reference's algorithms, byte for byte where the format
// allows it: NBS is read little-endian with the same field order, and MIDI is
// read track by track with the same tempo handling and the same instrument
// tables.

class Instrument {
    constructor(id, name, offset) {
        this.id = id;
        this.name = name;
        this.offset = offset;
        this.sound = `minecraft:block.note_block.${name}`;
    }
}

const instruments = [
    new Instrument(0, 'harp', 54),
    new Instrument(1, 'basedrum', 0),
    new Instrument(2, 'snare', 0),
    new Instrument(3, 'hat', 0),
    new Instrument(4, 'bass', 30),
    new Instrument(5, 'flute', 66),
    new Instrument(6, 'bell', 78),
    new Instrument(7, 'guitar', 42),
    new Instrument(8, 'chime', 78),
    new Instrument(9, 'xylophone', 78),
    new Instrument(10, 'iron_xylophone', 54),
    new Instrument(11, 'cow_bell', 66),
    new Instrument(12, 'didgeridoo', 30),
    new Instrument(13, 'bit', 54),
    new Instrument(14, 'banjo', 54),
    new Instrument(15, 'pling', 54)
];
const byName = new Map(instruments.map(instrument => [instrument.name, instrument]));
const I = name => byName.get(name);

class Note {
    constructor(instrument, pitch, volume, time) {
        this.instrument = instrument;
        this.pitch = pitch;
        this.volume = volume;
        this.time = time;
    }
}

class Song {
    constructor(name) {
        this.notes = [];
        this.name = name;
        this.position = 0;
        this.looping = false;
        this.paused = true;
        this.startTime = 0;
        this.length = 0;
        this.time = 0;
        this.loopPosition = 0;
        this.loopCount = 0;
        this.currentLoop = 0;
    }

    add(note) {
        this.notes.push(note);
    }

    sort() {
        this.notes.sort((a, b) => a.time - b.time);
    }

    play() {
        if (!this.paused) return;
        this.paused = false;
        this.startTime = Date.now() - this.time;
    }

    pause() {
        if (this.paused) return;
        this.paused = true;
        this.advanceTime();
    }

    setTime(time) {
        this.time = time;
        this.startTime = Date.now() - time;
        this.position = 0;
        while (this.position < this.notes.length && this.notes[this.position].time < time) this.position++;
    }

    advanceTime() {
        this.time = Date.now() - this.startTime;
    }

    shouldLoop() {
        if (!this.looping) return false;
        if (this.loopCount === 0) return true;
        return this.currentLoop < this.loopCount;
    }

    loop() {
        this.position = 0;
        this.startTime += this.length - this.loopPosition;
        this.time -= this.length - this.loopPosition;
        while (this.position < this.notes.length && this.notes[this.position].time < this.loopPosition) this.position++;
        this.currentLoop++;
    }

    reachedNextNote() {
        if (this.position < this.notes.length) return this.notes[this.position].time <= this.time;
        if (this.time > this.length && this.shouldLoop()) {
            this.loop();
            if (this.position < this.notes.length) return this.notes[this.position].time <= this.time;
        }
        return false;
    }

    getNextNote() {
        if (this.position >= this.notes.length) {
            if (!this.shouldLoop()) return null;
            this.loop();
        }
        return this.notes[this.position++];
    }

    finished() {
        return this.time > this.length && !this.shouldLoop();
    }

    size() {
        return this.notes.length;
    }
}

// ---- NBS -------------------------------------------------------------------

const NBS_INSTRUMENTS = [
    'harp', 'bass', 'basedrum', 'snare', 'hat', 'guitar', 'flute', 'bell',
    'chime', 'xylophone', 'iron_xylophone', 'cow_bell', 'didgeridoo', 'bit', 'banjo', 'pling'
];

function nbsSong(bytes, fileName) {
    let offset = 0;
    const readInt = () => {
        const value = bytes.readInt32LE(offset);
        offset += 4;
        return value;
    };
    const readShort = () => {
        const value = bytes.readInt16LE(offset);
        offset += 2;
        return value;
    };
    const readByte = () => {
        const value = bytes.readInt8(offset);
        offset += 1;
        return value;
    };
    const readString = () => {
        const length = readInt();
        if (length < 0 || length > bytes.length) throw new Error('String is too large');
        const text = bytes.subarray(offset, offset + length).toString('utf-8');
        offset += length;
        return text;
    };
    const milli = (tick, tempo) => Math.trunc(1000 * tick * 100 / tempo);

    let songLength = readShort();
    let format = 0;
    if (songLength === 0) format = readByte();
    if (format >= 1) readByte(); // vanilla instrument count
    if (format >= 3) songLength = readShort();

    const layerCount = readShort();
    const songName = readString();
    readString(); // author
    readString(); // original author
    readString(); // description
    const tempo = readShort();
    readByte(); // auto saving
    readByte(); // auto saving duration
    readByte(); // time signature
    readInt(); // minutes spent
    readInt(); // left clicks
    readInt(); // right clicks
    readInt(); // blocks added
    readInt(); // blocks removed
    readString(); // original file name

    let loop = 0;
    let maxLoopCount = 0;
    let loopStartTick = 0;
    if (format >= 4) {
        loop = readByte();
        maxLoopCount = readByte();
        loopStartTick = readShort();
    }

    const notes = [];
    let tick = -1;
    for (;;) {
        const tickJumps = readShort();
        if (tickJumps === 0) break;
        tick += tickJumps;

        let layer = -1;
        for (;;) {
            const layerJumps = readShort();
            if (layerJumps === 0) break;
            layer += layerJumps;
            const note = {
                tick,
                layer,
                instrument: readByte(),
                key: readByte(),
                velocity: 100,
                panning: 100,
                pitch: 0
            };
            if (format >= 4) {
                note.velocity = readByte();
                note.panning = readByte();
                note.pitch = readShort();
            }
            notes.push(note);
        }
    }

    const layers = [];
    if (offset < bytes.length) {
        for (let i = 0; i < layerCount; i++) {
            const layer = { name: readString(), lock: 0, volume: 0, stereo: 100 };
            if (format >= 4) layer.lock = readByte();
            layer.volume = readByte();
            if (format >= 2) layer.stereo = readByte();
            layers.push(layer);
        }
    }

    const customInstruments = [];
    if (offset < bytes.length) {
        const count = readByte();
        for (let i = 0; i < count; i++) {
            const custom = {
                name: readString(),
                file: readString(),
                pitch: readByte(),
                key: readByte() !== 0
            };
            customInstruments.push(custom);
        }
    }

    const song = new Song(songName.trim().length > 0 ? songName : fileName);
    if (loop > 0) {
        song.looping = true;
        song.loopPosition = milli(loopStartTick, tempo);
        song.loopCount = maxLoopCount;
    }

    for (const note of notes) {
        let instrument;
        let key = note.key;
        if (note.instrument < NBS_INSTRUMENTS.length) {
            instrument = I(NBS_INSTRUMENTS[note.instrument]);
        } else {
            const custom = customInstruments[note.instrument - NBS_INSTRUMENTS.length];
            if (!custom) continue;
            // A custom instrument is played as its own sound.
            instrument = { id: -1, name: custom.name, sound: custom.name };
            key += custom.pitch;
        }

        const layerVolume = layers.length > note.layer ? layers[note.layer].volume : 100;
        const pitch = key - 33;
        song.add(new Note(instrument, pitch, note.velocity * layerVolume / 10000, milli(note.tick, tempo)));
    }

    song.length = song.notes.length ? song.notes[song.notes.length - 1].time + 50 : 0;
    return song;
}

// ---- MIDI ------------------------------------------------------------------

// Program number -> [instrument, ...]. Programs 96 and 97 are left out, as in
// the reference.
const MIDI_INSTRUMENTS = new Map();
{
    const set = (from, to, names) => {
        for (let program = from; program <= to; program++) MIDI_INSTRUMENTS.set(program, names.map(I));
    };
    set(0, 1, ['harp', 'bass', 'bell']);
    set(2, 2, ['bit', 'didgeridoo', 'bell']);
    set(3, 3, ['harp', 'bass', 'bell']);
    set(4, 5, ['bit', 'didgeridoo', 'bell']);
    set(6, 7, ['harp', 'bass', 'bell']);
    set(8, 15, ['iron_xylophone', 'bass', 'xylophone']);
    set(16, 23, ['didgeridoo', 'bit', 'xylophone']);
    set(24, 28, ['guitar', 'harp', 'bass', 'bell']);
    set(29, 30, ['didgeridoo', 'bit', 'xylophone']);
    set(31, 31, ['guitar', 'harp', 'bass', 'bell']);
    set(32, 35, ['bass', 'harp', 'bell']);
    set(36, 39, ['didgeridoo', 'bit', 'xylophone']);
    set(40, 43, ['flute', 'guitar', 'bass', 'bell']);
    set(44, 44, ['bit', 'didgeridoo', 'bell']);
    set(45, 45, ['harp', 'bass', 'bell']);
    set(46, 46, ['harp', 'bass', 'chime']);
    set(47, 55, ['harp', 'bass', 'bell']);
    set(56, 63, ['bit', 'didgeridoo', 'bell']);
    set(64, 79, ['flute', 'didgeridoo', 'iron_xylophone', 'bell']);
    set(80, 95, ['harp', 'bass', 'bell']);
    set(98, 98, ['bit', 'didgeridoo', 'bell']);
    set(99, 103, ['harp', 'bass', 'bell']);
    set(104, 108, ['banjo', 'bass', 'bell']);
    set(109, 111, ['harp', 'didgeridoo', 'bell']);
    set(112, 119, ['iron_xylophone', 'bass', 'xylophone']);
}

const PERCUSSION = new Map([
    [35, [1, 10]], [36, [1, 6]], [37, [3, 6]], [38, [2, 8]], [39, [3, 6]], [40, [2, 4]],
    [41, [1, 6]], [42, [2, 22]], [43, [1, 13]], [44, [2, 22]], [45, [1, 15]], [46, [2, 18]],
    [47, [1, 20]], [48, [1, 23]], [49, [2, 17]], [50, [1, 23]], [51, [2, 24]], [52, [2, 8]],
    [53, [2, 13]], [54, [3, 18]], [55, [2, 18]], [56, [3, 1]], [57, [2, 13]], [58, [3, 2]],
    [59, [2, 13]], [60, [3, 9]], [61, [3, 2]], [62, [3, 8]], [63, [1, 22]], [64, [1, 15]],
    [65, [2, 13]], [66, [2, 8]], [67, [3, 8]], [68, [3, 3]], [69, [3, 20]], [70, [3, 23]],
    [71, [3, 24]], [72, [3, 24]], [73, [3, 17]], [74, [3, 11]], [75, [3, 18]], [76, [3, 9]],
    [77, [3, 5]], [78, [3, 22]], [79, [2, 19]], [80, [3, 17]], [81, [3, 22]], [82, [2, 22]],
    [83, [8, 24]], [84, [8, 24]], [85, [3, 21]], [86, [1, 14]], [87, [1, 7]]
].map(([pitch, [instrument, offset]]) => [pitch, { instrument, offset }]));

function midiSong(bytes, fileName) {
    let offset = 0;
    const u16 = () => {
        const value = bytes.readUInt16BE(offset);
        offset += 2;
        return value;
    };
    const u32 = () => {
        const value = bytes.readUInt32BE(offset);
        offset += 4;
        return value;
    };
    const vlq = () => {
        let value = 0;
        for (;;) {
            const byte = bytes[offset++];
            value = (value << 7) | (byte & 0x7f);
            if ((byte & 0x80) === 0) return value;
        }
    };

    if (bytes.toString('ascii', 0, 4) !== 'MThd') throw new Error('Not a MIDI file');
    offset = 4;
    const headerLength = u32();
    u16(); // format
    const trackCount = u16();
    const tpq = u16();
    offset = 8 + headerLength;

    const tracks = [];
    for (let i = 0; i < trackCount && offset < bytes.length; i++) {
        const id = bytes.toString('ascii', offset, offset + 4);
        offset += 4;
        const length = u32();
        const end = offset + length;
        if (id !== 'MTrk') {
            offset = end;
            continue;
        }

        const events = [];
        let tick = 0;
        let running = null;
        while (offset < end) {
            tick += vlq();
            let status = bytes[offset];
            if (status < 0x80) {
                status = running;
            } else {
                offset++;
                if (status < 0xf0) running = status;
            }
            if (status === 0xff) {
                const type = bytes[offset++];
                const size = vlq();
                const data = bytes.subarray(offset, offset + size);
                offset += size;
                events.push({ tick, meta: type, data });
                continue;
            }
            if (status === 0xf0 || status === 0xf7) {
                const size = vlq();
                offset += size;
                continue;
            }
            const command = status & 0xf0;
            const channel = status & 0x0f;
            const data1 = bytes[offset++];
            const data2 = command === 0xc0 || command === 0xd0 ? null : bytes[offset++];
            events.push({ tick, command, channel, data1, data2 });
        }
        offset = end;
        tracks.push(events);
    }

    const tempoEvents = tracks
        .flat()
        .filter(event => event.meta === 0x51)
        .sort((a, b) => a.tick - b.tick);

    const song = new Song(fileName);
    const noteFor = (program, pitch, velocity) => {
        const candidates = MIDI_INSTRUMENTS.get(program);
        if (!candidates) return null;
        const instrument = candidates.find(candidate => pitch >= candidate.offset && pitch <= candidate.offset + 24);
        if (!instrument) return null;
        return new Note(instrument, pitch - instrument.offset, velocity / 127, 0);
    };

    for (const events of tracks) {
        let microTime = 0;
        const programs = new Array(16).fill(0);
        let mpq = 500000;
        let tempoIndex = 0;
        let previousTick = 0;

        for (const event of events) {
            while (tempoIndex < tempoEvents.length && event.tick > tempoEvents[tempoIndex].tick) {
                const tempo = tempoEvents[tempoIndex];
                const deltaTick = tempo.tick - previousTick;
                previousTick = tempo.tick;
                microTime += Math.trunc(mpq / tpq) * deltaTick;
                const data = tempo.data;
                const nextMpq = (data[2] & 0xff) | ((data[1] & 0xff) << 8) | ((data[0] & 0xff) << 16);
                if (nextMpq !== 0) mpq = nextMpq;
                tempoIndex++;
            }

            if (event.command === undefined) continue;

            if (event.command === 0xc0) {
                programs[event.channel] = event.data1;
            } else if (event.command === 0x90) {
                if (event.data2 === 0) continue;
                const deltaTick = event.tick - previousTick;
                previousTick = event.tick;
                microTime += Math.trunc(mpq / tpq) * deltaTick;

                let note = null;
                if (event.channel === 9) {
                    const percussion = PERCUSSION.get(event.data1);
                    if (percussion) {
                        note = new Note(instruments[percussion.instrument], percussion.offset,
                            event.data2 / 127, Math.trunc(microTime / 1000));
                    }
                } else {
                    const built = noteFor(programs[event.channel], event.data1, event.data2);
                    if (built) {
                        built.time = Math.trunc(microTime / 1000);
                        note = built;
                    }
                }
                if (note) song.add(note);

                const time = Math.trunc(microTime / 1000);
                if (time > song.length) song.length = time;
            } else if (event.command === 0x80) {
                const deltaTick = event.tick - previousTick;
                previousTick = event.tick;
                microTime += Math.trunc(mpq / tpq) * deltaTick;
                const time = Math.trunc(microTime / 1000);
                if (time > song.length) song.length = time;
            }
        }
    }

    song.sort();
    return song;
}

// ---- MP3 -------------------------------------------------------------------

function baseFreq(offset) {
    return 440 * Math.pow(2, (offset - 69) / 12);
}

function closestMinecraft(freq) {
    let best = null;
    let bestErr = Infinity;
    for (const inst of instruments) {
        const base = baseFreq(inst.offset);
        const p = 12 * Math.log2(freq / base);
        const pr = Math.round(p);
        const pc = Math.max(0, Math.min(24, pr));
        const f = base * Math.pow(2, pc / 12);
        const err = Math.abs(f - freq);
        if (err < bestErr) {
            bestErr = err;
            best = { inst, pitch: pc };
        }
    }
    return best;
}

// YIN pitch detector: more robust than plain autocorrelation, with a proper
// difference function, cumulative mean normalisation and parabolic
// interpolation. It is the difference between a recognisable note and noise.
function detectPitch(samples, sr, scratch = null) {
    const N = samples.length;
    let mean = 0;
    for (let i = 0; i < N; i++) mean += samples[i];
    mean /= N;
    const x = scratch?.x?.length >= N ? scratch.x : new Float32Array(N);
    for (let i = 0; i < N; i++) x[i] = samples[i] - mean;

    // Loudness gate: silence or near-silence has no pitch.
    let energy = 0;
    for (let i = 0; i < N; i++) energy += x[i] * x[i];
    if (Math.sqrt(energy / N) < 0.008) return null;

    const minFreq = 70;
    const maxFreq = 1800;
    const minTau = Math.max(2, Math.floor(sr / maxFreq));
    const maxTau = Math.min(N - 2, Math.floor(sr / minFreq));
    if (maxTau <= minTau) return null;

    // Difference function.
    const diff = scratch?.diff?.length >= maxTau + 1 ? scratch.diff : new Float32Array(maxTau + 1);
    if (scratch) { scratch.x = x; scratch.diff = diff; }
    for (let tau = 1; tau <= maxTau; tau++) {
        let sum = 0;
        const limit = N - tau;
        for (let i = 0; i < limit; i++) {
            const d = x[i] - x[i + tau];
            sum += d * d;
        }
        diff[tau] = sum;
    }

    // Cumulative mean normalised difference.
    const cmnd = scratch?.cmnd?.length >= maxTau + 1 ? scratch.cmnd : new Float32Array(maxTau + 1);
    if (scratch) scratch.cmnd = cmnd;
    cmnd[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= maxTau; tau++) {
        running += diff[tau];
        cmnd[tau] = running > 0 ? (diff[tau] * tau) / running : 1;
    }

    // Absolute threshold: collect every local minimum below it and prefer the
    // largest period (lowest frequency). The first crossing favours a harmonic;
    // the fundamental is usually the deepest sub-multiple that is also below
    // the threshold.
    const threshold = 0.18;
    let tauEstimate = -1;
    for (let tau = minTau; tau <= maxTau; tau++) {
        if (cmnd[tau] < threshold) {
            while (tau + 1 <= maxTau && cmnd[tau + 1] < cmnd[tau]) tau++;
            tauEstimate = tau;
            break;
        }
    }
    if (tauEstimate < 0) {
        // Fall back to the global minimum, but only if it is confident.
        let best = Infinity;
        for (let tau = minTau; tau <= maxTau; tau++) {
            if (cmnd[tau] < best) { best = cmnd[tau]; tauEstimate = tau; }
        }
        if (best > 0.35) return null;
    }
    if (tauEstimate < minTau) return null;

    // Parabolic interpolation around the estimate.
    let betterTau = tauEstimate;
    if (tauEstimate > minTau && tauEstimate < maxTau) {
        const s0 = cmnd[tauEstimate - 1];
        const s1 = cmnd[tauEstimate];
        const s2 = cmnd[tauEstimate + 1];
        const denom = 2 * (2 * s1 - s2 - s0);
        if (denom !== 0) {
            const shift = (s2 - s0) / denom;
            if (Math.abs(shift) < 1) betterTau = tauEstimate + shift;
        }
    }

    const freq = sr / betterTau;
    if (!isFinite(freq) || freq < minFreq || freq > maxFreq) return null;
    return freq;
}

// Median of a small numeric array, ignoring nulls.
function median(values) {
    const sorted = values.filter(v => v !== null && isFinite(v)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Converting a song is CPU heavy. Give the event loop a turn often enough that
// the bot keeps answering while the song is being prepared.
const yieldToLoop = () => new Promise(resolve => setImmediate(resolve));

// Work for at most this long between yields.
const YIELD_AFTER_MS = 15;

async function mp3Song(bytes, name, options = {}) {
    const decoded = await audioDecode.default(Buffer.from(bytes));
    const channelData = decoded.channelData;
    const sr = decoded.sampleRate;
    const channels = channelData.length;
    const length = channelData[0].length;

    const song = new Song(name);
    const hopMs = options.hopMs || 50;
    const hop = Math.round(sr * hopMs / 1000); // ms, matches the game tick
    const windowSize = options.windowSize || 2048;
    const rmsThreshold = options.rmsThreshold || 0.01;

    // Mix to mono once instead of once per frame, and let the event loop run
    // while the mix is built.
    const mono = new Float32Array(length);
    let lastYield = Date.now();
    for (let i = 0; i < length; i++) {
        let v = 0;
        for (let c = 0; c < channels; c++) v += channelData[c][i];
        mono[i] = v / channels;
        if ((i & 0xffff) === 0xffff && Date.now() - lastYield >= YIELD_AFTER_MS) {
            await yieldToLoop();
            lastYield = Date.now();
        }
    }

    // First pass: per-frame RMS, pitch and MIDI note number. The pitch buffers
    // are reused between frames so a long song does not churn the heap.
    const frames = [];
    const scratch = {};
    for (let start = 0; start + windowSize <= length; start += hop) {
        const samples = mono.subarray(start, start + windowSize);
        let sum = 0;
        for (let i = 0; i < windowSize; i++) sum += samples[i] * samples[i];
        const rms = Math.sqrt(sum / windowSize);
        const time = Math.trunc((start / sr) * 1000);

        if (rms < rmsThreshold) {
            frames.push({ time, rms: 0, freq: null, midi: null });
        } else {
            const freq = detectPitch(samples, sr, scratch);
            if (!freq || !isFinite(freq)) {
                frames.push({ time, rms, freq: null, midi: null });
            } else {
                const midi = 69 + 12 * Math.log2(freq / 440);
                frames.push({ time, rms, freq, midi });
            }
        }

        if (Date.now() - lastYield >= YIELD_AFTER_MS) {
            await yieldToLoop();
            lastYield = Date.now();
        }
    }

    // Smooth the MIDI note number over three frames to kill octave blips.
    const smoothed = frames.map((f, i) => {
        if (f.midi === null) return null;
        return median([frames[i - 1]?.midi ?? null, f.midi, frames[i + 1]?.midi ?? null]);
    });

    // Onset detection: a note is played when the sound attacks (energy rises)
    // or the pitch changes, not on every 50 ms frame. That is what stops a
    // sustained note from becoming a machine gun of identical notes.
    const MIN_GAP_MS = options.minGapMs || 90;
    let lastEmitTime = -Infinity;
    let lastEmitMidi = null;
    let prevRms = 0;
    let prevMidi = null;

    for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        const midiSmoothed = smoothed[i];
        if (f.rms < (options.rmsThreshold || 0.01) || midiSmoothed === null) {
            prevRms = f.rms;
            prevMidi = null;
            continue;
        }
        const midi = Math.max(0, Math.min(127, Math.round(midiSmoothed)));

        // Pitch stability: only trust a frame whose neighbour agrees, unless it
        // is the very start of a sound.
        const neighbourAgrees =
            (i > 0 && smoothed[i - 1] !== null && Math.abs(smoothed[i - 1] - midiSmoothed) < (options.pitchTolerance || 0.75)) ||
            (i < frames.length - 1 && smoothed[i + 1] !== null && Math.abs(smoothed[i + 1] - midiSmoothed) < (options.pitchTolerance || 0.75));
        const soundStart = prevRms < (options.rmsThreshold || 0.01);
        if (!neighbourAgrees && !soundStart) {
            prevRms = f.rms;
            prevMidi = midi;
            continue;
        }

        // Onset conditions.
        let onset = false;
        if (soundStart) onset = true;
        if (f.rms > prevRms * (options.attackRatio || 1.35) && f.rms - prevRms > (options.attackAbs || 0.004)) onset = true;
        if (lastEmitMidi !== null && Math.abs(midi - lastEmitMidi) >= 1 && f.rms >= prevRms * 0.95) onset = true;
        // Re-trigger a repeated note after a real gap in energy.
        if (lastEmitMidi !== null && midi === lastEmitMidi && f.rms > prevRms * (options.retriggerRatio || 1.6) && f.time - lastEmitTime > (options.retriggerGapMs || 250)) onset = true;

        if (onset && f.time - lastEmitTime >= MIN_GAP_MS) {
            const freq = 440 * Math.pow(2, (midi - 69) / 12);
            const match = closestMinecraft(freq);
            if (match) {
                const volume = Math.min(1, Math.max(0.25, f.rms * 4));
                song.add(new Note(match.inst, match.pitch, volume, f.time));
                lastEmitTime = f.time;
                lastEmitMidi = midi;
            }
        }

        prevRms = f.rms;
        prevMidi = midi;
    }

    song.length = Math.trunc((length / sr) * 1000);
    song.sort();
    if (!song.size()) throw new Error('No notes extracted');
    return song;
}


async function songFromBytes(bytes, name, options = {}) {
    let song = null;
    try {
        song = midiSong(bytes, name);
    } catch { /* not a MIDI file */ }
    if (song && song.size()) return song;
    try {
        song = nbsSong(bytes, name);
    } catch { /* not an NBS file */ }
    if (song && song.size()) return song;

    const isMp3 = /\.(mp3|mp4|m4a|aac)$/i.test(name || '') ||
        (bytes.length > 2 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
        (bytes.length > 1 && (bytes[0] & 0xff) === 0xff && (bytes[1] & 0xe0) === 0xe0) ||
        (bytes.length > 8 && bytes.slice(4, 8).toString('latin1') === 'ftyp');
    if (isMp3) {
        try {
            song = await mp3Song(bytes, name, options);
        } catch { /* not a decodable MP3 */ }
        if (song && song.size()) return song;
    }

    throw new Error('Invalid song format');
}

module.exports = { Song, Note, Instrument, instruments, songFromBytes };
const __dp = detectPitch;
