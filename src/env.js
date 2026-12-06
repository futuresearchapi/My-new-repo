'use strict';

// Fills process.env from .env at the repo root, which is where the ai command's
// API key lives. Node's own loader is used, so the file needs no dependency:
// `node --env-file=.env` does the same for a script started by hand. A variable
// already in the environment wins over the file, and a missing .env is not an
// error - the key may come from the environment (a workflow secret) instead.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function loadEnv(file = path.join(ROOT, '.env')) {
    if (typeof process.loadEnvFile !== 'function') return false;
    if (!fs.existsSync(file)) return false;
    try {
        process.loadEnvFile(file);
        return true;
    } catch {
        // A malformed .env only costs the variables it holds; the bot still runs.
        return false;
    }
}

module.exports = { loadEnv, ROOT };
