'use strict';

// Minecraft server-list status: the online/offline icon shown beside each
// server, decided only by whether the bot itself is connected. The icons are
// the game's own server_list sprites, written in MiniMessage sprite markup so
// they survive both the /bcmm broadcast and a plain text component. Discord
// cannot draw sprites, so it gets a short coloured word instead.

const { COLOR } = require('./style');

const SPRITES = Object.freeze({
    online: '<sprite:"minecraft:gui":server_list/ping_4>',
    unreachable: '<sprite:"minecraft:gui":server_list/unreachable>'
});

// ansi is the colour code Discord's ANSI block uses for the same state.
const SIGNALS = Object.freeze({
    online: { level: 'online', color: COLOR.note, ansi: 32, label: 'online', sprite: SPRITES.online },
    unreachable: { level: 'offline', color: COLOR.bad, ansi: 31, label: 'unreachable', sprite: SPRITES.unreachable }
});

function signalFor(connected) {
    return { ...(connected === true ? SIGNALS.online : SIGNALS.unreachable) };
}

function ansiSignal(connected) {
    const signal = signalFor(connected);
    return `\x1b[${signal.ansi}m${signal.label}\x1b[0m`;
}

module.exports = {
    SIGNALS,
    SPRITES,
    ansiSignal,
    signalFor
};
