'use strict';

const { COLOR } = require('../style');

// Music, ported from chipmunkbot's MusicCommand: play a file from the songs
// folder or a URL, stop, skip, pause, list, loop, jump to a time and change the
// pitch.
//
// Hearing the music is opt-in, through the `vbot_music` tag. Everyone who has
// the tag can click "opt out"; everyone who does not can click "opt in". The
// button is a click token, so a click runs the command as the person who
// clicked it.

const fs = require('node:fs');
const path = require('node:path');
const tellraw = require('../minecraft/tellraw');
const { SongPlayer, SONG_DIR, formatTime } = require('../music');

const players = new WeakMap();
const NAME = /[^A-Za-z0-9_]/;
// A folder of five hundred songs is only usable in pages.
const LIST_PAGE_SIZE = 20;

// The list buttons quote a path for the command parser; the quotes are not part
// of the name.
function unquote(value) {
    const text = String(value || '').trim();
    if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
        return text.slice(1, -1).replace(/\\(['\\])/g, '$1');
    }
    return text;
}

function playerFor(ctx) {
    let player = players.get(ctx.bot);
    if (!player) {
        player = new SongPlayer(ctx.bot, command => ctx.run(command), text => ctx.reply(text));
        player.onStart = () => announceToggle(ctx);
        player.start();
        players.set(ctx.bot, player);
    }
    return player;
}

function opted(ctx, name) {
    const set = ctx.bot.musicOptIn || new Set();
    ctx.bot.musicOptIn = set;
    return set.has(String(name).toLowerCase());
}

// The one message a player gets: what music does for them, and the button that
// flips it. `ctx.reply` in this bot is per player, so the token is pinned to
// them and a click can only be theirs.
function toggleMessage(ctx) {
    const on = opted(ctx, ctx.username);
    const button = on
        ? { text: '[opt out]', color: COLOR.bad, bold: true, click: { action: 'suggest_command', value: `${ctx.prefix}music leave` } }
        : { text: '[opt in]', color: COLOR.good, bold: true, click: { action: 'suggest_command', value: `${ctx.prefix}music join` } };
    return {
        text: '',
        extra: [
            { text: on ? 'Music is on for you. ' : 'Music is off for you. ', color: COLOR.note },
            button,
            { text: on ? ' to stop hearing it.' : ' to hear it.', color: COLOR.note }
        ]
    };
}

// The two possible messages, built without consulting the (possibly stale)
// in-memory opt-in set: the actual tag in Minecraft is the source of truth.
function optInMessage(ctx) {
    return {
        text: '',
        extra: [
            { text: 'Music is off for you. ', color: COLOR.note },
            { text: '[opt in]', color: COLOR.good, bold: true, click: { action: 'suggest_command', value: `${ctx.prefix}music join` } },
            { text: ' to hear it.', color: COLOR.note }
        ]
    };
}

function optOutMessage(ctx) {
    return {
        text: '',
        extra: [
            { text: 'Music is on for you. ', color: COLOR.note },
            { text: '[opt out]', color: COLOR.bad, bold: true, click: { action: 'suggest_command', value: `${ctx.prefix}music leave` } },
            { text: ' to stop hearing it.', color: COLOR.note }
        ]
    };
}

// Core only: a command block takes a tellraw of any length, and a command that
// went out as chat was cut in the middle of its JSON. When the core cannot take
// it right now, try again for a moment instead of using chat.
function sendCore(run, text, tries = 8) {
    const attempt = left => {
        if (run(text) || left <= 0) return;
        const timer = setTimeout(() => attempt(left - 1), 250);
        timer.unref?.();
    };
    attempt(tries);
}

// The message a player gets is private, so the button is theirs: its token only
// answers for the player it was sent to.
function sendToggle(ctx, bot, name) {
    const message = toggleMessage({ ...ctx, bot, username: name });
    const component = bot.clickTokens?.transform
        ? bot.clickTokens.transform(message, 'music', { player: name })
        : message;
    const version = bot.client?.version || ctx.config.minecraft?.version || null;
    sendCore(text => bot.chat(text), tellraw.command(name, component, version));
}



// Tell every player which button flips their music. Players with the tag get
// "opt out"; everyone else gets "opt in". Clicking runs the command as the
// clicker, so the tag is added or removed for whoever clicked.
function announceToggle(ctx) {
    const bot = ctx.bot;
    const version = bot.client?.version || ctx.config?.minecraft?.version || null;
    const onComponent = bot.clickTokens?.transform
        ? bot.clickTokens.transform(optOutMessage(ctx), 'music')
        : optOutMessage(ctx);
    const offComponent = bot.clickTokens?.transform
        ? bot.clickTokens.transform(optInMessage(ctx), 'music')
        : optInMessage(ctx);
    // Through the core, like every other command: one whole tellraw each, which
    // a command block takes at any length. Chat cuts a long one in half, and the
    // cut half must never appear as text.
    sendCore(ctx.run, tellraw.command('@a[tag=vbot_music]', onComponent, version));
    sendCore(ctx.run, tellraw.command('@a[tag=!vbot_music]', offComponent, version));
}


module.exports = {
    name: 'music',
    description: 'Play music in game',
    usage: 'music play <file|url> | stop | skip | pause | list [dir] [page] | search <term> [page] | loop [count] | goto <m:ss> | pitch <n> | join | leave',
    level: 'public',

    async execute(ctx) {
        const bot = ctx.bot;
        const player = playerFor(ctx);
        const [sub, ...rest] = ctx.args;

        if (!sub) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        if (sub === 'join' || sub === 'leave') {
            const name = ctx.username;
            if (!name) return ctx.reply('Only a player can opt in.');
            const set = bot.musicOptIn || new Set();
            bot.musicOptIn = set;
            if (sub === 'join') {
                set.add(name.toLowerCase());
                ctx.run(`tag "${name}" add vbot_music`);
            } else {
                set.delete(name.toLowerCase());
                ctx.run(`tag "${name}" remove vbot_music`);
            }
            // The answer is private and carries the other button, so the same
            // click flips it back for that player only.
            sendToggle(ctx, bot, name);
            return ctx.reply(sub === 'join' ? `Music is on for ${name}.` : `Music is off for ${name}.`);
        }

        if (sub === 'play') {
            const location = unquote(rest.join(' '));
            if (!location) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            await player.load(location);
            return undefined;
        }

        if (sub === 'stop') {
            if (!player.current) return ctx.reply('No song is currently playing');
            player.finishStats('stopped');
            player.current = null;
            player.queue = [];
            player.pending = [];
            return ctx.reply('Stopped music playback');
        }

        if (sub === 'skip') {
            if (!player.current) return ctx.reply('No song is currently playing');
            player.finishStats('skipped');
            player.current = null;
            player.pending = [];
            return ctx.reply('Skipped the current song');
        }

        if (sub === 'pause') {
            const song = player.current;
            if (!song) return ctx.reply('No song is currently playing');
            if (!song.paused) {
                song.pause();
                return ctx.reply('Paused the current song');
            }
            song.play();
            return ctx.reply('Unpaused the current song');
        }

        if (sub === 'list') {
            // `music list [dir] [page]`: a page number is the last word, so a
            // folder with a number in its name still works as a path.
            const words = rest.map(word => String(word)).filter(Boolean);
            let page = 1;
            if (words.length && /^\d+$/.test(words[words.length - 1])) page = Math.max(1, Number(words.pop()));
            const wanted = unquote(words.join(' '));

            const root = path.resolve(SONG_DIR);
            const target = wanted ? path.resolve(root, wanted) : root;
            if (!target.startsWith(root)) return ctx.reply('That path is outside the songs folder.');
            let entries;
            try {
                entries = fs.readdirSync(target, { withFileTypes: true });
            } catch {
                return ctx.reply('The specified directory does not exist');
            }

            const relative = path.relative(root, target);
            const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
            const files = entries.filter(entry => !entry.isDirectory()).map(entry => entry.name).sort();
            const all = [
                ...directories.map(name => ({ name, directory: true })),
                ...files.map(name => ({ name, directory: false }))
            ];

            const pages = Math.max(1, Math.ceil(all.length / LIST_PAGE_SIZE));
            page = Math.min(page, pages);
            const startAt = (page - 1) * LIST_PAGE_SIZE;
            const shown = all.slice(startAt, startAt + LIST_PAGE_SIZE);

            const quote = value => `'${String(value).replace(/[\\']/g, character => `\\${character}`)}'`;
            const dirArg = relative ? `${quote(relative)} ` : '';
            const parts = [];
            let index = 0;

            for (const entry of shown) {
                const relativePath = quote(path.join(relative, entry.name));
                parts.push({
                    text: entry.directory ? `${entry.name}/\n` : `${entry.name}\n`,
                    color: (index++ % 2) === 0 ? COLOR.label : COLOR.heading,
                    click: {
                        action: 'suggest_command',
                        value: `${ctx.prefix}music ${entry.directory ? 'list' : 'play'} ${relativePath}`
                    },
                    hover: { action: 'show_text', value: `Click to ${entry.directory ? 'list' : 'play'} ${entry.name}` }
                });
            }
            if (!shown.length && !all.length) parts.push({ text: 'no songs here', color: COLOR.note });

            // Page arrows at the bottom, so a folder of hundreds of songs can be
            // walked without typing a page number.
            const footer = [];
            if (page > 1) {
                footer.push({
                    text: '[prev] ',
                    color: 'yellow',
                    click: { action: 'suggest_command', value: `${ctx.prefix}music list ${dirArg}${page - 1}`.trim() }
                });
            }
            if (page < pages) {
                footer.push({
                    text: '[next] ',
                    color: 'yellow',
                    click: { action: 'suggest_command', value: `${ctx.prefix}music list ${dirArg}${page + 1}`.trim() }
                });
            }
            footer.push({ text: `page ${page}/${pages}`, color: COLOR.note });

            const extra = [...parts];
            if (footer.length) {
                extra.push({ text: '\n', color: COLOR.note });
                for (const part of footer) extra.push(part);
            }

            return ctx.reply({
                text: `Songs${relative ? ` - ${relative}` : ''} (${all.length}) - `,
                color: COLOR.heading,
                extra
            });
        }

        if (sub === 'search') {
            const words = rest.map(word => String(word)).filter(Boolean);
            let page = 1;
            if (words.length && /^\d+$/.test(words[words.length - 1])) page = Math.max(1, Number(words.pop()));
            const term = unquote(words.join(' ')).toLowerCase();
            if (!term) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

            // Walk every file under songs/ and keep the ones whose name matches.
            const root = path.resolve(SONG_DIR);
            const matches = [];
            const walk = directory => {
                for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
                    const full = path.join(directory, entry.name);
                    if (entry.isDirectory()) { walk(full); continue; }
                    if (entry.name.toLowerCase().includes(term)) matches.push(path.relative(root, full));
                }
            };
            try { walk(root); } catch { return ctx.reply('Could not read the songs folder.'); }
            matches.sort((a, b) => a.localeCompare(b));

            const pages = Math.max(1, Math.ceil(matches.length / LIST_PAGE_SIZE));
            page = Math.min(page, pages);
            const startAt = (page - 1) * LIST_PAGE_SIZE;
            const shown = matches.slice(startAt, startAt + LIST_PAGE_SIZE);

            const quote = value => `'${String(value).replace(/[\\']/g, character => `\\${character}`)}'`;
            const parts = [];
            let index = 0;
            for (const relativePath of shown) {
                const name = path.basename(relativePath);
                parts.push({
                    text: `${name}\n`,
                    color: (index++ % 2) === 0 ? COLOR.label : COLOR.heading,
                    click: { action: 'suggest_command', value: `${ctx.prefix}music play ${quote(relativePath)}` },
                    hover: { action: 'show_text', value: `Click to play ${name}` }
                });
            }
            if (!shown.length) parts.push({ text: 'no matches', color: COLOR.note });

            const footer = [];
            if (page > 1) footer.push({ text: '[prev] ', color: 'yellow', click: { action: 'suggest_command', value: `${ctx.prefix}music search ${quote(term)} ${page - 1}` } });
            if (page < pages) footer.push({ text: '[next] ', color: 'yellow', click: { action: 'suggest_command', value: `${ctx.prefix}music search ${quote(term)} ${page + 1}` } });
            footer.push({ text: `page ${page}/${pages}`, color: COLOR.note });

            const extra = [...parts];
            if (footer.length) {
                extra.push({ text: '\n', color: COLOR.note });
                for (const part of footer) extra.push(part);
            }

            return ctx.reply({
                text: `Search "${term}" (${matches.length}) - `,
                color: COLOR.heading,
                extra
            });
        }

        if (sub === 'loop') {
            const song = player.current;
            if (!song) return ctx.reply('No song is currently playing');
            const count = Number.parseInt(rest[0], 10);
            if (Number.isFinite(count)) {
                song.looping = true;
                song.loopCount = count;
                return ctx.reply(`Enabled looping for ${count} times`);
            }
            song.looping = !song.looping;
            return ctx.reply(song.looping ? 'Enabled looping' : 'Disabled looping');
        }

        if (sub === 'goto') {
            const song = player.current;
            if (!song) return ctx.reply('No song is currently playing');
            const raw = String(rest[0] || '').trim();
            const match = /^(\d+):([0-5]?\d)$/.exec(raw);
            const millis = match
                ? (Number(match[1]) * 60 + Number(match[2])) * 1000
                : Number(raw) * 1000;
            if (!Number.isFinite(millis) || millis < 0 || millis > song.length) {
                return ctx.reply('Invalid timestamp for the current song');
            }
            song.setTime(millis);
            return ctx.reply(`Set the current time of the song to ${formatTime(millis)}`);
        }

        if (sub === 'pitch') {
            const value = Number.parseFloat(rest[0]);
            if (!Number.isFinite(value)) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            player.pitch(value);
            return ctx.reply(`Set the pitch to: ${value}`);
        }

        return ctx.reply(`Unknown music option "${sub}".`);
    }
};
