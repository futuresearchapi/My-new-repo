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

// A note block covers 25 semitones from its base. A note outside that range
// moves by whole octaves until it is inside, as the reference does, so a high
// or low note keeps its own pitch instead of being flattened onto one value.
function playPitch(note, shift = 0) {
    const semitones = note.pitch + shift / 10;
    let key = semitones + 33;
    while (key < 33) key += 12;
    while (key > 57) key -= 12;
    return Math.min(2, Math.max(0.5, 0.5 * (2 ** ((key - 33) / 12))));
}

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
        // Timing of the song that is playing, filled in by noteForLog and summed
        // up when the song ends. It is what the lead and the late limit are
        // tuned from, instead of a guess.
        this.stats = null;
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
        this.finishStats('stopped');
        this.current = null;
        this.queue = [];
        this.pending = [];
    }

    // The bot's logger already carries the server's name. A missing logger is
    // never an error here: the song still plays without its numbers.
    log(level, text) {
        const logger = this.bot?.log;
        const write = logger?.[level] || logger?.info;
        if (typeof write === 'function') write.call(logger, text);
    }

    // One record per song. `leads` holds every sent note's lead in ms, positive
    // when the note went out before it was due. The count of notes and the note
    // times are kept so the summary can say how much of the song was in time.
    startStats(song) {
        this.stats = {
            name: song.name,
            notes: song.size(),
            startedAt: Date.now(),
            sent: 0,
            dropped: 0,
            refused: 0,
            lateSends: 0,
            worstLate: 0,
            dropWorst: 0,
            refusedWorst: 0,
            leads: []
        };
        this.log('info', `music ${song.name}: ${song.size()} notes, ${formatTime(song.length)} long`);
    }

    // A note goes out. `due` is the song clock time it should sound at and `at`
    // is the song clock when the core took it, so the lead is `due - at`.
    noteSent(note, due, at) {
        const lead = due - at;
        const stats = this.stats;
        if (!stats) return;
        stats.sent++;
        stats.leads.push(lead);
        if (lead < 0) {
            stats.lateSends++;
            if (-lead > stats.worstLate) stats.worstLate = -lead;
        }
        // `wall` is the real time the core took it, so a listener's own clock
        // can be lined up against it.
        this.log('debug', `music note due=${due} at=${at} lead=${lead} wall=${Date.now()} pitch=${note.pitch} vol=${note.volume}`);
    }

    // A note was still waiting when it was already too late to play in time.
    noteDropped(note, due, at) {
        const late = at - due;
        const stats = this.stats;
        if (stats) {
            stats.dropped++;
            if (late > stats.dropWorst) stats.dropWorst = late;
        }
        this.log('debug', `music drop due=${due} at=${at} late=${late} pitch=${note.pitch}`);
    }

    // The core refused the note this tick. The note stays first in line, so this
    // counts the ticks spent waiting behind a full write budget.
    noteRefused(note, due, at) {
        const stats = this.stats;
        if (!stats) return;
        stats.refused++;
        const late = at - due;
        if (late > stats.refusedWorst) stats.refusedWorst = late;
        this.log('debug', `music refused due=${due} at=${at} late=${late}`);
    }

    // One summary per song, at info level, so the numbers show without turning
    // on debug for the whole bot.
    finishStats(reason = 'ended') {
        const stats = this.stats;
        this.stats = null;
        if (!stats) return;

        const leads = stats.leads.sort((a, b) => a - b);
        const count = leads.length;
        const percentile = q => leads[Math.min(count - 1, Math.max(0, Math.floor(q * count)))];
        const average = count ? Math.round(leads.reduce((sum, lead) => sum + lead, 0) / count) : 0;
        const seconds = ((Date.now() - stats.startedAt) / 1000).toFixed(1);

        this.log('info', `music ${stats.name} ${reason}: ${stats.sent}/${stats.notes} notes sent, `
            + `${stats.dropped} dropped as late, ${stats.refused} core refusals, ${seconds} s`);
        if (!count) return;
        this.log('info', `music ${stats.name} lead (early is positive): average ${average} ms, `
            + `p5 ${percentile(0.05)} ms, p50 ${percentile(0.5)} ms, min ${leads[0]} ms, max ${leads[count - 1]} ms; `
            + `${stats.lateSends} sent late, worst ${stats.worstLate} ms; `
            + `worst drop ${stats.dropWorst} ms late; worst refusal ${stats.refusedWorst} ms late`);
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
            this.startStats(this.current);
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
            this.finishStats('ended');
            this.current = null;
            this.pending = [];
        }
    }

    // Sends as many due notes as the core takes this tick. The rest wait here,
    // still in time order, so the next tick picks them up.
    flushNotes() {
        while (this.pending.length) {
            const song = this.current;
            if (!song) {
                this.pending = [];
                return;
            }
            // The song clock is what a note's own time is measured against.
            const now = song.time;
            const note = this.pending[0];
            // Too late to play in time: skip it, so the rest of the song stays on
            // the beat instead of arriving in one lump.
            if (now - note.time > LATE_MS) {
                this.pending.shift();
                this.noteDropped(note, note.time, now);
                continue;
            }
            // A silent note is not worth a command, as in the reference.
            if (note.volume <= 0) {
                this.pending.shift();
                continue;
            }
            const pitch = playPitch(note, this.pitchValue);
            // Play at each opted-in player's own position. A bare playsound with
            // a selector does not place the sound for them on every server. The
            // left offset is the song's pan, so a stereo song spreads out.
            const left = Number(note.position || 0) === 0 ? '0' : Number(note.position).toFixed(2);
            const sent = this.run(`execute as ${SELECTOR} at @s run playsound ${note.instrument.sound} record @s ^${left} ^0 ^0 `
                + `${note.volume} ${pitch}`);
            if (!sent) {
                this.noteRefused(note, note.time, now);
                return;
            }
            this.pending.shift();
            this.noteSent(note, note.time, now);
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
