'use strict';

// Flushes the write-ahead log into the database file, then seals it so the
// committed data/vbot.sqlite.enc cannot be read without VBOT_DATA_KEY.
// The plaintext file is gitignored either way; without the key nothing is
// sealed, so a run with no secret persists nothing rather than leaking it.

const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../src/db');
const { seal, sealedPath } = require('../src/secure');

const ROOT = path.join(__dirname, '..');
const dbPath = path.resolve(ROOT, process.env.VBOT_DB || 'data/vbot.sqlite');

if (!fs.existsSync(dbPath)) {
    console.log(`no database at ${dbPath}, nothing to checkpoint`);
    process.exit(0);
}

const store = new Store(dbPath).open();
store.checkpoint();
store.close();

console.log(`checkpointed ${dbPath} (${fs.statSync(dbPath).size} bytes)`);

const sealed = seal(dbPath, process.env.VBOT_DATA_KEY);
if (sealed) {
    console.log(`sealed ${path.relative(ROOT, sealed)} (${fs.statSync(sealed).size} bytes); plaintext removed`);
} else {
    console.log(`VBOT_DATA_KEY is not set; ${path.relative(ROOT, dbPath)} stays unsealed and is not committed`);
}

module.exports = { dbPath, sealedPath };
