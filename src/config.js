'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

class ConfigError extends Error {}

// A name nobody picked: eight characters of letters and numbers, with the mix a
// player name has (a capital, a lower-case letter and a digit somewhere). It is
// rolled once per run, so the bot keeps the name it joined with - a reconnect
// with a new name would lose op, its records and anything else tied to it.
const RANDOM_NAME_LENGTH = 8;

function randomName(length = RANDOM_NAME_LENGTH) {
    const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const lower = 'abcdefghijklmnopqrstuvwxyz';
    const digits = '0123456789';
    const all = upper + lower + digits;
    const pick = chars => chars[Math.floor(Math.random() * chars.length)];

    // Guaranteed to have a capital, a lower-case letter and a digit; the rest is
    // anything.
    const chars = length >= 3 ? [pick(upper), pick(lower), pick(digits)] : [];
    while (chars.length < length) chars.push(pick(all));
    for (let i = chars.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
}

function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaults() {
    return {
        minecraft: {
            version: false,
            servers: [],
            // Pull a live server list and join every server on it a bot can
            // play on (offline mode, no login/register plugin, up). Servers
            // already in `servers` above are never joined twice; see
            // src/discovery.js for what counts as joinable.
            discovery: {
                enabled: false,
                url: 'https://api.optmstc.dev/server-list/v1/servers',
                timeoutMs: 10000,
                // The list also decides what still exists: a configured server
                // it no longer has is left out of the run. Only this run is
                // affected - config.json is never rewritten.
                prune: true
            },
            connection: {
                // A lost connection is always rejoined after 5 to 6 seconds (see
                // RECONNECT_MIN_MS in src/bot/bot.js): there is no backoff, no
                // kick reason check and no attempt limit to configure.
                autoReconnect: true,
                // A server that takes the socket and then says nothing leaves the
                // bot "connecting" forever; this is how long it waits for the
                // login packet before the attempt is failed and retried.
                loginTimeoutMs: 30000,
                // How long one address of a server gets to accept a socket
                // before the next one (IPv4 first) is tried.
                connectTimeoutMs: 5000
            }
        },
        bot: {
            prefixes: ['`', '\u00b0', "'", '='],
            // In-game commands are started by one of `prefixes` above. Off: no
            // chat line can run a command, and only Discord (and the console)
            // reach the bot.
            inGamePrefixes: true,
            // Chat tag set with /prefix, not to be confused with the command
            // prefixes above. "&" colour codes are passed through as written.
            prefix: '&a[prefix: v\\]',
            // Off by default: many servers reject /prefix or leave the tag on
            // after the bot restarts, so the tag is only sent when asked for.
            prefixEnabled: false,
            // "tellraw" replies privately and needs the bot to be opped;
            // "chat" replies in normal chat.
            reply: 'tellraw',
        },
        permissions: {
            keys: { owner: '', admin: '', trusted: '' },
            // Names or uuids, one per entry. Nothing is ranked in code: a name
            // gets a rank from one of these lists or from the database, so an
            // empty list means nobody is ranked until one is filled in.
            owner: [],
            admin: [],
            trusted: []
        },
        list: {
            // How often @a is asked who is online, which is what catches
            // vanished players. A tab list alone cannot see them.
            scanMs: 20000
        },
        alts: {
            enabled: true,
            // The bot cannot see addresses; it reads them back from a server
            // command whose output carries the address, and /seen is the one
            // every server has. Empty means /alts only reports what is already
            // stored.
            lookupCommand: 'seen {player}',
            // Tried when the lookup command gives back no address.
            fallbackCommand: '',
            // Only /identity reads this one: whois prints the fields /seen does
            // not (uuid, gamemode, money...). Addresses never come from it.
            detailCommand: 'whois {player}',
            cacheMs: 600000,
            gapMs: 1200,
            timeoutMs: 3000,
            rescanMs: 60000
        },
        // A display name (EssentialsX nick) is not the account name. Commands
        // resolve it through the server's own /realname so replies and lookups
        // reach the account behind the nick. A nick shared by two players is
        // ambiguous and is left alone.
        realname: {
            enabled: true,
            command: 'realname {player}',
            cacheMs: 300000,
            timeoutMs: 3000
        },
        // The version each player joins on, read from ViaVersion: it is not in
        // the tab list, so `/viaver player <name>` is asked and the answer is
        // kept as the last version seen. `alts` shows it on the name's hover.
        versions: {
            enabled: true,
            command: 'viaver player {player}',
            // A version is re-read while the player is online, and the join
            // lookup is skipped when the stored one is this fresh.
            cacheMs: 600000,
            gapMs: 1500,
            timeoutMs: 4000,
            rescanMs: 300000
        },
        // A player's ping, read from `/ms <player>`. Nothing is polled: the
        // `ping` command refreshes it, and an `alts` hover queues one ask for a
        // player who is online.
        ping: {
            enabled: true,
            command: 'ms {player}',
            cacheMs: 60000,
            gapMs: 1000,
            timeoutMs: 4000
        },
        // A player who joins with mail waiting is told privately how much there
        // is, so an unread message is never silent. The notice waits for the
        // world and the core, and is retried while the player is still online.
        mail: {
            notifyOnJoin: true,
            delayMs: 4000,
            retryMs: 2500,
            attempts: 16
        },
        selfCare: {
            enabled: true,
            // A bot teleported into the end (or the nether) is brought back to
            // where it last stood in the overworld; nothing else can leave it.
            recoverWorld: true,
            // Ask for op when we have none, then stay in creative.
            creative: true,
            commandSpy: true,
            vanish: true,
            // Undo a mute as soon as the server announces it.
            unmute: true,
            // How the bot asks for creative: `packet` sends the change_gamemode
            // packet on 1.21.6 and newer, `command` types the gamemode command.
            // Older servers and a packet that cannot be sent use the command.
            gamemode: 'packet',
            // Self care goes out as chat lines: op, gamemode, spy and vanish are
            // what a player types. The bot leaves when these do not go out.
            chatCommands: true,
        },
        storage: {
            path: 'data/vbot.sqlite'
        },
        logging: {
            level: 'info',
            chat: true
        },
        // Local terminal control. Only starts when stdin is a TTY.
        console: {
            enabled: true
        },
        // Two-way chat with Discord. Channels come from discord.channels[<id>]
        // or from the server's own channelId.
        discord: {
            enabled: false,
            token: '',
            guildId: '',
            commandPrefix: '!',
            channels: {},
            // A server with no channel gets one: looked up by its name in the
            // configured guild, and created there when there is none. Needs the
            // bot to have Manage Channels, which an admin has.
            autoChannels: true,
            // Where those channels go. An id here wins; otherwise the category
            // with this name is found or made. An empty name means no category.
            categoryId: '',
            category: 'minecraft',
            trustedId: '',
            adminId: '',
            ownerId: '',
            adminIds: [],
            relay: {
                chat: true,
                discord: true
            }
        },
        // The chat model behind the `ai` command. The key is not here: it is
        // read from the environment (which .env fills), under `apiKeyEnv`.
        ai: {
            enabled: true,
            baseUrl: 'https://integrate.api.nvidia.com/v1',
            model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
            // Tried in order when the model above fails or is unavailable.
            fallbackModels: [],
            apiKeyEnv: 'NVIDIA_API_KEY',
            enableThinking: false,
            temperature: 0.6,
            // Reasoning and the answer share this on the endpoints that think
            // inside the completion, so it is sized for both.
            maxTokens: 2000,
            timeoutMs: 45000,
            // How many tool rounds one question gets, i.e. how many bot
            // commands the AI may run before it has to answer.
            maxToolRounds: 4
        },
        // Persistent per-server command loops (cloop).
        cloops: {
            enabled: true,
            minIntervalMs: 0
        },
        // The weather command asks weatherapi.com; the key is the operator's
        // own and is not in the repository.
        weather: {
            apiKey: null
        },
        // The shell command runs a shell on this machine, with no Docker; false
        // turns the whole command into a refusal, the way the reference does.
        shell: {
            enabled: true
        },
        chat: {
            // "auto" trusts unsigned chat until the server proves it signs
            // player chat; true always trusts it; false never does.
            trustUnsigned: 'auto',
            // Public commands (level: public) announce their output to everyone;
            // trusted and up reply privately to the asker. Off: everything is
            // private. Kaboom servers can broadcast richer (MiniMessage) output
            // by setting broadcastMethod to "bcmm".
            broadcastPublic: true
        },
        // A server that filters bots deops them in a loop instead of kicking
        // them. That many deops in a minute is the filter: the bot leaves, the
        // WARP address is changed, and it comes back. After the last change it
        // stays in game - a whitelist is what keeps it online by then.
        filterGuard: {
            enabled: true,
            deopsPerMinute: 40,
            rotations: 3,
            // A new address belongs to the whole runner, so every other bot is
            // reconnected on it too. Off by default: it interrupts all of them.
            allServers: false
        },
        // Cloudflare WARP, for the address changes above: warproxy keeps a SOCKS5
        // proxy on localhost whose tunnel is the address the server sees, and the
        // bot's connections go through it. Without warproxy every call fails
        // softly and the bot connects directly.
        warp: {
            enabled: false,
            host: '127.0.0.1',
            port: 25344,
            timeoutMs: 180000,
            // warproxy downloads a sing-box engine on desktop platforms but has
            // no prebuilt one for android-arm64; the Termux sing-box package is
            // used there instead, found on its own.
            engine: '',
            // A hostname needs the local resolver. Android has no
            // /etc/resolv.conf for the engine to read, so on android the
            // endpoint is looked up here and passed to the engine as an IP.
            endpoint: ''
        },
        // The second way out: a connection that never answers (a SYN that is
        // dropped, a login that never comes) is the address being blocked, so
        // the same server is tried again through a Tor exit. `country` pins
        // every circuit to one exit country, so the retry leaves from where it
        // is supposed to. On Linux a tor build and its geoip data come from two
        // npm packages, so no tor install is needed; `bundle: false` turns that
        // off and leaves the system binary. Without either, the fallback records
        // why and the bot keeps connecting the way it did before.
        tor: {
            enabled: true,
            host: '127.0.0.1',
            port: 9050,
            // ISO country code, or "" to let tor choose.
            country: 'us',
            // The installed binary; a tor already listening on `port` is used
            // as it is. Leave it as "tor" to use the bundled npm build first.
            binary: 'tor',
            // Unpack the npm tor into dataDir/bin on first use.
            bundle: true,
            // DataDirectory and the generated torrc live here.
            dataDir: 'data/tor',
            timeoutMs: 180000
        },
        core: {
            enabled: true,
            // How the bot gets its own command block down. `place` puts one block
            // from its hand (the item in `hotbarSlot`) on the ground beside it and
            // writes the fill into it; break and place that block again to run the
            // fill a second time. `oneshot` is the same block, but nothing has to
            // be in the inventory: the creative slot packet gives it, it is placed,
            // runs the fill, and is broken again `removeMs` later - a fresh one is
            // given and placed when a refill is needed. `fill` is the old way: a
            // cube of command blocks with one /fill, nothing taken from the
            // inventory.
            minicore: {
                method: 'place',
                // Hotbar slot (0-8) the command block is held in.
                hotbarSlot: 0,
                // `oneshot`: how long the block stands after its command has run,
                // in milliseconds. 200ms is long enough for the fill to land.
                removeMs: 200
            },
            // Raw SNBT component for the blocks' CustomName, or null for none.
            // Example: {"text":"vbot","color":"green"}
            name: null,
            // `y` is the level the area is filled at, whatever height the bot is
            // standing at; -30 keeps the cube underground and out of the way.
            area: { size: 9, y: -30 },
            // The bot drops itself at a random spot as soon as it joins, before
            // anything is filled, so the core is never built at the server's
            // spawn. Same range and height as the "rtp" command.
            joinRtp: {
                enabled: true,
                range: 10000000,
                height: 100,
                // How long the teleport gets to land before the core is built
                // where the bot stands anyway.
                waitMs: 6000
            },
            refill: {
                enabled: true,
                block: 'minecraft:repeating_command_block',
                mode: 'replace',
                // How often a missing core is rebuilt, in milliseconds.
                intervalMs: 1000,
                // How fast "refill" spams fills through the core blocks.
                spamMs: 150,
                // Start the spam refill by itself once the core is placed.
                auto: false,
                // Keep a mini core of the bot's own: size x size x size command
                // blocks above its head, put down with one /fill and written into
                // by packet. Nothing is placed from the inventory, so this needs
                // no item, no slot packet and no block in hand.
                item: true,
                // Blocks on a side of the mini core's cube: 4 is 64 blocks. It is
                // filled again where it was built as soon as any of its blocks go
                // missing, and only moved once the bot is far away from it.
                miniSize: 4,
                // The cube is filled unnamed: a block nobody named is one more
                // thing that looks untouched.
                miniName: null,
                // Send the fill, and a command no core block took, as plain chat
                // when the bot has nothing of its own to run it in. Off by
                // default: a command sent as chat shows the bot typing it, and
                // many servers kick or deop a client for that.
                chatFallback: false
            }
        }
    };
}

function merge(base, override) {
    if (!isObject(override)) return base;
    const out = { ...base };
    for (const [key, value] of Object.entries(override)) {
        out[key] = isObject(value) && isObject(base[key]) ? merge(base[key], value) : value;
    }
    return out;
}

function normalizeServer(entry, index) {
    const where = `minecraft.servers[${index}]`;
    if (!isObject(entry)) throw new ConfigError(`${where} must be an object`);

    const id = String(entry.id || '').trim();
    if (!id) throw new ConfigError(`${where}.id is required`);

    const host = String(entry.host || '').trim();
    if (!host) throw new ConfigError(`${where}.host is required`);

    // A random name is rolled here, once, so every part of the bot sees the same
    // one for the whole run: `randomName: true` is all a server needs then.
    const wanted = String(entry.username || '').trim();
    const random = entry.randomName === true;
    if (!wanted && !random) {
        throw new ConfigError(`${where}.username is required (or set randomName: true)`);
    }

    const port = Number(entry.port ?? 25565);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ConfigError(`${where}.port must be a port number`);
    }

    return {
        id,
        name: String(entry.name || '').trim() || null,
        enabled: entry.enabled !== false,
        host,
        port,
        username: wanted || randomName(),
        randomName: Boolean(random),
        auth: entry.auth === 'microsoft' ? 'microsoft' : 'offline',
        version: entry.version ?? false,
        fakeHost: entry.fakeHost ? String(entry.fakeHost).trim() : null,
        channelId: entry.channelId ? String(entry.channelId) : null,
        prefix: entry.prefix ?? null,
        // A hidden server never has its address written into a reply, a log line
        // or a click-to-copy: the id stands in for it everywhere.
        hidden: entry.hidden === true
    };
}

function loadConfig(configPath = process.env.VBOT_CONFIG || path.join(ROOT, 'config.json')) {
    let raw;
    try {
        raw = fs.readFileSync(configPath, 'utf8');
    } catch (error) {
        throw new ConfigError(
            `Could not read ${configPath} (${error.code || error.message}). ` +
            'Copy config.example.json to config.json and fill it in.'
        );
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new ConfigError(`config.json is not valid JSON: ${error.message}`);
    }
    if (!isObject(parsed)) throw new ConfigError('config.json must contain an object');

    const config = merge(defaults(), parsed);
    const servers = Array.isArray(config.minecraft.servers) ? config.minecraft.servers : [];
    const seen = new Set();
    config.minecraft.servers = servers.map((entry, index) => {
        const server = normalizeServer(entry, index);
        if (seen.has(server.id)) throw new ConfigError(`duplicate server id "${server.id}"`);
        seen.add(server.id);
        return server;
    });

    // A string is accepted too: each character becomes its own prefix, so
    // users can write prefixes as a plain list of characters with no JSON
    // escaping (e.g. "`°']= ").
    if (typeof config.bot.prefixes === 'string') {
        config.bot.prefixes = [...config.bot.prefixes];
    }
    if (!Array.isArray(config.bot.prefixes)) {
        throw new ConfigError('bot.prefixes must be an array or a string');
    }
    // ":" is never a bot command prefix: a message that starts with it is
    // normal chat, so remove it even if an old config still lists it.
    config.bot.prefixes = config.bot.prefixes
        .map(prefix => String(prefix))
        .filter(prefix => prefix && prefix !== ':');
    config.bot.inGamePrefixes = config.bot.inGamePrefixes !== false;
    if (config.bot.inGamePrefixes && !config.bot.prefixes.length) {
        throw new ConfigError('bot.prefixes must be a non-empty array (or set bot.inGamePrefixes: false)');
    }

    if (!isObject(config.minecraft.discovery)) config.minecraft.discovery = {};
    const discovery = config.minecraft.discovery;
    discovery.enabled = discovery.enabled === true;
    discovery.url = typeof discovery.url === 'string' && discovery.url.trim()
        ? discovery.url.trim()
        : 'https://api.optmstc.dev/server-list/v1/servers';
    if (!/^https?:\/\//i.test(discovery.url)) {
        throw new ConfigError('minecraft.discovery.url must be an http(s) URL');
    }
    discovery.timeoutMs = Math.max(1000, Number(discovery.timeoutMs) || 10000);
    discovery.prune = discovery.prune !== false;

    if (!isObject(config.ai)) config.ai = {};
    const ai = config.ai;
    ai.enabled = ai.enabled !== false;
    ai.baseUrl = String(ai.baseUrl || 'https://integrate.api.nvidia.com/v1').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(ai.baseUrl)) {
        throw new ConfigError('ai.baseUrl must be an http(s) URL');
    }
    ai.model = String(ai.model || '').trim() || 'nvidia/nemotron-3.5-lightning-30b-a3b';
    ai.fallbackModels = (Array.isArray(ai.fallbackModels) ? ai.fallbackModels : [])
        .map(model => String(model).trim())
        .filter(Boolean);
    ai.apiKeyEnv = String(ai.apiKeyEnv || 'NVIDIA_API_KEY').trim() || 'NVIDIA_API_KEY';
    ai.temperature = Math.min(2, Math.max(0, Number(ai.temperature) || 0));
    ai.maxTokens = Math.max(64, Math.floor(Number(ai.maxTokens) || 2000));
    ai.timeoutMs = Math.max(1000, Math.floor(Number(ai.timeoutMs) || 45000));
    ai.maxToolRounds = Math.min(12, Math.max(0, Math.floor(Number(ai.maxToolRounds) || 4)));

    if (!isObject(config.tor)) config.tor = {};
    const tor = config.tor;
    tor.enabled = tor.enabled !== false;
    tor.host = String(tor.host || '127.0.0.1');
    tor.port = Number(tor.port) > 0 ? Math.floor(Number(tor.port)) : 9050;
    tor.country = String(tor.country ?? 'us').trim().toLowerCase();
    if (tor.country && !/^[a-z]{2}$/.test(tor.country)) {
        throw new ConfigError('tor.country must be a two-letter country code (or "")');
    }
    tor.binary = String(tor.binary || 'tor');
    tor.dataDir = String(tor.dataDir || 'data/tor');
    tor.timeoutMs = Math.max(5000, Number(tor.timeoutMs) || 180000);

    if (!isObject(config.selfCare)) config.selfCare = {};
    if (!['packet', 'command'].includes(config.selfCare.gamemode)) {
        if (config.selfCare.gamemode === undefined) config.selfCare.gamemode = 'packet';
        else throw new ConfigError('selfCare.gamemode must be "packet" or "command"');
    }

    if (!isObject(config.chat)) config.chat = {};
    const chat = config.chat;
    chat.trustUnsigned = ['auto', true, false].includes(chat.trustUnsigned)
        ? chat.trustUnsigned
        : 'auto';
    chat.broadcastPublic = chat.broadcastPublic !== false;

    const connection = config.minecraft.connection;
    connection.connectTimeoutMs = Math.max(500, Number(connection.connectTimeoutMs) || 5000);

    return config;
}

function enabledServers(config) {
    return config.minecraft.servers.filter(server => server.enabled);
}

module.exports = { ConfigError, loadConfig, enabledServers, randomName, ROOT };
