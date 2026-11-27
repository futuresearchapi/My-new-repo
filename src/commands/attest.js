'use strict';

// What the attestation tracker has seen, per player. A signature only proves
// authorship when its key is in the manifest, so the answer is deliberately
// split: verified (signed and claimed), valid-but-unclaimed, unknown-key,
// invalid, expired, replayed - and, most often, unsigned because the server
// relays no payloads at all.

const { LEVEL } = require('../permissions');

const COLOURS = {
    verified: '&a',
    'valid-but-unclaimed': '&e',
    'unknown-key': '&6',
    'invalid-signature': '&c',
    expired: '&c',
    replayed: '&c',
    unsigned: '&7'
};

function ago(ms) {
    if (!ms) return 'never';
    const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (seconds < 90) return `${seconds}s ago`;
    const minutes = Math.round(seconds / 60);
    return minutes < 90 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
}

function line(record) {
    const colour = COLOURS[record.status] || '&7';
    const who = record.claimed?.length ? record.claimed[0] : 'nobody';
    const text = record.text.length > 70 ? `${record.text.slice(0, 70)}...` : record.text;
    return `${colour}${record.status}&7 (${who}) ${ago(record.at)}: &f${text}`;
}

module.exports = {
    name: 'attest',
    aliases: ['attestation'],
    description: 'Signature status of chat lines: verified, unsigned, or invalid',
    usage: 'attest [player] | attest keys [text] | attest reload',
    level: 'public',

    async execute(ctx) {
        const attest = ctx.bot.attest;
        if (!attest) return ctx.reply('Chat attestation is not loaded.');

        const [sub, ...rest] = ctx.args;
        const summary = attest.summary();

        if (!sub) {
            const lines = [
                `&7attestation: ${summary.enabled ? '&aon' : '&coff'}`,
                `&7channel: &fchat-attestation/v1:stream&7, ${summary.registered ? '&aregistered' : '&cnot registered'}`,
                `&7manifest keys: &f${summary.keys}&7 (loaded ${ago(summary.loadedAt)})`,
                `&7payloads seen: &f${summary.payloads}&7, verified &a${summary.verified}&7, unclaimed &e${summary.unclaimed}` +
                    `&7, unknown key &6${summary.unknownKey}&7, invalid &c${summary.invalid}&7, expired &c${summary.expired}` +
                    `&7, replayed &c${summary.replayed}&7, unreadable &c${summary.undecodable}`
            ];
            if (!summary.handshaked) {
                lines.push('&7The proxy never announced the extras channels, so nothing can be relayed here.');
            } else if (!summary.registered) {
                lines.push('&7The extras channels are registered; the channel itself is sent on login.');
            } else if (!summary.payloads) {
                lines.push('&7Channel registered, but this server relays no payloads: every line is unsigned here.');
            } else if (summary.keys && summary.verified === 0) {
                lines.push('&7Payloads arrive but none verify: the manifest does not carry these keys.');
            }
            lines.push(`&7${ctx.prefix}attest <player>&7 shows their lines; ${ctx.prefix}attest keys lists claims.`);
            return ctx.reply(lines.join('\n'));
        }

        if (sub === 'keys') {
            const filter = rest.join(' ').trim().toLowerCase();
            const keys = [...attest.keys.entries()]
                .map(([hex, entry]) => ({ hex, claims: [...entry.claims] }))
                .filter(entry => !filter || entry.claims.some(name => name.includes(filter)) || entry.hex.includes(filter));
            if (!keys.length) {
                return ctx.reply(filter
                    ? `No manifest key claims a name matching "${filter}".`
                    : 'No manifest keys loaded. `attest reload` fetches them.');
            }
            const shown = keys.slice(0, 12).map(entry =>
                `&b${entry.hex.slice(0, 8)}&7 ${entry.claims.join(', ') || '(no name claimed)'}`);
            if (keys.length > 12) shown.push(`... and ${keys.length - 12} more`);
            return ctx.reply(`&7manifest keys (&f${keys.length}&7):\n${shown.join('\n')}`);
        }

        if (sub === 'reload') {
            if (ctx.level < LEVEL.ADMIN) return ctx.reply('Reloading the manifest needs the admin rank.');
            const loaded = await attest.load();
            return ctx.reply(loaded ? `Reloaded ${loaded} key(s).` : 'No manifest could be read.');
        }

        const name = sub;
        const records = attest.recentFor(name);
        if (!records.length) {
            return ctx.reply(`No signed lines from ${name} yet. ${ctx.prefix}attest shows the counters.`);
        }
        return ctx.reply(`&7signed lines from ${name}:\n${records.map(line).join('\n')}`);
    }
};
