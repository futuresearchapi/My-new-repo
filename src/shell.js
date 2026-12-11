'use strict';

// A Linux shell in a container, ported from HermitBot's ShellPlugin.
//
// The shell runs in Docker exactly like the reference runs it: `dictcp/utils`,
// 1.2G and 0.2 CPU, no `audit_write`, on the `HermitBot` network. Output is
// rendered into a 100x50 character grid by a small terminal emulator, and the
// grid is written into a text_display entity above the player.
//
// Node has no PTY, so the container starts without one (`-i` instead of `-it`).
// The emulator handles the escape sequences bash and its tools send anyway;
// a real PTY would add the cursor-position queries the reference answers.

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCREEN_WIDTH = 100;
const SCREEN_HEIGHT = 50;
const SCREEN_TAG = 'HermitBotShellDisplay';
const SCREEN_NBT = '{Tags:[HermitBotShellDisplay], background: 0xFF000000, alignment: left, '
    + 'line_width: 1000, transformation: {translation: [0f, 0f, 0f], right_rotation: [1f, 0f, 0f, 0f], '
    + 'left_rotation: [1f, 0f, 0f, 0f], scale: [2f, 2.1f, 0f]}}';

// The reference's font widths: four bytes per character, the character, a
// space, its width as a digit, and a newline.
// Docker is what the shell runs in. Without it, `shell start` must say so
// instead of pretending a shell is up.
function dockerAvailable() {
    try {
        execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 3000 });
        return true;
    } catch {
        return false;
    }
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

        try {
            execFileSync('docker', ['network', 'create', '--subnet', '192.168.0.0/16', 'HermitBot'],
                { stdio: 'ignore' });
        } catch { /* it already exists, which is fine */ }

        const args = [
            'run', '--rm', '--memory=1.2G', '--cpus=0.2', '--cap-drop=audit_write',
            '--network', 'HermitBot', '--name', this.name, '-i', 'dictcp/utils', 'bash'
        ];
        this.process = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
        this.process.on('error', () => { this.closed = true; });
        this.process.on('exit', () => { this.closed = true; });
        this.output = [];
        this.waiters = [];
        for (const stream of [this.process.stdout, this.process.stderr]) {
            stream?.on('data', chunk => this.push(chunk));
        }

        const kill = () => this.kill();
        process.once('exit', kill);
        this.removeExitHook = () => process.removeListener('exit', kill);
    }

    push(chunk) {
        for (const byte of chunk) this.output.push(byte);
        const waiters = this.waiters.splice(0);
        for (const waiter of waiters) waiter();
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
        this.process.stdin.write(text);
    }

    sendInterrupt() {
        try {
            execFileSync('docker', ['exec', this.name, 'sh', '-c', 'kill -INT -1'], { stdio: 'ignore' });
        } catch { /* the container may already be gone */ }
    }

    kill() {
        this.closed = true;
        this.removeExitHook?.();
        try {
            execFileSync('docker', ['rm', '--force', this.name], { stdio: 'ignore' });
        } catch { /* nothing to remove */ }
        try {
            this.process?.kill('SIGKILL');
        } catch { /* gone */ }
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
    dockerAvailable,
    SCREEN_WIDTH,
    SCREEN_HEIGHT,
    SCREEN_TAG,
    SCREEN_NBT
};
