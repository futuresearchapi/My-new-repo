'use strict';

const mcData = require('minecraft-data');

// The serverbound "change game mode" packet first appears in protocol 771
// (1.21.6). Older servers have no such packet, so the bot has to fall back to
// the chat command there.
//
// The packet id depends on the protocol the client speaks:
//   771..774 (1.21.6 .. 1.21.11): 0x04
//   775 and up (26.1+):            0x05
// minecraft-protocol picks the id from the client version when the packet is
// written by name; these helpers only say whether that packet exists.
const CHANGE_GAMEMODE_MIN_PROTOCOL = 771;
const CHANGE_GAMEMODE_ID_771_TO_774 = 0x04;
const CHANGE_GAMEMODE_ID_FROM_775 = 0x05;
const CHANGE_GAMEMODE_PROTOCOL_26_1 = 775;

function versionAtLeast(version, major, minor, patch) {
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version ?? ''));
    if (!match) return false;
    const parts = [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
    const want = [major, minor, patch];
    for (let i = 0; i < 3; i += 1) {
        if (parts[i] !== want[i]) return parts[i] > want[i];
    }
    return true;
}

// A version name or a protocol number, as the number the check uses. A newer
// server the data does not know yet is above 1.21.6 by its name.
function protocolForVersion(version) {
    if (typeof version === 'number') return Number.isFinite(version) ? version : null;
    const text = String(version ?? '').trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) return Number(text);
    try {
        const protocol = mcData(text)?.version?.version;
        if (Number.isFinite(protocol)) return protocol;
    } catch {
        // The name is not one minecraft-data knows.
    }
    return versionAtLeast(text, 1, 21, 6) ? CHANGE_GAMEMODE_MIN_PROTOCOL : null;
}

function changeGamemodePacketId(protocol) {
    if (!Number.isFinite(protocol) || protocol < CHANGE_GAMEMODE_MIN_PROTOCOL) return null;
    return protocol >= CHANGE_GAMEMODE_PROTOCOL_26_1
        ? CHANGE_GAMEMODE_ID_FROM_775
        : CHANGE_GAMEMODE_ID_771_TO_774;
}

function supportsChangeGamemode(protocol) {
    return changeGamemodePacketId(protocol) !== null;
}

module.exports = {
    CHANGE_GAMEMODE_MIN_PROTOCOL,
    protocolForVersion,
    changeGamemodePacketId,
    supportsChangeGamemode
};
