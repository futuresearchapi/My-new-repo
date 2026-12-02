'use strict';

// Android and Termux, decided in one place.
//
// Termux is a Linux userland on Android: the same kernel and the same layout
// under $PREFIX, but no glibc, no /usr/bin/env and no /etc/resolv.conf. Two
// builds are in use - the maintained F-Droid/GitHub app and the experimental
// Google Play fork - and both install to the same $PREFIX, so the build is
// recognised from the version name the app exports ("googleplay.2026.10.09")
// instead of guessed from a path.
//
// Everything platform-specific the bot needs is answered here: where Termux
// keeps sing-box and tor's geoip files, when the resolver has to be replaced,
// and what to tell a runtime that is too old to hold the database.

const fs = require('node:fs');
const path = require('node:path');

const TERMUX_PREFIX = '/data/data/com.termux/files/usr';
// node:sqlite is what the store is built on, and it arrived in 22.5.
const SQLITE_NODE = [22, 5];
// c-ares has no nameserver to read on Android. These are asked instead, and
// only for the lookups the system resolver does not carry (SRV records).
const PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];
// The WARP endpoint warproxy ships. Its engine resolves this name with the
// local resolver, which Android does not have, so it is looked up here.
const WARP_ENDPOINT_HOST = 'engage.cloudflareclient.com';

function safeRead(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
}

// Termux exports PREFIX for every shell it starts; the newer builds also export
// their own version, which is what tells the Play fork apart.
function isTermux(env = process.env) {
    if (!env) return false;
    if (env.TERMUX_VERSION || env.TERMUX_APP__PACKAGE_NAME || env.TERMUX_APP_PID) return true;
    return String(env.PREFIX || '').includes('/com.termux/files/usr');
}

function prefixOf(env = process.env) {
    const prefix = String(env?.PREFIX || '').trim();
    if (prefix.endsWith('/com.termux/files/usr')) return prefix;
    return isTermux(env) ? TERMUX_PREFIX : null;
}

function appVersion(env = process.env) {
    return String(env?.TERMUX_APP__VERSION_NAME || env?.TERMUX_VERSION || '').trim();
}

// The Play build says so in its version name. The old 0.101 app kept its
// packages on termux.net, which is the other way a Play install is recognised
// when the version is not exported at all.
function legacySources(prefix, readFile) {
    if (!prefix) return false;
    const text = readFile(path.join(prefix, 'etc', 'apt', 'sources.list'));
    if (!text) return false;
    return text.includes('termux.net') && !text.includes('termux.dev');
}

function variantOf(env = process.env, { prefix = prefixOf(env), readFile = safeRead } = {}) {
    if (!prefix) return null;
    const version = appVersion(env);
    if (/^googleplay/i.test(version)) return 'play';
    if (/^googleplay/i.test(String(env?.TERMUX_APP__PACKAGE_NAME || ''))) return 'play';
    if (legacySources(prefix, readFile)) return 'play';
    return 'maintained';
}

// Every Android userland the bot can meet, not only Termux: an Android node
// build outside Termux still has the same resolver and exec limits.
function isAndroid({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
    if (platform !== 'linux') return false;
    if (isTermux(env)) return true;
    return exists('/system/build.prop');
}

function detect({
    env = process.env,
    platform = process.platform,
    exists = fs.existsSync,
    readFile = safeRead
} = {}) {
    const termux = isTermux(env);
    const prefix = termux ? prefixOf(env) : null;
    const android = isAndroid({ env, platform, exists });
    return {
        platform,
        arch: process.arch,
        android,
        termux,
        variant: termux ? variantOf(env, { prefix, readFile }) : null,
        prefix,
        version: termux ? appVersion(env) : '',
        node: process.versions.node
    };
}

// Where a Termux package puts a binary, if it is installed there.
function prefixBin(info, name, exists = fs.existsSync) {
    if (!info?.prefix || !name) return null;
    const candidate = path.join(info.prefix, 'bin', name);
    return exists(candidate) ? candidate : null;
}

// warproxy has no prebuilt sing-box for bionic, and downloading the glibc one
// would leave a binary Android cannot run. The Termux package is the engine.
function singBoxPath(info, exists = fs.existsSync) {
    return prefixBin(info, 'sing-box', exists);
}

// tor's country data, wherever this machine keeps it.
function torGeoipPaths(info, exists = fs.existsSync) {
    if (!info?.prefix) return [];
    return [
        path.join(info.prefix, 'share', 'tor', 'geoip'),
        path.join(info.prefix, 'etc', 'tor', 'geoip')
    ].filter(candidate => exists(candidate));
}

function nodeParts(version = process.versions.node) {
    const [major = 0, minor = 0] = String(version).split('.').map(part => Number(part) || 0);
    return { major, minor };
}

// node:sqlite is compiled in on Termux's Node.js, but a distro build can leave
// it out, so it is asked rather than assumed.
let sqliteKnown = null;
function sqliteAvailable() {
    if (sqliteKnown !== null) return sqliteKnown;
    try {
        require('node:sqlite');
        sqliteKnown = true;
    } catch {
        sqliteKnown = false;
    }
    return sqliteKnown;
}

function sqliteMessage(info = detect()) {
    const { major, minor } = nodeParts();
    const [wantMajor, wantMinor] = SQLITE_NODE;
    const tooOld = major < wantMajor || (major === wantMajor && minor < wantMinor);
    const lines = [
        tooOld
            ? `the database needs node:sqlite, and this Node.js (${process.versions.node}) is older than ${wantMajor}.${wantMinor}, where it arrived.`
            : `the database needs node:sqlite, and this Node.js build (${process.versions.node}) was compiled without it.`
    ];
    if (info.termux) {
        lines.push(tooOld
            ? 'In Termux: pkg update && pkg upgrade && pkg install nodejs, then restart Termux.'
            : "Termux's nodejs package includes node:sqlite; reinstall it with pkg install nodejs.");
        if (info.variant === 'play') {
            lines.push(
                'This is the Google Play build of Termux, which is experimental. If pkg fails ' +
                '(NO_PUBKEY, Unable to locate package), install Termux from F-Droid or its ' +
                'GitHub releases instead.'
            );
        }
    } else {
        lines.push(tooOld
            ? `Install Node.js ${wantMajor}.${wantMinor} or newer (node:sqlite arrived in ${wantMajor}.${wantMinor}).`
            : 'Install a Node.js build that includes SQLite: the official binaries and the Termux nodejs package do.');
    }
    return lines.join('\n');
}

// Checked before anything is opened, so an old runtime gets one actionable line
// instead of a stack trace from the store.
function runtimeCheck({ version = process.versions.node, info = detect(), sqlite = sqliteAvailable() } = {}) {
    const { major, minor } = nodeParts(version);
    const [wantMajor, wantMinor] = SQLITE_NODE;
    if (major < wantMajor || (major === wantMajor && minor < wantMinor)) {
        const where = info.termux ? 'Termux' : 'this machine';
        return {
            ok: false,
            info,
            message:
                `vbot needs Node.js ${wantMajor}.${wantMinor} or newer (this is ${version}).\n` +
                (info.termux
                    ? 'In Termux: pkg update && pkg upgrade && pkg install nodejs, then restart Termux.'
                    : `Update Node.js on ${where} and run it again.`)
        };
    }
    if (!sqlite) return { ok: false, info, message: sqliteMessage(info) };
    return { ok: true, info, message: '' };
}

function summary(info = detect()) {
    const parts = [`${info.platform}-${info.arch}`, `node ${info.node}`];
    if (info.termux) {
        const build = info.variant === 'play' ? 'Google Play build' : 'F-Droid/GitHub build';
        parts.push(`Termux (${build}, ${info.prefix})`);
    } else if (info.android) {
        parts.push('Android');
    }
    return `platform: ${parts.join(', ')}`;
}

module.exports = {
    PUBLIC_DNS_SERVERS,
    SQLITE_NODE,
    TERMUX_PREFIX,
    WARP_ENDPOINT_HOST,
    appVersion,
    detect,
    isAndroid,
    isTermux,
    legacySources,
    nodeParts,
    prefixBin,
    prefixOf,
    runtimeCheck,
    singBoxPath,
    sqliteAvailable,
    sqliteMessage,
    summary,
    torGeoipPaths,
    variantOf
};
