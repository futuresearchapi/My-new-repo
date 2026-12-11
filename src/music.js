'use strict';

// The song player behind the music command, ported from chipmunkbot.
//
// Songs are loaded in the background, queued, and played note by note: every
// tick the player sends the notes that are due as `playsound ... record` for
// everyone who has not asked for no music. The actionbar shows the song, its
// time and the note position.
//
// The reference plays through a command block with a tick loop; this does the
// same on a 50 ms timer.

const fs = require('node:fs');
const path = require('node:path');
const { songFromBytes } = require('./song');
const { isSoundCloud, loadSoundCloud } = require('./soundcloud');

// Only players who opted in hear it. `music join` adds the tag, `music leave`
// removes it, and the button in chat is the same command as a click.
const SELECTOR = '@a[tag=vbot_music]';
const SONG_DIR = path.join(__dirname, '..', 'songs');
const MAX_BYTES = 10 * 1024 * 1024;
// Two sends per server tick. A note lands in a command block and the server runs
// it on its next tick, so a 50 ms timer put every note one tick late and the
// rhythm drifted. A finer timer keeps each note close to its real time.
const TICK_MS = 25;
// Notes go out this much before they are due. The block's own tick and the trip
// to the server then use up the lead instead of delaying the sound.
const LEAD_MS = 100;
// A note later than this is dropped, not played. A burst of old notes is what
// made the song sound like it was catching up in lumps.
const LATE_MS = 250;
// How long the pre-roll lasts: the first notes go out before the clock starts.
const PREROLL_MS = LEAD_MS;
// Notes that the core did not take yet, oldest first. They are retried on the
// next tick instead of being dropped, so a busy core does not make the song
// skip. The cap only matters when the core stays down for a long time.
const MAX_PENDING = 600;

function formatTime(millis) {
    const seconds = Math.trunc(millis / 1000);
    const minutes = String(Math.trunc(seconds / 60));
    const rest = String(seconds % 60);
    return `${minutes}:${rest.length < 2 ? `0${rest}` : rest}`;
}

class SongPlayer {
    constructor(bot, run, tell) {
        this.bot = bot;
        this.run = run;
        this.tell = tell;
        // Called when a song starts, so the opt-in button can go out with it.
        this.onStart = null;
        this.current = null;
        this.queue = [];
        this.pending = [];
        this.loading = null;
        this.pitchValue = 0;
        this.ticksUntilPausedActionbar = 40;
        this.timer = null;
        if (!fs.existsSync(SONG_DIR)) fs.mkdirSync(SONG_DIR, { recursive: true });
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => this.tick(), TICK_MS);
        this.timer.unref?.();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.current = null;
        this.queue = [];
        this.pending = [];
    }

    async load(location) {
        if (this.loading) {
            this.tell('Already loading a song, cannot load another');
            return;
        }
        const isUrl = /^https?:\/\//i.test(location);
        this.tell(`Loading ${isUrl ? location : path.basename(location)}`);

        this.loading = (async () => {
            let bytes;
            let name;
            if (isUrl && isSoundCloud(location)) {
                ({ bytes, name } = await loadSoundCloud(location));
            } else if (isUrl) {
                const response = await fetch(location);
                if (!response.ok) throw new Error(`the download answered ${response.status}`);
                bytes = Buffer.from(await response.arrayBuffer());
                if (bytes.length > MAX_BYTES) throw new Error('That file is too large');
                name = path.basename(new URL(location).pathname) || 'song';
            } else {
                const target = path.resolve(SONG_DIR, location);
                if (!target.startsWith(path.resolve(SONG_DIR))) throw new Error('That path is outside the songs folder');
                const stat = fs.statSync(target);
                if (stat.size > MAX_BYTES) throw new Error('That file is too large');
                bytes = fs.readFileSync(target);
                name = path.basename(target);
            }
            return songFromBytes(bytes, name);
        })();

        try {
            const song = await this.loading;
            this.queue.push(song);
            this.tell(`Added ${song.name} to the song queue`);
        } catch (error) {
            this.tell(`Failed to load song: ${error.message}`);
        } finally {
            this.loading = null;
        }
    }

    tick() {
        const core = this.bot?.core;
        if (!core || core.ready !== true) return;

        if (!this.current) {
            if (!this.queue.length) return;
            this.current = this.queue.shift();
            this.pending = [];
            this.tell(`Now playing ${this.current.name}`);
            this.current.play();
            // Start the clock a moment later, so the opening notes have the same
            // lead as every note after them.
            this.current.startTime += PREROLL_MS;
            try { this.onStart?.(); } catch { /* a button is never fatal */ }
        }

        if (!this.current.paused || this.ticksUntilPausedActionbar-- < 0) {
            this.ticksUntilPausedActionbar = 40;
            this.run(`title ${SELECTOR} actionbar ${JSON.stringify({ text: this.actionbarText() })}`);
        }
        if (this.current.paused) return;

        this.current.advanceTime();
        this.flushNotes();
        // Collect what is due within the lead, not only what is due already.
        const horizon = this.current.time + LEAD_MS;
        while (this.pending.length < MAX_PENDING && this.current.reachedNextNote(horizon)) {
            const note = this.current.getNextNote();
            if (!note) break;
            this.pending.push(note);
        }
        this.flushNotes();

        if (this.current.finished()) {
            this.tell(`Finished playing ${this.current.name}`);
            this.current = null;
            this.pending = [];
        }
    }

    // Sends as many due notes as the core takes this tick. The rest wait here,
    // still in time order, so the next tick picks them up.
    flushNotes() {
        const now = this.current ? this.current.time : 0;
        while (this.pending.length) {
            const note = this.pending[0];
            // Too late to play in time: skip it, so the rest of the song stays on
            // the beat instead of arriving in one lump.
            if (now - note.time > LATE_MS) {
                this.pending.shift();
                continue;
            }
            const pitch = Math.min(2, Math.max(0,
                0.5 * (2 ** ((note.pitch + (this.pitchValue / 10)) / 12))));
            // Play at each opted-in player's own position. A bare playsound with
            // a selector does not place the sound for them on every server.
            const sent = this.run(`execute as ${SELECTOR} at @s run playsound ${note.instrument.sound} record @s ~ ~ ~ `
                + `${note.volume} ${pitch}`);
            if (!sent) return;
            this.pending.shift();
        }
    }

    actionbarText() {
        const song = this.current;
        const parts = [
            `Now playing ${song.name}`,
            `${formatTime(song.time)} / ${formatTime(song.length)}`,
            `${song.position} / ${song.size()}`
        ];
        if (song.paused) parts.push('Paused');
        else if (song.looping) {
            parts.push(song.loopCount > 0 ? `Looping (${song.currentLoop}/${song.loopCount})` : 'Looping');
        }
        return parts.join(' | ');
    }

    pitch(value) {
        this.pitchValue = value;
    }
}

module.exports = { SongPlayer, SONG_DIR, formatTime, MAX_BYTES };
