'use strict';

const EventEmitter = require('node:events');
const net = require('node:net');
const mc = require('minecraft-protocol');
const { chatTextFromPacket, chatEventFromPacket, languageFor, parseChatLine } = require('../minecraft/chat');
const { normalizeUuid, offlineUuid } = require('../minecraft/uuid');
const { playerInfoEntries } = require('../minecraft/players');
const { dialTargets, isOnion, resolveRoute, serverLabel } = require('../minecraft/address');
const { listedRoute } = require('../discovery');
const { pickVersion } = require('../minecraft/version');
const { Core } = require('../core');
const { OneShot } = require('../commandblock');
const { ClickTokens } = require('../clicktokens');
const { SelfCare } = require('../selfcare');
const { BotCSpy } = require('../botcspy');
const { Warp, clientGone } = require('../warp');
const { Tor } = require('../tor');
const { FilterGuard } = require('../filterguard');
const { IpLookup } = require('../iplookup');
const { Entities } = require('../entities');
const { RealName, cleanName } = require('../realname');
const { MentionPing } = require('../mentions');
const { stripColors } = require('../minecraft/text');

// How long one client tick lasts. 1.21.4+ ends every tick with `tick_end`, and a
// server takes interactions only from a player whose tick it has seen end.
const TICK_MS = 50;

// A lost connection is always retried, whatever the server said and however
// many attempts came before: a fixed 5 to 6 seconds, forever. There is no
// backoff, no kick reason check and no attempt limit. The wait starts only
// after the connection is actually gone - a connected bot never reconnects on
// its own.
const RECONNECT_MIN_MS = 5000;
const RECONNECT_MAX_MS = 6000;
const { VersionLookup } = require('../versions');
const { PingLookup } = require('../ping');
const { MailNotice } = require('../mailnotice');
const path = require('node:path');
const { Filter } = require('../filter');
const { Whitelist } = require('../whitelist');
const { Cloops } = require('../cloops');
const { JoinAnnouncer } = require('../joins');
const { Antibot } = require('../antibot');
const { PrivateMode } = require('../private');
const { PortalGuns } = require('../portals');
const { Cars } = require('../cars');
const { Lifesteal } = require('../lifesteal');
const { attachTabComplete } = require('../tabcomplete');

const CHAT_PACKETS = ['chat', 'player_chat', 'profileless_chat', 'system_chat', 'disguised_chat'];
// Recent chat lines kept in memory so the AI can read chat history on request.
const CHAT_LOG_LIMIT = 200;

// A vanished player is dropped from the tab list but not from a selector, so the
// bot asks @a who is really online and reads the answer back out of chat.
const PLAYER_LIST_MARKER = '[PLAYER_LIST]';

// Servers word the command echo differently; the player and the new name are
// what must match.
const USERNAME_PATTERNS = [
    /^\s*(?:\[[^\]]{0,64}\]\s*)*([A-Za-z0-9_.-]{1,32})\s+issued server command:\s*\/username\s+(\S+)/i,
    /^\s*(?:\[[^\]]{0,64}\]\s*)*([A-Za-z0-9_.-]{1,32})\s+executed command:\s*\/username\s+(\S+)/i,
    /^\s*(?:\[[^\]]{0,64}\]\s*)*([A-Za-z0-9_.-]{1,32})\s+(?:ran|used) command:?\s*\/username\s+(\S+)/i
];

class Bot extends EventEmitter {
    constructor({ server, config, store, permissions, registry, logger }) {
        super();
        this.id = server.id;
        this.server = server;
        this.config = config;
        this.store = store;
        this.permissions = permissions;
        this.registry = registry;
        this.log = logger.child(server.id);
        this.core = new Core({ bot: this, config: config.core, logger: this.log });
        // A command block in the hand and gone again, packets only: `oneShot`.
        this.oneShot = new OneShot({
            bot: this,
            logger: this.log,
            slot: config.core?.minicore?.hotbarSlot
        });
        this.clickTokens = new ClickTokens({
            logger: this.log,
            uuidFor: name => this.uuidFor(name),
            accountFor: name => this.accountFor ? this.accountFor(name) : name,
            onCommand: (suggestion, clicker) => this.runSuggestion(suggestion, clicker)
        });
        this.selfCare = new SelfCare({
            bot: this,
            config: config.selfCare || {},
            logger: this.log
        });
        // Reads the commands other bots run, out of the command blocks that hold
        // them: `botcspy` drives it.
        this.cspy = new BotCSpy({ bot: this, logger: this.log });
        // A server that deops the bot over and over is filtering it; a different
        // address is the way out, and Cloudflare WARP is what changes it.
        this.warp = new Warp({ config: config.warp || {}, logger: this.log });
        // The other way out: used only when a connection goes nowhere, so the
        // default route stays WARP (or direct when WARP is off).
        this.tor = new Tor({ config: config.tor || {}, logger: this.log });
        // null means the configured route; 'tor' is set after an attempt that
        // never got an answer, and cleared again when Tor does not get in either.
        this.proxyMode = null;
        this.filterGuard = new FilterGuard({
            bot: this,
            config: config.filterGuard || {},
            warp: this.warp,
            logger: this.log
        });
        this.ipLookup = new IpLookup({
            bot: this,
            store,
            config: config.alts || {},
            logger: this.log
        });
        // A nick is a display name, not an account name: replies and lookups
        // resolve it back through the server's /realname first.
        this.realNames = new RealName({
            bot: this,
            config: config.realname || {},
            logger: this.log
        });
        // @mentions in chat ping only the mentioned player, with no command.
        this.mentions = new MentionPing({ bot: this, logger: this.log });
        // The version each player joins on, for the hover `alts` shows.
        this.versions = new VersionLookup({
            bot: this,
            store,
            config: config.versions || {},
            logger: this.log
        });
        // A player's ping, only asked for when `ping` runs or a hover wants it.
        this.pingLookup = new PingLookup({
            bot: this,
            config: config.ping || {},
            logger: this.log
        });
        // A join with mail waiting is answered privately, so `/mail` is not
        // something a player has to think of first.
        this.mailNotice = new MailNotice({
            bot: this,
            store,
            registry,
            config: config.mail || {},
            logger: this.log
        });

        const dataDir = path.join(require('../config').ROOT || process.cwd(), 'data');
        this.filter = new Filter({
            bot: this,
            storePath: path.join(dataDir, 'filter.json'),
            logger: this.log
        });
        this.whitelist = new Whitelist({
            bot: this,
            storePath: path.join(dataDir, 'whitelist.json'),
            logger: this.log
        });
        this.cloops = new Cloops({
            bot: this,
            storePath: path.join(dataDir, 'cloops.json'),
            config: config.cloops || {},
            logger: this.log
        });
        this.joinAnnouncer = new JoinAnnouncer({
            bot: this,
            storePath: path.join(dataDir, 'joins.json'),
            logger: this.log
        });
        this.antibot = new Antibot({
            bot: this,
            storePath: path.join(dataDir, 'antibot.json'),
            logger: this.log
        });
        this.privateMode = new PrivateMode({
            bot: this,
            storePath: path.join(dataDir, 'private.json'),
            logger: this.log
        });
        this.portalGuns = new PortalGuns({ bot: this, logger: this.log });
        this.cars = new Cars({ bot: this, logger: this.log });
        this.lifesteal = new Lifesteal({
            bot: this,
            storePath: path.join(dataDir, 'lifesteal.json'),
            logger: this.log
        });
        attachTabComplete(this);

        this.client = null;
        // The bot's own entity id, from the login and respawn packets. Packet
        // handlers need it to tell our entity from every other one, and the
        // library's client does not know it.
        this.entityId = null;
        this.position = null;
        // Set while a crash payload is being sized on this connection: the
        // megabytes coming back are the probe, not chat, and must not be
        // relayed, logged or dispatched.
        this.payloadQuiet = false;
        this.connectedAt = null;
        // Filled in from the server's own registries at login.
        this.registries = { item: null, components: null };
        this.state = 'idle';
        this.attempts = 0;
        this.reconnectTimer = null;
        // Set while the address is being resolved and the client built, so a
        // second start() cannot open a second connection over the same server.
        this.connecting = false;
        this.loginTimer = null;
        this.destroyed = false;
        this.disconnectReason = null;
        this.known = new Map();
        // Who is online, as lower-case name -> { name, uuid, vanished }. Filled
        // from the tab list and from the selector scan, so vanished players are
        // in here too.
        this.online = new Map();
        // Positions and metadata of the entities around the bot, for the game
        // commands (spleef, chess). The bot's own work never reads it.
        this.entities = new Entities(this);
        // Who the tab list itself lists, to tell a vanished player from a listed one.
        this.listed = new Set();
        // Session profile renames: lower-case new name -> { from, to, uuid, at }.
        // Extras' `/username` rewrites the game profile and leaves no account
        // record behind, so the only truth is what the player was called before
        // the change. It is kept until they leave.
        this.renames = new Map();
        // Profile renames can arrive as a hide-old + show-new pair in the player
        // list, so the old name is gone by the time the new one is processed.
        // The name being hidden is remembered here, keyed by uuid, so the pair
        // can still be linked into a rename.
        this.pendingRenames = new Map();
        // uuid -> the name it was first listed under in this session. The join
        // name is the account name, so a nick or a /username change only alters
        // what the player shows. Dropped when the player leaves.
        this.sessionNames = new Map();
        // The first tab list of a session is everyone already online, not a set
        // of joins, so only entries after it are treated as arrivals.
        this.onlinePrimed = false;
        this.scanTimer = null;
        // Set once a signed player chat packet arrives: until then the server may
        // simply not support chat signing, so unsigned chat is all there is.
        this.signedChatSeen = false;
        this.prefixSent = false;
        // Per-player throttle for chat dispatch: a custom client can flood the
        // bot with chat lines, and running a command for every one of them
        // crashes it. At most one dispatch per player every 500 ms.
        this.lastDispatchAt = new Map();
        // The last CHAT_LOG_LIMIT chat lines, oldest first, for the AI's
        // read_chat_history tool.
        this.chatLog = [];
        // The server keeps the player "loading terrain" until the client says the
        // world is done; block placement is ignored until then.
        this.loadedSent = false;
        this.supportsPlayerLoaded = false;
        // Where the bot is looking, kept from the server's own position packets so
        // the tick loop below can repeat it instead of turning the bot around.
        this.rotation = { yaw: 0, pitch: 0 };
        this.tickTimer = null;
    }

    get connection() {
        return this.config.minecraft.connection;
    }

    // An .onion name only means anything inside Tor: nothing can look it up and
    // no direct socket can reach it. There the tunnel is not a fallback to try
    // after a failure, it is the only way in, and every attempt uses it.
    get needsTor() {
        return isOnion(this.server?.host);
    }

    // The generator lives in the bot manager; each bot instance calls it
    // through its own method so the name belongs to this bot.
    randomName(length) {
        const { randomName } = require('./manager');
        return randomName(length);
    }

    // A bot that was handed a random name rolls a fresh one for each connection
    // attempt, whether it is a first join, a reconnect or a restart after an
    // address change. A name picked in config is the bot's identity (op,
    // records, permissions) and never changes on its own.
    rollUsername() {
        const server = this.server;
        if (!server?.randomName) return null;

        const previous = server.username;
        server.username = typeof this.randomName === 'function'
            ? this.randomName()
            : require('./manager').randomName();
        this.usernameFresh = true;
        this.log?.info?.(`new random username: ${previous} -> ${server.username}`);
        return server.username;
    }

    // A new WARP address for the next connection attempt. The mechanism is the
    // same rotation the filter guard uses: warproxy stops, registers a new
    // account and restarts on it. A failed rotation does not block the attempt.
    async rollWarp() {
        if (!this.warp?.enabled) return false;
        const rotated = await this.warp.rotate();
        if (rotated) this.warpFresh = true;
        return rotated;
    }

    start() {
        if (this.destroyed || this.client || this.connecting || this.reconnectTimer) return false;
        this.connect();
        return true;
    }

    connect() {
        this.reconnectTimer = null;
        if (this.destroyed || this.client || this.connecting) return;

        this.connecting = true;
        this.state = 'connecting';
        // Looking the address up is async, so the client is built off the caller's
        // stack; a failure is a lost attempt, not a crash.
        this.open()
            .catch(error => {
                this.log.error(`connect failed: ${error.message}`);
                this.state = 'offline';
                this.scheduleReconnect();
            })
            .finally(() => { this.connecting = false; });
    }

    async open() {
        const { server } = this;

        // Every connection attempt gets a fresh random name for a bot that was
        // handed one. A roll done just before start() (address change) counts as
        // this attempt's name.
        if (server.randomName && this.usernameFresh !== true) this.rollUsername();
        this.usernameFresh = false;

        // Every connection attempt that uses WARP gets a new WARP address too,
        // at the same point the name is picked. A rotation done just before
        // start() (the filter guard) counts as this attempt's address, and a
        // Tor connection does not touch the WARP proxy.
        const throughTor = this.needsTor || (this.proxyMode === 'tor' && this.tor?.enabled);
        if (!throughTor && this.warp?.enabled && this.warpFresh !== true) {
            const rotated = await this.rollWarp();
            if (!rotated) this.log.warn('WARP address did not change; connecting anyway');
        }
        this.warpFresh = false;
        if (this.destroyed) return;

        // The address a client dials is not always the name it types, and the
        // name it types is not always the one the server is filed under:
        // play.norat.pw has no A record at all, only a _minecraft._tcp SRV
        // record, and chipmunk.land has neither - it is reached at
        // u0.chipmunk.land:17891 and answers to kaboom.chipmunk.land. The
        // discovery list answers both questions when it knows the server, and
        // the SRV record answers the dial one otherwise.
        const target = await resolveRoute({
            host: server.host,
            port: server.port,
            fakeHost: server.fakeHost,
            listed: listedRoute(server.host)
        });
        if (this.destroyed) return;
        const label = serverLabel(server);
        if (target.host !== server.host || target.port !== server.port) {
            this.log.info(`${label} answers on ${server.hidden ? label : `${target.host}:${target.port}`}`);
        }
        if (!server.hidden && target.fakeHost !== (server.fakeHost || server.host)) {
            this.log.info(`${label} is joined as ${target.fakeHost}${target.via === 'list' ? ' (from the server list)' : ''}`);
        }

        const options = {
            host: target.host,
            port: target.port,
            username: server.username,
            auth: server.auth,
            // Proxies route on the hostname in the handshake, and a vanilla client
            // always sends the one the player typed, never the SRV target.
            fakeHost: target.fakeHost
        };
        // A pinned version is what the client speaks, not what the server
        // reports; see pickVersion for why the server's own number is the wrong
        // answer.
        const version = pickVersion({ server, config: this.config });
        if (version) options.version = version;

        // The socket the direct path opens before the client exists, so a client
        // that cannot be built does not leave it behind.
        let socket = null;

        // An onion address has no route other than the tunnel, so it is taken
        // from the start instead of after an attempt that could not even be
        // dialled - and a config with tor off says so plainly rather than
        // looping on a name that will never resolve.
        if (this.needsTor) {
            if (!this.tor?.enabled) {
                throw new Error(`${label} is an .onion address, which only Tor can reach; enable tor in the config`);
            }
            this.proxyMode = 'tor';
        }

        // A server that has filtered the bot once sees a different address from
        // then on: every connection goes through the WARP proxy, which is what
        // the filter guard turns over. Tor is only the way in after an attempt
        // that got nothing back at all.
        if (this.proxyMode === 'tor' && this.tor?.enabled) {
            options.connect = client => this.tor.attach(client, target);
            this.log.info(
                `connecting to ${label} as ${server.username} through Tor` +
                (this.tor.country ? ` (exit ${this.tor.country.toUpperCase()})` : '')
            );
        } else if (this.warp?.enabled) {
            options.connect = client => this.warp.attach(client, target);
            this.log.info(
                `connecting to ${label} as ${server.username} ` +
                `through the WARP proxy at ${this.warp.proxyUrl}`
            );
        } else {
            // Dial an address that can actually be reached, not just the name the
            // route resolved to. hcesaropz.dev's SRV record points at
            // kaboom.hcesaropz.dev, which has only an AAAA record, while the name
            // players type still has an A record: dialling the record's name hangs
            // on a machine with no IPv6 route, which is a connection that never
            // gets in on some servers and not others.
            const dials = await dialTargets({ route: target, host: server.host, port: server.port });
            if (this.destroyed) return;
            if (!dials.length) throw new Error(`no address resolves for ${label}`);
            if (dials[0].host !== target.host) {
                this.log.info(`${label} is dialled at ${dials[0].host}:${dials[0].port}`);
            }
            socket = await this.connectFirst(dials);
            if (this.destroyed) {
                socket?.destroy();
                return;
            }
            if (!socket) throw new Error(`no address of ${label} answered`);
            // The socket is already connected, so the client has to be handed one
            // whose connect event still comes (see attachSocket).
            options.connect = client => this.attachSocket(client, socket);
            this.log.info(`connecting to ${label} as ${server.username}`);
        }

        let client;
        try {
            client = mc.createClient(options);
        } catch (error) {
            socket?.destroy();
            this.log.error(`createClient failed: ${error.message}`);
            this.scheduleReconnect();
            return;
        }

        this.client = client;
        this.bind(client);
        this.core?.bindClient(client);
        this.portalGuns?.bindClient(client);
        this.entities.bind(client);
        this.cspy?.bind(client);
        this.armLoginWatchdog(client);
    }

    // A socket to the first address that answers. Every target is an address
    // already, so a family this machine cannot reach costs one failed attempt
    // instead of the whole connection.
    connectFirst(dials) {
        const timeoutMs = positive(this.connection.connectTimeoutMs, 5000);
        return new Promise(resolve => {
            let index = 0;

            const attempt = () => {
                const dial = dials[index];
                if (!dial) return resolve(null);
                index += 1;

                const socket = net.connect({ host: dial.host, port: dial.port });
                let settled = false;
                let timer = null;

                const finish = ok => {
                    if (settled) return;
                    settled = true;
                    if (timer) clearTimeout(timer);
                    socket.removeListener('connect', onConnect);
                    socket.removeListener('error', onError);
                    if (ok) return resolve(socket);
                    socket.destroy();
                    attempt();
                };
                const onConnect = () => finish(true);
                const onError = error => {
                    this.log.debug(`no answer from ${dial.host}:${dial.port} (${error.code || error.message})`);
                    finish(false);
                };

                timer = setTimeout(() => {
                    this.log.debug(`no answer from ${dial.host}:${dial.port} in ${timeoutMs}ms`);
                    finish(false);
                }, timeoutMs);
                timer.unref?.();

                socket.once('connect', onConnect);
                socket.once('error', onError);
            };

            attempt();
        });
    }

    // The socket was connected before the client existed, so the connect event it
    // waits for has come and gone - the protocol handlers are attached only after
    // options.connect returns. Emitting it on the next tick lands on them, which
    // is the same hand-off the WARP proxy makes.
    attachSocket(client, socket) {
        if (!socket || socket.destroyed || clientGone(client)) {
            socket?.destroy();
            return false;
        }
        client.setSocket(socket);
        setImmediate(() => {
            if (!clientGone(client)) client.emit('connect');
        });
        socket.resume?.();
        return true;
    }

    // A connection that never answered is not a login problem: the address is
    // blocked or the route to it is dead, and the same server has to be reached
    // from somewhere else. Tor is that somewhere. When Tor is already the way
    // being tried, the next attempt goes back to WARP (or a direct connection)
    // instead of looping on a route that does not work either.
    tryTor(reason) {
        if (this.destroyed) return false;

        // There is no second route for an onion name: a failure through the
        // tunnel is just a failure, and the next attempt goes through it again
        // instead of trying an address that does not exist.
        if (this.needsTor) {
            this.proxyMode = 'tor';
            if (!this.tor?.enabled) {
                this.log.warn(`${reason}; ${this.server.host} is an .onion address, which needs tor, and tor is off`);
            }
            return false;
        }

        if (!this.tor?.enabled) return false;

        if (this.proxyMode === 'tor') {
            this.proxyMode = null;
            this.log.warn(
                `${reason}; Tor did not get in either, going back to ` +
                `${this.warp?.enabled ? 'WARP' : 'a direct connection'}`
            );
            return false;
        }

        this.proxyMode = 'tor';
        this.log.warn(
            `${reason}; trying the same server through Tor` +
            (this.tor.country ? ` (exit ${this.tor.country.toUpperCase()})` : '')
        );
        return true;
    }

    // A server that takes the socket and then says nothing leaves the bot sitting
    // in 'connecting' with nothing to show for it. Fail the attempt instead, so the
    // reason is in the log and the reconnect happens on its own.
    armLoginWatchdog(client) {
        this.clearLoginWatchdog();
        const timeoutMs = positive(this.connection.loginTimeoutMs, 30000);
        this.loginTimer = setTimeout(() => {
            this.loginTimer = null;
            if (this.client !== client || this.state === 'ready' || this.destroyed) return;
            this.disconnectReason = `login timed out after ${timeoutMs}ms`;
            this.log.error(`${this.disconnectReason}; dropping the connection`);
            this.tryTor(this.disconnectReason);
            try { client.end('login timeout'); } catch { /* already gone */ }
        }, timeoutMs);
        this.loginTimer.unref?.();
    }

    clearLoginWatchdog() {
        if (!this.loginTimer) return;
        clearTimeout(this.loginTimer);
        this.loginTimer = null;
    }

    bind(client) {
        // Errors can still arrive after 'end' (minecraft-protocol re-emits the
        // auto-version ping failure), so listeners are never stripped: a stale
        // client is recognised by identity instead of by removing handlers.
        const isCurrent = () => this.client === client;

        client.on('login', packet => {
            // A server that repeats the play login packet must not restart the
            // session's timers and channels on every copy; the first one is the
            // login, the rest are noise.
            if (!isCurrent() || this.state === 'ready') return;
            this.clearLoginWatchdog();
            this.noteEntityId(packet?.entityId);
            this.attempts = 0;
            this.state = 'ready';
            this.connectedAt = Date.now();
            this.disconnectReason = null;
            this.log.info(
                `connected as ${this.server.username} ` +
                `(protocol ${client.version ?? 'unknown'}, gamemode ${packet.gameMode ?? '?'})` +
                (this.proxyMode === 'tor' ? ', through Tor' : '')
            );
            this.selfCare?.onLoginPacket(packet);
            this.filterGuard?.onReady();
            this.loadedSent = false;
            this.supportsPlayerLoaded = this.supportsPacket('player_loaded');
            this.startTicking();
            this.emit('ready');
            this.applyPrefixTag();
            this.onlinePrimed = false;
            this.startPlayerScan();
            // Give the position packet a moment to arrive before placing anything.
            setTimeout(() => this.core?.onReady(), 1500).unref?.();
            this.filter?.start();
            this.whitelist?.start();
            this.cloops?.start();
            this.portalGuns?.onReady();
        });

        for (const event of ['player_info', 'player_info_update']) {
            client.on(event, packet => this.handlePlayerInfo(packet));
        }
        client.on('player_remove', packet => this.handlePlayerRemove(packet));

        for (const event of ['position', 'position_look']) {
            client.on(event, packet => {
                if (Number.isFinite(packet?.x) && Number.isFinite(packet?.y) && Number.isFinite(packet?.z)) {
                    this.position = { x: packet.x, y: packet.y, z: packet.z };
                    if (Number.isFinite(packet?.yaw) && Number.isFinite(packet?.pitch)) {
                        this.rotation = { yaw: packet.yaw, pitch: packet.pitch };
                    }
                    // The core needs the position and gets one attempt of its own:
                    // a server that sends it late (a queue, a proxy, a slow
                    // world) would otherwise leave the bot without a core, which
                    // means no fill and no commands that need one.
                    if (this.core && this.state === 'ready' && !this.core.started && !this.core.joining) {
                        this.core.onReady();
                    }
                    // Where the bot last stood in the overworld: the way back if
                    // something teleports it into the end.
                    this.selfCare?.notePosition(this.position);
                }
                // A teleport is only accepted once it is confirmed, and the world
                // only counts as loaded once the client says so. Until both have
                // happened the server ignores block placement.
                if (packet?.teleportId !== undefined && packet?.teleportId !== null) {
                    this.write('teleport_confirm', { teleportId: packet.teleportId });
                }
                this.sendPlayerLoaded();
            });
        }

        client.on('registry_data', packet => this.noteRegistry(packet));
        client.on('block_change', packet => {
            this.core?.onBlockChange(packet);
            // A one-shot block is only known to be down when the server shows it.
            this.oneShot?.noteBlockChange(packet);
            this.core?.fillItem?.oneShot?.noteBlockChange?.(packet);
        });
        client.on('entity_status', packet => this.selfCare?.onEntityStatus(packet));
        client.on('entity_status', packet => this.filterGuard?.onEntityStatus(packet));
        client.on('game_state_change', packet => this.selfCare?.onGameStateChange(packet));
        client.on('respawn', packet => {
            // A respawn can hand the bot a new entity id; the rest of the
            // connection keys on the current one.
            this.noteEntityId(packet?.entityId);
            this.selfCare?.onRespawn(packet);
        });
        client.on('abilities', packet => this.selfCare?.onAbilities(packet));

        for (const event of CHAT_PACKETS) {
            client.on(event, packet => this.handleChatEvent(event, packet));
        }

        client.on('disconnect', packet => {
            const reason = chatTextFromPacket(packet) || packet?.reason || 'disconnected';
            this.disconnectReason = String(reason).trim();
            this.log.warn(`kick: ${this.disconnectReason}`);
        });

        client.on('error', error => {
            this.disconnectReason = error.message || 'error';
            if (!isCurrent()) return this.log.debug(`late socket error: ${this.disconnectReason}`);
            this.log.error(`socket error: ${this.disconnectReason}`);
            // A socket that never came up is the address not answering, which is
            // what the Tor route is for.
            if (this.state !== 'ready') this.tryTor(this.disconnectReason);
        });

        client.on('end', () => {
            if (!isCurrent()) return;
            this.clearLoginWatchdog();
            this.client = null;
            this.entityId = null;
            this.state = 'offline';
            this.connectedAt = null;
            this.log.warn(`disconnected (${this.disconnectReason || 'socket closed'})`);
            this.emit('disconnect', this.disconnectReason);
            this.prefixSent = false;
            this.loadedSent = false;
            this.stopTicking();
            this.registries = { item: null, components: null };
            this.online.clear();
            this.entities.clear();
            this.listed.clear();
            // A rename belongs to the session it happened in, like a rank.
            this.renames.clear();
            this.pendingRenames.clear();
            this.sessionNames.clear();
            this.onlinePrimed = false;
            this.mailNotice?.destroy();
            if (this.scanTimer) clearInterval(this.scanTimer);
            this.scanTimer = null;
            this.filter?.destroy();
            this.whitelist?.destroy();
            this.cloops?.destroy();
            this.antibot?.destroy();
            this.privateMode?.destroy();
            this.portalGuns?.destroy();
            this.cars?.destroy();
            this.core?.destroy();
            this.oneShot?.destroy();
            this.clickTokens?.clear();
            if (this.connection.autoReconnect && !this.destroyed) this.scheduleReconnect();
        });
    }

    // Which entity belongs to this bot. Every other id on the server is someone
    // else, and their op level is not ours to react to.
    noteEntityId(value) {
        const id = Number(value);
        if (Number.isFinite(id)) this.entityId = id;
        if (this.client && this.entityId !== null) this.client.entityId = this.entityId;
        return this.entityId;
    }

    handleChatEvent(event, packet) {
        // A probe payload is megabytes of filler; it is not chat.
        if (this.payloadQuiet) return;
        // Translate keys only become sentences with the version's en_us table.
        const language = languageFor(this.client?.version || this.config.minecraft?.version || null);
        const chat = chatEventFromPacket(event, packet, language);
        if (!chat || !chat.line) return;

        // A signed chat packet is the only place a name and uuid are worth
        // trusting, and it also keeps the identity cache warm between logins.
        if (chat.verified) this.signedChatSeen = true;

        if (chat.verified && chat.username && chat.uuid) {
            this.known.set(chat.username.toLowerCase(), chat.uuid);
            // Link the uuid under the account name, not under a display name, so
            // a nick never becomes a player row carrying the account's uuid (which
            // would make `accountNameByUUID` answer with the nick instead of the
            // account and redirect replies to a name the server cannot select).
            this.resolveStore(chat.username, real => this.store.linkPlayer(real, chat.uuid));
        }

        // The console shows the line the way the server drew it.
        if (this.config.logging?.chat) {
            this.log.info(`${chat.verified ? '' : '(system) '}${chat.ansi || chat.line}`);
        }

        // A profile rename is announced as a server command line. Only system
        // chat counts: a player can type that sentence themselves, and a fake
        // rename would redirect replies and could borrow another account's rank.
        if (!chat.verified && this.noteUsernameChange(chat.line)) return;
        if (!chat.verified && this.privateMode?.noteLine(chat.line)) return;
        if (!chat.verified && this.portalGuns?.noteLine(chat.line)) return;
        if (!chat.verified) this.lifesteal?.noteLine(chat.line);

        // A button was clicked: the matching /random line names the clicker and
        // the action, and never needs to be dispatched as a command.
        if (this.clickTokens?.handle(chat.line)) return;

        // Fill results are the only confirmation that a refill actually ran,
        // and command-block writes are confirmed too. Both are consumed here so
        // the core's own bookkeeping never reaches commands or the chat relay.
        if (this.core?.noteMessage(chat.line)) return;

        // The selector scan reports back through chat.
        if (this.notePlayerList(chat.line)) return;

        const parsed = chat.verified && chat.username
            ? { username: chat.username, message: chat.message }
            : parseChatLine(chat.line);

        if (parsed) {
            // The rank sits in front of the name on the line ("[OP] a"); the
            // account is the bare name, and that is what a reply or a lookup
            // needs.
            const bare = cleanName(parsed.username);
            if (bare) parsed.username = bare;
            const uuid = chat.uuid || (chat.verified ? null : null) || this.uuidFor(parsed.username);
            parsed.uuid = uuid;
            this.resolveStore(parsed.username, real => {
                this.store.touchPlayer(real, uuid);
                this.store.recordServer(real, this.id);
            });
        }

        // A player running Extras' /username rewrites their game profile. The
        // server announces it in the tab list only later (and the old entry is
        // already gone by then), so record the rename from the command itself.
        if (parsed && parsed.username && parsed.message) {
            this.privateMode?.notePlayerCommand(parsed.username, parsed.message);
            const match = String(parsed.message).trim().match(/^\/username\s+(\S+)/i);
            if (match) {
                const target = cleanName(match[1]);
                if (target && this.noteRename(parsed.username, target)) {
                    this.log.debug(`saw /username command: ${parsed.username} -> ${target}`);
                }
            }
        }

        this.recordChat(chat, parsed);
        this.emit('chat', {
            line: chat.line,
            ansi: chat.ansi,
            parsed,
            verified: chat.verified,
            real: chat.real
        });

        // The bot never runs commands on itself through chat (it uses the core
        // command blocks), so a line attributed to the bot's own name is its own
        // output being echoed back. Dispatching it would re-run whatever it
        // just printed - e.g. a "Usage: ..." line that contains a command
        // prefix - and loop. Custom chat from other players is unaffected.
        const botName = String(this.server?.username || '').toLowerCase();
        const sender = String(parsed?.username || '').toLowerCase();
        // The bot never runs commands on itself through chat (it uses the core
        // command blocks), and neither do the server/console. A line attributed
        // to any of these is the bot's own output (or server output) being
        // echoed back; dispatching it would re-run whatever was just printed
        // (e.g. a "Usage: ..." line that contains a command prefix) and loop.
        // Custom chat from real players is unaffected.
        const isOwnOutput = parsed && (
            (botName && sender === botName) ||
            sender === 'server' || sender === 'console' || sender === 'system'
        );
        if (parsed && !isOwnOutput && !chat.plain) {
            if (chat.real) {
                // A nick seen on a signed chat line belongs to that account, so
                // an @nick ping finds the player even before /realname is asked.
                const shown = String(parsed.username || '').trim();
                const account = this.accountFor(shown, parsed.uuid || null);
                if (account && account.toLowerCase() !== shown.toLowerCase()) {
                    this.realNames?.remember?.(shown, account);
                }
                try {
                    this.mentions?.handle(shown, parsed.message, { uuid: parsed.uuid || null });
                } catch (error) {
                    this.log.debug(`mention ping failed: ${error.message}`);
                }
            }
            this.antibot?.noteChat(parsed.username, parsed.message);
            const senderKey = String(parsed.username || '').toLowerCase();
            const now = Date.now();
            const last = senderKey ? (this.lastDispatchAt.get(senderKey) || 0) : 0;
            if (senderKey && now - last < 500) {
                return;
            }
            if (senderKey) this.lastDispatchAt.set(senderKey, now);
            this.registry
                .dispatch({ bot: this, parsed, line: chat.line, verified: chat.verified, real: chat.real })
                .catch(error => this.log.error(`command dispatch failed: ${error.stack || error.message}`));
        }
    }

    // Keeps a bounded copy of recent chat for the AI. System lines are kept
    // too, with no username, so "what happened in chat" can include them.
    recordChat(chat, parsed) {
        const line = stripColors(String(chat?.line || '')).replace(/\s+/g, ' ').trim().slice(0, 400);
        if (!line) return;
        this.chatLog.push({
            at: Date.now(),
            username: parsed?.username ? String(parsed.username).slice(0, 32) : null,
            message: parsed?.message ? String(parsed.message).slice(0, 400) : line,
            line
        });
        if (this.chatLog.length > CHAT_LOG_LIMIT) {
            this.chatLog.splice(0, this.chatLog.length - CHAT_LOG_LIMIT);
        }
    }

    // The tab list is also the only source of who is online, so it is kept
    // separate from the identity cache: a player who leaves stays known.
    handlePlayerRemove(packet) {
        const gone = new Set();
        for (const list of [packet?.players, packet?.entries, packet?.data]) {
            if (!Array.isArray(list)) continue;
            for (const entry of list) {
                const uuid = normalizeUuid(entry?.uuid ?? entry);
                if (uuid) gone.add(uuid);
                const name = entry?.name;
                if (typeof name === 'string') gone.add(name.toLowerCase());
            }
        }
        if (!gone.size) return;

        const leaving = new Map();
        for (const [key, player] of this.online) {
            if (!gone.has(key) && !gone.has(player.uuid)) continue;
            this.online.delete(key);
            this.listed.delete(key);
            if (player.name) leaving.set(player.name, player.uuid || null);
        }
        for (const key of gone) this.listed.delete(key);

        // A player who leaves gives up the portal guns and open portals, the
        // same as portal clear, and their car, the same as `car clear`.
        for (const [name, uuid] of leaving) {
            this.portalGuns?.left(name, uuid);
            this.cars?.left(name, uuid);
        }

        if (this.onlinePrimed) {
            for (const name of leaving.keys()) this.joinAnnouncer?.announceLeave(name);
        }

        // A rank redeemed with a token belongs to the session it was redeemed
        // in, so it goes with the player instead of waiting for them to come
        // back and take it again. A profile rename is session state too.
        for (const [uuid, pending] of [...this.pendingRenames]) {
            if (gone.has(uuid) || gone.has(String(pending?.name || '').toLowerCase())) {
                this.pendingRenames.delete(uuid);
            }
        }
        for (const [name, uuid] of leaving) {
            // The join name goes with the player: a later session ties the uuid
            // to whatever name it joins under then.
            if (uuid) this.sessionNames.delete(uuid);
            // A profile rename keeps a rename pointing at the old name, so an
            // old name that is still referenced must not be forgotten (nor its
            // rank cleared) just because the tab list dropped it.
            const recentRename = [...this.renames.values()].some(
                change => String(change?.from || '').toLowerCase() === String(name).toLowerCase()
                    && Date.now() - Number(change?.at || 0) < 10000
            );
            if (recentRename) continue;
            this.forgetRename(name);
            if (this.clearRank(name, uuid)) {
                this.log.debug(`cleared the rank of ${name} after they left`);
            }
        }

        // A rename recorded for a uuid that just left goes too, even if the tab
        // list never carried the name it was under (so nothing was in `leaving`).
        for (const [newKey, change] of [...this.renames]) {
            const id = change.uuid ? String(change.uuid) : null;
            const names = [newKey, String(change.from).toLowerCase()];
            if (!((id && gone.has(id)) || names.some(name => gone.has(name)))) continue;
            // A rename recorded moments ago is a profile rename in progress;
            // do not wipe it just because the old name left the tab list.
            if (Date.now() - Number(change?.at || 0) < 10000) continue;
            this.renames.delete(newKey);
        }
    }

    // Online-mode servers send real UUIDs in the player list; offline-mode
    // servers derive them from the name, so nothing needs to arrive at all.
    // The registries the server sends at login are the only authority on the
    // numbers packets use: the position of an entry in each list is its id, and
    // a proxy can hand out different numbers than any bundled data has.
    noteRegistry(packet) {
        const name = String(packet?.id || '').replace(/^minecraft:/, '');
        const entries = packet?.entries;
        if (!name || !Array.isArray(entries) || !entries.length) return false;
        if (name !== 'item' && name !== 'data_component_type') return false;

        const ids = new Map();
        entries.forEach((entry, index) => {
            const key = String(entry?.key || '').replace(/^minecraft:/, '');
            if (key) ids.set(key, index);
        });
        if (!ids.size) return false;

        if (name === 'item') {
            this.registries.item = ids;
            if (ids.has('command_block')) {
                this.log.info(`item ids: ${ids.size} entries, command_block is ${ids.get('command_block')}`);
            }
        } else {
            this.registries.components = ids;
            if (ids.has('block_entity_data')) {
                this.log.info(
                    `component ids: ${ids.size} entries, block_entity_data is ${ids.get('block_entity_data')}`
                );
            }
        }
        return true;
    }

    handlePlayerInfo(packet) {
        const entries = playerInfoEntries(packet);
        const actions = Array.isArray(packet?.actions) ? packet.actions.map(String) : [];

        // Older protocols put removal in player_info as action 4.
        if (Number(packet?.action) === 4 || actions.includes('remove_player')) {
            this.handlePlayerRemove(packet);
            return;
        }

        // 1.19.3+ can hide a player with update_listed and listed: false, and
        // that packet carries only a uuid, so the name is looked up below.
        for (const entry of packet?.entries || []) {
            if (!entry || entry.listed !== false) continue;
            const uuid = normalizeUuid(entry.uuid ?? entry.id);
            if (!uuid) continue;
            for (const [key, player] of this.online) {
                if (player.uuid !== uuid) continue;
                if (!this.pendingRenames.has(uuid)) {
                    this.pendingRenames.set(uuid, { name: player.name, at: Date.now() });
                }
            }
            for (const [key, player] of this.online) {
                if (player.uuid !== uuid) continue;
                this.online.delete(key);
                this.listed.delete(key);
            }
        }

        for (const entry of entries) {
            const { name, listed } = entry;
            const uuid = entry.uuid || this.uuidFor(name);
            const key = name.toLowerCase();

            if (listed === false) {
                this.online.delete(key);
                this.listed.delete(key);
                continue;
            }

            // Every entry means this player is in the tab list. The identity
            // cache is separate: it outlives a player leaving, so it is only
            // rewritten when something actually changed.
            // Our own entry is where the gamemode comes from on modern servers.
            if (entry.gamemode !== undefined) {
                if (uuid && this.uuid && uuid === this.uuid) this.selfCare?.noteGamemode(entry.gamemode);
                else if (!uuid && name.toLowerCase() === String(this.server.username || '').toLowerCase()) {
                    this.selfCare?.noteGamemode(entry.gamemode);
                }
            }

            const isNew = !this.online.has(key);
            // A tab list entry can move to a new name without the uuid ever
            // changing: that is Extras' `/username` rewriting the game profile.
            // Remember what the player was called, drop the stale entry, and do
            // not treat the new name as a fresh join that clears their rank.
            let previousName = null;
            if (isNew) {
                const pending = this.pendingRenames.get(uuid);
                if (pending && Date.now() - pending.at < 10000) {
                    previousName = pending.name;
                    this.pendingRenames.delete(uuid);
                } else {
                    if (pending) this.pendingRenames.delete(uuid);
                    previousName = this.onlineNameForUUID(uuid, name);
                }
            }
            if (previousName) {
                this.noteRename(previousName, name, uuid);
                const oldKey = previousName.toLowerCase();
                this.online.delete(oldKey);
                this.listed.delete(oldKey);
                this.log.debug(`renamed ${previousName} -> ${name}`);
            }
            // The gamemode from the tab list is what spleef watches: a player
            // who leaves adventure is put back.
            const previous = this.online.get(key);
            this.online.set(key, { name, uuid, gamemode: entry.gamemode ?? previous?.gamemode });
            this.listed.add(key);
            // The name a uuid is first listed under is its account name for the
            // session. A later nick never replaces it.
            if (uuid && !this.sessionNames.has(uuid)) this.sessionNames.set(uuid, name);
            if (isNew) {
                if (!previousName && this.onlinePrimed) {
                    this.joinAnnouncer?.announceJoin(name);
                    this.antibot?.noteJoin(name, uuid);
                }
                this.resolveStore(name, real => {
                    this.store.recordServer(real, this.id);
                    // Queue the lookups under the real name too, so they do not
                    // create a player row for the nick.
                    this.ipLookup?.queue(real);
                    this.versions?.queue(real);
                    if (this.onlinePrimed) this.mailNotice?.note(real);
                });
                // A rank redeemed with a token belongs to the session it was
                // redeemed in, so joining again starts at public instead of
                // carrying an old rank back in. A rename is not a join.
                if (!previousName && this.clearSessionRank(name, uuid)) {
                    this.log.debug(`cleared the session rank of ${name} after a rejoin`);
                }
                // A rename recorded from the command itself (or anywhere else)
                // must survive the tab-list update, which otherwise forgets it
                // because the old entry is already gone.
                if (!previousName && !this.renames.has(String(name).toLowerCase())) this.forgetRename(name);
            }

            if (this.known.get(key) !== uuid) {
                this.known.set(key, uuid);
                this.resolveStore(name, real => this.store.linkPlayer(real, uuid));
                this.log.debug(`identity ${name} -> ${uuid}`);
                this.emit('player', { name, uuid });
            }
        }

        // Everything in this packet was already there when the session began.
        this.onlinePrimed = true;
        this.log.debug(`player list: ${entries.length} entries, ${this.online.size} online`);
    }

    // Writing under the real account name keeps a nick from becoming a player
    // row of its own. The lookup is cached and best effort: when it cannot be
    // resolved (no nick, or the command is unavailable) the seen name is used.
    resolveStore(name, write) {
        // The uuid the player is online with ties the name to their join name,
        // so the write goes there and no server command runs.
        const online = this.onlinePlayer(name);
        const real = typeof this.accountFor === 'function'
            ? this.accountFor(name, online?.uuid || null)
            : name;
        write(real || name);
    }

    // The name a player's uuid is known by. Extras' `/username` rewrites the
    // game profile, so the name on the chat line (and in the tab list) is the
    // one the player chose, not the account's own. `/nick` leaves the profile
    // alone, and there the resolved name and the account agree anyway.
    //
    // The session's rename chain is the answer while the player is online: the
    // server announced the change, so it is exact and needs no stored uuid row.
    // The first name a uuid was ever seen under is only the fallback for a
    // rename that happened before the bot watched.
    accountFor(name, uuid = null) {
        const seen = String(name || '').trim();
        if (!seen) return name;

        const id = normalizeUuid(uuid) || this.uuidFor(seen);

        let current = seen;
        const visited = new Set();
        for (let step = 0; step < 8; step++) {
            const key = current.toLowerCase();
            if (visited.has(key)) break;
            visited.add(key);
            const change = this.renames.get(key);
            if (!change?.from) break;
            current = change.from;
        }
        if (current.toLowerCase() !== seen.toLowerCase()) return current;

        // The name the uuid joined under is the account name. This is what a
        // nick hides, and it needs no server command to find.
        const joined = id ? this.sessionNames.get(id) : null;
        if (joined) return joined;

        if (!id) return name;

        // Prefer a name the nick resolver already settled on, so a display name
        // never wins over the account.
        if (this.realNames && typeof this.realNames.cached === 'function') {
            const cached = this.realNames.cached(seen);
            if (cached && cached.toLowerCase() !== seen.toLowerCase()) return cached;
        }

        const rows = typeof this.store?.playersByUUID === 'function'
            ? this.store.playersByUUID(id)
            : [];
        if (rows.length) {
            // If one of the rows is the resolved account name, use it.
            if (this.realNames && typeof this.realNames.cached === 'function') {
                const cached = this.realNames.cached(seen);
                if (cached) {
                    const match = rows.find(row => String(row.name).toLowerCase() === cached.toLowerCase());
                    if (match) return match.name;
                }
            }
            return rows[0].name || name;
        }

        if (typeof this.store?.accountNameByUUID !== 'function') return name;
        const stored = this.store.accountNameByUUID(id);
        return stored?.name || name;
    }

    // The online player a name stands for. The name may be the one the tab list
    // shows (a nick, or a renamed profile) or the account behind it, so both
    // sides are compared.
    onlinePlayer(name) {
        const wanted = String(name || '').trim().toLowerCase();
        if (!wanted || !(this.online instanceof Map)) return null;
        const direct = this.online.get(wanted);
        if (direct) return direct;
        for (const player of this.online.values()) {
            if (!player?.name) continue;
            if (String(player.name).toLowerCase() === wanted) return player;
            const account = this.accountFor(player.name, player.uuid);
            if (account && String(account).toLowerCase() === wanted) return player;
        }
        return null;
    }

    // The name this uuid is online under, when it is not `except`.
    onlineNameForUUID(uuid, except = null) {
        const id = normalizeUuid(uuid);
        if (!id) return null;
        for (const player of this.online.values()) {
            if (player.uuid !== id) continue;
            if (String(player.name).toLowerCase() === String(except || '').toLowerCase()) continue;
            return player.name;
        }
        return null;
    }

    // Records a profile rename for this session. `to` is the name shown now,
    // `from` the one the player had before it.
    noteRename(from, to, uuid = null) {
        const oldName = String(from || '').trim();
        const newName = String(to || '').trim();
        if (!oldName || !newName) return false;
        if (oldName.toLowerCase() === newName.toLowerCase()) return false;
        // A second rename in the same session inherits the uuid from the first:
        // the name it came from is one the bot made up, not a profile it knows.
        const previous = this.renames.get(oldName.toLowerCase());
        this.renames.set(newName.toLowerCase(), {
            from: oldName,
            to: newName,
            uuid: normalizeUuid(uuid) || previous?.uuid || this.uuidFor(oldName),
            at: Date.now()
        });
        return true;
    }

    // Drops every rename that mentions a name, so a departed (or rejoined)
    // player starts from their real name again. The chain is followed back:
    // NickTester -> a -> b forgets all of it when b leaves.
    forgetRename(name) {
        const key = String(name || '').toLowerCase();
        if (!key) return false;
        let dropped = false;
        const seen = new Set();
        let current = key;
        while (current && !seen.has(current)) {
            seen.add(current);
            const change = this.renames.get(current);
            if (!change) break;
            this.renames.delete(current);
            dropped = true;
            current = String(change.from).toLowerCase();
        }
        // A link still pointing at a forgotten name is stale too, but a rename
        // recorded moments ago (a profile rename in progress) must survive.
        for (const [newKey, change] of [...this.renames]) {
            if (!seen.has(String(change.from).toLowerCase())) continue;
            if (Date.now() - Number(change?.at || 0) < 10000) continue;
            this.renames.delete(newKey);
            dropped = true;
        }
        return dropped;
    }

    // "<player> issued server command: /username <new>" is how a profile rename
    // reaches the bot when the server echoes player commands into chat.
    noteUsernameChange(line) {
        const text = stripColors(String(line || '')).trim();
        if (!text || !/\/username\b/i.test(text)) return false;
        const match = USERNAME_PATTERNS.map(pattern => pattern.exec(text)).find(Boolean);
        if (!match) return false;
        const from = cleanName(match[1]);
        const to = cleanName(match[2]);
        if (!from || !to) return false;
        if (!this.noteRename(from, to)) return false;
        this.log.debug(`saw /username: ${from} -> ${to}`);
        return true;
    }

    // A stored rank is wiped under the name the player was seen as and under
    // the account behind the uuid, so a nick or a renamed profile cannot keep
    // it. It is called when a player leaves: the rank goes with the session, so
    // a name that anyone can join under carries nothing when they come back.
    clearRank(name, uuid = null) {
        if (!name || typeof this.permissions?.clearRank !== 'function') return false;
        let cleared = this.permissions.clearRank(name, uuid);
        const account = this.accountFor(name, uuid);
        if (account && String(account).toLowerCase() !== String(name).toLowerCase()) {
            cleared = this.permissions.clearRank(account, uuid) || cleared;
        }
        return cleared;
    }

    // A session rank is dropped under the name the player was seen as and under
    // the account behind the uuid, so a nick or a renamed profile cannot hide it.
    clearSessionRank(name, uuid = null) {
        if (!name || typeof this.permissions?.clearSessionRank !== 'function') return false;
        let cleared = this.permissions.clearSessionRank(name);
        const account = this.accountFor(name, uuid);
        if (account && String(account).toLowerCase() !== String(name).toLowerCase()) {
            cleared = this.permissions.clearSessionRank(account) || cleared;
        }
        return cleared;
    }

    // Resolution order: seen in the player list, already stored, then the
    // offline-mode derivation. Online-mode servers get null until we are told.
    uuidFor(name) {
        const key = String(name || '').toLowerCase();
        if (!key) return null;

        const known = this.known.get(key);
        if (known) return known;

        const stored = this.store.getPlayer(name)?.uuid;
        if (stored) return normalizeUuid(stored);

        if (this.server.auth === 'offline') return offlineUuid(name);
        return null;
    }

    // Asks the server for every online player. A selector counts vanished
    // players, a tab list does not, and only the bot is told the answer.
    scanOnline() {
        if (this.state !== 'ready' || this.destroyed) return false;
        const target = this.server.username;
        if (!target) return false;

        const component = JSON.stringify({
            text: PLAYER_LIST_MARKER,
            extra: [{ selector: '@a' }]
        });
        // The slash matters: without it this is bot chatter, not a command. With
        // it the scan runs through a core block like any other command.
        return this.chat(`/tellraw ${target} ${component}`);
    }

    startPlayerScan() {
        if (this.scanTimer) return;
        const interval = positive(this.config.list?.scanMs, 20000);
        // The first scan waits for the world to load, like the reference does.
        setTimeout(() => this.scanOnline(), 3000).unref?.();
        this.scanTimer = setInterval(() => this.scanOnline(), interval);
        this.scanTimer.unref?.();
    }

    // "[PLAYER_LIST] Steve, Alex" -> both are online, and whoever the tab list
    // does not list is vanished.
    notePlayerList(line) {
        const text = String(line || '');
        const index = text.indexOf(PLAYER_LIST_MARKER);
        if (index === -1) return false;

        const names = text.slice(index + PLAYER_LIST_MARKER.length).trim();
        if (!names) return false;

        // The command itself can come back through command spy, and then what
        // follows the marker is the tellraw payload rather than a name list. Only
        // real names are taken, so that echo cannot become players.
        let added = 0;
        for (const raw of names.split(',')) {
            const name = raw.replace(/\u00a7[0-9a-fk-or]/gi, '').trim();
            if (!/^\w{1,16}$/.test(name)) continue;

            const key = name.toLowerCase();
            const existing = this.online.get(key);
            this.online.set(key, {
                name,
                uuid: existing?.uuid ?? this.uuidFor(name),
                vanished: !this.listed.has(key)
            });
            this.resolveStore(name, real => this.store.recordServer(real, this.id));
            if (!existing) {
                // A vanished player only shows up here, so this is their join.
                // The lookups are queued under the real name so neither creates
                // a player row for the nick.
                if (this.onlinePrimed) {
                    this.joinAnnouncer?.announceJoin(name);
                    this.antibot?.noteJoin(name, existing?.uuid ?? this.uuidFor(name));
                }
                this.resolveStore(name, real => {
                    this.ipLookup?.queue(real);
                    this.versions?.queue(real);
                    if (this.onlinePrimed) this.mailNotice?.note(real);
                });
            }
            added += 1;
        }

        if (!added) return false;

        this.log.debug(`player scan: ${this.online.size} online, ${[...this.online.values()].filter(p => p.vanished).length} vanished`);
        return true;
    }

    // Runs something a player clicked as that player, with their own rank. The
    // button's token was issued to exactly one player and only answers for them,
    // so the name on the echo line is trustworthy even though it is not signed
    // chat - that is what keeps an owner an owner when they click.
    runSuggestion(suggestion, clicker) {
        const message = String(suggestion || '').trim();
        if (!message || !clicker?.name) return false;

        const parsed = {
            username: clicker.name,
            message,
            uuid: clicker.uuid ?? this.uuidFor(clicker.name)
        };
        this.registry
            .dispatch({ bot: this, parsed, verified: false, clicked: true, trustedClicker: true })
            .catch(error => this.log.error(`clicked command failed: ${error.message}`));
        return true;
    }

    // The chat tag, set with /prefix. A per-server tag wins over the shared one.
    tagPrefix() {
        if (this.config.bot?.prefixEnabled === false) return null;
        const tag = this.server.prefix ?? this.config.bot?.prefix;
        if (typeof tag !== 'string') return null;
        const trimmed = tag.trim();
        return trimmed || null;
    }

    // The server keeps the prefix, so it is only sent once per session - and a
    // moment after the session settles, since the plugin can be picky about it.
    applyPrefixTag() {
        const tag = this.tagPrefix();
        if (!tag || this.prefixSent) return;
        this.prefixSent = true;
        setTimeout(() => {
            if (this.state !== 'ready') return;
            this.log.info(`setting chat prefix to ${tag}`);
            // A core block, never a chat line: a server can kick a client that
            // types a command into chat.
            if (this.core?.ready && this.core.run(`prefix ${tag}`)) return;
            this.log.debug('the core is not ready, so the chat prefix was not set');
        }, 1200).unref?.();
    }

    // Whether the connected version has a packet at all. Writing one it does not
    // have only warns, so it is checked first.
    supportsPacket(name) {
        try {
            // eslint-disable-next-line global-require
            const data = require('minecraft-data')(this.client?.version || this.config.minecraft?.version);
            return Boolean(data?.protocol?.play?.toServer?.types?.[`packet_${name}`]);
        } catch {
            return false;
        }
    }

    // 1.21.4+ puts an interaction inside the client's tick: the server ends a
    // tick when the client says so, and takes a placement only from a player
    // whose tick it saw end, with that tick's look. A bot that never ticks has
    // every block it places ignored, however correct the packet is - so the tick
    // here is what makes a placed command block land at all on those versions.
    startTicking() {
        this.stopTicking();
        if (!this.supportsPacket('tick_end')) return false;
        this.tickTimer = setInterval(() => {
            if (this.state !== 'ready' || !this.position) return;
            const at = this.position;
            this.write('position_look', {
                x: at.x,
                y: at.y,
                z: at.z,
                yaw: Number(this.rotation?.yaw) || 0,
                pitch: Number(this.rotation?.pitch) || 0,
                flags: { onGround: true }
            });
            this.write('tick_end', {});
        }, TICK_MS);
        this.tickTimer.unref?.();
        return true;
    }

    stopTicking() {
        if (!this.tickTimer) return false;
        clearInterval(this.tickTimer);
        this.tickTimer = null;
        return true;
    }

    // A server ignores block placement and interaction until the client reports
    // that the world has loaded; vanilla clients send this once, after chunks.
    sendPlayerLoaded() {
        if (this.loadedSent) return false;
        this.loadedSent = true;
        if (!this.supportsPlayerLoaded) return false;
        return this.write('player_loaded', {});
    }

    // Raw packet write, used by the core to fill command blocks.
    write(name, payload) {
        if (!this.client || this.state !== 'ready') return false;
        try {
            this.client.write(name, payload);
            return true;
        } catch (error) {
            this.log.warn(`cannot write ${name}: ${error.message}`);
            return false;
        }
    }

    // Commands only ever run through a core command block. Chat is never used
    // for them and never for talking: the two exceptions are the core's own
    // fill and the prefix upkeep, and both call sendChat() directly.
    chat(message) {
        const text = String(message ?? '');
        if (!text.startsWith('/')) return false;

        if (!this.core || !this.core.ready) {
            if (!this.warnedNoCore) {
                this.warnedNoCore = true;
                this.log.warn('core is not ready; commands are held back instead of using chat');
            }
            return false;
        }

        return Boolean(this.core.run(text.slice(1)));
    }

    // Plain chat, never routed through the core. Reserved for the paths that
    // cannot use a block: core refills (the fill has to reach the server even
    // when the core is the broken thing), the prefix, and `echo`, which is
    // deliberately the bot talking in chat.
    sendChat(message) {
        const text = String(message ?? '');
        if (!text) return false;
        if (!this.client || this.state !== 'ready') return false;
        this.client.chat(text);
        return true;
    }

    // A short sound for one player, and only that player: a command that answers
    // success, failure or an unknown command. It runs at the player's own
    // position, so it is heard wherever they are, and it goes through the core
    // like any other command. It is never sent as chat, so a public broadcast
    // does not leak it.
    playSound(kind, target) {
        const name = String(target ?? '').trim();
        // Only a plain account name is a safe selector here.
        if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) return false;
        const sound = kind === 'failed' ? 'minecraft:block.note_block.bass'
            : kind === 'unknown' ? 'minecraft:block.note_block.bit'
            : kind === 'mention' ? 'minecraft:entity.player.levelup'
            : 'minecraft:block.note_block.pling';
        const volume = kind === 'failed' ? 5 : 1;
        return this.chat(`/execute at ${name} run playsound ${sound} master ${name} ~ ~ ~ ${volume} 1`);
    }

    // The wait before the next join, in milliseconds. Every attempt gets the
    // same 5 to 6 second window: the kick reason, the number of past attempts
    // and the config play no part in it.
    nextReconnectDelay() {
        return RECONNECT_MIN_MS + Math.floor(Math.random() * (RECONNECT_MAX_MS - RECONNECT_MIN_MS + 1));
    }

    // Called once a connection is gone. A bot that still has a client, or is
    // still connecting, is left alone: the wait belongs to a disconnect, not to
    // being online.
    scheduleReconnect() {
        if (this.destroyed || this.reconnectTimer || this.client) return;

        const delay = this.nextReconnectDelay();
        this.attempts += 1;
        this.state = 'reconnecting';
        this.log.info(`reconnecting in ${delay}ms (attempt ${this.attempts})`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.destroyed) this.connect();
        }, delay);
    }

    stop(reason = 'stopped') {
        this.log.info(reason);
        this.clearLoginWatchdog();
        this.connecting = false;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.client) {
            const client = this.client;
            this.client = null;
            this.state = 'offline';
            try { client.end('vbot shutdown'); } catch { /* already gone */ }
        }
    }

    destroy() {
        this.destroyed = true;
        this.stop('destroyed');
        this.stopTicking();
        if (this.scanTimer) {
            clearInterval(this.scanTimer);
            this.scanTimer = null;
        }
        this.filter?.destroy();
        this.whitelist?.destroy();
        this.cloops?.destroy();
        this.privateMode?.destroy();
        this.portalGuns?.destroy();
        this.cars?.destroy();
        this.core?.destroy();
        this.oneShot?.destroy();
        this.clickTokens?.destroy();
        this.selfCare?.destroy();
        this.cspy?.destroy();
        this.filterGuard?.destroy();
        this.ipLookup?.destroy();
        this.realNames?.destroy();
        this.versions?.destroy();
        this.pingLookup?.destroy();
        this.mailNotice?.destroy();
        this.removeAllListeners();
    }
}

function positive(value, fallback) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

module.exports = { Bot, CHAT_PACKETS, RECONNECT_MIN_MS, RECONNECT_MAX_MS };
