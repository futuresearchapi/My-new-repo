'use strict';

// Builds config.json for a workflow run from config.example.json.
// The committed config is the source of truth: hosts, ports, usernames and
// enabled flags are used exactly as they are there. Secrets only fill in the
// in-game auth keys, which must never be committed.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
const enabled = config.minecraft.servers.filter(server => server.enabled);
const discovery = config.minecraft?.discovery?.enabled === true;

// A run with nothing enabled is only a mistake when there is no list to join
// from: discovery adds the servers itself at startup, so it is enough on its own.
if (!enabled.length && !discovery) {
    console.error('no servers are enabled in config.example.json');
    console.error('set "enabled": true on at least one server, or turn on minecraft.discovery, and push again');
    process.exit(1);
}

const keys = {
    owner: process.env.BOT_OWNER_KEY,
    admin: process.env.BOT_ADMIN_KEY,
    trusted: process.env.BOT_TRUSTED_KEY
};
for (const [name, value] of Object.entries(keys)) {
    if (value) config.permissions.keys[name] = value;
}

if (process.env.BOT_PREFIXES) {
    config.bot.prefixes = process.env.BOT_PREFIXES.split(',').map(value => value.trim()).filter(Boolean);
}

// The Discord token is the only secret the bridge needs; channels and role ids
// stay in the committed config. Without it the bridge stays off, so a run
// without the secret is still a working bot.
const discordToken = String(process.env.DISCORD_TOKEN || '').trim();
if (discordToken) {
    config.discord = config.discord || {};
    config.discord.token = discordToken;
    config.discord.enabled = true;
}

// WARP is warproxy, an npm dependency the bot starts itself: a SOCKS5 proxy on
// localhost whose tunnel is the address the server sees. The workflow switches it
// on; without it the bot connects directly.
const warpRaw = process.env.VBOT_WARP;
const warpEnabled = warpRaw === undefined || warpRaw === null || String(warpRaw).trim() === ''
    ? true
    : ['true', '1', 'yes', 'on'].includes(String(warpRaw).toLowerCase());
config.warp = {
    ...(config.warp || {}),
    enabled: warpEnabled
};

// Tor is the fallback route for a connection that gets no answer at all. The
// workflow installs the binary and says whether it may be used, and from which
// country the exit has to be.
config.tor = { ...(config.tor || {}) };
if (process.env.VBOT_TOR) {
    config.tor.enabled = ['true', '1'].includes(String(process.env.VBOT_TOR).toLowerCase());
}
if (process.env.VBOT_TOR_COUNTRY) {
    config.tor.country = String(process.env.VBOT_TOR_COUNTRY).trim().toLowerCase();
}

// Nothing this run prints may carry server chat: the workflow log is public, and
// chat lines hold player names and addresses. The bot's output is kept off the
// log as well; this makes sure nothing chatty is even produced.
config.logging = { ...(config.logging || {}), chat: false, level: 'error' };

fs.writeFileSync(path.join(ROOT, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);

console.log(`config.json written: ${enabled.length} server(s) enabled${discovery ? ' (discovery on)' : ''}`);
if (!enabled.length) {
    console.log('no configured server is enabled; the servers come from the discovery list');
}
for (const server of enabled) {
    const who = server.username || (server.randomName ? 'a random name' : 'no name');
    console.log(`  ${server.id} -> ${server.host}:${server.port} as ${who}`);
}
console.log(config.discord?.enabled ? 'Discord bridge enabled from DISCORD_TOKEN' : 'Discord bridge disabled: no DISCORD_TOKEN secret');
