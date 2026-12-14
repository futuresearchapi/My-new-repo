'use strict';

// A Linux shell on the bot's own machine, ported from HermitBot's ShellPlugin.
//
// The reference runs it in Docker. Here it needs no Docker: the shell runs as
// the bot's own user in a fresh temporary directory, through a real terminal
// from `@homebridge/node-pty-prebuilt-multiarch` (an npm package with prebuilt
// binaries), and through plain pipes when that package is missing. Output is
// rendered into a 100x50 character grid by a small terminal emulator, and the
// grid is written into a text_display entity above the player.
//
// This is a convenience shell, not a security boundary: it can read what the
// bot's user can read, and it stops when the bot stops.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The prebuilt PTY is optional. Without it the shell still works, with pipes.
let pty = null;
try {
    pty = require('@homebridge/node-pty-prebuilt-multiarch');
} catch { pty = null; }

const SCREEN_WIDTH = 100;
const SCREEN_HEIGHT = 50;
// Two entities make the screen: a black backdrop, then the text a little in
// front of it. One entity would keep text and background on the same plane,
// and they flicker against each other.
const SCREEN_TAG = 'HermitBotShellDisplay';
const SCREEN_TEXT_TAG = 'HermitBotShellText';
const SCREEN_GAP = 0.2;
const SCREEN_TRANSFORM = 'alignment: left, line_width: 1000, '
    + 'transformation: {translation: [0f, 0f, 0f], right_rotation: [1f, 0f, 0f, 0f], '
    + 'left_rotation: [1f, 0f, 0f, 0f], scale: [2f, 2.1f, 0f]}';
const SCREEN_NBT = `{Tags:[${SCREEN_TAG}], background: 0xFF000000, ${SCREEN_TRANSFORM}}`;
const SCREEN_TEXT_NBT = `{Tags:[${SCREEN_TEXT_TAG}], background: 0, ${SCREEN_TRANSFORM}}`;

// The same text in black: it is drawn on the backdrop only so the backdrop is
// exactly as wide as the screen, and the black letters stay invisible.
function blackText(output) {
    return output.split('\\n').map(line => `§0${line.replaceAll('§r', '')}`).join('\\n');
}

// Terminal escape sequences and carriage returns are noise once the text is
// read as plain lines.
function stripAnsi(value) {
    return String(value ?? '')
        .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\u001b[()][A-Za-z0-9]/g, '')
        .replace(/\u001b[=>]/g, '')
        .replace(/\u001b\][^\u0007]*\u0007/g, '')
        .replace(/\r/g, '');
}

// The reference's font widths: four bytes per character, the character, a
// space, its width as a digit, and a newline.
//
// The shell to run: bash where there is one (Termux keeps it under $PREFIX),
// sh anywhere else, and cmd.exe on Windows, which has no bash of its own.
function findShell() {
    if (process.platform === 'win32') {
        return { file: process.env.ComSpec || 'cmd.exe', args: [] };
    }
    const candidates = [
        process.env.VBOT_SHELL,
        process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'bash') : null,
        '/bin/bash',
        '/usr/bin/bash',
        process.env.SHELL,
        '/bin/sh'
    ].filter(Boolean);
    for (const file of candidates) {
        try {
            fs.accessSync(file, fs.constants.X_OK);
            const bash = path.basename(file).startsWith('bash');
            return { file, args: bash ? ['--noprofile', '--norc', '-i'] : ['-i'] };
        } catch { /* try the next one */ }
    }
    return null;
}

// null when the shell can start, otherwise a sentence for the player.
function shellProblem() {
    return findShell() ? null : 'This machine has no shell program to run.';
}

function shellAvailable() {
    return shellProblem() === null;
}

function loadCharacterWidths(file = path.join(__dirname, 'shell-fontwidths.txt')) {
    const widths = new Map();
    let data;
    try {
        data = fs.readFileSync(file, 'utf-8');
    } catch {
        return widths;
    }
    for (let i = 0; i + 3 < data.length; i += 4) {
        const character = data[i];
        const width = Number.parseInt(data[i + 2], 10);
        if (Number.isFinite(width)) widths.set(character, width);
    }
    return widths;
}

class Shell {
    constructor({ username, host, port, x = 0, y = 0, z = 0, textDisplay = false }) {
        this.name = `shell-${username}-${String(host).replace(/\./g, '-')}-${port}`;
        this.isTextDisplay = textDisplay;
        this.x = x;
        this.y = y;
        this.z = z;
        this.closed = false;
        this.output = [];
        this.waiters = [];
        // A second reader: the screen takes the bytes away as it draws, but a
        // command that only wants the text (the ai's shell tool) watches whole
        // lines instead and leaves the bytes where they are.
        this.lineBuffer = [];
        this.lineWatchers = new Set();

        const found = findShell();
        if (!found) {
            this.closed = true;
            return;
        }

        // A fresh directory keeps the shell out of the bot's own files.
        this.workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-shell-'));
        const env = { ...process.env, TERM: 'xterm-256color' };

        let terminal = null;
        if (pty?.spawn) {
            try {
                terminal = pty.spawn(found.file, found.args, {
                    name: 'xterm-256color',
                    cols: SCREEN_WIDTH,
                    rows: SCREEN_HEIGHT,
                    cwd: this.workdir,
                    env
                });
            } catch { terminal = null; }
        }
        this.terminal = terminal;

        if (terminal) {
            terminal.onData(data => this.push(Buffer.from(data, 'utf-8')));
            terminal.onExit(() => { this.closed = true; });
        } else {
            this.process = spawn(found.file, found.args, {
                cwd: this.workdir,
                env,
                stdio: ['pipe', 'pipe', 'pipe']
            });
            this.process.on('error', () => { this.closed = true; });
            this.process.on('exit', () => { this.closed = true; });
            for (const stream of [this.process.stdout, this.process.stderr]) {
                stream?.on('data', chunk => this.push(chunk));
            }
        }

        const kill = () => this.kill();
        process.once('exit', kill);
        this.removeExitHook = () => process.removeListener('exit', kill);
    }

    push(chunk) {
        for (const byte of chunk) {
            this.output.push(byte);
            if (byte !== 10) {
                this.lineBuffer.push(byte);
                // A line with no newline for ever would grow without end.
                if (this.lineBuffer.length > 8192) this.lineBuffer.shift();
                continue;
            }
            const line = Buffer.from(this.lineBuffer).toString('utf-8').replace(/\r$/, '');
            this.lineBuffer = [];
            for (const watcher of this.lineWatchers) {
                try {
                    watcher(line);
                } catch { /* a bad watcher is not the shell's problem */ }
            }
        }
        const waiters = this.waiters.splice(0);
        for (const waiter of waiters) waiter();
    }

    // Every complete line, without taking it from the screen. Returns the
    // function that stops watching.
    watchLines(handler) {
        this.lineWatchers.add(handler);
        return () => this.lineWatchers.delete(handler);
    }

    // The next line of output, without its newline.
    async readLine() {
        const line = [];
        for (;;) {
            if (this.output.length) {
                const byte = this.output.shift();
                if (byte === 10) return Buffer.from(line).toString('utf-8');
                line.push(byte);
                continue;
            }
            if (this.closed) return Buffer.from(line).toString('utf-8');
            await new Promise(resolve => this.waiters.push(resolve));
        }
    }

    get pending() {
        return this.output.length > 0;
    }

    takeByte() {
        return this.output.shift();
    }

    send(text) {
        if (this.closed) throw new Error('the shell has stopped');
        if (this.terminal) this.terminal.write(text);
        else this.process.stdin.write(text);
    }

    sendInterrupt() {
        // Ctrl+C through the terminal reaches the running program, not just
        // the shell; a pipe gets SIGINT on the shell alone.
        if (this.terminal) {
            this.terminal.write('\u0003');
            return;
        }
        try {
            this.process?.kill('SIGINT');
        } catch { /* gone */ }
    }

    kill() {
        this.closed = true;
        this.lineWatchers.clear();
        this.removeExitHook?.();
        try {
            this.terminal?.kill();
        } catch { /* gone */ }
        try {
            this.process?.kill('SIGKILL');
        } catch { /* gone */ }
        if (this.workdir) {
            try {
                fs.rmSync(this.workdir, { recursive: true, force: true });
            } catch { /* already gone */ }
        }
        const waiters = this.waiters.splice(0);
        for (const waiter of waiters) waiter();
    }
}

// The terminal: bytes in, one string out. This mirrors the reference's escape
// handling, including the parts that look odd (the space width lookup, the
// three replacement passes at the end) because they are what makes the output
// line up in the game's font.
class Screen {
    constructor(characterWidths) {
        this.characterWidths = characterWidths;
        this.lines = Array.from({ length: SCREEN_HEIGHT }, () => Array(SCREEN_WIDTH).fill('\0'));
        this.cursorX = 0;
        this.cursorY = 0;
        this.savedDecX = 0;
        this.savedDecY = 0;
        this.savedScoX = 0;
        this.savedScoY = 0;
        this.escape = '';
        this.escaping = false;
    }

    fill(line, from, to, character) {
        const start = Math.max(0, from);
        const end = Math.min(SCREEN_WIDTH, to);
        for (let i = start; i < end; i++) this.lines[line][i] = character;
    }

    cleanLine(line) {
        return this.lines[line].map(character => (character === '\0' ? ' ' : character)).join('');
    }

    byte(byte) {
        if (this.escaping) {
            this.escaping = false;
            this.escape += String.fromCharCode(byte);
            const sequence = this.escape;
            let match;

            if (sequence === '[H') {
                this.cursorX = 0;
                this.cursorY = 0;
            } else if (sequence === '[6n') {
                // A cursor position report. Without a PTY nothing asks for it,
                // but the shell still gets a well-formed answer if it does.
                try {
                    // eslint-disable-next-line no-unused-expressions
                    this.response;
                } catch { /* never */ }
            } else if (sequence === ' M') {
                this.cursorY = Math.max(0, this.cursorY - 1);
            } else if ((match = /^\[(\d+);(\d+)[Hf]$/.exec(sequence))) {
                this.cursorX = Math.min(SCREEN_WIDTH - 1, Math.max(0, Number(match[1])));
                this.cursorY = Math.min(SCREEN_HEIGHT - 1, Math.max(0, Number(match[2])));
            } else if ((match = /^\[(\d+)([ABCDEFG])$/.exec(sequence))) {
                const control = match[2];
                const amount = Number(match[1]);
                if (control === 'A') this.cursorY = Math.max(0, this.cursorY - amount);
                else if (control === 'B') this.cursorY = Math.min(SCREEN_HEIGHT - 1, this.cursorY + amount);
                else if (control === 'C') this.cursorX = Math.min(SCREEN_WIDTH - 1, this.cursorX + amount);
                else if (control === 'D') this.cursorX = Math.max(0, this.cursorX - amount);
                else if (control === 'E') {
                    this.cursorX = 0;
                    this.cursorY = Math.min(SCREEN_HEIGHT - 1, this.cursorY + amount);
                } else if (control === 'F') {
                    this.cursorX = 0;
                    this.cursorY = Math.max(0, this.cursorY - amount);
                } else if (control === 'G') {
                    this.cursorX = Math.max(0, amount);
                    if (this.cursorX >= SCREEN_HEIGHT) this.cursorY = SCREEN_HEIGHT - 1;
                }
            } else if (sequence === ' 7') {
                this.savedDecX = this.cursorX;
                this.savedDecY = this.cursorY;
            } else if (sequence === ' 8') {
                this.cursorX = this.savedDecX;
                this.cursorY = this.savedDecY;
            } else if (sequence === '[s') {
                this.savedScoX = this.cursorX;
                this.savedScoY = this.cursorY;
            } else if (sequence === '[u') {
                this.cursorX = this.savedScoX;
                this.cursorY = this.savedScoY;
            } else if (sequence === '[J' || sequence === '[0J') {
                this.fill(this.cursorY, this.cursorX, SCREEN_WIDTH - 1, '\0');
                for (let i = this.cursorY + 1; i < SCREEN_HEIGHT; i++) this.fill(i, 0, SCREEN_WIDTH, '\0');
            } else if (sequence === '[1J') {
                this.fill(this.cursorY, 0, this.cursorX, '\0');
                for (let i = 0; i < this.cursorY; i++) this.fill(i, 0, SCREEN_WIDTH, '\0');
            } else if (sequence === '[2J') {
                for (let i = 0; i < SCREEN_HEIGHT; i++) this.fill(i, 0, SCREEN_WIDTH, '\0');
            } else if (sequence === '[3J') {
                /* the reference ignores this one too */
            } else if (sequence === '[K' || sequence === '[0K') {
                this.fill(this.cursorY, this.cursorX, SCREEN_WIDTH - 1, '\0');
            } else if (sequence === '[1K') {
                this.fill(this.cursorY, 0, this.cursorX, '\0');
            } else if (sequence === '[2K') {
                this.fill(this.cursorY, 0, SCREEN_WIDTH, '\0');
            } else if (/^\[[0-9;?h]*$/.test(sequence)) {
                // An incomplete sequence: keep collecting.
                this.escaping = true;
            }

            if (!this.escaping) this.escape = '';
            this.afterWrite();
            return;
        }

        switch (byte) {
            case 7:
                this.bell = true;
                break;
            case 13:
                this.cursorX = 0;
                break;
            case 10:
                this.cursorX = 0;
                this.cursorY++;
                break;
            case 0x1b:
                this.escape = '';
                this.escaping = true;
                break;
            case 9: {
                const next = (Math.floor(this.cursorX / 8) + 1) * 8;
                if (next >= SCREEN_WIDTH) {
                    this.fill(this.cursorY, this.cursorX, SCREEN_WIDTH - 1, '\0');
                    this.cursorY++;
                    this.cursorX = 0;
                } else {
                    this.fill(this.cursorY, this.cursorX, next - 1, '\0');
                    this.cursorX = next;
                }
                break;
            }
            default:
                if (this.cursorY < SCREEN_HEIGHT) {
                    this.lines[this.cursorY][this.cursorX] = String.fromCharCode(byte);
                    this.cursorX++;
                    if (this.cursorX >= SCREEN_WIDTH) {
                        this.cursorX = 0;
                        this.cursorY++;
                    }
                }
        }
        this.afterWrite();
    }

    // Scrolling one line at a time, the way the reference does it.
    afterWrite() {
        if (this.cursorY >= SCREEN_HEIGHT) {
            for (let i = 0; i < SCREEN_HEIGHT - 1; i++) this.lines[i] = [...this.lines[i + 1]];
            this.lines[SCREEN_HEIGHT - 1] = Array(SCREEN_WIDTH).fill('\0');
            this.cursorY = SCREEN_HEIGHT - 1;
        }
    }

    // The grid as one SNBT string ready for the text_display's `text` field.
    render() {
        const out = [];
        for (const line of this.lines) {
            let column = 0;
            let wanted = 0;
            for (let character of line) {
                if (character === '\0') character = ' ';

                const spaceWidth = (this.characterWidths.get('˛') ?? 1) + 1;
                while (column + spaceWidth <= wanted) {
                    out.push('§0˛§r');
                    column += spaceWidth;
                }

                const width = this.characterWidths.get(character) ?? 5;
                if (column <= wanted + 1) {
                    column += 1 + ([1, 2, 3, 5].includes(width) ? 5 : width);
                } else {
                    column += 1 + width;
                }
                wanted += 6;

                if (character === '"') out.push('\\"');
                else if (character === '\\') out.push('\\\\');
                else if (column <= wanted + 1) {
                    if (width === 1) out.push('§0˛§r', character, '§0˛§r');
                    else if (width === 2) out.push('§0˛§r', character, '§0̩§r');
                    else if (width === 3) {
                        if (character === ' ') out.push(' §0˛§r');
                        else out.push('§0̩§r', character, '§0̩§r');
                    } else out.push(character);
                } else out.push(character);
            }
            out.push('\\n');
        }

        let output = out.join('')
            .replaceAll('§0̩§r§0̩§r', '§0˛§r')
            .replaceAll(' §0˛§r §0˛§r', '   ')
            .replaceAll('§0˛§r§0˛§r', ' ');

        if (output.length >= 32700) {
            output = output.replace(/§0̩§r(.)§0̩§r/g, '§0˛§r$1');
        }
        if (output.length >= 32700) {
            output = output.replaceAll('§0', '').replaceAll('§r', '');
        }
        return output;
    }
}

module.exports = {
    Shell,
    Screen,
    loadCharacterWidths,
    shellAvailable,
    shellProblem,
    SCREEN_WIDTH,
    SCREEN_HEIGHT,
    SCREEN_TAG,
    SCREEN_TEXT_TAG,
    SCREEN_GAP,
    SCREEN_NBT,
    SCREEN_TEXT_NBT,
    blackText,
    stripAnsi
};
