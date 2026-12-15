'use strict';

// Chess, based on ChessModule.java: `chess start` opens a lobby as White,
// `chess join` takes Black, and the manager starts the board with `chess begin`.
// Players move by right-clicking a square or with `chess move e2e4`.

const { Chess } = require('../chess');
const tellraw = require('../minecraft/tellraw');

const games = new WeakMap();
const hooked = new WeakSet();

function versionOf(bot) {
    return bot?.client?.version || bot?.version || null;
}

function tellPlayer(bot, name, text, uuid = null) {
    if (!bot) return false;
    const version = versionOf(bot);
    const online = bot.onlinePlayer?.(name);
    const id = uuid || online?.uuid || bot.uuidFor?.(name) || null;
    const target = id && tellraw.uuidSupported(version) ? tellraw.uuidSelector(id) : (name || '@a');
    const component = tellraw.colorize(text) || { text };
    return bot.chat(tellraw.command(target, component, version));
}

function reply(ctx, text) {
    return tellPlayer(ctx.bot, ctx.username, text, ctx.uuid);
}

function chessFor(ctx) {
    const bot = ctx.bot;
    let chess = games.get(bot);
    if (!chess) {
        chess = new Chess({
            bot,
            prefix: ctx.prefix,
            announce: text => ctx.reply(text),
            feedback: (name, text) => tellPlayer(bot, name, text),
            run: command => bot.chat(`/${String(command).replace(/^\/+/, '')}`),
            logger: ctx.logger
        });
        games.set(bot, chess);
    }
    // Keep the current command bindings, so broadcasts use the active server
    // prefix and the latest public reply path.
    chess.prefix = ctx.prefix;
    chess.announce = text => ctx.reply(text);
    chess.log = ctx.logger;
    chess.run = command => bot.chat(`/${String(command).replace(/^\/+/, '')}`);

    if (!hooked.has(bot)) {
        hooked.add(bot);
        bot.on?.('chat', payload => {
            try { chess.handleChatLine(payload?.line || ''); } catch { /* a bad line is not fatal */ }
        });
        bot.on?.('disconnect', () => chess.cleanupOnDisconnect());
    }
    return chess;
}

module.exports = {
    name: 'chess',
    description: 'Play chess!',
    usage: 'chess start | join | begin | move <e2e4> | resign | stop | status',
    level: 'public',

    async execute(ctx) {
        const chess = chessFor(ctx);
        const sub = String(ctx.args[0] || '').toLowerCase();
        const rest = ctx.args.slice(1).join(' ');

        if (sub === 'start') {
            chess.startLobby(ctx.username, ctx.uuid);
            return undefined;
        }
        if (sub === 'join') {
            chess.join(ctx.username, ctx.uuid);
            return undefined;
        }
        if (sub === 'begin') {
            await chess.begin(ctx.username, ctx.uuid);
            return undefined;
        }
        if (sub === 'move') {
            chess.handleMove(ctx.username, ctx.uuid, rest);
            return undefined;
        }
        if (sub === 'resign') {
            chess.resign(ctx.username, ctx.uuid);
            return undefined;
        }
        if (sub === 'stop') {
            chess.stop(ctx.username);
            return undefined;
        }
        if (sub === 'status') {
            chess.status(ctx.username);
            return undefined;
        }
        if (sub === 'debug') {
            chess.debug(ctx.username);
            return undefined;
        }

        return ctx.help(this.name);
    }
};
