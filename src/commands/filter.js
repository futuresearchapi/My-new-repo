'use strict';

const { cleanName, isUuid, isIp, regexProblem } = require('../filter');

function listPreview(items, empty = '(none)') {
    if (!items || !items.length) return empty;
    const shown = items.slice(0, 12);
    const rest = items.length > 12 ? ` (+${items.length - 12} more)` : '';
    return shown.join(', ') + rest;
}

// `--all` is a flag, not part of a reason: it is taken off wherever it sits and
// the rest of the words stay in order, so `add bob spam --all` and
// `add bob --all spam` both keep the reason intact.
function splitAll(input) {
    const list = [...input];
    const at = list.lastIndexOf('--all');
    if (at === -1) return { args: list, all: false };
    list.splice(at, 1);
    return { args: list, all: true };
}

// `--method` works like `kick --method`: it is written on the line that adds a
// target, not saved as a setting for the whole server. The flag is taken out
// wherever it sits, so the reason keeps its words and order.
function splitMethod(input) {
    const list = [...input];
    let method = null;
    for (let i = 0; i < list.length; i += 1) {
        const arg = String(list[i]);
        if (arg === '--method' || arg === '-m') {
            method = String(list[i + 1] ?? '').trim().toLowerCase();
            list.splice(i, 2);
            i -= 1;
            continue;
        }
        if (arg.startsWith('--method=')) {
            method = arg.slice('--method='.length).trim().toLowerCase();
            list.splice(i, 1);
            i -= 1;
        }
    }
    return { args: list, method };
}

const METHODS = ['none', 'title', 'chat'];

function methodTag(method) {
    return method ? ` [method ${method}]` : '';
}

module.exports = {
    name: 'filter',
    aliases: ['f'],
    description: 'Manage the player filter',
    usage: 'filter <on|off|status|list|add|remove|clear|player|uuid|ip|regex|mute|rescan> ... [reason] [--method none|title|chat] [--all]',
    level: 'admin',

    async execute(ctx) {
        const f = ctx.bot.filter;
        if (!f) return ctx.reply('Filter is not available.');

        const { args: allArgs, all } = splitAll(ctx.args);
        const { args, method } = splitMethod(allArgs);
        if (method !== null && !METHODS.includes(method)) {
            return ctx.reply(`Unknown method "${method}". Methods: ${METHODS.join(', ')}.`);
        }
        const sub = String(args[0] || 'status').toLowerCase();

        if (sub === 'status') {
            const d = f.getServerData();
            return ctx.reply(
                `filter ${d.enabled !== false ? 'on' : 'off'} | players:${d.players.length} uuids:${d.uuids.length} ips:${d.ips.length} regex:${d.regex ? 'set' : 'none'} mutes:${(d.mutes || []).length} methods:${Object.entries(d.methods || {}).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'}`
            );
        }

        if (sub === 'list') {
            const d = f.getServerData();
            return ctx.reply(
                `Filter ${d.enabled !== false ? 'on' : 'off'}\n` +
                `Players: ${d.players.length ? d.players.join(', ') : '(none)'}\n` +
                `UUIDs: ${d.uuids.length ? d.uuids.join(', ') : '(none)'}\n` +
                `IPs: ${d.ips.length ? d.ips.join(', ') : '(none)'}\n` +
                `Mutes: ${(d.mutes || []).length ? (d.mutes || []).join(', ') : '(none)'}\n` +
                `Methods: ${Object.entries(d.methods || {}).map(([key, value]) => `${key}=${value}`).join(', ') || '(none)'}\n` +
                `Regex: ${d.regex || '(none)'}`
            );
        }

        if (sub === 'on') {
            f.on();
            return ctx.reply('Filter enabled.');
        }

        if (sub === 'off') {
            f.off();
            return ctx.reply('Filter disabled.');
        }

        // `--method` on a line that adds a target, or on a line that sets one
        // that is already filtered: the choice belongs to that target alone.
        if (sub === 'method' || sub === 'methods') {
            const target = String(args[1] || '').trim();
            const asked = String(args[2] || '').trim().toLowerCase();
            if (!target) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            if (!METHODS.includes(asked)) return ctx.reply(`Unknown method "${asked}". Methods: ${METHODS.join(', ')}.`);
            const scope = all ? ' on every server' : '';
            return ctx.reply(f.setMethod(target, asked, all)
                ? `Filter method for ${target} set to ${asked}${scope}.`
                : `Could not set the method for ${target}.`);
        }

        if (sub === 'rescan' || sub === 'scan') {
            f.rescan();
            return ctx.reply('Rescanned online players for filter matches.');
        }

        if (sub === 'clear' || sub === 'reset' || sub === 'clearall') {
            f.clearAll(all);
            return ctx.reply(`Cleared all filter data (players, uuids, ips, regex, mutes)${all ? ' on every server' : ''}.`);
        }

        if (sub === 'clear-uuid' || sub === 'clearuuid') {
            f.clearUUIDs();
            return ctx.reply('Cleared filtered UUIDs.');
        }
        if (sub === 'clear-ip' || sub === 'clearip') {
            f.clearIPs();
            return ctx.reply('Cleared filtered IPs.');
        }
        if (sub === 'clear-mute' || sub === 'clearmute' || sub === 'clear-mutes' || sub === 'clearmutes') {
            f.clearMutes();
            return ctx.reply('Cleared filter mutes.');
        }

        // `filter add <player|uuid|ip> [reason ...]`: the reason goes on the
        // title's subtitle and on the mute, so it can be a phrase. `--all` puts
        // the same entry into every server's list instead of this one.
        if (sub === 'add') {
            const target = String(args[1] || '').trim();
            const reason = args.slice(2).join(' ').trim();
            const scope = all ? ' on every server' : '';
            const tag = methodTag(method);
            if (!target) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            if (isUuid(target)) {
                return ctx.reply(f.addUUID(target, reason, all, method) ? `Added filtered UUID ${target}${scope}${tag}` : `Could not add UUID ${target}.`);
            }
            if (isIp(target)) {
                return ctx.reply(f.addIP(target, reason, all, method) ? `Added filtered IP ${target}${scope}${tag}` : `Could not add IP ${target}.`);
            }
            return ctx.reply(f.addPlayer(target, reason, all, method) ? `Added filtered player ${cleanName(target)}${scope}${tag}` : `Could not add player ${target}.`);
        }

        if (sub === 'remove' || sub === 'del' || sub === 'delete') {
            const target = args.slice(1).join(' ').trim();
            if (!target) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            let ok = false;
            if (isUuid(target)) ok = f.removeUUID(target);
            else if (isIp(target)) ok = f.removeIP(target);
            else {
                ok = f.removePlayer(target);
                if (!ok) ok = f.removeUUID(target);
                if (!ok) ok = f.removeIP(target);
                if (!ok) ok = f.removeMute(target);
            }
            return ctx.reply(ok ? `Removed ${target} from filter.` : `Could not find ${target} in filter.`);
        }

        if (sub === 'add-uuid' || sub === 'adduuid') {
            const v = String(args[1] || '').trim();
            const reason = args.slice(2).join(' ').trim();
            if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            const scope = all ? ' on every server' : '';
            return ctx.reply(f.addUUID(v, reason, all, method) ? `Added filtered UUID ${v}${scope}${methodTag(method)}` : `Could not add UUID ${v}.`);
        }
        if (sub === 'remove-uuid' || sub === 'removeuuid') {
            const v = args.slice(1).join(' ').trim();
            if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            return ctx.reply(f.removeUUID(v) ? `Removed filtered UUID ${v}` : `UUID not found.`);
        }
        // An IP, or a name whose every known address is added: the store keeps
        // the history, the live player carries the current one, and the lookup
        // cache fills the gaps.
        if (sub === 'add-ip' || sub === 'addip') {
            const v = String(args[1] || '').trim();
            const reason = args.slice(2).join(' ').trim();
            const scope = all ? ' on every server' : '';
            if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            if (!isIp(v)) {
                const ips = f.ipsFor(v);
                if (!ips.length) return ctx.reply(`No known IPs for ${v}.`);
                const added = ips.filter(ip => f.addIP(ip, reason, all, method));
                return ctx.reply(added.length
                    ? `Added ${added.length} IP(s) for ${v}${scope}${methodTag(method)}: ${added.join(', ')}`
                    : `Those IPs are already filtered: ${ips.join(', ')}`);
            }
            return ctx.reply(f.addIP(v, reason, all, method) ? `Added filtered IP ${v}${scope}${methodTag(method)}` : `Could not add IP ${v}.`);
        }
        if (sub === 'remove-ip' || sub === 'removeip') {
            const v = args.slice(1).join(' ').trim();
            if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
            return ctx.reply(f.removeIP(v) ? `Removed filtered IP ${v}` : `IP not found.`);
        }

        if (sub === 'mute' || sub === 'mutes' || sub === 'unmute' || sub === 'remove-mute') {
            if (sub === 'unmute' || sub === 'remove-mute') {
                const v = args.slice(1).join(' ').trim();
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                return ctx.reply(f.removeMute(v) ? `Removed filter mute ${v}` : `Mute target not found.`);
            }
            const op = String(args[1] || 'list').toLowerCase();
            if (op === 'add') {
                const v = args.slice(2).join(' ').trim();
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                return ctx.reply(f.addMute(v) ? `Added filter mute ${v}` : 'Not added.');
            }
            if (op === 'remove' || op === 'del' || op === 'delete') {
                const v = args.slice(2).join(' ').trim();
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                return ctx.reply(f.removeMute(v) ? `Removed filter mute ${v}` : 'Mute target not found.');
            }
            if (op === 'clear') {
                f.clearMutes();
                return ctx.reply('Cleared filter mutes.');
            }
            return ctx.reply(`Filter mutes: ${listPreview(f.listMutes())}`);
        }

        if (sub === 'player' || sub === 'players' || sub === 'name' || sub === 'names') {
            const op = String(args[1] || 'list').toLowerCase();
            if (op === 'add') {
                const v = String(args[2] || '').trim();
                const reason = args.slice(3).join(' ').trim();
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                const scope = all ? ' on every server' : '';
                return ctx.reply(f.addPlayer(v, reason, all, method) ? `Added filtered player ${cleanName(v)}${scope}${methodTag(method)}` : 'Not added.');
            }
            if (op === 'remove' || op === 'del' || op === 'delete') {
                const v = args.slice(2).join(' ').trim();
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                return ctx.reply(f.removePlayer(v) ? `Removed filtered player ${cleanName(v)}` : 'Player not found.');
            }
            if (op === 'clear') {
                f.clearPlayers();
                return ctx.reply('Cleared filtered players.');
            }
            return ctx.reply(`Filtered players: ${listPreview(f.listPlayers())}`);
        }

        if (sub === 'uuid' || sub === 'uuids') {
            const op = String(args[1] || 'list').toLowerCase();
            if (op === 'add') {
                const v = String(args[2] || '').trim();
                const reason = args.slice(3).join(' ').trim();
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                const scope = all ? ' on every server' : '';
                return ctx.reply(f.addUUID(v, reason, all, method) ? `Added filtered UUID ${v}${scope}${methodTag(method)}` : 'Not added.');
            }
            if (op === 'remove' || op === 'del' || op === 'delete') {
                const v = args.slice(2).join(' ').trim();
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                return ctx.reply(f.removeUUID(v) ? `Removed filtered UUID ${v}` : 'UUID not found.');
            }
            if (op === 'clear') {
                f.clearUUIDs();
                return ctx.reply('Cleared filtered UUIDs.');
            }
            return ctx.reply(`Filtered UUIDs: ${listPreview(f.listUUIDs())}`);
        }

        if (sub === 'ip' || sub === 'ips') {
            const op = String(args[1] || 'list').toLowerCase();
            if (op === 'add') {
                const v = String(args[2] || '').trim();
                const reason = args.slice(3).join(' ').trim();
                const scope = all ? ' on every server' : '';
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                if (!isIp(v)) {
                    const ips = f.ipsFor(v);
                    if (!ips.length) return ctx.reply(`No known IPs for ${v}.`);
                    const added = ips.filter(ip => f.addIP(ip, reason, all, method));
                    return ctx.reply(added.length
                        ? `Added ${added.length} IP(s) for ${v}${scope}${methodTag(method)}: ${added.join(', ')}`
                        : `Those IPs are already filtered: ${ips.join(', ')}`);
                }
                return ctx.reply(f.addIP(v, reason, all, method) ? `Added filtered IP ${v}${scope}${methodTag(method)}` : 'Not added.');
            }
            if (op === 'remove' || op === 'del' || op === 'delete') {
                const v = args.slice(2).join(' ').trim();
                if (!v) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                return ctx.reply(f.removeIP(v) ? `Removed filtered IP ${v}` : 'IP not found.');
            }
            if (op === 'clear') {
                f.clearIPs();
                return ctx.reply('Cleared filtered IPs.');
            }
            return ctx.reply(`Filtered IPs: ${listPreview(f.listIPs())}`);
        }

        if (sub === 'regex') {
            const op = String(args[1] || 'show').toLowerCase();
            if (op === 'set') {
                const r = args.slice(2).join(' ').trim();
                if (!r) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
                const scope = all ? ' on every server' : '';
                const problem = regexProblem(r);
                if (problem) return ctx.reply(problem);
                return ctx.reply(f.setRegex(r, all) ? `Filter regex set to ${f.getRegex()}${scope}` : 'Filter regex refused.');
            }
            if (op === 'remove' || op === 'clear' || op === 'off') {
                f.removeRegex();
                return ctx.reply('Filter regex removed.');
            }
            if (op === 'get' || op === 'list' || op === 'show') {
                return ctx.reply(`Filter regex: ${f.getRegex() || '(none)'}`);
            }
            return ctx.reply(`Filter regex: ${f.getRegex() || '(none)'}`);
        }

        return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));
    }
};
