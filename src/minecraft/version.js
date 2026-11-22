'use strict';

const mc = require('minecraft-protocol');

// What the client speaks, which is not the same question as what the server is.
//
// minecraft-protocol only carries data for the versions it shipped with. Left to
// itself it reads the server's own protocol number and, on anything newer, dies
// with "No data available for version 26.3" before a socket is opened. Pinning
// the newest version the library knows and letting the server's Via translate is
// the path that works on both an older server and a newer one.
//
// A server entry or `minecraft.version` in the config still wins, for the day a
// server needs a specific client.
function pickVersion({ server, config, supported } = {}) {
    const pinned = server?.version || config?.minecraft?.version;
    if (pinned) return pinned;
    const list = Array.isArray(supported) ? supported : mc.supportedVersions;
    return list?.[list.length - 1] || false;
}

module.exports = { pickVersion };
