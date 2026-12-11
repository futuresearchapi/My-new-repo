'use strict';

const fs = require('node:fs');
const path = require('node:path');
const audioDecode = require('@audio/decode');

// Songs for the music command, redesigned after the reference bot
// (chomens_bot) whose NBS and MIDI playback is the target:
//
// - an instrument is a note block sound with a base pitch (its offset) and a
//   range of 25 semitones from it,
// - a note stores its pitch above that base, and playback moves it by octaves
//   so it always lands between 0.5 and 2 in the game,
// - an NBS custom instrument plays a real game sound, looked up in sounds.json,
// - an NBS layer's pan and stereo place the sound left or right of the player,
// - each NBS tempo change starts a new section of the song's clock.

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

// A note keeps the instrument and the pitch above that instrument's base. The
// player moves the pitch by octaves, so a pitch outside 0..24 is allowed here.
class Note {
    constructor(instrument, pitch, volume, time, position = 0) {
        this.instrument = instrument;
        this.pitch = pitch;
        this.volume = volume;
        this.time = time;
        // Blocks to the left of the player. It is how an NBS pan is played.
        this.position = position;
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

    // `at` lets the player ask about a moment slightly ahead of the clock, so a
    // note can be sent before it is due.
    reachedNextNote(at = this.time) {
        if (this.position < this.notes.length) return this.notes[this.position].time <= at;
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

// ---- sound names -----------------------------------------------------------

// sounds.json lists every sound name the game knows and the sample files it
// plays. The reference reads it backwards: a custom NBS instrument says which
// sample it wants, and this finds the sound name to send to playsound. A sound
// name the game does not know makes the whole playsound fail, so the note would
// be missing from the song.
let soundIndex = null;
let soundEvents = null;

function loadSoundIndex() {
    if (soundIndex) return soundIndex;
    soundIndex = new Map();
    soundEvents = new Set();
    try {
        const json = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'assets', 'sounds.json'), 'utf8'));
        for (const [event, data] of Object.entries(json)) {
            soundEvents.add(event);
            for (const entry of data.sounds || []) {
                const file = typeof entry === 'string' ? entry : entry.name;
                if (!file) continue;
                soundIndex.set(file.replace(/\.ogg$/, ''), event);
            }
        }
    } catch { /* without the file the guessed names below still work */ }
    return soundIndex;
}

const VANILLA_SOUND = /^(minecraft:)?[a-z0-9_]+\.[a-z0-9_.]+$/;

// The name an NBS custom instrument should be played as.
function customSound(name, file) {
    const index = loadSoundIndex();
    const clean = String(name || '').replace('entity.firework.', 'entity.firework_rocket.').trim();
    const sample = String(file || '')
        .replace(/^minecraft\//, '')
        .replace(/^Custom\//, '')
        .replace(/\.ogg$/, '');

    // Most custom instruments are copies of a vanilla note block sample, and
    // then only the file name says what the sound really is.
    let event = sample && index.has(sample) ? index.get(sample) : null;
    // Some files keep only the last part of the path, for example "meow1" for
    // "mob/cat/meow1". The end of a known file name still finds the sound.
    if (!event && sample) {
        const suffix = `/${sample}`;
        for (const [key, name] of index) {
            if (key.endsWith(suffix)) { event = name; break; }
        }
    }
    if (!event && clean && index.has(clean)) event = index.get(clean);
    if (!event && VANILLA_SOUND.test(clean)) event = clean.replace(/^minecraft:/, '');
    if (!event && sample) event = sample.replace(/\//g, '.');

    // A sound the game does not know makes playsound fail and the note missing.
    // A harp is better than a hole in the song.
    if (event && soundEvents.has(event)) return `minecraft:${event}`;
    return 'minecraft:block.note_block.harp';
}

// ---- NBS -------------------------------------------------------------------

const NBS_INSTRUMENTS = [
    'harp', 'bass', 'basedrum', 'snare', 'hat', 'guitar', 'flute', 'bell',
    'chime', 'xylophone', 'iron_xylophone', 'cow_bell', 'didgeridoo', 'bit', 'banjo', 'pling'
];

// An NBS pan is 0..200 with 100 in the middle, and a stereo value is used when
// the pan is centred. Two blocks to the side is one full pan, as in the
// reference.
function panPosition(panning, stereo) {
    const value = stereo === 100 && panning !== 100 ? panning
        : (panning === 100 && stereo !== 100 ? stereo : (stereo + panning) / 2);
    const x = value > 100 ? (value - 100) / -100 : (value === 100 ? 0 : (value - 100) * -1 / 100);
    return x * 2;
}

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
    const readUByte = () => {
        const value = bytes.readUInt8(offset);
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

    // Tempo changes split the song into sections. A tick's time is the seconds
    // of every section before it plus its own part, as in the reference.
    const tempoSections = [];
    const milli = tick => {
        let total = 0;
        for (let i = 0; i < tempoSections.length; i++) {
            const current = tempoSections[i];
            if (tick < current.startTick) break;
            const next = tempoSections[i + 1];
            const endTick = next ? Math.min(next.startTick, tick) : tick;
            total += Math.trunc(1000 * (endTick - current.startTick) * 100 / current.tempo);
        }
        return total;
    };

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
    tempoSections.push({ startTick: 0, tempo });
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
                instrument: readUByte(),
                key: readUByte(),
                velocity: 100,
                panning: 100,
                pitch: 0
            };
            if (format >= 4) {
                note.velocity = readUByte();
                note.panning = readUByte();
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
            layer.volume = readUByte();
            if (format >= 2) layer.stereo = readUByte();
            layers.push(layer);
        }
    }

    // The custom instrument list comes last, and an old file can stop before it
    // or carry a byte that is not a list at all. Then the notes on the vanilla
    // instruments still play, so a broken trailer is not a broken song.
    let customInstruments = [];
    if (offset < bytes.length) {
        const found = [];
        try {
            const count = readUByte();
            for (let i = 0; i < count; i++) {
                const custom = {
                    name: readString(),
                    file: readString(),
                    pitch: readByte(),
                    key: readByte() !== 0
                };
                custom.isRainbowToggle = custom.name === 'Toggle Rainbow';
                custom.isTempo = custom.name === 'Tempo Changer';
                if (!custom.isRainbowToggle && !custom.isTempo) {
                    custom.sound = customSound(custom.name, custom.file);
                }
                found.push(custom);
            }
            customInstruments = found;
        } catch { /* keep the vanilla instruments */ }
    }

    // A tempo changer is a custom instrument whose fine pitch sets the new
    // tempo. Its notes are not sounds.
    for (const note of notes) {
        if (note.instrument < NBS_INSTRUMENTS.length) continue;
        const custom = customInstruments[note.instrument - NBS_INSTRUMENTS.length];
        if (custom?.isTempo) {
            tempoSections.push({ startTick: note.tick, tempo: Math.abs(note.pitch) * 100 / 15 });
        }
    }
    tempoSections.sort((a, b) => a.startTick - b.startTick);

    const song = new Song((songName || '').trim().length > 0 ? songName : fileName);
    if (loop > 0) {
        song.looping = true;
        song.loopPosition = milli(loopStartTick);
        song.loopCount = maxLoopCount;
    }

    for (const note of notes) {
        let instrument;
        let key;
        if (note.instrument < NBS_INSTRUMENTS.length) {
            instrument = instruments[note.instrument];
            key = note.key + note.pitch / 100;
        } else {
            const custom = customInstruments[note.instrument - NBS_INSTRUMENTS.length];
            if (!custom || custom.isTempo) continue;
            // The rainbow toggle is a chat effect in the reference, not a sound.
            if (custom.isRainbowToggle) continue;
            instrument = { id: -1, name: custom.name, sound: custom.sound };
            key = note.key + custom.pitch - 45 + note.pitch / 100;
        }

        const layer = layers.length > note.layer ? layers[note.layer] : null;
        const layerVolume = layer ? layer.volume : 100;
        const panning = layer ? panPosition(note.panning, layer.stereo) : panPosition(note.panning, 100);
        song.add(new Note(instrument, key - 33, note.velocity * layerVolume / 10000, milli(note.tick), panning));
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

// The instrument whose own 25 semitones hold the pitch, or the one whose range
// is closest to it. A pitch between two ranges still gets an instrument, so the
// note is heard somewhere instead of being dropped.
function closestInstrument(candidates, pitch) {
    const covering = candidates.find(candidate => pitch >= candidate.offset && pitch <= candidate.offset + 24);
    if (covering) return covering;
    return candidates.reduce((best, candidate) =>
        Math.abs(candidate.offset - pitch) < Math.abs(best.offset - pitch) ? candidate : best);
}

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
        const instrument = closestInstrument(candidates, pitch);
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

// A single pole low pass, run both ways so the window keeps its timing. The
// harmonics of a piano note are louder than its fundamental, and that is what
// makes a pitch detector answer an octave too high.
function lowpass(samples, sr, cutoff, scratch) {
    const out = scratch?.out?.length === samples.length ? scratch.out : new Float32Array(samples.length);
    if (scratch) scratch.out = out;
    const a = Math.exp(-2 * Math.PI * cutoff / sr);
    let y = 0;
    for (let i = 0; i < samples.length; i++) {
        y = (1 - a) * samples[i] + a * y;
        out[i] = y;
    }
    y = 0;
    for (let i = samples.length - 1; i >= 0; i--) {
        y = (1 - a) * out[i] + a * y;
        out[i] = y;
    }
    return out;
}

const MIDI_OF_A4 = 69;

function midiOf(freq) {
    return MIDI_OF_A4 + 12 * Math.log2(freq / 440);
}

// A piano is MIDI program 0, and the reference plays that on the harp, with the
// bass below it and the bell above it. Same three sounds here, so a tune keeps
// one colour instead of changing instrument every half second.
const PIANO = [I('harp'), I('bass'), I('bell')];

function pianoNote(midi) {
    const pitch = Math.round(midi);
    const instrument = closestInstrument(PIANO, pitch);
    return { inst: instrument, pitch: pitch - instrument.offset };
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

    // One frame per 50 ms, on the game's own tick, with two voices: the melody
    // and the left hand. A piano piece is both at once, so one voice alone never
    // sounds like the tune. Every buffer is reused between frames so a long song
    // does not churn the heap.
    const melodyYin = {};
    const bassYin = {};
    const melodyLowpass = {};
    const bassLowpass = {};
    for (let start = 0; start + windowSize <= length; start += hop) {
        const samples = mono.subarray(start, start + windowSize);
        let sum = 0;
        for (let i = 0; i < windowSize; i++) sum += samples[i] * samples[i];
        const rms = Math.sqrt(sum / windowSize);

        if (rms >= rmsThreshold) {
            // Below 2 kHz, above the harmonics that confuse the detector, and
            // below 260 Hz for the bass line.
            const melody = detectPitch(lowpass(samples, sr, 2000, melodyLowpass), sr, melodyYin);
            if (melody) {
                const time = Math.trunc((start / sr) * 1000);
                // Soft frames stay audible, loud ones stay loud: the note block
                // volume is the only dynamics a song has.
                const volume = Math.min(1, 0.45 + rms * 3);
                const tune = pianoNote(midiOf(melody));
                // Every frame that has a pitch becomes a note, so a repeated
                // note in the song is heard again instead of being merged into
                // the one before it.
                song.add(new Note(tune.inst, tune.pitch, volume, time));

                const bass = detectPitch(lowpass(samples, sr, 260, bassLowpass), sr, bassYin);
                if (bass && bass < melody * 0.8) {
                    const low = pianoNote(midiOf(bass));
                    // Two voices on the same note at the same moment would only
                    // make that note louder, so the melody keeps it.
                    if (low.inst !== tune.inst || low.pitch !== tune.pitch) {
                        song.add(new Note(low.inst, low.pitch, volume * 0.8, time));
                    }
                }
            }
        }

        if (Date.now() - lastYield >= YIELD_AFTER_MS) {
            await yieldToLoop();
            lastYield = Date.now();
        }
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
