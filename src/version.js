'use strict';

// What this bot is running, and whether the files on disk still match it.
//
// A deploy copies files to the host over SFTP and never restarts the bot, so
// the code on disk and the code in memory can differ until someone restarts.
// The fingerprint is taken once, when this module is first loaded (the commands
// load at start-up), and taken again when `info` asks for it.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
// Everything the bot runs: its own code and the manifest. The songs, the data
// folder and the config are not code, so a change to them needs no restart.
const CODE_PATHS = ['src', 'package.json'];
const MAX_FILES = 5000;
const MAX_BYTES = 16 * 1024 * 1024;

function collect(target, files) {
    let stat;
    try {
        stat = fs.statSync(target);
    } catch {
        return;
    }
    if (stat.isFile()) {
        files.push(target);
        return;
    }
    if (!stat.isDirectory()) return;

    let entries;
    try {
        entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const child = path.join(target, entry.name);
        if (entry.isDirectory()) collect(child, files);
        else if (entry.isFile()) files.push(child);
    }
}

// A short hash of the code on disk. Names go in as well as contents, so a
// rename counts. The first 12 hex characters are plenty to compare.
function fingerprint() {
    const files = [];
    for (const entry of CODE_PATHS) collect(path.join(ROOT, entry), files);
    files.sort();

    const hash = crypto.createHash('sha256');
    let bytes = 0;
    for (const file of files.slice(0, MAX_FILES)) {
        let data;
        try {
            data = fs.readFileSync(file);
        } catch {
            continue;
        }
        bytes += data.length;
        if (bytes > MAX_BYTES) break;
        hash.update(path.relative(ROOT, file).split(path.sep).join('/'));
        hash.update('\0');
        hash.update(data);
        hash.update('\0');
    }
    return hash.digest('hex').slice(0, 12);
}

const START_FINGERPRINT = fingerprint();

function packageJson() {
    try {
        return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    } catch {
        return {};
    }
}

// The commit count is the revision: it goes up with every commit, so the
// version on the info page grows without anyone editing package.json. A
// deployed host has no .git, so the deploy writes the same count into
// build.json as "revision".
let cachedVersion = null;

function revision() {
    try {
        const stamp = JSON.parse(fs.readFileSync(path.join(ROOT, 'build.json'), 'utf8'));
        const value = String(stamp?.revision ?? '').trim();
        if (/^\d+$/.test(value) && Number(value) > 0) return value;
    } catch { /* no build stamp */ }
    try {
        const count = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
            cwd: ROOT,
            timeout: 1000,
            stdio: ['ignore', 'pipe', 'ignore']
        }).toString().trim();
        if (/^\d+$/.test(count) && Number(count) > 0) return count;
    } catch { /* no git, or no checkout */ }
    return null;
}

function version() {
    if (cachedVersion) return cachedVersion;
    const base = String(packageJson().version || 'unknown');
    const count = revision();
    cachedVersion = count ? `${base}+${count}` : base;
    return cachedVersion;
}

// The deploy writes build.json next to package.json. A checkout run by hand
// has no such file, so git is asked instead, if there is a .git folder.
let cachedBuild = null;

function commit() {
    if (cachedBuild) return cachedBuild;

    let stamp = null;
    try {
        stamp = JSON.parse(fs.readFileSync(path.join(ROOT, 'build.json'), 'utf8'));
    } catch {
        stamp = null;
    }

    const fromStamp = String(stamp?.commit || '').trim();
    if (/^[0-9a-f]{7,40}$/i.test(fromStamp)) {
        cachedBuild = {
            commit: fromStamp.slice(0, 12),
            date: String(stamp?.commitDate || stamp?.built || '').trim() || null,
            source: 'build.json'
        };
        return cachedBuild;
    }

    try {
        const sha = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
            cwd: ROOT,
            timeout: 1000,
            stdio: ['ignore', 'pipe', 'ignore']
        }).toString().trim();
        if (sha) {
            cachedBuild = { commit: sha, date: null, source: 'git' };
            return cachedBuild;
        }
    } catch { /* no git, or no checkout */ }

    cachedBuild = { commit: null, date: null, source: null };
    return cachedBuild;
}

// Same fingerprint means the disk has not changed since start-up; a different
// one means a restart is what makes the new code run.
function restartState() {
    const current = fingerprint();
    return {
        changed: current !== START_FINGERPRINT,
        current,
        started: START_FINGERPRINT
    };
}

module.exports = {
    ROOT,
    fingerprint,
    startFingerprint: () => START_FINGERPRINT,
    version,
    commit,
    restartState
};
