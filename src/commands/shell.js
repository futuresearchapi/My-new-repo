'use strict';

// A Linux shell in the world, ported from HermitBot's ShellPlugin.
//
// `shell start textdisplay` starts a shell on the bot's machine, with no
// Docker, and draws its screen on a text_display entity above the player.
// Every 100 ms the screen's changed bytes
// are rendered into the entity's text, exactly as the reference does it.
// `shell run`, `shell keys`, `shell int`, `shell kill` and `shell respawn` work
// on that shell. Chat shells are disabled in the reference and stay disabled
// here, with the same message.

const playerdata = require('../playerdata');
const {
    Shell, Screen, loadCharacterWidths, shellProblem,
    SCREEN_TAG, SCREEN_TEXT_TAG, SCREEN_GAP, SCREEN_NBT, SCREEN_TEXT_NBT, blackText, stripAnsi
} = require('../shell');

const state = new WeakMap();
const characterWidths = loadCharacterWidths();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const KEYS = new Map([
    ['escape', 27], ['enter', 10], ['backspace', 8], ['tab', 9], ['delete', 127], ['space', 32]
]);
for (let code = 0x21; code <= 0x7e; code++) KEYS.set(String.fromCharCode(code), code);
KEYS.set(' ', 32);

function shellFor(bot) {
    return state.get(bot) || null;
}

function setShell(bot, shell) {
    if (shell) state.set(bot, shell);
    else state.delete(bot);
}

// A shell for a command that did not ask for one: the ai's shell tool runs in
// the same shell `shell start` uses, and opens one itself when none is open.
// The bot keeps it until it dies, so a second call reuses the same shell.
function ensureShell(bot, server = bot?.server || {}) {
    const existing = shellFor(bot);
    if (existing && !existing.closed) return existing;
    if (shellProblem()) return null;

    const created = new Shell({
        username: server.username || 'bot',
        host: server.host || 'server',
        port: server.port || 25565,
        textDisplay: false
    });
    setShell(bot, created);
    return created;
}

// Run one command and give back what it printed. Nothing here takes the output
// from the screen: the lines are watched as they come, so a text display keeps
// drawing the same bytes.
const SHELL_IDLE_MS = 700;
const SHELL_TIMEOUT_MS = 10000;

async function runInShell(bot, command, { timeoutMs = SHELL_TIMEOUT_MS } = {}) {
    const text = String(command ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
    if (!text) return { ok: false, error: 'The command is empty.' };

    const shell = ensureShell(bot);
    if (!shell) return { ok: false, error: 'This machine has no shell program to run.' };
    if (shell.closed) {
        setShell(bot, null);
        return { ok: false, error: 'The shell has stopped.' };
    }

    // A command that never prints is cut off rather than left to hang.
    const wait = Math.max(500, Math.min(30000, Number(timeoutMs) || SHELL_TIMEOUT_MS));
    const lines = [];
    let lastOutput = Date.now();
    const unwatch = shell.watchLines(line => {
        lines.push(line);
        lastOutput = Date.now();
    });

    try {
        const started = Date.now();
        shell.send(`${text}\n`);
        await new Promise(resolve => {
            const timer = setInterval(() => {
                const now = Date.now();
                const quiet = now - lastOutput;
                if (now - started >= wait || (lines.length && quiet >= SHELL_IDLE_MS)) {
                    clearInterval(timer);
                    resolve();
                }
            }, 50);
        });
    } finally {
        unwatch();
    }

    // The terminal echoes the command back; that line is not output.
    const body = lines
        .map(stripAnsi)
        .filter(line => !line.trim().endsWith(text))
        .join('\n')
        .trim();

    return {
        ok: true,
        command: text,
        output: body.slice(0, 4000) || '(the command printed nothing)',
        ...(lines.length ? {} : { note: 'nothing came back in time' })
    };
}

async function draw(ctx, shell) {
    const screen = new Screen(characterWidths);
    let last = '';
    while (!shell.closed && state.get(ctx.bot) === shell && !ctx.bot.destroyed) {
        let changes = false;
        let bell = false;
        while (shell.pending) {
            changes = true;
            screen.byte(shell.takeByte());
            if (screen.bell) {
                bell = true;
                screen.bell = false;
            }
        }

        if (bell) {
            ctx.run(`playsound block.bell.use block @a ${shell.x} ${shell.y} ${shell.z}`);
        }

        if (changes) {
            const output = screen.render();
            if (output !== last) {
                last = output;
                ctx.run(`data merge entity @e[tag=${SCREEN_TAG},limit=1] {text:{text:"${blackText(output)}"}}`);
                ctx.run(`data merge entity @e[tag=${SCREEN_TEXT_TAG},limit=1] {text:{text:"${output}"}}`);
            }
        }

        await sleep(100);
    }
}

module.exports = {
    name: 'shell',
    description: 'Use a linux shell',
    usage: 'shell start textdisplay|kill|int|run <command>|respawn|keys <keys>',
    level: 'public',

    async execute(ctx) {
        // The reference turns the whole command into a refusal when its config
        // has no value for it; the key is the switch.
        if (ctx.config.shell?.enabled === false) return ctx.reply('Shell plugin is disabled in config.');

        const [sub, ...rest] = ctx.args;
        const shell = shellFor(ctx.bot);

        if (!sub) {
            return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
        }

        if (sub === 'start') {
            const mode = String(rest[0] || '').toLowerCase();
            if (mode === 'chat') return ctx.reply('Chat shells are currently disabled.');
            if (mode !== 'textdisplay') return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

            // A shell the ai opened has no screen; `start` takes it over and
            // gives the player the text display they asked for.
            if (shell && shell.isTextDisplay) return ctx.reply('A shell is already open on this bot!');
            if (shell) {
                shell.kill();
                setShell(ctx.bot, null);
            }
            // The shell runs on the bot's own machine. A machine with no shell
            // program at all gets a clear answer instead of an empty screen.
            const problem = shellProblem();
            if (problem) return ctx.reply(`The shell did not start: ${problem}`);
            const spot = await playerdata.position(ctx, ctx.self);
            if (!spot) return ctx.reply("Couldn't get your position");

            const created = new Shell({
                username: ctx.bot.server?.username || 'bot',
                host: ctx.bot.server?.host || 'server',
                port: ctx.bot.server?.port || 25565,
                x: spot.x,
                y: spot.y,
                z: spot.z,
                textDisplay: true
            });
            setShell(ctx.bot, created);
            ctx.run(`summon text_display ${spot.x} ${spot.y} ${spot.z} ${SCREEN_NBT}`);
            ctx.run(`summon text_display ${spot.x} ${spot.y} ${spot.z + SCREEN_GAP} ${SCREEN_TEXT_NBT}`);
            ctx.reply(`Shell started at ${spot.x} ${spot.y} ${spot.z}`);
            // The screen keeps drawing while the shell is open; the command
            // itself returns at once so other commands still run.
            draw(ctx, created).catch(error => {
                ctx.logger?.debug?.(`shell drawing stopped: ${error.message}`);
                setShell(ctx.bot, null);
            });
            return undefined;
        }

        if (sub === 'kill') {
            if (!shell) return ctx.reply('There is no alive shell on this bot!');
            shell.kill();
            setShell(ctx.bot, null);
            ctx.run(`kill @e[tag=${SCREEN_TAG}]`);
            ctx.run(`kill @e[tag=${SCREEN_TEXT_TAG}]`);
            return ctx.reply('Shell killed');
        }

        if (sub === 'int') {
            if (!shell) return ctx.reply('There is no alive shell on this bot!');
            shell.sendInterrupt();
            return ctx.reply('Sent interrupt');
        }

        if (sub === 'run') {
            if (!shell) return ctx.reply('You need to start a shell!');
            const command = rest.join(' ');
            if (!command) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            shell.send(`${command}\n`);
            return ctx.reply('Command sent');
        }

        if (sub === 'respawn') {
            if (!shell) return ctx.reply('There is no shell open to respawn');
            if (!shell.isTextDisplay) return ctx.reply('Can only respawn text display shells');
            ctx.run(`kill @e[tag=${SCREEN_TAG}]`);
            ctx.run(`kill @e[tag=${SCREEN_TEXT_TAG}]`);
            await sleep(100);
            ctx.run(`summon text_display ${shell.x} ${shell.y} ${shell.z} ${SCREEN_NBT}`);
            ctx.run(`summon text_display ${shell.x} ${shell.y} ${shell.z + SCREEN_GAP} ${SCREEN_TEXT_NBT}`);
            return ctx.reply('Respawned shell');
        }

        if (sub === 'keys') {
            if (!shell) return ctx.reply('You need to start a shell!');
            const keys = rest.join(' ').split(/\s+/).filter(Boolean);
            if (!keys.length) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            for (const key of keys) {
                const code = KEYS.get(key.toLowerCase());
                if (code === undefined) {
                    ctx.reply(`Don't know key ${key.toLowerCase()}`);
                    continue;
                }
                shell.send(String.fromCharCode(code));
            }
            return ctx.reply('Command sent');
        }

        return ctx.reply(`Unknown shell option "${sub}".`);
    }
};

// The ai's shell tool runs through these, in the same shell as `shell`.
module.exports.runInShell = runInShell;
module.exports.ensureShell = ensureShell;
