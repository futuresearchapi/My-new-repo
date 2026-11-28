'use strict';

// The database is committed so the bot keeps its state between workflow runs,
// and it holds player addresses. It is therefore sealed with AES-256-GCM
// before it goes into git and unsealed again at startup.
//
// The passphrase is never in the repository: it comes from VBOT_DATA_KEY, so
// a checkout without that secret has nothing readable to offer.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAGIC = Buffer.from('VBOTENC1', 'ascii');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES;

function derive(passphrase, salt) {
    return crypto.scryptSync(String(passphrase), salt, 32);
}

function encryptBuffer(buffer, passphrase) {
    if (!passphrase) throw new Error('a passphrase is required to encrypt');
    const salt = crypto.randomBytes(SALT_BYTES);
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', derive(passphrase, salt), iv);
    const body = Buffer.concat([cipher.update(buffer), cipher.final()]);
    return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

function decryptBuffer(buffer, passphrase) {
    if (!passphrase) throw new Error('a passphrase is required to decrypt');
    if (buffer.length < HEADER_BYTES || !buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new Error('not an encrypted vbot data file');
    }
    let offset = MAGIC.length;
    const salt = buffer.subarray(offset, (offset += SALT_BYTES));
    const iv = buffer.subarray(offset, (offset += IV_BYTES));
    const tag = buffer.subarray(offset, (offset += TAG_BYTES));
    const body = buffer.subarray(offset);
    const decipher = crypto.createDecipheriv('aes-256-gcm', derive(passphrase, salt), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
}

function writeAtomic(file, data) {
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, data, { mode: 0o600 });
    fs.renameSync(temp, file);
}

function sealedPath(file) {
    return `${file}.enc`;
}

// Encrypts a plaintext database into <file>.enc and removes the plaintext, so
// the file that is committed is the one that cannot be read without the key.
function seal(file, passphrase) {
    if (!passphrase) return null;
    if (!fs.existsSync(file)) return null;
    const out = sealedPath(file);
    writeAtomic(out, encryptBuffer(fs.readFileSync(file), passphrase));
    for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(`${file}${suffix}`, { force: true });
    }
    return out;
}

// Puts the plaintext database back before the store opens, when only the
// sealed copy is present. The plaintext stays gitignored and is removed again
// by the next seal.
function unseal(file, passphrase) {
    const out = sealedPath(file);
    if (fs.existsSync(file)) return { state: 'plaintext' };
    if (!fs.existsSync(out)) return { state: 'missing' };
    if (!passphrase) return { state: 'locked' };

    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, decryptBuffer(fs.readFileSync(out), passphrase));
    return { state: 'decrypted' };
}

module.exports = {
    HEADER_BYTES,
    MAGIC,
    decryptBuffer,
    encryptBuffer,
    seal,
    sealedPath,
    unseal
};
