'use strict';

const tellraw = require('./minecraft/tellraw');
const { serverAddress, serverName } = require('./minecraft/address');
const { PLAIN_MARKER } = require('./minecraft/chat');

function routePart(server, fallbackAddress) {
    const text = server ? serverName(server) : (String(fallbackAddress || '').trim() || '?');
    const address = server ? serverAddress(server) : (String(fallbackAddress || '').trim() || null);
    const part = { text, color: 'aqua' };

    if (address) {
        part.click = { action: 'copy_to_clipboard', value: address };
        part.hover = { text: address };
    } else {
        part.hover = { text };
    }

    return part;
}

// One message style for cross-server chat, shared by `netmsg` and `serverchat`.
// A server shows its name, with its address on hover and a click that copies it.
function routeComponent({ from, fromServer = null, toServer = null, fromAddress = '', toAddress = '', message }) {
    const limit = 256;
    const body = String(message ?? '').slice(0, limit);
    const route = [
        { text: '[', color: 'aqua' },
        routePart(fromServer, fromAddress)
    ];

    if (toServer || toAddress) {
        route.push({ text: ' -> ', color: 'aqua' });
        route.push(routePart(toServer, toAddress));
    }

    route.push({ text: '] ', color: 'aqua' });

    return [
        ...route,
        {
            text: String(from || '?'),
            color: 'green',
            click: { action: 'copy_to_clipboard', value: String(from || '?') },
            hover: {
                text: `sent from ${fromServer ? serverName(fromServer) : (fromAddress || '?')}`
            }
        },
        { text: ': ', color: 'gray' },
        { text: body, color: 'white' },
        // Invisible on the client; tells the bot this line is relayed text, not
        // a command to run again when the server echoes it back.
        { text: '', insertion: PLAIN_MARKER }
    ];
}

// Sends a tellraw to @a on that bot, through its core when the core is up.
function send(bot, component) {
    if (!bot || bot.state !== 'ready') return false;
    const version = bot.client?.version || null;
    return bot.chat(`/tellraw @a ${tellraw.payload(component, version)}`) !== false;
}

module.exports = { routeComponent, send };
