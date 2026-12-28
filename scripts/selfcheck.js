'use strict';

// Offline self-check: everything here runs without a Minecraft server or
// network access, so it works locally and in CI. Exit code is non-zero on
// the first failed check.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const results = [];
let failed = 0;

async function check(name, fn) {
    try {
        await fn();
        results.push(`ok   ${name}`);
    } catch (error) {
        failed += 1;
        results.push(`FAIL ${name}\n     ${String(error?.message ?? error).split('\n').join('\n     ')}`);
    }
}

function tmpConfig(contents) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-selfcheck-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return file;
}

async function main() {
    const { loadConfig, ConfigError } = require('../src/config');
    const { Logger } = require('../src/logger');
    const { Store } = require('../src/db');
    const { Permissions, LEVEL } = require('../src/permissions');
    const { CommandRegistry } = require('../src/commands');
    const { Tokens } = require('../src/auth/tokens');
    const { parseChatLine, chatTextFromPacket, chatEventFromPacket } = require('../src/minecraft/chat');
    const { flatten } = require('../src/minecraft/text');
    const { normalizeUuid, offlineUuid, shortUuid } = require('../src/minecraft/uuid');
    const { playerInfoEntries } = require('../src/minecraft/players');
    const { Bot } = require('../src/bot/bot');
    const { Core } = require('../src/core');
    const { version, versionFromPackage } = require('../src/version');

    const logger = new Logger({ level: 'error' });
    const examplePath = path.join(ROOT, 'config.example.json');

    // --- config -------------------------------------------------------------
    await check('example config has complete, uniquely named servers', () => {
        const config = loadConfig(examplePath);
        // The example may ship with no servers at all: discovery fills the run
        // from the list, so an empty one is complete when it is switched on.
        if (!config.minecraft.servers.length) {
            assert.strictEqual(config.minecraft.discovery.enabled, true, 'an empty example needs discovery');
        }
        const ids = config.minecraft.servers.map(server => server.id);
        assert.strictEqual(new Set(ids).size, ids.length, 'server ids must be unique');
        for (const server of config.minecraft.servers) {
            assert.ok(server.host && server.port && (server.username || server.randomName === true),
                `incomplete server ${server.id}`);
        }
    });

    await check('the bot version is package.json x.y.z, not a commit count', () => {
        const pkg = require('../package.json');
        const lock = require('../package-lock.json');

        // The version is the manifest's semver. A build.json revision (or a
        // shallow git checkout) must not turn it into x.y.z+N.
        assert.strictEqual(version(), pkg.version);
        assert.match(version(), /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
        assert.ok(!version().includes('+'), 'version must not carry build metadata');
        assert.strictEqual(lock.version, pkg.version, 'package-lock root version matches');
        assert.strictEqual(lock.packages[''].version, pkg.version, 'lockfile package version matches');

        // The pure validator accepts a normal x.y.z (and a prerelease) and
        // rejects build metadata such as the old 1.0.0+commits form.
        assert.strictEqual(versionFromPackage({ version: '2.3.4' }), '2.3.4');
        assert.strictEqual(versionFromPackage({ version: '2.3.4-beta.1' }), '2.3.4-beta.1');
        assert.throws(() => versionFromPackage({ version: '1.0.0+123' }), /not x\.y\.z/);
        assert.throws(() => versionFromPackage({ version: '0.1' }), /not x\.y\.z/);
    });

    await check('a server can ask for a random name instead of a fixed one', () => {
        const { randomName } = require('../src/bot/manager');

        // Eight characters of letters and numbers, capital and lower case, with a
        // digit in it: what a player name looks like and what Minecraft accepts.
        for (let i = 0; i < 200; i++) {
            const name = randomName();
            assert.match(name, /^[A-Za-z0-9]{8}$/, `eight letters or numbers: ${name}`);
            assert.match(name, /[A-Z]/, 'a capital letter');
            assert.match(name, /[a-z]/, 'a lower-case letter');
            assert.match(name, /\d/, 'a number');
        }

        const file = tmpConfig({
            minecraft: {
                servers: [
                    { id: 'one', host: 'a', randomName: true },
                    { id: 'two', host: 'b', port: 25566, randomName: true }
                ]
            }
        });
        const config = loadConfig(file);
        const [one, two] = config.minecraft.servers;
        assert.strictEqual(one.randomName, true);
        assert.strictEqual(one.username, null, 'the bot instance rolls the name, not the config');
        assert.strictEqual(two.randomName, true);
        assert.strictEqual(two.username, null, 'each server rolls its own name later');
        assert.notStrictEqual(randomName(), randomName(), 'each roll is fresh');

        // A fixed name still wins, and a server with neither is still an error.
        const fixed = loadConfig(tmpConfig({
            minecraft: { servers: [{ id: 'f', host: 'h', username: 'vbot' }] }
        }));
        assert.strictEqual(fixed.minecraft.servers[0].username, 'vbot');
        assert.strictEqual(fixed.minecraft.servers[0].randomName, false);
        assert.throws(() => loadConfig(tmpConfig({
            minecraft: { servers: [{ id: 'n', host: 'h' }] }
        })), /username is required/);
    });

    await check('config defaults are merged in', () => {
        const example = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
        const config = loadConfig(examplePath);
        assert.strictEqual(config.minecraft.connection.autoReconnect, true);
        assert.strictEqual(config.storage.path, 'data/vbot.sqlite');
        assert.deepStrictEqual(config.permissions.keys, { owner: '', admin: '', trusted: '' });
        // The example is the bot's own config and is tuned by hand: what it says is
        // kept as it is, and only what it leaves out comes from the defaults.
        assert.deepStrictEqual(config.core.area, example.core.area, 'the example keeps its own core area');
        assert.ok(config.core.area.size >= 3, 'the core has a size to build from');
        assert.strictEqual(config.core.joinRtp.enabled, example.core.joinRtp.enabled,
            'the example keeps its own join');
        assert.strictEqual(config.core.joinRtp.range, 10000000, 'the rest of the join is the default');
        assert.deepStrictEqual(config.core.refill, {
            enabled: true,
            block: 'minecraft:repeating_command_block',
            mode: 'replace',
            intervalMs: 1000,
            spamMs: 150,
            auto: false,
            item: true,
            miniName: null,
            // The example is tuned by hand, so what it sets wins: the rest of the
            // refill settings are the defaults.
            ...example.core.refill,
            chatFallback: false
        });
        assert.strictEqual(config.core.refill.miniName, null, 'the cube is filled unnamed');
        // Addresses come from /seen only; whois is kept for the identity fields.
        assert.match(config.alts.lookupCommand, /^seen /, 'seen is the lookup command');
        assert.doesNotMatch(config.alts.fallbackCommand, /whois/i);
        assert.match(config.alts.detailCommand, /^whois /, 'whois is only the detail command');
    });

    await check('config rejects a server without a host', () => {
        const file = tmpConfig({ minecraft: { servers: [{ id: 'x', username: 'u' }] } });
        assert.throws(() => loadConfig(file), ConfigError, 'expected ConfigError');
    });

    await check('config rejects duplicate server ids', () => {
        const file = tmpConfig({
            minecraft: {
                servers: [
                    { id: 'dup', host: 'a', username: 'u' },
                    { id: 'dup', host: 'b', username: 'u' }
                ]
            }
        });
        assert.throws(() => loadConfig(file), /duplicate server id/, 'expected duplicate error');
    });

    await check('config rejects invalid JSON', () => {
        const file = tmpConfig('{ not json');
        assert.throws(() => loadConfig(file), ConfigError);
    });

    // --- discovery ----------------------------------------------------------
    await check('discovery only takes servers a bot can join', () => {
        const { joinable, addressOf, addressKey } = require('../src/discovery');

        const entry = (metadata, extra = {}) => ({
            hostname: 'play.example.com.',
            port: 25565,
            metadata: { premium: false, down: false, auth_plugin: null, alternative_authenticator: null, ...metadata },
            ...extra
        });

        assert.strictEqual(joinable(entry({})), true);
        assert.strictEqual(joinable(entry({ premium: true })), false, 'a premium server refuses an offline name');
        assert.strictEqual(joinable(entry({ auth_plugin: 'authmeow' })), false, 'a login plugin waits for /login');
        assert.strictEqual(
            joinable(entry({ alternative_authenticator: 'https://auth.example.com/authlib-injector' })),
            false,
            'another auth server needs a registration first'
        );
        assert.strictEqual(joinable(entry({ down: true })), false, 'a down server is not joined');
        assert.strictEqual(joinable({ hostname: 'play.example.com', port: 25565, metadata: {} }), false,
            'a server not marked offline mode is left alone');
        assert.strictEqual(joinable(null), false);

        // The list writes hostnames with a trailing dot; a dial without it is
        // what a client would use.
        assert.deepStrictEqual(addressOf(entry({})), { host: 'play.example.com', port: 25565 });
        assert.strictEqual(addressOf(entry({}, { port: 0 })), null, 'port 0 is not a dialable server');
        assert.strictEqual(addressOf(entry({}, { hostname: 'localhost.' })), null, 'a local list entry is not ours');
        assert.strictEqual(addressOf(entry({}, { hostname: '127.0.0.1.' })), null, 'loopback is not dialled');
        assert.strictEqual(addressKey('Play.Example.com.', 25565), 'play.example.com:25565');
    });

    await check('discovery adds only servers the config does not already have', async () => {
        const { discoverServers } = require('../src/discovery');

        const listed = (hostname, port, name, metadata = {}) => ({
            hostname,
            port,
            metadata: { name, premium: false, down: false, auth_plugin: null, alternative_authenticator: null, ...metadata }
        });

        const list = [
            listed('kbpw.de.', 45900, 'KBPW'),
            // The list repeats the same address: it is joined once.
            listed('kbpw.de.', 45900, 'KBPW mirror'),
            // Already in the config at the same host and port: kept as written.
            listed('kaboom.pw.', 25565, 'Kaboom'),
            // The same server under the hostname it dials: the list registers
            // it as kaboom.pw, which is what the config has.
            { ...listed('play.kaboom.pw.', 25565, 'Kaboom mirror'), raw: { address: 'kaboom.pw' } },
            listed('premium.kbm.optmstc.dev.', 56318, 'OptboomPremium', { premium: true }),
            listed('kbm.optmstc.dev.', 56318, 'Optboom', { auth_plugin: 'authmeow' }),
            listed('localhost.', 0, 'Qwertyboom')
        ];

        const config = loadConfig(tmpConfig({
            minecraft: {
                servers: [
                    { id: 'kbpw', host: 'kbpw.de', port: 25565, randomName: true },
                    { id: 'kaboom', host: 'kaboom.pw', port: 25565, randomName: true }
                ],
                discovery: { enabled: true, prune: false }
            }
        }));

        assert.strictEqual(config.minecraft.discovery.enabled, true);
        assert.strictEqual(config.minecraft.discovery.url, 'https://api.optmstc.dev/server-list/v1/servers');

        const calls = [];
        const fetchImpl = async (url, options) => {
            calls.push({ url, options });
            return { ok: true, status: 200, text: async () => JSON.stringify(list) };
        };

        const added = await discoverServers({ config, fetchImpl });
        assert.strictEqual(calls.length, 1, 'the list is read once');
        assert.strictEqual(calls[0].url, 'https://api.optmstc.dev/server-list/v1/servers');
        assert.ok(calls[0].options.signal, 'the read can be timed out');

        assert.deepStrictEqual(added.map(server => server.id), ['kbpw-2'], 'only the new server is added');
        assert.strictEqual(added[0].host, 'kbpw.de', 'the trailing dot is dropped');
        assert.strictEqual(added[0].port, 45900);
        assert.strictEqual(added[0].auth, 'offline');
        assert.strictEqual(added[0].randomName, true);
        assert.strictEqual(added[0].username, null, 'discovered bots roll a throwaway name per connection');
        assert.strictEqual(config.minecraft.servers.length, 3, 'the configured servers are still there');

        // A list that cannot be read only costs the run those servers.
        const broken = loadConfig(tmpConfig({
            minecraft: { servers: [{ id: 'one', host: 'a.example', randomName: true }], discovery: { enabled: true } }
        }));
        assert.deepStrictEqual(await discoverServers({ config: broken, fetchImpl: async () => { throw new Error('offline'); } }), []);
        assert.strictEqual(broken.minecraft.servers.length, 1);

        // A body that is not a list is a failed read, not a crash.
        const wrong = loadConfig(tmpConfig({
            minecraft: { servers: [{ id: 'one', host: 'a.example', randomName: true }], discovery: { enabled: true } }
        }));
        assert.deepStrictEqual(await discoverServers({
            config: wrong,
            fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"servers":[]}' })
        }), []);
        assert.strictEqual(wrong.minecraft.servers.length, 1);

        // Disabled means the list is never read at all.
        let read = false;
        const off = loadConfig(tmpConfig({ minecraft: { servers: [{ id: 'one', host: 'a.example', randomName: true }] } }));
        assert.deepStrictEqual(await discoverServers({ config: off, fetchImpl: async () => { read = true; } }), []);
        assert.strictEqual(read, false);
    });

    await check('discovery drops configured servers the list no longer has', async () => {
        const { discoverServers } = require('../src/discovery');

        const listed = (hostname, port, name, metadata = {}) => ({
            hostname,
            port,
            metadata: { name, premium: false, down: false, auth_plugin: null, alternative_authenticator: null, ...metadata },
            raw: { address: hostname.replace(/\.$/, '') }
        });

        const list = [
            listed('kbpw.de.', 45900, 'KBPW'),
            // Down, but still on the list: its config entry stays.
            listed('down.example.com.', 25565, 'Down', { down: true }),
            // Registered as kaboom.pw, dialled at play.kaboom.pw.
            { ...listed('play.kaboom.pw.', 25565, 'Kaboom'), raw: { address: 'kaboom.pw' } }
        ];
        const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(list) });

        const config = loadConfig(tmpConfig({
            minecraft: {
                servers: [
                    { id: 'kbpw', host: 'kbpw.de', port: 45900, randomName: true },
                    { id: 'down', host: 'down.example.com', port: 25565, randomName: true },
                    { id: 'kaboom', host: 'kaboom.pw', port: 25565, randomName: true },
                    { id: 'gone', host: 'gone.example.com', port: 25565, randomName: true }
                ],
                discovery: { enabled: true }
            }
        }));

        assert.strictEqual(config.minecraft.discovery.prune, true, 'dropping is on by default');
        await discoverServers({ config, fetchImpl });
        assert.deepStrictEqual(
            config.minecraft.servers.map(server => server.id),
            ['kbpw', 'down', 'kaboom'],
            'only the server the list does not have is dropped'
        );

        // Off keeps every configured server.
        const kept = loadConfig(tmpConfig({
            minecraft: {
                servers: [{ id: 'gone', host: 'gone.example.com', port: 25565, randomName: true }],
                discovery: { enabled: true, prune: false }
            }
        }));
        await discoverServers({ config: kept, fetchImpl });
        assert.ok(
            kept.minecraft.servers.some(server => server.id === 'gone'),
            'a configured server is kept when dropping is off'
        );

        // An empty list says nothing, so it does not drop everything.
        const empty = loadConfig(tmpConfig({
            minecraft: {
                servers: [{ id: 'gone', host: 'gone.example.com', port: 25565, randomName: true }],
                discovery: { enabled: true }
            }
        }));
        await discoverServers({
            config: empty,
            fetchImpl: async () => ({ ok: true, status: 200, text: async () => '[]' })
        });
        assert.deepStrictEqual(empty.minecraft.servers.map(server => server.id), ['gone']);
    });

    await check('a listed server says both where to dial and what to handshake as', async () => {
        const { discoverServers, listedRoute } = require('../src/discovery');
        const { resolveRoute } = require('../src/minecraft/address');

        const entry = (hostname, port, address, extra = {}) => ({
            hostname,
            port,
            ip_v4: extra.ip ?? null,
            metadata: {
                name: address,
                premium: false,
                down: false,
                auth_plugin: null,
                alternative_authenticator: null,
                ...(extra.metadata || {})
            },
            raw: { address, forced_hostname: extra.forced ?? null }
        });

        const list = [
            // Registered as kaboom.chipmunk.land, reached at u0.chipmunk.land.
            entry('u0.chipmunk.land.', 17891, 'kaboom.chipmunk.land'),
            entry('kbpw.de.', 45900, 'kbpw.de'),
            // An operator can force the handshake name.
            entry('play.example.com.', 25565, 'example.com', { forced: 'forced.example.com' }),
            // Two servers under one domain: the one registered a single label
            // below it is the domain's own server.
            entry('kaboom.example.org.', 25565, 'kaboom.example.org'),
            entry('auth.kaboom.example.org.', 25565, 'auth.kaboom.example.org', { metadata: { premium: true } })
        ];

        const config = loadConfig(tmpConfig({
            minecraft: { servers: [], discovery: { enabled: true, prune: false } }
        }));
        await discoverServers({ config, fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(list) }) });

        assert.deepStrictEqual(
            listedRoute('u0.chipmunk.land'),
            {
                host: 'u0.chipmunk.land',
                port: 17891,
                hostname: 'u0.chipmunk.land',
                registered: 'kaboom.chipmunk.land',
                ip: null,
                fakeHost: 'kaboom.chipmunk.land',
                joinable: true
            },
            'a listed server is dialled at its hostname and joined as its registered address'
        );

        // A domain that is not a Minecraft address still finds the server in it.
        assert.strictEqual(listedRoute('chipmunk.land')?.fakeHost, 'kaboom.chipmunk.land');
        assert.strictEqual(listedRoute('example.com')?.fakeHost, 'forced.example.com', 'a forced name wins');
        assert.strictEqual(listedRoute('example.org')?.fakeHost, 'kaboom.example.org', 'the closest registration wins');
        assert.strictEqual(listedRoute('nothing.example'), null, 'an unknown name matches nothing');

        const looked = [];
        const route = await resolveRoute({
            host: 'chipmunk.land',
            port: 25565,
            listed: listedRoute('chipmunk.land'),
            lookupHost: async host => { looked.push(host); return true; }
        });
        assert.deepStrictEqual(route, {
            host: 'u0.chipmunk.land',
            port: 17891,
            fakeHost: 'kaboom.chipmunk.land',
            via: 'list'
        }, 'the list decides both halves of the connection');
        assert.deepStrictEqual(looked, ['u0.chipmunk.land'], 'the listed hostname is checked, not the typed one');

        // A listed hostname whose domain has lapsed is dialled at the address
        // the list last resolved it to.
        assert.strictEqual(
            (await resolveRoute({
                host: 'gone.example',
                listed: { host: 'gone.example', port: 25565, ip: '203.0.113.7', fakeHost: 'gone.example' },
                lookupHost: async () => false
            })).host,
            '203.0.113.7'
        );

        // What the config writes as fakeHost is what gets said, listed or not.
        assert.strictEqual(
            (await resolveRoute({ host: 'kbpw.de', port: 25565, fakeHost: 'kbpw.de', listed: listedRoute('kbpw.de'), lookupHost: async () => true })).fakeHost,
            'kbpw.de'
        );
        assert.strictEqual(
            (await resolveRoute({ host: '203.0.113.9', port: 25565 })).fakeHost,
            '203.0.113.9',
            'an address with nothing listed is joined as itself'
        );
    });

    await check('a dial target is an address this machine can reach', async () => {
        const { dialTargets } = require('../src/minecraft/address');
        const lookup = name => {
            if (name === 'srv.example') return Promise.resolve([{ address: '2001:db8::1', family: 6 }]);
            if (name === 'typed.example') {
                return Promise.resolve([
                    { address: '2001:db8::2', family: 6 },
                    { address: '203.0.113.5', family: 4 }
                ]);
            }
            return Promise.resolve([]);
        };

        // hcesaropz.dev all over again: the route resolves to an IPv6-only name
        // while the name players type has IPv4, and the address that can be
        // reached is tried first.
        assert.deepStrictEqual(
            await dialTargets({
                route: { host: 'srv.example', port: 25565 },
                host: 'typed.example',
                port: 25565,
                lookup
            }),
            [
                { host: '203.0.113.5', port: 25565, family: 4 },
                { host: '2001:db8::1', port: 25565, family: 6 },
                { host: '2001:db8::2', port: 25565, family: 6 }
            ],
            'every IPv4 address is dialled before any IPv6 one'
        );

        // A literal address needs no lookup, and a name that resolves to nothing
        // adds nothing.
        assert.deepStrictEqual(
            await dialTargets({
                route: { host: '198.51.100.7', port: 25565 },
                host: '198.51.100.7',
                port: 25565,
                lookup: async () => []
            }),
            [{ host: '198.51.100.7', port: 25565, family: 4 }]
        );
        assert.deepStrictEqual(await dialTargets({ host: 'gone.example', port: 25565, lookup }), []);
    });

    await check('an .onion address is reached through tor and nowhere else', async () => {
        const { EventEmitter } = require('node:events');
        const mc = require('minecraft-protocol');
        const { isOnion, resolveRoute } = require('../src/minecraft/address');

        const onion = 'onionboomvvlc44qd3rfqyyeqj6wktvdl5xdvalmqph2rz3b3sopjsid.onion';
        // This check runs before the run's own store is opened, and a bot only
        // needs one of its own to be built.
        const onionStore = new Store(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-onion-')), 'vbot.sqlite')).open();
        assert.strictEqual(isOnion(`${onion}.`), true, 'the trailing dot is not part of the name');
        assert.strictEqual(isOnion('example.com'), false);

        // Nothing is looked up: a name only Tor can resolve is handed to the
        // tunnel exactly as it was written.
        assert.deepStrictEqual(
            await resolveRoute({
                host: onion,
                port: 25565,
                lookupHost: async () => { throw new Error('an .onion name was looked up'); }
            }),
            { host: onion, port: 25565, fakeHost: onion, via: 'onion' }
        );

        const onionBot = new Bot({
            server: { id: 'onion', host: onion, port: 25565, username: 'vbot', auth: 'offline' },
            config: loadConfig(examplePath),
            store: onionStore,
            permissions: {},
            registry: { dispatch: async () => {} },
            logger
        });
        const through = [];
        onionBot.tor = {
            enabled: true,
            country: '',
            attach: async (client, target) => { through.push(target); return true; }
        };
        // WARP is on, and it is still not the route: it cannot resolve the name.
        onionBot.warp = {
            enabled: true,
            proxyUrl: 'socks5h://127.0.0.1:25344',
            attach: async () => { throw new Error('an .onion went through WARP'); }
        };

        const original = mc.createClient;
        let options = null;
        let client = null;
        mc.createClient = value => {
            options = value;
            client = new EventEmitter();
            return client;
        };
        try {
            await onionBot.open();
            assert.ok(options, 'a client was built');
            assert.strictEqual(options.host, onion, 'the tunnel is asked for the name itself');
            assert.strictEqual(options.fakeHost, onion);
            assert.strictEqual(await options.connect(client), true, 'the client is handed to tor');

            // A failure inside the tunnel is not a reason to dial a name that
            // does not exist: the next attempt uses the tunnel again.
            assert.strictEqual(onionBot.proxyMode, 'tor', 'tor is the route from the first attempt');
            assert.strictEqual(onionBot.tryTor('no answer'), false);
            assert.strictEqual(onionBot.proxyMode, 'tor', 'the next attempt goes through tor again');
        } finally {
            mc.createClient = original;
            onionBot.clearLoginWatchdog();
        }
        assert.deepStrictEqual(
            through,
            [{ host: onion, port: 25565, fakeHost: onion, via: 'onion' }],
            'the tunnel is the only route taken'
        );

        // With tor turned off there is no attempt at all, and the reason says so.
        const noTor = new Bot({
            server: { id: 'onion-off', host: onion, port: 25565, username: 'vbot', auth: 'offline' },
            config: loadConfig(examplePath),
            store: onionStore,
            permissions: {},
            registry: { dispatch: async () => {} },
            logger
        });
        noTor.tor = { enabled: false };
        noTor.warp = { enabled: true, proxyUrl: 'socks5h://127.0.0.1:25344', attach: async () => true };
        await assert.rejects(() => noTor.open(), /only Tor can reach/);
        noTor.clearLoginWatchdog();
        onionStore.close();
    });

    await check('an .onion server is never dropped for not being on the list', async () => {
        const { discoverServers } = require('../src/discovery');
        const onion = 'onionboomvvlc44qd3rfqyyeqj6wktvdl5xdvalmqph2rz3b3sopjsid.onion';

        const config = loadConfig(tmpConfig({
            minecraft: {
                servers: [{ id: 'onionboom', host: onion, port: 25565, randomName: true }],
                discovery: { enabled: true }
            }
        }));
        await discoverServers({
            config,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                // A list with something on it still prunes; nothing on it can
                // ever be this server.
                text: async () => JSON.stringify([{
                    hostname: 'premium.example.',
                    port: 25565,
                    metadata: { premium: true, down: false, auth_plugin: null, alternative_authenticator: null },
                    raw: { address: 'premium.example', forced_hostname: null }
                }])
            })
        });
        assert.deepStrictEqual(
            config.minecraft.servers.map(server => server.id),
            ['onionboom'],
            'the list cannot know an onion address, so it cannot prune it'
        );
    });

    await check('tor is the fallback route with a pinned exit country', async () => {
        const { torrcFor, Tor } = require('../src/tor');

        const rc = torrcFor({ host: '127.0.0.1', port: 9150, dataDir: '/tmp/tor', country: 'US' });
        assert.match(rc, /^SocksPort 127\.0\.0\.1:9150$/m);
        assert.match(rc, /^DataDirectory \/tmp\/tor$/m);
        assert.match(rc, /^ExitNodes \{us\}$/m, 'the exit is in the country asked for');
        assert.match(rc, /^StrictNodes 1$/m, 'no circuit may leave from anywhere else');
        assert.doesNotMatch(rc, /GeoIPFile/, 'no country data is claimed when there is none');

        // An empty country lets tor pick, and nothing is pinned.
        assert.doesNotMatch(torrcFor({ port: 9050, dataDir: '/tmp/tor', country: '' }), /ExitNodes|StrictNodes/);

        // A tor that is off never starts anything.
        const off = new Tor({ config: { enabled: false } });
        assert.strictEqual(await off.ensure(), false);
        assert.strictEqual(off.status().enabled, false);

        // The config says where the exit is, and refuses a code it cannot use.
        const config = loadConfig(tmpConfig({ tor: { country: 'US' } }));
        assert.strictEqual(config.tor.enabled, true, 'the fallback route is on by default');
        assert.strictEqual(config.tor.country, 'us');
        assert.strictEqual(config.tor.port, 9050);
        assert.throws(() => loadConfig(tmpConfig({ tor: { country: 'america' } })), ConfigError);
    });

    await check('the npm tor bundle is unpacked for a linux host', async () => {
        if (process.platform !== 'linux') return;
        const { prepareBundle, torrcFor } = require('../src/tor');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-torbundle-'));
        try {
            const bundle = prepareBundle({ dataDir: dir, platformInfo: {}, log: logger });
            // The packages are optional dependencies, so a checkout without them
            // keeps the system-tor path and has nothing to check here.
            if (!bundle) return;
            assert.ok(fs.statSync(bundle.binary).size > 1000, 'the tor program was written');
            assert.ok(fs.existsSync(path.join(bundle.binDir, 'libtor.so')),
                'the library it loads is next to it');
            if (!bundle.geoip) return;
            const rc = torrcFor({ dataDir: dir, country: 'us', geoip: bundle.geoip });
            assert.match(rc, /^GeoIPFile \//m, 'the country data the exit pin needs');
            assert.match(rc, /^GeoIPv6File \//m);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    // --- uuid ---------------------------------------------------------------
    await check('offline uuids match minecraft-protocol (200 names)', () => {
        let reference;
        try {
            reference = require('minecraft-protocol/src/datatypes/uuid').nameToMcOfflineUUID;
        } catch {
            return; // dependency missing: covered by the install step instead
        }
        const names = ['Steve', 'jeb_', 'a', 'Player_123', 'Ünïcodé'];
        for (let i = 0; i < 200; i++) names.push(`player${i}`);
        for (const name of names) assert.strictEqual(offlineUuid(name), reference(name), name);
    });

    await check('offline uuid is version 3, case sensitive, never null', () => {
        const uuid = offlineUuid('Steve');
        assert.strictEqual(uuid[14], '3');
        assert.ok(['8', '9', 'a', 'b'].includes(uuid[19]), 'variant nibble');
        assert.notStrictEqual(uuid, offlineUuid('steve'));
        assert.strictEqual(offlineUuid(''), null);
    });

    await check('normalizeUuid accepts every wire shape', () => {
        const expected = '069a79f4-44e9-4726-a5be-fca90e38aaf5';
        assert.strictEqual(normalizeUuid(expected.toUpperCase()), expected);
        assert.strictEqual(normalizeUuid(expected.replace(/-/g, '')), expected);
        assert.strictEqual(normalizeUuid(Buffer.from(expected.replace(/-/g, ''), 'hex')), expected);
        assert.strictEqual(normalizeUuid([0x069a79f4, 0x44e94726, 0xa5befca9, 0x0e38aaf5]), expected);
        assert.strictEqual(normalizeUuid('not-a-uuid'), null);
        assert.strictEqual(shortUuid(expected), '069a79f4');
    });

    await check('player list packets parse in both shapes', () => {
        const uuid = '069a79f4-44e9-4726-a5be-fca90e38aaf5';
        assert.deepStrictEqual(
            playerInfoEntries({ action: 0, data: [{ uuid, name: 'Notch' }] }),
            [{ name: 'Notch', uuid }]
        );
        assert.deepStrictEqual(
            playerInfoEntries({ entries: [{ uuid: Buffer.from(uuid.replace(/-/g, ''), 'hex'), name: 'Notch' }] }),
            [{ name: 'Notch', uuid }]
        );
        assert.deepStrictEqual(playerInfoEntries(null), []);
    });

    // --- chat ---------------------------------------------------------------
    await check('chat lines parse for the common server formats', () => {
        assert.deepStrictEqual(parseChatLine('<Steve> v:help'), { username: 'Steve', message: 'v:help' });
        assert.deepStrictEqual(parseChatLine('Alex: v:help'), { username: 'Alex', message: 'v:help' });
        assert.deepStrictEqual(parseChatLine('[ADMIN] Alex » v:help'), { username: 'Alex', message: 'v:help' });
        assert.strictEqual(parseChatLine('Steve joined the game'), null);
        assert.strictEqual(parseChatLine(''), null);
    });

    await check('chat packets decode JSON strings and components', () => {
        assert.strictEqual(
            chatTextFromPacket({ message: JSON.stringify({ text: '<Alex> ', extra: [{ text: 'v:ping' }] }) }),
            '<Alex> v:ping'
        );
        assert.strictEqual(chatTextFromPacket({ signedChat: { text: '<Alex> v:ping' } }), '<Alex> v:ping');
        assert.strictEqual(flatten({ translate: 'chat.type.text', with: ['Alex', 'hi'] }), 'chat.type.textAlexhi');
        assert.strictEqual(chatTextFromPacket(null), '');
    });

    await check('player chat packets carry a trusted sender and uuid', () => {
        const uuid = '069a79f4-44e9-4726-a5be-fca90e38aaf5';
        const event = chatEventFromPacket('player_chat', {
            senderUuid: uuid,
            networkName: { text: '[ADMIN] Alex' },
            plainMessage: '|>help'
        });
        assert.strictEqual(event.verified, true);
        assert.strictEqual(event.username, 'Alex');
        assert.strictEqual(event.message, '|>help');
        assert.strictEqual(event.uuid, uuid);
        assert.strictEqual(event.real, true, 'a player chat packet is real chat');

        // Anything printed by the server is free-form and cannot be trusted to
        // come from the player it claims to be.
        const forged = chatEventFromPacket('system_chat', { content: { text: '<Steve> |>help' } });
        assert.strictEqual(forged.verified, false);
        assert.strictEqual(forged.real, false, 'tellraw output is not a chat packet');
        assert.deepStrictEqual(parseChatLine(forged.line), { username: 'Steve', message: '|>help' });

        // The old chat packet predates signing but is still the server's chat
        // packet, so a rank works there; only printed text is excluded.
        const legacy = chatEventFromPacket('chat', { message: JSON.stringify({ text: '<Steve> |>help' }) });
        assert.strictEqual(legacy.real, true);
        assert.strictEqual(chatEventFromPacket('profileless_chat', { content: { text: '<Steve> |>help' } }).real, false);
    });

    // --- store, permissions, bot -------------------------------------------
    const store = new Store(':memory:').open();
    const config = loadConfig(examplePath);
    // The shipped config is a live one: these tests pin the parts they depend on
    // instead of reading whatever the example happens to hold today.
    config.bot.prefixes = ['v:'];
    config.bot.inGamePrefixes = true;
    // These tests pin the private replies: a public command still answers only
    // the player who asked. The broadcast mode is its own switch.
    config.chat.broadcastPublic = false;
    config.permissions.keys.admin = 'admin-key';
    const permissions = new Permissions({ config, store, logger });
    const uuid = '069a79f4-44e9-4726-a5be-fca90e38aaf5';

    await check('store links a name to a uuid and finds it both ways', () => {
        store.setUserLevel('Steve', LEVEL.ADMIN, 'selfcheck');
        store.linkPlayer('Steve', uuid);
        assert.strictEqual(store.getPlayerByUUID(uuid).name, 'Steve');
        assert.strictEqual(store.getUserByUUID(uuid).level, LEVEL.ADMIN);
        assert.strictEqual(store.getPlayer('steve').uuid, uuid);
    });

    await check('renamed player keeps their rank through the uuid', () => {
        assert.strictEqual(permissions.levelFor({ name: 'Steve', uuid }), LEVEL.ADMIN);
        assert.strictEqual(permissions.levelFor({ name: 'Steve_Renamed', uuid }), LEVEL.ADMIN);
        assert.strictEqual(permissions.levelFor({ name: 'Steve_Renamed' }), LEVEL.PUBLIC);
    });

    await check('config lists match by uuid as well as name', () => {
        config.permissions.owner = [uuid];
        assert.strictEqual(permissions.levelFor({ name: 'someone', uuid }), LEVEL.OWNER);
        config.permissions.owner = [];
    });

    await check('the owner list in config is what grants owner', () => {
        config.permissions.owner = ['VojtaV12'];
        assert.strictEqual(permissions.levelFor({ name: 'VojtaV12' }), LEVEL.OWNER);
        assert.strictEqual(permissions.levelFor({ name: 'vojtav12' }), LEVEL.OWNER, 'names are case-insensitive');
        assert.strictEqual(permissions.levelFor({ name: 'NotVojtaV12' }), LEVEL.PUBLIC);

        // Ranks come only from config and the database, never from code.
        config.permissions.owner = [];
        assert.strictEqual(permissions.levelFor({ name: 'VojtaV12' }), LEVEL.PUBLIC);
        config.permissions.owner = ['VojtaV12'];

        const shipped = loadConfig(examplePath).permissions;
        // The example only grants what its own lists name; a rank never comes
        // from code. The lists themselves are the config's business.
        assert.ok(Array.isArray(shipped.owner), 'the example ships an owner list');
        assert.ok(Array.isArray(shipped.admin), 'the example ships an admin list');
        assert.ok(Array.isArray(shipped.trusted), 'the example ships a trusted list');
        assert.ok(!shipped.owner.includes('NotVojtaV12'));
    });

    await check('auth tokens prove a rank once and expire', () => {
        const keys = { trusted: 'trusted-key', admin: 'admin-key', owner: 'owner-key' };

        const adminTokens = new Tokens({ keys });
        const adminToken = adminTokens.issue(LEVEL.ADMIN).token;
        assert.strictEqual(adminToken.length, 16);
        assert.strictEqual(adminTokens.verify(adminToken), LEVEL.ADMIN);
        assert.strictEqual(adminTokens.verify(adminToken), null, 'replay must be refused');

        const trustedTokens = new Tokens({ keys });
        const trustedToken = trustedTokens.issue(LEVEL.TRUSTED).token;
        assert.strictEqual(trustedToken.length, 8);
        assert.strictEqual(trustedTokens.verify(trustedToken), LEVEL.TRUSTED);

        const unknown = new Tokens({ keys });
        assert.strictEqual(unknown.verify('deadbeef'), null);
        assert.strictEqual(unknown.verify(''), null);
        assert.strictEqual(new Tokens({ keys: {} }).issue(LEVEL.ADMIN), null, 'no key means no token');
    });

    await check('auth tells the player privately which rank they got', async () => {
        const auth = require('../src/commands/auth');
        const replies = [];
        const grants = [];
        await auth.execute({
            args: ['secret'],
            tokens: { verify: token => (token === 'secret' ? LEVEL.ADMIN : null) },
            permissions: { grant: (...args) => grants.push(args) },
            username: 'Alex',
            account: 'Alex',
            uuid: 'uuid-1',
            reply: value => replies.push(value)
        });
        assert.deepStrictEqual(grants, [['Alex', LEVEL.ADMIN, 'token', 'uuid-1']]);
        assert.match(replies[0], /authenticated as &eadmin/i);
    });

    await check('authgen codes are TOTP, single-use and tied to the account', () => {
        const os = require('node:os');
        const path = require('node:path');
        const fs = require('node:fs');
        const { AuthSecrets, totpCode, STEP_MS } = require('../src/auth/totp');
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-totp-')), 'auth-secrets.json');
        try {
            const secrets = new AuthSecrets({ file });
            const entry = secrets.issue({
                name: 'Alex',
                uuid: '11111111-1111-3111-8111-111111111111',
                rank: LEVEL.TRUSTED,
                createdBy: 'Owner'
            });
            const now = Date.now();
            const code = totpCode(entry.secret, Math.floor(now / STEP_MS));
            const wrong = secrets.verifyCode('Alex', code, {
                uuid: '22222222-2222-3222-8222-222222222222', requireUuid: true, now
            });
            assert.strictEqual(wrong.ok, false, 'a different account cannot use the code');
            assert.strictEqual(wrong.reason, 'wrong_account');
            const right = secrets.verifyCode('Alex', code, {
                uuid: '11111111-1111-3111-8111-111111111111', requireUuid: true, now
            });
            assert.strictEqual(right.ok, true);
            assert.strictEqual(right.entry.rank, LEVEL.TRUSTED);
            const replay = secrets.verifyCode('Alex', code, {
                uuid: '11111111-1111-3111-8111-111111111111', requireUuid: true, now
            });
            assert.strictEqual(replay.ok, false, 'a used code is refused');
            assert.ok(new AuthSecrets({ file }).get('Alex'), 'the secret is saved on disk');
        } finally {
            fs.rmSync(path.dirname(file), { recursive: true, force: true });
        }
    });

    await check('authgen sends the code to the player who ran it too', async () => {
        const { AuthSecrets, otpauthUri } = require('../src/auth/totp');
        const authgen = require('../src/commands/authgen');
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-totp-run-')), 'auth-secrets.json');
        try {
            const secrets = new AuthSecrets({ file });
            const targetUuid = '11111111-1111-3111-8111-111111111111';
            const sent = [];
            const targetBot = {
                id: 'main',
                state: 'ready',
                client: { version: '1.21.4' },
                onlinePlayer: name => (name === 'Alex' ? { uuid: targetUuid } : null),
                chat: command => (sent.push(command), true)
            };
            const replies = [];
            await authgen.execute({
                args: ['Alex', 'trusted'],
                level: LEVEL.TRUSTED,
                levelName: 'trusted',
                prefix: 'v:',
                authSecrets: secrets,
                bots: new Map([['main', targetBot]]),
                bot: targetBot,
                config: { minecraft: { version: '1.21.4' } },
                permissions: { levelFor: () => LEVEL.PUBLIC },
                store: {},
                username: 'Runner',
                account: 'Runner',
                uuid: '33333333-3333-3333-8333-333333333333',
                logger,
                reply: value => replies.push(value)
            });
            const entry = secrets.get('Alex');
            assert.ok(entry, 'the secret was saved');
            const uri = otpauthUri({ name: 'Alex', rank: 'trusted', secret: entry.secret });
            assert.ok(uri.startsWith('otpauth://totp/vbot%20(trusted)%3A%20Alex?'), 'label is vbot (rank): name');
            assert.ok(sent.some(command => command.includes('otpauth://totp/')), 'the target gets the link');
            assert.strictEqual(replies.length, 1, 'the runner gets one reply');
            const parts = Array.isArray(replies[0]) ? replies[0] : [];
            const open = parts.find(part => part?.click?.action === 'open_url');
            const copy = parts.find(part => part?.click?.action === 'copy_to_clipboard');
            assert.strictEqual(open?.click?.value,
                `https://linkopen.app/1/${encodeURIComponent(uri)}`,
                'the open button goes through linkopen with the encoded otpauth link');
            assert.strictEqual(copy?.click?.value, uri, 'the copy button carries the otpauth link');
            assert.ok(sent.some(command => command.includes('https://linkopen.app/1/'))
                && sent.some(command => command.includes('copy_to_clipboard')),
                'the target gets both buttons');
            assert.match(JSON.stringify(replies[0]), /You gave Alex trusted/);
        } finally {
            fs.rmSync(path.dirname(file), { recursive: true, force: true });
        }
    });

    const bot = new Bot({
        server: { id: 'selfcheck', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
        config,
        store,
        permissions,
        registry: { dispatch: async () => {} },
        logger
    });

    await check('offline bots derive uuids, online bots stay unknown', () => {
        assert.strictEqual(bot.uuidFor('Notch'), offlineUuid('Notch'));
        const online = new Bot({
            server: { id: 'online', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'microsoft' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        assert.strictEqual(online.uuidFor('NobodySeenYet'), null);
    });

    await check('player list packets feed the bot cache', () => {
        bot.handlePlayerInfo({ entries: [{ uuid, name: 'Alex' }] });
        assert.strictEqual(bot.uuidFor('Alex'), uuid);
        assert.strictEqual(store.getPlayer('Alex').uuid, uuid);
    });

    await check('names inside NBT components are decoded', () => {
        // This is what minecraft-protocol actually hands over for networkName.
        const event = chatEventFromPacket('player_chat', {
            senderUuid: uuid,
            networkName: { type: 'compound', value: { text: { type: 'string', value: '[ADMIN] Alex' } } },
            plainMessage: '|>help'
        });
        assert.strictEqual(event.username, 'Alex');
        assert.strictEqual(event.line, '<Alex> |>help');
        assert.deepStrictEqual(parseChatLine(event.line), { username: 'Alex', message: '|>help' });

        const system = chatEventFromPacket('system_chat', {
            content: { type: 'compound', value: { text: { type: 'string', value: '<Steve> |>whoami' } } }
        });
        assert.strictEqual(system.verified, false);
        assert.deepStrictEqual(parseChatLine(system.line), { username: 'Steve', message: '|>whoami' });
    });

    await check('a nick resolves to the real name through /realname', () => {
        const { parseRealName } = require('../src/realname');
        assert.strictEqual(parseRealName('a is Steve', 'a'), 'Steve');
        assert.strictEqual(parseRealName('§7[Owner]§a~a §7is §fSteve', 'a'), 'Steve');
        assert.strictEqual(parseRealName('[Owner]a is Steve', 'a'), 'Steve');
        // The command prints "<display name> is <real name>", but the side that
        // is not the name asked for is the answer either way.
        assert.strictEqual(parseRealName('Steve is a', 'a'), 'Steve');
        // /realname matches names containing the query, so only the exact nick
        // counts: a substring hit must not be used.
        assert.strictEqual(parseRealName('alex is Alex\na is Steve', 'a'), 'Steve');
        // One nick carried by two accounts has no single answer.
        assert.strictEqual(parseRealName('a is One\na is Two', 'a'), null);
        assert.strictEqual(parseRealName('Steve is Steve', 'Steve'), 'Steve');
    });

    await check('the chat prefix is styled and per server wins', () => {
        // The example config ships the chat tag off, so nothing is sent.
        assert.strictEqual(config.bot.prefixEnabled, false);
        assert.strictEqual(bot.tagPrefix(), null);

        config.bot.prefixEnabled = true;
        assert.strictEqual(bot.tagPrefix(), '&a[prefix: v\\]');

        const perServer = new Bot({
            server: {
                id: 'tag',
                host: '127.0.0.1',
                port: 1,
                username: 'vbot',
                auth: 'offline',
                prefix: '&b[other]'
            },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        assert.strictEqual(perServer.tagPrefix(), '&b[other]');

        // The tag is set with /prefix, not to be confused with the command
        // prefixes the bot listens for.
        const sent = [];
        const tagged = new Bot({
            server: { id: 'tag2', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        tagged.state = 'ready';
        // The prefix is set through a core block, never as a chat line: a
        // server can kick a client that types commands into chat.
        const writes = [];
        tagged.core = { ready: true, run: command => (writes.push(command), { x: 0, y: 0, z: 0 }) };
        tagged.sendChat = message => (sent.push(message), true);
        tagged.applyPrefixTag();
        return new Promise(resolve => setTimeout(() => {
            assert.deepStrictEqual(writes, ['prefix &a[prefix: v\\]']);
            assert.deepStrictEqual(sent, []);
            config.bot.prefixEnabled = false;
            resolve();
        }, 1400));
    });

    await check('core write confirmations are swallowed', () => {
        const coreBot = {
            position: { x: 0, y: 64, z: 0 },
            chat: () => true,
            write: () => {},
            log: logger
        };
        const core = new Core({
            bot: coreBot,
            config: { enabled: true, area: { size: 16, y: 64 }, refill: { enabled: true } },
            logger
        });

        assert.strictEqual(core.noteMessage('Command set: whois 9Pon4Inkr7Kn'), true);
        assert.strictEqual(core.noteMessage('advMode.setCommand.successwhois 9Pon4Inkr7Kn'), true);
        assert.strictEqual(core.noteMessage('Changed the block at 0, 64, 0'), true);
        assert.strictEqual(core.noteMessage('Successfully filled 8 block(s)'), true);
        assert.strictEqual(core.noteMessage('Alex: hello'), false);
    });

    await check('core fills its area and rotates through blocks', () => {
        const sent = [];
        const writes = [];
        const coreBot = {
            position: { x: 35, y: 70, z: -3 },
            chat: command => sent.push(command),
            write: (name, payload) => writes.push({ name, payload }),
            log: logger
        };
        const coreConfig = { enabled: true, area: { size: 16, y: 64, dynamic: false }, refill: { enabled: true } };
        const core = new Core({ bot: coreBot, config: coreConfig, logger });
        // The mini core has its own check; what it is handed is what matters here.
        const handed = [];
        core.fillItem = {
            usable: true,
            run: (...commands) => (handed.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            destroy: () => {}
        };

        assert.strictEqual(core.reset(), true);
        assert.deepStrictEqual(core.origin, { x: 32, y: 64, z: -16 });
        assert.deepStrictEqual(core.bounds, { x: 34, y: 66, z: -14 });
        assert.strictEqual(core.shape, '3x3x3', 'the core starts at 3x3x3');

        // The level comes from area.y alone: the area is filled at -30 however
        // high above it the bot stands.
        const deep = new Core({
            bot: coreBot,
            config: { enabled: true, area: { size: 16, y: -30 }, refill: { enabled: true } },
            logger
        });
        assert.strictEqual(deep.reset(), true);
        assert.deepStrictEqual(deep.origin, { x: 32, y: -30, z: -16 });
        assert.deepStrictEqual(deep.bounds, { x: 34, y: -28, z: -14 });
        deep.destroy();

        core.refill('test');
        assert.strictEqual(handed[0], 'fill 32 64 -16 34 66 -14 minecraft:repeating_command_block replace');
        assert.deepStrictEqual(sent, [], 'a fill never goes out as chat');

        const first = core.run('say hello');
        const second = core.run('/gamemode creative');
        assert.deepStrictEqual(first, { x: 32, y: 64, z: -16 });
        assert.notDeepStrictEqual(second, first, 'commands must use different blocks');
        // The command is one update_command_block write into a core block that is
        // already standing: no setblock, and the mini core only ever saw the fill.
        assert.strictEqual(handed.length, 1, 'the mini core only ran the fill');
        assert.deepStrictEqual(writes.map(write => write.name),
            ['update_command_block', 'update_command_block']);
        assert.deepStrictEqual(writes[0].payload,
            { location: first, command: 'say hello', mode: 1, flags: 0b101 });
        assert.deepStrictEqual(writes[1].payload,
            { location: second, command: 'gamemode creative', mode: 1, flags: 0b101 });

        // Our own writes must not look like damage, and neither may the fill.
        assert.strictEqual(core.onBlockChange({ location: first }), false);
        assert.strictEqual(core.onBlockChange({ location: { x: 33, y: 65, z: -15 } }), false, 'the fill is not damage');

        // Once the fill has landed, a real block change inside the core is damage.
        core.refilling = false;
        core.graceUntil = 0;
        core.lastRefillAt = 0;
        core.ready = true;
        core.markAllAlive();
        assert.strictEqual(core.onBlockChange({ location: { x: 33, y: 65, z: -15 } }), true);
        assert.strictEqual(core.blocks.get('33:65:-15'), false);
        core.destroy();
    });

    await check('core grows and shrinks one side at a time', () => {
        const core = new Core({
            bot: {
                position: { x: 0, y: 70, z: 0 },
                chat: () => true,
                write: () => true,
                log: logger
            },
            config: { enabled: true, area: { size: 9, y: 64 }, refill: { enabled: true } },
            logger
        });
        core.fillItem = { run: () => ({ x: 0, y: 63, z: 0 }), destroy: () => {} };
        core.reset({ x: 0, y: 70, z: 0 });
        assert.strictEqual(core.shape, '3x3x3', 'starts at the small cube');
        const grown = [];
        for (let i = 0; i < 4; i++) {
            assert.strictEqual(core.grow(), true);
            grown.push(core.shape);
        }
        assert.deepStrictEqual(grown, ['3x3x4', '3x4x4', '4x4x4', '4x4x5']);
        for (let i = 0; i < 4; i++) assert.strictEqual(core.shrink(), true);
        assert.strictEqual(core.shape, '3x3x3', 'shrinks back to the small cube');
        assert.strictEqual(core.shrink(), false, 'never below the small cube');

        // A tenth of the small cube (3 of 27 cells) is enough demand to grow
        // the core right away.
        for (const timer of core.clearTimers.values()) clearTimeout(timer);
        core.clearTimers.clear();
        for (let i = 0; i < 2; i++) core.clearTimers.set(`${i}:64:0`, setTimeout(() => {}, 1000));
        assert.strictEqual(core.noteDemand(), false, 'two busy cells are under the threshold');
        core.clearTimers.set('2:64:0', setTimeout(() => {}, 1000));
        assert.strictEqual(core.noteDemand(), true, 'a tenth of the area asks for a bigger core');
        assert.notStrictEqual(core.shape, '3x3x3', 'the core grew at the threshold');
        core.destroy();
    });

    await check('shrink clears only the layer it gives up, not the retained core', () => {
        const core = new Core({
            bot: {
                position: { x: 0, y: 70, z: 0 },
                chat: () => true,
                write: () => true,
                log: logger
            },
            config: { enabled: true, area: { size: 9, y: 64 }, refill: { enabled: true } },
            logger
        });
        core.fillItem = { run: () => ({ x: 0, y: 63, z: 0 }), destroy: () => {} };
        core.reset({ x: 0, y: 70, z: 0 });
        // Grow to 4x4x5, then shrink back one layer at a time. Every shrink's
        // air fill must be a one-block slab outside the new bounds, never the
        // whole old box (which used to wipe the retained cells and look like a
        // core filling itself with air).
        const fills = [];
        const originalRun = core.run.bind(core);
        core.run = command => {
            fills.push(command);
            return originalRun(command);
        };
        for (let i = 0; i < 4; i++) core.grow();
        assert.strictEqual(core.shape, '4x4x5');
        for (let i = 0; i < 4; i++) core.shrink();
        assert.strictEqual(core.shape, '3x3x3');

        // The shrink order is z, then y, then x, so the four steps remove the far
        // z layer, the far x layer, the far y layer and the far z layer again.
        // Every air fill must be a one-block slab on the old box's face, never
        // the whole old box (which used to wipe the retained cells and look
        // like a core filling itself with air).
        const airFills = fills.filter(command => command.includes(' minecraft:air'));
        assert.ok(airFills.length > 0, 'shrinking still cleans up the layer it gives up');
        for (const command of airFills) {
            const match = /^fill (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) minecraft:air$/.exec(command);
            assert.ok(match, `air fill has a plain box: ${command}`);
            const [x1, y1, z1, x2, y2, z2] = match.slice(1).map(Number);
            // A slab is one block thick on exactly one axis and spans the old
            // box on the other two. A whole-old-box fill would have a nonzero
            // span on every axis.
            const spans = [x2 - x1, y2 - y1, z2 - z1];
            assert.strictEqual(spans.filter(span => span === 0).length, 1,
                `air fill is a one-block slab, not the whole old box: ${command}`);
            assert.ok(spans.filter(span => span > 0).length === 2,
                `air fill spans the area on the other axes: ${command}`);
        }
        core.destroy();
    });

    await check('oneshot fill includes the block under the bot when the area reaches it', async () => {
        let oneshotCommand = null;
        const core = new Core({
            bot: {
                position: { x: 0.5, y: 70, z: 0.5 },
                client: { version: '1.21.4' },
                write: () => true,
                chat: () => true,
                oneShot: {
                    run: async command => {
                        oneshotCommand = command;
                        return { x: 1, y: 70, z: 1 };
                    }
                }
            },
            config: {
                enabled: true,
                area: { size: 3, y: 70 },
                minicore: { method: 'oneshot' },
                refill: { enabled: true }
            },
            logger
        });
        core.reset({ x: 0.5, y: 70, z: 0.5 });
        assert.strictEqual(core.oneshotMode, true, 'oneshot mode is selected');
        assert.strictEqual(core.fillItem, null, 'oneshot mode has no mini core cube');

        core.refillOneshot(core.fillCommand(), 'test');
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.ok(oneshotCommand, 'the oneshot block ran a fill');
        // The area is 0..2 x 70..72; the block under the bot is (0,69,0), one
        // layer below the area, so the oneshot fill must reach it.
        assert.ok(oneshotCommand.startsWith('fill 0 69 0 2 72 2 '),
            `the oneshot fill includes the block under the bot: ${oneshotCommand}`);

        // An underground core far below the bot is not expanded: the support is
        // nowhere near the area, and a huge fill would be worse than leaving it.
        const deep = new Core({
            bot: {
                position: { x: 0.5, y: 70, z: 0.5 },
                client: { version: '1.21.4' },
                write: () => true,
                chat: () => true,
                oneShot: { run: async () => ({ x: 1, y: 70, z: 1 }) }
            },
            config: {
                enabled: true,
                area: { size: 3, y: -30 },
                minicore: { method: 'oneshot' },
                refill: { enabled: true }
            },
            logger
        });
        deep.reset({ x: 0.5, y: 70, z: 0.5 });
        assert.strictEqual(deep.oneshotFillCommand(), deep.fillCommand(),
            'an underground core stays a plain fill');
        deep.destroy();
        core.destroy();
    });

    await check('a cube confirmed by position fills the area through itself', async () => {
        const { Core } = require('../src/core');
        const sent = [];
        const writes = [];
        const coreBot = {
            client: { version: '26.1' },
            position: { x: 10.7, y: 64, z: -3.2 },
            server: { username: 'tester' },
            destroyed: false,
            sendChat: command => (sent.push(command), true),
            write: (name, payload) => (writes.push({ name, payload }), true)
        };
        const core = new Core({
            bot: coreBot,
            config: {
                enabled: true,
                area: { size: 16, y: -30 },
                joinRtp: false,
                minicore: { method: 'fill' },
                refill: { enabled: true, intervalMs: 50, chatFallback: true }
            },
            logger
        });

        core.onReady();
        assert.strictEqual(sent.length, 1, 'the cube goes out as chat when no core is standing');
        assert.strictEqual(core.ready, false, 'an unconfirmed chat fill is not the area');

        // The server is behind a proxy and answers with 1.21.4 state ids: on a
        // 26.1 client 13534 is a birch fence gate, not a command block. The
        // fill still put the cube down, and the position is what says so.
        const old = require('minecraft-data')('1.21.4').blocksByName.repeating_command_block.defaultState;
        const box = core.fillItem.current();
        const section = { x: box.min.x >> 4, y: box.min.y >> 4, z: box.min.z >> 4 };
        const records = box.cells.map(cell =>
            ((old << 12) | (((cell.x & 15) << 8) | ((cell.z & 15) << 4) | (cell.y & 15))) >>> 0
        );
        core.onMultiBlockChange({ chunkCoordinates: section, records });
        assert.strictEqual(core.fillItem.needsFill(), false, 'the cube is confirmed by position');

        // The area is filled through the cube once the server shows it, not
        // called alive while it is still empty.
        await new Promise(resolve => setTimeout(resolve, 700));
        assert.strictEqual(core.ready, true, 'the area fill has landed');
        assert.strictEqual(core.aliveCount(), 27, 'the whole 3x3x3 area is standing');
        assert.ok(writes.some(write => write.name === 'update_command_block'
            && String(write.payload.command).startsWith('fill ')),
        'the area fill went through the cube');

        core.destroy();
    });

    await check('a command refills the core through the mini core once it has run', async () => {
        const handed = [];
        const sent = [];
        const refillBot = {
            position: { x: 35, y: 70, z: -3 },
            chat: command => (sent.push(command), true),
            write: () => true,
            log: logger
        };
        const core = new Core({
            bot: refillBot,
            config: { enabled: true, area: { size: 16, y: 64, dynamic: false }, refill: { enabled: true } },
            logger
        });
        // The mini core has its own check; what it is handed is what matters here.
        core.fillItem = {
            usable: true,
            run: (...commands) => (handed.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            destroy: () => {}
        };
        const fills = () => handed.filter(text => text.startsWith('fill ')).length;
        assert.strictEqual(core.reset(), true);
        core.refill('test');
        assert.strictEqual(fills(), 1);
        const at = handed.length;
        // Let that fill settle, then as if it had been a while ago: the refill
        // after a command is not the one the damage interval holds back.
        await new Promise(resolve => setTimeout(resolve, 300));
        core.lastRefillAt = 0;

        assert.ok(core.run('say hello'), 'the command went in');
        assert.strictEqual(fills(), 1, 'the block has to run before the area is filled again');
        core.run('say again');
        await new Promise(resolve => setTimeout(resolve, 1200));

        assert.strictEqual(fills(), 2, 'one refill for both commands');
        assert.strictEqual(core.afterRunTimer, null, 'nothing left pending');
        const fill = handed.slice(at).filter(text => text.startsWith('fill '))[0];
        assert.ok(fill.startsWith('fill '), 'the refill itself goes through the mini core');
        assert.deepStrictEqual(sent, [], 'a refill never goes out as chat');

        // A command whose output is read waits for that output before the refill,
        // or the fresh command would be in the block before the query could answer.
        core.lastRefillAt = 0;
        const before = fills();
        const tracked = core.runTracked('list', { delay: 10, timeout: 80 });
        assert.strictEqual(core.afterRunTimer, null, 'the timed refill is held back for the query');
        await tracked;
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.strictEqual(fills(), before + 1, 'refilled once the output was read');

        core.destroy();
        assert.strictEqual(core.afterRunTimer, null, 'a stopped core refills nothing');
    });

    await check('a filled core runs a burst of commands one packet each', () => {
        const writes = [];
        const burstBot = {
            position: { x: 35, y: 70, z: -3 },
            chat: () => true,
            write: (name, payload) => (writes.push({ name, payload }), true),
            log: logger
        };
        const core = new Core({
            bot: burstBot,
            // A burst this wide is what the config asks for; the default burst is
            // smaller on purpose, so the pacing is exercised by its own check.
            config: {
                enabled: true,
                area: { size: 16, y: 64 },
                refill: { enabled: true, writeBurst: 64 }
            },
            logger
        });
        const handed = [];
        core.fillItem = {
            usable: true,
            run: (...commands) => (handed.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            destroy: () => {}
        };
        assert.strictEqual(core.reset(), true);
        core.everReady = true;
        core.markAllAlive();

        // What `filter` does: a pile of commands with no room to wait between them.
        const cells = [];
        for (let i = 0; i < 40; i++) cells.push(core.run(`jumpscare bob ${i}`));

        assert.strictEqual(new Set(cells.map(cell => `${cell.x}:${cell.y}:${cell.z}`)).size, 40,
            'every command gets its own block');
        assert.strictEqual(writes.length, 40, 'one packet per command, nothing else');
        assert.ok(writes.every(write => write.name === 'update_command_block'));
        assert.ok(handed.every(text => text.startsWith('fill ')), 'only the growth fills go through the mini core');
        assert.ok(core.shape !== '3x3x3', 'the burst grew the core');
        assert.deepStrictEqual(writes[0].payload, {
            location: cells[0], command: 'jumpscare bob 0', mode: 1, flags: 0b101
        });

        core.destroy();
    });

    await check('commands go into a core block, never into the mini core', () => {
        const writes = [];
        const miniBot = {
            position: { x: 35, y: 70, z: -3 },
            chat: () => true,
            write: (name, payload) => (writes.push({ name, payload }), true),
            log: logger
        };
        const core = new Core({
            bot: miniBot,
            config: { enabled: true, area: { size: 4, y: 64 }, refill: { enabled: true } },
            logger
        });
        const handed = [];
        core.fillItem = {
            usable: true,
            standing: true,
            run: (...commands) => {
                handed.push(...commands.flat());
                return { x: 36, y: 73, z: -2 };
            },
            destroy: () => {}
        };
        core.reset();
        core.everReady = true;
        core.markAllAlive();

        const cell = core.run('say hi');
        assert.ok(cell, 'a block of the area takes the command');
        assert.deepStrictEqual(handed, [], 'the mini core is never handed a command');
        assert.strictEqual(writes.length, 1, 'one packet, no placement');
        assert.strictEqual(writes[0].name, 'update_command_block');
        assert.deepStrictEqual(writes[0].payload, { location: cell, command: 'say hi', mode: 1, flags: 0b101 });

        core.destroy();
    });

    await check('filter fills the whole core with its punishment burst', async () => {
        const { Filter } = require('../src/filter');
        const { targetedTeleport, targetedEndTeleport, punishPayload } = require('../src/crash');
        const sent = [];
        const player = { name: 'steve', uuid: 'uuid-steve', ip: '10.0.0.9' };
        const filterBot = {
            id: 'filter-test',
            server: { username: 'vbot' },
            online: new Map([['steve', player]]),
            position: { x: 0, y: 64, z: 0 },
            core: {
                volume: 729,
                run: command => (sent.push(String(command)), { x: 0, y: 64, z: 0 })
            },
            store: { ipsFor: () => [] }
        };
        const filter = new Filter({ bot: filterBot, storePath: 'unused.json', logger });
        // The store is not what this check is about.
        filter.getServerData = () => ({ enabled: true, players: ['steve'], uuids: [], ips: [], regex: null, mutes: [] });
        filter.shouldFilter = () => true;

        assert.strictEqual(filter.punish(player), true);
        assert.ok(filter.punishTimers.get('uuid-steve')?.kickTimer,
            'the kick repeats while the player stays online');
        filter.destroy();

        // The mute is asked for once, not on a timer: asking again only repeats
        // "already muted" in the server's log.
        assert.strictEqual(sent.filter(command => command === 'mute steve filtered').length, 1,
            'one mute');

        // The end hop and the nether hop are one write each for this player
        // alone, off the burst, on the per-tick loop, one right after the other.
        const kick = targetedTeleport('steve');
        const endHop = targetedEndTeleport('steve');
        const payload = punishPayload('steve');
        assert.deepStrictEqual(payload.slice(0, 2), [kick, endHop],
            'the nether hop, then the end hop, at the border corner and the exploit y');
        assert.strictEqual(payload[2], 'minecraft:kill steve', 'the kill follows the hops');
        assert.ok(payload[3].startsWith('item replace entity steve weapon.mainhand with '),
            'an empty barrier goes into the hand');
        assert.ok(payload[3].includes('{"minecraft:equippable":{camera_overlay:"minecraft:misc/enchanted_glint_entity",slot:"mainhand"}'));
        assert.ok(payload[3].includes('"minecraft:item_model":"minecraft:air"'));
        assert.ok(payload[3].endsWith(',count:1,id:"minecraft:barrier"}'));
        assert.strictEqual(payload[4], 'attribute steve minecraft:block_interaction_range base set 0');
        assert.strictEqual(sent.filter(command => command === endHop).length, 1, 'one targeted end teleport');
        assert.strictEqual(sent.filter(command => command === kick).length, 1, 'one targeted nether teleport');
        assert.strictEqual(sent.indexOf(kick) + 1, sent.indexOf(endHop),
            'the nether hop goes out just before the end one');
        assert.ok(sent.includes(payload[2]) && sent.includes(payload[3]) && sent.includes(payload[4]),
            'the whole payload goes out on the first turn');
        assert.notStrictEqual(targetedTeleport('alex'), kick, 'the teleport names its target');

        // One command per block written into, so every one of them is running
        // something on the next tick instead of a fixed handful in a loop - but
        // the burst is capped, never one packet per block of a 16^3 core: the
        // cursor walks the area, and the write rate is what starved the loop.
        const hand = payload.slice(2);
        const burst = sent.filter(command =>
            command !== kick && command !== endHop && !hand.includes(command) &&
            !/^(tellraw|mute|title) /.test(command));
        assert.strictEqual(burst.length, 128, 'the burst is capped, not one write per block');
        assert.strictEqual(new Set(burst).size >= 3, true, 'the whole punishment set is in there');
        assert.strictEqual(burst.some(command => command.includes('jumpscare')), false,
            'the jumpscare command is gone');
        assert.ok(burst.some(command => command === 'deop steve'), 'the deop commands are in there');
        assert.ok(burst.some(command => command === 'gamemode spectator steve'));

        // A smaller core sends a smaller burst, never more than it has blocks.
        const small = [];
        filterBot.core = { volume: 27, run: command => (small.push(String(command)), { x: 0, y: 64, z: 0 }) };
        const smallFilter = new Filter({ bot: filterBot, storePath: 'unused.json', logger });
        smallFilter.getServerData = filter.getServerData;
        smallFilter.shouldFilter = () => true;
        smallFilter.punish(player);
        smallFilter.destroy();
        assert.strictEqual(
            small.filter(command =>
                command !== kick && command !== endHop && !hand.includes(command) &&
                !/^(tellraw|mute|title) /.test(command)).length,
            27,
            'as wide as the core'
        );
    });

    await check('the whitelist punishes once per player and mutes once', async () => {
        const { Whitelist } = require('../src/whitelist');
        const { targetedTeleport, targetedEndTeleport, punishPayload } = require('../src/crash');
        const sent = [];
        const player = { name: 'steve', uuid: 'uuid-steve', ip: '10.0.0.9' };
        const bot = {
            id: 'whitelist-test',
            server: { username: 'vbot' },
            online: new Map([['steve', player]]),
            position: { x: 0, y: 64, z: 0 },
            core: { volume: 27, run: command => (sent.push(String(command)), { x: 0, y: 64, z: 0 }) },
            store: { ipsFor: () => [] }
        };
        const whitelist = new Whitelist({ bot, storePath: 'unused.json', logger });
        whitelist.getServerData = () => ({ enabled: true, players: [], uuids: [], ips: [] });

        assert.strictEqual(whitelist.punish(player), true);
        assert.strictEqual(whitelist.punish(player), true, 'the same player is not punished twice');
        whitelist.destroy();

        assert.strictEqual(sent.filter(command => command.startsWith('mute ')).length, 1,
            'one mute, not one every few seconds');
        assert.strictEqual(sent.filter(command => command === 'mute steve whitelist').length, 1);
        assert.strictEqual(sent.some(command => /(^|\s)setblock\s/i.test(command)), false,
            'the whitelist sends no setblock');
        // The same payload `kick` sends: the nether and end hops, the kill and
        // the hand commands, with no jumpscare command.
        const payload = punishPayload('steve');
        assert.ok(sent.includes(targetedEndTeleport('steve')), 'the end teleport goes out at once');
        assert.ok(sent.includes(targetedTeleport('steve')), 'the nether teleport goes out at once');
        assert.strictEqual(sent[sent.indexOf(targetedTeleport('steve')) + 1], targetedEndTeleport('steve'),
            'the nether hop goes out just before the end one');
        assert.ok(sent.includes(payload[2]), 'the kill goes out too');
        assert.ok(sent.includes(payload[3]) && sent.includes(payload[4]), 'with the hand commands');
        assert.strictEqual(sent.some(command => command.includes('jumpscare')), false,
            'no jumpscare command goes out');
        assert.strictEqual(sent.some(command => command.startsWith('title steve ')), false,
            'servercrash is off by default, so no title goes out');

        // `whitelist on --servercrash true` turns the method title on.
        const crashSent = [];
        const crashBot = {
            ...bot,
            core: { volume: 27, run: command => (crashSent.push(String(command)), { x: 0, y: 64, z: 0 }) }
        };
        const crashWhitelist = new Whitelist({ bot: crashBot, storePath: 'unused.json', logger });
        crashWhitelist.getServerData = () => ({ enabled: true, servercrash: true, players: [], uuids: [], ips: [] });
        crashWhitelist.punish(player);
        crashWhitelist.destroy();
        assert.ok(crashSent.some(command => command.startsWith('title steve title {"text":"phantomSLAY"')),
            'the servercrash method title is shown once it is turned on');
        assert.strictEqual(
            sent.some(command => command.startsWith('execute at steve run particle')),
            false,
            'the old particle kick is gone'
        );
    });

    await check('filter add-ip takes a name and adds every address it has, --all on every server', async () => {
        const { Filter } = require('../src/filter');
        const command = require('../src/commands/filter');
        const storePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-filter-')), 'filter.json');
        const player = { name: 'steve', uuid: 'uuid-steve', ip: '10.0.0.9' };
        const bot = {
            id: 'alpha',
            server: { username: 'vbot' },
            online: new Map([['steve', player]]),
            core: { volume: 1, run: () => true },
            config: { minecraft: { servers: [{ id: 'alpha' }, { id: 'beta' }] } },
            store: { ipsFor: () => [{ ip: '10.0.0.9' }, { ip: '10.0.0.10' }] },
            ipLookup: { ipFor: () => '10.0.0.11' }
        };
        const filter = new Filter({ bot, storePath, logger });
        filter.sweep = () => true;

        const replies = [];
        await command.execute({
            args: ['add-ip', 'steve', '--all'],
            prefix: 'v\\',
            bot: { filter },
            reply: text => (replies.push(text), text)
        });

        assert.ok(/Added 3 IP\(s\) for steve/.test(replies[0]), 'the name resolves to every address');
        const saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        const expected = ['10.0.0.10', '10.0.0.11', '10.0.0.9'];
        assert.deepStrictEqual(saved.alpha.ips.slice().sort(), expected, 'this server');
        assert.deepStrictEqual(saved.beta.ips.slice().sort(), expected, '--all reaches every configured server');
    });

    await check('filter regex set with --all writes every configured server', async () => {
        const { Filter } = require('../src/filter');
        const command = require('../src/commands/filter');
        const storePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-filter-')), 'filter.json');
        const bot = {
            id: 'alpha',
            server: { username: 'vbot' },
            online: new Map(),
            core: { volume: 1, run: () => true },
            config: { minecraft: { servers: [{ id: 'alpha' }, { id: 'beta' }] } },
            store: { ipsFor: () => [] },
            ipLookup: { ipFor: () => null }
        };
        const filter = new Filter({ bot, storePath, logger });
        filter.sweep = () => true;

        const replies = [];
        const run = args => command.execute({
            args,
            prefix: 'v\\',
            bot: { filter },
            reply: text => (replies.push(text), text)
        });

        await run(['regex', 'set', '^bot', '--all']);
        assert.match(replies.at(-1), /Filter regex set to \^bot on every server/);
        let saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        assert.strictEqual(saved.alpha.regex, '^bot', 'this server');
        assert.strictEqual(saved.beta.regex, '^bot', '--all reaches every configured server');

        await run(['regex', 'set', '^ally']);
        saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        assert.strictEqual(saved.alpha.regex, '^ally', 'without --all only this server changes');
        assert.strictEqual(saved.beta.regex, '^bot');

        await run(['regex', 'set', '[', '--all']);
        assert.strictEqual(replies.at(-1), 'Invalid regex.');
        assert.strictEqual(JSON.parse(fs.readFileSync(storePath, 'utf8')).beta.regex, '^bot', 'an invalid regex writes nothing');

        // Dangerous regexes are refused with a clear reply and write nothing.
        for (const bad of ['(a+)+', '(a|a)+', 'a'.repeat(500)]) {
            await run(['regex', 'set', bad, '--all']);
            assert.match(replies.at(-1), /^Filter regex refused: /, `a bad regex is refused: ${bad.slice(0, 12)}`);
            saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
            assert.strictEqual(saved.alpha.regex, '^ally', 'a refused regex leaves this server unchanged');
            assert.strictEqual(saved.beta.regex, '^bot', 'a refused regex leaves every server unchanged');
        }
    });

    await check('filter clear with --all empties every configured server', async () => {
        const { Filter } = require('../src/filter');
        const command = require('../src/commands/filter');
        const storePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-filter-')), 'filter.json');
        const bot = {
            id: 'alpha',
            server: { username: 'vbot' },
            online: new Map(),
            core: { volume: 1, run: () => true },
            config: { minecraft: { servers: [{ id: 'alpha' }, { id: 'beta' }] } },
            store: { ipsFor: () => [] },
            ipLookup: { ipFor: () => null }
        };
        const filter = new Filter({ bot, storePath, logger });
        filter.sweep = () => true;

        const replies = [];
        const run = args => command.execute({
            args,
            prefix: 'v\\',
            bot: { filter },
            reply: text => (replies.push(text), text)
        });

        // Both servers start with a name, a regex and a reason.
        await run(['add', 'steve', 'spam', '--all']);
        await run(['regex', 'set', '^bot', '--all']);

        await run(['clear', '--all']);
        assert.match(replies.at(-1), /Cleared all filter data .*on every server/);
        let saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        for (const id of ['alpha', 'beta']) {
            assert.deepStrictEqual(saved[id].players, [], `${id} keeps no players`);
            assert.strictEqual(saved[id].regex, null, `${id} keeps no regex`);
            assert.deepStrictEqual(saved[id].reasons, {}, `${id} keeps no reasons`);
        }

        // Without the flag only the current server is emptied.
        await run(['add', 'alex']);
        await run(['clear']);
        saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        assert.deepStrictEqual(saved.alpha.players, [], 'this server is emptied');
        assert.deepStrictEqual(Object.keys(saved.beta), Object.keys(saved.alpha), 'the other server keeps its shape');
    });

    await check('filter keeps each target\'s punishment method in the store', async () => {
        const { Filter } = require('../src/filter');
        const command = require('../src/commands/filter');
        const storePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-filter-')), 'filter.json');
        const bot = {
            id: 'alpha',
            server: { username: 'vbot' },
            online: new Map(),
            core: { ready: true, run: () => true },
            config: { minecraft: { servers: [{ id: 'alpha' }, { id: 'beta' }] } }
        };
        const filter = new Filter({ bot, storePath, logger });
        filter.sweep = () => true;

        assert.strictEqual(filter.methodFor({ name: 'steve' }), 'none', 'the filter punishment only, by default');

        const replies = [];
        const run = args => command.execute({
            args,
            prefix: 'v\\',
            bot: { filter },
            reply: text => (replies.push(text), text)
        });

        await run(['add', 'steve', '--method', 'chat', '--all']);
        assert.match(replies.at(-1), /Added filtered player steve .*\[method chat\]/);
        let saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        assert.strictEqual(saved.alpha.methods.steve, 'chat', 'saved for this target');
        assert.strictEqual(saved.beta.methods.steve, 'chat', '--all writes every server');
        assert.strictEqual(filter.methodFor({ name: 'steve' }), 'chat');

        await run(['add', 'alex', '--method=title']);
        saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        assert.strictEqual(saved.alpha.methods.alex, 'title', 'one target, one method');
        assert.strictEqual(saved.beta.methods && saved.beta.methods.alex, undefined, 'no --all, no second server');
        assert.strictEqual(filter.methodFor({ name: 'steve' }), 'chat', 'steve keeps his own method');

        await run(['method', 'steve', 'none']);
        assert.strictEqual(filter.methodFor({ name: 'steve' }), 'none', 'none takes the extra away');

        await run(['add', 'bob', '--method', 'nope']);
        assert.match(replies.at(-1), /Unknown method/);

        await run(['remove', 'alex']);
        saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        assert.strictEqual(saved.alpha.methods && saved.alpha.methods.alex, undefined, 'the method goes with the target');
        filter.destroy();
    });

    await check('kick takes a name, an address, a uuid or a regex', async () => {
        const kick = require('../src/commands/kick');
        const sent = [];
        const replies = [];
        const steve = { name: 'steve', uuid: '11111111-1111-1111-1111-111111111111', ip: '10.0.0.9' };
        const alex = { name: 'alex', uuid: '22222222-2222-2222-2222-222222222222', ip: '10.0.0.10' };
        const bot = {
            server: { username: 'vbot' },
            online: new Map([
                ['steve', steve],
                ['alex', alex],
                ['vbot', { name: 'vbot' }]
            ]),
            core: {},
            filter: { playerIps: p => new Set([p.ip]) }
        };
        const ctxFor = raw => ({
            args: [raw, '--method', 'tp'],
            prefix: 'v\\',
            bot,
            run: command => (sent.push(command), true),
            reply: text => (replies.push(text), text)
        });

        // The repeat is a real timer: stop it between cases so the next case
        // counts only its own packets.
        const stopLoops = () => {
            for (const timer of bot.kickLoops?.values() ?? []) clearInterval(timer);
            bot.kickLoops?.clear();
        };

        assert.strictEqual(kick.level, 'trusted', 'trusted and above only');

        await kick.execute(ctxFor('steve'));
        assert.strictEqual(sent.length, 5, 'the whole payload goes out with the command');
        assert.ok(sent[2].includes(steve.uuid), 'aimed at the named player, by account');
        assert.ok(!sent[0].includes('subtitle') && !sent[0].includes('jumpscare'),
            'and nothing else with it');
        assert.strictEqual(bot.kickLoops.size, 1, 'and it keeps going from there');

        stopLoops();
        sent.length = 0;
        await kick.execute(ctxFor('10.0.0.10'));
        assert.ok(sent[2].includes(alex.uuid), 'an address finds its player');

        stopLoops();
        sent.length = 0;
        await kick.execute(ctxFor('22222222-2222-2222-2222-222222222222'));
        assert.ok(sent[2].includes(alex.uuid), 'a uuid finds its player');

        stopLoops();
        sent.length = 0;
        await kick.execute(ctxFor('re:^st'));
        assert.strictEqual(sent.length, 5, 'a regex can match one');
        assert.ok(sent[2].includes(steve.uuid));

        stopLoops();
        sent.length = 0;
        await kick.execute(ctxFor('re:(a+)+$'));
        assert.strictEqual(sent.length, 0, 'a slow regex sends no kick');
        assert.strictEqual(bot.kickLoops.size, 0, 'a slow regex starts no loop');
        assert.match(replies.at(-1), /Kick regex refused: nested quantifiers/, 'and says why');

        stopLoops();
        sent.length = 0;
        await kick.execute(ctxFor('re:['));
        assert.strictEqual(sent.length, 0, 'an invalid regex sends no kick');
        assert.strictEqual(bot.kickLoops.size, 0, 'an invalid regex starts no loop');
        assert.match(replies.at(-1), /Invalid regex/, 'and replies clearly');

        stopLoops();
        sent.length = 0;
        await kick.execute(ctxFor('vbot'));
        assert.strictEqual(sent.length, 0, 'the bot never kicks itself');

        // `kick stop` ends every loop at once, not just the last target's.
        stopLoops();
        await kick.execute(ctxFor('steve'));
        await kick.execute(ctxFor('alex'));
        assert.strictEqual(bot.kickLoops.size, 2, 'two targets, two loops');
        replies.length = 0;
        await kick.execute(ctxFor('stop'));
        assert.strictEqual(bot.kickLoops.size, 0, 'kick stop clears every loop');
        assert.match(replies.at(-1), /Stopped 2 kicks/);

        replies.length = 0;
        await kick.execute(ctxFor('stop'));
        assert.match(replies.at(-1), /Nothing is being kicked/, 'and says so when there is nothing to stop');
    });

    await check('kick --method tabflood floods first, repeats sudo team list every 300ms and can be stopped', async () => {
        const kick = require('../src/commands/kick');
        const sent = [];
        const tracked = [];
        const replies = [];
        const steve = { name: 'steve', uuid: '11111111-1111-1111-1111-111111111111', ip: '10.0.0.9' };
        const alex = { name: 'alex', uuid: '22222222-2222-2222-2222-222222222222', ip: '10.0.0.10' };
        const bot = {
            server: { username: 'vbot' },
            online: new Map([
                ['steve', steve],
                ['alex', alex],
                ['vbot', { name: 'vbot' }]
            ]),
            registry: { listAll: () => [{ name: 'kick' }] },
            core: { ready: true, runTracked: async command => (tracked.push(command), 'Added team ') },
            tabComplete: async () => [],
            filter: { playerIps: p => new Set([p.ip]) }
        };
        const ctxFor = args => ({
            args,
            prefix: 'v:',
            bot,
            run: command => (sent.push(command), true),
            reply: text => (replies.push(text), text),
            help: name => (replies.push(`usage: ${name}`), name)
        });
        const stopLoops = () => {
            for (const timer of bot.kickLoops?.values() ?? []) clearInterval(timer);
            bot.kickLoops?.clear();
        };

        // Usage and description name the new method and keep the old ones.
        assert.match(String(kick.usage), /--method tp\|chat\|title\|tabflood/);
        assert.match(String(kick.description), /tabflood/);

        // The new method runs tabflood first, then starts sudo <target> team list.
        await kick.execute(ctxFor(['steve', '--method', 'tabflood']));
        const firstSudo = sent.findIndex(command => command === 'sudo steve team list');
        const firstTeam = sent.findIndex(command => command.startsWith('team add '));
        assert.ok(firstTeam >= 0, 'tabflood added teams through the core');
        assert.strictEqual(tracked.length, 1, 'tabflood probed the team length through the core');
        assert.ok(sent.some(command => command.startsWith('tellraw steve ')), 'tabflood told the players');
        assert.ok(firstSudo > firstTeam, 'the sudo command comes after the tabflood flood');
        assert.ok(!sent.some(command => command.startsWith('sudo alex ')), 'only the chosen target is sudoed');
        assert.match(String(replies.at(-1)), /tabflood flood sent/);
        assert.match(String(replies.at(-1)), /sudo steve team list/);

        // It repeats about every 300ms: after ~650ms there are at least two
        // more sudo commands, and not an unbounded burst.
        const initialCount = sent.filter(command => command === 'sudo steve team list').length;
        await new Promise(resolve => setTimeout(resolve, 650));
        const repeated = sent.filter(command => command === 'sudo steve team list').length;
        assert.ok(repeated - initialCount >= 2, `repeats at ~300ms (got ${repeated - initialCount} in 650ms)`);
        assert.ok(repeated - initialCount <= 4, `not faster than ~300ms (got ${repeated - initialCount} in 650ms)`);

        // `kick stop` stops the new loop too.
        await kick.execute(ctxFor(['stop']));
        const afterStop = sent.filter(command => command === 'sudo steve team list').length;
        await new Promise(resolve => setTimeout(resolve, 450));
        assert.strictEqual(sent.filter(command => command === 'sudo steve team list').length, afterStop,
            'kick stop ends the tabflood sudo repeat');
        assert.strictEqual(bot.kickLoops.size, 0, 'no loops remain');

        // The default kick is unchanged: no --method still uses the oversized
        // title, and never runs tabflood or sudo.
        stopLoops();
        sent.length = 0;
        replies.length = 0;
        await kick.execute(ctxFor(['steve']));
        assert.ok(!sent.some(command => command.startsWith('sudo ')), 'default kick sends no sudo');
        assert.ok(!sent.some(command => command.startsWith('team add ')), 'default kick adds no teams');
        assert.ok(sent[0] && sent[0].startsWith('data merge storage '), 'default kick still seeds the title payload');
        assert.match(String(replies.at(-1)), /oversized silent tellraw/, 'default kick is still the oversized chat payload it was before');
        stopLoops();
    });

    await check('cb runs tracked and expands placeholders per online player', async () => {
        const cb = require('../src/commands/cb');
        const sent = [];
        const replies = [];
        const bot = {
            server: { username: 'vbot' },
            online: new Map([
                ['steve', { name: 'Steve', uuid: 'uuid-steve' }],
                ['alex', { name: 'Alex', uuid: 'uuid-alex' }],
                ['vbot', { name: 'vbot' }]
            ]),
            uuidFor: name => `offline-${name.toLowerCase()}`,
            core: {
                ready: true,
                runTracked: async command => {
                    sent.push(command);
                    return `ran ${command}`;
                }
            }
        };
        const ctxFor = raw => ({
            args: raw.split(' '),
            argString: raw,
            prefix: 'v\\',
            bot,
            level: 2,
            username: 'Caller',
            reply: value => (replies.push(value), value),
            help: () => 'help'
        });

        await cb.execute(ctxFor('effect give $name minecraft:speed 5 1'));
        assert.deepStrictEqual(sent, [
            'effect give Steve minecraft:speed 5 1',
            'effect give Alex minecraft:speed 5 1'
        ], 'one tracked command per player, never the bot');
        assert.match(replies.at(-1), /ran effect give Steve/, 'the tracked output is shown');

        sent.length = 0;
        await cb.execute(ctxFor('$regex:^a say hi $uuid'));
        assert.deepStrictEqual(sent, ['say hi uuid-alex'], 'the regex picks who runs it');

        sent.length = 0;
        await cb.execute(ctxFor('$regex:^z say hi'));
        assert.strictEqual(sent.length, 0);
        assert.match(replies.at(-1), /Nobody online matches/);

        sent.length = 0;
        await cb.execute(ctxFor('$regex:[ say hi'));
        assert.strictEqual(sent.length, 0);
        assert.match(replies.at(-1), /Invalid regex/);

        sent.length = 0;
        await cb.execute(ctxFor('say hello'));
        assert.deepStrictEqual(sent, ['say hello'], 'no placeholders runs it once');
        assert.match(replies.at(-1), /ran say hello/, 'the single run is tracked too');

        sent.length = 0;
        await cb.execute(ctxFor('say $name $uuid'));
        assert.deepStrictEqual(sent, [
            'say Steve uuid-steve',
            'say Alex uuid-alex'
        ]);

        // $tab: the server is asked to complete the rest, and the command runs
        // once for every answer it gives.
        const asked = [];
        bot.tabComplete = async text => {
            asked.push(text);
            return ['Steve', 'Alex'];
        };

        sent.length = 0;
        await cb.execute(ctxFor('say $tab'));
        assert.deepStrictEqual(asked, ['say'], 'the placeholder is not part of the tab request');
        assert.deepStrictEqual(sent, ['say Steve', 'say Alex'], 'one run per completion');
        assert.match(replies.at(-1), /2 completion\(s\)/, 'the reply counts the completions');

        sent.length = 0;
        bot.tabComplete = async () => [];
        await cb.execute(ctxFor('say $tab'));
        assert.strictEqual(sent.length, 0);
        assert.match(replies.at(-1), /No completions/);

        sent.length = 0;
        bot.tabComplete = async () => ['Steve'];
        await cb.execute(ctxFor('effect give $tab minecraft:speed $name'));
        assert.deepStrictEqual(sent, [
            'effect give Steve minecraft:speed Steve',
            'effect give Steve minecraft:speed Alex'
        ], 'a completion and a per-player placeholder work together');
    });

    await check('the mini core is taken away in one fill of air', async () => {
        const { MiniCore } = require('../src/minicore');
        const commands = [];
        const bot = {
            position: { x: 0, y: 64, z: 0 },
            write: (name, packet) => {
                commands.push(packet.command);
                return true;
            },
            core: { chatRun: command => commands.push(`chat:${command}`) }
        };
        const mini = new MiniCore({ bot, logger, config: { method: 'fill' } });
        mini.confirmAll();

        assert.strictEqual(mini.clear(), true);
        assert.ok(
            commands.some(command => /^fill -?\d+ -?\d+ -?\d+ -?\d+ -?\d+ -?\d+ minecraft:air$/.test(command)),
            `the cube is filled with air: ${JSON.stringify(commands)}`
        );
    });

    await check('stop clears both cores, then ends the process with the stop code', async () => {
        const stop = require('../src/commands/stop');

        const cleared = [];
        const replies = [];
        const ctx = {
            args: [],
            prefix: 'v\\',
            reply: text => replies.push(text),
            bot: {
                core: {
                    clear: () => (cleared.push('core'), true),
                    fillItem: { clear: () => (cleared.push('mini core'), true) }
                }
            }
        };

        const realExit = process.exit;
        let code = null;
        process.exit = value => { code = value; };
        try {
            await stop.execute(ctx);
            await new Promise(resolve => setTimeout(resolve, 1700));
        } finally {
            process.exit = realExit;
        }

        assert.strictEqual(stop.level, 'owner', 'the owner only');
        assert.deepStrictEqual(cleared, ['mini core', 'core'], 'the cube first, then the area');
        assert.strictEqual(code, 42, 'the code the workflow reads as stop');
        assert.ok(replies.length, 'and it says so');
    });

    await check('restart clears both cores and exits non-zero for the supervisor', async () => {
        const restart = require('../src/commands/restart');

        const cleared = [];
        const replies = [];
        const ctx = {
            args: [],
            prefix: 'v\\',
            reply: text => replies.push(text),
            bot: {
                core: {
                    clear: () => (cleared.push('core'), true),
                    fillItem: { clear: () => (cleared.push('mini core'), true) }
                }
            }
        };

        const realExit = process.exit;
        let code = null;
        process.exit = value => { code = value; };
        try {
            await restart.execute(ctx);
            await new Promise(resolve => setTimeout(resolve, 1700));
        } finally {
            process.exit = realExit;
        }

        assert.strictEqual(restart.level, 'owner', 'the owner only');
        assert.deepStrictEqual(cleared, ['mini core', 'core'], 'the cube first, then the area');
        assert.notStrictEqual(code, 0, 'it exits so the supervisor starts a new process');
        assert.notStrictEqual(code, 42, 'the stop code does not start another session');
        assert.ok(replies.length, 'and it says so');
    });

    await check('a name opens its addresses and a uuid copies or inserts itself', async () => {
        const list = require('../src/commands/list');
        const uuid = '0f9d8c2a-1111-2222-3333-444455556666';

        let parts = null;
        const ctx = {
            args: [],
            prefix: 'v\\',
            reply: value => { parts = value; },
            bot: {
                online: new Map([['steve', { name: 'steve', uuid }]]),
                ipLookup: { ipFor: () => '10.0.0.9' },
                versions: { versionFor: name => (name === 'steve' ? { version: '26.3', at: Date.now() } : null) },
                // The profile shows a username; the account behind it is only
                // visible on the hover.
                accountFor: name => (name === 'steve' ? 'SteveAccount' : name)
            }
        };

        await list.execute(ctx);

        const name = parts.find(part => part && part.text === 'steve');
        assert.deepStrictEqual(name.click, { action: 'suggest_command', value: 'v\\alts steve' },
            'clicking the name runs alts for it');
        assert.match(name.hover.text, /version: 26\.3/, 'the hover carries the last known version');
        assert.match(name.hover.text, /real name: SteveAccount/, 'and the account behind the username');

        const id = parts.find(part => part && part.text === uuid);
        assert.deepStrictEqual(id.click, { action: 'copy_to_clipboard', value: uuid }, 'clicking the uuid copies it');
        assert.strictEqual(id.insertion, uuid, 'shift-clicking puts it in the chat box');
    });

    await check('list reads another server and every server at once', async () => {
        const list = require('../src/commands/list');
        const makeBot = (id, names) => ({
            id,
            online: new Map(names.map(name => [name, { name, uuid: `uuid-${name}` }])),
            ipLookup: { ipFor: () => '10.0.0.1' },
            versions: { versionFor: () => ({ version: '26.3', at: Date.now() }) }
        });
        const bots = new Map([
            ['alpha', makeBot('alpha', ['steve'])],
            ['beta', makeBot('beta', ['alex', 'notch'])]
        ]);
        const ctx = {
            args: ['all'],
            prefix: 'v\\',
            bots,
            bot: bots.get('alpha'),
            reply: value => { ctx.parts = value; }
        };

        await list.execute(ctx);
        const text = ctx.parts.map(part => part.text || '').join('');
        assert.match(text, /Online across 2 servers/);
        assert.match(text, /steve \[alpha\]/);
        assert.match(text, /alex \[beta\]/);

        ctx.args = ['beta'];
        await list.execute(ctx);
        const beta = ctx.parts.map(part => part.text || '').join('');
        assert.match(beta, /Online on beta/);
        assert.match(beta, /alex/);
        assert.doesNotMatch(beta, /steve/, 'another server is not mixed in');

        ctx.args = ['nope'];
        await list.execute(ctx);
        assert.match(ctx.parts, /No server "nope"/);
    });

    await check('a disconnected bot rejoins in 6 to 7 seconds, whatever kicked it, and never while online', () => {
        const { Bot, RECONNECT_MIN_MS, RECONNECT_MAX_MS } = require('../src/bot/bot');
        assert.deepStrictEqual([RECONNECT_MIN_MS, RECONNECT_MAX_MS], [6000, 7000],
            'the reconnect window is 6 to 7 seconds');

        const realSetTimeout = global.setTimeout;
        const timers = [];
        global.setTimeout = (fn, ms) => {
            timers.push({ fn, ms });
            return { unref() {} };
        };

        try {
            const kickBot = Object.create(Bot.prototype);
            Object.assign(kickBot, {
                destroyed: false,
                reconnectTimer: null,
                attempts: 0,
                state: 'ready',
                client: { fake: true },
                log: { info() {}, warn() {}, error() {}, debug() {} },
                connects: 0,
                failed: 0
            });
            kickBot.connect = () => { kickBot.connects += 1; };
            kickBot.emit = event => {
                if (event === 'failed') kickBot.failed += 1;
                return true;
            };

            // Online: a bot that still has its client schedules nothing.
            kickBot.scheduleReconnect();
            assert.strictEqual(timers.length, 0, 'a connected bot never reconnects on its own');
            assert.strictEqual(kickBot.reconnectTimer, null);

            // Kicked: the reason is kept for the log, and it never changes the wait.
            kickBot.client = null;
            const reasons = ['You are banned', 'Kicked by an operator', 'Server is full', 'Timed out', ''];
            for (let i = 0; i < 100; i++) {
                kickBot.state = 'offline';
                kickBot.disconnectReason = reasons[i % reasons.length];
                kickBot.scheduleReconnect();
                const timer = timers.at(-1);
                assert.ok(timer && timer.ms >= RECONNECT_MIN_MS && timer.ms <= RECONNECT_MAX_MS,
                    `a join waits 6 to 7 seconds, got ${timer?.ms}ms (attempt ${i + 1})`);
                // The timer fires and the next join is tried; connect() clears
                // the timer before it starts, as the loop does here.
                kickBot.reconnectTimer = null;
                timer.fn();
            }

            assert.strictEqual(kickBot.attempts, 100, 'every attempt is counted, and none is refused');
            assert.strictEqual(kickBot.connects, 100, 'every attempt tries to join again');
            assert.strictEqual(kickBot.failed, 0, 'a kick never gives up retrying');
        } finally {
            global.setTimeout = realSetTimeout;
        }
    });

    await check('reconnect restarts one bot or every bot', async () => {
        const reconnect = require('../src/commands/reconnect');
        const events = [];
        const makeBot = id => ({
            id,
            stop: reason => events.push(`stop:${id}:${reason}`),
            start: () => events.push(`start:${id}`)
        });
        const bots = new Map([['alpha', makeBot('alpha')], ['beta', makeBot('beta')]]);
        const replies = [];
        const ctx = {
            args: ['alpha'],
            bots,
            bot: bots.get('alpha'),
            level: 1,
            prefix: 'v\\',
            reply: text => replies.push(String(text))
        };

        await reconnect.execute(ctx);
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.deepStrictEqual(events, ['stop:alpha:reconnect command', 'start:alpha']);

        events.length = 0;
        replies.length = 0;
        ctx.args = ['all'];
        await reconnect.execute(ctx);
        assert.match(replies[0], /needs admin/, 'all is an admin action');
        assert.deepStrictEqual(events, [], 'nothing restarts without the rank');

        ctx.level = 2;
        await reconnect.execute(ctx);
        await new Promise(resolve => setTimeout(resolve, 800));
        assert.deepStrictEqual(
            events.slice().sort(),
            ['start:alpha', 'start:beta', 'stop:alpha:reconnect command', 'stop:beta:reconnect command']
        );
        assert.match(replies.at(-1), /Reconnecting 2 server/);
    });

    await check('echo says text in chat and can reach every server', async () => {
        const echo = require('../src/commands/echo');
        const said = [];
        const replies = [];
        const makeBot = id => ({
            id,
            state: 'ready',
            sendChat: text => (said.push(`${id}:${text}`), true)
        });
        const bots = new Map([['alpha', makeBot('alpha')], ['beta', makeBot('beta')]]);
        const ctx = {
            args: ['--all', 'hello', 'there'],
            bots,
            bot: bots.get('alpha'),
            prefix: 'v\\',
            reply: text => replies.push(String(text))
        };

        await echo.execute(ctx);
        assert.deepStrictEqual(said, ['alpha:hello there', 'beta:hello there']);
        assert.match(replies[0], /Said on alpha, beta/);

        // A leading slash goes out as the client's own command packet, native
        // chat, with no core block in the way.
        said.length = 0;
        ctx.args = ['/op', 'steve'];
        await echo.execute(ctx);
        assert.deepStrictEqual(said, ['alpha:/op steve'], 'a command is sent natively');
        assert.match(replies.at(-1), /Ran on alpha/);

        ctx.args = ['hi'];
        ctx.bot = { ...makeBot('gamma'), state: 'offline' };
        await echo.execute(ctx);
        assert.match(replies.at(-1), /not connected/);
    });

    await check('probe parses an address and summarises a status reply', () => {
        const probe = require('../src/commands/mcserver');
        assert.deepStrictEqual(probe.parseAddress('play.example.com'),
            { host: 'play.example.com', port: 25565 });
        assert.deepStrictEqual(probe.parseAddress('minecraft://play.example.com:25566/'),
            { host: 'play.example.com', port: 25566 });
        assert.strictEqual(probe.parseAddress('not a host'), null);
        assert.strictEqual(probe.parseAddress('host:99999'), null);

        const text = probe.summary(
            { host: 'play.example.com', port: 25565 },
            {
                players: { online: 2, max: 20, sample: [{ name: 'steve' }] },
                version: { name: '1.21.4', protocol: 769 },
                latency: 12,
                description: { text: 'a quiet server' }
            },
            99
        );
        assert.match(text, /^play\.example\.com\n/);
        assert.match(text, /version: 1\.21\.4 \(protocol 769\)/);
        assert.match(text, /players: 2\/20/);
        assert.match(text, /latency: 12ms/);
        assert.match(text, /online: steve/);
        assert.match(text, /motd: a quiet server/);
    });

    await check('probe keeps the MOTD colours it was sent', () => {
        const probe = require('../src/commands/mcserver');

        // Legacy § codes: a colour clears formatting, a format code adds to it.
        assert.deepStrictEqual(
            probe.motdParts({ description: '§6Gold §lBold §rplain §cred' }),
            [
                { text: 'Gold ', color: 'gold' },
                { text: 'Bold ', color: 'gold', bold: true },
                { text: 'plain ' },
                { text: 'red', color: 'red' }
            ]);

        // Components: hex colours stay as written and children inherit styles.
        assert.deepStrictEqual(
            probe.motdParts({
                description: {
                    text: 'hi ',
                    color: '#ff8800',
                    extra: [
                        { text: 'there', color: 'aqua', italic: true },
                        { text: ' friend' }
                    ]
                }
            }),
            [
                { text: 'hi ', color: '#ff8800' },
                { text: 'there', color: 'aqua', italic: true },
                { text: ' friend', color: '#ff8800' }
            ]);

        // The cap cuts the line rather than dropping the coloured runs.
        assert.deepStrictEqual(
            probe.motdParts({ description: { text: 'abcdef', color: 'red' } }, 3),
            [{ text: 'abc', color: 'red' }]);

        // The reply carries those parts, with the plain facts around them.
        const parts = probe.summaryParts(
            { host: 'play.example.com', port: 25565 },
            {
                players: { online: 1, max: 10 },
                version: { name: '1.21.4', protocol: 769 },
                description: { text: 'welcome', color: 'green' }
            },
            7
        );
        assert.match(parts[0].text, /players: 1\/10/);
        assert.deepStrictEqual(parts.slice(1), [
            { text: '\nmotd: ' },
            { text: 'welcome', color: 'green' }
        ]);
    });

    await check('kabooms lists the server list, and pings one or all of them', async () => {
        const kabooms = require('../src/commands/kabooms');
        const mc = require('minecraft-protocol');

        assert.deepStrictEqual(kabooms.aliases, ['kbm'], 'kbm is the short name');

        const now = Date.now();
        const list = [
            {
                hostname: 'kbpw.de.',
                port: 45900,
                metadata: {
                    name: 'KBPW',
                    premium: false,
                    down: false,
                    auth_plugin: null,
                    ping: {
                        last_success: now,
                        last_latency: 33,
                        data: {
                            version: { name: 'Paper 26.3', protocol: 777 },
                            players: { online: 5, max: 20 }
                        }
                    }
                },
                raw: { address: 'kbpw.de' }
            },
            {
                hostname: 'paid.example.',
                port: 25565,
                metadata: { name: 'Paid', premium: true, down: true, auth_plugin: 'nLogin' },
                raw: { address: 'paid.example' }
            }
        ];

        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(list) });
        const replies = [];
        const ctx = {
            args: [],
            prefix: 'v:',
            config: { minecraft: { discovery: { url: 'https://list.example/servers' } } },
            reply: value => replies.push(value)
        };
        const flat = value => (typeof value === 'string' ? value : value.map(part => part.text).join(''));
        // Every mode reads the list again, so the stub stays for all of them.
        await kabooms.execute(ctx);

        const out = flat(replies.at(-1));
        assert.match(out, /^Kabooms \(2\)/);
        assert.match(out, /KBPW - kbpw\.de:45900 - offline - 5 online - Paper 26\.3/);
        assert.match(out, /Paid - paid\.example - premium - auth nLogin - down/);

        // The hover says what the list knows, one fact per line.
        const detail = kabooms.detailOf(list[0]);
        assert.match(detail, /^address: kbpw\.de:45900\n/);
        assert.match(detail, /premium: no \(offline mode\)/);
        assert.match(detail, /version: Paper 26\.3 \(protocol 777\)/);
        assert.match(detail, /players: 5\/20/);
        assert.match(detail, /last ping: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);

        // One server by name: it is asked itself, at the address the list dials.
        const pinged = [];
        const originalPing = mc.ping;
        mc.ping = async options => {
            pinged.push(`${options.host}:${options.port}`);
            return {
                players: { online: 7, max: 30 },
                version: { name: 'Paper 26.3', protocol: 777 },
                latency: 42,
                description: { text: 'kaboom' }
            };
        };
        replies.length = 0;
        try {
            await kabooms.execute({ ...ctx, args: ['kbpw'], argString: 'kbpw' });
        } finally {
            mc.ping = originalPing;
        }
        assert.deepStrictEqual(pinged, ['kbpw.de:45900'], 'the server is asked, not the list');
        const one = flat(replies.at(-1));
        assert.match(one, /^KBPW offline/);
        assert.match(one, /players: 7\/30/);
        assert.match(one, /latency: 42ms/);
        assert.match(one, /motd: kaboom/);

        // `ping` asks every listed server, or the ones a word narrows it to.
        replies.length = 0;
        mc.ping = async () => ({ players: { online: 1, max: 2 }, version: { name: 'Paper' }, latency: 10 });
        try {
            await kabooms.execute({ ...ctx, args: ['ping', 'paid'], argString: 'ping paid' });
        } finally {
            mc.ping = originalPing;
        }
        const mass = flat(replies.at(-1));
        assert.match(mass, /^Kabooms ping \(1\)/);
        assert.match(mass, /Paid - 1\/2 online - Paper - 10ms/);
        globalThis.fetch = originalFetch;
    });

    await check('eval runs JavaScript with a console and no ambient globals', async () => {
        const evalCommand = require('../src/commands/eval');
        const replies = [];
        const ctx = {
            argString: '6 * 7',
            args: ['6', '*', '7'],
            bot: {},
            reply: text => replies.push(String(text))
        };

        await evalCommand.execute(ctx);
        assert.match(replies.at(-1), /=> 42/);

        ctx.argString = 'console.log("hello")';
        await evalCommand.execute(ctx);
        assert.strictEqual(replies.at(-1), 'hello', 'console output is the reply');

        ctx.argString = 'process.version';
        await evalCommand.execute(ctx);
        assert.match(replies.at(-1), /eval: process is not defined/, 'no process in the context');
    });

    await check('netcmd sends a normal command through one core or all of them', async () => {
        const netcmd = require('../src/commands/netcmd');
        const sent = [];
        const makeBot = id => ({
            id,
            state: 'ready',
            client: {},
            registry: {
                // A vbot command with the same name must not be dispatched on the
                // target: netcmd is for the server's own commands.
                find: () => { throw new Error('netcmd must not run a vbot command'); },
                runCommand: (bot, text) => (sent.push(`${bot.id}:${text}`), true)
            }
        });
        const alpha = makeBot('alpha');
        const beta = makeBot('beta');
        const replies = [];
        const ctx = {
            args: ['beta', 'gamemode', 'creative', 'Steve'],
            argString: 'beta gamemode creative Steve',
            bots: new Map([['alpha', alpha], ['beta', beta]]),
            bot: alpha,
            username: 'Steve',
            level: 2,
            levelName: 'admin',
            prefix: 'v:',
            store: {},
            permissions: {},
            config: {},
            logger,
            reply: text => replies.push(String(text))
        };

        await netcmd.execute(ctx);
        assert.deepStrictEqual(sent, ['beta:gamemode creative Steve'], 'the command reaches the target core');
        assert.match(replies.at(-1), /Sent \/gamemode creative Steve to beta/);

        sent.length = 0;
        ctx.args = ['all', '/say', 'hi'];
        await netcmd.execute(ctx);
        assert.deepStrictEqual(sent.sort(), ['alpha:say hi', 'beta:say hi'], 'all reaches every server');
        assert.match(replies.at(-1), /all 2 server/);

        ctx.args = ['nope', 'say hi'];
        await netcmd.execute(ctx);
        assert.match(replies.at(-1), /No server "nope"/);

        // A bot that is not connected is named, not counted as sent.
        sent.length = 0;
        beta.state = 'offline';
        ctx.args = ['all', 'say hi'];
        await netcmd.execute(ctx);
        assert.deepStrictEqual(sent, ['alpha:say hi']);
        assert.match(replies.at(-1), /Skipped: beta/);
    });



    await check('sit and crawl send the pose commands and clean up', async () => {
        const sit = require('../src/commands/sit');
        const crawl = require('../src/commands/crawl');
        const sent = [];
        const replies = [];
        const uuid = '00000000-0000-0000-0000-0000000000aa';
        const ctx = {
            args: [],
            username: 'Alex',
            prefix: 'v\\',
            uuid,
            client: { version: '1.21.4' },
            bot: {
                client: { version: '1.21.4' },
                core: {
                    ready: true,
                    runTracked: async command => command.includes(' Pos')
                        ? 'Alex has the following entity data: [1.5d, 64.0d, -2.5d]'
                        : ''
                }
            },
            run: text => (sent.push(text), true),
            reply: text => replies.push(String(text))
        };

        await sit.execute(ctx);
        const seat = sent.find(command => command.startsWith('summon minecraft:interaction '));
        assert.ok(seat, 'sit summons an interaction entity');
        assert.match(seat, /summon minecraft:interaction 1\.5 64 -2\.5 \{Tags:\["vsit_alex"\],width:0\.0f,height:0\.0f,NoGravity:1b\}/);
        assert.ok(sent.some(command => command.includes('ride @p[nbt={UUID:uuid("' + uuid + '")}] mount @e[type=minecraft:interaction,limit=1,tag=vsit_alex]')),
            'the player rides the tagged interaction using the tellraw uuid selector');
        assert.ok(!sent.some(command => /\bexecute\b/.test(command)), 'sit never uses execute');

        sent.length = 0;
        ctx.args = ['stop'];
        await sit.execute(ctx);
        assert.ok(sent.includes('ride @p[nbt={UUID:uuid("' + uuid + '")}] dismount'), 'sit stop dismounts the player');
        assert.ok(sent.includes('kill @e[type=minecraft:interaction,tag=vsit_alex]'), 'sit stop removes the seat');

        sent.length = 0;
        ctx.args = [];
        await crawl.execute(ctx);
        assert.match(sent[0], /execute at Alex run setblock ~ ~1 ~ minecraft:barrier keep/);

        ctx.args = ['stop'];
        await crawl.execute(ctx);
        assert.match(
            sent[1],
            /if block ~ ~1 ~ minecraft:barrier run setblock ~ ~1 ~ minecraft:air/,
            'only a barrier is cleared, never a real block'
        );
    });

    await check('translate and wikipedia parse without touching the network', () => {
        const translate = require('../src/commands/translate');
        const wikipedia = require('../src/commands/wikipedia');

        assert.deepStrictEqual(
            translate.parseInvocation(['cs', 'hello', 'there']),
            { to: 'cs', text: 'hello there' }
        );
        assert.strictEqual(translate.parseInvocation(['cs']), null, 'text is required');
        assert.strictEqual(translate.parseInvocation(['not a language', 'hi']), null);

        assert.match(wikipedia.searchUrl('hello world'), /gsrsearch=hello%20world/);
        assert.deepStrictEqual(wikipedia.pageFrom({
            query: {
                pages: {
                    1: {
                        title: 'Hello',
                        extract: 'Hello   world',
                        fullurl: 'https://en.wikipedia.org/wiki/Hello'
                    }
                }
            }
        }), {
            title: 'Hello',
            extract: 'Hello world',
            url: 'https://en.wikipedia.org/wiki/Hello'
        });
        assert.strictEqual(wikipedia.pageFrom({}), null);
        assert.strictEqual(wikipedia.pageFrom({ query: { pages: { 1: { missing: '' } } } }), null);
    });

    await check('the ai keeps the rank with the asker and enables thinking', async () => {
        const { systemPrompt, FEW_SHOT } = require('../src/commands/ai');
        const prompt = systemPrompt({
            username: 'vojtav12',
            levelName: 'OWNER',
            level: 3,
            bot: { id: 'kaboom' }
        }, []);
        // The bug this guards: the model told everyone else it met that they
        // were the owner too.
        assert.match(prompt, /is a fact about vojtav12 alone/);
        assert.match(prompt, /Every other\s+player has an unknown rank/);
        // A public player is described plainly rather than handed a rank.
        const publicPrompt = systemPrompt({ username: 'hermitbotor', levelName: 'PUBLIC', level: 0 }, []);
        assert.match(publicPrompt, /hermitbotor has no special rank/);
        assert.ok(!/hermitbotor's rank is PUBLIC/.test(publicPrompt));
        assert.ok(!/Their rank is/.test(prompt), 'the rank is not left open to whoever is talked about');
        assert.strictEqual(FEW_SHOT.length, 14, 'seven example turns');
        assert.deepStrictEqual(FEW_SHOT[0], { role: 'user', content: 'hey' });

        const { AIClient } = require('../src/ai');
        const bodies = [];
        const realFetch = global.fetch;
        try {
            global.fetch = async (url, options) => {
                bodies.push(JSON.parse(options.body));
                return new Response(JSON.stringify({
                    choices: [{ message: { role: 'assistant', content: 'yo' } }]
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            };
            const client = new AIClient({ config: { model: 'test/model' }, env: { NVIDIA_API_KEY: 'nvapi-test' } });
            assert.strictEqual(await client.ask({ system: 'sys', question: 'hey', examples: FEW_SHOT }), 'yo');
        } finally {
            global.fetch = realFetch;
        }

        assert.strictEqual(bodies[0].chat_template_kwargs.enable_thinking, true);
        assert.ok(bodies[0].max_tokens >= 1000, 'room for reasoning and the answer');
        const messages = bodies[0].messages;
        assert.strictEqual(messages[0].role, 'system');
        assert.strictEqual(messages.length, 1 + FEW_SHOT.length + 1, 'examples sit before the question');
        assert.strictEqual(messages[messages.length - 1].content, 'hey');
    });

    await check('the ai context is bigger, shared by all players, and has no config option', async () => {
        const { historyFor, remember } = require('../src/commands/ai');
        const config = loadConfig(examplePath);
        assert.ok(!('historyMessages' in config.ai), 'no historyMessages config option');

        // Two players on the same bot get the same conversation.
        const bot = { id: 'shared-history-check' };
        const alice = historyFor({ bot, username: 'alice' });
        const bob = historyFor({ bot, username: 'bob' });
        assert.strictEqual(alice.key, bob.key, 'the key does not depend on the player');
        remember(alice.key, 'hi', 'hello');
        assert.strictEqual(historyFor({ bot, username: 'bob' }).history.length, 2, 'bob sees what alice said');

        // 50 turns (100 messages) are kept, and ask() sends all of them even
        // when the old config key is still in the file.
        for (let i = 0; i < 60; i++) remember(alice.key, `q${i}`, `a${i}`);
        assert.strictEqual(historyFor({ bot, username: 'alice' }).history.length, 100);
        assert.strictEqual(alice.key, historyFor({ bot, username: 'alice' }).key);

        const { AIClient } = require('../src/ai');
        const bodies = [];
        const realFetch = global.fetch;
        try {
            global.fetch = async (url, options) => {
                bodies.push(JSON.parse(options.body));
                return new Response(JSON.stringify({
                    choices: [{ message: { role: 'assistant', content: 'yo' } }]
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            };
            const client = new AIClient({
                config: { model: 'test/model', historyMessages: 2 },
                env: { NVIDIA_API_KEY: 'nvapi-test' }
            });
            await client.ask({
                system: 'sys',
                question: 'now',
                history: historyFor({ bot, username: 'bob' }).history
            });
        } finally {
            global.fetch = realFetch;
        }
        assert.strictEqual(bodies[0].messages.length, 1 + 100 + 1, 'all 100 messages of shared history are sent');
    });

    await check('a tool call written as text still runs, and a cut-off reply is retried', async () => {
        const { AIClient, inlineCalls, stripReasoning } = require('../src/ai');
        const tools = [{
            type: 'function',
            function: {
                name: 'run_bot_command',
                description: 'run it',
                parameters: { type: 'object', properties: { command: { type: 'string' } } }
            }
        }];

        // The three shapes a model prints a call in when the server did not
        // turn it into tool_calls.
        const printed = inlineCalls('<tool_call>{"name": "run_bot_command", "arguments": {"command": "list"}}</tool_call>', tools);
        assert.strictEqual(printed.length, 1, 'a <tool_call> JSON body is a call');
        assert.strictEqual(printed[0].function.name, 'run_bot_command');
        assert.deepStrictEqual(JSON.parse(printed[0].function.arguments), { command: 'list' });

        const openAiShape = inlineCalls('{"function": {"name": "run_bot_command", "arguments": "{\\"command\\":\\"ping Steve\\"}"}}', tools);
        assert.strictEqual(openAiShape.length, 1, 'the OpenAI wrapper is understood');
        assert.deepStrictEqual(JSON.parse(openAiShape[0].function.arguments), { command: 'ping Steve' });

        const argPair = inlineCalls('run_bot_command<arg_key>command</arg_key><arg_value>list</arg_value>', tools);
        assert.deepStrictEqual(JSON.parse(argPair[0].function.arguments), { command: 'list' });

        // A tool the bot does not have is never invented into a call.
        assert.strictEqual(inlineCalls('{"name": "delete_everything", "arguments": {}}', tools).length, 0);

        // A server without a reasoning parser puts the trace in the answer.
        assert.strictEqual(stripReasoning('</think>the answer is 2'), 'the answer is 2');
        assert.strictEqual(stripReasoning('<thinking>half a thought</thinking>the answer is 2'), 'the answer is 2');

        const realFetch = global.fetch;
        const bodies = [];
        const ran = [];
        let round = 0;
        try {
            // First reply is cut off by max_tokens, which is what a thinking
            // trace that ate the budget looks like.
            global.fetch = async (url, options) => {
                bodies.push(JSON.parse(options.body));
                round += 1;
                const message = round === 1 ? { role: 'assistant', content: '' } : { role: 'assistant', content: 'done' };
                return new Response(
                    JSON.stringify({ choices: [{ message, finish_reason: round === 1 ? 'length' : 'stop' }] }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                );
            };
            const client = new AIClient({ config: { model: 'test/model' }, env: { NVIDIA_API_KEY: 'nvapi-test' } });
            assert.strictEqual(await client.ask({ system: 'sys', question: 'who is online', tools, runTool: async () => ({ ok: true }) }), 'done');

            assert.strictEqual(bodies.length, 2, 'a truncated reply is asked for once more');
            assert.strictEqual(bodies[0].chat_template_kwargs.force_nonempty_content, true, 'NIM needs this with tools and reasoning');
            assert.strictEqual(bodies[1].chat_template_kwargs.enable_thinking, false, 'the retry spends the budget on the answer');
            assert.ok(bodies[0].max_tokens >= 2000, 'room for the trace and the call');

            // Second question: the command arrives as text and must still run.
            round = 0;
            ran.length = 0;
            bodies.length = 0;
            global.fetch = async (url, options) => {
                bodies.push(JSON.parse(options.body));
                round += 1;
                const message = round === 1
                    ? { role: 'assistant', content: 'calling <tool_call>{"name":"run_bot_command","arguments":{"command":"list"}}</tool_call>' }
                    : { role: 'assistant', content: 'three people on' };
                return new Response(
                    JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                );
            };
            const answer = await client.ask({
                system: 'sys',
                question: 'who is online',
                tools,
                runTool: async (name, args) => { ran.push(`${name} ${args.command}`); return { ok: true, output: '3 players' }; }
            });
            assert.deepStrictEqual(ran, ['run_bot_command list'], 'the printed call ran the command');
            assert.strictEqual(answer, 'three people on');
            assert.strictEqual(bodies.length, 2, 'the result went back to the model');
            assert.ok(bodies[1].messages.some(message => message.role === 'tool'), 'the tool result is in the next request');
        } finally {
            global.fetch = realFetch;
        }
    });

    await check('the ai keeps command output private unless the player asked for it', async () => {
        const { runBotCommand, waitForChat, playerAskedForOutput } = require('../src/commands/ai');

        assert.strictEqual(playerAskedForOutput('show me who is online'), true);
        assert.strictEqual(playerAskedForOutput('what is the exact output of list'), true);
        assert.strictEqual(playerAskedForOutput('who is online'), false);
        assert.strictEqual(playerAskedForOutput('can you check the server for me'), false);

        const quiet = [];
        const registry = {
            find: () => ({ name: 'list', level: 0 }),
            dispatch: async options => { quiet.push(options.quiet); return true; }
        };
        const ctx = {
            bot: { id: 'kaboom', registry },
            config: { bot: { prefixes: ['v'] } },
            username: 'steve',
            level: 0,
            levelName: 'PUBLIC'
        };

        // The bug this guards: the model set visible:true on its own judgement
        // and the output went into chat uninvited.
        const hidden = await runBotCommand(ctx, 'list', true, false);
        assert.strictEqual(hidden.visible, false, 'not asked, so not shown');
        assert.match(hidden.note, /did not ask to see this output/);
        assert.deepStrictEqual(quiet, [true], 'the command ran quietly');

        const shown = await runBotCommand(ctx, 'list', true, true);
        assert.strictEqual(shown.visible, true, 'asked for, so shown');
        assert.deepStrictEqual(quiet, [true, false]);

        const own = await runBotCommand(ctx, 'list');
        assert.strictEqual(own.visible, false, 'private by default');
        assert.ok(!own.note, 'no lecture when the model kept it private itself');

        // Waiting is how "say it, then wait for the server" finishes.
        const { EventEmitter } = require('node:events');
        const bot = new EventEmitter();
        setTimeout(() => {
            bot.emit('chat', { line: 'alex: done, 3 blocks left', parsed: { username: 'alex', message: 'done, 3 blocks left' } });
        }, 10);
        const heard = await waitForChat({ bot }, { from: 'alex', match: '3 blocks' });
        assert.strictEqual(heard.ok, true, heard.error);
        assert.strictEqual(heard.from, 'alex');
        assert.match(heard.message, /3 blocks left/);

        // A wait nobody answers ends instead of hanging the bot.
        const missed = await waitForChat({ bot }, { match: 'never said', timeoutMs: 1000 });
        assert.strictEqual(missed.ok, false);
        assert.match(missed.error, /within 1s/);
    });

    await check('the model can say a line and call a tool in the same reply', async () => {
        const { AIClient } = require('../src/ai');
        const tools = [{
            type: 'function',
            function: { name: 'run_bot_command', description: 'd', parameters: { type: 'object', properties: {} } }
        }];
        const said = [];
        const ran = [];
        const realFetch = global.fetch;
        let round = 0;
        try {
            global.fetch = async () => {
                round += 1;
                const message = round === 1
                    ? {
                        role: 'assistant',
                        content: 'hang on, checking',
                        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run_bot_command', arguments: '{"command":"list"}' } }]
                    }
                    : { role: 'assistant', content: 'three people on' };
                return new Response(
                    JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                );
            };
            const client = new AIClient({ config: { model: 'test/model' }, env: { NVIDIA_API_KEY: 'nvapi-test' } });
            const answer = await client.ask({
                system: 'sys',
                question: 'who is online',
                tools,
                onText: text => { said.push(text); },
                runTool: async (name, args) => { ran.push(`${name}:${args.command}`); return { ok: true }; }
            });
            assert.deepStrictEqual(said, ['hang on, checking'], 'the line before the call reaches the player');
            assert.deepStrictEqual(ran, ['run_bot_command:list']);
            assert.strictEqual(answer, 'three people on');
        } finally {
            global.fetch = realFetch;
        }
    });

    await check('the ai can run a server command through the core, and read every command schema', async () => {
        const { runServerCommand, commandHelp, systemPrompt } = require('../src/commands/ai');

        const ran = [];
        const core = {
            ready: true,
            run: text => { ran.push(text); return { x: 1, y: 2, z: 3 }; },
            runTracked: async text => { ran.push(`tracked:${text}`); return 'Set the time to Day, 1000' ; }
        };
        const registry = { find: name => (name === 'core' ? { name: 'core', level: 0 } : null) };
        const ctx = { bot: { core, registry }, level: 0, levelName: 'PUBLIC' };

        // The leading slash is the server's, not the model's, and the core gets
        // the command with or without it.
        const sent = await runServerCommand(ctx, '/time set day');
        assert.strictEqual(sent.ok, true, sent.error);
        assert.deepStrictEqual(ran, ['time set day'], 'it went out through a core block');

        const tracked = await runServerCommand(ctx, 'gamemode creative Steve', true);
        assert.strictEqual(tracked.ok, true, tracked.error);
        assert.match(tracked.output, /Day, 1000/, 'waiting reads what the block printed');

        const closed = await runServerCommand(ctx, '', false);
        assert.strictEqual(closed.ok, false);

        // The same reach `core` and `cb` give, no more: a higher rank there is
        // a higher rank here.
        const guarded = await runServerCommand({
            ...ctx,
            bot: { ...ctx.bot, registry: { find: () => ({ name: 'core', level: 3 }) } }
        }, 'stop');
        assert.strictEqual(guarded.ok, false);
        assert.match(guarded.error, /needs owner/i);

        const unplaced = await runServerCommand({ ...ctx, bot: { core: { ready: false }, registry } }, 'say hi');
        assert.strictEqual(unplaced.ok, false);
        assert.match(unplaced.error, /not in place/);

        // The catalog: usage, aliases, rank, arguments read out of the usage, and
        // the notes `help` keeps for hover - none of which players see.
        const entries = [
            {
                name: 'kick',
                aliases: ['k'],
                usage: 'kick <player> [--method chat|title]',
                description: 'Kick a player',
                level: 1,
                hover: 'methods:\nchat: spams chat',
                ai: 'the player must be online'
            },
            { name: 'list', aliases: [], usage: 'list', description: 'List players', level: 0, hover: null, ai: null }
        ];
        const helpCtx = { bot: { registry: { listFor: () => entries } }, level: 0, levelName: 'PUBLIC' };

        const byAlias = commandHelp(helpCtx, 'k');
        assert.strictEqual(byAlias.ok, true, byAlias.error);
        assert.strictEqual(byAlias.commands[0].name, 'kick');
        assert.strictEqual(byAlias.commands[0].usage, 'kick <player> [--method chat|title]');
        assert.deepStrictEqual(byAlias.commands[0].aliases, ['k']);
        assert.match(byAlias.commands[0].notes, /spams chat/);
        assert.strictEqual(byAlias.commands[0].ai, 'the player must be online');
        assert.strictEqual(byAlias.commands[0].args[0].name, 'player');
        assert.strictEqual(byAlias.commands[0].args[0].required, true);

        const every = commandHelp(helpCtx);
        assert.strictEqual(every.commands.length, 2, 'no command left out');
        assert.deepStrictEqual(commandHelp(helpCtx, 'nope').ok, false);

        // The prompt names both new tools and the rank of each command.
        const prompt = systemPrompt(helpCtx, entries);
        assert.match(prompt, /run_server_command runs any raw Minecraft command/);
        assert.match(prompt, /bot_command_help/);
        assert.match(prompt, /kick <player> \[--method chat\|title\] \(also k\) \[trusted\]/i);
    });

    await check('the ai lookups parse the wiki, web search and sandbox offline', async () => {
        const tools = require('../src/ai-tools');

        assert.strictEqual(tools.wikitextToText("'''Bold''' [[Page|shown]] {{tpl}}\n== Head =="), 'Bold shown \nHead');
        assert.strictEqual(tools.htmlToText('<p>one</p><p>two &amp; <b>three</b></p>'), 'one\n two & three');

        // Only the public web is fetched, never the machine the bot runs on.
        assert.throws(() => tools.checkedUrl('http://127.0.0.1/'), /private/);
        assert.throws(() => tools.checkedUrl('http://192.168.1.5/'), /private/);
        assert.throws(() => tools.checkedUrl('file:///etc/passwd'), /http/);
        assert.strictEqual(tools.checkedUrl('https://kaboom.wiki/wiki/Kaboom_Wiki').hostname, 'kaboom.wiki');

        const realFetch = global.fetch;
        try {
            global.fetch = async () => new Response(
                '<rss><channel><item><title>A &amp; B</title><link>https://example.com/a</link>' +
                '<description>x <b>y</b></description></item></channel></rss>',
                { status: 200, headers: { 'content-type': 'application/xml' } }
            );
            assert.deepStrictEqual(await tools.webSearch('anything'), {
                ok: true,
                query: 'anything',
                results: [{ title: 'A & B', url: 'https://example.com/a', snippet: 'x y' }]
            });
        } finally {
            global.fetch = realFetch;
        }

        const ran = await tools.runCode({ code: '[1,2,3].map(n => n * 2).join(",")' });
        assert.strictEqual(ran.ok, true, ran.error);
        assert.strictEqual(ran.result, '2,4,6');
    });

    await check('translate waits out a rate limit and asks again', async () => {
        const { requestTranslation, retryDelayMs } = require('../src/commands/translate');
        const realFetch = global.fetch;
        const waits = [];
        let calls = 0;
        try {
            global.fetch = async () => {
                calls += 1;
                if (calls === 1) {
                    return new Response('rate limited', {
                        status: 429,
                        headers: { 'retry-after': '2' }
                    });
                }
                return new Response(JSON.stringify([[['ahoj', 'hello']]]), {
                    status: 200,
                    headers: { 'content-type': 'application/json' }
                });
            };

            const data = await requestTranslation('https://example.test/translate', {
                sleep: ms => { waits.push(ms); }
            });
            assert.deepStrictEqual(waits, [2000], 'the Retry-After delay is honoured');
            assert.strictEqual(calls, 2, 'the rate limit is retried once');
            assert.strictEqual(data[0][0][0], 'ahoj', 'the retried answer is returned');
        } finally {
            global.fetch = realFetch;
        }

        // Without a Retry-After hint the wait grows, but never past the cap.
        assert.strictEqual(retryDelayMs({ retryAfterMs: 0 }, 0), 1000);
        assert.strictEqual(retryDelayMs({ retryAfterMs: 0 }, 1), 3000);
        assert.strictEqual(retryDelayMs({ retryAfterMs: 60000 }, 0), 10000);
    });

    await check('a punished player keeps a full screen title saying why', async () => {
        const { Filter } = require('../src/filter');
        const { Whitelist } = require('../src/whitelist');
        const sent = [];
        const player = { name: 'steve', uuid: 'uuid-steve', ip: '10.0.0.9' };
        const bot = {
            id: 'title-test',
            server: { username: 'vbot' },
            online: new Map([['steve', player]]),
            position: { x: 0, y: 64, z: 0 },
            core: { volume: 27, run: command => (sent.push(String(command)), { x: 0, y: 64, z: 0 }) },
            store: { ipsFor: () => [] }
        };
        const filter = new Filter({ bot, storePath: 'unused.json', logger });
        filter.getServerData = () => ({
            enabled: true,
            players: ['steve'],
            uuids: [],
            ips: [],
            regex: null,
            mutes: [],
            reasons: { steve: 'spam bots' }
        });
        assert.strictEqual(filter.reasonFor(player), 'spam bots', 'the reason stored for the name');
        assert.strictEqual(filter.reasonFor({ name: 'nobody' }), 'filtered', 'and a default for the rest');
        assert.strictEqual(filter.punish(player), true);

        assert.ok(sent.includes('title steve times 0 2147483647 0'), 'a stay as long as ticks go');
        assert.ok(sent.includes('title steve title {"text":"filtered"}'), 'the title');
        assert.ok(sent.includes('title steve subtitle {"text":"reason: spam bots"}'), 'the reason under it');
        assert.ok(sent.includes('mute steve spam bots'), 'and the mute carries the reason');

        // Off the filter: the title is taken down again.
        filter.shouldFilter = () => false;
        await new Promise(resolve => setTimeout(resolve, 160));
        filter.destroy();
        assert.ok(sent.includes('title steve clear'), 'cleared when the punishment ends');
        assert.ok(sent.includes('title steve reset'));

        // The whitelist has its own title, without a reason.
        const wSent = [];
        const wBot = { ...bot, core: { volume: 27, run: command => (wSent.push(String(command)), { x: 0, y: 64, z: 0 }) } };
        const whitelist = new Whitelist({ bot: wBot, storePath: 'unused.json', logger });
        whitelist.getServerData = () => ({ enabled: true, servercrash: true, players: [], uuids: [], ips: [] });
        whitelist.punish(player);
        whitelist.destroy();
        assert.ok(wSent.some(command => command.startsWith('title steve title {"text":"phantomSLAY"')),
            'the whitelist title is the servercrash method title');
        assert.strictEqual(wSent.some(command => command.includes('whitelist enabled')), false,
            'the old whitelist title is gone');
        assert.strictEqual(wSent.some(command => command.includes('reason:')), false,
            'no reason to give');
    });

    await check('refill spam refills through the blocks and stops itself', async () => {
        const sent = [];
        const writes = [];
        const spamBot = {
            position: { x: 35, y: 70, z: -3 },
            chat: command => sent.push(command),
            write: (name, payload) => writes.push(payload),
            log: logger
        };
        const core = new Core({
            bot: spamBot,
            config: { enabled: true, area: { size: 9, y: 64, dynamic: false }, refill: { enabled: true, spamMs: 40 } },
            logger
        });
        assert.strictEqual(core.reset(), true);
        writes.length = 0;
        sent.length = 0;

        assert.strictEqual(core.startSpam({ durationMs: 150 }), true);
        assert.strictEqual(core.startSpam({ durationMs: 150 }), false, 'one burst at a time');
        assert.strictEqual(core.spamStatus().running, true);

        await new Promise(resolve => setTimeout(resolve, 260));
        const status = core.spamStatus();
        core.destroy();

        assert.strictEqual(status.running, false, 'the burst ends by itself');
        assert.ok(writes.length >= 2, `expected a few fills, got ${writes.length}`);
        assert.ok(
            writes.every(write => write.command.startsWith('fill ')),
            'every write is the fill'
        );
        assert.deepStrictEqual(sent, [], 'spam never goes through chat');
    });

    const refillCommandCheck = async () => {
        const spam = { started: null, running: false, intervalMs: 1 };
        const botCore = {
            startSpam: options => {
                if (spam.running) return false;
                spam.started = options;
                spam.running = true;
                return true;
            },
            stopSpam: () => {
                const was = spam.running;
                spam.running = false;
                return was;
            },
            spamStatus: () => (spam.running
                ? { running: true, intervalMs: 1, count: 3, leftMs: null }
                : { running: false, intervalMs: 1 })
        };
        const spamBot = { ...fakeBot, core: botCore };

        // On is a toggle: no duration, it keeps going until it is switched off.
        sent.length = 0;
        await registry.dispatch({ bot: spamBot, parsed: parseChatLine('<VojtaV12> v:refill on') });
        assert.strictEqual(spam.started.durationMs, undefined);
        assert.match(decodeReply(sent[0]), /Refilling every 1ms until .*refill off/);

        sent.length = 0;
        await registry.dispatch({ bot: spamBot, parsed: parseChatLine('<VojtaV12> v:refill status') });
        assert.strictEqual(decodeReply(sent[0]), 'Refilling every 1ms, 3 fill(s) so far, until stopped.');

        sent.length = 0;
        await registry.dispatch({ bot: spamBot, parsed: parseChatLine('<VojtaV12> v:refill off') });
        assert.strictEqual(spam.running, false);
        assert.strictEqual(decodeReply(sent[0]), 'Refilling stopped.');

        // Switched off twice is not an error, just nothing to stop.
        sent.length = 0;
        await registry.dispatch({ bot: spamBot, parsed: parseChatLine('<VojtaV12> v:refill off') });
        assert.strictEqual(decodeReply(sent[0]), 'Refilling was not running.');
    };
    await check('core blocks can be named from config', () => {
        const named = [];
        const fake = version => ({
            client: { version },
            position: { x: 0, y: 70, z: 0 },
            chat: command => named.push(command),
            write: () => true,
            log: logger
        });
        const nameConfig = {
            enabled: true,
            name: '{"text":"vbot","color":"green"}',
            area: { size: 9, y: 64 },
            // The item path is checked on its own; this is about the fill text.
            refill: { enabled: true, item: false }
        };

        // 1.21.5+ stores the name as an inline component, not a quoted JSON string.
        const modern = new Core({ bot: fake('1.21.5'), config: nameConfig, logger });
        modern.reset();
        assert.strictEqual(
            modern.fillCommand(),
            "fill 0 64 0 2 66 2 minecraft:repeating_command_block{CustomName:{text:'vbot',color:'green'}} replace"
        );
        assert.match(modern.status(), /name \{"text"/);

        const legacy = new Core({ bot: fake('1.20.4'), config: nameConfig, logger });
        legacy.reset();
        assert.strictEqual(
            legacy.fillCommand(),
            'fill 0 64 0 2 66 2 minecraft:repeating_command_block{CustomName:\'{"text":"vbot","color":"green"}\'} replace'
        );

        // Without a name the fill stays plain.
        const plainCore = new Core({
            bot: fake('1.21.5'),
            config: { enabled: true, area: { size: 9, y: 64 }, refill: { enabled: true, item: false } },
            logger
        });
        plainCore.reset();
        assert.strictEqual(plainCore.fillCommand(), 'fill 0 64 0 2 66 2 minecraft:repeating_command_block replace');
        assert.deepStrictEqual(named, [], 'fills never go out as chat');

        modern.destroy();
        legacy.destroy();
        plainCore.destroy();
    });

    await check('the mini core is one fill, size x size x size, above the bot', () => {
        const { MiniCore } = require('../src/minicore');
        const writes = [];
        const miniBot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true)
        };

        const mini = new MiniCore({ bot: miniBot, logger, config: { method: 'fill' } });
        assert.strictEqual(mini.side, 2, 'two on a side');
        assert.strictEqual(mini.count, 8, 'two by two by two, just enough to hold a refill');
        // One fill, over the bot's head: no item, no slot packet, no placement.
        assert.strictEqual(mini.fillCommand(), 'fill 9 66 -5 10 67 -4 repeating_command_block');
        assert.deepStrictEqual(writes, [], 'the cube is never a packet of its own');
        assert.strictEqual(mini.standing, false, 'nothing counts until the server shows a block');
        assert.strictEqual(mini.run('say hi'), null, 'nothing is written into a cube that is not there');

        // The side is the size, and a config that still asks for a number of
        // blocks gets the cube root of it.
        assert.strictEqual(new MiniCore({ bot: miniBot, logger, config: { miniSize: 5, method: 'fill' } }).count, 125);
        const legacy = new MiniCore({ bot: miniBot, logger, config: { itemCount: 64, method: 'fill' } });
        assert.strictEqual(legacy.side, 4, '64 blocks is a cube on a side of four');
        assert.strictEqual(new MiniCore({ bot: miniBot, logger, config: { miniSize: 99, method: 'fill' } }).side, 16,
            'a silly size is capped');

        mini.destroy();
    });

    await check('a mini core fill is confirmed by position when the state ids differ', () => {
        const { MiniCore } = require('../src/minicore');
        const miniBot = {
            client: { version: '26.1' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: () => true
        };
        const old = require('minecraft-data')('1.21.4').blocksByName.repeating_command_block.defaultState;
        const mini = new MiniCore({ bot: miniBot, logger, config: { method: 'fill' } });
        const box = mini.boxFor(mini.feet());

        assert.ok(mini.fillCommand(), 'the fill is out');
        assert.strictEqual(mini.needsFill(), true);
        // A 1.21.4 command block is 13534; on 26.1 that number names a birch
        // fence gate, so only the position can confirm the cube.
        for (const cell of box.cells) {
            assert.strictEqual(mini.noteBlockChange({ location: cell, type: old }), false);
        }
        assert.strictEqual(mini.cells().length, 8, 'every cell answered by position');
        assert.strictEqual(mini.standing, true);
        assert.strictEqual(mini.needsFill(), false, 'the cube needs no more filling');

        mini.destroy();
    });

    await check('a mini core cell counts only once the server shows a command block there', () => {
        const { MiniCore } = require('../src/minicore');
        const writes = [];
        const miniBot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true)
        };
        const CMD_STATE = require('minecraft-data')('1.21.4').blocksByName.command_block.defaultState;
        const mini = new MiniCore({ bot: miniBot, logger, config: { method: 'fill' } });

        mini.fillCommand();
        // Air says the fill did not land, and a floor says it landed somewhere
        // else: neither is the bot's block.
        assert.strictEqual(mini.noteBlockChange({ location: { x: 9, y: 66, z: -5 }, type: 0 }), false);
        assert.strictEqual(mini.standing, false);
        // The block update that comes with the fill is the answer.
        assert.strictEqual(mini.noteBlockChange({ location: { x: 9, y: 66, z: -5 }, type: CMD_STATE }), false);
        assert.strictEqual(mini.standing, true);
        assert.deepStrictEqual(mini.cells(), [{ x: 9, y: 66, z: -5 }]);

        // A block the server has not shown is never written into.
        const cell = mini.run('say hi');
        assert.deepStrictEqual(cell, { x: 9, y: 66, z: -5 });
        assert.strictEqual(writes.length, 1);
        assert.strictEqual(writes[0].name, 'update_command_block');
        assert.strictEqual(writes[0].payload.command, 'say hi');

        // A cube that the server never answers is asked for again later, not
        // filled over and over.
        const refused = new MiniCore({ bot: miniBot, logger, config: { method: 'fill' } });
        assert.ok(refused.fillCommand());
        assert.strictEqual(refused.fillCommand(), null, 'the fill is already out');
        refused.refused();
        assert.strictEqual(refused.fillCommand(), null, 'a cube that did not land is left alone');

        mini.destroy();
        refused.destroy();
    });

    await check('the mini core holds refills, one block at a time', () => {
        const { MiniCore } = require('../src/minicore');
        const writes = [];
        const miniBot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true)
        };
        const CMD_STATE = require('minecraft-data')('1.21.4').blocksByName.command_block.defaultState;
        const mini = new MiniCore({ bot: miniBot, logger, config: { method: 'fill' } });
        const box = mini.boxFor(mini.feet());

        // The fill lands in one go: every cell is shown at once.
        for (const cell of box.cells) mini.noteBlockChange({ location: cell, type: CMD_STATE });
        assert.strictEqual(mini.cells().length, 8, 'the whole cube stands');
        assert.strictEqual(mini.ready, 8);

        // One command per block, in turn: 8 commands take 8 different cells, and
        // not one of them is a placement.
        const used = new Set();
        for (let i = 0; i < 8; i++) {
            const cell = mini.run(`say ${i}`);
            assert.ok(cell, 'a block took the command');
            used.add(`${cell.x}:${cell.y}:${cell.z}`);
        }
        assert.strictEqual(used.size, 8, 'every block of the cube is used once');
        assert.strictEqual(writes.filter(write => write.name === 'block_place').length, 0,
            'nothing is placed by hand');

        // A block that is still running the command before is passed over.
        writes.length = 0;
        const before = mini.turn;
        mini.write(box.cells[before], 'say long');
        mini.slots.get(`${box.cells[before].x}:${box.cells[before].y}:${box.cells[before].z}`).busyUntil = Date.now() + 60000;
        const next = mini.run('say next');
        assert.notDeepStrictEqual(next, box.cells[before], 'a busy block is not overwritten');

        mini.destroy();
    });

    await check('a mini core block that goes is filled again, not written into', () => {
        const { MiniCore } = require('../src/minicore');
        const writes = [];
        const miniBot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true)
        };
        const CMD_STATE = require('minecraft-data')('1.21.4').blocksByName.command_block.defaultState;
        const mini = new MiniCore({ bot: miniBot, logger, config: { method: 'fill' } });
        const box = mini.boxFor(mini.feet());
        for (const cell of box.cells) mini.noteBlockChange({ location: cell, type: CMD_STATE });

        // Air at one of its cells: that block is gone, and the cube is filled again
        // instead of a command being written into nothing.
        const first = mini.cells()[0];
        assert.strictEqual(mini.noteBlockChange({ location: first, type: 0 }), true, 'the block is gone');
        assert.strictEqual(mini.cells().length, 7);
        assert.strictEqual(mini.fillCommand(), 'fill 9 66 -5 10 67 -4 repeating_command_block');

        // The refill for the hole has had its confirmation window: after that a
        // foreign block is damage again, not the fill arriving late.
        mini.flushedAt = 0;

        // A block replaced by something else is gone too.
        const second = mini.cells()[0];
        const floor = require('minecraft-data')('1.21.4').blocksByName.stone.defaultState;
        assert.strictEqual(mini.noteBlockChange({ location: second, type: floor }), true);
        assert.strictEqual(mini.cells().length, 6);

        // A bulk edit takes all of them with no block update at all.
        assert.strictEqual(mini.goneAll(), 6, 'the whole set is dropped');
        assert.strictEqual(mini.standing, false);

        // A bot that walks away leaves the cube behind and gets a new one.
        miniBot.position = { x: 10.7 + 200, y: 64, z: -3.2 };
        const moved = mini.fillCommand();
        assert.match(moved, /^fill /);
        assert.notStrictEqual(moved, 'fill 9 66 -5 10 67 -4 repeating_command_block');

        mini.destroy();
    });

    await check('the mini core is filled with its own name', () => {
        const { MiniCore } = require('../src/minicore');
        const name = '{"text":"mini core™","color":"green"}';
        const miniBot = {
            client: { version: '26.1' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: () => true
        };
        const named = new MiniCore({ bot: miniBot, logger, config: { name, method: 'fill' } });
        assert.strictEqual(named.fillCommand(),
            "fill 9 66 -5 10 67 -4 repeating_command_block{CustomName:{text:'mini core™',color:'green'}}");
        assert.strictEqual(named.name, name);

        // Before 1.21.5 the name is a JSON string, and it goes in quoted.
        const oldBot = { ...miniBot, client: { version: '1.21.4' } };
        const old = new MiniCore({ bot: oldBot, logger, config: { name, method: 'fill' } });
        assert.strictEqual(old.fillCommand(),
            `fill 9 66 -5 10 67 -4 repeating_command_block{CustomName:'${name}'}`);

        // A cube with no name is filled as the plain block.
        const plain = new MiniCore({ bot: miniBot, logger, config: { method: 'fill' } });
        assert.strictEqual(plain.fillCommand(), 'fill 9 66 -5 10 67 -4 repeating_command_block');

        named.destroy();
        old.destroy();
        plain.destroy();
    });

    await check('a mini core with a hole in it is filled again while the rest stands', () => {
        const writes = [];
        const miniBot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true),
            chat: () => true
        };
        const core = new Core({
            bot: miniBot,
            config: {
                enabled: true,
                area: { size: 9, y: 64 },
                minicore: { method: 'fill' },
                refill: { enabled: true, miniName: '{"text":"mini core™","color":"green"}' }
            },
            logger
        });
        // The area is beside the bot, so only the cube is under test here.
        core.origin = { x: 0, y: 64, z: 0 };
        core.bounds = { x: 8, y: 72, z: 8 };
        core.ready = true;
        core.everReady = true;
        core.graceUntil = 0;
        core.markAllAlive();

        const mini = core.fillItem;
        assert.strictEqual(mini.name, '{"text":"mini core™","color":"green"}', 'the name comes from the config');
        const CMD_STATE = require('minecraft-data')('1.21.4').blocksByName.command_block.defaultState;
        for (const cell of mini.current().cells) mini.noteBlockChange({ location: { ...cell }, type: CMD_STATE });
        assert.strictEqual(mini.standing, true);
        assert.strictEqual(mini.needsFill(), false, 'a whole cube needs nothing');

        // One block of the cube goes: the rest still stands, and the cube is filled
        // again anyway, instead of waiting for all of it to be gone.
        mini.gone(mini.cells()[0]);
        assert.strictEqual(mini.standing, true, 'the rest of the cube is still there');
        assert.strictEqual(mini.needsFill(), true, 'a cube with a hole is not whole');

        writes.length = 0;
        core.lastRefillAt = 0;
        assert.strictEqual(core.refill('test'), true);
        assert.ok(writes.some(write => write.name === 'update_command_block'
            && /^fill 9 66 -5 10 67 -4 .*mini core/.test(write.payload.command)),
        'the cube is filled again, with its name, from a block that still stands');
        assert.strictEqual(writes.filter(write => write.name === 'block_place').length, 0,
            'nothing is placed by hand');

        core.destroy();
    });

    await check('a worldedit that takes both cores refills the mini core as chat', () => {
        const writes = [];
        const chats = [];
        const bot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true),
            sendChat: command => (chats.push(command), true)
        };
        const core = new Core({
            bot,
            config: { enabled: true, area: { size: 9, y: 64 }, joinRtp: false, minicore: { method: 'fill' }, refill: { enabled: true, item: true, chatFallback: true } },
            logger
        });
        core.origin = { x: 0, y: 64, z: 0 };
        core.bounds = { x: 8, y: 72, z: 8 };
        core.ready = true;
        core.everReady = true;
        core.graceUntil = 0;
        core.markAllAlive();

        const mini = core.fillItem;
        const CMD_STATE = require('minecraft-data')('1.21.4').blocksByName.command_block.defaultState;
        for (const cell of mini.current().cells) mini.noteBlockChange({ location: { ...cell }, type: CMD_STATE });
        assert.strictEqual(mini.needsFill(), false, 'a whole cube needs nothing');

        // WorldEdit takes both cores and announces nothing, so the core still
        // believes its blocks stand: the fill is written into one of them and is
        // accepted by the write and lost by the world.
        mini.goneAll();
        core.lastRefillAt = 0;
        core.refilling = false;
        mini.flushedAt = 0;
        assert.strictEqual(core.refill('worldedit'), true);
        assert.ok(writes.some(write => /^fill 9 66 -5 10 67 -4 /.test(write.payload.command)),
            'the block route is tried first');
        assert.deepStrictEqual(chats, [], 'nothing is sent as chat yet');

        // That fill never answers, so the cube is asked for as chat instead of
        // being written off for the whole retry window.
        core.lastChatFillAt = 0;
        assert.strictEqual(core.miniFillLost(), true);
        assert.strictEqual(chats.length, 1, 'the mini core fill goes out as chat');
        assert.match(chats[0], /^\/fill 9 66 -5 10 67 -4 .*repeating_command_block/);
        assert.strictEqual(mini.usable, true, 'the cube is usable again at once');
        assert.strictEqual(mini.retryUntil, 0);
        assert.strictEqual(mini.needsFill(), true, 'and it is filled again until a cell answers');
        core.destroy();
    });

    await check('the core starts once the position is known, however often it is asked', () => {
        const fills = [];
        const startBot = {
            position: null,
            client: { version: '1.21.4' },
            write: () => true,
            sendChat: () => true,
            server: { username: 'vbot' }
        };
        const core = new Core({
            bot: startBot,
            config: {
                enabled: true,
                area: { size: 2, y: 64 },
                // No join teleport here: the start is what is under test.
                joinRtp: false,
                refill: { enabled: true }
            },
            logger
        });
        core.fillItem = {
            usable: true,
            run: (...commands) => (fills.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            destroy: () => {}
        };

        // No position yet: nothing is filled, and the core waits instead of
        // giving up for the rest of the session.
        core.onReady();
        assert.strictEqual(fills.length, 0, 'nothing is filled without a position');
        assert.strictEqual(core.started, false, 'the core has not started yet');

        // The position packet is what starts it, on a server that was slow.
        startBot.position = { x: 0.5, y: 64, z: 0.5 };
        core.onReady();
        assert.strictEqual(core.started, true, 'the position starts the core');
        assert.match(fills[0], /^fill 0 64 0 1 65 1 /);

        // A later position packet must not fill or teleport a second time.
        core.onReady();
        core.onReady();
        assert.strictEqual(fills.length, 1, 'a second start does nothing');
        core.destroy();
        assert.strictEqual(core.started, false, 'a reconnect starts over');
    });

    await check('selfcare leaves a gamemode the server never names alone', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');
        const sent = [];
        const careBot = new EventEmitter();
        careBot.server = { username: 'vbot' };
        careBot.client = { uuid: '00000000-0000-0000-0000-000000000002', entityId: 8, chat: () => {} };
        careBot.sendChat = command => (sent.push(command), true);
        careBot.core = { ready: true, run: command => (sent.push(command), 'cell') };

        const care = new SelfCare({
            bot: careBot,
            config: { commandSpy: false, vanish: false },
            logger
        });
        care.onReady();
        care.opLevel = 4;
        care.gamemode = null;

        for (let i = 0; i < 50; i += 1) care.tick();
        assert.strictEqual(sent.filter(command => command.includes('gamemode')).length, 0,
            'an unknown gamemode is never probed');
        care.destroy();
    });

    await check('selfcare asks for creative once when the server names another mode', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');
        const sent = [];
        const careBot = new EventEmitter();
        careBot.server = { username: 'vbot' };
        careBot.client = { uuid: '00000000-0000-0000-0000-000000000007', entityId: 13, chat: () => {} };
        careBot.sendChat = command => (sent.push(command), true);
        careBot.core = { ready: true, run: command => (sent.push(command), 'cell') };

        const care = new SelfCare({ bot: careBot, config: { commandSpy: false, vanish: false }, logger });
        care.onReady();
        care.noteGamemode('survival');
        assert.strictEqual(care.gamemode, 0, 'the named mode is read');

        for (let i = 0; i < 50; i += 1) care.tick();
        assert.strictEqual(sent.filter(command => command.includes('gamemode creative')).length, 1,
            'one ask for a mode the server actually reported');
        care.destroy();
    });

    await check('selfcare sends creative as a packet on 1.21.6+ and falls back to the command once', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');
        const { protocolForVersion, changeGamemodePacketId } = require('../src/minecraft/gamemode');

        // The packet exists from protocol 771, with id 0x04 up to 774 and 0x05
        // from 775; the client data the bot writes the name with agrees.
        assert.strictEqual(protocolForVersion('1.21.5'), 770);
        assert.strictEqual(protocolForVersion('1.21.6'), 771);
        assert.strictEqual(protocolForVersion('1.21.11'), 774);
        assert.strictEqual(protocolForVersion('26.1'), 775);
        assert.strictEqual(protocolForVersion('26.3'), 771, 'a newer name the data lacks is new enough');
        assert.strictEqual(changeGamemodePacketId(770), null);
        assert.strictEqual(changeGamemodePacketId(771), 0x04);
        assert.strictEqual(changeGamemodePacketId(774), 0x04);
        assert.strictEqual(changeGamemodePacketId(775), 0x05);
        assert.strictEqual(changeGamemodePacketId(777), 0x05);
        const packetId = version => {
            const types = require('minecraft-data')(version).protocol.play.toServer.types;
            const mappings = types.packet[1][0].type[1].mappings;
            return Object.keys(mappings).find(id => mappings[id] === 'change_gamemode');
        };
        assert.strictEqual(packetId('1.21.6'), '0x04');
        assert.strictEqual(packetId('1.21.11'), '0x04');
        assert.strictEqual(packetId('26.1'), '0x05');

        const warnings = [];
        const catchLogger = { debug() {}, info() {}, warn: text => warnings.push(text), error() {} };
        const makeBot = version => {
            const packets = [];
            const chat = [];
            const careBot = new EventEmitter();
            careBot.server = { username: 'vbot' };
            careBot.client = { uuid: '00000000-0000-0000-0000-000000000009', entityId: 15, version, chat: () => {} };
            careBot.sendChat = command => (chat.push(command), true);
            careBot.core = null;
            careBot.write = (name, payload) => (packets.push({ name, payload }), true);
            careBot.supportsPacket = name => Boolean(
                require('minecraft-data')(version)?.protocol?.play?.toServer?.types?.[`packet_${name}`]
            );
            return { careBot, packets, chat };
        };

        // Packet mode on 1.21.11: one change_gamemode packet, no chat line.
        const modern = makeBot('1.21.11');
        const care = new SelfCare({
            bot: modern.careBot,
            config: { commandSpy: false, vanish: false, gamemode: 'packet' },
            logger: catchLogger
        });
        care.onReady();
        care.opLevel = 4;
        care.noteGamemode('survival');
        assert.deepStrictEqual(modern.packets, [{ name: 'change_gamemode', payload: { mode: 1 } }]);
        assert.deepStrictEqual(modern.chat, [], 'no gamemode command is typed');
        care.destroy();

        // Packet mode on 26.1: still the packet, now under its 0x05 id.
        const newer = makeBot('26.1');
        const newerCare = new SelfCare({
            bot: newer.careBot,
            config: { commandSpy: false, vanish: false, gamemode: 'packet' },
            logger: catchLogger
        });
        newerCare.onReady();
        newerCare.opLevel = 4;
        newerCare.noteGamemode('survival');
        assert.deepStrictEqual(newer.packets, [{ name: 'change_gamemode', payload: { mode: 1 } }]);
        newerCare.destroy();

        // Command mode keeps the chat command on a new server.
        const commanded = makeBot('1.21.11');
        const commandCare = new SelfCare({
            bot: commanded.careBot,
            config: { commandSpy: false, vanish: false, gamemode: 'command' },
            logger: catchLogger
        });
        commandCare.onReady();
        commandCare.opLevel = 4;
        commandCare.noteGamemode('survival');
        assert.deepStrictEqual(commanded.chat, ['/gamemode creative']);
        assert.deepStrictEqual(commanded.packets, []);
        commandCare.destroy();

        // Old server: the command is used and the fallback is logged once.
        const old = makeBot('1.21.5');
        const oldCare = new SelfCare({
            bot: old.careBot,
            config: { commandSpy: false, vanish: false, gamemode: 'packet' },
            logger: catchLogger
        });
        oldCare.onReady();
        oldCare.opLevel = 4;
        const askAgain = () => {
            oldCare.gamemode = 0;
            oldCare.creativeRequested = false;
            oldCare.creativeTries = 0;
            oldCare.lastCreativeAt = 0;
            oldCare.ensureCreative({ immediate: true });
        };
        askAgain();
        askAgain();
        askAgain();
        assert.strictEqual(old.chat.filter(command => command === '/gamemode creative').length, 3,
            'the command is used each time');
        assert.deepStrictEqual(old.packets, []);
        assert.strictEqual(warnings.length, 1, 'the fallback is logged once');
        oldCare.destroy();

        // Packet cannot be sent: the command is used and the bot stays alive.
        const blocked = makeBot('1.21.11');
        blocked.careBot.write = undefined;
        const blockedCare = new SelfCare({
            bot: blocked.careBot,
            config: { commandSpy: false, vanish: false, gamemode: 'packet' },
            logger
        });
        blockedCare.onReady();
        blockedCare.opLevel = 4;
        blockedCare.gamemode = 0;
        blockedCare.ensureCreative({ immediate: true });
        assert.deepStrictEqual(blocked.chat, ['/gamemode creative']);
        blockedCare.destroy();

        // Config default is packet, and an unknown value is refused.
        assert.strictEqual(loadConfig(tmpConfig({})).selfCare.gamemode, 'packet');
        assert.strictEqual(loadConfig(tmpConfig({ selfCare: { gamemode: 'command' } })).selfCare.gamemode, 'command');
        assert.throws(() => loadConfig(tmpConfig({ selfCare: { gamemode: 'chat' } })), ConfigError);
    });

    await check('selfcare asks for op and creative once, not on every tick', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');
        const sent = [];
        const careBot = new EventEmitter();
        careBot.server = { username: 'vbot' };
        careBot.client = { uuid: '00000000-0000-0000-0000-000000000003', entityId: 9 };
        careBot.sendChat = command => (sent.push(command), true);
        careBot.core = null;

        const care = new SelfCare({ bot: careBot, config: { commandSpy: false, vanish: false, chatCommands: true }, logger });
        care.onReady();
        care.opLevel = 0;
        care.gamemode = null;

        for (let i = 0; i < 50; i += 1) care.tick();

        assert.strictEqual(sent.filter(command => command === '/op @s[type=player]').length, 1,
            'one op ask, not one per tick');
        assert.strictEqual(sent.filter(command => command === '/gamemode creative').length, 0,
            'creative waits for the op it asked for');
        care.destroy();
    });

    await check('selfcare stops asking after the retry budget runs out', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');
        const careBot = new EventEmitter();
        careBot.server = { username: 'vbot' };
        careBot.client = { uuid: '00000000-0000-0000-0000-000000000004', entityId: 10, chat: () => {} };
        const sent = [];
        careBot.sendChat = command => (sent.push(command), true);
        careBot.core = null;

        // No op and no answer: the op ask is capped.
        const care = new SelfCare({ bot: careBot, config: { commandSpy: false, vanish: false }, logger });
        care.onReady();
        care.opLevel = 0;
        care.gamemode = null;
        care.opTries = 8;
        for (let i = 0; i < 50; i += 1) care.tick();
        assert.strictEqual(sent.length, 0, 'a refused op ask is not repeated forever');
        assert.strictEqual(care.opGaveUp, true);
        care.destroy();

        // Op is there, the server says survival: the creative ask is capped.
        sent.length = 0;
        careBot.core = { ready: true, run: command => (sent.push(command), 'cell') };
        const second = new SelfCare({ bot: careBot, config: { commandSpy: false, vanish: false }, logger });
        second.onReady();
        second.gamemode = 0;
        second.creativeTries = 8;
        for (let i = 0; i < 50; i += 1) second.tick();
        assert.strictEqual(sent.filter(command => command.includes('gamemode creative')).length, 0,
            'a refused creative ask is not repeated forever');
        assert.strictEqual(second.creativeGaveUp, true);
        second.destroy();
    });

    await check('selfcare reads a standing core as op and a named gamemode from the tab list', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');
        const sent = [];
        const careBot = new EventEmitter();
        careBot.server = { username: 'vbot' };
        careBot.client = { uuid: '00000000-0000-0000-0000-000000000005', entityId: 11, chat: () => {} };
        careBot.sendChat = command => (sent.push(command), true);
        careBot.core = { ready: true, run: command => (sent.push(command), 'cell') };

        const care = new SelfCare({ bot: careBot, config: { commandSpy: false, vanish: false }, logger });
        care.onReady();

        // The server never sent an op level; a setblock landing is proof enough.
        care.askOp();
        assert.ok(!sent.includes('/op @s[type=player]'), 'no op ask while the core stands');

        care.noteGamemode('creative');
        assert.strictEqual(care.gamemode, 1, 'a named gamemode is read, not dropped');
        care.noteGamemode('survival');
        assert.strictEqual(care.gamemode, 0);
        assert.ok(sent.some(command => command === '/gamemode creative' || command === 'gamemode creative'),
            'and a real change to survival is answered once');
        care.destroy();
    });

    await check('selfcare uses chat for op and gamemode and the core for the rest', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');
        const chat = [];
        const core = [];
        const careBot = new EventEmitter();
        careBot.server = { username: 'vbot' };
        careBot.client = { uuid: '00000000-0000-0000-0000-000000000008', entityId: 14, chat: () => {} };
        careBot.sendChat = command => (chat.push(command), true);
        careBot.core = { ready: true, run: command => (core.push(command), { x: 0, y: 64, z: 0 }) };

        const care = new SelfCare({ bot: careBot, config: { commandSpy: false, vanish: true }, logger });
        care.onReady();
        care.opLevel = 4;
        care.deopped = false;

        // A deop takes the standing core's proof away: the re-op goes out as a
        // chat line, the way a player asks for it.
        care.onEntityStatus({ entityId: 14, entityStatus: 24 });
        assert.strictEqual(care.deopped, true, 'the deop is noted');
        assert.ok(chat.includes('/op @s[type=player]'), 'the re-op is a chat line');
        assert.deepStrictEqual(core, [], 'and never a core write');

        // A reported survival mode sends the gamemode as a chat line too.
        chat.length = 0;
        care.onEntityStatus({ entityId: 14, entityStatus: 28 });
        assert.strictEqual(care.hasOp(), true, 'the op is back');
        care.noteGamemode('survival');
        assert.ok(chat.some(command => command.includes('gamemode creative')),
            'the gamemode is a chat line');
        assert.deepStrictEqual(core, [], 'and not a core write');

        // The rest keeps using the core: vanish must not show in chat.
        chat.length = 0;
        core.length = 0;
        care.ensureVanish();
        assert.ok(core.some(command => command.startsWith('vanish vbot enable')));
        assert.deepStrictEqual(chat, [], 'vanish is not typed into chat');
        care.destroy();
    });

    await check('selfcare reads the creative flag from abilities and does not ask', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');
        const sent = [];
        const careBot = new EventEmitter();
        careBot.server = { username: 'vbot' };
        careBot.client = { uuid: '00000000-0000-0000-0000-000000000006', entityId: 12, chat: () => {} };
        careBot.sendChat = command => (sent.push(command), true);
        careBot.core = { ready: true, run: command => (sent.push(command), 'cell') };

        const care = new SelfCare({ bot: careBot, config: { commandSpy: false, vanish: false }, logger });

        // A join: the abilities packet lands before `ready`, so the mode has to
        // survive it instead of being wiped and asked for again.
        care.onAbilities({ flags: 13 });
        care.onReady();
        assert.strictEqual(care.gamemode, 1, 'the creative bit is the gamemode');
        for (let i = 0; i < 50; i += 1) care.tick();
        assert.strictEqual(sent.filter(command => command.includes('gamemode creative')).length, 0,
            'nothing is asked for a mode the server already gave');
        care.destroy();
    });

    await check('the bot core spy reads the commands of command blocks', async () => {
        const EventEmitter = require('node:events');
        const { BotCSpy, readCommand, readType, MAX_CELLS } = require('../src/botcspy');

        const client = new EventEmitter();
        const sent = [];
        const spyBot = {
            client,
            position: { x: 0.5, y: 64, z: 0.5 },
            write: (name, payload) => {
                sent.push(name);
                const nbt = payload.location.x === 0 && payload.location.z === 0
                    ? {
                        type: 'compound',
                        value: {
                            id: { type: 'string', value: 'minecraft:command_block' },
                            Command: { type: 'string', value: '/say hello' },
                            auto: { type: 'byte', value: 1 }
                        }
                    }
                    : null;
                setImmediate(() => client.emit('nbt_query_response', {
                    transactionId: payload.transactionId,
                    nbt
                }));
                return true;
            }
        };

        const spy = new BotCSpy({ bot: spyBot, logger });
        const result = await spy.scan({ from: { x: -1, y: 64, z: -1 }, to: { x: 1, y: 64, z: 1 } });

        assert.strictEqual(result.ok, true);
        assert.deepStrictEqual(result.from, { x: -1, y: 64, z: -1 }, 'the low corner');
        assert.deepStrictEqual(result.to, { x: 1, y: 64, z: 1 }, 'and the high one');
        assert.strictEqual(result.cells, 9, 'a 3x1x3 box');
        assert.strictEqual(result.answered, 9, 'every block is answered');
        assert.strictEqual(result.found.length, 1, 'the one command block is found');
        assert.strictEqual(result.found[0].command, 'say hello', 'the leading slash is dropped');
        assert.strictEqual(result.found[0].auto, true, 'an auto block is marked');
        assert.strictEqual(result.found[0].type, 'impulse', 'and its type is shown');
        assert.ok(sent.every(name => name === 'query_block_nbt'), 'only block queries go out');

        // Corners in either order are the same box, as in fill.
        const reversed = await spy.scan({ from: { x: 1, y: 64, z: 1 }, to: { x: -1, y: 64, z: -1 } });
        assert.strictEqual(reversed.cells, 9, 'the same box the other way round');
        assert.deepStrictEqual(reversed.from, { x: -1, y: 64, z: -1 });
        assert.deepStrictEqual(reversed.to, { x: 1, y: 64, z: 1 });

        // Without corners the box is a core-sized one around the bot.
        const box = spy.boxAt({ x: 10.9, y: 64.2, z: -3.7 });
        assert.deepStrictEqual(box.from, { x: 2, y: 62, z: -12 });
        assert.deepStrictEqual(box.to, { x: 18, y: 66, z: 4 });
        assert.strictEqual(spy.count(box), 17 * 5 * 17);

        // A box no core could fill is refused before a query goes out, and a
        // corner that is not a number is not walked as NaN.
        sent.length = 0;
        const huge = await spy.scan({ from: { x: 0, y: 0, z: 0 }, to: { x: 100, y: 100, z: 100 } });
        assert.strictEqual(huge.ok, false);
        assert.strictEqual(huge.reason, 'too-big');
        assert.ok(huge.cells > MAX_CELLS);
        assert.deepStrictEqual(sent, [], 'nothing is asked about a box that big');

        const nonsense = await spy.scan({ from: { x: 'a', y: 0, z: 0 }, to: { x: 1, y: 1, z: 1 } });
        assert.strictEqual(nonsense.reason, 'bad-box');

        // Plain, untyped NBT reads the same, and an empty command is not a core.
        assert.strictEqual(readCommand({ Command: ' op vbot', auto: 1 }), 'op vbot');
        assert.strictEqual(readCommand({ Command: '   ' }), null);
        assert.strictEqual(readCommand(null), null);

        // All three types carry the same Command; the type is only a label, and
        // each shape - impulse, repeating, chain - is read the same way.
        const shape = (id, extra = {}) => ({
            type: 'compound',
            value: {
                id: { type: 'string', value: id },
                Command: { type: 'string', value: '/say hi' },
                ...extra
            }
        });
        const repeating = shape('minecraft:repeating_command_block', {
            auto: { type: 'byte', value: 1 },
            powered: { type: 'byte', value: 0 }
        });
        const chain = shape('minecraft:chain_command_block', {
            auto: { type: 'byte', value: 1 },
            conditionMet: { type: 'byte', value: 0 },
            facing: { type: 'string', value: 'north' }
        });
        const impulse = shape('minecraft:command_block', {
            auto: { type: 'byte', value: 0 },
            powered: { type: 'byte', value: 0 }
        });
        assert.strictEqual(readCommand(repeating), 'say hi', 'a repeating block is read');
        assert.strictEqual(readCommand(chain), 'say hi', 'a chain block is read');
        assert.strictEqual(readCommand(impulse), 'say hi', 'an impulse block is read');
        assert.strictEqual(readType(repeating), 'repeating');
        assert.strictEqual(readType(chain), 'chain');
        assert.strictEqual(readType(impulse), 'impulse');
        assert.strictEqual(readType(shape('minecraft:command_block')), 'impulse');

        // An answer without an id is still told apart by its fields: only a chain
        // block carries `conditionMet`, and a block that runs itself repeats.
        assert.strictEqual(readType({
            type: 'compound',
            value: { Command: { type: 'string', value: '/say hi' }, conditionMet: { type: 'byte', value: 0 } }
        }), 'chain');
        assert.strictEqual(readType({
            type: 'compound',
            value: { Command: { type: 'string', value: '/say hi' }, auto: { type: 'byte', value: 1 } }
        }), 'repeating');
        assert.strictEqual(readType({
            type: 'compound',
            value: { Command: { type: 'string', value: '/say hi' } }
        }), null, 'a command with no id and no type field is left unlabelled');

        // Watch mode sweeps on its own, and stops when told to.
        let passes = 0;
        spy.watch({ from: { x: 0, y: 64, z: 0 }, to: { x: 0, y: 64, z: 0 }, everyMs: 1000, onScan: () => { passes += 1; } });
        await new Promise(resolve => setTimeout(resolve, 400));
        assert.ok(passes >= 1, 'watch mode sweeps by itself');
        assert.strictEqual(spy.watching, true);
        assert.strictEqual(spy.stop(), true);
        assert.strictEqual(spy.watching, false);
        spy.destroy();
    });

    await check('botcspy reports what it found, and says when nothing answered', async () => {
        const command = require('../src/commands/botcspy');
        assert.strictEqual(command.name, 'botcspy');
        assert.ok(command.aliases.includes('cspy'));

        const result = () => ({
            ok: true,
            cells: 9,
            answered: 9,
            misses: 0,
            from: { x: 0, y: 64, z: 0 },
            to: { x: 2, y: 64, z: 2 },
            found: [{
                command: 'say hello',
                cell: { x: 0, y: 64, z: 0 },
                cells: [{ x: 0, y: 64, z: 0 }],
                count: 1,
                auto: true
            }]
        });

        const replies = [];
        const ctx = {
            args: [],
            bot: {
                position: { x: 0.5, y: 64, z: 0.5 },
                cspy: { scan: async () => result() }
            },
            reply: parts => replies.push(parts),
            logger
        };
        await command.execute(ctx);
        const shown = JSON.stringify(replies[0]);
        assert.match(shown, /say hello/, 'the command is shown');
        assert.match(shown, /0 64 0/, 'with where it is');
        assert.match(shown, /auto/, 'and that it runs itself');

        // Two corners go to the sweep as they were given, like fill.
        let asked = null;
        await command.execute({
            ...ctx,
            args: ['10', '64', '-5', '20', '70', '5'],
            bot: { position: ctx.bot.position, cspy: { scan: async options => { asked = options; return result(); } } }
        });
        assert.deepStrictEqual(asked, { from: { x: 10, y: 64, z: -5 }, to: { x: 20, y: 70, z: 5 } });

        // ~ is an offset from the bot, as in fill.
        await command.execute({
            ...ctx,
            args: ['~', '~', '~', '~2', '~', '~2'],
            bot: {
                position: { x: 4.5, y: 64, z: -1.5 },
                cspy: { scan: async options => { asked = options; return result(); } }
            }
        });
        assert.deepStrictEqual(asked.from, { x: 4, y: 64, z: -2 });
        assert.deepStrictEqual(asked.to, { x: 6, y: 64, z: 0 });

        // Half a box, a box too big to walk, or a corner that is not a number is
        // answered instead of swept.
        const refused = [];
        const refuse = async args => {
            refused.length = 0;
            await command.execute({ ...ctx, args, reply: parts => refused.push(parts) });
            return JSON.stringify(refused[0]);
        };
        assert.match(await refuse(['10', '64', '-5']), /x1 y1 z1 x2 y2 z2/, 'six numbers, two corners');
        assert.match(await refuse(['0', '0', '0', '40000', '0', '0']), /keep it to 32768 or fewer/);
        assert.match(await refuse(['0', '0', '0', '1', 'x', '1']), /whole numbers/);

        // A server that answers nothing is said plainly: the bot needs op.
        const quietReplies = [];
        await command.execute({
            ...ctx,
            reply: parts => quietReplies.push(parts),
            bot: {
                cspy: {
                    scan: async () => ({ ok: true, cells: 9, answered: 0, misses: 9, from: { x: 0, y: 64, z: 0 }, to: { x: 2, y: 64, z: 2 }, found: [] })
                }
            }
        });
        assert.match(JSON.stringify(quietReplies[0]), /opped/, 'unanswered queries are a permission problem');
    });

    await check('a deop loop makes the filter guard leave and change the address', async () => {
        const EventEmitter = require('node:events');
        const { FilterGuard } = require('../src/filterguard');

        const steps = [];
        const guardBot = new EventEmitter();
        guardBot.client = { entityId: 5 };
        guardBot.destroyed = false;
        guardBot.registry = null;
        guardBot.stop = reason => steps.push(`stop:${reason}`);
        guardBot.start = () => steps.push('start');
        guardBot.rollUsername = () => steps.push('rename');

        const warp = {
            enabled: true,
            rotate: async () => {
                steps.push('rotate');
                return true;
            }
        };
        const guard = new FilterGuard({ bot: guardBot, config: { settleMs: 0 }, warp, logger });
        guard.onReady();

        const deop = () => guard.onEntityStatus({ entityId: 5, entityStatus: 24 });

        // Another player being deopped is not this bot's business.
        for (let i = 0; i < 60; i++) guard.onEntityStatus({ entityId: 99, entityStatus: 24 });
        assert.strictEqual(guard.deops.length, 0, 'only the bot itself counts');
        assert.strictEqual(guard.rotations, 0);

        // 39 deops in a minute is not a filter yet.
        for (let i = 0; i < 39; i++) {
            guard.opLevel = 4;
            deop();
        }
        assert.strictEqual(guard.deops.length, 39);
        assert.strictEqual(guard.rotations, 0, 'below the limit nothing happens');

        // The fortieth is: leave, change the address, come back.
        guard.opLevel = 4;
        deop();
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.strictEqual(guard.rotations, 1, 'one address change');
        assert.ok(steps.includes('rotate'), 'the address is changed');
        assert.ok(steps.some(step => step.startsWith('stop:')), 'the bot leaves the server first');
        assert.ok(steps.indexOf('rename') > steps.indexOf('rotate'), 'a new name goes with the new address');
        assert.ok(steps.indexOf('rename') < steps.indexOf('start'), 'and it is taken before the next join');
        assert.strictEqual(steps[steps.length - 1], 'start', 'and comes back on the new one');

        // Three changes are the most it gets; after that it stays in game.
        for (let round = 0; round < 5; round++) {
            for (let i = 0; i < 40; i++) {
                guard.opLevel = 4;
                deop();
            }
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert.strictEqual(guard.rotations, 3, 'no more than three address changes');
        assert.strictEqual(guard.staying, true, 'then it stays in game');

        // With WARP off there is no address to change: it stays straight away.
        const offBot = new EventEmitter();
        offBot.client = { entityId: 6 };
        offBot.stop = () => {};
        offBot.start = () => {};
        const offGuard = new FilterGuard({
            bot: offBot,
            config: { settleMs: 0 },
            warp: { enabled: false, rotate: async () => false },
            logger
        });
        offGuard.onReady();
        for (let i = 0; i < 40; i++) {
            offGuard.opLevel = 4;
            offGuard.onEntityStatus({ entityId: 6, entityStatus: 24 });
        }
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.strictEqual(offGuard.rotations, 0, 'no rotation without WARP');
        assert.strictEqual(offGuard.staying, true, 'it stays in game instead');
        guard.destroy();
        offGuard.destroy();
    });

    await check('a random username is rolled again when the address changes', () => {
        const { Bot } = require('../src/bot/bot');
        const roll = Bot.prototype.rollUsername;

        // `randomName: true` is an identity the server never learns for long.
        const random = { randomName: true, username: 'Abc123xy' };
        const renamed = roll.call({ server: random, log: logger });
        assert.match(renamed, /^[A-Za-z0-9]{8}$/, 'a fresh name, not the filtered one');
        assert.notStrictEqual(renamed, 'Abc123xy');
        assert.strictEqual(random.username, renamed, 'the bot joins with the new one');

        // A name from config is the bot's identity: op and permissions hang off
        // it, so it is left alone.
        const fixed = { randomName: false, username: 'SteveBot' };
        assert.strictEqual(roll.call({ server: fixed, log: logger }), null);
        assert.strictEqual(fixed.username, 'SteveBot');
    });

    await check('a random-name bot picks a fresh name on every connection attempt', async () => {
        const EventEmitter = require('node:events');
        const mc = require('minecraft-protocol');
        const onion = 'onionboomvvlc44qd3rfqyyeqj6wktvdl5xdvalmqph2rz3b3sopjsid.onion';
        const randomBot = new Bot({
            server: { id: 'reconnect-name', host: onion, port: 25565, username: null, randomName: true, auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        randomBot.tor = { enabled: true, country: '', attach: async () => true };
        randomBot.warp = { enabled: false };

        const original = mc.createClient;
        const seen = [];
        mc.createClient = options => {
            seen.push(options.username);
            return new EventEmitter();
        };
        try {
            await randomBot.open();
            const first = randomBot.server.username;
            assert.match(first, /^[A-Za-z0-9]{8}$/, 'the first connection gets a random name');

            // A reconnect is another connection attempt: another fresh name.
            await randomBot.open();
            const second = randomBot.server.username;
            assert.match(second, /^[A-Za-z0-9]{8}$/, 'the next connection gets a random name');
            assert.notStrictEqual(second, first, 'the reconnect name is fresh');
            assert.deepStrictEqual(seen, [first, second], 'each attempt hands its own name to the client');
        } finally {
            mc.createClient = original;
            randomBot.clearLoginWatchdog();
            randomBot.stop('selfcheck');
        }
    });

    await check('warp changes the address by re-registering and restarting its proxy', async () => {
        const { Warp } = require('../src/warp');

        const calls = [];
        let running = false;
        const warp = new Warp({
            config: { enabled: true, port: 25344 },
            logger,
            run: async (binary, args) => {
                calls.push([binary, ...args]);
                if (args[0] === 'start' || args[0] === 'restart') running = true;
                if (args[0] === 'stop') running = false;
                return { ok: true, stdout: running ? 'Proxy is running on 127.0.0.1:25344' : 'not running', stderr: '' };
            }
        });

        assert.strictEqual(await warp.rotate(), true);
        assert.deepStrictEqual(calls.map(call => call.slice(1)), [
            ['stop'],
            ['register', '--force'],
            ['restart', '--detach', '--no-update-check', '--port', '25344'],
            ['status']
        ], 'stop, a new account, then the proxy again on it');
        assert.ok(/warproxy$/.test(calls[0][0]), `the proxy client, not warp-cli: ${calls[0][0]}`);

        // A registration that fails means no new address, and the caller is told.
        const failing = new Warp({
            config: { enabled: true },
            logger,
            run: async (binary, args) => (args[0] === 'register'
                ? { ok: false, stdout: '', stderr: 'no network' }
                : { ok: true, stdout: 'Proxy is running', stderr: '' })
        });
        assert.strictEqual(await failing.rotate(), false);

        // Turned off, the client is never run at all.
        let touched = 0;
        const off = new Warp({
            config: { enabled: false },
            logger,
            run: async () => {
                touched += 1;
                return { ok: true, stdout: '', stderr: '' };
            }
        });
        assert.strictEqual(await off.rotate(), false);
        assert.strictEqual(touched, 0, 'nothing runs when WARP is off');
    });

    await check('a stopped warp proxy is not mistaken for a running one', async () => {
        const { Warp } = require('../src/warp');

        // `warproxy status` prints "Not running." on stdout and exits 1. Reading
        // that as an answer made ensure() believe the proxy was already up, so
        // WARP was never started and every connection quietly fell back to
        // direct.
        let running = false;
        let starts = 0;
        const warp = new Warp({
            config: { enabled: true },
            logger,
            run: async (binary, args) => {
                if (args[0] === 'start') {
                    starts += 1;
                    running = true;
                    return { ok: true, stdout: '', stderr: '' };
                }
                return running
                    ? { ok: true, stdout: 'Running (pid 1, detached) since now', stderr: '' }
                    : { ok: false, stdout: 'Not running.', stderr: '' };
            }
        });

        assert.strictEqual(await warp.available(), false, 'a stopped proxy is not available');
        assert.strictEqual(warp.lastStatus, 'Not running.');
        assert.strictEqual(await warp.ensure(), true, 'ensure starts it when it is stopped');
        assert.strictEqual(starts, 1, 'one start, then the status loop sees it up');
        assert.strictEqual(await warp.available(), true);
    });

    await check('warp starts with the configured engine and endpoint', async () => {
        const { Warp } = require('../src/warp');

        const calls = [];
        let running = false;
        const warp = new Warp({
            config: { enabled: true, engine: '/opt/sing-box', endpoint: '162.159.192.1' },
            logger,
            run: async (binary, args) => {
                calls.push(args);
                if (args[0] === 'start') {
                    running = true;
                    return { ok: true, stdout: '', stderr: '' };
                }
                return running
                    ? { ok: true, stdout: 'Running (pid 1, detached)', stderr: '' }
                    : { ok: false, stdout: 'Not running.', stderr: '' };
            }
        });

        assert.strictEqual(await warp.ensure(), true);
        const start = calls.find(args => args[0] === 'start');
        assert.ok(start, 'the proxy was started');
        assert.deepStrictEqual(
            start.slice(-4),
            ['--engine', '/opt/sing-box', '--endpoint', '162.159.192.1'],
            'the engine and endpoint flags are passed through'
        );
    });

    await check('platform: the Termux builds are recognised and their packages found', () => {
        const platform = require('../src/platform');
        const prefix = '/data/data/com.termux/files/usr';
        const installed = new Set([`${prefix}/bin/sing-box`, `${prefix}/share/tor/geoip`]);
        const exists = file => installed.has(String(file));

        const fdroid = platform.detect({
            env: { PREFIX: prefix, TERMUX_APP__VERSION_NAME: '0.118.3' },
            platform: 'linux',
            exists,
            readFile: () => null
        });
        assert.strictEqual(fdroid.termux, true);
        assert.strictEqual(fdroid.android, true);
        assert.strictEqual(fdroid.variant, 'maintained');
        assert.strictEqual(fdroid.prefix, prefix);
        assert.strictEqual(
            platform.singBoxPath(fdroid, exists),
            `${prefix}/bin/sing-box`,
            'the Termux sing-box package is the engine'
        );
        assert.deepStrictEqual(
            platform.torGeoipPaths(fdroid, exists),
            [`${prefix}/share/tor/geoip`],
            "tor's country data lives under $PREFIX here"
        );

        const play = platform.detect({
            env: { PREFIX: prefix, TERMUX_APP__VERSION_NAME: 'googleplay.2026.10.09' },
            platform: 'linux',
            exists,
            readFile: () => null
        });
        assert.strictEqual(play.variant, 'play', 'the Google Play fork says so in its version name');
        assert.strictEqual(play.termux, true, 'and is a Termux build all the same');

        // The old 0.101 app had no version export and kept its packages on
        // termux.net, which is the other way a Play install is recognised.
        assert.strictEqual(
            platform.variantOf({ PREFIX: prefix }, {
                prefix,
                readFile: () => 'deb https://termux.net/ stable main'
            }),
            'play'
        );

        const elsewhere = platform.detect({ env: {}, platform: 'linux', exists: () => false });
        assert.strictEqual(elsewhere.termux, false);
        assert.strictEqual(elsewhere.android, false);
        assert.strictEqual(elsewhere.prefix, null, 'no prefix is invented off Termux');
    });

    await check('platform: an old runtime is told what to install, not given a stack trace', () => {
        const platform = require('../src/platform');
        const info = { termux: true, android: true, variant: 'play', prefix: platform.TERMUX_PREFIX };

        const old = platform.runtimeCheck({ version: '20.11.0', info, sqlite: true });
        assert.strictEqual(old.ok, false);
        assert.match(old.message, /22\.5/, 'the version the store needs is named');
        assert.match(old.message, /pkg install nodejs/, 'and the Termux fix with it');

        const noSqlite = platform.runtimeCheck({ version: '24.0.0', info, sqlite: false });
        assert.strictEqual(noSqlite.ok, false);
        assert.match(noSqlite.message, /node:sqlite/);
        assert.match(noSqlite.message, /F-Droid/, 'the Play build is pointed at a working one');

        assert.strictEqual(platform.runtimeCheck({ version: '22.5.0', info: {}, sqlite: true }).ok, true);
    });

    await check('platform: WARP never downloads a glibc engine on Android', async () => {
        const { Warp } = require('../src/warp');
        let ran = 0;
        const warp = new Warp({
            config: { enabled: true },
            logger,
            platformInfo: { android: true, termux: true, prefix: '/nowhere', variant: 'maintained' },
            run: async (binary, args) => {
                ran += 1;
                return args[0] === 'status'
                    ? { ok: false, stdout: 'Not running.', stderr: '' }
                    : { ok: true, stdout: '', stderr: '' };
            }
        });
        assert.strictEqual(warp.engine, null, 'no sing-box package, no engine');
        assert.strictEqual(await warp.ensure(), false, 'the proxy is not started');
        assert.strictEqual(await warp.rotate(), false, 'and no account is registered for it');
        assert.strictEqual(ran, 1, 'one status check, and no start warproxy would answer by downloading an engine');
    });

    await check('a Termux npm script runs with node instead of its /usr/bin/env shebang', () => {
        const { nodeScript } = require('../src/warp');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-warproxy-'));
        const script = path.join(dir, 'warproxy.js');
        fs.writeFileSync(script, '#!/usr/bin/env node\n');

        assert.strictEqual(nodeScript(script), script, 'the entry point is handed to this node');
        assert.strictEqual(nodeScript('/usr/local/bin/other'), null, 'nothing else is rewritten');
        assert.strictEqual(nodeScript('warproxy'), null, 'a bare name is left to PATH');
    });

    await check('a socks5 tunnel carries the connection and the client uses it', async () => {
        const net = require('node:net');
        const EventEmitter = require('node:events');
        const { socksConnect } = require('../src/socks');
        const { Warp } = require('../src/warp');

        // Just enough SOCKS5: greet, take the CONNECT, then say hello down the
        // tunnel so the bytes have to come back through it.
        const seen = [];
        const proxy = net.createServer(socket => {
            socket.on('error', () => {});
            socket.once('data', greeting => {
                seen.push(['greeting', greeting[1]]);
                socket.write(Buffer.from([0x05, 0x00]));
                socket.once('data', request => {
                    const nameLength = request[4];
                    seen.push(['request', request.subarray(5, 5 + nameLength).toString(), request.readUInt16BE(5 + nameLength)]);
                    socket.write(Buffer.from([0x05, 0x00, 0x00, 0x03, 0x09, ...Buffer.from('127.0.0.1'), 0x1f, 0x90]));
                    setTimeout(() => socket.write(Buffer.from('hello from the tunnel')), 10);
                });
            });
        });
        await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
        const proxyPort = proxy.address().port;

        const socket = await socksConnect({
            proxyHost: '127.0.0.1',
            proxyPort,
            host: 'play.example.net',
            port: 25565,
            timeoutMs: 3000
        });
        socket.resume();
        const payload = await new Promise(resolve => socket.once('data', chunk => resolve(chunk.toString())));
        socket.destroy();

        assert.deepStrictEqual(seen[0], ['greeting', 0x01], 'no authentication offered');
        // The name goes to the proxy, so the lookup happens at the far end.
        assert.deepStrictEqual(seen[1], ['request', 'play.example.net', 25565], 'a socks5h connect');
        assert.strictEqual(payload, 'hello from the tunnel');

        // The client is handed that socket, and the connect event it waits for.
        // It starts ended, as minecraft-protocol's own client does until setSocket.
        const client = new EventEmitter();
        client.ended = true;
        client.setSocket = handed => { client.socket = handed; client.ended = false; };
        let connected = 0;
        client.on('connect', () => { connected += 1; });

        const warp = new Warp({
            config: { enabled: true, host: '127.0.0.1', port: proxyPort, timeoutMs: 3000 },
            logger,
            run: async (binary, args) => ({
                ok: true,
                stdout: args[0] === 'status' ? 'Proxy is running on 127.0.0.1:25344' : '',
                stderr: ''
            })
        });
        assert.strictEqual(await warp.attach(client, { host: 'play.example.net', port: 25565 }), true);
        // The event is replayed on the next tick: createClient only attaches the
        // protocol handlers after the connect callback returns, so emitting it
        // inside the callback lands on nobody and the handshake is never written.
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(connected, 1, 'the connect event the client waits for');
        assert.strictEqual(client.ended, false, 'a fresh client that is ended only until its socket is set still gets one');
        assert.ok(client.socket, 'a socket to the server');
        client.socket.destroy();

        // A client that really is gone takes no socket, and the one that was
        // opened for it is closed instead of left hanging on the tunnel.
        const unused = { destroyed: false, destroy() { this.destroyed = true; } };
        const gone = new EventEmitter();
        gone.ended = true;
        gone.socket = { destroyed: true };
        gone.setSocket = () => { throw new Error('a socket was handed to a client that was already gone'); };
        const guarding = new Warp({
            config: { enabled: true, host: '127.0.0.1', port: proxyPort, timeoutMs: 3000 },
            logger,
            run: async (binary, args) => ({
                ok: true,
                stdout: args[0] === 'status' ? 'Proxy is running on 127.0.0.1:25344' : '',
                stderr: ''
            }),
            connect: async () => unused
        });
        assert.strictEqual(await guarding.attach(gone, { host: 'play.example.net', port: 25565 }), false);
        assert.strictEqual(unused.destroyed, true, 'the socket opened for a gone client is closed');
        assert.strictEqual(gone.socket.destroyed, true, 'nothing else happened to it');

        // One that was ended while the tunnel was opening has no socket either.
        const aborted = new EventEmitter();
        aborted.ended = true;
        aborted.serializer = { writableEnded: true };
        aborted.setSocket = () => { throw new Error('a socket was handed to an ended client'); };
        assert.strictEqual(await guarding.attach(aborted, { host: 'play.example.net', port: 25565 }), false);

        proxy.close();
    });

    await check('a bot teleported into the end is brought back to the overworld', async () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');

        const sent = [];
        const lostBot = new EventEmitter();
        lostBot.server = { username: 'vbot' };
        lostBot.client = { uuid: '00000000-0000-0000-0000-000000000003', entityId: 9, chat: () => {} };
        lostBot.sendChat = command => (sent.push(command), true);
        lostBot.core = null;

        const care = new SelfCare({
            bot: lostBot,
            config: { creative: false, commandSpy: false, vanish: false, unmute: false, chatCommands: true },
            logger
        });
        care.onReady();
        // It stood here before the teleport; the end's coordinates are not this.
        care.notePosition({ x: 10.4, y: 64, z: -20.6 });
        care.noteDimension('minecraft:the_end');
        care.notePosition({ x: 0, y: 100, z: 0 });

        await new Promise(resolve => setTimeout(resolve, 1750));
        assert.ok(
            sent.includes('/execute in minecraft:overworld run tp vbot 10 64 -21'),
            `come back to where it last stood: ${JSON.stringify(sent)}`
        );

        // Once it is back, nothing more is asked for.
        sent.length = 0;
        care.noteDimension('minecraft:overworld');
        await new Promise(resolve => setTimeout(resolve, 1800));
        assert.strictEqual(sent.length, 0, 'nothing is sent from the overworld');
        care.destroy();
    });

    await check('selfcare asks to leave spawn with all three world commands in chat', () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');

        const sent = [];
        const coreUsed = [];
        const careBot = new EventEmitter();
        careBot.server = { username: 'vbot' };
        careBot.client = { uuid: '00000000-0000-0000-0000-000000000013', entityId: 19, chat: () => {} };
        careBot.sendChat = command => (sent.push(command), true);
        careBot.core = { ready: true, run: command => (coreUsed.push(command), null) };

        const care = new SelfCare({
            bot: careBot,
            config: { creative: false, commandSpy: false, vanish: false, unmute: false, chatCommands: true },
            logger
        });
        care.onReady();
        care.noteDimension('minecraft:spawn');

        assert.deepStrictEqual(sent, ['/world world', '/world minecraft:overworld', '/world 0'],
            'all three world commands go to chat, in order');
        assert.deepStrictEqual(coreUsed, [], 'no world command goes through the core');

        sent.length = 0;
        care.opLevel = 4;
        care.tick();
        assert.deepStrictEqual(sent, [], 'a tick on spawn does not send them again');
        assert.deepStrictEqual(coreUsed.filter(command => /^world\b/.test(command)), [],
            'no world command goes through the core on a later tick');
        care.destroy();
    });

    await check('item numbers come from the server registries', async () => {
        // A registry packet is a list; the position in it is the id.
        const registryBot = new Bot({
            server: { id: 'reg', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        assert.strictEqual(registryBot.noteRegistry({
            id: 'minecraft:item',
            entries: [{ key: 'minecraft:air' }, { key: 'minecraft:stone' }, { key: 'minecraft:command_block' }]
        }), true);
        assert.strictEqual(registryBot.registries.item.get('command_block'), 2);
        assert.strictEqual(registryBot.noteRegistry({
            id: 'minecraft:data_component_type',
            entries: [{ key: 'minecraft:custom_data' }, { key: 'minecraft:block_entity_data' }]
        }), true);
        assert.strictEqual(registryBot.registries.components.get('block_entity_data'), 1);
        assert.strictEqual(registryBot.noteRegistry({ id: 'minecraft:item', entries: [] }), false);
        registryBot.destroy();
    });

    await check('refills go through the bot\'s own command blocks, commands go into the area', async () => {
        const used = [];
        const sent = [];
        const writes = [];
        const core = new Core({
            bot: {
                position: { x: 0, y: 70, z: 0 },
                chat: command => sent.push(command),
                write: (name, payload) => (writes.push({ name, payload }), true),
                log: logger
            },
            config: { enabled: true, area: { size: 9, y: 64 }, refill: { enabled: true } },
            logger
        });
        core.reset();
        core.fillItem = {
            usable: true,
            run: (...commands) => (used.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            destroy: () => {}
        };

        // The very first build goes through the bot's blocks too: chat is never
        // the way a fill leaves the bot.
        assert.strictEqual(core.refill('damaged', { force: true }), true);
        assert.strictEqual(used.length, 1);
        assert.match(used[0], /^fill 0 64 0 2 66 2 /, 'the mini core carries the fill');
        assert.deepStrictEqual(sent, [], 'nothing goes out as chat');

        core.refill('damaged', { force: true });
        assert.strictEqual(used.length, 2);

        // A command is not run in the mini core: it is one write into a block of
        // the area that is already standing.
        const cell = core.run('say hi');
        assert.deepStrictEqual(cell, { x: 0, y: 64, z: 0 });
        assert.strictEqual(used.length, 2, 'the mini core is not handed the command');
        assert.strictEqual(writes.length, 1);
        assert.deepStrictEqual(writes[0], {
            name: 'update_command_block',
            payload: { location: { x: 0, y: 64, z: 0 }, command: 'say hi', mode: 1, flags: 0b101 }
        });
        assert.strictEqual(core.lastLocation, cell);
        core.destroy();
    });

    await check('the core rebuilds itself on an interval when nothing is left', async () => {
        const sent = [];
        const core = new Core({
            bot: {
                position: { x: 0, y: 70, z: 0 },
                chat: command => sent.push(command),
                write: () => true,
                log: logger
            },
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true, intervalMs: 25 } },
            logger
        });

        const fills = [];
        core.fillItem = {
            usable: true,
            run: (...commands) => (fills.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            destroy: () => {}
        };

        // A join rebuilds the core at once, through the bot's own blocks.
        core.onReady();
        assert.match(fills[0], /^fill 0 64 0 1 65 1 /);
        await new Promise(resolve => setTimeout(resolve, 450));
        assert.strictEqual(core.ready, true);

        // Nothing standing: the watchdog rebuilds it the same way, repeatedly.
        for (const key of core.blocks.keys()) core.blocks.set(key, false);
        fills.length = 0;
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.ok(fills.length >= 1, 'the watchdog should rebuild the core through its own blocks');
        assert.match(fills[0], /^fill 0 64 0 1 65 1 /);
        assert.deepStrictEqual(sent, [], 'nothing goes out as chat');

        core.destroy();
        const after = fills.length;
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.strictEqual(fills.length, after, 'destroy stops the watchdog');
    });

    await check('a join teleports before the core is filled', async () => {
        const handed = [];
        const writes = [];
        const joinBot = {
            position: { x: 0, y: 64, z: 0 },
            server: { username: 'vbot' },
            chat: () => true,
            write: (name, payload) => (writes.push({ name, payload }), true),
            log: logger
        };
        const core = new Core({
            bot: joinBot,
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true, intervalMs: 60_000 } },
            logger
        });
        core.fillItem = {
            usable: true,
            run: (...commands) => (handed.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            // The block of the cube that ends up running the teleport.
            cells: () => [{ x: 1, y: 63, z: 0 }],
            destroy: () => {}
        };

        core.onReady();

        // The teleport is the first command out and nothing is filled at spawn:
        // the bot is about to leave, and a core built here would be left behind.
        const tp = writes.find(write => write.payload?.command?.startsWith('tp vbot '));
        assert.ok(tp, 'the join teleports first');
        const target = /^tp vbot (-?\d+) (-?\d+) (-?\d+)$/.exec(tp.payload.command);
        assert.ok(target, tp.payload.command);
        assert.strictEqual(target[2], '100', 'the rtp height');
        assert.deepStrictEqual(handed.filter(text => text.startsWith('fill ')), [],
            'nothing is filled at spawn before the teleport');
        assert.strictEqual(core.joining, true);

        // The server answers the teleport: the core is filled where the bot
        // landed, and the blocks the join wrote at the old spot are cleared.
        joinBot.position = { x: Number(target[1]), y: 100, z: Number(target[3]) };
        await new Promise(resolve => setTimeout(resolve, 600));

        assert.strictEqual(core.joining, false);
        const fills = handed.filter(text => text.startsWith('fill '));
        assert.strictEqual(fills.length, 1, 'one fill, at the new spot');
        const x = Math.floor(Number(target[1]) / 2) * 2;
        const z = Math.floor(Number(target[3]) / 2) * 2;
        assert.strictEqual(fills[0],
            `fill ${x} 64 ${z} ${x + 1} 65 ${z + 1} minecraft:repeating_command_block replace`);
        assert.deepStrictEqual(core.origin, { x, y: 64, z });

        const commands = writes.map(write => write.payload?.command || '');
        const clearMini = commands.indexOf('setblock 1 63 0 minecraft:air');
        const clearCell = commands.indexOf('setblock 0 64 0 minecraft:air');
        assert.ok(clearMini >= 0, 'the mini core block at the old spot is cleared');
        assert.ok(clearCell >= 0, 'the core block that ran the teleport is cleared');
        assert.ok(clearMini < clearCell, 'the mini core is cleared before the cell it creates');

        core.destroy();
    });

    await check('a join fills at once when the teleport is turned off', () => {
        const handed = [];
        const bot = {
            position: { x: 0, y: 64, z: 0 },
            server: { username: 'vbot' },
            chat: () => true,
            write: () => true,
            log: logger
        };
        const core = new Core({
            bot,
            config: {
                enabled: true,
                area: { size: 2, y: 64 },
                joinRtp: false,
                refill: { enabled: true, intervalMs: 60_000 }
            },
            logger
        });
        core.fillItem = {
            usable: true,
            run: (...commands) => (handed.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            destroy: () => {}
        };

        core.onReady();

        assert.match(handed[0], /^fill 0 64 0 1 65 1 /, 'the core is filled straight away');
        assert.strictEqual(core.joining, false);
        assert.ok(!handed.some(text => text.includes('Command:"tp ')), 'nothing teleports');
        core.destroy();
    });

    await check('selfcare unmutes and keeps command spy on', async () => {
        const EventEmitter = require('node:events');
        const { SelfCare } = require('../src/selfcare');

        const sent = [];
        const bot = new EventEmitter();
        bot.server = { username: 'vbot' };
        bot.client = { uuid: '00000000-0000-0000-0000-000000000001', entityId: 7, chat: () => {} };
        bot.chat = command => (sent.push(command), true);
        bot.core = { ready: true, run: command => (sent.push(command), { x: 0, y: 64, z: 0 }) };

        const care = new SelfCare({ bot, config: {}, logger });
        care.onReady();

        // A mute is undone as soon as the server says it happened.
        care.onMessage({ line: 'You have been muted for 5 minutes' });
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.ok(
            sent.some(command => command.startsWith('mute 00000000-0000-0000-0000-000000000001')),
            'a mute should be lifted'
        );

        // Command spy is confirmed by its own message and then left alone.
        sent.length = 0;
        care.onMessage({ line: 'Successfully enabled commandspy' });
        assert.strictEqual(care.spyOn, true);
        care.tick();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.ok(!sent.some(command => command.startsWith('c ')), 'spy is not re-enabled when it is on');

        care.destroy();
    });

    await check('runTracked reads the block output back through an nbt query', async () => {
        const EventEmitter = require('node:events');
        const client = new EventEmitter();
        const writes = [];
        const coreBot = {
            client: { version: '1.21.4' },
            position: { x: 0, y: 70, z: 0 },
            chat: () => {},
            log: logger,
            write: (name, payload) => (writes.push({ name, payload }), true)
        };
        const core = new Core({
            bot: coreBot,
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true } },
            logger
        });
        core.reset();
        core.bindClient(client);

        const pending = core.runTracked('list', { delay: 5, timeout: 500 });
        await new Promise(resolve => setTimeout(resolve, 20));

        const query = writes.find(write => write.name === 'query_block_nbt');
        assert.ok(query, 'the tracked run asks for the block NBT');
        assert.deepStrictEqual(query.payload.location, core.lastLocation);

        // Typed NBT, the way 1.20.2+ delivers it.
        client.emit('nbt_query_response', {
            transactionId: query.payload.transactionId,
            nbt: {
                type: 'compound',
                value: {
                    Command: { type: 'string', value: 'list' },
                    LastOutput: {
                        type: 'compound',
                        value: { text: { type: 'string', value: 'There are 2 players online' } }
                    }
                }
            }
        });

        assert.strictEqual(await pending, 'There are 2 players online');

        // No answer at all resolves to null instead of hanging.
        const unanswered = core.runTracked('list', { delay: 5, timeout: 40 });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.strictEqual(await unanswered, null);

        core.destroy();
    });

    await check('core reads the fill result the server reports', () => {
        const core = new Core({
            bot: { position: { x: 0, y: 70, z: 0 }, chat: () => {}, write: () => true, log: logger },
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true } },
            logger
        });
        core.reset();

        // Servers send this as a translate key, so the raw text carries the count.
        assert.strictEqual(core.noteMessage('commands.fill.success8'), true);
        assert.strictEqual(core.lastFill.blocks, 8);
        assert.strictEqual(core.lastFill.ok, true);

        // The count is blocks changed: a core already in place changes few.
        assert.strictEqual(core.noteMessage('commands.fill.success1'), true);
        assert.strictEqual(core.lastFill.blocks, 1);
        assert.strictEqual(core.lastFill.ok, true, 'a small count is not a failure');

        // Nothing standing and nothing filled is a real failure.
        assert.strictEqual(core.noteMessage('commands.fill.failed'), true);
        assert.strictEqual(core.lastFill.ok, false);
        assert.strictEqual(core.fillFailures, 1);

        // Same message with blocks standing means the core was already full.
        core.markAllAlive();
        assert.strictEqual(core.noteMessage('commands.fill.failed'), true);
        assert.strictEqual(core.lastFill.ok, true, 'an unchanged core is already in place');
        assert.strictEqual(core.ready, true);
        assert.strictEqual(core.fillFailures, 0);

        assert.strictEqual(core.noteMessage('<Steve> hello'), false);
        core.destroy();
    });

    await check('core refill sends the fill as chat and nothing else', async () => {
        const sent = [];
        const writes = [];
        const coreBot = {
            position: { x: 0, y: 70, z: 0 },
            chat: command => sent.push(command),
            sendChat: command => (sent.push(command), true),
            write: (name, payload) => (writes.push({ name, payload }), true),
            log: logger
        };
        const core = new Core({
            bot: coreBot,
            config: { enabled: true, area: { size: 4, y: 64 }, refill: { enabled: true, chatFallback: true } },
            logger
        });
        core.reset();

        assert.strictEqual(core.refill('command', { chatOnly: true }), true);
        await new Promise(resolve => setTimeout(resolve, 50));

        const fills = sent.filter(line => line.startsWith('/fill ') || line.startsWith('fill '));
        assert.ok(fills.length >= 1, 'the area fill went out as a command line');
        assert.ok(fills.some(line => /^\/?fill 0 64 0 2 66 2 /.test(line)),
            `the main area is filled too: ${fills.join(' | ')}`);
        assert.deepStrictEqual(writes, [], 'no block write is used for a chat-only refill');
        core.destroy();
    });

    await check('core refills itself when a block is damaged', async () => {
        const sent = [];
        const coreBot = {
            position: { x: 0, y: 70, z: 0 },
            chat: command => sent.push(command),
            write: () => {},
            log: logger
        };
        const core = new Core({
            bot: coreBot,
            config: { enabled: true, area: { size: 4, y: 64 }, refill: { enabled: true } },
            logger
        });
        const fills = [];
        core.fillItem = {
            usable: true,
            run: (...commands) => (fills.push(...commands.flat()), { x: 0, y: 63, z: 0 }),
            destroy: () => {}
        };
        core.reset();
        core.refill('startup');
        await new Promise(resolve => setTimeout(resolve, 300));
        fills.length = 0;
        core.refilling = false;
        core.graceUntil = 0;
        core.lastRefillAt = 0;
        core.ready = true;
        core.markAllAlive();

        core.onBlockChange({ location: { x: 1, y: 64, z: 1 } });
        await new Promise(resolve => setTimeout(resolve, 400));
        assert.ok(fills.length >= 1, 'damage should trigger a refill');
        assert.match(fills[fills.length - 1], /^fill 0 64 0 2 66 2 /);
        assert.deepStrictEqual(sent, [], 'a refill never goes out as chat');
        core.destroy();
    });

    await check('an automatic refill reuses a surviving block, and nothing ever chats', async () => {
        const sent = [];
        const writes = [];
        const coreBot = {
            position: { x: 0, y: 70, z: 0 },
            chat: command => sent.push(command),
            write: (name, payload) => (writes.push({ name, payload }), true),
            log: logger
        };
        const core = new Core({
            bot: coreBot,
            // The mini core has its own checks: with it off, everything goes
            // through what is left of the main core.
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true, item: false } },
            logger
        });
        core.reset();
        core.markAllAlive();
        core.everReady = true;

        // One survivor left: the refill writes into it, quietly.
        for (const key of core.blocks.keys()) {
            if (key !== '1:65:1') core.blocks.set(key, false);
        }
        core.lastRefillAt = 0; // pretend the last refill is old enough
        core.refill('damaged');
        assert.deepStrictEqual(sent, [], 'a surviving block carries the fill');
        assert.strictEqual(writes.length, 1);
        assert.deepStrictEqual(writes[0].payload.location, { x: 1, y: 65, z: 1 });
        assert.match(writes[0].payload.command, /^fill 0 64 0 1 65 1 /);
        assert.strictEqual(writes[0].payload.mode, 1, 'the core blocks are repeating ones');

        // An explicit refill takes the same route: there is no chat path at all.
        await new Promise(resolve => setTimeout(resolve, 450));
        sent.length = 0;
        writes.length = 0;
        core.lastRefillAt = 0;
        core.refilling = false;
        core.refill('command', { force: true });
        assert.deepStrictEqual(sent, [], 'nothing is ever sent as chat');
        assert.strictEqual(writes.length, 1);
        assert.strictEqual(writes[0].name, 'update_command_block');
        assert.match(writes[0].payload.command, /^fill 0 64 0 1 65 1 /);
        core.destroy();
    });

    // --- commands -----------------------------------------------------------
    await check('database stores only identity and ranks', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-schema-'));
        const scratch = new Store(path.join(dir, 'vbot.sqlite')).open();
        const columns = table =>
            scratch.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);

        assert.deepStrictEqual(
            columns('players'),
            ['name_key', 'name', 'uuid', 'first_seen', 'last_seen', 'version', 'version_at']
        );
        assert.deepStrictEqual(columns('users'), ['name_key', 'name', 'uuid', 'level', 'granted_by', 'granted_at']);

        // Addresses are stored because /alts cannot work without them.
        assert.deepStrictEqual(
            columns('player_ips'),
            ['name_key', 'ip', 'uuid', 'first_seen', 'last_seen']
        );

        // Mail is offline messages, so it owns its own table.
        assert.deepStrictEqual(
            columns('mails'),
            ['id', 'to_key', 'from_name', 'text', 'sent_at', 'read_at']
        );

        const tables = scratch.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all()
            .map(row => row.name)
            .filter(name => !name.startsWith('sqlite_'));
        // The server a player was last seen on is its own table: one row per
        // player and server, so `find` and the alts hover can answer.
        assert.deepStrictEqual(
            columns('player_servers'),
            ['name_key', 'server_id', 'first_seen', 'last_seen']
        );

        // The address is kept per server, so `find` can say where a player was
        // seen from on each of them.
        assert.deepStrictEqual(
            columns('player_server_ips'),
            ['name_key', 'server_id', 'ip', 'uuid', 'first_seen', 'last_seen']
        );

        // The biggest payload a server took is kept per server and version, so a
        // repeat kick does not search for it again.
        assert.deepStrictEqual(
            columns('payload_sizes'),
            ['server_id', 'size_key', 'refs', 'updated_at']
        );
        scratch.setPayloadSize('chomens', 'chat_title:1.21.4', 250);
        assert.strictEqual(scratch.getPayloadSize('chomens', 'chat_title:1.21.4'), 250);
        scratch.setPayloadSize('chomens', 'chat_title:1.21.4', 300);
        assert.strictEqual(scratch.getPayloadSize('chomens', 'chat_title:1.21.4'), 300,
            'a newer measurement replaces the old one');
        assert.strictEqual(scratch.getPayloadSize('chomens', 'other'), 0);

        // Pastes are named notes, so the name is the row's identity.
        assert.deepStrictEqual(
            columns('pastes'),
            ['name_key', 'name', 'content', 'author', 'created_at', 'updated_at']
        );

        assert.deepStrictEqual(
            tables.sort(),
            ['mails', 'pastes', 'payload_sizes', 'player_ips', 'player_server_ips', 'player_servers', 'players', 'users'],
            `unexpected tables: ${tables}`
        );
        scratch.close();
    });

    await check('older databases lose the dropped column and table', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-migrate-'));
        const file = path.join(dir, 'vbot.sqlite');
        const { DatabaseSync } = require('node:sqlite');
        const old = new DatabaseSync(file);
        old.exec(`
            CREATE TABLE players (
                name_key TEXT PRIMARY KEY, name TEXT NOT NULL, uuid TEXT,
                first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
                messages INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
            INSERT INTO players VALUES ('steve', 'Steve', NULL, 111, 222, 42);
            INSERT INTO meta VALUES ('noise', 'drop me');
        `);
        old.close();

        const migrated = new Store(file).open();
        const columns = migrated.db.prepare('PRAGMA table_info(players)').all().map(row => row.name);
        assert.ok(!columns.includes('messages'), 'message counter should be gone');
        assert.ok(columns.includes('version'), 'the last known version column should be added');
        assert.ok(columns.includes('version_at'));
        const steve = migrated.getPlayer('Steve');
        assert.strictEqual(steve.first_seen, 111);
        assert.strictEqual(steve.last_seen, 222);
        const tables = migrated.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all()
            .map(row => row.name);
        assert.ok(!tables.includes('meta'), 'meta table should be dropped');
        migrated.close();
    });

    await check('a last known version is kept on the player row', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-version-'));
        const scratch = new Store(path.join(dir, 'vbot.sqlite')).open();

        const first = scratch.recordVersion('Steve', '26.3');
        assert.strictEqual(first.version, '26.3');
        assert.ok(first.version_at > 0, 'it carries when it was seen');

        scratch.recordVersion('Steve', '1.21.4');
        assert.strictEqual(scratch.getPlayer('Steve').version, '1.21.4', 'the newest replaces the last');
        scratch.close();
    });

    await check('mail is stored per player, read once and cleared', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-mail-'));
        const scratch = new Store(path.join(dir, 'vbot.sqlite')).open();
        const mail = require('../src/commands/mail');

        const replies = [];
        const ctxFor = (who, args) => ({
            args,
            prefix: 'v\\',
            username: who,
            store: scratch,
            resolveName: name => Promise.resolve(name),
            reply: value => (replies.push(value), value)
        });

        await mail.execute(ctxFor('Steve', ['send', 'Alex', 'meet at spawn']));
        assert.match(replies.at(-1), /Message sent to Alex/);
        assert.strictEqual(scratch.unreadMailCount('alex'), 1, 'the mailbox follows the name');
        assert.deepStrictEqual(scratch.mailsFor('Alex').map(entry => entry.text), ['meet at spawn']);

        await mail.execute(ctxFor('Alex', ['read']));
        assert.match(replies.at(-1), /Steve/);
        assert.match(replies.at(-1), /meet at spawn/);
        assert.strictEqual(scratch.unreadMailCount('Alex'), 0, 'reading marks the mail read');

        await mail.execute(ctxFor('Alex', ['list']));
        assert.match(replies.at(-1), /read \|/);

        await mail.execute(ctxFor('Alex', ['clear']));
        assert.match(replies.at(-1), /Cleared 1 read message/);
        assert.deepStrictEqual(scratch.mailsFor('Alex'), []);

        await mail.execute(ctxFor('Alex', []));
        assert.match(replies.at(-1), /No unread messages/);

        await mail.execute(ctxFor('Alex', ['bogus']));
        assert.match(replies.at(-1), /Usage: v\\mail/, 'an unknown subcommand prints usage instead of throwing');
        scratch.close();
    });

    await check('pastes replace by name and only the author may delete one', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-paste-'));
        const scratch = new Store(path.join(dir, 'vbot.sqlite')).open();
        const paste = require('../src/commands/paste');

        const replies = [];
        const ctxFor = (who, args, level = 1) => ({
            args,
            prefix: 'v\\',
            username: who,
            level,
            store: scratch,
            reply: value => (replies.push(value), value)
        });

        await paste.execute(ctxFor('Steve', ['shop', 'warp', 'shop']));
        assert.match(replies.at(-1), /Created shop/);
        assert.strictEqual(scratch.getPaste('shop').content, 'warp shop');

        await paste.execute(ctxFor('Steve', ['shop', 'warp', 'market']));
        assert.match(replies.at(-1), /Replaced shop/);
        assert.strictEqual(scratch.getPaste('shop').content, 'warp market', 'the name replaces the note');

        await paste.execute(ctxFor('Steve', []));
        assert.match(replies.at(-1), /shop/);
        await paste.execute(ctxFor('Alex', ['shop']));
        assert.match(replies.at(-1), /warp market/, 'anyone may read one');

        await paste.execute(ctxFor('Alex', ['shop', 'hijacked']));
        assert.match(replies.at(-1), /Replaced shop/, 'a trusted name may replace it');

        await paste.execute(ctxFor('Steve', ['del', 'shop'], 0));
        assert.match(replies.at(-1), /only an admin can delete/);
        await paste.execute(ctxFor('Alex', ['del', 'shop'], 2));
        assert.match(replies.at(-1), /Deleted shop/);
        assert.strictEqual(scratch.getPaste('shop'), null);

        await paste.execute(ctxFor('Alex', ['note', 'x'.repeat(401)]));
        assert.match(replies.at(-1), /under 400 characters/);

        await paste.execute(ctxFor('Alex', ['note', 'hello'], 0));
        assert.match(replies.at(-1), /trusted rank/);
        scratch.close();
    });

    await check('core answers with what the block printed', async () => {
        const coreCommand = require('../src/commands/core');
        const replies = [];
        const runs = [];
        const core = {
            ready: true,
            runTracked: async command => (runs.push(command), 'There are 2 of a max of 20 players online: Steve, Alex'),
            miniStatusParts: () => ['status'],
            statusParts: () => ['status']
        };
        const ctx = {
            args: ['list'],
            argString: 'list',
            prefix: 'v\\',
            level: 0,
            logger: { debug() {} },
            bot: { core },
            reply: value => (replies.push(value), value)
        };

        await coreCommand.execute(ctx);
        assert.deepStrictEqual(runs, ['list'], 'the command goes through the tracked path');
        assert.match(replies.at(-1), /Ran in a core block as public/);
        assert.match(replies.at(-1), /output: .*2 of a max of 20 players/);

        core.runTracked = async () => '';
        await coreCommand.execute(ctx);
        assert.match(replies.at(-1), /printed nothing/);

        // A block that never answers says so instead of pretending it printed.
        core.runTracked = async () => null;
        await coreCommand.execute(ctx);
        assert.match(replies.at(-1), /did not answer/);
    });

    await check('a join with mail waiting is told privately how much', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-mailnotice-'));
        const scratch = new Store(path.join(dir, 'vbot.sqlite')).open();
        scratch.sendMail('Steve', 'Alex', 'meet at spawn');
        scratch.sendMail('Steve', 'Alex', 'and bring a pickaxe');

        const { MailNotice } = require('../src/mailnotice');
        const sent = [];
        const fake = {
            config: { bot: { prefixes: ['\\', '\u00b0'] } },
            client: { version: '1.21.4' },
            state: 'ready',
            online: new Map([['alex', { name: 'Alex' }]]),
            chat: message => (sent.push(message), true)
        };
        const notice = new MailNotice({ bot: fake, store: scratch, config: { delayMs: 0, retryMs: 0 }, logger });
        assert.strictEqual(notice.prefix, '\\', 'the hint names the prefix the bot listens for');

        assert.strictEqual(notice.note('Alex'), true);
        await new Promise(resolve => setTimeout(resolve, 20));

        assert.strictEqual(sent.length, 1, 'one private line, never a broadcast');
        assert.match(sent[0], /^\/tellraw Alex /, 'only the joining player is told');
        const body = JSON.parse(/^\/tellraw Alex (.*)$/s.exec(sent[0])[1]);
        assert.match(body.text, /2 unread messages/);
        assert.match(body.text, /\\mail read/);
        assert.strictEqual(scratch.unreadMailCount('Alex'), 2, 'being told does not mark it read');

        // Nothing is waiting for Steve, so his join is silent.
        assert.strictEqual(notice.note('Steve'), true);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.strictEqual(sent.length, 1);

        // A reply the core refuses is retried, and one notice is never doubled.
        let refusals = 1;
        fake.chat = message => {
            if (refusals > 0) {
                refusals -= 1;
                return false;
            }
            sent.push(message);
            return true;
        };
        notice.note('Alex');
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.strictEqual(sent.length, 2, 'the retry gets the notice out');

        // They left before it could go out: nothing is carried over.
        fake.online.delete('alex');
        notice.note('Alex');
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.strictEqual(sent.length, 2);

        notice.destroy();
        assert.strictEqual(notice.pending.size, 0);
        scratch.close();
    });

    await check('only players arriving after the first tab list are greeted', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-primed-'));
        const scratch = new Store(path.join(dir, 'vbot.sqlite')).open();
        const primed = new Bot({
            server: { id: 'primed', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store: scratch,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        const greeted = [];
        primed.mailNotice.note = name => (greeted.push(name), true);

        primed.handlePlayerInfo({ entries: [{ uuid: offlineUuid('Alex'), name: 'Alex' }] });
        assert.deepStrictEqual(greeted, [], 'players already online are not joining');

        primed.handlePlayerInfo({ entries: [{ uuid: offlineUuid('Steve'), name: 'Steve' }] });
        assert.deepStrictEqual(greeted, ['Steve'], 'a new tab list entry is a join');

        primed.notePlayerList('Player_shit: Alex, Steve, Herobrine');
        assert.deepStrictEqual(greeted, ['Steve', 'Herobrine'], 'a vanished player joins through the scan');

        primed.destroy();
        scratch.close();
    });

    await check('pkgen loads and builds every jump when the core paces the writes', async () => {
        const pkgen = require('../src/commands/pkgen');
        const parkour = require('../src/parkour');
        assert.strictEqual(parkour.BLOCK, 'minecraft:blue_terracotta', 'the parkour block is a valid block id');

        const placed = [];
        const replies = [];
        let calls = 0;
        const core = {
            ready: true,
            refill: () => {},
            runTracked: async command => (command.includes('Rotation') ? '[90f, 0f]' : '[0d, 64d, 0d]')
        };
        const ctx = {
            args: ['6'],
            prefix: 'v\\',
            self: '@s',
            username: 'Alex',
            uuid: offlineUuid('Alex'),
            bot: {
                core,
                entities: { byUuid: () => ({ x: 0.5, y: 64, z: 0.5, yaw: 90 }) },
                uuidFor: offlineUuid
            },
            // The real core paces writes: every second write is refused here.
            run: command => {
                calls += 1;
                if (calls % 2 === 0) return false;
                placed.push(command);
                return true;
            },
            reply: text => replies.push(String(text)),
            help: () => {}
        };

        await pkgen.execute(ctx);
        const session = parkour.current(ctx);
        const setblocks = placed.filter(command => command.startsWith('setblock '));
        assert.strictEqual(setblocks.length, 7, 'the start block and all six jumps are placed');
        assert.match(replies[0], /Generated 6 parkour jumps/);

        parkour.stop(ctx);
        await session.flush();
    });

    await check('parkour tracks the player position at once and sounds on the landing tick', async () => {
        const { ParkourSession } = require('../src/parkour');
        const player = { x: 0.5, y: 64, z: 0.5, yaw: 90 };
        const commands = [];
        let reads = 0;
        const ctx = {
            bot: {
                core: {
                    ready: true,
                    runTracked: async () => (reads += 1, '')
                },
                entities: { byUuid: () => player }
            },
            self: '@s',
            username: 'Alex',
            uuid: offlineUuid('Alex'),
            run: command => (commands.push(command), true),
            reply: () => {}
        };
        const session = new ParkourSession(ctx, { mode: 'progressive', fixedDir: { x: 1, z: 0 } });
        for (let x = 0; x < 5; x++) session.place(x, 63, 0);
        session.startBlock = { x: 0, y: 63, z: 0 };
        session.checkpoint = { x: 0, y: 63, z: 0 };
        session.lastAbove = session.keys.get('0 63 0');
        session.visited.add('0 63 0');
        commands.length = 0;

        // The player moves from the first block to the fifth before the tick.
        player.x = 4.5;
        await session.tick();

        assert.strictEqual(reads, 0, 'the tracked entity answers, not a command round trip');
        assert.strictEqual(session.indexOfBlock(session.lastAbove), 4, 'the bot knows the player is on block five');
        assert.strictEqual(session.progressIndex, 4);
        const sounds = commands.filter(command => command.includes('playsound'));
        assert.strictEqual(sounds.length, 1, 'one landing sound goes out on that same tick');
        assert.match(sounds[0], /note_block\.pling/);
        session.active = false;
    });

    await check('parkour slows tracking to 3 seconds until a new block is touched', async () => {
        const { ParkourSession, TICK_MS, IDLE_TICK_MS } = require('../src/parkour');
        const player = { x: 0.5, y: 64, z: 0.5, yaw: 90 };
        const ctx = {
            bot: { entities: { byUuid: () => player } },
            self: '@s',
            username: 'Alex',
            uuid: offlineUuid('Alex'),
            run: () => true,
            reply: () => {}
        };
        const session = new ParkourSession(ctx, { mode: 'progressive', fixedDir: { x: 1, z: 0 } });
        for (let x = 0; x < 3; x++) session.place(x, 63, 0);
        session.startBlock = { x: 0, y: 63, z: 0 };
        session.checkpoint = { x: 0, y: 63, z: 0 };
        session.lastAbove = session.keys.get('0 63 0');
        session.visited.add('0 63 0');
        assert.strictEqual(session.tickDelay(), TICK_MS, 'fast tracking right after a start');

        // Five seconds with no new block touched: slow tracking every 3 seconds.
        session.lastTouchAt = Date.now() - 6000;
        assert.strictEqual(session.tickDelay(), IDLE_TICK_MS, 'slow after the touch window ends');

        // Standing on the same start block is not a new touch: still slow.
        await session.tick();
        assert.strictEqual(session.tickDelay(), IDLE_TICK_MS, 'the old block does not speed tracking up');

        // Stepping on the next block is a new touch: fast tracking again.
        player.x = 1.5;
        await session.tick();
        assert.strictEqual(session.tickDelay(), TICK_MS, 'a new block speeds tracking up again');
        session.active = false;
    });

    await check('parkour jumps stay inside an easy sprint jump', () => {
        const { nextOffset, isReachable } = require('../src/parkour');
        for (let i = 0; i < 500; i++) {
            const { forward, side, up } = nextOffset();
            assert.ok(forward >= 2 && forward <= 3, `forward ${forward} is 2 or 3`);
            assert.ok(Math.abs(side) <= 1, `side ${side} is at most one block`);
            assert.ok(up >= -1 && up <= 1, `up ${up} is at most one block`);
            if (forward === 3) assert.ok(side === 0 && up <= 0, 'a 3-block gap is straight and not a climb');
            if (up === 1) assert.ok(forward <= 2 && side === 0, 'a climb goes straight and only 2 blocks');
            assert.strictEqual(isReachable(forward, side, up), true);
        }
        assert.strictEqual(isReachable(4, 0, -1), false, 'no 4-block gap');
        assert.strictEqual(isReachable(3, 1, 0), false, 'no sideways 3-block gap');
        assert.strictEqual(isReachable(3, 0, 1), false, 'no 3-block climb');
        assert.strictEqual(isReachable(2, 1, 1), false, 'no diagonal climb');
        assert.strictEqual(isReachable(2, 1, 0), true, 'a flat 2-block gap with one strafe is fine');
        assert.strictEqual(isReachable(2, 0, 1), true, 'a straight 2-block climb is fine');
    });

    await check('store checkpoints the WAL before the database is committed', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-db-'));
        const file = path.join(dir, 'vbot.sqlite');
        const scratch = new Store(file).open();
        scratch.setUserLevel('Steve', LEVEL.ADMIN, 'selfcheck');
        scratch.checkpoint();
        const wal = `${file}-wal`;
        const walSize = fs.existsSync(wal) ? fs.statSync(wal).size : 0;
        assert.strictEqual(walSize, 0, 'write-ahead log should be empty after checkpoint');
        scratch.close();
        assert.ok(fs.statSync(file).size > 0, 'database file should hold data');
    });

    const tokens = new Tokens({ keys: { trusted: 'trusted-key', admin: 'admin-key', owner: 'owner-key' } });
    const registry = new CommandRegistry({
        dir: path.join(ROOT, 'src', 'commands'),
        config,
        permissions,
        store,
        logger,
        tokens
    }).loadAll();

    const ENTITY_SELECTOR = '{"selector":"@e[limit=100]"}';

    const sent = [];
    const fakeBot = {
        // Pre-1.21.5, so replies use the JSON component shape the tests parse.
        client: { latency: 12, version: '1.21.4' },
        registry,
        log: logger,
        chat: text => sent.push(text),
        uuidFor: name => bot.uuidFor(name),
        server: { auth: 'offline' }
    };

    const decodeReply = message => {
        const match = /^\/tellraw (\S+) (.*)$/s.exec(String(message || ''));
        if (!match) return message;
        try {
            const component = JSON.parse(match[2]);
            const parts = Array.isArray(component) ? component : [component];
            return parts.map(part => part.text ?? '').join('');
        } catch {
            return message;
        }
    };

    const run = async line => {
        sent.length = 0;
        await registry.dispatch({ bot: fakeBot, parsed: parseChatLine(line) });
        return decodeReply(sent[0]);
    };

    const runWith = async (line, flags = {}, botExtra = {}) => {
        sent.length = 0;
        await registry.dispatch({ bot: { ...fakeBot, ...botExtra }, parsed: parseChatLine(line), ...flags });
        return decodeReply(sent[0]);
    };

    // `tab` is trusted, so a token prompt means the rank was not used.
    await check('a rank is only used for a real chat packet', async () => {
        const real = await runWith('<Steve> v:tab', { verified: true, real: true });
        assert.ok(!/token/i.test(real), `real chat should keep the rank, got: ${real}`);

        // Custom chat is tellraw output: anyone can print a line that looks like
        // Steve, so it runs, but as public.
        const custom = await runWith('<Steve> v:tab', { verified: false, real: false });
        assert.match(custom, /needs a trusted token/);
        assert.match(custom, /not a chat message/);

        // A vanished player is online by selector only, so nothing they send can
        // be taken as a listed account's chat either.
        const vanishedBot = { online: new Map([['steve', { name: 'Steve', uuid, vanished: true }]]) };
        const vanished = await runWith('<Steve> v:tab', { verified: true, real: true }, vanishedBot);
        assert.match(vanished, /needs a trusted token/);
        assert.match(vanished, /vanished/);

        // Vanish drops the player from the tab list, and the bot then forgets
        // them until its next selector scan. The tab list is what decides, so
        // being absent from it is enough however the packet was shaped.
        // The bot itself is always on the list it tracks; a list with nobody on
        // it is a server hiding the tab list, which is no evidence either way.
        const unlistedBot = { online: new Map([['steve', { name: 'Steve', uuid }]]), listed: new Set(['vbot']) };
        const unlisted = await runWith('<Steve> v:tab', { verified: true, real: true }, unlistedBot);
        assert.match(unlisted, /needs a trusted token/);

        // A listed player keeps it.
        const listedBot = { online: new Map([['steve', { name: 'Steve', uuid }]]), listed: new Set(['steve']) };
        const listed = await runWith('<Steve> v:tab', { verified: true, real: true }, listedBot);
        assert.ok(!/token/i.test(listed), `a listed player keeps the rank, got: ${listed}`);
    });

    await check('a rank tag on the chat name still replies to the account', async () => {
        permissions.grant('NickTester', LEVEL.TRUSTED, 'selfcheck');
        const replies = [];
        const nicked = {
            ...fakeBot,
            online: new Map([['a', { name: 'a', uuid: offlineUuid('NickTester') }]]),
            accountFor: () => 'NickTester',
            chat: text => replies.push(text)
        };

        // The server draws the rank in front of the nick: "[OP] a".
        await registry.dispatch({ bot: nicked, parsed: { username: '[OP] a', message: 'v:whoami' }, verified: false });

        const reply = String(replies[0] || '');
        const nickTarget = `/tellraw @p[nbt={UUID:uuid("${offlineUuid('NickTester')}")}] `;
        assert.ok(reply.startsWith(nickTarget), `the reply goes to the account uuid, not the decorated name (got ${reply.slice(0, 60)})`);
        const text = decodeReply(reply);
        assert.match(text, /trusted/, 'and the rank still applies');
        assert.match(text, /NickTester/, 'under the real name');
    });

    await check('a profile renamed with /username keeps its rank and is answered by the name it shows', async () => {
        const account = offlineUuid('NickTester');
        const renamed = new Bot({
            server: { id: 'renamed', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });

        // Extras' `/username` rewrites the game profile: the tab list carries the
        // new name with the account's uuid, and `/realname` knows nothing of it.
        store.touchPlayer('NickTester', account);
        store.touchPlayer('a', account);
        renamed.known.set('a', account);
        renamed.online.set('a', { name: 'a', uuid: account });
        renamed.listed.add('a');
        assert.strictEqual(renamed.accountFor('a'), 'NickTester', 'the uuid names the account');

        permissions.grant('NickTester', LEVEL.TRUSTED, 'token', account);
        assert.strictEqual(permissions.levelFor({ uuid: account }), LEVEL.TRUSTED, 'the grant carries the uuid');

        const replies = [];
        await registry.dispatch({
            bot: {
                ...fakeBot,
                accountFor: (name, uuid) => renamed.accountFor(name, uuid),
                uuidFor: () => account,
                online: renamed.online,
                listed: renamed.listed,
                chat: text => replies.push(text)
            },
            parsed: { username: 'a', message: 'v:whoami', uuid: account },
            verified: false
        });

        // The renamed profile is answered by the uuid of the account, not by a
        // name the server would refuse once `/username` has rewritten it.
        const reply = String(replies[0] || '');
        const renameTarget = `/tellraw @p[nbt={UUID:uuid("${account}")}] `;
        assert.ok(reply.startsWith(renameTarget), `the reply goes to the account uuid (got ${reply.slice(0, 60)})`);
        assert.match(decodeReply(reply), /trusted/, 'and the rank follows the uuid');
        assert.strictEqual(renamed.online.has('a'), true, 'presence stays under the name the tab list shows');

        // Leaving drops the session rank, under the account name as well.
        renamed.handlePlayerRemove({ players: [{ uuid: account }] });
        assert.strictEqual(permissions.levelFor({ name: 'NickTester' }), LEVEL.PUBLIC, 'a leave clears it');
        permissions.grant('NickTester', LEVEL.TRUSTED, 'selfcheck');
        renamed.destroy();
    });

    await check('a /username rename is remembered for the session and dropped when they leave', async () => {
        const account = offlineUuid('NickTester');
        const renamed = new Bot({
            server: { id: 'renamed', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });

        store.touchPlayer('NickTester', account);
        renamed.known.set('nicktester', account);

        // The server echoes the command line, so the bot records what the name
        // was before the change.
        assert.strictEqual(renamed.noteUsernameChange('NickTester issued server command: /username a'), true);
        assert.strictEqual(renamed.accountFor('a', account), 'NickTester', 'the new name answers as the old one');

        // A second change chains back to the name they joined under.
        assert.strictEqual(renamed.noteUsernameChange('a issued server command: /username b'), true);
        assert.strictEqual(renamed.accountFor('b'), 'NickTester', 'the whole chain is followed');

        // The tab list moving the uuid under a new name says the same thing even
        // when the server does not echo commands.
        renamed.online.set('b', { name: 'b', uuid: account });
        renamed.listed.add('b');
        permissions.grant('NickTester', LEVEL.TRUSTED, 'token', account);
        renamed.handlePlayerInfo({ entries: [{ uuid: account, name: 'c' }] });
        assert.strictEqual(renamed.accountFor('c', account), 'NickTester', 'the tab list records the rename');
        assert.strictEqual(renamed.online.has('b'), false, 'the stale name is dropped from presence');
        assert.strictEqual(permissions.levelFor({ uuid: account }), LEVEL.TRUSTED, 'a rename is not a rejoin that clears the rank');

        // Leaving forgets the whole chain and the session rank.
        renamed.handlePlayerRemove({ players: [{ uuid: account }] });
        assert.strictEqual(renamed.renames.size, 0, 'every rename for them is gone');
        assert.strictEqual(permissions.levelFor({ name: 'NickTester' }), LEVEL.PUBLIC);
        assert.strictEqual(renamed.accountFor('c', account), 'NickTester', 'the stored account is still the fallback');
        permissions.grant('NickTester', LEVEL.TRUSTED, 'selfcheck');
        renamed.destroy();
    });

    await check('a uuid remembers the name it joined under and forgets it on leave', () => {
        const account = offlineUuid('NickTester');
        const named = new Bot({
            server: { id: 'named', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });

        named.handlePlayerInfo({ entries: [{ uuid: account, name: 'NickTester' }] });
        assert.strictEqual(named.sessionNames.get(account), 'NickTester', 'the join name is tied to the uuid');

        // A nick changes only the name shown; the account stays the join name.
        named.handlePlayerInfo({ entries: [{ uuid: account, name: 'nice_nick' }] });
        assert.strictEqual(named.accountFor('nice_nick', account), 'NickTester', 'the nick answers as the join name');

        // Un-nicking shows the join name again, so it is no longer a nick.
        named.handlePlayerInfo({ entries: [{ uuid: account, name: 'NickTester' }] });
        assert.strictEqual(named.accountFor('NickTester', account), 'NickTester');

        // Leaving wipes the tie, so the next session starts fresh.
        named.handlePlayerRemove({ players: [{ uuid: account }] });
        assert.strictEqual(named.sessionNames.has(account), false, 'a leave drops the tie');
        named.destroy();
    });

    await check('a session rank from the last run is dropped at startup', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-session-'));
        const scratch = new Store(path.join(dir, 'vbot.sqlite')).open();
        const fresh = new Permissions({ config, store: scratch, logger });
        fresh.grant('Dana', LEVEL.ADMIN, 'token');
        fresh.grant('Eve', LEVEL.TRUSTED, 'discord:1');

        assert.strictEqual(fresh.clearSessionRanks(), 1, 'only the session rank is cleared');
        assert.strictEqual(fresh.levelFor({ name: 'Dana' }), LEVEL.PUBLIC);
        assert.strictEqual(fresh.levelFor({ name: 'Eve' }), LEVEL.TRUSTED, 'a Discord rank is not a session unlock');
        scratch.close();
    });

    await check('a /username rename keeps the player own rank, not the rank of the copied name', async () => {
        const attacker = offlineUuid('Cheater123');
        // The copied name is the owner, in the config list and in the store.
        config.permissions.owner = ['VojtaV12'];
        store.setUserLevel('VojtaV12', LEVEL.OWNER, 'selfcheck', offlineUuid('VojtaV12'));

        const listed = new Set(['vojtav12', 'vbot']);
        const renamed = {
            ...fakeBot,
            accountFor: name => (String(name).toLowerCase() === 'vojtav12' ? 'Cheater123' : name),
            uuidFor: () => attacker,
            online: new Map([['vojtav12', { name: 'VojtaV12', uuid: attacker }]]),
            listed
        };

        sent.length = 0;
        await registry.dispatch({
            bot: renamed,
            parsed: { username: 'VojtaV12', message: 'v:tab', uuid: attacker },
            verified: false
        });
        const reply = decodeReply(sent[0]);
        assert.match(reply, /needs a trusted token/, `the copied name must not lend its rank (got ${reply})`);

        // Their own rank still applies under their own account name.
        permissions.grant('Cheater123', LEVEL.TRUSTED, 'selfcheck', attacker);
        sent.length = 0;
        await registry.dispatch({
            bot: renamed,
            parsed: { username: 'VojtaV12', message: 'v:tab', uuid: attacker },
            verified: false
        });
        assert.ok(!/token/i.test(decodeReply(sent[0])), 'their own rank is used');

        config.permissions.owner = [];
        store.clearUserLevels('Cheater123', attacker);
    });

    await check('leaving wipes a stored rank, whatever gave it', () => {
        const account = offlineUuid('Leaver1');
        permissions.grant('Leaver1', LEVEL.OWNER, 'discord:1', account);
        assert.strictEqual(permissions.levelFor({ name: 'Leaver1', uuid: account }), LEVEL.OWNER);
        assert.strictEqual(permissions.clearRank('Leaver1', account), true, 'an owner rank is wiped too');
        assert.strictEqual(permissions.levelFor({ name: 'Leaver1', uuid: account }), LEVEL.PUBLIC);
        assert.strictEqual(permissions.levelFor({ name: 'Leaver1' }), LEVEL.PUBLIC, 'and under the name as well');
        assert.strictEqual(permissions.clearRank('Leaver1', account), false, 'nothing is left to wipe');
    });

    await check('a /sudo line counts as public even for the owner', async () => {
        store.setUserLevel('VojtaV12', LEVEL.OWNER, 'selfcheck');
        const listed = { listed: new Set(['vojtav12']) };

        // Essentials' `/sudo <player> c:<message>` makes the server print the
        // line as that player, but it is the server's own output, not their
        // signed chat packet, so the owner's rank is not used.
        const forced = await runWith('[OP] VojtaV12: v:tab', { verified: false, real: false }, listed);
        assert.match(forced, /needs a trusted token/, forced);

        // Their own signed chat still keeps the rank.
        const own = await runWith('<VojtaV12> v:tab', { verified: true, real: true }, listed);
        assert.ok(!/token/i.test(own), own);

        store.setUserLevel('VojtaV12', LEVEL.PUBLIC, 'selfcheck');
    });

    await check('custom chat and vanished players still run public commands', async () => {
        const vanishedBot = { online: new Map([['steve', { name: 'Steve', uuid, vanished: true }]]) };
        const custom = await runWith('<Steve> v:ping', { verified: false, real: false }, vanishedBot);
        assert.ok(custom && !/token/i.test(custom), `public command should run, got: ${custom}`);
    });

    await check('servercrash switches methods and keeps the command valid', async () => {
        const commands = [];
        const crashBot = {
            // The real bot routes every leading slash into the core, replies
            // included, so the fake one tells the crash's own command apart from
            // the tellraw answer and records both sides.
            chat: text => {
                const value = String(text);
                if (!value.startsWith('/')) return false;
                if (value.startsWith('/tellraw ')) {
                    sent.push(value);
                    return true;
                }
                commands.push(value.slice(1));
                return true;
            }
        };

        const list = await runWith('<Steve> v:servercrash list', {}, crashBot);
        assert.match(list, /title/);

        const unknown = await runWith('<Steve> v:servercrash nope', {}, crashBot);
        assert.match(unknown, /Unknown method/);
        assert.strictEqual(commands.length, 0, 'an unknown method sends nothing');

        const plain = await runWith('<Steve> v:servercrash title', {}, crashBot);
        assert.match(plain, /Boom: title x900/);
        assert.strictEqual(commands.length, 1);
        assert.ok(commands[0].startsWith('title @a title '), `got: ${commands[0].slice(0, 40)}`);
        assert.strictEqual(commands[0].split(ENTITY_SELECTOR).length - 1, 900, 'one selector per count');

        const huge = await runWith('<Steve> v:servercrash title 5000', {}, crashBot);
        assert.match(huge, /clamped from 5000/);
        assert.ok(commands[1].length <= 32000, 'a cut command would be invalid JSON');
        assert.ok(commands[1].trimEnd().endsWith(']}'), 'the component stays closed');

        const tooMany = await runWith('<Steve> v:servercrash title abc', {}, crashBot);
        assert.match(tooMany, /x900/, 'a count that is not a number falls back to the default');
    });

    await check('crashchest seeds the chest and servercrash scoreboard reads it', async () => {
        const commands = [];
        const crashBot = {
            chat: text => {
                const value = String(text);
                if (!value.startsWith('/')) return false;
                if (value.startsWith('/tellraw ')) {
                    sent.push(value);
                    return true;
                }
                commands.push(value.slice(1));
                return true;
            },
            core: { ready: true, size: 9, origin: { x: 16, y: 64, z: -32 } },
            position: { x: 16, y: 64, z: -32 }
        };

        // Dispatched on the bot object itself, not a spread of it: the command
        // remembers the chest on `bot`, and a copy would swallow that.
        const crash = async line => {
            sent.length = 0;
            await registry.dispatch({ bot: crashBot, parsed: parseChatLine(line) });
            // The last reply carries the result; the first one is the notice the
            // build sends before it starts pacing commands.
            return decodeReply(sent.at(-1));
        };

        const built = await crash('<Steve> v:crashchest 2');
        assert.match(built, /Crash chest at 16 73 -32/);
        assert.strictEqual(commands[0], 'setblock 16 73 -32 minecraft:air');
        assert.strictEqual(commands[1], 'setblock 16 73 -32 minecraft:chest');

        const merge = commands[2];
        assert.ok(merge.startsWith('data merge block 16 73 -32 {CustomName:{text:"",extra:["'), `got: ${merge.slice(0, 60)}`);
        assert.ok(merge.length <= 32000, 'the seed still fits one core command');
        assert.ok(/[\u4e00-\u9fff]/.test(merge), 'the filler is an ideograph, three bytes a char');
        assert.strictEqual(
            commands.filter(command => command.startsWith('data modify block 16 73 -32 CustomName.extra append')).length,
            2,
            'one doubling per tick'
        );
        assert.deepStrictEqual(crashBot.crashChest, { x: 16, y: 73, z: -32 }, 'the chest is remembered');

        commands.length = 0;
        const fired = await crash('<Steve> v:servercrash scoreboard');
        assert.match(fired, /Scoreboard crash on 16 73 -32/);
        assert.ok(commands.includes('scoreboard objectives remove kickobj'));
        assert.ok(commands.includes('scoreboard objectives add kickobj dummy'));
        assert.ok(commands.includes('scoreboard objectives setdisplay sidebar kickobj'));
        const display = commands[commands.length - 1];
        assert.ok(display.startsWith('scoreboard players display name foo kickobj '), `got: ${display.slice(0, 60)}`);
        assert.ok(display.includes('"block":"16 73 -32"'), 'the display reads the chest');
        assert.ok(display.length <= 256, 'the trigger stays inside the command limit');

        commands.length = 0;
        const explicit = await crash('<Steve> v:servercrash scoreboard 1 2 3');
        assert.match(explicit, /Scoreboard crash on 1 2 3/);
        assert.ok(commands[commands.length - 1].includes('"block":"1 2 3"'), 'explicit coordinates win');

        commands.length = 0;
        const placed = await crash('<Steve> v:crashchest -120 70 400 1');
        assert.match(placed, /Crash chest at -120 70 400/);
        assert.strictEqual(commands[0], 'setblock -120 70 400 minecraft:air');
        assert.strictEqual(commands[1], 'setblock -120 70 400 minecraft:chest');
        assert.ok(commands[2].startsWith('data merge block -120 70 400 '), 'the chosen spot gets the seed');
        assert.strictEqual(
            commands.filter(command => command.startsWith('data modify block -120 70 400')).length,
            1,
            'the doubling count still applies'
        );
        assert.deepStrictEqual(crashBot.crashChest, { x: -120, y: 70, z: 400 }, 'the chosen chest is remembered');

        commands.length = 0;
        const reminder = await crash('<Steve> v:servercrash scoreboard');
        assert.match(reminder, /Scoreboard crash on -120 70 400/, 'the scoreboard follows the chosen chest');

        commands.length = 0;
        const rejected = await crash('<Steve> v:crashchest 1 2 3');
        assert.match(rejected, /Crash chest at 1 2 3/);
        commands.length = 0;
        assert.match(await crash('<Steve> v:crashchest 1 nope 3'), /v:crashchest \[x y z\] \[doublings\]/);
        assert.strictEqual(commands.length, 0, 'nothing is sent for bad coordinates');
    });

    await check('servercrash destroy builds the chest and breaks it with destroy mode', async () => {
        const { METHODS } = require(path.join(ROOT, 'src', 'commands', 'servercrash.js'));
        const sent = [];
        const replies = [];
        const ctx = {
            bot: {
                core: { ready: true, size: 9, origin: { x: 16, y: 64, z: -32 } },
                position: { x: 16, y: 64, z: -32 }
            },
            args: ['destroy', '-32', '-9', '64', '1'],
            prefix: 'v:',
            reply: text => (replies.push(String(text)), true),
            run: text => (sent.push(String(text)), true)
        };

        await METHODS.destroy.run(ctx);

        assert.strictEqual(sent[0], 'setblock -32 -9 64 minecraft:air');
        assert.strictEqual(sent[1], 'setblock -32 -9 64 minecraft:chest');
        assert.ok(sent[2].startsWith('data merge block -32 -9 64 {CustomName:'), 'the chosen spot gets the seed');
        assert.strictEqual(
            sent.filter(command => command.startsWith('data modify block -32 -9 64 CustomName.extra append')).length,
            1,
            'the doubling argument still applies'
        );
        assert.strictEqual(sent[sent.length - 1], 'setblock -32 -9 64 minecraft:air destroy',
            'the chest is broken with destroy, not replaced');
        assert.ok(!sent.some(command => command.startsWith('tellraw')), 'the break goes out as a command');
        assert.match(replies[0], /Building the crash chest at -32 -9 64/, 'the build is acknowledged at once');
        assert.match(replies[replies.length - 1], /Breaking it/);
        assert.deepStrictEqual(ctx.bot.crashChest, { x: -32, y: -9, z: 64 }, 'the chest is remembered');
    });

    await check('servercrash pkickbig sizes the payload on the bot before firing', async () => {
        const { chatKick, CHAT_SEED_LENGTH } = require(path.join(ROOT, 'src', 'crash.js'));
        const EventEmitter = require('node:events');
        const client = new EventEmitter();
        const sent = [];
        // What this made-up server still delivers. The ladder has to find it
        // from above without being told.
        const CEILING = 250;
        const refCount = command => command.split('{"nbt":"blob"').length - 1;

        const ctx = {
            bot: { core: { ready: true }, client, server: { username: 'Bench' } },
            run: command => {
                sent.push(String(command));
                if (command.startsWith('title Bench ') && refCount(command) <= CEILING) {
                    client.emit('set_title_text', { content: 'x'.repeat(200000) });
                }
                return true;
            }
        };

        const result = await chatKick(ctx, 'Vojta', { probeMs: 5, shots: 2 });

        assert.strictEqual(result.ok, true, result.error);
        assert.strictEqual(result.refs, CEILING, 'the ladder lands on the biggest size that arrives');
        assert.strictEqual(result.chars, CEILING * CHAT_SEED_LENGTH);

        assert.ok(/^data merge storage vbot:[a-z0-9]+ \{blob:"/.test(sent[0]), `got: ${sent[0].slice(0, 40)}`);
        assert.ok(sent[0].length <= 32000, 'the seed fits one core command');

        const probes = sent.filter(command => command.startsWith('title Bench ')).map(refCount);
        assert.deepStrictEqual(
            probes,
            [24, 222, 321, 271, 246, 258, 252, 249, 250, 251],
            'binary search: the floor first, then the largest size that arrives'
        );

        const shots = sent.filter(command => command.startsWith('title Vojta '));
        assert.strictEqual(shots.length, 2, 'the shots go to the target, not the bot');
        assert.deepStrictEqual(shots.map(refCount), [CEILING, CEILING], 'the found size is what gets fired');
    });

    await check('servercrash pkickbig reports a server that drops every size', async () => {
        const { chatKick } = require(path.join(ROOT, 'src', 'crash.js'));
        const EventEmitter = require('node:events');
        const sent = [];
        const ctx = {
            bot: { core: { ready: true }, client: new EventEmitter(), server: { username: 'Bench' } },
            run: command => (sent.push(String(command)), true)
        };

        const result = await chatKick(ctx, 'Vojta', { probeMs: 2 });
        assert.strictEqual(result.ok, false);
        assert.match(result.error, /drops the payload at every size/);
        assert.ok(!sent.some(command => command.startsWith('tellraw Vojta ')), 'nothing is fired blind');
    });

    await check('a kick remembers the payload size this server delivered', async () => {
        const { chatKick, rememberedChatRefs, chatRefKey } = require(path.join(ROOT, 'src', 'crash.js'));
        const EventEmitter = require('node:events');
        const client = new EventEmitter();
        client.version = '1.21.4';
        const sent = [];
        const CEILING = 250;
        const refCount = command => command.split('{"nbt":"blob"').length - 1;
        const memory = new Map();
        const store = {
            getPayloadSize: (server, key) => memory.get(`${server}:${key}`) || 0,
            setPayloadSize: (server, key, refs) => memory.set(`${server}:${key}`, refs)
        };

        const bot = { id: 'bench', core: { ready: true }, client, server: { username: 'Bench' } };
        const ctx = {
            bot,
            store,
            run: command => {
                sent.push(String(command));
                if (command.startsWith('title Bench ') && refCount(command) <= CEILING) {
                    client.emit('set_title_text', { content: 'x'.repeat(200000) });
                }
                return true;
            }
        };

        assert.strictEqual(rememberedChatRefs(ctx), 0, 'nothing is remembered yet');

        const first = await chatKick(ctx, 'Vojta', { probeMs: 5, shots: 1 });
        assert.strictEqual(first.ok, true, first.error);
        assert.strictEqual(first.refs, CEILING);
        assert.strictEqual(first.cached, false, 'the first kick searched for the size');
        assert.strictEqual(rememberedChatRefs(ctx), CEILING, 'the size is kept for the next kick');

        const before = sent.length;
        const second = await chatKick(ctx, 'Vojta', { probeMs: 5, shots: 1 });
        assert.strictEqual(second.ok, true, second.error);
        assert.strictEqual(second.refs, CEILING);
        assert.strictEqual(second.cached, true, 'the remembered size is reused');
        const reused = sent.slice(before)
            .filter(command => command.startsWith('title Bench '))
            .map(refCount);
        assert.deepStrictEqual(reused, [CEILING], 'one delivery check instead of a binary search');

        // A size the server no longer takes is not trusted: the search runs
        // again and the fresh answer replaces the old one.
        store.setPayloadSize('bench', chatRefKey(bot), CEILING + 300);
        const stale = await chatKick(ctx, 'Vojta', { probeMs: 2, shots: 1 });
        assert.strictEqual(stale.ok, true, stale.error);
        assert.strictEqual(stale.cached, false, 'a stale size is not reported as reused');
        assert.strictEqual(stale.refs, CEILING);
        assert.strictEqual(rememberedChatRefs(ctx), CEILING, 'the new measurement replaces it');
    });

    await check('servercrash keeps its methods out of the help hover', () => {
        const entry = registry.find('servercrash');
        assert.ok(entry, 'servercrash is loaded');
        assert.ok(!entry.hover, 'help shows no method explanations');
        assert.match(entry.usage, /method/, 'the usage still names a method argument');
    });

    await check('the client speaks the newest supported version, not the server protocol', () => {
        const { pickVersion } = require(path.join(ROOT, 'src', 'minecraft', 'version.js'));
        const mc = require('minecraft-protocol');

        assert.strictEqual(pickVersion({ server: {}, config: {} }), mc.supportedVersions.at(-1),
            'an unpinned server gets the newest version the library knows');
        assert.strictEqual(pickVersion({ server: { version: '26.1' }, config: {} }), '26.1',
            'a server entry wins');
        assert.strictEqual(pickVersion({ server: {}, config: { minecraft: { version: '1.21.11' } } }), '1.21.11',
            'then the config default');
        assert.strictEqual(pickVersion({ server: {}, config: {}, supported: ['a', 'b'] }), 'b',
            'the list is what decides');
        assert.strictEqual(pickVersion({ server: {}, config: {}, supported: [] }), false,
            'no list means no pin');
    });

    await check('a hidden server never writes its address into a reply', async () => {
        const { serverLabel } = require(path.join(ROOT, 'src', 'minecraft', 'address.js'));
        const hidden = { id: 'kakaboom', host: 'kakaboom.pw', port: 25565, hidden: true };

        assert.strictEqual(serverLabel(hidden), 'kakaboom', 'the id stands in for the address');
        assert.strictEqual(serverLabel({ id: 'kaboom', host: 'kaboom.pw', port: 25565 }), 'kaboom.pw:25565');
        assert.strictEqual(serverLabel(null), '?');

        const where = await runWith('<Steve> v:whereami', {}, {
            id: 'kakaboom',
            server: hidden,
            position: { x: 1, y: 2, z: 3 }
        });
        assert.match(where, /^kakaboom \(kakaboom\)/);
        assert.ok(!/kakaboom\.pw/.test(where), `the address stays out of whereami, got: ${where}`);

        const servers = require(path.join(ROOT, 'src', 'commands', 'servers.js'));
        const parts = [];
        await servers.execute({
            bots: new Map([['kakaboom', {
                id: 'kakaboom',
                state: 'ready',
                server: hidden,
                online: new Map()
            }]]),
            reply: value => parts.push(value)
        });
        const rendered = JSON.stringify(parts);
        assert.ok(!/kakaboom\.pw/.test(rendered), 'and out of the server list');
        assert.ok(!/copy_to_clipboard/.test(rendered), 'and there is nothing to copy');
    });

    await check('servers icons show four bars when the bot is on a server and unreachable when it is not', async () => {
        const {
            SIGNALS, SPRITES, ansiSignal, signalFor
        } = require(path.join(ROOT, 'src', 'serverstatus.js'));
        const tellraw = require(path.join(ROOT, 'src', 'minecraft', 'tellraw.js'));
        const minimessage = require(path.join(ROOT, 'src', 'minecraft', 'minimessage.js'));
        const servers = require(path.join(ROOT, 'src', 'commands', 'servers'));

        assert.strictEqual(SPRITES.online, '<sprite:"minecraft:gui":server_list/ping_4>');
        assert.strictEqual(SPRITES.unreachable, '<sprite:"minecraft:gui":server_list/unreachable>');
        assert.deepStrictEqual(Object.keys(SPRITES).sort(), ['online', 'unreachable'],
            'only the connected and unreachable sprites are used');
        assert.strictEqual(signalFor(true).sprite, SPRITES.online);
        assert.strictEqual(signalFor(false).sprite, SPRITES.unreachable);
        assert.strictEqual(signalFor(true).label, 'online');
        assert.strictEqual(signalFor(false).label, 'unreachable');
        assert.match(ansiSignal(true), /^\x1b\[32monline\x1b\[0m$/);
        assert.match(ansiSignal(false), /^\x1b\[31munreachable\x1b\[0m$/);

        for (const signal of Object.values(SIGNALS)) {
            assert.ok(!/ping_(?:1|2|3|5)/.test(signal.sprite), 'no other ping sprite is used');
            assert.ok(!/[▁▂▄▆█×]/.test(signal.sprite), 'no made-up bar characters');
            assert.ok(!/[▁▂▄▆█×]/.test(signal.label), 'the Discord fallback is plain words');
        }

        const connected = {
            id: 'alive',
            state: 'ready',
            server: { id: 'alive', host: 'alive.example', port: 25565 },
            online: new Map([['steve', { name: 'Steve' }], ['alex', { name: 'Alex' }]])
        };
        const away = {
            id: 'away',
            state: 'offline',
            server: { id: 'away', host: 'away.example', port: 25565 },
            online: new Map()
        };
        const replies = [];
        await servers.execute({
            bots: new Map([['alive', connected], ['away', away]]),
            bot: { client: { version: '1.21.4' } },
            reply: value => replies.push(value)
        });
        const parts = replies.at(-1);
        const rowOf = id => {
            const index = parts.findIndex(part => part.text === id);
            assert.ok(index >= 0, `${id} is in the list`);
            const sprite = parts.slice(0, index).reverse()
                .find(part => typeof part.text === 'string' && part.text.startsWith('<sprite:'));
            const rowEnd = parts.findIndex((part, i) => i > index && part.text === '\n');
            const after = parts.slice(index + 2, rowEnd === -1 ? undefined : rowEnd);
            return { sprite, status: after.map(part => part.text).join('') };
        };

        const aliveRow = rowOf('alive');
        assert.strictEqual(aliveRow.sprite?.text, SPRITES.online, 'a connected server shows four bars');
        assert.strictEqual(aliveRow.status, 'connected, 2 players', 'the old player count is unchanged');
        const awayRow = rowOf('away');
        assert.strictEqual(awayRow.sprite?.text, SPRITES.unreachable, 'a server the bot is not on shows unreachable');
        assert.strictEqual(awayRow.status, 'unavailable, 0 players');

        const rendered = JSON.stringify(parts);
        assert.ok(rendered.includes('<sprite:\\"minecraft:gui\\":server_list/ping_4>'), 'the four-bar sprite markup is intact');
        assert.ok(rendered.includes('<sprite:\\"minecraft:gui\\":server_list/unreachable>'), 'the unreachable sprite markup is intact');

        const part = { text: SPRITES.online };
        assert.strictEqual(tellraw.flatten([part])[0].text, SPRITES.online, 'tellraw keeps the sprite text whole');
        const oldPayload = JSON.parse(tellraw.payload([part], '1.21.4'));
        assert.strictEqual(oldPayload[0].text, SPRITES.online, 'JSON tellraw keeps the sprite markup');
        assert.ok(tellraw.payload([part], '1.21.5').includes(SPRITES.online), 'SNBT tellraw keeps the sprite markup');
        assert.strictEqual(minimessage.fromComponent(part), SPRITES.online,
            'the /bcmm broadcast keeps the sprite tag instead of escaping it');
        assert.ok(minimessage.fromComponent({ text: '<red>hi</red>' }).includes('\\<red>'),
            'ordinary text is still escaped');
    });

    await check('netmsg and serverchat show the server name, hover its address and copy it on click', () => {
        const { routeComponent } = require(path.join(ROOT, 'src', 'netchat.js'));
        const named = { id: 'kaboom', name: 'Kaboom', host: 'kaboom.pw', port: 25565 };
        const unnamed = { id: 'kbpw', host: 'kbpw.de', port: 45900 };

        const parts = routeComponent({
            from: 'Steve',
            fromServer: named,
            toServer: unnamed,
            message: 'hello'
        });
        const routeText = parts.map(part => part.text).join('');
        assert.match(routeText, /\[Kaboom -> kbpw\.de:45900\] Steve: hello/,
            'the name is shown, and a server with no name falls back to its address');

        const from = parts.find(part => part.text === 'Kaboom');
        assert.ok(from, 'the server name is a component of its own');
        assert.strictEqual(from.hover?.text, 'kaboom.pw:25565', 'the hover shows the address');
        assert.strictEqual(from.click?.action, 'copy_to_clipboard');
        assert.strictEqual(from.click?.value, 'kaboom.pw:25565', 'the click copies the address');

        const to = parts.find(part => part.text === 'kbpw.de:45900');
        assert.ok(to, 'the unnamed server shows its address');
        assert.strictEqual(to.hover?.text, 'kbpw.de:45900', 'its hover still shows the address');
        assert.strictEqual(to.click?.value, 'kbpw.de:45900', 'and its click copies it');

        // A hidden server never hands out its address.
        const hidden = { id: 'secret', name: 'Secret', host: 'secret.example', port: 25565, hidden: true };
        const secret = routeComponent({ from: 'Steve', fromServer: hidden, message: 'hi' });
        assert.ok(secret.some(part => part.text === 'Secret'), 'the hidden server still shows its name');
        assert.ok(!/secret\.example/.test(JSON.stringify(secret)), 'the hidden address stays out');
        assert.ok(secret.every(part => part.click?.action !== 'copy_to_clipboard' || part.click.value !== 'secret.example:25565'),
            'and there is no address to copy');

        // A discovered server keeps the list's name, and a configured one can set it.
        const { toServer } = require(path.join(ROOT, 'src', 'discovery.js'));
        const discovered = toServer({ hostname: 'play.example.com', port: 25565, metadata: { name: 'Example' } },
            { host: 'play.example.com', port: 25565 }, new Set());
        assert.strictEqual(discovered.name, 'Example');
        const configured = loadConfig(tmpConfig({
            minecraft: { servers: [{ id: 'one', name: 'My Server', host: 'one.example', username: 'vbot' }] }
        }));
        assert.strictEqual(configured.minecraft.servers[0].name, 'My Server');
    });

    await check('a session rank is cleared when the player joins again', () => {
        permissions.grant('Bob', LEVEL.TRUSTED, 'token');
        assert.strictEqual(permissions.levelFor({ name: 'Bob' }), LEVEL.TRUSTED);
        assert.strictEqual(permissions.clearSessionRank('Bob'), true);
        assert.strictEqual(permissions.levelFor({ name: 'Bob' }), LEVEL.PUBLIC);

        // A rank from Discord or from the config is not a session unlock, so a
        // rejoin leaves it alone.
        permissions.grant('Carol', LEVEL.TRUSTED, 'discord:1234');
        assert.strictEqual(permissions.clearSessionRank('Carol'), false);
        assert.strictEqual(permissions.levelFor({ name: 'Carol' }), LEVEL.TRUSTED);
        assert.strictEqual(permissions.clearSessionRank('Steve'), false, 'selfcheck grants are not tokens');
        assert.strictEqual(permissions.levelFor({ name: 'Steve' }), LEVEL.ADMIN);
    });

    await check('commands load with unique names and aliases', () => {
        assert.ok(registry.commands.size >= 5, `expected commands, got ${registry.commands.size}`);
        assert.ok(registry.find('whois'), 'identity alias missing');
        assert.strictEqual(registry.find('whoami').name, 'whoami');

        // Every command has a short way in, so a player does not have to type
        // the whole name for the common ones.
        assert.strictEqual(registry.find('a').name, 'alts');
        assert.strictEqual(registry.find('h').name, 'help');
        assert.strictEqual(registry.find('l').name, 'list');
        assert.strictEqual(registry.find('s').name, 'find');
        assert.strictEqual(registry.find('seen').name, 'find', 'seen is the same command');
        assert.strictEqual(registry.find('fi').name, 'find');
        assert.strictEqual(registry.find('sc').name, 'serverchat');

        // No alias may steal another command's name or another command's alias:
        // the registry resolves aliases first, so either one silently breaks the
        // command it overwrote.
        const owners = new Map();
        for (const command of registry.commands.values()) {
            for (const alias of command.aliases) {
                const previous = owners.get(alias);
                assert.ok(!previous || previous === command.name,
                    `alias ${alias} is claimed by both ${previous} and ${command.name}`);
                owners.set(alias, command.name);
                const shadowed = registry.commands.get(alias);
                assert.ok(!shadowed || shadowed.name === command.name,
                    `alias ${alias} would shadow the command ${alias}`);
                assert.strictEqual(registry.find(alias).name, command.name,
                    `${alias} does not resolve to ${command.name}`);
            }
        }
    });

    await check('tabflood is registered, listed in help and its aliases resolve', async () => {
        const tabflood = require('../src/commands/tabflood');
        assert.strictEqual(tabflood.name, 'tabflood');
        assert.strictEqual(tabflood.level, 'trusted', 'trusted and above only');
        assert.deepStrictEqual(tabflood.aliases, ['tabcrash', 'tabc', 'tabcr', 'tabk']);
        assert.strictEqual(registry.find('tabflood').name, 'tabflood');
        for (const alias of ['tabcrash', 'tabc', 'tabcr', 'tabk']) {
            assert.strictEqual(registry.find(alias).name, 'tabflood', `${alias} resolves`);
        }

        // The list `help` prints comes from the same registry.
        assert.ok(registry.listFor(LEVEL.TRUSTED).some(command => command.name === 'tabflood'),
            'tabflood is in the trusted list');
        const helpText = await run('<Steve> v:help');
        assert.match(helpText, /tabflood/, 'help lists tabflood');
    });

    await check('tabflood takes no target and validates its arguments', async () => {
        const tabflood = require('../src/commands/tabflood');
        const sent = [];
        const tracked = [];
        const replies = [];
        const steve = { name: 'steve', uuid: '11111111-1111-1111-1111-111111111111', ip: '10.0.0.9' };
        const alex = { name: 'alex', uuid: '22222222-2222-2222-2222-222222222222', ip: '10.0.0.10' };
        const bot = {
            server: { username: 'vbot' },
            online: new Map([
                ['steve', steve],
                ['alex', alex],
                ['vbot', { name: 'vbot' }]
            ]),
            registry: { listAll: () => [{ name: 'kick' }, { name: 'list' }] },
            core: { ready: true, runTracked: async command => (tracked.push(command), 'Added team ') },
            tabComplete: async () => []
        };
        const ctxFor = args => ({
            args,
            prefix: 'v:',
            bot,
            run: command => (sent.push(command), true),
            reply: text => (replies.push(text), text),
            help: name => (replies.push(`usage: ${name}`), name)
        });

        // The usage line has no target argument.
        assert.ok(!/player|target|uuid|regex/i.test(String(tabflood.usage)),
            'usage does not take a target');

        // A player name is not a target: the first word must be an option.
        await tabflood.execute(ctxFor(['steve']));
        assert.match(String(replies.at(-1)), /Unknown option "steve"/);
        assert.strictEqual(sent.length, 0);

        // A second plain word is refused too.
        await tabflood.execute(ctxFor(['all', 'steve']));
        assert.match(String(replies.at(-1)), /Unexpected argument "steve"/);
        assert.strictEqual(sent.length, 0);

        // Unknown option, bad counts: clear replies and no packets.
        await tabflood.execute(ctxFor(['nope']));
        assert.match(String(replies.at(-1)), /Unknown option/);
        await tabflood.execute(ctxFor(['--teams', '0']));
        assert.match(String(replies.at(-1)), /Teams must be/);
        await tabflood.execute(ctxFor(['--length', '2']));
        assert.match(String(replies.at(-1)), /Length must be/);
        assert.strictEqual(sent.length, 0);

        // The flood builds teams through the core, one tracked probe and then
        // one command per team, all with names that start with A.
        await tabflood.execute(ctxFor(['teams', '--teams', '2', '--length', '32']));
        const adds = [...tracked, ...sent].filter(command => command.startsWith('team add '));
        assert.strictEqual(adds.length, 2, 'two teams are added: one probe, one through the core');
        assert.strictEqual(tracked.length, 1, 'the probe is a tracked run');
        assert.strictEqual(adds[0].slice('team add '.length).length, 32, 'the name uses the asked length');
        assert.ok(adds.every(command => command.slice('team add '.length).startsWith('A')),
            'every name is in the case-sensitive A filter');
        const tells = sent.filter(command => command.startsWith('tellraw '));
        assert.strictEqual(tells.length, 2, 'every online player is told, not the bot');
        assert.ok(tells.some(command => command.startsWith('tellraw steve ')), 'steve is told');
        assert.ok(tells.some(command => command.startsWith('tellraw alex ')), 'alex is told');
        assert.ok(!tells.some(command => command.startsWith('tellraw vbot ')), 'the bot is not told');
        assert.match(String(replies.at(-1)), /press tab/i);
        assert.match(String(replies.at(-1)), /steve, alex/, 'the reply names every player');

        // `stop` removes what the run recorded.
        sent.length = 0;
        await tabflood.execute(ctxFor(['stop']));
        assert.strictEqual(sent.filter(command => command.startsWith('team remove ')).length, 2,
            'both teams are removed');
        assert.match(String(replies.at(-1)), /Removed 2 teams/);
        await tabflood.execute(ctxFor(['stop']));
        assert.match(String(replies.at(-1)), /No teams to remove/);

        // The tab option asks about every root command it knows.
        sent.length = 0;
        replies.length = 0;
        await tabflood.execute(ctxFor(['tab']));
        assert.strictEqual(sent.length, 0, 'the tab option sends no server command');
        assert.match(String(replies.at(-1)), /2 root command/);
    });

    await check('a message starting with a colon is not a custom chat command', async () => {
        const colonConfig = loadConfig(examplePath);
        colonConfig.bot.prefixes = [':', 'v:'];
        colonConfig.bot.inGamePrefixes = true;
        colonConfig.chat.broadcastPublic = false;
        const colonRegistry = new CommandRegistry({
            dir: path.join(ROOT, 'src', 'commands'),
            config: colonConfig,
            permissions,
            store,
            logger,
            tokens
        }).loadAll();

        assert.strictEqual(colonRegistry.matchPrefix(':help'), null, 'a colon starts normal chat');
        assert.strictEqual(colonRegistry.matchPrefix('v:help'), 'v:', 'other prefixes still work');
        sent.length = 0;
        assert.strictEqual(
            await colonRegistry.dispatch({ bot: fakeBot, parsed: parseChatLine('<Steve> :help') }),
            false,
            'a colon message does not run a command'
        );
        assert.strictEqual(sent.length, 0);

        // A loaded config drops a colon from the prefix list too.
        const file = tmpConfig({
            minecraft: { servers: [] },
            bot: { prefixes: [':', '`'], inGamePrefixes: true }
        });
        assert.deepStrictEqual(loadConfig(file).bot.prefixes, ['`']);
    });

    await check('the degree prefix is a real prefix', () => {
        const exampleConfig = loadConfig(examplePath);
        // Prefix matching is what is being tested, so the in-game switch is on
        // here whatever the shipped config prefers.
        exampleConfig.bot.inGamePrefixes = true;
        assert.ok(exampleConfig.bot.prefixes.includes('\u00b0'), 'the example config ships it');

        const degreeRegistry = new CommandRegistry({
            dir: path.join(ROOT, 'src', 'commands'),
            config: exampleConfig,
            permissions,
            store,
            logger,
            tokens
        }).loadAll();

        assert.strictEqual(degreeRegistry.matchPrefix('\u00b0help'), '\u00b0');
        assert.strictEqual(degreeRegistry.matchPrefix('`help'), '`');
        assert.strictEqual(degreeRegistry.matchPrefix('!help'), null);
    });

    await check('in-game prefixes can be switched off in config', async () => {
        const quiet = new CommandRegistry({
            dir: path.join(ROOT, 'src', 'commands'),
            config: { ...config, bot: { ...config.bot, inGamePrefixes: false } },
            permissions,
            store,
            logger,
            tokens
        }).loadAll();

        assert.strictEqual(quiet.matchPrefix('v:help'), null, 'no chat line matches a prefix');
        sent.length = 0;
        assert.strictEqual(
            await quiet.dispatch({ bot: fakeBot, parsed: parseChatLine('<Steve> v:help') }),
            false,
            'nothing in game runs a command'
        );
        assert.strictEqual(sent.length, 0);

        // The same commands still answer a raw dispatch: that is what /sudo uses.
        const handled = await quiet.dispatch({
            bot: fakeBot,
            parsed: { username: 'Steve', message: 'help' },
            raw: true
        });
        assert.strictEqual(handled, true);
        assert.match(decodeReply(sent[0]), /^Commands \(\d+\)/);
    });

    await check('a raw dispatch runs as a player and answers both ways', async () => {
        sent.length = 0;
        const lines = [];
        const handled = await registry.dispatch({
            bot: fakeBot,
            parsed: { username: 'VojtaV12', message: 'whoami' },
            raw: true,
            sink: value => lines.push(value)
        });

        assert.strictEqual(handled, true);
        const rawTarget = `/tellraw @p[nbt={UUID:uuid("${fakeBot.uuidFor('VojtaV12')}")}] `;
        assert.ok(sent.some(line => line.startsWith(rawTarget)), 'the player is answered in game');
        assert.strictEqual(lines.length, 1, 'and the same reply reaches the sink');
        assert.match(lines[0], /VojtaV12/);
    });

    await check('help lists a player only the commands their rank has', async () => {
        sent.length = 0;
        await registry.dispatch({ bot: fakeBot, parsed: parseChatLine('<Unranked> v:help') });
        const output = decodeReply(sent[0]);
        assert.match(output, /^Commands \(\d+\)/);
        assert.match(output, /public: .*help/);
        assert.match(output, /public: ai alts /);
        assert.match(output, /public: .*core/, 'the core command is public');
        assert.doesNotMatch(output, /trusted:/, 'no rank above theirs is listed');
        assert.doesNotMatch(output, /admin:/);
        assert.doesNotMatch(output, /identity|servercrash|crashchest/);

        // Everything listed is clickable, so nothing they cannot use is shown.
        const listing = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        const names = listing.filter(part => part.clickEvent).map(part => part.text);
        assert.ok(names.length >= 5);
        for (const name of names) {
            assert.ok(registry.find(name).level <= LEVEL.PUBLIC, `${name} must be within their rank`);
        }

        // Asking about one above them says what it needs, not what it does.
        sent.length = 0;
        await registry.dispatch({ bot: fakeBot, parsed: parseChatLine('<Unranked> v:help filter') });
        assert.match(decodeReply(sent[0]), /filter needs admin; you are public\./);
    });

    await check('an owner sees every rank of command as usable', async () => {
        config.permissions.owner = ['VojtaV12'];
        sent.length = 0;
        await registry.dispatch({ bot: fakeBot, parsed: parseChatLine('<VojtaV12> v:help') });
        const listing = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        for (const name of ['help', 'identity', 'core']) {
            const part = listing.find(entry => entry.text === name);
            assert.ok(part, `${name} should be listed`);
            assert.ok(part.clickEvent, `${name} should be clickable for an owner`);
        }
        assert.ok(listing.filter(part => part.clickEvent).length >= 7);
    });

    await check('help is coloured and clickable', async () => {
        sent.length = 0;
        await registry.dispatch({ bot: fakeBot, parsed: parseChatLine('<Unranked> v:help') });
        const listing = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        assert.ok(Array.isArray(listing), 'help should be a component array');
        assert.ok(listing.some(part => part.color), 'help should be coloured');

        const clicks = listing.filter(part => part.clickEvent?.action === 'suggest_command');
        assert.ok(clicks.length >= 5, 'each listed command should be clickable');
        for (const part of clicks) {
            // Clicking a command opens its help; it never fires the command.
            assert.strictEqual(part.clickEvent.value, `v:help ${part.text}`);
            assert.ok(registry.find(part.text), `${part.text} should be a real command`);
        }

        // A single command explains itself, with its name suggested on click.
        sent.length = 0;
        await registry.dispatch({ bot: fakeBot, parsed: parseChatLine('<Unranked> v:help ping') });
        const detail = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        assert.strictEqual(detail[0].clickEvent.action, 'suggest_command');
        assert.strictEqual(detail[0].clickEvent.value, 'v:ping');
        assert.match(decodeReply(sent[0]), /ping.*latency.*\[public\]/);
    });

    await check('1.21.5+ servers get the SNBT component shape', async () => {
        const modernBot = { ...fakeBot, client: { latency: 12, version: '1.21.5' } };
        sent.length = 0;
        await registry.dispatch({ bot: modernBot, parsed: parseChatLine('<Unranked> v:help') });

        // Clicking only works with the new field names, which is the whole point.
        assert.match(sent[0], /^\/tellraw @p\[nbt=\{UUID:uuid\("[0-9a-f-]+"\)\}\] \[?\{text:'Commands'/);
        assert.match(sent[0], /click_event:\{action:'suggest_command',command:'v:help /);
        assert.match(sent[0], /hover_event:\{action:'show_text',value:\{text:'/);
        assert.ok(!sent[0].includes('clickEvent'), 'the old field name is ignored by 1.21.5+');
        assert.ok(!sent[0].includes('hoverEvent'));

        // Newer numbering still counts as modern.
        const { isModern } = require('../src/minecraft/tellraw');
        for (const version of ['1.21.5', '1.21.6', '1.22', '26.1.2']) {
            assert.strictEqual(isModern(version), true, `${version} should use the modern shape`);
        }
        for (const version of ['1.21.4', '1.21', '1.20.4', '1.8.9']) {
            assert.strictEqual(isModern(version), false, `${version} should use the JSON shape`);
        }
    });

    await check('unknown commands and rank gates reply instead of throwing', async () => {
        assert.match(await run('<Unranked> v:nope'), /Unknown command "nope"/);
        assert.match(await run('<Unranked> v:identity'), /needs a trusted token/);
    });

    await check('a stored rank cannot be borrowed by forged chat on a signing server', async () => {
        // Steve is admin in the store, but this line did not arrive as signed
        // player chat and the server has proven it can sign, so it must not
        // inherit that rank.
        fakeBot.signedChatSeen = true;
        sent.length = 0;
        await registry.dispatch({
            bot: fakeBot,
            parsed: { username: 'Steve', message: 'v:identity Alex' },
            verified: false
        });
        assert.match(sent[0], /needs a trusted token/);

        // The same line with a fresh trusted token is accepted.
        const token = tokens.issue(LEVEL.TRUSTED).token;
        const output = await run(`<Unranked> v:identity ${token} Alex`);
        assert.match(output, /Alex — 069a79f4/);
    });

    await check('servers without chat signing still apply ranks', async () => {
        fakeBot.signedChatSeen = false;
        sent.length = 0;
        await registry.dispatch({
            bot: fakeBot,
            parsed: { username: 'Steve', message: 'v:identity Alex' },
            verified: false
        });
        assert.match(decodeReply(sent[0]), /Alex — 069a79f4/);

        // trustUnsigned: false keeps unsigned chat out even without signing.
        const strict = loadConfig(examplePath);
        strict.bot.prefixes = ['v:'];
        strict.bot.inGamePrefixes = true;
        strict.chat = { trustUnsigned: false };
        const strictRegistry = new CommandRegistry({
            dir: path.join(ROOT, 'src', 'commands'),
            config: strict,
            permissions,
            store,
            logger,
            tokens
        }).loadAll();
        sent.length = 0;
        await strictRegistry.dispatch({
            bot: { ...fakeBot, signedChatSeen: false },
            parsed: { username: 'Steve', message: 'v:identity Alex' },
            verified: false
        });
        assert.match(sent[0], /needs a trusted token/);
    });

    await check('identity shows the whois fields in colour', async () => {
        const lookup = {
            usable: true,
            details: async () => ({
                ips: ['246.37.222.31'],
                source: 'whois {player}',
                fields: {
                    nick: 'VojtaV12',
                    uuid: '2f1d16b9-7337-31d7-997f-acaa527152d9',
                    gamemode: 'creative',
                    health: '20/20',
                    ip: '246.37.222.31',
                    op: 'true'
                }
            })
        };

        sent.length = 0;
        await registry.dispatch({
            bot: { ...fakeBot, ipLookup: lookup },
            parsed: parseChatLine('<Steve> v:identity VojtaV12')
        });
        const parts = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        const text = parts.map(part => part.text).join('');

        assert.match(text, /VojtaV12 — 2f1d16b9/);
        assert.match(text, /whois/);
        assert.match(text, /ip: 246\.37\.222\.31/);
        assert.match(text, /gamemode: creative/);

        // Values carry colour, and a true flag is red rather than green.
        const ip = parts.find(part => part.text === '246.37.222.31');
        assert.strictEqual(ip.color, 'aqua');
        const op = parts.find(part => part.text === 'true');
        assert.strictEqual(op.color, 'red');
    });

    await check('the refill command toggles spam refills', refillCommandCheck);

    await check('trusted commands respond with identity data', async () => {
        const output = await run('<Steve> v:identity Alex');
        assert.match(output, /Alex — 069a79f4/);
        assert.match(output, /rank admin/);
        assert.match(output, /player list/);
    });

    await check('replies are private tellraw, never chat', async () => {
        sent.length = 0;
        await registry.dispatch({ bot: fakeBot, parsed: parseChatLine('<Unranked> v:help') });
        assert.match(sent[0], /^\/tellraw @p\[nbt=\{UUID:uuid\("[0-9a-f-]+"\)\}\] [[{]/);
        assert.match(decodeReply(sent[0]), /Commands \(\d+\)/);
    });

    await check('bot chat routes server commands through the core', () => {
        const spoken = [];
        const packets = [];
        const routingBot = new Bot({
            server: { id: 'routing', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        routingBot.client = {
            chat: text => spoken.push(text),
            write: (name, payload) => packets.push({ name, payload })
        };
        routingBot.state = 'ready';

        // Without a core, nothing is sent at all: chat is not a fallback.
        assert.strictEqual(routingBot.chat('/say hi'), false);
        assert.strictEqual(routingBot.chat('hello world'), false);
        assert.deepStrictEqual(spoken, [], 'the bot never talks in chat');

        const core = new Core({
            bot: routingBot,
            // Nothing of the bot's own is standing here: the fill goes out as
            // chat, one line at a time, because there is nothing else to run it.
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true, chatFallback: true } },
            logger
        });
        routingBot.core = core;
        core.reset({ x: 0, y: 70, z: 0 });
        core.ready = true;

        spoken.length = 0;
        routingBot.chat('/gamemode creative vbot');
        assert.deepStrictEqual(spoken, [], 'server commands must not reach chat');
        assert.strictEqual(packets.length, 1);
        assert.strictEqual(packets[0].name, 'update_command_block');
        assert.strictEqual(packets[0].payload.command, 'gamemode creative vbot');

        // Nothing is standing to run a fill in: the one way left is chat, and it
        // is one line, not one per retry.
        packets.length = 0;
        spoken.length = 0;
        core.refill('damaged');
        assert.strictEqual(spoken.length, 1, 'one chat fill');
        assert.match(spoken[0],
            /^\/fill -?\d+ -?\d+ -?\d+ -?\d+ -?\d+ -?\d+ minecraft:repeating_command_block( replace)?$/,
            'one fill, at the whole core or the mini core');
        assert.strictEqual(packets.length, 0, 'a refill is never routed back through the core');
        core.refill('damaged', { force: true });
        assert.strictEqual(spoken.length, 1, 'a fill is not repeated while the last one is out');
        core.destroy();
    });

    await check('colour codes in replies become components', () => {
        const { colorize } = require('../src/minecraft/tellraw');
        const parts = colorize('&aok &7- &c12ms');
        assert.deepStrictEqual(parts, [
            { text: 'ok ', color: 'green' },
            { text: '- ', color: 'gray' },
            { text: '12ms', color: 'red' }
        ]);
        assert.strictEqual(colorize('plain text'), null);

        sent.length = 0;
        registry.reply(fakeBot, 'Unranked', '&aDone &lbold');
        const payload = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        // A format code keeps the colour in effect, like in game.
        assert.deepStrictEqual(payload, [
            { text: 'Done ', color: 'green' },
            { text: 'bold', color: 'green', bold: true }
        ]);
    });

    await check('click tokens run an action as the player who clicked', async () => {
        const { ClickTokens } = require('../src/clicktokens');
        const clicks = new ClickTokens({ logger });
        const seen = [];
        const token = clicks.register('selftest', async clicker => seen.push(clicker));

        assert.match(token, /^\/random value \d+\.\.\d+$/);
        assert.ok(clicks.resolve(token), 'a fresh token resolves');

        assert.strictEqual(clicks.handle('Steve issued server command: Hans /random value 1..2'), false);
        assert.strictEqual(clicks.handle(`Steve issued server command: ${token}`), true);
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.deepStrictEqual(seen.map(clicker => clicker.name), ['Steve']);

        // Unknown numbers do nothing, and a button source can be dropped.
        assert.strictEqual(clicks.handle('Steve issued server command: /random value 7..8'), false);
        assert.strictEqual(clicks.invalidate('selftest'), 1);
        assert.strictEqual(clicks.handle(`Steve issued server command: ${token}`), false);
        clicks.destroy();
    });

    await check('suggestions become working buttons automatically', async () => {
        const { ClickTokens } = require('../src/clicktokens');
        const clicks = new ClickTokens({
            logger,
            uuidFor: () => null,
            onCommand: (suggestion, clicker) => registry.dispatch({
                bot: { ...fakeBot, clickTokens: clicks },
                parsed: { username: clicker.name, message: suggestion, uuid: null },
                verified: false
            })
        });
        const clickBot = { ...fakeBot, clickTokens: clicks };

        sent.length = 0;
        await registry.dispatch({ bot: clickBot, parsed: parseChatLine('<Unranked> v:help') });
        const parts = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);

        const helpPart = parts.find(part => part.text === 'help');
        assert.ok(helpPart, 'help is listed');
        assert.strictEqual(helpPart.clickEvent.action, 'run_command', 'a suggestion becomes a button');
        assert.match(helpPart.clickEvent.value, /^\/random value \d+\.\.\d+$/);
        assert.ok(
            !parts.some(part => part.clickEvent?.action === 'suggest_command'),
            'nothing is left as a suggestion'
        );

        // Clicking opens that command's help as the player it was sent to.
        sent.length = 0;
        assert.strictEqual(clicks.handle(`Unranked issued server command: ${helpPart.clickEvent.value}`), true);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.match(decodeReply(sent[0]), /v:help \[command\]/);
        assert.match(decodeReply(sent[0]), /List the commands you can use/);

        clicks.destroy();
    });

    await check('a normal command does not execute any click token', async () => {
        const { ClickTokens } = require('../src/clicktokens');
        const ran = [];
        const clicks = new ClickTokens({
            logger,
            uuidFor: () => null,
            onCommand: (suggestion, clicker) => ran.push(`${clicker.name}:${suggestion}`)
        });
        const clickBot = { ...fakeBot, clickTokens: clicks };

        config.chat.broadcastPublic = true;
        try {
            sent.length = 0;
            await registry.dispatch({ bot: clickBot, parsed: parseChatLine('<Unranked> v:help') });
            assert.ok(sent[0]?.startsWith('/bcmm '), 'a public command goes out as a broadcast');
            const match = /<click:run_command:'(\/random value \d+\.\.\d+)'>/.exec(sent[0]);
            assert.ok(match, 'the broadcast carries a click token');

            // The bot sees its own broadcast line. It is not a click.
            assert.strictEqual(clicks.handle(sent[0]), false);
            await new Promise(resolve => setTimeout(resolve, 10));
            assert.deepStrictEqual(ran, [], 'no click action ran');

            // A real click by another player still runs as that player.
            assert.strictEqual(clicks.handle(`Alex issued server command: ${match[1]}`), true);
            await new Promise(resolve => setTimeout(resolve, 10));
            assert.strictEqual(ran.length, 1, 'the real click ran once');
            assert.match(ran[0], /^Alex:v:help\b/, 'the click ran as the player who clicked');
        } finally {
            config.chat.broadcastPublic = false;
            clicks.destroy();
        }
    });

    await check('a click token only answers for the player it was sent to', async () => {
        const { ClickTokens } = require('../src/clicktokens');
        const clicks = new ClickTokens({ logger, uuidFor: () => null });

        const ran = [];
        const token = clicks.register('help', player => ran.push(player.name), { player: 'Steve' });

        // Someone else naming the token is not the player it was issued to.
        assert.strictEqual(clicks.handle(`Alex issued server command: ${token}`), false);
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.deepStrictEqual(ran, []);

        assert.strictEqual(clicks.handle(`Steve issued server command: ${token}`), true);
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.deepStrictEqual(ran, ['Steve']);

        // The echo line carries the shown name, which may be a nick or a renamed
        // profile; the account behind it is still the player it was sent to.
        const accounts = new ClickTokens({
            logger,
            uuidFor: () => null,
            accountFor: name => (String(name).toLowerCase() === 'nickname' ? 'steve' : name)
        });
        const nickRan = [];
        const nickToken = accounts.register('help', player => nickRan.push(player.name), { player: 'Steve' });
        assert.strictEqual(accounts.handle(`NickName issued server command: ${nickToken}`), true);
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.deepStrictEqual(nickRan, ['NickName'], 'a nick of the same account may click');
        accounts.destroy();

        clicks.destroy();
    });

    await check('clicking a help entry opens that command\'s help as the clicker', async () => {
        const { ClickTokens } = require('../src/clicktokens');
        const clicks = new ClickTokens({
            logger,
            uuidFor: name => bot.uuidFor(name),
            onCommand: (suggestion, clicker) => registry.dispatch({
                bot: { ...fakeBot, clickTokens: clicks },
                parsed: { username: clicker.name, message: suggestion, uuid: clicker.uuid },
                verified: false,
                trustedClicker: true
            })
        });
        const clickBot = { ...fakeBot, clickTokens: clicks };

        sent.length = 0;
        await registry.dispatch({ bot: clickBot, parsed: parseChatLine('<VojtaV12> v:help') });
        const parts = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);

        const entryPart = parts.find(part => part.text === 'core');
        assert.ok(entryPart, 'the owner sees the core entry');
        assert.strictEqual(entryPart.clickEvent.action, 'run_command', 'the entry is a real button');

        // Clicking it runs help for that command, not the command itself.
        sent.length = 0;
        assert.strictEqual(clicks.handle(`VojtaV12 issued server command: ${entryPart.clickEvent.value}`), true);
        await new Promise(resolve => setTimeout(resolve, 20));
        const helpReply = decodeReply(sent[0]);
        assert.match(helpReply, /v:core \[status/);
        assert.match(helpReply, /Run a command through the core/);
        assert.match(helpReply, /\[public\]/, 'the clicker sees the rank of the command');

        // A button that runs a privileged command keeps the clicker's rank: an
        // owner is still the owner when they click.
        const statusBot = {
            ...clickBot,
            core: { miniStatusParts: () => [{ text: 'mini core ready', color: 'green' }] }
        };
        const statusToken = clicks.register('core', clicker => registry.dispatch({
            bot: statusBot,
            parsed: { username: clicker.name, message: 'v:core status', uuid: clicker.uuid },
            verified: false,
            trustedClicker: true
        }));

        sent.length = 0;
        clicks.handle(`VojtaV12 issued server command: ${statusToken}`);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.match(decodeReply(sent[0]), /mini core ready/);
        assert.ok(!/token/.test(decodeReply(sent[0])), 'an owner click is not asked for a token');

        clicks.destroy();
    });

    await check('core status, core and cb describe the mini core, not the main area', async () => {
        const core = new Core({
            bot: {
                client: { version: '1.20.4' },
                position: { x: 0, y: 70, z: 0 },
                write: () => true,
                chat: () => true,
                log: logger
            },
            config: {
                enabled: true,
                name: '{"text":"vbot","color":"green"}',
                area: { size: 2, y: 64 },
                minicore: { method: 'fill' },
                refill: { enabled: true, miniSize: 3, miniName: '{"text":"minicore","color":"green"}' }
            },
            logger
        });
        core.reset({ x: 0, y: 70, z: 0 });
        assert.strictEqual(core.fillItem.side, 3, 'the cube is the size the config asks for');

        // One cell of the cube is shown by the server, so the status says so.
        const CMD_STATE = require('minecraft-data')('1.20.4').blocksByName.command_block.defaultState;
        core.fillItem.noteBlockChange({ location: { x: -1, y: 72, z: -1 }, type: CMD_STATE });

        const statusBot = { ...fakeBot, core };
        for (const text of ['v:core status', 'v:core', 'v:cb']) {
            sent.length = 0;
            await registry.dispatch({ bot: statusBot, parsed: parseChatLine(`<VojtaV12> ${text}`) });
            const line = decodeReply(sent[0]);
            assert.match(line, /mini core 3\^3/, `${text} says it is the mini core`);
            assert.doesNotMatch(line, /at -?\d+ -?\d+ -?\d+/, `${text} keeps the cube's position out of chat`);
            assert.match(line, /1\/27 standing/, `${text} says how much of it stands`);
            assert.doesNotMatch(line, /2\^3 at 0 64 0/, `${text} does not describe the main area`);
        }

        // The name is the one the cube is filled with, with the gradient the
        // status line has always used.
        const parts = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        const name = parts.filter(part => part.color?.startsWith('#'));
        assert.strictEqual(name.map(part => part.text).join(''), 'minicore', 'the cube\'s own name is shown');

        core.destroy();
    });

    await check('ip parsing only accepts real addresses', () => {
        const { parseIps, parseUuid, looksLikeIp, lookupCommand } = require('../src/ip');
        assert.deepStrictEqual(parseIps('Steve joined from 1.2.3.4'), ['1.2.3.4']);
        assert.deepStrictEqual(parseIps('server version 1.21.4'), [], 'a version is not an address');
        assert.deepStrictEqual(parseIps('no address here'), []);

        // Servers that mask addresses keep the shape; it is still a bucket.
        assert.deepStrictEqual(parseIps('IP: 1.2.3.x'), ['1.2.3.x']);
        assert.deepStrictEqual(parseIps('IP: 1.2.3.**'), ['1.2.3.**']);
        assert.strictEqual(looksLikeIp('1.2.3.*'), true);
        assert.strictEqual(looksLikeIp('1.2.3.x'), true);
        assert.strictEqual(looksLikeIp('1.2.3.4'), true);
        assert.strictEqual(looksLikeIp('1.21.4'), false);
        assert.strictEqual(looksLikeIp('Steve'), false);
        // The real /whois reply, as the screenshot shows it.
        const whois = [
            '----- Whois: VojtaV12 -----',
            '- Nick: VojtaV12',
            '- UUID: 2f1d16b9-7337-31d7-997f-acaa527152d9',
            '- Location: (world, 29,999,955.1, 29,999,938)',
            '- Playtime: now',
            '- IP Address: /246.37.222.31',
            '- Speed: 0.2'
        ].join('\n');
        assert.deepStrictEqual(parseIps(whois), ['246.37.222.31'], 'the leading slash is not part of it');
        assert.strictEqual(parseUuid(whois), '2f1d16b9-7337-31d7-997f-acaa527152d9');

        assert.strictEqual(lookupCommand('seen {player}', 'Steve'), 'seen Steve');
        assert.strictEqual(lookupCommand('/seen {PLAYER}', 'Steve'), 'seen Steve');
        assert.strictEqual(lookupCommand('', 'Steve'), null);
    });

    await check('whois fields are read, and seen is the fallback', async () => {
        const { parseWhois } = require('../src/ip');
        const { IpLookup } = require('../src/iplookup');

        const whoisText = [
            '----- Whois: VojtaV12 -----',
            '- Nick: VojtaV12',
            '- UUID: 2f1d16b9-7337-31d7-997f-acaa527152d9',
            '- Health: 20/20',
            '- Hunger: 20/20 (+4 saturation)',
            '- Exp: 0 (Level 0)',
            '- Playtime: now',
            '- Money: $0',
            '- IP Address: /246.37.222.31',
            '- Gamemode: creative',
            '- God mode: false',
            '- OP: true',
            '- Fly mode: true (not flying)',
            '- Speed: 0.2',
            '- AFK: false',
            '- Muted: false',
            '- Location: (world, 29,999,955.1, 29,999,938)'
        ].join('\n');

        const fields = parseWhois(whoisText);
        assert.strictEqual(fields.nick, 'VojtaV12');
        assert.strictEqual(fields.ip, '246.37.222.31');
        assert.strictEqual(fields.gamemode, 'creative');
        assert.strictEqual(fields.hunger, '20/20 (+4 saturation)');
        assert.strictEqual(fields.op, 'true');
        assert.strictEqual(fields.uuid, '2f1d16b9-7337-31d7-997f-acaa527152d9');
        assert.ok(!('bad' in parseWhois('- Something else: 1')));

        // whois answers nothing, so seen is asked instead.
        const asked = [];
        const bot = {
            state: 'ready',
            online: new Map(),
            uuidFor: () => null,
            core: {
                ready: true,
                runTracked: async command => {
                    asked.push(command);
                    return command.startsWith('whois') ? null : 'FallbackGuy is 1.2.3.4';
                }
            }
        };
        const lookup = new IpLookup({
            bot,
            store,
            config: { lookupCommand: 'whois {player}', fallbackCommand: 'seen {player}' },
            logger
        });

        const result = await lookup.query('FallbackGuy');
        assert.deepStrictEqual(asked, ['whois FallbackGuy', 'seen FallbackGuy']);
        assert.deepStrictEqual(result.ips, ['1.2.3.4']);
        assert.strictEqual(result.source, 'seen {player}');
        lookup.destroy();
    });

    await check('viaver gives each player a last known version', async () => {
        const { parseViaver, VersionLookup } = require('../src/versions');

        const parker = '[Parker2991] UUID: 8575b68d-a667-3877-97b1-3cd78404bc9d9\n' +
            'Client protocol: 26.3 Server protocol: 26.3 Client: false';
        assert.deepStrictEqual(parseViaver(parker, 'Parker2991'), {
            name: 'Parker2991',
            client: '26.3',
            server: '26.3',
            viaClient: 'false'
        });

        const both = `${parker}\n[znq] UUID: 276f92b0-2e1d-8d9d-9d0d-3531bb562bf0\n` +
            'Client protocol: 1.21.4 Server protocol: 26.3 Client: false';
        assert.strictEqual(parseViaver(both, 'znq').client, '1.21.4', 'the name above the line picks it');
        assert.strictEqual(parseViaver(both, 'nobody'), null, 'never another player\'s line');
        assert.strictEqual(parseViaver('nothing here', 'Steve'), null);

        const asked = [];
        const versionBot = {
            state: 'ready',
            online: new Map([['steve', { name: 'Steve' }]]),
            core: {
                ready: true,
                runTracked: async (command, options) => {
                    asked.push({ command, options });
                    return 'Client protocol: 26.3 Server protocol: 26.3 Client: false';
                }
            }
        };
        const versions = new VersionLookup({ bot: versionBot, store, config: { gapMs: 5 }, logger });

        assert.strictEqual(versions.queue('Steve'), true);
        await new Promise(resolve => setTimeout(resolve, 80));
        assert.deepStrictEqual(asked.map(entry => entry.command), ['viaver player Steve']);
        assert.strictEqual(store.getPlayer('Steve').version, '26.3', 'the version is kept on the player row');
        assert.strictEqual(versions.versionFor('Steve').version, '26.3');

        assert.strictEqual(versions.rescan(), 1, 'an online player is looked at again');
        await new Promise(resolve => setTimeout(resolve, 80));
        assert.strictEqual(asked.length, 2, 'a rescan asks even though the cache has an answer');

        versions.destroy();
    });

    await check('ping reads a player latency from /ms', async () => {
        const { parsePing, PingLookup } = require('../src/ping');

        assert.strictEqual(parsePing('VojtaV12 has 42ms ping'), 42);
        assert.strictEqual(parsePing('Ping: 74 ms'), 74);
        assert.strictEqual(parsePing('32ms - 44ms'), 44, 'the last value is the current one');
        assert.strictEqual(parsePing('ping 91'), 91);
        assert.strictEqual(parsePing('no numbers here'), null);

        const asked = [];
        const pingBot = {
            core: {
                ready: true,
                runTracked: async command => (asked.push(command), "VojtaV12's ping is 55ms.")
            }
        };
        const lookup = new PingLookup({ bot: pingBot, config: { gapMs: 5 }, logger });

        const found = await lookup.lookup('VojtaV12', { force: true });
        assert.deepStrictEqual(asked, ['ms VojtaV12'], 'the command form is /ms <player>');
        assert.strictEqual(found.ms, 55);
        assert.strictEqual(lookup.msFor('VojtaV12').ms, 55, 'the answer is kept for a hover');
        assert.strictEqual(await lookup.lookup('bad name!'), null, 'only a real name is asked for');
        lookup.destroy();
    });

    await check('ping <player> asks the server every time it runs', async () => {
        const { PingLookup } = require('../src/ping');
        const asked = [];
        const pingBot = {
            client: { latency: 12, version: '1.21.4' },
            core: {
                ready: true,
                runTracked: async command => (asked.push(command), "Steve's ping is 81ms.")
            }
        };
        const lookup = new PingLookup({ bot: pingBot, config: { gapMs: 5 }, logger });

        const line = await runWith('<VojtaV12> v:ping Steve', {}, { pingLookup: lookup });
        assert.match(line, /Steve's ping is 81ms/);
        assert.deepStrictEqual(asked, ['ms Steve']);

        await runWith('<VojtaV12> v:ping Steve', {}, { pingLookup: lookup });
        assert.strictEqual(asked.length, 2, 'a second ping re-reads it instead of the cache');
        lookup.destroy();

        const off = await runWith('<VojtaV12> v:ping Nick');
        assert.match(off, /off in config/, 'a missing lookup says so');
    });

    await check('every online player is rescanned on an interval', async () => {
        const { IpLookup } = require('../src/iplookup');
        const asked = [];
        const lookupBot = {
            state: 'ready',
            online: new Map([
                ['steve', { name: 'Steve', uuid: null }],
                ['alex', { name: 'Alex', uuid: null }]
            ]),
            core: {
                ready: true,
                runTracked: async command => {
                    asked.push(command);
                    return 'IP: 1.2.3.4';
                }
            },
            uuidFor: () => null
        };

        const scan = new IpLookup({
            bot: lookupBot,
            store,
            config: { lookupCommand: 'seen {player}', gapMs: 5 },
            logger
        });

        assert.strictEqual(scan.rescan(), 2, 'both online players are queued');
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.deepStrictEqual(asked.sort(), ['seen Alex', 'seen Steve']);

        // A whois reply also gives the uuid, which is stored when the player
        // list never supplied one.
        const whoisBot = {
            ...lookupBot,
            core: {
                ready: true,
                runTracked: async () => '- UUID: 2f1d16b9-7337-31d7-997f-acaa527152d9\n- IP Address: /246.37.222.31'
            }
        };
        const whois = new IpLookup({
            bot: whoisBot,
            store,
            config: { lookupCommand: 'whois {player}' },
            logger
        });
        assert.deepStrictEqual(await whois.lookup('WhoisGuy'), ['246.37.222.31']);
        assert.strictEqual(store.getPlayer('WhoisGuy').uuid, '2f1d16b9-7337-31d7-997f-acaa527152d9');
        assert.strictEqual(store.ipsFor('WhoisGuy')[0].ip, '246.37.222.31');
        whois.destroy();

        // A second rescan happens even though the answers are cached.
        asked.length = 0;
        assert.strictEqual(scan.rescan(), 2);
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.strictEqual(asked.length, 2, 'a rescan is not skipped by the cache');

        scan.destroy();
    });

    await check('alts links accounts through their addresses', async () => {
        store.recordIp('Steve', '1.2.3.4', offlineUuid('Steve'));
        store.recordIp('Alex', '1.2.3.4', offlineUuid('Alex'));
        store.recordIp('Alex', '5.6.7.8', offlineUuid('Alex'));

        const lookup = {
            usable: true,
            historyFor: name => store.ipsFor(name),
            ipFor: name => store.ipsFor(name)[0]?.ip ?? null,
            lookup: async () => ['1.2.3.4']
        };
        const altsBot = {
            ...fakeBot,
            ipLookup: lookup,
            online: new Map([['alex', { name: 'Alex', uuid: offlineUuid('Alex') }]])
        };

        const run = async message => {
            sent.length = 0;
            await registry.dispatch({ bot: altsBot, parsed: parseChatLine(message) });
            return decodeReply(sent[0]);
        };

        const playerView = await run('<VojtaV12> v:alts Steve');
        assert.match(playerView, /alts Steve/);
        assert.match(playerView, /1\.2\.3\.4/);
        assert.match(playerView, /Alex/, 'the other account on that address is listed');

        const ipView = await run('<VojtaV12> v:alts 5.6.7.8');
        assert.match(ipView, /1 account/);
        assert.match(ipView, /Alex/);
        assert.match(ipView, /online/, 'an online account is marked');

        // Public, like the reference bot's: anyone may look at a cluster.
        assert.match(await run('<Unranked> v:alts Steve'), /alts Steve — 1 address/);
    });

    await check('alts shows the last known version on a name hover', async () => {
        const alts = require('../src/commands/alts');

        store.recordIp('VersionGuy', '10.9.9.9');
        store.recordIp('VersionAlt', '10.9.9.9');
        store.recordVersion('VersionGuy', '26.3');
        store.recordVersion('VersionAlt', '1.21.4');
        store.recordServer('VersionGuy', 'kaboom');

        let parts = null;
        const ctx = {
            args: ['VersionGuy'],
            prefix: 'v\\',
            store,
            resolveName: name => Promise.resolve(name),
            reply: value => { parts = value; },
            bot: {
                online: new Map(),
                store,
                ipLookup: { usable: false, historyFor: name => store.ipsFor(name) },
                versions: {
                    versionFor: name => {
                        const player = store.getPlayer(name);
                        return player?.version ? { version: player.version, at: player.version_at } : null;
                    }
                }
            }
        };

        await alts.execute(ctx);

        const guy = parts.find(part => part && part.text === 'VersionGuy');
        assert.match(guy.hover.text, /last known version: 26\.3/);
        assert.match(guy.hover.text, /last seen on: kaboom/, 'and where they were last seen');
        const alt = parts.find(part => part && part.text === 'VersionAlt');
        assert.match(alt.hover.text, /last known version: 1\.21\.4/, 'the other account shows its own');
        assert.doesNotMatch(alt.hover.text, /26\.3/);
        assert.doesNotMatch(alt.hover.text, /last seen on/, 'and not the other account\'s server');
    });

    await check('alts pages long lists instead of capping them', async () => {
        const alts = require('../src/commands/alts');
        const ip = '7.7.7.7';
        for (let i = 0; i < 12; i++) store.recordIp(`Page${i}`, ip);
        for (let i = 0; i < 9; i++) store.recordIp('ManyIps', `9.9.9.${i}`);

        let parts = null;
        const run = async args => {
            parts = null;
            await alts.execute({
                args,
                prefix: 'v\\',
                store,
                resolveName: name => Promise.resolve(name),
                reply: value => { parts = value; },
                bot: {
                    online: new Map(),
                    store,
                    ipLookup: { usable: false, historyFor: name => store.ipsFor(name) }
                }
            });
            return parts;
        };
        const names = list => (list || []).filter(part => part && /^Page\d+$/.test(part.text || ''));

        const first = await run(['7.7.7.7', '1']);
        assert.match(first[2].text, /12 account\(s\), page 1\/2/);
        assert.strictEqual(names(first).length, 10, 'ten accounts on the first page');
        assert.strictEqual(first.find(part => part.text === ' ▶').click.value, 'v\\alts 7.7.7.7 2',
            'the arrow runs the next page');

        const second = await run(['7.7.7.7', '2']);
        assert.match(second[2].text, /page 2\/2/);
        assert.strictEqual(names(second).length, 2, 'the rest are on page two, not dropped');
        assert.strictEqual(second.find(part => part.text === '◀ ').click.value, 'v\\alts 7.7.7.7 1',
            'and the other arrow goes back');

        // A player's addresses page the same way instead of stopping at eight.
        const playerFirst = await run(['ManyIps', '1']);
        assert.match(playerFirst[2].text, /9 address\(es\), page 1\/2/);
        assert.strictEqual(playerFirst.filter(part => part && /^9\.9\.9\./.test(part.text || '')).length, 8);
        const playerSecond = await run(['ManyIps', '2']);
        assert.strictEqual(playerSecond.filter(part => part && /^9\.9\.9\./.test(part.text || '')).length, 1,
            'the ninth address is on page two');
    });

    await check('alts stays inside the server it runs on', async () => {
        const alts = require('../src/commands/alts');

        // The same player is masked one way on kaboom and another on norat, and
        // OtherOnly was seen on norat alone.
        store.recordServerIp('SplitGuy', 'kaboom', '172.16.0.1');
        store.recordServerIp('SplitGuy', 'norat', '172.16.9.9');
        store.recordServerIp('SplitAlt', 'kaboom', '172.16.0.1');
        store.recordServerIp('SplitAlt', 'norat', '172.16.9.9');
        store.recordServerIp('OtherOnly', 'norat', '172.16.9.9');

        const view = async (args, id) => {
            let parts = null;
            await alts.execute({
                args,
                prefix: 'v\\',
                store,
                resolveName: name => Promise.resolve(name),
                reply: value => { parts = value; },
                bot: { id, store, online: new Map(), ipLookup: { usable: false } }
            });
            return parts;
        };
        const texts = parts => (parts || []).map(part => String(part?.text ?? '')).join('');

        const kaboom = texts(await view(['SplitGuy'], 'kaboom'));
        assert.match(kaboom, /172\.16\.0\.1/);
        assert.match(kaboom, /SplitAlt/, 'the account on this address is listed');
        assert.doesNotMatch(kaboom, /172\.16\.9\.9/, 'another server\'s mask is not shown');
        assert.doesNotMatch(kaboom, /OtherOnly/);

        const norat = texts(await view(['SplitGuy'], 'norat'));
        assert.match(norat, /172\.16\.9\.9/);
        assert.match(norat, /OtherOnly/);
        assert.doesNotMatch(norat, /172\.16\.0\.1/);

        const kaboomIp = texts(await view(['172.16.9.9'], 'kaboom'));
        assert.match(kaboomIp, /nobody seen on kaboom/, 'an address from another server matches nobody');
        assert.doesNotMatch(kaboomIp, /SplitGuy/);
    });

    await check('find answers with the live server, then the last one seen', async () => {
        const find = require('../src/commands/find');

        store.recordServer('FindGuy', 'kaboom');
        store.recordServer('FindGuy', 'norat');
        // The newest row is the server they were last seen on.
        store.db
            .prepare('UPDATE player_servers SET last_seen = ? WHERE name_key = ? AND server_id = ?')
            .run(Date.now() - 3600000, 'findguy', 'kaboom');
        assert.deepStrictEqual(
            store.serversFor('FindGuy').map(row => row.server_id),
            ['norat', 'kaboom']
        );

        const replies = [];
        const run = async (argString, bots) => {
            replies.length = 0;
            await find.execute({
                argString,
                prefix: 'v\\',
                store,
                bots: new Map(bots),
                reply: value => replies.push(value)
            });
            const last = replies.at(-1);
                return typeof last === 'string' ? last : JSON.stringify(last);
        };

        // The address is stored next to the server that reported it.
        store.recordServerIp('FindGuy', 'kaboom', '1.1.1.1');
        store.recordServerIp('FindGuy', 'norat', '2.2.2.2');

        const online = await run('FindGuy', [[
            'kaboom', { id: 'kaboom', store, online: new Map([['findguy', { name: 'FindGuy' }]]) }
        ]]);
        assert.match(online, /is on /, 'a live player answers with where they are');
        assert.match(online, /kaboom/);
        assert.match(online, /1\.1\.1\.1/, 'with the address they are there from');
        assert.doesNotMatch(online, /norat/, 'the live answer is the only server named');
        assert.doesNotMatch(online, /2\.2\.2\.2/, 'and only its own server\'s address');

        const offline = await run('FindGuy', [['norat', { id: 'norat', online: new Map() }]]);
        assert.match(offline, /was last seen on /, 'otherwise the newest recorded server');
        assert.match(offline, /norat/);
        assert.match(offline, /from /);
        assert.match(offline, /2\.2\.2\.2/, 'with the address recorded on that server');
        assert.match(offline, /also seen on /, 'with the other servers behind it');
        assert.match(offline, /kaboom/);
        assert.match(offline, /1\.1\.1\.1/, 'and that server\'s address');

        assert.match(await run('NobodyAtAll', []), /No record of NobodyAtAll/);
        assert.match(await run('', []), /v\\find <player>/);
    });

    await check('seen is find, and another server still counts as online', async () => {
        const seen = require('../src/commands/find');

        store.recordServer('SeenGuy', 'kaboom');

        const replies = [];
        const run = async (argString, bots) => {
            replies.length = 0;
            await seen.execute({
                argString,
                prefix: 'v\\',
                store,
                resolveName: name => Promise.resolve(name),
                bots: new Map(bots),
                reply: value => replies.push(value)
            });
            const last = replies.at(-1);
            return typeof last === 'string'
                ? last
                : (last || []).map(part => part?.text ?? '').join('');
        };

        // Online somewhere other than the bot the command was typed on.
        const live = await run('SeenGuy', [
            ['norat', { id: 'norat', online: new Map([['seenguy', { name: 'SeenGuy' }]]) }]
        ]);
        assert.match(live, /is on /, 'another server still counts as online');
        assert.match(live, /norat/);

        const stored = await run('SeenGuy', []);
        assert.match(stored, /was last seen on kaboom/, 'the stored record names its server');

        assert.match(await run('NobodyAtAll2', []), /No record of NobodyAtAll2/);
        assert.match(await run('', []), /v\\find <player>/);
    });

    await check('slow work says it is running before the answer arrives', async () => {
        const { withNotice } = require('../src/notice');
        const replies = [];
        const ctx = { reply: value => replies.push(String(value)) };

        const slow = await withNotice(ctx, 'working...', async () => {
            await new Promise(resolve => setTimeout(resolve, 30));
            return 'done';
        }, 5);
        assert.strictEqual(slow, 'done', 'the work still returns its own result');
        assert.deepStrictEqual(replies, ['working...'], 'the notice lands while the work is still running');

        replies.length = 0;
        const fast = await withNotice(ctx, 'working...', async () => 'fast', 5);
        assert.strictEqual(fast, 'fast');
        assert.deepStrictEqual(replies, [], 'fast work stays one message');

        // A failure clears the timer too, so an error is never followed by a
        // stale notice.
        replies.length = 0;
        await assert.rejects(withNotice(ctx, 'working...', async () => {
            await new Promise(resolve => setTimeout(resolve, 20));
            throw new Error('nope');
        }, 5));
        assert.deepStrictEqual(replies, ['working...']);
    });

    await check('the tab list tracks who is online, not just who was seen', () => {
        bot.online.clear();
        bot.known.clear();

        // 1.19.3+ shape: the name lives under "player".
        bot.handlePlayerInfo({
            actions: ['add_player'],
            entries: [
                { uuid: offlineUuid('Tabby'), player: { name: 'Tabby' } },
                { uuid: offlineUuid('Tabbo'), player: { name: 'Tabbo' } }
            ]
        });
        assert.strictEqual(bot.online.size, 2, 'both players are online');

        // A reconnect repeats the same names; they must stay listed even though
        // their identity is already known.
        bot.handlePlayerInfo({
            actions: ['add_player'],
            entries: [{ uuid: offlineUuid('Tabby'), player: { name: 'Tabby' } }]
        });
        assert.strictEqual(bot.online.size, 2, 'already known players are still online');

        // Older protocol: removal arrives as action 4.
        bot.handlePlayerInfo({ action: 4, data: [{ uuid: offlineUuid('Tabbo'), name: 'Tabbo' }] });
        assert.deepStrictEqual([...bot.online.keys()], ['tabby']);

        // 1.19.3+ hides a player with update_listed and a uuid only.
        bot.handlePlayerInfo({
            actions: ['update_listed'],
            entries: [{ uuid: offlineUuid('Tabby'), listed: false }]
        });
        assert.strictEqual(bot.online.size, 0, 'a hidden player leaves the list');
        bot.online.clear();
    });

    await check('the selector scan finds players the tab list hides', async () => {
        bot.online.clear();
        bot.listed.clear();

        bot.handlePlayerInfo({
            actions: ['add_player'],
            entries: [
                { uuid: offlineUuid('ScanA'), player: { name: 'ScanA' } },
                { uuid: offlineUuid('ScanB'), player: { name: 'ScanB' } }
            ]
        });

        // ScanB vanishes: the tab list drops them, the selector still sees them.
        bot.handlePlayerInfo({
            actions: ['update_listed'],
            entries: [{ uuid: offlineUuid('ScanB'), listed: false }]
        });
        assert.ok(!bot.online.has('scanb'), 'a hidden player leaves the tab list');

        assert.strictEqual(bot.notePlayerList('Player_shit: ScanA, ScanB'), true);
        assert.deepStrictEqual([...bot.online.keys()].sort(), ['scana', 'scanb']);

        // Command spy echoes the command itself; that payload is not a player.
        const before = bot.online.size;
        assert.strictEqual(bot.notePlayerList(
            'vbot issued server command: /tellraw vbot {"text":"Player_shit: ","extra":[{"selector":"@a"}]}'
        ), false);
        assert.strictEqual(bot.online.size, before, 'the tellraw payload is not a name list');
        assert.strictEqual(bot.online.get('scanb').vanished, true);
        assert.strictEqual(bot.online.get('scana').vanished, false);

        // The scan is sent to the bot alone, and asks @a who is there.
        const scans = [];
        const scanBot = new Bot({
            server: { id: 'scan', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        scanBot.state = 'ready';
        scanBot.chat = message => (scans.push(message), true);
        assert.strictEqual(scanBot.scanOnline(), true);
        assert.match(scans[0], /^\/tellraw vbot /, 'the slash is what makes it a command');
        assert.match(scans[0], /"selector":"@a"/);
        scanBot.destroy();

        // With a core up, the same scan is written into a block instead of chat.
        const routed = [];
        const routedBot = new Bot({
            server: { id: 'routed', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        routedBot.state = 'ready';
        routedBot.client = { chat: message => (scans.push(message), true) };
        routedBot.core = {
            ready: true,
            run: command => (routed.push(command), { x: 0, y: 0, z: 0 }),
            destroy: () => {}
        };
        scans.length = 0;
        assert.strictEqual(routedBot.scanOnline(), true);
        assert.deepStrictEqual(scans, [], 'the scan must not go out as chat');
        assert.match(routed[0], /^tellraw vbot /);
        routedBot.destroy();

        // And the listing shows the vanished player rather than hiding them.
        sent.length = 0;
        await registry.dispatch({
            bot: { ...fakeBot, online: bot.online },
            parsed: parseChatLine('<Unranked> v:list')
        });
        const listing = JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        const text = listing.map(part => part.text).join('');
        assert.match(text, /ScanB/);
        assert.match(text, /\(vanish\)/);
        assert.match(text, /1 vanished/);

        bot.online.clear();
        bot.listed.clear();
    });

    await check('list pages through the players the tab list reported', async () => {
        const online = new Map();
        for (let index = 0; index < 10; index++) {
            const name = `Player${index}`;
            online.set(name.toLowerCase(), { name, uuid: offlineUuid(name) });
        }
        const { ClickTokens } = require('../src/clicktokens');
        const clicks = new ClickTokens({ logger, uuidFor: () => null, onCommand: () => {} });
        const listBot = {
            ...fakeBot,
            online,
            clickTokens: clicks,
            ipLookup: { ipFor: () => '1.2.3.4' }
        };

        const show = async message => {
            sent.length = 0;
            await registry.dispatch({ bot: listBot, parsed: parseChatLine(message) });
            return JSON.parse(/^\/tellraw \S+ (.*)$/s.exec(sent[0])[1]);
        };

        const first = await show('<Unranked> v:list');
        const text = parts => parts.map(part => part.text).join('');
        assert.match(text(first), /Online \(10/, 'the header counts everyone');
        assert.match(text(first), /page 1\/2|\(10, page 1\/2\)/);
        // One page of eight: each UUID copies itself, each name opens its addresses.
        assert.strictEqual(first.filter(part => part.clickEvent?.action === 'copy_to_clipboard').length, 8);
        assert.strictEqual(first.filter(part => part.text === ' - ').length, 8);
        const nameButton = first.find(part => part.text === 'Player1');
        assert.strictEqual(nameButton.clickEvent.action, 'run_command', 'the name is a button');

        // The name hover carries the uuid and the address together.
        const firstRow = first.find(part => part.text === 'Player0');
        assert.ok(firstRow, 'the first player is listed');
        assert.match(firstRow.hoverEvent.contents.text, /ip: 1\.2\.3\.4/);
        assert.match(firstRow.hoverEvent.contents.text, new RegExp(offlineUuid('Player0')));

        // The arrow is a suggestion, which the registry turns into a real button.
        const next = first.find(part => part.text === ' ▶');
        assert.ok(next, 'a next arrow is offered');
        assert.strictEqual(next.clickEvent.action, 'run_command');
        assert.match(next.hoverEvent.contents.text, /Next page/);

        const second = await show('<Unranked> v:players 2');
        assert.match(text(second), /Player9/);
        assert.match(text(second), /page 2\/2/);

        // Out of range lands on the last page instead of an empty reply.
        assert.match(text(await show('<Unranked> v:list 99')), /page 2\/2/);
        clicks.destroy();

        // An empty tab list says so.
        listBot.online = new Map();
        sent.length = 0;
        await registry.dispatch({ bot: listBot, parsed: parseChatLine('<Unranked> v:list') });
        assert.match(decodeReply(sent[0]), /No players online/);
    });

    await check('uuid and whoami commands answer', async () => {
        assert.match(await run('<Steve> v:uuid Notch'), /offline: [0-9a-f-]{36}/);
        assert.match(await run('<Steve> v:whoami'), /You are admin/);
        assert.match(await run('<Steve> v:ping'), /pong/);
    });


    await check('a core block broken to air is refilled at once', () => {
        const sent = [];
        const bot = {
            client: { write: (name, packet) => sent.push({ name, packet }) },
            chat: () => false,
            position: { x: 0, y: 64, z: 0 }
        };
        const core = new Core({
            bot,
            config: { enabled: true, area: { size: 9, y: 64 }, refill: { enabled: true, intervalMs: 60_000 } },
            logger
        });
        core.origin = { x: 1, y: 64, z: 1 };
        core.bounds = { x: 9, y: 72, z: 9 };
        core.blocks.set('1:64:1', true);
        // A standing core: the fill has landed, so a break is real damage.
        core.ready = true;

        assert.strictEqual(core.onBlockChange({ location: { x: 1, y: 64, z: 1 }, type: 0 }), true);
        assert.strictEqual(core.damageTimer, null, 'air is an instant refill, not a delayed damage refill');
        const wrote = sent.some(write => write.name === 'update_command_block') || core.refilling;
        assert.ok(wrote, 'a refill was started right away');
    });

    await check('spam refill stays off unless auto is turned on', () => {
        const make = (auto) => {
            const bot = {
                client: { write: () => {} },
                chat: () => false,
                position: { x: 0, y: 64, z: 0 }
            };
            const core = new Core({
                bot,
                config: { enabled: true, area: { size: 9, y: 64 }, refill: { enabled: true, auto } },
                logger
            });
            core.origin = { x: 1, y: 64, z: 1 };
            core.startWatchdog = () => {};
            core.refill = () => true;
            return core;
        };

        const off = make(false);
        off.onReady();
        assert.strictEqual(off.spamTimer, null);

        const implicit = make(undefined);
        implicit.onReady();
        assert.strictEqual(implicit.spamTimer, null);
    });

    await check('core moves its area when the bot is teleported away', () => {
        const writes = [];
        const core = new Core({
            bot: {
                position: { x: 1000, y: 70, z: 1000 },
                chat: () => true,
                write: (name, payload) => (writes.push({ name, payload }), true),
                log: logger
            },
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true } },
            logger
        });
        core.reset({ x: 1000, y: 70, z: 1000 });
        core.ready = true;
        core.markAllAlive();

        // The bot was teleported far away: command blocks in the old chunk do not
        // tick, so the area moves to where it stands now instead of refusing
        // every command for the rest of the session.
        core.bot.position = { x: 5000, y: 70, z: 5000 };
        assert.deepStrictEqual(core.run('say hi'), { x: 5000, y: 64, z: 5000 });
        assert.strictEqual(core.origin.x, 5000, 'the grid followed the bot');
        assert.strictEqual(core.origin.z, 5000);
        const placed = writes.filter(write => write.name === 'update_command_block');
        assert.strictEqual(placed[placed.length - 1].payload.command, 'say hi');

        // Back where it started: the grid follows again rather than writing into
        // blocks that are thousands of blocks away.
        core.bot.position = { x: 1000, y: 70, z: 1000 };
        assert.deepStrictEqual(core.run('say again'), { x: 1000, y: 64, z: 1000 });
        assert.strictEqual(core.origin.x, 1000, 'the grid followed the bot back');

        // A loaded area stays put: only a mismatch moves the grid.
        assert.ok(core.run('say third'));
        assert.strictEqual(core.origin.x, 1000);
        core.destroy();
        core.destroy();
    });

    await check('core picks up chunk and bulk damage', () => {
        const core = new Core({
            bot: {
                position: { x: 0, y: 70, z: 0 },
                client: { version: '1.21.4' },
                chat: () => true,
                write: () => true,
                log: logger
            },
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true } },
            logger
        });
        core.reset({ x: 0, y: 70, z: 0 });
        core.ready = true;
        core.graceUntil = 0;
        core.lastRefillAt = 0;
        core.markAllAlive();

        // A chunk resend with no command blocks in the area is bulk damage: an
        // empty chunk is air everywhere.
        const Chunk = require('prismarine-chunk')('1.21.4');
        const chunkData = new Chunk().dump();
        assert.strictEqual(core.onMapChunk({ x: 0, z: 0, chunkData }), true, 'an empty core chunk is damage');

        // A section y of 4 is block y 64; a zero record is local (0,0,0).
        // The chunk refill above started, so put the core back in its normal
        // standing state before the next packet.
        core.refilling = false;
        core.ready = true;
        core.graceUntil = 0;
        core.ownChanges.clear();
        core.markAllAlive();
        const changed = core.onMultiBlockChange({
            chunkCoordinates: { x: 0, y: 4, z: 0 },
            records: [0]
        });
        assert.strictEqual(changed, true, 'a core block in a bulk update is damage');
        assert.strictEqual(core.blocks.get('0:64:0'), false);

        // A record in another chunk is not our damage.
        core.refilling = false;
        core.ready = true;
        core.graceUntil = 0;
        core.ownChanges.clear();
        assert.strictEqual(core.onMultiBlockChange({
            chunkCoordinates: { x: 4, y: 4, z: 4 },
            records: [0]
        }), false);
        core.destroy();
    });

    await check('a mini core emptied without a block update is filled again', () => {
        const writes = [];
        const miniBot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true)
        };
        const CMD_STATE = require('minecraft-data')('1.21.4').blocksByName.command_block.defaultState;
        const core = new Core({
            bot: miniBot,
            config: { enabled: true, area: { size: 9, y: 64 }, minicore: { method: 'fill' }, refill: { enabled: true } },
            logger
        });
        // The area is beside the bot, not around it, so only the mini core is
        // under test here.
        core.origin = { x: 0, y: 64, z: 0 };
        core.bounds = { x: 8, y: 72, z: 8 };
        core.ready = true;
        core.graceUntil = 0;
        core.markAllAlive();

        const mini = core.fillItem;
        const stand = () => {
            for (const cell of mini.current().cells) {
                mini.noteBlockChange({ location: { ...cell }, type: CMD_STATE });
            }
        };
        mini.fillCommand();
        stand();
        assert.strictEqual(mini.cells().length, 8, 'the mini core stands');

        // A bulk update that turns one of the cells to air: no block update of its
        // own ever arrives, so the packet is all the bot has.
        const first = mini.cells()[0];
        const record = ((first.x & 15) << 8) | ((first.z & 15) << 4) | (first.y & 15);
        assert.strictEqual(core.onMultiBlockChange({
            chunkCoordinates: { x: first.x >> 4, y: first.y >> 4, z: first.z >> 4 },
            records: [record]
        }), true, 'a mini block that went to air is noticed');
        assert.strictEqual(mini.cells().length, 7, 'that cell is free again');
        // A lost cell fills the cube again where it stands, so the next bulk edit
        // is looked at once that fill has settled.
        assert.strictEqual(core.refilling, true, 'a missing cell is filled again at once');
        core.refilling = false;
        core.ready = true;
        core.graceUntil = 0;

        // A chunk resend with nothing in it says the same about the rest.
        const rest = mini.cells()[0];
        const Chunk = require('prismarine-chunk')('1.21.4');
        assert.strictEqual(
            core.onMapChunk({ x: rest.x >> 4, z: rest.z >> 4, chunkData: new Chunk().dump() }),
            true,
            'a resent chunk without the block is noticed'
        );
        assert.strictEqual(mini.cells().length, 0, 'nothing is left standing');

        // The next refill fills the cube again - through a core block of the area
        // that is still standing - instead of writing into air.
        writes.length = 0;
        core.lastRefillAt = 0;
        core.refilling = false;
        core.everReady = true;
        mini.flushedAt = 0;
        core.refill('damaged', { force: true });
        assert.strictEqual(writes.filter(write => write.name === 'block_place').length, 0,
            'nothing is placed by hand any more');
        assert.ok(writes.some(write => write.name === 'update_command_block'
            && /^fill .*(minecraft:)?repeating_command_block( replace)?$/.test(write.payload.command)),
        'the cube is filled again');
        stand();
        assert.strictEqual(mini.cells().length, 8);

        // A deletion that sends nothing at all is only found by asking: the answer
        // says the cell is not a command block, so the cube is dropped.
        assert.strictEqual(core.probe('item', mini.cells()[0]), true);
        const silent = writes.filter(write => write.name === 'query_block_nbt').pop();
        assert.deepStrictEqual(silent.payload.location, mini.cells()[0], 'it asks about the block it stands on');
        core.onQueryResponse({ transactionId: silent.payload.transactionId, nbt: null });
        assert.strictEqual(mini.cells().length, 0, 'a silent deletion drops the whole cube');

        // A block that is still there is kept and counted as standing.
        stand();
        core.probe('item', mini.cells()[0]);
        const standing = writes.filter(write => write.name === 'query_block_nbt').pop();
        core.onQueryResponse({
            transactionId: standing.payload.transactionId,
            nbt: { type: 'compound', value: { id: { type: 'string', value: 'minecraft:command_block' } } }
        });
        assert.strictEqual(mini.cells().length, 8, 'a standing block is kept');

        // The same question covers the main area, and a block that is gone refills it.
        core.refilling = false;
        core.graceUntil = 0;
        core.probe('core', { x: 0, y: 64, z: 0 });
        const forCore = writes.filter(write => write.name === 'query_block_nbt').pop();
        core.onQueryResponse({ transactionId: forCore.payload.transactionId, nbt: null });
        assert.strictEqual(core.blocks.get('0:64:0'), false, 'the cell is marked dead');
        assert.strictEqual(core.refilling, true, 'and the area is filled again');

        // The watchdog is what asks, so it has to pick a block to ask about.
        core.refilling = false;
        core.ready = true;
        core.graceUntil = 0;
        core.lastProbeAt = 0;
        writes.length = 0;
        assert.strictEqual(core.probeBlocks(), true, 'the watchdog has something to ask about');
        assert.strictEqual(writes.filter(write => write.name === 'query_block_nbt').length, 2,
            'one for the mini core, one for the area');
        for (const write of writes.filter(entry => entry.name === 'query_block_nbt')) {
            core.onQueryResponse({ transactionId: write.payload.transactionId, nbt: null });
        }
        core.destroy();
    });

    await check('a placed mini core is one block from the hand that reloads the fill', async () => {
        const { MiniCore } = require('../src/minicore');
        const writes = [];
        const miniBot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true)
        };
        const mini = new MiniCore({ bot: miniBot, logger, config: { hotbarSlot: 3 } });

        // Place is the default, and there is no cube to fill.
        assert.strictEqual(mini.method, 'place', 'place is the default method');
        assert.strictEqual(mini.side, 1, 'one block on a side');
        assert.strictEqual(mini.count, 1, 'one block in all');
        assert.strictEqual(mini.fillCommand(), null, 'place mode never fills a cube');

        // The block goes down beside the bot, on the ground, out of the hotbar
        // slot the config names: the only face that is always there is the top of
        // the block under the bot's feet.
        assert.strictEqual(mini.place(), true);
        const slot = writes.find(entry => entry.name === 'held_item_slot');
        assert.deepStrictEqual(slot.payload, { slotId: 3 }, 'the block comes out of its own hotbar slot');
        const place = writes.find(entry => entry.name === 'block_place');
        assert.deepStrictEqual(place.payload.location, { x: 11, y: 63, z: -4 },
            'placed against the block under the cell it lands in');
        assert.strictEqual(place.payload.direction, 1, 'the top face');
        assert.ok(Number.isFinite(place.payload.sequence), 'the placement carries a sequence');

        // The fill waits for the block to appear instead of being written into air.
        const CELL = { x: 11, y: 64, z: -4 };
        assert.deepStrictEqual(mini.run('fill 0 0 0 3 3 3 minecraft:air'), CELL);
        assert.strictEqual(writes.filter(entry => entry.name === 'update_command_block').length, 0,
            'nothing is written into a block the server has not shown');

        // The server shows it: the fill goes in, impulse and automatic, so it runs
        // once on the write and the command stays in the block.
        const CMD_STATE = require('minecraft-data')('1.21.4').blocksByName.command_block.defaultState;
        mini.noteBlockChange({ location: CELL, type: CMD_STATE });
        const inBlock = writes.filter(entry => entry.name === 'update_command_block').pop();
        assert.strictEqual(inBlock.payload.command, 'fill 0 0 0 3 3 3 minecraft:air',
            'the waiting fill is the command in the block');
        assert.strictEqual(inBlock.payload.mode, 2, 'impulse: one run per write');
        assert.strictEqual(inBlock.payload.flags & 0b100, 0b100, 'automatic, so it runs without redstone');
        assert.deepStrictEqual(inBlock.payload.location, CELL);
        assert.strictEqual(mini.cells().length, 1, 'the block stands');

        // A second command re-runs it, and the command is never cleared back out.
        writes.length = 0;
        assert.deepStrictEqual(mini.run('fill 0 0 0 3 3 3 minecraft:stone'), CELL);
        assert.strictEqual(writes.filter(entry => entry.name === 'update_command_block').length, 1);
        assert.strictEqual(mini.clearTimers.size, 0, 'a placed block keeps its command');

        // Break and place again: the block is broken first, then put back once the
        // break has had a moment to land.
        writes.length = 0;
        assert.strictEqual(mini.place(), true, 'a standing block is re-armed');
        assert.strictEqual(writes.filter(entry => entry.name === 'block_dig').length, 2, 'it is broken first');
        assert.strictEqual(writes.filter(entry => entry.name === 'block_place').length, 0,
            'nothing is placed into a cell that still holds a block');
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.strictEqual(writes.filter(entry => entry.name === 'block_place').length, 1, 'then it goes back down');

        // The core uses it as its only block: it places, and the area fill waits
        // for the block to show before it is written in.
        const coreWrites = [];
        const coreBot = {
            client: { version: '1.21.4' },
            position: { x: 0.5, y: 64, z: 0.5 },
            write: (name, payload) => (coreWrites.push({ name, payload }), true),
            chat: () => true,
            sendChat: () => true
        };
        const core = new Core({
            bot: coreBot,
            config: { enabled: true, area: { size: 2, y: 64 }, refill: { enabled: true } },
            logger
        });
        core.reset();
        core.refill('test', { force: true });
        assert.strictEqual(core.fillItem.method, 'place', 'the core keeps the place method');
        assert.ok(coreWrites.some(entry => entry.name === 'block_place'), 'the core puts its block down');
        assert.ok(core.fillItem.queued?.[0]?.startsWith('fill '), 'the area fill waits for the block');
        core.destroy();
    });

    await check('a command block goes into the hand and away again with packets only', async () => {
        const { OneShot, usesComponents } = require('../src/commandblock');
        const mcData = require('minecraft-data')('1.21.4');
        const writes = [];
        const shotBot = {
            client: { version: '1.21.4' },
            position: { x: 10.7, y: 64, z: -3.2 },
            write: (name, payload) => (writes.push({ name, payload }), true)
        };
        const shot = new OneShot({ bot: shotBot, logger, slot: 2, ttlMs: 200 });
        const CELL = { x: 11, y: 64, z: -4 };
        assert.deepStrictEqual(shot.cell(), CELL, 'the block goes beside the bot at its feet');

        // The item is the impulse block with the command and auto already in it,
        // so putting it down is the whole run: no second write.
        assert.strictEqual(shot.give('say hi'), true);
        const give = writes.find(entry => entry.name === 'set_creative_slot');
        assert.strictEqual(give.payload.slot, 38, 'hotbar slot 2 is window slot 38');
        assert.strictEqual(give.payload.item.itemId, mcData.itemsByName.command_block.id);
        assert.strictEqual(give.payload.item.itemCount, 1);
        assert.strictEqual(give.payload.item.addedComponentCount, 1, 'one component: the block entity data');
        const component = give.payload.item.components[0];
        assert.strictEqual(component.type, 'block_entity_data');
        assert.strictEqual(component.data.value.id.value, 'minecraft:command_block', 'the impulse block');
        assert.strictEqual(component.data.value.Command.value, 'say hi');
        assert.strictEqual(component.data.value.auto.value, 1, 'auto: it runs without redstone');

        // The item shape is the part that is easy to get wrong, so the packet is
        // really encoded at this version instead of being taken on trust.
        const serializer = require('minecraft-protocol')
            .createSerializer({ state: 'play', isServer: false, version: '1.21.4' });
        const encoded = serializer.createPacketBuffer({
            name: 'set_creative_slot',
            params: { slot: give.payload.slot, item: give.payload.item }
        });
        assert.ok(encoded.length > 40, 'the slot carries its block entity data');
        assert.ok(encoded.includes(Buffer.from('minecraft:command_block')), 'the block entity id is in the packet');
        assert.ok(encoded.includes(Buffer.from('say hi')), 'and so is the command');

        // Place, then break 200ms later, all through the hotbar slot it went into.
        // A placement only counts once the server shows the block, which the bot
        // hands over as a block update.
        const running = shot.run('say hi');
        await new Promise(resolve => setTimeout(resolve, 20));
        // The first spot tried is the empty cell beside the feet, on the top face
        // of the block under it: the block lands level with the bot.
        const first = shot.attempts()[0];
        assert.deepStrictEqual(first.cell, CELL, 'the cell beside the feet');
        assert.deepStrictEqual(first.click, { x: 11, y: 63, z: -4 }, 'on the ground under that cell');
        assert.strictEqual(first.direction, 1, 'its top face');
        // A block that is not a command block is not a placement: the item the
        // server made of the slot packet was the wrong one.
        assert.strictEqual(shot.isOwnState(25846), false,
            'a block that is not a command block is not counted as landed');
        assert.strictEqual(shot.isOwnState(0), false, 'nor is air');
        assert.strictEqual(shot.isOwnState(mcData.blocksByName.command_block.defaultState), true);
        shot.noteBlockChange({ location: first.cell, type: mcData.blocksByName.command_block.defaultState });
        assert.deepStrictEqual(await running, first.cell);
        assert.strictEqual(writes.filter(entry => entry.name === 'held_item_slot').pop().payload.slotId, 2);
        const place = writes.filter(entry => entry.name === 'block_place').pop();
        assert.deepStrictEqual(place.payload.location, first.click,
            'placed against the block under the feet');
        assert.strictEqual(place.payload.direction, first.direction, 'on the face that leads to the cell');
        assert.strictEqual(writes.filter(entry => entry.name === 'block_dig').length, 0,
            'nothing is broken while it runs');

        await new Promise(resolve => setTimeout(resolve, 260));
        const digs = writes.filter(entry => entry.name === 'block_dig');
        assert.strictEqual(digs.length, 2, 'the block is broken again after its 200ms');
        assert.deepStrictEqual(digs[0].payload.location, first.cell);
        assert.strictEqual(shot.timer, null, 'nothing is left on a timer');

        // No socket, no block: the caller gets null instead of a packet into nothing.
        const mute = new OneShot({ bot: { client: { version: '1.21.4' }, position: { x: 0, y: 64, z: 0 } } });
        assert.strictEqual(mute.give('say hi'), false);
        assert.strictEqual(await mute.run('say hi'), null);

        // Components are the 1.20.5+ shape; older protocols keep the plain nbt field.
        assert.strictEqual(usesComponents(mcData, '1.21.4'), true);
        assert.strictEqual(usesComponents(null, '1.21.4'), true, 'the version decides when there is no data');
        assert.strictEqual(usesComponents(null, '1.19.4'), false);
        shot.destroy();
    });

    await check('command loops persist and run through the core', async () => {
        const { Cloops } = require('../src/cloops');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-cloop-'));
        const runs = [];
        const bot = {
            id: 'loop',
            destroyed: false,
            core: { run: command => (runs.push(command), { x: 0, y: 64, z: 0 }) }
        };
        const cloops = new Cloops({
            bot,
            storePath: path.join(dir, 'cloops.json'),
            logger,
            config: { enabled: true, minIntervalMs: 50 }
        });

        assert.deepStrictEqual(cloops.add(60, 'say hi'), { id: 1, interval: 60, command: 'say hi' });
        assert.strictEqual(cloops.add(10, 'say fast'), null, 'an interval under the minimum is refused');
        assert.strictEqual(cloops.add(100, ''), null);

        // A second reader loads it from disk, so restarts keep the loops.
        const again = new Cloops({
            bot,
            storePath: path.join(dir, 'cloops.json'),
            logger,
            config: { enabled: true, minIntervalMs: 50 }
        });
        assert.deepStrictEqual(again.list(), [{ id: 1, interval: 60, command: 'say hi' }]);

        cloops.start();
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.ok(runs.length >= 1, 'the loop runs through the core');
        assert.ok(runs.every(command => command === 'say hi'));

        assert.strictEqual(cloops.remove(1).id, 1);
        assert.deepStrictEqual(cloops.list(), []);
        cloops.destroy();
        again.destroy();
    });

    await check('announcejoins toggles per server and announces joins and leaves', async () => {
        const { JoinAnnouncer } = require('../src/joins');
        const command = require('../src/commands/announcejoins');
        const { loadConfig } = require('../src/config');
        const { Store } = require('../src/db');
        const { Permissions } = require('../src/permissions');

        assert.strictEqual(command.name, 'announcejoins');
        assert.strictEqual(command.level, 'admin');
        assert.ok(command.aliases.includes('aj'), 'the command has aliases');
        assert.ok(command.aliases.length >= 2);

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-joins-'));
        const storePath = path.join(dir, 'joins.json');
        const sent = [];
        const replies = [];
        const bot = {
            id: 'kbpw',
            state: 'ready',
            destroyed: false,
            server: { username: 'VBot', host: 'kaboom.pw', port: 25565 },
            chat: text => (sent.push(text), true)
        };
        const announcer = new JoinAnnouncer({ bot, storePath, logger });
        bot.joinAnnouncer = announcer;
        const other = new JoinAnnouncer({ bot: { ...bot, id: 'other' }, storePath, logger });
        const ctx = { bot, args: [], prefix: 'v:', reply: value => (replies.push(value), value) };

        assert.strictEqual(announcer.isEnabled(), false, 'off by default');
        assert.strictEqual(announcer.announceJoin('Alex'), false);
        assert.strictEqual(sent.length, 0, 'nothing is sent while off');

        await command.execute(ctx);
        assert.strictEqual(announcer.isEnabled(), true);
        assert.match(replies.at(-1), /enabled for kbpw/);
        assert.strictEqual(new JoinAnnouncer({ bot, storePath, logger }).isEnabled(), true,
            'the toggle is saved on disk');
        assert.strictEqual(other.isEnabled(), false, 'another server keeps its own toggle');

        assert.strictEqual(announcer.announceJoin('Alex'), true);
        assert.strictEqual(sent.length, 2, 'a join sends two lines');
        assert.ok(sent[0].startsWith('/bcmm '));
        assert.match(sent[0], /<gradient:#55FFFF:#00AAAA><bold>\[\+\]<\/bold><\/gradient>/);
        assert.match(sent[0], /Alex/);
        assert.match(sent[0], /→/);
        assert.match(sent[0], /kbpw/);
        assert.match(sent[1], /joined the game/);

        sent.length = 0;
        assert.strictEqual(announcer.announceLeave('Alex'), true);
        assert.strictEqual(sent.length, 2, 'a leave sends two lines');
        assert.ok(sent[0].startsWith('/bcmm '));
        assert.match(sent[0], /<gradient:#FF55FF:#AA00AA><bold>\[-\]<\/bold><\/gradient>/);
        assert.match(sent[0], /←/);
        assert.match(sent[1], /left the game/);

        assert.strictEqual(announcer.announceJoin('VBot'), false, 'the bot own join is not announced');
        assert.strictEqual(sent.length, 2);

        await command.execute(ctx);
        assert.strictEqual(announcer.isEnabled(), false);
        assert.match(replies.at(-1), /disabled for kbpw/);
        sent.length = 0;
        assert.strictEqual(announcer.announceLeave('Alex'), false);
        assert.strictEqual(sent.length, 0);

        // Real bot hooks: the first tab list is not a set of joins, then a new
        // player joins and leaves.
        const config = loadConfig(examplePath);
        const scratch = new Store(path.join(dir, 'vbot.sqlite')).open();
        const permissions = new Permissions({ config, store: scratch, logger });
        const realBot = new Bot({
            server: { id: 'kbpw', host: '127.0.0.1', port: 1, username: 'VBot', auth: 'offline' },
            config,
            store: scratch,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        realBot.state = 'ready';
        const hooked = [];
        realBot.chat = text => (hooked.push(text), true);
        realBot.joinAnnouncer = new JoinAnnouncer({ bot: realBot, storePath, logger });
        realBot.joinAnnouncer.on();
        realBot.handlePlayerInfo({ entries: [{ uuid: offlineUuid('Alex'), name: 'Alex' }] });
        assert.strictEqual(hooked.length, 0, 'players in the first list did not just join');
        realBot.handlePlayerInfo({
            entries: [
                { uuid: offlineUuid('Alex'), name: 'Alex' },
                { uuid: offlineUuid('Steve'), name: 'Steve' }
            ]
        });
        assert.strictEqual(hooked.length, 2, 'a new player announces a join');
        assert.match(hooked[0], /Steve/);
        assert.match(hooked[1], /joined the game/);
        hooked.length = 0;
        realBot.handlePlayerRemove({ players: [{ uuid: offlineUuid('Steve') }] });
        assert.strictEqual(hooked.length, 2, 'a removed player announces a leave');
        assert.match(hooked[1], /left the game/);
        realBot.destroy();
        scratch.close();
    });

    await check('discord bridge formats both directions', () => {
        const {
            discordComponent,
            channelFor,
            createDiscordBridge,
            stripMarkdown,
            takeBatch,
            memberColor
        } = require('../src/discord');

        assert.strictEqual(
            discordComponent({ author: 'Alex', message: 'hello' }).map(part => part.text).join(''),
            '[Discord] @Alex: hello'
        );
        assert.strictEqual(
            discordComponent({ author: 'Alex', message: 'hello', reply: { author: 'Sam', text: 'their message' } })
                .map(part => part.text).join(''),
            '↳ Replying to @Sam\n  > their message\n\n@Alex: hello'
        );
        // The name is drawn in the colour of the member's highest coloured role,
        // the way Discord shows it, and stays green when there is no colour.
        assert.strictEqual(memberColor({ displayColor: 0xff0000 }), '#ff0000');
        assert.strictEqual(memberColor({ displayColor: 0 }), '', '0 means no role colour');
        assert.strictEqual(memberColor({ displayHexColor: '#00FF88' }), '#00ff88');
        assert.strictEqual(memberColor(null), '');
        const red = discordComponent({ author: 'Alex', message: 'hi', color: memberColor({ displayColor: 0xff0000 }) });
        assert.strictEqual(red[1].color, '#ff0000', 'a red rank reads red');
        assert.strictEqual(discordComponent({ author: 'Alex', message: 'hi' })[1].color, '#62d66b');

        assert.strictEqual(stripMarkdown('**bold** and `code`'), 'bold and code');
        assert.deepStrictEqual(takeBatch(['a', 'b', 'c']), { content: 'a\nb\nc', consumed: 3, rest: '' });
        assert.strictEqual(
            channelFor({ discord: { channels: { kbpw: '123' } } }, { id: 'kbpw' }),
            '123'
        );
        assert.strictEqual(channelFor({}, { id: 'x', channelId: '456' }), '456');
        assert.strictEqual(channelFor({}, { id: 'x' }), null);

        // Disabled (or tokenless) Discord must not start a client or throw.
        assert.strictEqual(
            createDiscordBridge({ config: { discord: { enabled: false } }, manager: null, logger }),
            null
        );
        const bridge = createDiscordBridge({
            config: { bot: {}, discord: { enabled: true, token: '' } },
            manager: null,
            logger
        });
        assert.ok(bridge);
        assert.strictEqual(bridge.start(), false, 'no token means no client');
    });

    await check('discord roles decide which commands run', async () => {
        const { DiscordBridge } = require('../src/discord');

        const member = roles => ({ roles: { cache: new Map(roles.map(role => [role, {}])) } });
        const bridge = new DiscordBridge({
            config: { bot: {}, discord: { trustedId: 'T', adminId: 'A', ownerId: 'O', adminIds: ['U'] } },
            manager: null,
            logger
        });

        assert.strictEqual(bridge.rankFor(member([])), LEVEL.PUBLIC);
        assert.strictEqual(bridge.rankFor(member(['T'])), LEVEL.TRUSTED);
        assert.strictEqual(bridge.rankFor(member(['A'])), LEVEL.ADMIN);
        assert.strictEqual(bridge.rankFor(member(['O'])), LEVEL.OWNER);
        assert.strictEqual(bridge.rankFor({ roles: { cache: new Map() }, user: { id: 'U' } }), LEVEL.OWNER);
        assert.strictEqual(bridge.rankFor(null), LEVEL.PUBLIC);

        const registry = {
            manager: { bots: new Map() },
            store: {},
            permissions: {},
            find: label => ({
                filter: { name: 'filter', level: LEVEL.ADMIN, execute: async ctx => ctx.reply(`filter ${ctx.argString}`) },
                cloop: { name: 'cloop', level: LEVEL.TRUSTED, execute: async ctx => ctx.reply('cloop ok') },
                servers: { name: 'servers', level: LEVEL.PUBLIC, execute: async ctx => ctx.reply([{ text: 'ok' }, { text: '!' }]) }
            })[label] || null,
            runCommand: () => true
        };
        const runner = new DiscordBridge({
            config: { bot: { prefixes: ['v\\'] }, discord: { trustedId: 'T', adminId: 'A', ownerId: 'O' } },
            manager: null,
            logger,
            registry
        });
        const bot = { id: 'kbpw', state: 'ready', server: {}, online: new Map(), client: {}, chat: () => true };

        const denied = await runner.executeCommand(bot, member([]), 'filter add Steve');
        assert.strictEqual(denied.ok, false);
        assert.match(denied.text, /needs admin/);

        // Trusted is exactly vbot's trusted level: trusted commands pass,
        // admin-only commands do not.
        const trustedFilter = await runner.executeCommand(bot, member(['T']), 'filter add Steve');
        assert.strictEqual(trustedFilter.ok, false);
        assert.match(trustedFilter.text, /needs admin/);

        const trustedLoop = await runner.executeCommand(bot, member(['T']), 'cloop list');
        assert.strictEqual(trustedLoop.text, 'cloop ok');

        const allowed = await runner.executeCommand(bot, member(['A']), 'filter add Steve');
        assert.strictEqual(allowed.text, 'filter add Steve');

        const publicOnly = await runner.executeCommand(bot, member([]), 'v\\servers');
        assert.strictEqual(publicOnly.text, 'ok!');

        const unknown = await runner.executeCommand(bot, member(['A']), 'nope');
        assert.strictEqual(unknown.ok, false);
    });

    await check('discord commands get resolveName, self, account and help', async () => {
        const { DiscordBridge } = require('../src/discord');
        const identity = require('../src/commands/identity');

        const uuid = '11111111-2222-3333-4444-555555555555';
        const probe = {
            name: 'probe',
            level: LEVEL.PUBLIC,
            usage: 'probe [name]',
            description: 'Check the discord context',
            execute: async function (ctx) {
                if (!ctx.args.length) return ctx.help(this.name);
                ctx.reply(`resolved ${await ctx.resolveName(ctx.args[0])}; self ${ctx.self}; account ${ctx.account}`);
            }
        };
        const registry = {
            manager: { bots: new Map() },
            store: {
                getPlayer: name => (String(name).toLowerCase() === 'real'
                    ? { name: 'Real', uuid, last_seen: 0 }
                    : null)
            },
            permissions: { levelFor: () => LEVEL.PUBLIC },
            find: label => ({
                probe,
                identity: { name: 'identity', level: LEVEL.PUBLIC, execute: identity.execute }
            })[label] || null,
            runCommand: () => true
        };
        const runner = new DiscordBridge({
            config: { bot: { prefixes: ['v:'] }, discord: { trustedId: 'T', adminId: 'A', ownerId: 'O' } },
            manager: null,
            logger,
            registry
        });
        const member = { displayName: 'DiscordUser', roles: { cache: new Map() } };
        const bot = {
            id: 'kbpw',
            state: 'ready',
            client: { version: '1.21.4' },
            store: registry.store,
            accountFor: name => (String(name).toLowerCase() === 'nick' ? 'Real' : name),
            chat: () => true
        };

        const help = await runner.executeCommand(bot, member, 'probe');
        assert.strictEqual(help.ok, true, help.text);
        assert.match(help.text, /!probe \[name\]/, 'ctx.help works from discord');

        const probeResult = await runner.executeCommand(bot, member, 'probe Nick');
        assert.strictEqual(probeResult.ok, true, probeResult.text);
        assert.match(probeResult.text, /resolved Real/);
        assert.match(probeResult.text, /self DiscordUser/);
        assert.match(probeResult.text, /account DiscordUser/);

        const id = await runner.executeCommand(bot, member, 'identity Nick');
        assert.strictEqual(id.ok, true, id.text);
        assert.match(id.text, /Real/);
        assert.match(id.text, /11111111-2222-3333-4444-555555555555/);
    });

    await check('discord sudo runs the command as that player', async () => {
        const { DiscordBridge } = require('../src/discord');

        const calls = [];
        const storedUuid = '11111111-2222-3333-4444-555555555555';
        const registry = {
            store: {
                getPlayer: name => (String(name).toLowerCase() === 'vojtav12'
                    ? { name: 'VojtaV12', uuid: storedUuid, first_seen: 0, last_seen: 0 }
                    : null)
            },
            permissions: {},
            dispatch: async request => {
                calls.push(request);
                request.sink?.('You are at 12 70 -4');
                return true;
            }
        };
        const bridge = new DiscordBridge({ config: { bot: {} }, manager: null, logger, registry });
        const bot = { id: 'kbpw', state: 'ready', uuidFor: () => 'offline-uuid', chat: () => true };

        const result = await bridge.sudoCommand(bot, 'VojtaV12', 'rtp');
        assert.strictEqual(result.ok, true);
        assert.strictEqual(result.text, 'You are at 12 70 -4', 'the output comes back to discord');

        const request = calls[0];
        assert.strictEqual(request.parsed.username, 'VojtaV12', 'it runs as the player');
        assert.strictEqual(request.parsed.uuid, storedUuid, 'their stored uuid, so whoami and seen answer');
        assert.strictEqual(request.parsed.message, 'rtp');
        assert.strictEqual(request.raw, true, 'the text is the command, with no prefix');
        assert.strictEqual(request.verified, true);
        assert.strictEqual(request.real, true, 'their stored rank is what runs');

        // A player with no record keeps the name as typed and falls back to the
        // bot's own uuid lookup.
        calls.length = 0;
        await bridge.sudoCommand(bot, 'Nobody', 'whoami');
        assert.strictEqual(calls[0].parsed.username, 'Nobody');
        assert.strictEqual(calls[0].parsed.uuid, 'offline-uuid');

        assert.strictEqual((await bridge.sudoCommand(bot, 'not a name!', 'rtp')).ok, false);
        assert.strictEqual((await bridge.sudoCommand(bot, 'Steve', '   ')).ok, false);
        assert.strictEqual((await bridge.sudoCommand({ id: 'x', state: 'offline' }, 'Steve', 'rtp')).ok, false);
    });

    await check('chat is relayed as an ansi code block', async () => {
        const { DiscordBridge, ansiBlock, toDiscordAnsi } = require('../src/discord');
        const { chatEventFromPacket } = require('../src/minecraft/chat');

        assert.strictEqual(ansiBlock('a\nb'), '```ansi\na\nb\n```');
        // 24-bit colour goes to Discord untouched, not reduced to sixteen.
        assert.strictEqual(toDiscordAnsi('\x1b[38;2;255;255;85mx'), '\x1b[38;2;255;255;85mx');

        const event = chatEventFromPacket('player_chat', {
            senderName: { text: 'Alex' },
            plainMessage: 'hi there'
        });
        assert.strictEqual(event.line, '<Alex> hi there');
        assert.strictEqual(event.ansi, '<Alex> hi there');

        const posted = [];
        const bot = {
            id: 'kbpw',
            state: 'ready',
            server: { username: 'Bot', channelId: '111' },
            online: new Map(),
            client: {},
            chat: () => true
        };
        const bridge = new DiscordBridge({
            config: {
                bot: { prefixes: ['v\\'] },
                discord: { enabled: true, token: 'x', relay: { chat: true, discord: true } }
            },
            manager: { list: () => [bot], on() {}, removeListener() {} },
            logger
        });
        bridge.client = {
            isReady: () => true,
            channels: { cache: new Map([['111', { send: async message => { posted.push(message); } }]]) }
        };
        bridge.started = true;
        bridge.buildRelays();

        assert.strictEqual(event.username, 'Alex');
        bridge.handleMinecraftChat(bot, {
            ...event,
            parsed: { username: event.username, message: event.message }
        });
        await bridge.flush(bridge.relays.get('kbpw'));

        assert.strictEqual(posted.length, 1);
        assert.strictEqual(posted[0].content, '```ansi\n<Alex> hi there\n```');
        assert.deepStrictEqual(posted[0].allowedMentions, { parse: [] });

        // System chat, tellraw and command output are relayed with their colour.
        bridge.handleMinecraftChat(bot, chatEventFromPacket('system_chat', {
            content: { text: 'oDpPuqfKKNGT6g left the game', color: 'yellow' }
        }));
        bridge.handleMinecraftChat(bot, chatEventFromPacket('system_chat', {
            content: { text: 'There are 3 of a max of 20 players online', color: 'gray' }
        }));
        await bridge.flush(bridge.relays.get('kbpw'));

        assert.strictEqual(posted.length, 2, 'system lines do reach the channel');
        assert.strictEqual(
            posted[1].content,
            '```ansi\n\x1b[38;2;255;255;85moDpPuqfKKNGT6g left the game\x1b[0m\n' +
            '\x1b[38;2;170;170;170mThere are 3 of a max of 20 players online\x1b[0m\n```'
        );

        // The server can repeat a line; the same text is only posted once.
        bridge.handleMinecraftChat(bot, chatEventFromPacket('system_chat', {
            content: { text: 'oDpPuqfKKNGT6g left the game', color: 'yellow' }
        }));
        await bridge.flush(bridge.relays.get('kbpw'));
        assert.strictEqual(posted.length, 2, 'duplicate lines are dropped');

        // Discord -> Minecraft is a tellraw, and its echo stays out of Discord.
        const sent = [];
        bot.chat = text => (sent.push(text), true);
        await bridge.handleDiscordMessage({
            guild: {},
            author: { bot: false, username: 'Alex', id: '1', tag: 'alex' },
            member: { displayName: 'Alex' },
            channelId: '111',
            content: 'yo from **discord**'
        });

        assert.strictEqual(sent.length, 1);
        assert.match(sent[0], /^\/tellraw @a /);
        assert.match(sent[0], /yo from discord/);
        assert.ok(!sent[0].includes('**'), 'markdown is stripped before it reaches chat');

        // The tellraw the bridge sent is part of the in-game feed, so it shows
        // up in the channel too.
        bridge.handleMinecraftChat(bot, chatEventFromPacket('system_chat', {
            content: { text: '[Discord] Alex: yo from discord', color: '#55aaff' }
        }));
        await bridge.flush(bridge.relays.get('kbpw'));

        assert.strictEqual(posted.length, 3, 'the tellraw is relayed back');
        assert.match(posted[2].content, /\[Discord\] Alex: yo from discord/);

        // A player who runs a bot command is still talking in chat, so the line
        // reaches the channel; only the private reply stays between the bot and
        // the player who asked.
        const command = chatEventFromPacket('player_chat', {
            senderName: { text: 'Alex' },
            plainMessage: 'v\\help'
        });
        bridge.handleMinecraftChat(bot, {
            ...command,
            parsed: { username: command.username, message: command.message }
        });
        await bridge.flush(bridge.relays.get('kbpw'));
        assert.strictEqual(posted.length, 4, 'a player command is relayed');
        assert.match(posted[3].content, /<Alex> v\\help/);

        bridge.destroy();
    });

    await check('discord replies show a quote of the original in all three cases', async () => {
        const { DiscordBridge } = require('../src/discord');

        const bot = {
            id: 'kbpw',
            state: 'ready',
            server: { username: 'Bot', channelId: '111' },
            online: new Map(),
            client: {},
            chat: () => true
        };
        const targets = new Map();
        const channel = {
            messages: {
                cache: targets,
                fetch: async id => targets.get(id) || null
            }
        };
        const bridge = new DiscordBridge({
            config: { bot: {}, discord: { enabled: true, token: 'x', relay: { chat: true, discord: true } } },
            manager: { list: () => [bot], on() {}, removeListener() {} },
            logger
        });
        bridge.client = {
            isReady: () => true,
            user: { username: 'VBot' },
            channels: { cache: new Map([['111', { send: async () => {} }]]) }
        };
        bridge.channelBots.set('111', bot);
        bridge.started = true;
        bridge.buildRelays();
        const relayed = [];
        bridge.sendToMinecraft = (target, component) => (relayed.push(component), true);

        const sendReply = async (targetId, content = 'Your reply here') => {
            relayed.length = 0;
            await bridge.handleDiscordMessage({
                guild: {},
                author: { bot: false, username: 'Sender', id: '1' },
                member: { displayName: 'Sender' },
                channelId: '111',
                channel,
                content,
                reference: { messageId: targetId }
            });
            assert.strictEqual(relayed.length, 1, 'the reply reaches Minecraft');
            return relayed[0].map(part => part.text).join('');
        };

        // 1. A reply to another Discord user.
        targets.set('user-msg', {
            id: 'user-msg',
            author: { bot: false, username: 'Alice', id: '2' },
            member: { displayName: 'Alice' },
            content: 'Their message here',
            attachments: new Map(),
            stickers: new Map(),
            embeds: []
        });
        assert.strictEqual(
            await sendReply('user-msg'),
            '↳ Replying to @Alice\n  > Their message here\n\n@Sender: Your reply here'
        );

        // 2. A reply to a Minecraft chat line the bot relayed into Discord.
        targets.set('mc-msg', {
            id: 'mc-msg',
            author: { bot: true, username: 'VBot', id: '3' },
            content: '```ansi\n<Person> hey there\n```'
        });
        assert.strictEqual(
            await sendReply('mc-msg'),
            '↳ Replying to @Person\n  > hey there\n\n@Sender: Your reply here'
        );

        // 3. A reply to a bot system message.
        targets.set('sys-msg', {
            id: 'sys-msg',
            author: { bot: true, username: 'VBot', id: '3' },
            content: '```ansi\nSuccessfully enabled commandspy\n```'
        });
        assert.strictEqual(
            await sendReply('sys-msg'),
            '↳ Replying to @VBot\n  > Successfully enabled commandspy\n\n@Sender: Your reply here'
        );

        // A target that cannot be found falls back to the plain message.
        assert.strictEqual(
            await sendReply('missing'),
            '[Discord] @Sender: Your reply here'
        );

        bridge.destroy();
    });

    await check('discord relay shows @names, pings replied-to authors, quotes every line and hovers rank', async () => {
        const { DiscordBridge } = require('../src/discord');
        const { LEVEL } = require('../src/permissions');

        const pings = [];
        const bot = {
            id: 'kbpw',
            state: 'ready',
            server: { username: 'Bot', channelId: '111' },
            online: new Map([
                ['alice', { name: 'Alice_Nick', uuid: '11111111-1111-3111-8111-111111111111' }],
                ['person', { name: 'Person', uuid: '22222222-2222-3222-8222-222222222222' }]
            ]),
            sessionNames: new Map([['11111111-1111-3111-8111-111111111111', 'Alice']]),
            permissions: {
                levelFor: ({ name }) => (String(name).toLowerCase() === 'sender' ? LEVEL.OWNER : LEVEL.PUBLIC)
            },
            client: {},
            chat: () => true,
            mentions: {
                handle: () => [],
                ping: (player, sender) => (pings.push([player.name, sender]), true)
            }
        };
        const targets = new Map();
        const channel = {
            messages: {
                cache: targets,
                fetch: async id => targets.get(id) || null
            }
        };
        const bridge = new DiscordBridge({
            config: { bot: {}, discord: { enabled: true, token: 'x', relay: { chat: true, discord: true } } },
            manager: { list: () => [bot], on() {}, removeListener() {} },
            logger
        });
        bridge.client = {
            isReady: () => true,
            user: { username: 'VBot' },
            channels: { cache: new Map([['111', { send: async () => {} }]]) }
        };
        bridge.channelBots.set('111', bot);
        bridge.started = true;
        bridge.buildRelays();
        const relayed = [];
        bridge.sendToMinecraft = (target, component) => (relayed.push(component), true);

        const send = async (content, targetId = null, extra = {}) => {
            relayed.length = 0;
            pings.length = 0;
            await bridge.handleDiscordMessage({
                guild: {},
                author: { bot: false, username: 'Sender', id: '1' },
                member: { displayName: 'Sender' },
                channelId: '111',
                channel,
                content,
                ...(targetId ? { reference: { messageId: targetId } } : {}),
                ...extra
            });
            assert.strictEqual(relayed.length, 1, 'the message reaches Minecraft');
            return relayed[0];
        };

        // 1. A normal relayed message names the sender as @name.
        const plain = await send('hello');
        assert.strictEqual(plain.map(part => part.text).join(''), '[Discord] @Sender: hello');

        // 4. The sender name's hover shows the rank the bot knows for that player.
        const namePart = plain.find(part => part.text === '@Sender');
        assert.ok(namePart, 'the sender name carries the hover');
        assert.match(namePart.hover.text, /Rank: owner/, 'the hover shows the rank');

        // 4. A Discord member with the owner role is owner on hover, even when
        // their Discord name is not a Minecraft player name. An unmapped role
        // gives no rank; a member with no role and no known player is public.
        const roleMember = (name, roles, id = '1') => ({
            displayName: name,
            roles: { cache: new Map(roles.map(role => [role, {}])) },
            user: { id }
        });
        const ownerBridge = new DiscordBridge({
            config: {
                bot: {},
                discord: { enabled: true, token: 'x', relay: { chat: true, discord: true }, ownerId: 'O', adminId: 'A', trustedId: 'T' }
            },
            manager: { list: () => [bot], on() {}, removeListener() {} },
            logger
        });
        ownerBridge.client = bridge.client;
        ownerBridge.channelBots.set('111', bot);
        ownerBridge.started = true;
        ownerBridge.buildRelays();
        ownerBridge.sendToMinecraft = (target, component) => (relayed.push(component), true);
        const sendAs = async (member, author = {}) => {
            relayed.length = 0;
            await ownerBridge.handleDiscordMessage({
                guild: {},
                author: { bot: false, username: member.displayName, id: member.user.id, ...author },
                member,
                channelId: '111',
                channel,
                content: 'hello'
            });
            assert.strictEqual(relayed.length, 1, 'the message reaches Minecraft');
            const part = relayed[0].find(entry => String(entry.text || '').startsWith('@'));
            assert.ok(part, 'the sender name carries the hover');
            return part.hover.text;
        };
        const ownerHover = await sendAs(roleMember('Vojtěch', ['O']));
        assert.match(ownerHover, /Rank: owner/, 'the owner role shows owner, not public');
        assert.ok(!/Rank: public/i.test(ownerHover), 'the owner hover never says public');
        assert.match(await sendAs(roleMember('Admin', ['A'])), /Rank: admin/, 'the admin role shows admin');
        assert.match(await sendAs(roleMember('Helper', ['T'])), /Rank: trusted/, 'the trusted role shows trusted');
        assert.match(await sendAs(roleMember('Unmapped', ['SOME_UNMAPPED_ROLE'])), /Rank: public/, 'an unmapped role gives no rank');
        assert.match(await sendAs(roleMember('Nobody', [])), /Rank: public/, 'a member with no known rank stays public');
        ownerBridge.destroy();

        // 2. A reply to a Discord user pings the original author when the reply
        // mentions them, matched by their nick alias like an @mention.
        targets.set('user-msg', {
            id: 'user-msg',
            author: { bot: false, username: 'Alice', id: '2' },
            member: { displayName: 'Alice' },
            content: 'Their message here',
            attachments: new Map(),
            stickers: new Map(),
            embeds: []
        });
        const withMention = { mentions: { users: new Map([['2', { id: '2', username: 'Alice' }]]) } };
        await send('Your reply here', 'user-msg', withMention);
        assert.deepStrictEqual(pings, [['Alice_Nick', 'Sender']], 'replying with the author mentioned pings them once');

        // 2. A reply with Discord's ping option off does not mention the author,
        // so it is still relayed and quoted but pings nobody in Minecraft.
        const noMention = await send('Your reply here', 'user-msg', { mentions: { users: new Map() } });
        assert.strictEqual(pings.length, 0, 'a reply without the author mentioned pings nobody');
        assert.strictEqual(
            noMention.map(part => part.text).join(''),
            '↳ Replying to @Alice\n  > Their message here\n\n@Sender: Your reply here'
        );

        // 2. A reply to a bot system message has no person to ping, even when
        // the bot is mentioned.
        targets.set('sys-msg', {
            id: 'sys-msg',
            author: { bot: true, username: 'VBot', id: '3' },
            content: '```ansi\nSuccessfully enabled commandspy\n```'
        });
        await send('Your reply here', 'sys-msg', withMention);
        assert.strictEqual(pings.length, 0, 'a system message reply pings nobody');

        // 3. A reply quotes every line of a multi-line message.
        targets.set('multi-msg', {
            id: 'multi-msg',
            author: { bot: false, username: 'Alice', id: '2' },
            member: { displayName: 'Alice' },
            content: 'first line\nsecond line',
            attachments: new Map(),
            stickers: new Map(),
            embeds: []
        });
        const multi = await send('Your reply here', 'multi-msg');
        assert.strictEqual(
            multi.map(part => part.text).join(''),
            '↳ Replying to @Alice\n  > first line\n  > second line\n\n@Sender: Your reply here'
        );

        // 3. A multi-line Minecraft chat relay is quoted line by line too.
        targets.set('mc-msg', {
            id: 'mc-msg',
            author: { bot: true, username: 'VBot', id: '3' },
            content: '```ansi\n<Person> hey there\n<Person> second line\n```'
        });
        // Reply with the bot mentioned: the Minecraft author is pinged.
        const mcMention = { mentions: { users: new Map([['3', { id: '3', username: 'VBot' }]]) } };
        const mcPinged = await send('Your reply here', 'mc-msg', mcMention);
        assert.strictEqual(
            mcPinged.map(part => part.text).join(''),
            '↳ Replying to @Person\n  > hey there\n  > second line\n\n@Sender: Your reply here'
        );
        assert.deepStrictEqual(pings, [['Person', 'Sender']], 'replying with the bot mentioned pings the Minecraft author');

        // Reply with the ping option off: it is relayed and quoted, no ping.
        const mcMulti = await send('Your reply here', 'mc-msg', { mentions: { users: new Map() } });
        assert.strictEqual(
            mcMulti.map(part => part.text).join(''),
            '↳ Replying to @Person\n  > hey there\n  > second line\n\n@Sender: Your reply here'
        );
        assert.strictEqual(pings.length, 0, 'replying without the bot mentioned does not ping the Minecraft author');

        bridge.destroy();
    });

    await check('discord finds a server\'s channel by name and creates it in a category when missing', async () => {
        const { DiscordBridge } = require('../src/discord');

        const channel = (id, name, type = 0) => ({
            id,
            name,
            type,
            isTextBased: () => type === 0,
            send: async () => {}
        });

        const cache = new Map([['111', channel('111', 'welcome')], ['222', channel('222', 'norat-2')]]);
        const created = [];
        const guild = {
            id: 'g1',
            channels: {
                cache,
                fetch: async () => {},
                create: async options => {
                    created.push(options);
                    const made = channel(`new-${created.length}`, options.name, options.type ?? 0);
                    cache.set(made.id, made);
                    return made;
                }
            }
        };

        const bots = [
            { id: 'kbpw-2', state: 'ready', server: { id: 'kbpw-2', username: 'Bot', channelId: null }, online: new Map() },
            { id: 'norat-2', state: 'ready', server: { id: 'norat-2', username: 'Bot', channelId: null }, online: new Map() },
            { id: 'kaboom', state: 'ready', server: { id: 'kaboom', username: 'Bot', channelId: '404' }, online: new Map() }
        ];

        const bridge = new DiscordBridge({
            config: {
                bot: {},
                discord: { enabled: true, token: 'x', guildId: 'g1', relay: { chat: true, discord: true } }
            },
            manager: { list: () => bots, on() {}, removeListener() {} },
            logger
        });
        bridge.client = {
            isReady: () => true,
            guilds: { cache: new Map([['g1', guild]]), fetch: async () => guild },
            channels: {
                cache: new Map(),
                fetch: async id => { throw new Error(`Unknown channel ${id}`); }
            }
        };
        bridge.started = true;
        bridge.buildRelays();

        // A channel id in config is still the first choice, even before it is
        // known to be gone.
        assert.strictEqual(bridge.relays.get('kaboom').channelId, '404');

        await bridge.provisionChannels();

        assert.deepStrictEqual(created.map(options => options.name), ['minecraft', 'kbpw-2', 'kaboom']);
        assert.strictEqual(created[0].type, 4, 'the channels get a category');
        assert.strictEqual(created[1].type, 0, 'a text channel');
        assert.strictEqual(created[1].parent, 'new-1', 'the channel is filed under the category');
        assert.strictEqual(created[2].parent, 'new-1');
        assert.strictEqual(bridge.relays.get('kbpw-2').channelId, 'new-2');
        assert.strictEqual(bridge.relays.get('norat-2').channelId, '222', 'the channel with that name is reused');
        assert.strictEqual(bridge.relays.get('kaboom').channelId, 'new-3', 'a dead channel id is replaced');
        assert.ok(!bridge.channelBots.has('404'), 'the dead channel is no longer bridged');
        assert.strictEqual(bridge.channelBots.get('new-2').id, 'kbpw-2');
        assert.strictEqual(bridge.channelBots.get('new-3').id, 'kaboom');
        assert.strictEqual(bots[0].server.channelId, 'new-2', 'the bot knows the channel it was given');

        // Provisioning runs once: a second ready event does not create more.
        assert.deepStrictEqual(await bridge.provisionChannels(), []);
        assert.strictEqual(created.length, 3);

        // A category named in config is used as it is, even before a name is
        // looked up.
        cache.set('cat-7', channel('cat-7', 'servers', 4));
        const catBots = [{ id: 'one', state: 'ready', server: { id: 'one', username: 'Bot', channelId: null }, online: new Map() }];
        const cat = new DiscordBridge({
            config: {
                bot: {},
                discord: { enabled: true, token: 'x', guildId: 'g1', categoryId: 'cat-7', relay: { chat: true, discord: true } }
            },
            manager: { list: () => catBots, on() {}, removeListener() {} },
            logger
        });
        cat.client = bridge.client;
        cat.started = true;
        cat.buildRelays();
        await cat.provisionChannels();
        assert.strictEqual(created.length, 4, 'no category was made');
        assert.strictEqual(created[3].name, 'one');
        assert.strictEqual(created[3].parent, 'cat-7');

        // Off means no channel is looked up or made.
        const offBots = bots.map(bot => ({ ...bot, server: { ...bot.server, channelId: null } }));
        const off = new DiscordBridge({
            config: {
                bot: {},
                discord: { enabled: true, token: 'x', guildId: 'g1', autoChannels: false, relay: { chat: true, discord: true } }
            },
            manager: { list: () => offBots, on() {}, removeListener() {} },
            logger
        });
        off.client = bridge.client;
        off.started = true;
        off.buildRelays();
        assert.deepStrictEqual(await off.provisionChannels(), []);
        assert.strictEqual(off.relays.size, 0, 'nothing is bridged without a channel');
        assert.strictEqual(created.length, 4, 'no channel is created');
    });

    await check('the relay keeps sending past a line longer than one message', async () => {
        const { DiscordBridge, splitLine, takeBatch } = require('../src/discord');

        // A batch that takes nothing leaves the buffer untouched, so every line
        // behind it waits forever: that is a relay that stops sending for good.
        const long = 'x'.repeat(5000);
        const batch = takeBatch([long]);
        assert.strictEqual(batch.consumed, 1, 'a long line is taken, not skipped');
        assert.ok(batch.content.length <= 1900);
        assert.strictEqual(batch.content.length + batch.rest.length, long.length);

        // A cut never lands in the middle of an escape sequence.
        const [head, rest] = splitLine('\x1b[38;2;255;0;0m' + 'y'.repeat(4000), 1900);
        assert.ok(!/\x1b(?:\[[0-9;]*)?$/.test(head), 'no half an escape at the end');
        assert.match(rest, /^y/);

        const posted = [];
        const bot = {
            id: 'kbpw',
            state: 'ready',
            server: { username: 'Bot', channelId: '111' },
            online: new Map(),
            client: {},
            chat: () => true
        };
        const bridge = new DiscordBridge({
            config: { bot: {}, discord: { enabled: true, token: 'x', relay: { chat: true, discord: true } } },
            manager: { list: () => [bot], on() {}, removeListener() {} },
            logger
        });
        bridge.client = {
            isReady: () => true,
            channels: { cache: new Map([['111', { send: async message => { posted.push(message.content); } }]]) }
        };
        bridge.started = true;
        bridge.buildRelays();

        bridge.handleMinecraftChat(bot, { ansi: long, line: long });
        bridge.handleMinecraftChat(bot, { ansi: 'after the long line', line: 'after the long line' });

        const relay = bridge.relays.get('kbpw');
        for (let round = 0; round < 4 && relay.buffer.length; round++) await bridge.flush(relay);

        assert.ok(posted.length >= 2, 'the long line went out in pieces');
        assert.ok(posted.every(content => content.length <= 2000), 'every message fits Discord');
        assert.ok(posted.join('\n').includes('after the long line'), 'the line behind it is still relayed');

        bridge.destroy();
    });

    await check('a discord message waits for the core instead of vanishing', async () => {
        const { DiscordBridge } = require('../src/discord');

        const sent = [];
        const bot = {
            id: 'kbpw',
            state: 'ready',
            accepting: false,
            server: { username: 'Bot', channelId: '111' },
            online: new Map(),
            client: { version: '1.20.1' },
            // A paced core refuses for a moment, the way a refill does.
            chat: text => (bot.accepting ? (sent.push(text), true) : false)
        };
        const bridge = new DiscordBridge({
            config: { bot: {}, discord: { enabled: true, token: 'x', relay: { chat: true, discord: true } } },
            manager: { list: () => [bot], on() {}, removeListener() {} },
            logger
        });
        bridge.client = { isReady: () => true, channels: { cache: new Map() } };
        bridge.started = true;
        bridge.buildRelays();

        await bridge.handleDiscordMessage({
            guild: {},
            author: { bot: false, username: 'Alex', id: '1' },
            member: { displayName: 'Alex' },
            channelId: '111',
            content: 'held until the core is back'
        });

        assert.strictEqual(sent.length, 0, 'the core refused it');
        assert.strictEqual(bridge.outbound.get('kbpw')?.length, 1, 'it is held, not lost');

        bot.accepting = true;
        bridge.drainOutbound('kbpw');

        assert.strictEqual(sent.length, 1);
        assert.match(sent[0], /held until the core is back/);
        assert.strictEqual(bridge.outbound.has('kbpw'), false, 'nothing is left waiting');

        bridge.destroy();
    });

    await check('a prefixed packet still relays what was said', () => {
        const { chatEventFromPacket } = require('../src/minecraft/chat');

        // The plugin puts the rank prefix and name in `message` and the rest of
        // the line beside it; taking the first field posted the bare name.
        const event = chatEventFromPacket('system_chat', {
            message: { text: '[OP] NitoriBotJava', color: 'dark_red', bold: true },
            content: {
                text: '[OP] NitoriBotJava ',
                color: 'dark_red',
                bold: true,
                extra: [{ text: 'hello there', color: 'red' }]
            }
        });

        assert.match(event.line, /hello there/);
        assert.match(event.ansi, /hello there/);
    });

    await check('a message written under an empty key is still spoken', () => {
        const { chatEventFromPacket } = require('../src/minecraft/chat');
        const { toAnsi } = require('../src/minecraft/text');

        // Essentials' `/sudo <player> c:<message>` writes what was said under an
        // empty key, which the client draws like `text`. The relay stopped at
        // the rank prefix and the name, so the message never reached Discord.
        const event = chatEventFromPacket('profileless_chat', {
            message: {
                text: '',
                extra: [
                    {
                        text: '',
                        extra: [
                            { text: '[', color: 'dark_red', bold: true },
                            { text: 'OP', color: 'red', bold: true },
                            { text: '] ', color: 'dark_red', bold: true }
                        ]
                    },
                    { text: '', extra: [{ text: 'VojtaV12', color: 'red' }] },
                    { '': ':' },
                    { '': ' ' },
                    { '': 'hello there from schizo' }
                ]
            }
        });

        assert.strictEqual(event.line, '[OP] VojtaV12: hello there from schizo');
        // The message is drawn in the default colour, not in the name's red.
        assert.ok(event.ansi.endsWith('\x1b[0m: hello there from schizo\x1b[0m'), event.ansi);
        assert.strictEqual(toAnsi({ '': 'plain' }), 'plain');
    });

    await check('a server line keeps the sender the packet names', () => {
        const { chatEventFromPacket } = require('../src/minecraft/chat');

        // Profileless chat is how a server sends `/say` and other non-player
        // lines: the message is only the message, the sender is beside it.
        const said = chatEventFromPacket('profileless_chat', {
            message: { text: 'hello there' },
            type: { chatType: 0, name: { text: 'Server' }, targetName: null },
            name: { text: 'Server' },
            target: null
        });
        assert.strictEqual(said.line, '[Server] hello there');
        assert.strictEqual(said.ansi, '[Server] hello there');
        assert.strictEqual(said.username, '', 'a server line is not a player');
        assert.strictEqual(said.verified, false);

        // Disguised chat names it in senderName instead.
        assert.strictEqual(
            chatEventFromPacket('disguised_chat', {
                message: { text: 'hi' },
                senderName: { text: 'Console' }
            }).line,
            '[Console] hi'
        );

        // Vanilla /say already has the name in the message: it is not added twice.
        assert.strictEqual(
            chatEventFromPacket('system_chat', {
                content: { translate: 'chat.type.announcement', with: ['Server', 'hello there'] }
            }, { 'chat.type.announcement': '[%s] %s' }).line,
            '[Server] hello there'
        );
    });

    await check('a translate bomb is capped instead of expanding', () => {
        const { flatten, toAnsi, toParts, MAX_TEXT } = require('../src/minecraft/text');

        // Sixteen placeholders nested eight deep is 16^8 characters from a few
        // hundred bytes, which is how a server crashes a client that renders it.
        let bomb = { text: 'x' };
        for (let depth = 0; depth < 8; depth++) {
            bomb = { translate: '%1$s'.repeat(16), with: [bomb] };
        }

        const started = Date.now();
        const flat = flatten(bomb);
        const ansi = toAnsi(bomb);
        const parts = toParts(bomb);
        assert.ok(flat.length <= MAX_TEXT, `flatten stopped at ${flat.length}`);
        assert.ok(ansi.length <= MAX_TEXT * 2, `ansi stopped at ${ansi.length}`);
        assert.ok(JSON.stringify(parts).length <= MAX_TEXT * 2, 'tellraw parts stopped');
        assert.ok(Date.now() - started < 2000, 'the bomb was not expanded');

        // The line is still readable, not thrown away.
        assert.strictEqual(flat.length > 0, true);
    });

    await check('translate keys become sentences', () => {
        const { flatten, toAnsi } = require('../src/minecraft/text');
        const { chatEventFromPacket } = require('../src/minecraft/chat');

        const lang = { 'advMode.setCommand.success': 'Command set: %s' };
        const component = {
            translate: 'advMode.setCommand.success',
            with: [{ text: 'whois 9Pon4Inkr7Kn' }]
        };

        assert.strictEqual(flatten(component, lang), 'Command set: whois 9Pon4Inkr7Kn');
        // No table means the key, the way a client shows a missing string.
        assert.strictEqual(flatten(component), 'advMode.setCommand.successwhois 9Pon4Inkr7Kn');

        const event = chatEventFromPacket('system_chat', { content: component }, lang);
        assert.strictEqual(event.line, 'Command set: whois 9Pon4Inkr7Kn');

        // The format and each argument are drawn with their own run of colour,
        // even when both end up the same, so arguments can keep theirs.
        assert.strictEqual(
            toAnsi({ ...component, color: 'gray' }, lang),
            '\x1b[38;2;170;170;170mCommand set: \x1b[38;2;170;170;170mwhois 9Pon4Inkr7Kn\x1b[0m'
        );

        // The real en_us table that ships with minecraft-data resolves the key
        // the server actually sends.
        const { languageFor } = require('../src/minecraft/chat');
        const real = languageFor('1.20.1');
        assert.strictEqual(
            chatEventFromPacket('system_chat', { content: component }, real).line,
            'Command set: whois 9Pon4Inkr7Kn'
        );

        // Legacy § colours become ANSI so they survive into Discord.
        assert.strictEqual(
            toAnsi({ text: '\u00a76Gold \u00a7rwhite' }),
            '\x1b[38;2;255;170;0mGold \x1b[0mwhite\x1b[0m'
        );

        // Styles reach the line too, inherited by the parts that do not set them.
        assert.strictEqual(
            toAnsi({ text: 'rank', bold: true, color: 'red', extra: [{ text: ' name', underlined: true }] }),
            '\x1b[38;2;255;85;85m\x1b[1mrank\x1b[38;2;255;85;85m\x1b[1m\x1b[4m name\x1b[0m'
        );

        // Some servers send the format itself as the translate key.
        assert.strictEqual(
            flatten({
                translate: '[%s] %s › %s',
                with: [{ text: 'kbpw' }, { text: 'ChomeNS' }, { text: 'tienda?' }]
            }, lang),
            '[kbpw] ChomeNS › tienda?'
        );

        // The format's colour only frames the line: the arguments keep their
        // own colours, which is what keeps a ChipmunkMod name green.
        const chipmunk = chatEventFromPacket('system_chat', {
            content: {
                translate: '[%s] %s › %s',
                color: 'dark_gray',
                with: [
                    { text: 'ChipmunkMod', color: 'green' },
                    { text: 'VojtaV12', color: 'green' },
                    {
                        text: 'v:whoami',
                        color: 'gray',
                        clickEvent: { action: 'copy_to_clipboard', value: 'v:whoami' }
                    }
                ]
            }
        });
        assert.strictEqual(chipmunk.line, '[ChipmunkMod] VojtaV12 › v:whoami');
        assert.match(chipmunk.ansi, /\x1b\[38;2;85;255;85mVojtaV12/, 'the name keeps its green');
        assert.match(chipmunk.ansi, /\x1b\[38;2;170;170;170mv:whoami/, 'the message keeps its grey');

        // Indexed placeholders are used by a few messages.
        assert.strictEqual(
            flatten({ translate: 'multiplayer.player.joined', with: [{ text: 'Alex' }] }, {
                'multiplayer.player.joined': '%s joined the game'
            }),
            'Alex joined the game'
        );
    });

    await check('player chat relays the message, not the rank prefix', () => {
        const { chatEventFromPacket } = require('../src/minecraft/chat');

        // Some servers put the decorated display name in `message`; only the
        // message component belongs in the body.
        const event = chatEventFromPacket('player_chat', {
            senderName: { text: 'VojtaV12' },
            plainMessage: 'hello there',
            message: { text: '[OP] VojtaV12', color: 'gray' },
            unsignedChatContent: { text: 'hello there', color: 'yellow' }
        });

        assert.strictEqual(event.line, '<VojtaV12> hello there');
        // The server's own grey prefix and yellow body, not a colour of ours.
        assert.strictEqual(
            event.ansi,
            '\x1b[38;2;170;170;170m[OP] VojtaV12\x1b[0m \x1b[38;2;255;255;85mhello there\x1b[0m'
        );

        const plain = chatEventFromPacket('player_chat', {
            senderName: { text: 'VojtaV12' },
            plainMessage: 'hi',
            message: { text: '[OP] VojtaV12', color: 'gray' }
        });

        assert.strictEqual(plain.ansi, '\x1b[38;2;170;170;170m[OP] VojtaV12\x1b[0m hi');

        // Any colour the server picks survives, including a hex one it invented.
        const hexed = chatEventFromPacket('player_chat', {
            senderName: { text: 'VojtaV12' },
            networkName: { text: '[VIP] VojtaV12', color: '#55aaff' },
            plainMessage: 'yo'
        });
        assert.match(hexed.ansi, /\x1b\[38;2;85;170;255m\[VIP\] VojtaV12/);
    });

    await check("player chat keeps the server's own decoration", () => {
        const { chatEventFromPacket } = require('../src/minecraft/chat');

        // A real packet from a Kaboom (Paper) server: the whole decorated line -
        // rank prefix, name, separator and message - is unsignedChatContent, and
        // plainMessage is only what was said. Relaying the fallback dropped the
        // prefix and printed '<VojtaV12> normal chat test' instead.
        const event = chatEventFromPacket('player_chat', {
            plainMessage: 'normal chat test',
            networkName: { text: '', extra: [{ text: 'VojtaV12', color: 'red' }] },
            unsignedChatContent: {
                text: '',
                extra: [
                    {
                        text: '',
                        extra: [
                            { text: '[', color: 'dark_red', bold: true },
                            { text: 'OP', color: 'red', bold: true },
                            { text: '] ', color: 'dark_red', bold: true }
                        ]
                    },
                    { text: '', extra: [{ text: 'VojtaV12', color: 'red' }] },
                    { '': ':' },
                    { '': ' ' },
                    { '': 'normal chat test' }
                ]
            }
        });

        assert.strictEqual(event.username, 'VojtaV12');
        assert.ok(!event.ansi.includes('<VojtaV12>'), 'the fallback framing is not used');
        assert.ok(event.ansi.includes('\x1b[38;2;255;85;85m\x1b[1mOP'), 'the rank prefix is drawn');
        assert.ok(event.ansi.endsWith('\x1b[0m: normal chat test\x1b[0m'), event.ansi);
    });

    await check('discord /auth never escalates and tells the player privately', () => {
        const { DiscordBridge } = require('../src/discord');

        const grants = [];
        const registry = {
            permissions: {
                grant: (name, level, by) => {
                    grants.push({ name, level, by });
                    return level;
                },
                levelFor: ({ name }) => (String(name).toLowerCase() === 'adminperson' ? LEVEL.ADMIN : LEVEL.PUBLIC)
            }
        };
        const sent = [];
        const targetUuid = offlineUuid('Alex');
        const targetBot = {
            id: 'kbpw',
            state: 'ready',
            client: { version: '1.21.4' },
            online: new Map([['alex', { name: 'Alex', uuid: targetUuid }]]),
            chat: text => (sent.push(text), true)
        };
        const bridge = new DiscordBridge({
            config: { discord: { trustedId: 'T', adminId: 'A', ownerId: 'O' } },
            manager: { list: () => [targetBot] },
            logger,
            registry
        });
        const member = roles => ({
            roles: { cache: new Map(roles.map(role => [role, {}])) },
            user: { id: 'U' }
        });

        // Nobody without a staff role can hand out ranks.
        assert.strictEqual(bridge.grantRank(member([]), 'Alex', 'trusted').ok, false);

        // A Trusted member cannot grant admin, but can grant trusted.
        assert.strictEqual(bridge.grantRank(member(['T']), 'Alex', 'admin').ok, false);
        assert.strictEqual(bridge.grantRank(member(['T']), 'Alex', 'trusted').ok, true);
        assert.strictEqual(sent.length, 1, 'the authed player gets a private notice');
        assert.match(sent[0], /^\/tellraw @p\[nbt=\{UUID:uuid\("/);
        assert.match(sent[0], /authenticated as/);
        assert.match(sent[0], /trusted/);

        // Nor can they strip someone who outranks them.
        assert.strictEqual(bridge.grantRank(member(['T']), 'AdminPerson', 'public').ok, false);

        // Admin cannot create an owner; owner can.
        assert.strictEqual(bridge.grantRank(member(['A']), 'Alex', 'owner').ok, false);
        assert.strictEqual(bridge.grantRank(member(['O']), 'Alex', 'owner').ok, true);
        assert.strictEqual(sent.length, 2);
        assert.match(sent[1], /authenticated as/);
        assert.match(sent[1], /owner/);

        // An offline player cannot get an in-game notice.
        targetBot.online.clear();
        assert.strictEqual(bridge.grantRank(member(['O']), 'Offline', 'trusted').ok, true);
        assert.strictEqual(sent.length, 2);

        // Removing the rank also tells the player privately.
        targetBot.online.set('alex', { name: 'Alex', uuid: targetUuid });
        assert.strictEqual(bridge.grantRank(member(['O']), 'Alex', 'public').ok, true);
        assert.strictEqual(sent.length, 3);
        assert.match(sent[2], /rank has been removed/);

        // Names are validated before anything is stored.
        assert.strictEqual(bridge.grantRank(member(['O']), 'not a name!', 'trusted').ok, false);

        assert.deepStrictEqual(grants.map(grant => [grant.name, grant.level, grant.by]), [
            ['Alex', LEVEL.TRUSTED, 'discord:U'],
            ['Alex', LEVEL.OWNER, 'discord:U'],
            ['Offline', LEVEL.TRUSTED, 'discord:U'],
            ['Alex', LEVEL.PUBLIC, 'discord:U']
        ]);
    });

    await check('discord links and attachments open in game', () => {
        const { describeMessage, discordComponent } = require('../src/discord');

        const parts = describeMessage({
            content: 'look at https://example.com/a now',
            attachments: new Map([['1', { url: 'https://cdn.example.com/x.png', name: 'x.png' }]]),
            stickers: new Map(),
            embeds: []
        });

        const link = parts.find(part => part.click?.action === 'open_url' && part.text === 'https://example.com/a');
        assert.ok(link, 'a pasted link is clickable');
        assert.strictEqual(link.click.value, 'https://example.com/a');

        const attachment = parts.find(part => part.text === ' [attachment]');
        assert.ok(attachment, 'an attachment is a labelled button');
        assert.strictEqual(attachment.click.value, 'https://cdn.example.com/x.png');
        assert.strictEqual(attachment.click.action, 'open_url');

        const text = parts.map(part => part.text).join('');
        assert.ok(text.includes('look at'), text);
        assert.ok(text.includes('now'), text);

        // Both the link and the attachment stay clickable in the final tellraw.
        const component = discordComponent({ author: 'Alex', message: parts });
        assert.strictEqual(component.filter(part => part.click?.action === 'open_url').length, 2);
        assert.strictEqual(component.map(part => part.text).join(''),
            '[Discord] @Alex: look at https://example.com/a now [attachment]');
    });

    await check('rtp teleports to a random spot through the core', async () => {
        const output = await run('<Unranked> v:rtp');
        assert.strictEqual(typeof output, 'string');

        assert.match(output, /^Teleporting Unranked to \d+ 100 \d+$/);
        assert.strictEqual(sent.length, 2, 'the reply comes before the teleport');
        assert.match(sent[1], /^\/?tp Unranked \d+ 100 \d+$/);
    });

    await check('kick spams the whole payload every tick until the player is gone', async () => {
        const kick = require('../src/commands/kick');
        const {
            TELEPORT_INTERVAL_MS,
            TELEPORT_X,
            TELEPORT_Y,
            TELEPORT_Z,
            targetedTeleport,
            punishPayload
        } = require('../src/crash');
        assert.strictEqual(TELEPORT_INTERVAL_MS, 100, 'ten a second');
        assert.strictEqual(TELEPORT_X, 30000000, 'the border corner on x');
        assert.strictEqual(TELEPORT_Y, -20000000, 'the y the teleport exploit lands on');
        assert.strictEqual(TELEPORT_Z, 30000000, 'the border corner on z');

        const sent = [];
        const bot = {
            server: { username: 'vbot' },
            online: new Map([['steve', { name: 'Steve' }]]),
            core: {}
        };
        const ctx = {
            args: ['Steve', '--method', 'tp'],
            prefix: 'v:',
            bot,
            run: command => (sent.push(command), true),
            reply: text => sent.push(`[reply] ${text}`)
        };

        await kick.execute(ctx);
        const payload = punishPayload('Steve');
        const teleport = targetedTeleport('Steve');
        assert.strictEqual(teleport,
            'essentials:tppos Steve 30000000 -20000000 30000000 world_nether',
            'the nether teleport, at the border corner and the exploit y');
        assert.deepStrictEqual(sent.slice(0, payload.length), payload,
            'the whole payload goes out at once, nether first');
        assert.strictEqual(sent.some(command => command.startsWith('title ')), false,
            'the title kick is gone');
        assert.strictEqual(sent.some(command => command.startsWith('jumpscare ')), false,
            'and no jumpscare goes with it');
        assert.strictEqual(sent.length, payload.length + 1, 'and the reply follows it');
        assert.match(sent[payload.length], /ten times a second/);
        assert.ok(bot.kickLoops instanceof Map, 'the repeat is tracked on the bot');
        assert.strictEqual(bot.kickLoops.size, 1);

        // A second kick for the same name replaces the timer rather than adding
        // one, so the teleport still goes out once per tick.
        await kick.execute(ctx);
        assert.strictEqual(bot.kickLoops.size, 1, 'one timer per name');

        const count = () => sent.filter(command => command === teleport).length;
        const sentBefore = count();
        await new Promise(resolve => setTimeout(resolve, 500));
        const sentDuring = count();
        assert.ok(sentDuring - sentBefore >= 3,
            `ten a second: ${sentDuring - sentBefore} in half a second`);
        assert.ok(sentDuring - sentBefore <= 6,
            `and never faster than ten a second: ${sentDuring - sentBefore}`);

        bot.online.delete('steve');
        await new Promise(resolve => setTimeout(resolve, 160));
        const sentAfter = count();
        assert.strictEqual(sentAfter, sentDuring, 'nothing is sent once they left');
        assert.strictEqual(bot.kickLoops.size, 0, 'the loop clears itself');
    });

    await check('kick --method chat and title send the cached oversized payload every five seconds', async () => {
        const kick = require('../src/commands/kick');
        const { CHAT_METHOD_INTERVAL_MS, CHAT_START_REFS } = require('../src/crash');
        const sent = [];
        const bot = {
            server: { username: 'vbot' },
            online: new Map([['steve', { name: 'Steve' }]]),
            core: { ready: true }
        };
        const ctx = {
            args: ['Steve', '--method', 'chat'],
            prefix: 'v:',
            bot,
            run: command => (sent.push(String(command)), true),
            reply: text => (sent.push(`[reply] ${text}`), text)
        };

        await kick.execute(ctx);

        assert.strictEqual(CHAT_METHOD_INTERVAL_MS, 5000, 'every five seconds');
        assert.ok(!sent.some(command => command.startsWith('essentials:tppos')),
            'the teleport method is not mixed in');
        assert.strictEqual(sent.some(command => command.startsWith('title vbot ')), false,
            'the payload is not probed on the bot connection');
        const shots = sent.filter(command => command.startsWith('tellraw Steve '));
        assert.strictEqual(shots.length, 1, 'the payload goes out at once');
        assert.strictEqual(shots[0].split('{"nbt":"blob"').length - 1, CHAT_START_REFS,
            'the fixed size is used, not searched for');
        assert.strictEqual(bot.kickLoops?.size, 1, 'the five second loop is left running');

        // The same payload is reused for the next command, with no second seed.
        const seeds = sent.filter(command => command.startsWith('data merge storage '));
        assert.strictEqual(seeds.length, 1, 'the payload seed is written once');
        for (const timer of bot.kickLoops.values()) clearInterval(timer);
        bot.kickLoops.clear();

        // The title method uses the subtitle slot.
        sent.length = 0;
        await kick.execute({ ...ctx, args: ['Steve', '--method', 'title'] });
        const title = sent.find(command => command.startsWith('title Steve '));
        assert.ok(title && title.includes(' subtitle '), 'the title method is a subtitle');
        assert.ok(title.includes('"text":""'), 'and stays silent');
        assert.strictEqual(sent.filter(command => command.startsWith('data merge storage ')).length, 1,
            'the title seed is written once');
        for (const timer of bot.kickLoops.values()) clearInterval(timer);
        bot.kickLoops.clear();

        sent.length = 0;
        await kick.execute({ ...ctx, args: ['Steve', '--method', 'title'] });
        assert.strictEqual(sent.filter(command => command.startsWith('data merge storage ')).length, 0,
            'the cached title seed is reused, not recalculated');
        assert.strictEqual(sent.find(command => command.startsWith('title Steve ')), title,
            'the same title payload is reused forever');
        for (const timer of bot.kickLoops.values()) clearInterval(timer);
        bot.kickLoops.clear();
    });

    await check('kick takes --method chat and refuses an unknown method', async () => {
        const kick = require('../src/commands/kick');
        const EventEmitter = require('node:events');
        const client = new EventEmitter();
        const sent = [];
        const bot = {
            server: { username: 'vbot' },
            online: new Map([['steve', { name: 'Steve' }]]),
            core: { ready: true },
            client,
            chatProbeMs: 2
        };
        const run = args => kick.execute({
            args,
            prefix: 'v:',
            bot,
            run: command => {
                sent.push(String(command));
                if (command.startsWith('tellraw vbot ') &&
                    command.split('{"nbt":"blob"').length - 1 <= 250) {
                    client.emit('system_chat', { content: 'x'.repeat(200000) });
                }
                return true;
            },
            reply: text => (sent.push(`[reply] ${text}`), text)
        });

        sent.length = 0;
        const unknown = await run(['Steve', '--method', 'nope']);
        assert.match(unknown, /Unknown method "nope"\. Methods: tp, chat, title, tabflood\./);
        assert.strictEqual(sent.length, 1, 'an unknown method sends nothing');

        // The default is still the teleport, and --method=chat is the same flag.
        sent.length = 0;
        await run(['Steve', '--method=tp']);
        assert.ok(sent[0].startsWith('essentials:tppos Steve '), 'tp stays the default shape');
        for (const timer of bot.kickLoops?.values() ?? []) clearInterval(timer);
        bot.kickLoops?.clear();

        sent.length = 0;
        await run(['Steve', '--method=chat']);
        assert.ok(sent.some(command => command.startsWith('tellraw Steve ')), 'the equals form works too');
        assert.ok(!sent.some(command => command.startsWith('essentials:tppos')), 'and does not mix methods');
    });

    await check('kick accepts @a, @p and @r selectors', async () => {
        const kick = require('../src/commands/kick');
        const { targetedTeleport } = require('../src/crash');

        const sent = [];
        const bot = {
            server: { username: 'vbot' },
            online: new Map([
                ['steve', { name: 'Steve' }],
                ['alex', { name: 'Alex' }]
            ]),
            core: {}
        };
        const run = args => kick.execute({
            args: [...args, '--method', 'tp'],
            prefix: 'v:',
            bot,
            run: command => (sent.push(command), true),
            reply: text => (sent.push(`[reply] ${text}`), text)
        });
        const stopLoops = () => {
            for (const timer of bot.kickLoops?.values() ?? []) clearInterval(timer);
            bot.kickLoops?.clear();
        };

        await run(['@a']);
        assert.strictEqual(sent[0], targetedTeleport('@a'), 'the whole list is teleported by selector');
        assert.strictEqual(sent[0],
            'execute in minecraft:the_nether run minecraft:tp @a 30000000 -20000000 30000000',
            'a selector keeps the vanilla form, which the server resolves');
        assert.strictEqual(bot.kickLoops.size, 1, 'one loop for @a, not one per player');
        assert.match(sent[1], /@a/);

        stopLoops();
        sent.length = 0;

        await run(['@p']);
        assert.strictEqual(sent[0], targetedTeleport('Steve'),
            'the player @p picked is aimed at by account');
        assert.strictEqual(sent[0],
            'essentials:tppos Steve 30000000 -20000000 30000000 world_nether');
        assert.match(sent[sent.length - 1], /@p \(Steve\)/);

        stopLoops();
        sent.length = 0;

        await run(['@r']);
        assert.match(sent[0], /^essentials:tppos (Steve|Alex) /,
            '@r picks one account, not a selector');
        assert.match(sent[sent.length - 1], /@r \((Steve|Alex)\)/);

        // A real uuid is the same target the private replies use, so a nick or a
        // renamed profile cannot make the payload miss.
        bot.online.set('steve', { name: 'Steve', uuid: '00000000-0000-0000-0000-000000000009' });
        bot.client = { version: '1.21.4' };
        stopLoops();
        sent.length = 0;
        await run(['Steve']);
        assert.strictEqual(sent[0],
            'essentials:tppos Steve 30000000 -20000000 30000000 world_nether',
            'the nether hop uses the account name');
        assert.ok(sent.includes('minecraft:kill @p[nbt={UUID:uuid("00000000-0000-0000-0000-000000000009")}]'),
            'and so is the kill');
        bot.online.set('steve', { name: 'Steve' });
        delete bot.client;

        stopLoops();
        sent.length = 0;

        // Selector arguments belong to the server, so they go through as written.
        await run(['@a[distance=..5]']);
        assert.strictEqual(sent[0], targetedTeleport('@a[distance=..5]'), 'arguments go through');
        stopLoops();
    });

    await check('portal guns make wall and floor portals with a partner exit', async () => {
        const { PortalGuns, colorsFor, dustPalette, directionFrom, yawForNormal } = require('../src/portals');
        const guns = new PortalGuns({
            bot: { chat: () => true, online: new Map(), client: { version: '1.21.4' } },
            logger: null
        });

        const colors = colorsFor('Steve');
        assert.strictEqual(colors.length, 2);
        assert.ok(colors.every(color => /^#[0-9a-f]{6}$/i.test(color)));
        assert.notStrictEqual(colors[0], colors[1], 'the two portals have different colors');
        assert.deepStrictEqual(colors, colorsFor('steve'), 'colors come from the name, not saved state');
        const palettes = colors.map(dustPalette);
        assert.ok(palettes.every(palette => palette.outline !== palette.fill), 'the fill is a darker shade of the ring');
        assert.notDeepStrictEqual(colorsFor('Alex'), colors, 'different players get different portal colors');

        const east = directionFrom(-90, 0);
        assert.ok(east.x > 0.99 && Math.abs(east.z) < 0.01, 'yaw -90 looks toward +X');
        assert.strictEqual(yawForNormal({ x: -1, y: 0, z: 0 }), 90);

        const wall = guns.makePortal('owner', 0, colors[0], {
            block: { x: 4, y: 100, z: 5 }, normal: { x: -1, y: 0, z: 0 },
            hit: { x: 4, y: 101.4, z: 5.5 }, distance: 4
        });
        assert.ok(Math.abs((wall.box.maxX - wall.box.minX) - 1) < 1e-6, 'wall box is one block thick');
        assert.ok(Math.abs((wall.box.maxY - wall.box.minY) - 2) < 1e-6, 'wall portal is two blocks tall');
        assert.ok(wall.exit.x < wall.center.x, 'the exit is in front of the wall, not inside it');

        // A level shot at eye height lands on the block above the feet; the
        // portal still comes down to the feet so walking in needs no jump.
        const level = guns.makePortal('owner', 0, colors[0], {
            block: { x: 4, y: 101, z: 5 }, normal: { x: -1, y: 0, z: 0 },
            hit: { x: 4, y: 101.62, z: 5.5 }, distance: 5,
            direction: { x: -1, y: 0, z: 0 }
        });
        assert.ok(Math.abs(level.exit.y - 100) < 1e-6, 'a level shot still sits at the feet');

        // A shot aimed up keeps the height it hit instead of dropping to the feet.
        const aimedUp = guns.makePortal('owner', 0, colors[0], {
            block: { x: 4, y: 111, z: 5 }, normal: { x: -1, y: 0, z: 0 },
            hit: { x: 4, y: 111.62, z: 5.5 }, distance: 20,
            direction: { x: -0.866, y: 0.5, z: 0 }
        });
        assert.ok(Math.abs(aimedUp.exit.y - 111) < 1e-6, 'a shot aimed up keeps the hit height');
        const visuals = guns.portalVisuals(wall);
        assert.strictEqual(visuals.length, 13, 'a wall portal has a fill and 12 outline points');
        assert.ok(visuals[0].startsWith(`particle minecraft:dust{color:[${palettes[0].fill}],scale:2} 3.97 100.9 5.5 `),
            'the wall portal fill uses the darkened first gun color');
        assert.ok(visuals[0].endsWith(' 0 80 force'), 'the fill is one dust cloud');
        const outline = visuals.slice(1);
        assert.ok(outline.every(command => command.startsWith(`particle minecraft:dust{color:[${palettes[0].outline}],scale:2} `)),
            'the wall ring uses the first gun color');
        assert.ok(outline.every(command => command.endsWith(' 0 0 0 0 8 force')),
            'each ring point is a small dust spot');
        for (const command of outline) {
            const point = /scale:2\} ([\d.-]+) ([\d.-]+) ([\d.-]+) 0 0 0 0 8 force$/.exec(command);
            assert.ok(point, `the ring point is a dust spot: ${command}`);
            assert.strictEqual(Number(point[1]), 3.97, 'the wall ring lies on the wall face');
            assert.ok(Math.abs(Number(point[2]) - 100.9) <= 0.901 && Math.abs(Number(point[3]) - 5.5) <= 0.451,
                'the wall ring fits the portal opening');
        }
        const opening = guns.openingVisuals(wall);
        assert.strictEqual(opening.length, 14, 'the opening plays the sound and draws the filled ring');
        assert.ok(opening[0].command.includes('minecraft:block.end_portal.spawn'),
            'the portal opens with the end portal spawn sound');
        assert.ok(opening.slice(1).every(item => typeof item === 'string' && item.startsWith('particle minecraft:dust{')),
            'the opening draws the portal fill and ring');

        const zWall = guns.makePortal('owner', 0, colors[0], {
            block: { x: 1, y: 100, z: 8 }, normal: { x: 0, y: 0, z: -1 },
            hit: { x: 1.5, y: 101.4, z: 8 }, distance: 5
        });
        assert.deepStrictEqual(zWall.basis.right, { x: 1, y: 0, z: 0 }, 'a Z wall portal is wide along X');
        assert.ok(Math.abs((zWall.box.maxX - zWall.box.minX) - 1) < 1e-6, 'a Z wall box is one block wide');
        assert.ok(Math.abs((zWall.box.maxZ - zWall.box.minZ) - 1) < 1e-6, 'a Z wall box is one block thick');
        assert.ok(Math.abs(Math.abs(zWall.exit.yaw) - 180) < 0.01, 'the exit looks away from the Z wall');
        assert.ok(zWall.exit.z < zWall.center.z, 'the exit is in front of the Z wall');

        const floor = guns.makePortal('owner', 0, colors[0], {
            block: { x: 1, y: 99, z: 2 }, normal: { x: 0, y: 1, z: 0 },
            hit: { x: 1.5, y: 100, z: 2.5 }, distance: 3
        });
        assert.ok(floor.exit.y > floor.box.maxY + 0.5, 'a floor portal lifts the player above its box');
        const floorVisuals = guns.portalVisuals(floor);
        assert.strictEqual(floorVisuals.length, 13, 'a floor portal has a fill and 12 circle points');
        assert.ok(floorVisuals[0].startsWith(`particle minecraft:dust{color:[${palettes[0].fill}],scale:2} `),
            'the floor fill uses the darkened first gun color');
        const circle = floorVisuals.slice(1);
        assert.strictEqual(circle.length, 12, 'a floor portal circle has 12 points');
        assert.ok(circle.every(command => command.startsWith(`particle minecraft:dust{color:[${palettes[0].outline}],scale:2} `)),
            'the circle uses the first gun color');
        for (const command of circle) {
            const point = /scale:2\} ([\d.-]+) ([\d.-]+) ([\d.-]+) 0 0 0 0 8 force$/.exec(command);
            assert.ok(point, `the circle point is a single dust spot: ${command}`);
            assert.ok(Math.abs(Number(point[1]) - 1.5) <= 0.451 && Math.abs(Number(point[3]) - 2.5) <= 0.451,
                'the circle stays inside one block');
            assert.strictEqual(Number(point[2]), 100.03, 'the floor circle lies flat on the floor');
        }

        const ceiling = guns.makePortal('owner', 0, colors[0], {
            block: { x: 2, y: 110, z: 2 }, normal: { x: 0, y: -1, z: -0 },
            hit: { x: 2.5, y: 110, z: 2.5 }, distance: 3, look: { x: 1, z: 0 }
        });
        assert.ok(ceiling.basis.right.y === 0 && ceiling.basis.up.y === 0, 'a ceiling portal lies flat');
        assert.ok(Math.abs(ceiling.basis.up.x - 1) < 1e-6, 'a ceiling portal turns with the player facing');
        assert.ok(Math.abs(ceiling.basis.right.z + 1) < 1e-6, 'the ceiling width turns with it');
        assert.ok(ceiling.exit.y < ceiling.center.y, 'a ceiling portal exits below the ceiling');
        const ceilingCircle = guns.portalOutline(ceiling);
        assert.strictEqual(ceilingCircle.length, 12, 'a ceiling portal is a 12 point circle too');
        assert.strictEqual(guns.portalVisuals(ceiling).length, 13, 'a ceiling portal has a fill and 12 circle points');
        assert.ok(ceilingCircle.every(command => command.includes('scale:2} ') && command.endsWith(' 0 0 0 0 8 force')),
            'the ceiling circle stays inside one block');

        guns.solidAt = (x) => (x >= 100 ? { solid: true, name: 'stone' } : { solid: false, name: 'air' });
        const far = guns.raycast({ x: 0.5, y: 64, z: 0.5 }, { x: 1, y: 0, z: 0 });
        assert.ok(far && far.distance >= 99.5 && far.distance <= 100, 'portal shots reach 100 blocks');

        const other = guns.makePortal('owner', 1, colors[1], {
            block: { x: 4, y: 100, z: 9 }, normal: { x: -1, y: 0, z: 0 },
            hit: { x: 4, y: 101.4, z: 9.5 }, distance: 4
        });
        const orangeVisuals = guns.portalVisuals(other);
        assert.ok(orangeVisuals[0].startsWith(`particle minecraft:dust{color:[${palettes[1].fill}],scale:2} `),
            'the second portal fill uses the darkened second gun color');
        assert.ok(orangeVisuals.slice(1).every(command =>
            command.startsWith(`particle minecraft:dust{color:[${palettes[1].outline}],scale:2} `)),
            'the second portal ring uses the second gun color');
        const tp = guns.tpCommand(wall, other);
        assert.match(tp, /^tp @e\[x=[\d.-]+,y=[\d.-]+,z=[\d.-]+,dx=0,dy=1,dz=0\] /);
        assert.ok(tp.endsWith(`${other.exit.x} ${other.exit.y} ${other.exit.z} 90 0`), 'entering one exits the other');

        // Leaving the game clears a gun holder exactly like portal clear.
        const leaver = '00000000-0000-0000-0000-00000000000a';
        const leaveSent = [];
        const leaveBot = {
            server: { username: 'VBot' },
            online: new Map([['steve', { name: 'Steve', uuid: leaver }]]),
            core: { ready: true, run: command => (leaveSent.push(command), true) },
            client: { version: '1.21.4' },
            uuidFor: () => leaver,
            pendingRenames: new Map(),
            sessionNames: new Map([[leaver, 'Steve']]),
            renames: new Map(),
            listed: new Set(['steve']),
            onlinePrimed: false,
            forgetRename() {},
            clearRank() { return false; }
        };
        const leaveGuns = new PortalGuns({ bot: leaveBot, logger: null });
        leaveBot.portalGuns = leaveGuns;
        assert.strictEqual(leaveGuns.give('Steve').ok, true, 'the leaving player gets a gun first');
        const leaveRecord = leaveGuns.players.get(leaver);
        leaveRecord.portals[0] = leaveGuns.makePortal(leaveRecord.key, 0, leaveRecord.colors[0], {
            block: { x: 4, y: 100, z: 5 }, normal: { x: -1, y: 0, z: 0 },
            hit: { x: 4, y: 101.4, z: 5.5 }, distance: 4
        });
        leaveRecord.portals[1] = leaveGuns.makePortal(leaveRecord.key, 1, leaveRecord.colors[1], {
            block: { x: 6, y: 100, z: 5 }, normal: { x: -1, y: 0, z: 0 },
            hit: { x: 6, y: 101.4, z: 5.5 }, distance: 6
        });
        leaveGuns.animations.set(`${leaveRecord.key}:0`, {});
        leaveGuns.visualQueue.push({ command: 'particle test', key: `${leaveRecord.key}:0` });
        leaveSent.length = 0;
        Bot.prototype.handlePlayerRemove.call(leaveBot, { players: [{ uuid: leaver }] });
        assert.strictEqual(leaveSent.filter(command => command.startsWith('clear Steve ')).length, 2,
            'a gun holder who leaves runs both gun clear commands');
        assert.strictEqual(leaveGuns.hasGunHolder(), false, 'the leaving player no longer holds a gun');
        assert.deepStrictEqual(leaveGuns.status('Steve'), [false, false], 'the leaving player loses both portals');
        assert.strictEqual(leaveGuns.animations.size, 0, 'the leaving player loses portal animations');
        assert.strictEqual(leaveGuns.visualQueue.length, 0, 'the leaving player loses queued portal visuals');
        leaveSent.length = 0;
        assert.strictEqual(leaveGuns.left('Steve', leaver), false, 'a second leave does nothing');
        assert.strictEqual(leaveSent.length, 0, 'a player without a gun runs no portal command on leave');

        assert.strictEqual(guns.noteLine('[VPG1] '), true, 'the empty selector line is swallowed');
        assert.strictEqual(guns.noteLine('hello'), false);

        const give = guns.giveCommand('Steve', colors[0], 'Portal Gun I', 'carrot_on_a_stick');
        assert.ok(give.includes('minecraft:item_model="minecraft:spyglass"'), 'the gun uses the spyglass model');
    });

    await check('portal guns read the real height of each dimension', async () => {
        const { PortalGuns } = require('../src/portals');
        const guns = new PortalGuns({
            bot: { chat: () => true, online: new Map(), client: { version: '1.21.4' } },
            logger: null
        });
        const dimension = (height, minY) => ({
            type: 'compound',
            value: {
                height: { type: 'int', value: height },
                min_y: { type: 'int', value: minY }
            }
        });
        guns.noteRegistry({
            id: 'dimension_type',
            entries: [
                { key: 'minecraft:overworld', value: dimension(384, -64) },
                { key: 'minecraft:the_nether', value: dimension(256, 0) },
                { key: 'minecraft:the_end', value: dimension(256, 0) }
            ]
        });
        guns.noteWorld({ dimension: 0, name: 'minecraft:overworld' });
        assert.deepStrictEqual(guns.worldOptions, { minY: -64, worldHeight: 384 }, 'overworld is 384 high from -64');
        guns.noteWorld({ dimension: 1, name: 'minecraft:the_nether' });
        assert.deepStrictEqual(guns.worldOptions, { minY: 0, worldHeight: 256 }, 'the nether is 256 high from 0');
        assert.strictEqual(guns.chunkOptions()[0].minY, 0, 'the known height is tried first');
    });

    await check('portal shots do not pass through blocks in unloaded chunks', async () => {
        const { PortalGuns } = require('../src/portals');
        const guns = new PortalGuns({
            bot: { chat: () => true, online: new Map(), core: { ready: true } },
            logger: null
        });
        // The client sees chunks below x=95 and a block at x=80. The wall at
        // x=105 sits in a missing chunk, so the client ray passes through it.
        guns.solidAt = x => (x === 80 ? { solid: true, name: 'stone' }
            : (x >= 95 ? null : { solid: false, name: 'air' }));
        const eye = { x: 110.5, y: 100, z: 0.5 };
        const dir = { x: -1, y: 0, z: 0 };
        const clientHit = guns.raycast(eye, dir);
        assert.ok(clientHit && clientHit.block.x === 80, 'the client ray crosses the missing chunks');
        assert.ok(guns.lastRayMissing > 0, 'the client ray reports the missing chunks');
        const probed = [];
        guns.bot.core = {
            ready: true,
            runTracked: async command => {
                probed.push(command);
                const x = Number(/positioned ([\d.-]+) /.exec(command)[1]);
                return x < 106 ? '00000000-0000-0000-0000-000000000000' : 'no entity was found';
            }
        };
        const limit = Math.min(120, clientHit.distance + 0.1);
        const serverHit = await guns.serverRaycast({ name: 'P' }, 'P', eye, dir, 'minecraft:overworld', limit);
        assert.ok(serverHit && serverHit.block.x === 105, 'the server finds the wall in the missing chunk first');
        const distances = probed.map(command => 110.5 - Number(/positioned ([\d.-]+) /.exec(command)[1]));
        assert.ok(Math.max(...distances) <= limit + 1e-6, 'the server probe stops at the client hit distance');

        // The shot uses the server hit when the client ray crossed missing chunks.
        guns.worldName = 'minecraft:overworld';
        guns.lookup = async () => ({
            pos: { x: 109.5, y: 99, z: 0.5 }, rotation: { yaw: 90, pitch: 0 }, dimension: 'minecraft:overworld'
        });
        guns.raycast = () => {
            guns.lastRayMissing = 8;
            return clientHit;
        };
        let asked = null;
        guns.serverRaycast = async (_entry, _name, _eye, _dir, _dim, maxDistance) => {
            asked = maxDistance;
            return { block: { x: 105, y: 100, z: 0 }, normal: { x: 1, y: 0, z: 0 },
                hit: { x: 106, y: 100.5, z: 0.5 }, distance: 4.5, direction: dir };
        };
        guns.enqueueVisual = () => {};
        guns.players.set('p', {
            key: 'p', name: 'P', gun: true, portals: [null, null], colors: ['#ff0000', '#00ff00']
        });
        await guns.shoot('P', 0);
        assert.ok(Math.abs(asked - (clientHit.distance + 0.1)) < 1e-6,
            'the server checks the ray up to the client hit plus a small margin');
        assert.strictEqual(guns.players.get('p').portals[0].block.x, 105, 'the portal lands on the wall in front');
        guns.players.get('p').gun = false;
    });

    await check('portal particles are not lost when the core is paced', async () => {
        const { PortalGuns } = require('../src/portals');
        const guns = new PortalGuns({
            bot: { chat: () => true, online: new Map(), core: { ready: true } },
            logger: null
        });
        guns.players.set('p', {
            key: 'p', name: 'P', gun: true, portals: [null, null], colors: ['#ff0000', '#00ff00']
        });
        const sent = [];
        let calls = 0;
        guns.run = command => {
            calls += 1;
            if (calls % 3 === 0) return false;
            sent.push(command);
            return true;
        };
        const commands = Array.from({ length: 24 }, (_, i) => `particle ${i}`);
        guns.enqueueVisual(commands);
        for (let i = 0; i < 100 && sent.length < commands.length; i++) {
            await new Promise(resolve => setTimeout(resolve, 15));
        }
        assert.deepStrictEqual(sent, commands, 'all 24 points go out in order');
        guns.players.get('p').gun = false;
    });

    await check('portal guns notice dropped guns and use tppos across worlds', async () => {
        const { PortalGuns, bukkitWorld } = require('../src/portals');
        const sent = [];
        const checks = [];
        const answers = [];
        const bot = {
            state: 'ready',
            server: { username: 'VBot' },
            online: new Map([['steve', { name: 'Steve', uuid: 'u1' }], ['alex', { name: 'Alex', uuid: 'u2' }]]),
            client: { version: '1.21.4' },
            core: {
                ready: true,
                run: command => (sent.push(command), true),
                runTracked: async command => {
                    checks.push(command);
                    return answers.shift() ?? null;
                }
            },
            uuidFor: name => (name === 'Alex' ? 'u2' : 'u1')
        };
        const guns = new PortalGuns({ bot, logger: null });
        assert.strictEqual(guns.give('Steve').ok, true, 'Steve gets his guns');
        const record = guns.players.get('u1');
        const hit = { block: { x: 4, y: 100, z: 5 }, normal: { x: -1, y: 0, z: 0 },
            hit: { x: 4, y: 101.4, z: 5.5 }, distance: 4 };
        record.portals[0] = guns.makePortal('u1', 0, record.colors[0], hit);
        record.portals[1] = guns.makePortal('u1', 1, record.colors[1], hit);

        // A dropped gun is gone from the inventory, so its slot turns off.
        answers.push('No items were found on player Steve', 'Found 1 matching item on player Steve');
        await guns.checkGuns();
        assert.ok(checks[0].startsWith('clear Steve minecraft:carrot_on_a_stick[') && checks[0].endsWith('] 0'),
            'the check only counts the first gun');
        assert.strictEqual(guns.holdsSlot(record, 0), false, 'the dropped gun I is off');
        assert.strictEqual(guns.holdsSlot(record, 1), true, 'gun II still counts');
        assert.strictEqual(record.portals[0], null, 'portal I closes with its gun gone');
        assert.ok(record.portals[1], 'portal II stays open');

        answers.push('No items were found on player Steve');
        await guns.checkGuns();
        assert.strictEqual(guns.hasGunHolder(), false, 'no gun is left');
        assert.deepStrictEqual(record.portals, [null, null], 'both portals close');
        sent.length = 0;

        // An unreadable answer leaves the holder alone.
        assert.strictEqual(guns.give('Steve').ok, true, 'Steve gets his guns again');
        answers.push('Unknown answer');
        await guns.checkGuns();
        assert.strictEqual(guns.hasGunHolder(), true, 'an unreadable check changes nothing');

        // A player who is not a holder cannot use a picked up gun.
        sent.length = 0;
        assert.strictEqual(guns.noteLine('[VPG1] Alex'), true, 'a shot line from a non-holder is swallowed');

        // Two worlds: the pair asks for players in the box and hops them with tppos.
        const nether = guns.makePortal('u1', 0, record.colors[0], { ...hit });
        nether.world = 'minecraft:the_nether';
        const overworld = guns.makePortal('u1', 1, record.colors[1], { ...hit });
        overworld.world = 'minecraft:overworld';
        record.portals = [nether, overworld];
        sent.length = 0;
        guns.teleportPoll();
        const ask = sent.find(command => command.startsWith('execute in minecraft:the_nether run tellraw VBot '));
        assert.ok(ask, 'the nether side asks who stands in its box');
        assert.strictEqual(sent.some(command => command.startsWith('tp @e[')), false,
            'a cross-world pair does not use plain tp');
        const token = /\[VPT(\d+)\]/.exec(ask)[1];
        assert.strictEqual(guns.noteLine(`[VPT${token}] Alex`), true, 'the answer line is read');
        const n = value => Number(value.toFixed(3));
        const exit = overworld.exit;
        const place = `${n(exit.x)} ${n(exit.y)} ${n(exit.z)}`;
        assert.ok(sent.includes(`essentials:tppos Alex ${place} world`),
            'the player hops to the overworld with tppos');
        assert.ok(sent.includes(`execute in minecraft:overworld run tp Alex ${place} ${n(exit.yaw)} ${n(exit.pitch)}`),
            'the exit rotation is set in the destination world');
        assert.strictEqual(bukkitWorld('minecraft:the_nether'), 'world_nether', 'Essentials nether name');
        assert.strictEqual(bukkitWorld('minecraft:the_end'), 'world_the_end', 'Essentials end name');
        record.gun = false;
    });

    await check('car is built from displays and a horse, then cleared by command and on leave', async () => {
        const { Cars, tagFor } = require('../src/cars');
        const { Bot } = require('../src/bot/bot');
        const sent = [];
        let entityAlive = true;
        let riding = false;
        const uuid = '00000000-0000-0000-0000-00000000000c';
        const bot = {
            state: 'ready',
            server: { username: 'VBot' },
            online: new Map([['steve', { name: 'Steve', uuid }]]),
            core: {
                ready: true,
                run: command => (sent.push(command), true),
                runTracked: async command => {
                    if (command.includes(' Pos')) return 'Steve has the following entity data: [10.0d, 64.0d, 20.0d]';
                    if (command.includes(' Rotation')) return 'Steve has the following entity data: [90.0f, 0.0f]';
                    if (command.includes('] Passengers')) {
                        if (!entityAlive) return 'No entity was found';
                        return riding
                            ? 'Steve has the following entity data: [{id:"minecraft:player"}]'
                            : 'Steve has the following entity data: []';
                    }
                    if (command.includes('] UUID')) {
                        return entityAlive
                            ? 'Steve has the following entity data: [I;1,2,3,4]'
                            : 'No entity was found';
                    }
                    return '';
                }
            },
            client: { version: '1.21.4' },
            uuidFor: () => uuid,
            pendingRenames: new Map(),
            sessionNames: new Map([[uuid, 'Steve']]),
            renames: new Map(),
            listed: new Set(['steve']),
            onlinePrimed: false,
            forgetRename() {},
            clearRank() { return false; }
        };
        const cars = new Cars({ bot, logger: null });
        bot.cars = cars;

        const tag = tagFor('Steve', uuid);
        assert.match(tag, /^vcar_[a-z0-9]+$/, 'each player gets a safe car tag');
        const result = await cars.spawn('Steve', uuid, '@p');
        assert.strictEqual(result.ok, true, 'the car spawns');
        assert.strictEqual(result.tag, tag, 'the tag belongs to the player');
        assert.strictEqual(sent.filter(command => command.startsWith('summon minecraft:horse 7 64 20 ')).length, 1,
            'one invisible horse is summoned in front of the player');
        assert.strictEqual(sent.filter(command => command.startsWith('summon minecraft:block_display 7 64 20 ')).length, 17,
            'all 17 body pieces are summoned in front of the player');
        assert.ok(sent.every(command => command.includes(JSON.stringify(tag))), 'every part carries the owner tag');
        assert.ok(sent.filter(command => command.includes(`Tags:["${tag}","${tag}_last"]`)).length === 1,
            'the last body piece carries the completion tag');
        assert.ok(sent.some(command => command.includes('Rotation:[90f,0f]')), 'the horse starts facing the player');
        assert.ok(sent.some(command => command.includes('NoAI:1b') && command.includes('invisibility')
            && command.includes('minecraft:movement_speed')), 'the invisible horse drives the car');
        assert.ok(!sent.some(command => /falling_block|command_block|repeating|chain_command/.test(command)),
            'no falling or command blocks are spawned');
        assert.ok(!sent.some(command => /^\/?execute\b/.test(command)), 'no spawn command uses execute');

        sent.length = 0;
        cars.tick();
        assert.strictEqual(sent.length, 2, 'one tick sends the follow and level commands');
        assert.strictEqual(sent[0],
            `tp @e[type=minecraft:block_display,tag=${tag}] @n[type=minecraft:horse,tag=${tag}]`,
            'the displays follow the tagged horse');
        assert.strictEqual(sent[1],
            `execute as @e[type=minecraft:block_display,tag=${tag}] rotated as @n[type=minecraft:horse,tag=${tag}] run rotate @s ~ 0`,
            'the car keeps the horse yaw with pitch 0, so looking up or down does not tilt it');

        // Alive and riding: the watch check remembers the rider and sends nothing.
        cars.stopTimer();
        sent.length = 0;
        riding = true;
        await cars.watch();
        assert.strictEqual(sent.length, 0, 'a full car is left alone');
        assert.strictEqual(cars.findRecord('Steve', uuid).riding, true, 'the watch check sees the rider');

        // /de or the entity limit removed the car: summon it again and remount.
        entityAlive = false;
        sent.length = 0;
        await cars.watch();
        assert.ok(sent.includes(`kill @e[type=minecraft:horse,tag=${tag}]`), 'the repair clears old horse parts');
        assert.ok(sent.includes(`kill @e[type=minecraft:block_display,tag=${tag}]`), 'the repair clears old body parts');
        assert.strictEqual(sent.filter(command => command.startsWith('summon minecraft:horse 7 64 20 ')).length, 1,
            'the repair summons the horse again');
        assert.strictEqual(sent.filter(command => command.startsWith('summon minecraft:block_display 7 64 20 ')).length, 17,
            'the repair summons the whole body again');
        assert.ok(sent.includes(`ride @p mount @e[type=minecraft:horse,tag=${tag},limit=1]`),
            'the rider is put back on the repaired car');
        const extraRepair = sent.filter(command => !command.startsWith('kill ') && !command.startsWith('summon '));
        assert.strictEqual(extraRepair.length, 1, `the repair uses no extra worker commands: ${extraRepair.join(' | ')}`);
        assert.ok(!sent.some(command => /^\/?execute\b/.test(command)), 'the repair does not use execute');
        entityAlive = true;

        // Alive but not riding: the next repair does not put anyone on the car.
        riding = false;
        sent.length = 0;
        await cars.watch();
        assert.strictEqual(cars.findRecord('Steve', uuid).riding, false, 'the watch check sees the empty seat');
        entityAlive = false;
        sent.length = 0;
        await cars.watch();
        assert.strictEqual(sent.some(command => command.startsWith('ride ')), false,
            'a rider who left the seat is not put back on');
        entityAlive = true;

        sent.length = 0;
        Bot.prototype.handlePlayerRemove.call(bot, { players: [{ uuid }] });
        assert.ok(sent.includes(`kill @e[type=minecraft:horse,tag=${tag}]`), 'leaving kills the car horse');
        assert.ok(sent.includes(`kill @e[type=minecraft:block_display,tag=${tag}]`), 'leaving kills the car body');
        assert.strictEqual(cars.has('Steve', uuid), false, 'the car is forgotten on leave');
        assert.strictEqual(cars.timer, null, 'the loop stops when no car is left');

        sent.length = 0;
        assert.strictEqual((await cars.spawn('Steve', uuid, '@p')).ok, true, 'the player can spawn a new car');
        sent.length = 0;
        const car = require('../src/commands/car');
        const replies = [];
        const ctx = {
            bot,
            username: 'Steve',
            account: 'Steve',
            uuid,
            self: '@p',
            args: ['clear'],
            reply: text => (replies.push(text), text)
        };
        await car.execute(ctx);
        assert.strictEqual(replies[0], 'Cleared your car.', 'car clear answers');
        assert.ok(sent.includes(`kill @e[type=minecraft:horse,tag=${tag}]`), 'car clear kills the horse');
        assert.ok(sent.includes(`kill @e[type=minecraft:block_display,tag=${tag}]`), 'car clear kills the body');
        assert.strictEqual(cars.has('Steve', uuid), false, 'car clear forgets the car');
        assert.strictEqual(cars.timer, null, 'car clear stops the loop');

        const repliesAgain = [];
        await car.execute({ ...ctx, reply: text => (repliesAgain.push(text), text) });
        assert.strictEqual(repliesAgain[0], 'You have no car.', 'a second clear says there is no car');
        assert.ok(!sent.some(command => /^\/?execute\b/.test(command)), 'no car command uses execute');
    });

    await check('chatspy and chatlink relay real player chat between servers', async () => {
        const chatsync = require('../src/chatsync');
        const { LEVEL } = require('../src/permissions');
        const spy = require('../src/commands/chatspy');
        const link = require('../src/commands/chatlink');
        assert.strictEqual(registry.find('chatspy').level, LEVEL.TRUSTED, 'chatspy is trusted only');
        assert.strictEqual(registry.find('chatlink').level, LEVEL.TRUSTED, 'chatlink is trusted only');
        chatsync.reset();

        const makeBot = id => {
            const sent = [];
            return {
                id,
                state: 'ready',
                server: { id, host: `${id}.example`, port: 25565, username: `bot_${id}` },
                sent,
                chat: command => (sent.push(String(command)), true)
            };
        };
        const a = makeBot('alpha');
        const b = makeBot('beta');
        const bots = new Map([[a.id, a], [b.id, b]]);
        const manager = { bots };
        const run = async (command, bot, args) => {
            const replies = [];
            await command.execute({
                bot, bots, args,
                prefix: 'v:',
                reply: text => (replies.push(text), text)
            });
            return replies.join('\n');
        };
        const chat = (bot, username, message, real = true) => chatsync.handleChat(manager, bot, {
            real,
            verified: real,
            parsed: { username, message },
            line: `<${username}> ${message}`
        });

        // chatspy: beta's player chat shows on alpha, not the other way round.
        await run(spy, a, ['beta']);
        assert.deepStrictEqual(chatsync.spyList('alpha'), ['beta']);
        assert.deepStrictEqual(chat(b, 'Steve', 'hello from beta'), ['alpha']);
        assert.ok(a.sent.some(command => command.startsWith('/tellraw @a ') && command.includes('hello from beta')));
        assert.strictEqual(b.sent.length, 0, 'the source server does not get its own spy line');

        // System chat, tellraw and bot output are never relayed.
        a.sent.length = 0;
        assert.deepStrictEqual(chat(b, 'Steve', 'fake', false), [], 'unverified system chat is ignored');
        assert.deepStrictEqual(chat(b, 'bot_beta', 'own output'), [], 'the bot own line is ignored');
        assert.strictEqual(a.sent.length, 0);

        // Turning spy off stops it.
        await run(spy, a, ['off']);
        a.sent.length = 0;
        assert.deepStrictEqual(chat(b, 'Steve', 'after off'), []);

        // chatlink: both servers see each other's player chat.
        await run(link, a, ['beta']);
        assert.deepStrictEqual(chatsync.linkList('alpha'), ['beta']);
        assert.deepStrictEqual(chatsync.linkList('beta'), ['alpha']);
        a.sent.length = 0;
        b.sent.length = 0;
        assert.deepStrictEqual(chat(a, 'Alex', 'one way'), ['beta']);
        assert.deepStrictEqual(chat(b, 'Steve', 'other way'), ['alpha']);
        assert.ok(b.sent.some(command => command.includes('one way')));
        assert.ok(a.sent.some(command => command.includes('other way')));

        // Unlinking stops both directions.
        await run(link, a, ['off']);
        a.sent.length = 0;
        b.sent.length = 0;
        assert.deepStrictEqual(chat(a, 'Alex', 'gone'), []);
        assert.deepStrictEqual(chat(b, 'Steve', 'gone too'), []);
        chatsync.reset();
    });

    await check('relayed netmsg, serverchat and chatlink text never runs a command', async () => {
        const chatsync = require('../src/chatsync');
        const netmsg = require('../src/commands/netmsg');
        const serverchat = require('../src/commands/serverchat');
        const chatlink = require('../src/commands/chatlink');
        const { PLAIN_MARKER, chatEventFromPacket } = require('../src/minecraft/chat');
        chatsync.reset();

        const makeBot = id => {
            const sent = [];
            return {
                id,
                state: 'ready',
                server: { id, host: `${id}.example`, port: 25565, username: `bot_${id}` },
                client: { version: '1.21.4' },
                sent,
                chat: command => (sent.push(String(command)), true)
            };
        };
        const alpha = makeBot('alpha');
        const beta = makeBot('beta');
        const bots = new Map([[alpha.id, alpha], [beta.id, beta]]);
        const manager = { bots };
        const replies = [];
        const ctxFor = (bot, args) => ({
            bot, bots, args, argString: args.join(' '), prefix: '=',
            username: 'Steve', level: 3, reply: text => (replies.push(text), text)
        });

        // The receiver is a real Bot that treats every relayed tellraw as an
        // incoming system chat line, the way the server echoes it back.
        const dispatches = [];
        const receiver = new Bot({
            server: { id: 'alpha', host: 'alpha.example', port: 25565, username: 'bot_alpha', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        const spyRegistry = Object.create(registry);
        spyRegistry.dispatch = async args => {
            dispatches.push(args);
            return true;
        };
        receiver.registry = spyRegistry;
        const originalPrefixes = config.bot.prefixes;
        config.bot.prefixes = ['=', ...originalPrefixes.filter(prefix => prefix !== '=')];

        const replay = commands => {
            for (const command of commands) {
                const match = /^\/tellraw @\S+ (.*)$/s.exec(command);
                assert.ok(match, `a relayed line goes out as tellraw: ${command}`);
                let content;
                try { content = JSON.parse(match[1]); } catch { content = match[1]; }
                assert.doesNotThrow(() => Bot.prototype.handleChatEvent.call(receiver, 'system_chat', { content }));
                const event = chatEventFromPacket('system_chat', { content });
                assert.strictEqual(event.plain, true, 'relayed text is marked plain');
                assert.ok(!event.line.includes(PLAIN_MARKER), 'the plain marker is not shown');
            }
        };

        try {
            // Normal netmsg still reaches every server.
            alpha.sent.length = 0;
            beta.sent.length = 0;
            await netmsg.execute(ctxFor(alpha, ['hello', 'everyone']));
            assert.ok(alpha.sent.some(command => command.startsWith('/tellraw @a ') && command.includes('hello everyone')),
                'netmsg reaches its own server');
            assert.ok(beta.sent.some(command => command.startsWith('/tellraw @a ') && command.includes('hello everyone')),
                'netmsg reaches the other server');

            // Normal serverchat still reaches its target and its source.
            alpha.sent.length = 0;
            beta.sent.length = 0;
            await serverchat.execute(ctxFor(alpha, ['beta', 'hi', 'beta']));
            assert.ok(beta.sent.some(command => command.includes('hi beta')), 'serverchat reaches the target');
            assert.ok(alpha.sent.some(command => command.includes('hi beta')), 'serverchat also shows on the source');

            // Normal chatlink still relays real player chat.
            await chatlink.execute(ctxFor(alpha, ['beta']));
            assert.deepStrictEqual(chatsync.linkList('alpha'), ['beta']);
            alpha.sent.length = 0;
            beta.sent.length = 0;
            const delivered = chatsync.handleChat(manager, beta, {
                real: true,
                verified: true,
                parsed: { username: 'Steve', message: 'hello linked' },
                line: '<Steve> hello linked'
            });
            assert.deepStrictEqual(delivered, ['alpha'], 'chatlink relays to the other server');
            assert.ok(alpha.sent.some(command => command.includes('hello linked')));

            // Replaying the normal relayed lines never reaches command dispatch.
            dispatches.length = 0;
            replay([...alpha.sent, ...beta.sent]);
            assert.strictEqual(dispatches.length, 0, 'normal relayed text is never a command');

            // A command-looking message passed through netmsg runs nothing.
            const attack = '=netmsg =netmsg =netmsg';
            alpha.sent.length = 0;
            beta.sent.length = 0;
            await netmsg.execute(ctxFor(alpha, attack.split(' ')));
            const netmsgRelayed = [...alpha.sent, ...beta.sent];
            assert.ok(netmsgRelayed.length >= 2, 'netmsg still sends the message');
            dispatches.length = 0;
            replay(netmsgRelayed);
            assert.strictEqual(dispatches.length, 0, 'netmsg text never reaches the command handler');

            // And through serverchat.
            alpha.sent.length = 0;
            beta.sent.length = 0;
            await serverchat.execute(ctxFor(alpha, ['beta', ...attack.split(' ')]));
            const serverchatRelayed = [...alpha.sent, ...beta.sent];
            assert.ok(serverchatRelayed.length >= 2, 'serverchat still sends the message');
            dispatches.length = 0;
            replay(serverchatRelayed);
            assert.strictEqual(dispatches.length, 0, 'serverchat text never reaches the command handler');

            // And through chatlink (and chatspy, which uses the same relay).
            alpha.sent.length = 0;
            beta.sent.length = 0;
            const linked = chatsync.handleChat(manager, beta, {
                real: true,
                verified: true,
                parsed: { username: 'Steve', message: attack },
                line: `<Steve> ${attack}`
            });
            assert.deepStrictEqual(linked, ['alpha'], 'chatlink still relays the message');
            dispatches.length = 0;
            replay([...alpha.sent, ...beta.sent]);
            assert.strictEqual(dispatches.length, 0, 'chatlink text never reaches the command handler');
        } finally {
            config.bot.prefixes = originalPrefixes;
            chatsync.reset();
            receiver.destroy?.();
        }
    });

    await check('rainbownick sets only the runner own name in rainbow hex through nick', async () => {
        const out = [];
        const runner = { ...fakeBot, chat: text => (out.push(String(text)), true) };
        await registry.dispatch({
            bot: runner,
            parsed: parseChatLine('<Steve> v:rainbownick Notch'),
            verified: true
        });

        // The nick is run as the runner first, without /sudo.
        const direct = out.find(line => line.startsWith('/nick '));
        assert.ok(direct, 'the nick goes out through /nick');
        assert.match(direct, /^\/nick Steve /, 'runs the nick as the player who asked, not the name typed');
        assert.ok(!out.some(line => line.startsWith('/sudo ')), 'sudo is only the fallback');
        const nick = direct.slice('/nick Steve '.length);
        const parts = nick.match(/&#[0-9a-f]{6}./g) || [];
        assert.strictEqual(parts.length, 'Notch'.length, 'one hex color per letter');
        assert.strictEqual(parts.map(part => part.slice(8)).join(''), 'Notch', 'the typed name is kept');
        assert.ok(new Set(parts.map(part => part.slice(2, 8))).size > 1, 'the letters form a gradient');

        // A refused /nick falls back to /sudo as the same player.
        const { EventEmitter } = require('node:events');
        const deniedOut = [];
        const denied = Object.assign(new EventEmitter(), fakeBot, {
            chat: text => (deniedOut.push(String(text)), true)
        });
        setTimeout(() => denied.emit('chat', {
            line: 'You do not have permission to use this command.',
            parsed: { username: 'Server', message: 'You do not have permission to use this command.' }
        }), 20);
        await registry.dispatch({
            bot: denied,
            parsed: parseChatLine('<Steve> v:rainbownick Notch'),
            verified: true
        });
        const sudo = deniedOut.find(line => line.startsWith('/sudo '));
        assert.ok(sudo, 'a refused nick falls back to sudo');
        assert.match(sudo, /^\/sudo Steve nick /);

        const empty = [];
        const emptyBot = { ...fakeBot, chat: text => (empty.push(String(text)), true) };
        await registry.dispatch({
            bot: emptyBot,
            parsed: parseChatLine('<Steve> v:rainbownick'),
            verified: true
        });
        assert.ok(!empty.some(line => line.startsWith('/sudo ')), 'no name means no sudo');
        const usage = empty.filter(line => line.startsWith('/tellraw ')).map(decodeReply).join(' ');
        assert.match(usage, /rainbownick <name>/);
    });

    await check('bruhify shows an animated rainbow actionbar to everyone and clears it', async () => {
        const out = [];
        const player = { ...fakeBot, chat: text => (out.push(String(text)), true) };

        await registry.dispatch({
            bot: player,
            parsed: parseChatLine('<Steve> v:bruhify hello'),
            verified: true
        });
        const first = out.find(line => line.startsWith('/title ') && line.includes(' actionbar '));
        assert.ok(first, 'the first actionbar title is sent');
        assert.match(first, /^\/title @a actionbar /, 'the title goes to every player');
        assert.match(first, /"text":"h"/);
        assert.ok(first.includes('"text":"o"'), 'the whole text is in the title');
        assert.ok(/"color":"#[0-9a-f]{6}"/.test(first), 'the letters carry rainbow hex colors');

        // The loop sends a new frame with the colors moved along.
        out.length = 0;
        await new Promise(resolve => setTimeout(resolve, 260));
        const second = out.find(line => line.startsWith('/title ') && line.includes(' actionbar '));
        assert.ok(second && second !== first, 'the title animates over time');
        assert.ok(out.filter(line => line.startsWith('/title ')).length >= 2, 'several frames go out per second');

        // Running it again replaces the old loop with the new text.
        out.length = 0;
        await registry.dispatch({
            bot: player,
            parsed: parseChatLine('<Steve> v:bruhify bye'),
            verified: true
        });
        out.length = 0;
        await new Promise(resolve => setTimeout(resolve, 450));
        const frames = out.filter(line => line.startsWith('/title ') && line.includes(' actionbar '));
        assert.ok(frames.length > 0 && frames.every(line => !line.includes('"text":"h"')),
            'only the new title loops, not the old one');
        // About ten frames a second: 450 ms is one frame from the command and
        // four from the loop, and two loops would send twice as many.
        assert.ok(frames.length >= 4 && frames.length <= 6, `one loop of frames (got ${frames.length})`);

        // No arguments stops the loop and clears the actionbar.
        out.length = 0;
        await registry.dispatch({
            bot: player,
            parsed: parseChatLine('<Steve> v:bruhify'),
            verified: true
        });
        const cleared = out.find(line => line.startsWith('/title ') && line.includes(' actionbar '));
        assert.ok(cleared, 'clearing sends an empty actionbar');
        assert.match(cleared, /^\/title @a actionbar /);
        assert.match(cleared, /"text":""/);
        out.length = 0;
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.strictEqual(out.filter(line => line.startsWith('/title ')).length, 0, 'the loop stopped');
    });

    await check('@mentions ping only the named players, including from Discord', async () => {
        const { extractMentions } = require('../src/mentions');
        const { DiscordBridge } = require('../src/discord');

        assert.deepStrictEqual(
            extractMentions('hi @Alex, @ALEX and @Steve. mail bob@example.com'),
            ['Alex', 'Steve'],
            'mentions are case-insensitive, unique and ignore email addresses'
        );

        const sent = [];
        const mentionBot = new Bot({
            server: { id: 'mentions', host: '127.0.0.1', port: 1, username: 'vbot', auth: 'offline' },
            config,
            store,
            permissions,
            registry: { dispatch: async () => {} },
            logger
        });
        mentionBot.chat = text => (sent.push(String(text)), true);

        const uuidA = '11111111-1111-3111-8111-111111111111';
        const uuidB = '22222222-2222-3222-8222-222222222222';
        const uuidC = '33333333-3333-3333-8333-333333333333';
        const uuidD = '44444444-4444-3444-8444-444444444444';
        mentionBot.online.set('alex', { name: 'Alex', uuid: uuidA });
        mentionBot.online.set('bob', { name: 'Bob', uuid: uuidB });
        mentionBot.online.set('steve', { name: 'Steve', uuid: uuidC });
        mentionBot.online.set('discordsender', { name: 'DiscordSender', uuid: uuidD });
        mentionBot.sessionNames.set(uuidA, 'Alex_Real');
        mentionBot.sessionNames.set(uuidB, 'Bob_Real');
        mentionBot.sessionNames.set(uuidC, 'Steve');
        mentionBot.sessionNames.set(uuidD, 'DiscordSender');
        mentionBot.realNames.remember('xX_Alex_Xx', 'Alex_Real');

        // One message with the display name, the real name, the nick, the sender
        // and an offline name: Alex and Steve are pinged once each.
        mentionBot.mentions.handle('Bob', 'hey @alex @ALEX_REAL @xX_Alex_Xx @bob @Steve @Ghost @steve', { uuid: uuidB });
        const soundFor = name => sent.filter(line => line.startsWith(`/execute at ${name} run playsound `));
        const barFor = name => sent.filter(line => line.startsWith(`/title ${name} actionbar `));

        assert.strictEqual(soundFor('Alex').length, 1, 'Alex is pinged once');
        assert.match(soundFor('Alex')[0], /playsound minecraft:entity\.player\.levelup master Alex ~ ~ ~ 1 1/,
            'the mention plays a pleasant sound only to Alex');
        assert.strictEqual(soundFor('Steve').length, 1, 'Steve is pinged once');
        assert.ok(!soundFor('Bob').length, 'the sender is not pinged');
        assert.ok(!soundFor('@a').length && !sent.some(line => /\s@a\b/.test(line)), 'nothing is sent to everyone');
        assert.ok(!sent.some(line => line.includes('Ghost')), 'an offline player is not pinged');

        assert.strictEqual(barFor('Alex').length, 1, 'Alex gets one action bar');
        assert.ok(barFor('Alex')[0].includes('Bob mentioned you'), 'the action bar names the sender');
        assert.ok(barFor('Steve')[0].includes('Bob mentioned you'));
        assert.ok(!barFor('Bob').length, 'the sender gets no action bar');

        // A Discord message relayed to Minecraft pings the same way, and a
        // Discord name that matches an online player is still the sender.
        const bridge = new DiscordBridge({
            config: { discord: { enabled: true, relay: { chat: true, discord: true } } },
            manager: { list: () => [mentionBot] },
            logger,
            registry: {}
        });
        bridge.client = { isReady: () => true };
        bridge.channelBots.set('channel-1', mentionBot);
        const relayed = [];
        bridge.sendToMinecraft = (target, component) => (relayed.push(component), true);

        sent.length = 0;
        await bridge.handleDiscordMessage({
            guild: { id: 'guild-1' },
            channelId: 'channel-1',
            author: { bot: false, username: 'DiscordSender', id: '42' },
            member: { displayName: 'DiscordSender' },
            content: 'hello @ALEX and @Steve and @DiscordSender'
        });

        assert.strictEqual(relayed.length, 1, 'the Discord message is relayed to Minecraft');
        assert.strictEqual(soundFor('Alex').length, 1, 'a Discord mention pings Alex');
        assert.strictEqual(soundFor('Steve').length, 1, 'a Discord mention pings Steve');
        assert.ok(barFor('Alex')[0].includes('DiscordSender mentioned you'), 'the action bar names the Discord sender');
        assert.ok(!soundFor('DiscordSender').length, 'the Discord sender is not pinged');

        // A real player chat packet runs the same ping through the bot's chat
        // event path, with no command typed.
        sent.length = 0;
        mentionBot.handleChatEvent('player_chat', {
            senderUuid: uuidB,
            networkName: { text: 'Bob' },
            plainMessage: 'ping @Alex please'
        });
        assert.strictEqual(soundFor('Alex').length, 1, 'a Minecraft chat line pings the mentioned player');
        assert.ok(barFor('Alex')[0].includes('Bob mentioned you'));
    });

    await check('nobody role blocks all bot use with no output', async () => {
        const { LEVEL, Permissions, levelName, parseLevel } = require('../src/permissions');
        const { AutoGame } = require('../src/autogame');

        assert.strictEqual(LEVEL.NOBODY, -1);
        assert.strictEqual(parseLevel('nobody'), LEVEL.NOBODY);
        assert.strictEqual(parseLevel(-1), LEVEL.NOBODY);
        assert.strictEqual(levelName(LEVEL.NOBODY), 'nobody');

        const nobodyStore = new Store(':memory:').open();
        try {
            const perms = new Permissions({
                config: {
                    permissions: {
                        owner: ['Boss'],
                        admin: ['Mod'],
                        trusted: ['Helper'],
                        nobody: ['BlockedCfg', 'Boss']
                    }
                },
                store: nobodyStore,
                logger
            });

            // Config list blocks the player, except config.owner cannot be locked out.
            assert.strictEqual(perms.levelFor({ name: 'BlockedCfg' }), LEVEL.NOBODY);
            assert.strictEqual(perms.levelFor({ name: 'Boss' }), LEVEL.OWNER);

            // Stored nobody grant blocks the player and persists through leave/restart clears.
            perms.grant('MutedGuy', 'nobody', 'discord:1', '11111111-1111-4111-8111-111111111111');
            assert.strictEqual(
                perms.levelFor({ name: 'MutedGuy', uuid: '11111111-1111-4111-8111-111111111111' }),
                LEVEL.NOBODY
            );
            assert.strictEqual(perms.clearRank('MutedGuy', '11111111-1111-4111-8111-111111111111'), false);
            assert.strictEqual(perms.clearSessionRanks(), 0);
            assert.strictEqual(
                perms.levelFor({ name: 'MutedGuy', uuid: '11111111-1111-4111-8111-111111111111' }),
                LEVEL.NOBODY
            );

            // Dispatch produces zero replies, sounds, hooks, or command runs.
            const reg = new CommandRegistry({
                dir: path.join(ROOT, 'src', 'commands'),
                config,
                permissions: perms,
                store: nobodyStore,
                logger
            }).loadAll();
            let hooked = 0;
            reg.chatHooks.push(async () => { hooked += 1; return true; });
            const outputs = [];
            const sounds = [];
            const mockBot = {
                id: 'nobody-test',
                client: { version: '1.21.4' },
                chat: text => { outputs.push(text); return true; },
                sendChat: text => { outputs.push(text); return true; },
                playSound: kind => { sounds.push(kind); },
                online: new Map(),
                listed: new Set(),
                uuidFor: () => null,
                accountFor: name => name
            };

            for (const msg of ['`help', '`unknowncmd', '`auth anything', 'hey vojta_b hello', 'A']) {
                const handled = await reg.dispatch({
                    bot: mockBot,
                    parsed: { username: 'MutedGuy', uuid: '11111111-1111-4111-8111-111111111111', message: msg },
                    verified: true,
                    real: true
                });
                assert.strictEqual(handled, false, `nobody message "${msg}" is completely ignored`);
            }
            assert.strictEqual(hooked, 0, 'nobody cannot trigger chat hooks');
            assert.strictEqual(outputs.length, 0, 'nobody gets zero replies/output');
            assert.strictEqual(sounds.length, 0, 'nobody gets zero sounds');

            // AutoGame ignores nobody in chat and never promotes nobody.
            const ag = new AutoGame({ manager: { bots: new Map() }, registry: reg, config, permissions: perms, logger });
            ag.active.set('nobody-test', { type: 'math', startedAt: Date.now(), answer: '4' });
            assert.strictEqual(ag.noteChat(mockBot, {
                real: true,
                parsed: { username: 'MutedGuy', uuid: '11111111-1111-4111-8111-111111111111', message: '4' }
            }), false);
            ag.award(mockBot, 'math', { name: 'MutedGuy', uuid: '11111111-1111-4111-8111-111111111111' });
            assert.strictEqual(
                perms.levelFor({ name: 'MutedGuy', uuid: '11111111-1111-4111-8111-111111111111' }),
                LEVEL.NOBODY,
                'autogame never promotes nobody to trusted'
            );

            // Discord: nobodyId role gets zero output and grantRank blocks silently.
            const { DiscordBridge } = require('../src/discord');
            const bridge = new DiscordBridge({
                config: {
                    discord: { nobodyId: 'role-nobody', trustedId: 'role-trusted', ownerId: 'role-owner' },
                    bot: config.bot
                },
                manager: { list: () => [mockBot] },
                registry: reg,
                logger
            });
            Object.defineProperty(bridge, 'ready', { value: true });
            const mkMember = roles => ({
                id: '99',
                user: { id: '99', username: 'u' },
                roles: { cache: new Set(roles) }
            });
            assert.strictEqual(bridge.rankFor(mkMember(['role-nobody'])), LEVEL.NOBODY);
            let discordReplied = false;
            await bridge.handleInteraction({
                isChatInputCommand: () => true,
                commandName: 'help',
                member: mkMember(['role-nobody']),
                reply: () => { discordReplied = true; }
            });
            assert.strictEqual(discordReplied, false, 'Discord interaction gets zero reply for nobody');
            assert.deepStrictEqual(
                await bridge.executeCommand(mockBot, mkMember(['role-nobody']), 'help'),
                { ok: false, text: '' }
            );
            outputs.length = 0;
            const granted = bridge.grantRank(mkMember(['role-trusted']), 'FreshUser', 'nobody');
            assert.strictEqual(granted.ok, true);
            assert.strictEqual(perms.levelFor({ name: 'FreshUser' }), LEVEL.NOBODY);
            assert.strictEqual(outputs.length, 0, 'granting nobody sends no in-game notice');
        } finally {
            nobodyStore.close();
        }
    });

    await check('deauth and maintenance are owner-only, persisted, and turn targets into nobody', async () => {
        const fs = require('node:fs');
        const os = require('node:os');
        const { LEVEL, Permissions } = require('../src/permissions');
        const deauthCmd = require('../src/commands/deauth');
        const maintenanceCmd = require('../src/commands/maintenance');

        assert.strictEqual(deauthCmd.level, 'owner');
        assert.strictEqual(maintenanceCmd.level, 'owner');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbot-deauth-'));
        const storePath = path.join(tmpDir, 'deauth.json');
        const dStore = new Store(':memory:').open();

        try {
            dStore.recordIp('IpUser', '203.0.113.10', '22222222-2222-4222-8222-222222222222');
            const perms = new Permissions({
                config: {
                    permissions: {
                        owner: ['OwnerGuy'],
                        trusted: ['TrustedGuy']
                    }
                },
                store: dStore,
                logger,
                storePath
            });

            const replies = [];
            const mkCtx = (args, level = LEVEL.OWNER) => ({
                args,
                prefix: '`',
                level,
                bot: {
                    onlinePlayer: () => null,
                    uuidFor: name => name.toLowerCase() === 'badplayer' ? '33333333-3333-4333-8333-333333333333' : null,
                    accountFor: name => name
                },
                store: dStore,
                permissions: perms,
                reply: text => replies.push(text)
            });

            // Add player, IP, and nick.
            await deauthCmd.execute(mkCtx(['player', 'BadPlayer']));
            await deauthCmd.execute(mkCtx(['ip', '203.0.113.10']));
            await deauthCmd.execute(mkCtx(['nick', '&c~BadNick']));

            // Invalid IP rejected.
            replies.length = 0;
            await deauthCmd.execute(mkCtx(['ip', 'not-an-ip']));
            assert.match(replies[0], /not a valid IP/i);

            // Check blocking across player (name + uuid), IP, nick, and trusted override.
            assert.strictEqual(perms.levelFor({ name: 'BadPlayer' }), LEVEL.NOBODY);
            assert.strictEqual(perms.levelFor({ name: 'RenamedAlt', uuid: '33333333-3333-4333-8333-333333333333' }), LEVEL.NOBODY);
            assert.strictEqual(perms.levelFor({ name: 'IpUser', uuid: '22222222-2222-4222-8222-222222222222' }), LEVEL.NOBODY);
            assert.strictEqual(perms.levelFor({ name: 'SomeReal', seenName: '~BadNick' }), LEVEL.NOBODY);
            assert.strictEqual(perms.levelFor({ name: 'NormalGuy' }), LEVEL.PUBLIC);
            assert.strictEqual(perms.levelFor({ name: 'OwnerGuy' }), LEVEL.OWNER);

            // Explicit deauth overrides trusted too.
            await deauthCmd.execute(mkCtx(['player', 'TrustedGuy']));
            assert.strictEqual(perms.levelFor({ name: 'TrustedGuy' }), LEVEL.NOBODY);
            await deauthCmd.execute(mkCtx(['remove', 'player', 'TrustedGuy']));
            assert.strictEqual(perms.levelFor({ name: 'TrustedGuy' }), LEVEL.TRUSTED);

            // Owner cannot be locked out by deauth.
            await deauthCmd.execute(mkCtx(['player', 'OwnerGuy']));
            assert.strictEqual(perms.levelFor({ name: 'OwnerGuy' }), LEVEL.OWNER);
            await deauthCmd.execute(mkCtx(['remove', 'player', 'OwnerGuy']));

            // Persistence across reload.
            await maintenanceCmd.execute(mkCtx(['on']));
            const reloaded = new Permissions({
                config: {
                    permissions: {
                        owner: ['OwnerGuy'],
                        trusted: ['TrustedGuy']
                    }
                },
                store: dStore,
                logger,
                storePath
            });
            assert.strictEqual(reloaded.isMaintenance(), true);
            assert.strictEqual(reloaded.levelFor({ name: 'BadPlayer' }), LEVEL.NOBODY);
            assert.strictEqual(reloaded.levelFor({ name: 'IpUser' }), LEVEL.NOBODY);
            assert.strictEqual(reloaded.levelFor({ name: 'SomeReal', seenName: 'BadNick' }), LEVEL.NOBODY);

            // Maintenance turns public and new joiners into nobody, keeps trusted+ working.
            assert.strictEqual(reloaded.levelFor({ name: 'NormalGuy' }), LEVEL.NOBODY);
            assert.strictEqual(reloaded.levelFor({ name: 'BrandNewJoiner' }), LEVEL.NOBODY);
            assert.strictEqual(reloaded.levelFor({ name: 'TrustedGuy' }), LEVEL.TRUSTED);
            assert.strictEqual(reloaded.levelFor({ name: 'OwnerGuy' }), LEVEL.OWNER);

            // Turning maintenance off restores public while keeping deauth entries blocked.
            await maintenanceCmd.execute(mkCtx(['off']));
            assert.strictEqual(perms.levelFor({ name: 'NormalGuy' }), LEVEL.PUBLIC);
            assert.strictEqual(perms.levelFor({ name: 'BadPlayer' }), LEVEL.NOBODY);

            // Removing entries restores access.
            await deauthCmd.execute(mkCtx(['remove', 'player', 'BadPlayer']));
            await deauthCmd.execute(mkCtx(['remove', 'ip', '203.0.113.10']));
            await deauthCmd.execute(mkCtx(['remove', 'nick', 'BadNick']));
            assert.strictEqual(perms.levelFor({ name: 'BadPlayer' }), LEVEL.PUBLIC);
            assert.strictEqual(perms.levelFor({ name: 'IpUser' }), LEVEL.PUBLIC);
            assert.strictEqual(perms.levelFor({ name: 'SomeReal', seenName: '~BadNick' }), LEVEL.PUBLIC);

            // Non-owner cannot run deauth or maintenance through CommandRegistry.
            const reg = new CommandRegistry({
                dir: path.join(ROOT, 'src', 'commands'),
                config,
                permissions: perms,
                store: dStore,
                logger
            }).loadAll();
            assert.strictEqual(reg.find('deauth').level, LEVEL.OWNER);
            assert.strictEqual(reg.find('maintenance').level, LEVEL.OWNER);
            assert.strictEqual(reg.find('maint').name, 'maintenance');
            assert.strictEqual(reg.find('unauth').name, 'deauth');

            // Discord maintenance gating: public member becomes nobody, trusted stays trusted.
            const { DiscordBridge } = require('../src/discord');
            const bridge = new DiscordBridge({
                config: {
                    discord: { trustedId: 'T', ownerId: 'O' },
                    bot: config.bot
                },
                manager: { list: () => [] },
                registry: reg,
                logger
            });
            const mkMember = roles => ({
                id: '55',
                user: { id: '55', username: 'u' },
                roles: { cache: new Set(roles) }
            });
            perms.setMaintenance(true);
            assert.strictEqual(bridge.rankFor(mkMember([])), LEVEL.NOBODY);
            assert.strictEqual(bridge.rankFor(mkMember(['T'])), LEVEL.TRUSTED);
            assert.strictEqual(bridge.rankFor(mkMember(['O'])), LEVEL.OWNER);
        } finally {
            dStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    store.close();

    console.log(results.join('\n'));
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    if (failed) {
        console.error(`${failed} check(s) failed`);
        process.exit(1);
    }
}

main().catch(error => {
    console.error('selfcheck crashed:', error);
    process.exit(1);
});
