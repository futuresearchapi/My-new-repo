'use strict';

// Cloudflare WARP through warproxy: an npm dependency that runs a SOCKS5 proxy on
// localhost and sends everything pointed at it through a userspace WireGuard
// tunnel. No root, no daemon, no install step - and the bot's own traffic goes
// through it, so every connection leaves from the WARP address.
//
// A filtered bot needs a different address: registering a new free WARP account
// and restarting the proxy is exactly that. Nothing here assumes warproxy is
// present; without it every call fails softly and the bot connects directly.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { socksConnect } = require('./socks');
const platform = require('./platform');

const DEFAULT_PORT = 25344;
// The first start downloads the engine and registers an account; later ones are
// quick. The bot waits for the tunnel instead of connecting around it.
const DEFAULT_TIMEOUT_MS = 180000;
const READY_TRIES = 120;
const READY_DELAY_MS = 500;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// minecraft-protocol starts a new client with ended = true and only clears it in
// setSocket, so a client that is still waiting for its connection looks ended.
// It is gone when it has been destroyed, when the socket it was given has ended,
// or, before any socket, when client.end() ended its packet stream while the
// tunnel was still being opened.
function clientGone(client) {
    if (client.destroyed) return true;
    if (client.socket) return Boolean(client.ended || client.socket.destroyed);
    return client.serializer?.writableEnded === true;
}

// Android has no /usr/bin/env, so a package script whose shebang asks for it is
// a script that cannot be started at all. The entry point is run with this very
// node instead, which also skips the exec bit the npm link may not carry.
function nodeScript(binary) {
    if (!binary || !String(binary).includes('warproxy')) return null;
    try {
        const real = fs.realpathSync(binary);
        return /\.c?js$/i.test(real) ? real : null;
    } catch {
        // Not a file this machine can resolve: execFile reports it as it is.
        return null;
    }
}

// Runs the client and always resolves, so a missing binary, a hanging proxy or a
// non-zero exit is a result rather than an exception.
function runCommand(binary, args, timeoutMs) {
    const script = nodeScript(binary);
    const file = script ? process.execPath : binary;
    const argv = script ? [script, ...args] : args;
    return new Promise(resolve => {
        execFile(file, argv, { timeout: timeoutMs }, (error, stdout, stderr) => {
            resolve({
                ok: !error,
                stdout: String(stdout || '').trim(),
                stderr: String(stderr || error?.message || '').trim()
            });
        });
    });
}

class Warp {
    constructor({
        config = {},
        logger,
        run = null,
        connect = socksConnect,
        platformInfo = platform.detect()
    }) {
        this.config = config || {};
        // WARP is on unless it is turned off explicitly: a missing flag means on,
        // so a hosting run without VBOT_WARP still tunnels through Cloudflare.
        this.enabled = this.config.enabled !== false;
        this.binary = this.config.binary ? String(this.config.binary) : null;
        this.engine = this.config.engine ? String(this.config.engine) : null;
        // Termux has sing-box as a package and warproxy has no engine it can
        // download for bionic, so the installed one is the engine there.
        if (!this.engine) this.engine = platform.singBoxPath(platformInfo);
        this.endpoint = this.config.endpoint ? String(this.config.endpoint) : null;
        this.platform = platformInfo || {};
        this.resolvedEndpoint = null;
        this.host = String(this.config.host || '127.0.0.1');
        this.port = Number(this.config.port) > 0 ? Math.floor(Number(this.config.port)) : DEFAULT_PORT;
        this.timeoutMs = Number(this.config.timeoutMs) > 0
            ? Number(this.config.timeoutMs)
            : DEFAULT_TIMEOUT_MS;
        this.log = logger;
        this.run = typeof run === 'function' ? run : runCommand;
        this.openSocketOver = typeof connect === 'function' ? connect : socksConnect;
        // What the last status said, whether it said the proxy was up, and the
        // last thing that went wrong.
        this.lastStatus = null;
        this.lastStatusOk = false;
        this.lastError = null;
        // After a start that did not come up, the next attempts do not wait again:
        // they connect directly until this has passed.
        this.blockedUntil = 0;
        // What the run has already said about the proxy, so the line is printed
        // when it changes rather than per connection.
        this.reported = null;
    }

    // Where the bot points to reach the tunnel.
    get proxyUrl() {
        return `socks5h://${this.host}:${this.port}`;
    }

    // The dependency's own binary, or one the config names.
    binaryPath() {
        if (this.binary) return this.binary;
        const local = path.join(__dirname, '..', 'node_modules', '.bin', 'warproxy');
        return fs.existsSync(local) ? local : 'warproxy';
    }

    // warproxy resolves --engine with path.resolve(), so a bare name has to be
    // found on PATH here first. Termux ships sing-box, but warproxy has no
    // prebuilt engine for android-arm64.
    enginePath() {
        if (!this.engine) return null;
        if (path.isAbsolute(this.engine)) return this.engine;
        for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
            if (!dir) continue;
            const candidate = path.join(dir, this.engine);
            if (fs.existsSync(candidate)) return candidate;
        }
        return this.engine;
    }

    // The endpoint has to be an address on Android: the engine resolves this
    // name with the local resolver, and there is no /etc/resolv.conf to read.
    // The lookup happens here, through the system resolver Node already has.
    async endpointForEngine() {
        if (this.endpoint) return this.endpoint;
        if (!this.platform.android) return null;
        if (this.resolvedEndpoint) return this.resolvedEndpoint;
        try {
            const { promises: dnsPromises } = require('node:dns');
            const { address } = await dnsPromises.lookup(platform.WARP_ENDPOINT_HOST, { family: 4 });
            this.resolvedEndpoint = address;
            this.log?.info?.(`warp endpoint: ${address} (looked up here; the engine has no local resolver on android)`);
            return address;
        } catch (error) {
            this.log?.warn?.(`the WARP endpoint could not be looked up (${error.message}); leaving it to the engine`);
            return null;
        }
    }

    // The flags that start or restart the proxy. The endpoint is usually a
    // hostname, but an IP skips the local resolver, which is broken on Android
    // because there is no /etc/resolv.conf to read.
    startArgs(command, endpoint = this.endpoint) {
        const args = [command, '--detach', '--no-update-check', '--port', String(this.port)];
        const engine = this.enginePath();
        if (engine) args.push('--engine', engine);
        if (endpoint) args.push('--endpoint', endpoint);
        return args;
    }

    async call(...args) {
        try {
            return await this.run(this.binaryPath(), args, this.timeoutMs);
        } catch (error) {
            return { ok: false, stdout: '', stderr: error.message };
        }
    }

    // warproxy exits 0 only when the proxy is up and accepting connections; a
    // stopped proxy still prints "Not running." and exits 1, so the exit status
    // is what decides. The text is kept for the log either way.
    async status() {
        const result = await this.call('status');
        this.lastStatus = (result.stdout || result.stderr) || null;
        this.lastStatusOk = result.ok === true;
        return this.lastStatus;
    }

    async available() {
        await this.status();
        return this.lastStatusOk === true;
    }

    // warproxy would download its own engine when none is given, and on Android
    // that download is a glibc binary bionic cannot run. Without the Termux
    // package there is no engine, so nothing is started at all.
    needsAndroidEngine() {
        if (!this.platform.android || this.engine || this.binary) return false;
        if (!this.androidEngineReported) {
            this.androidEngineReported = true;
            this.log?.warn?.(
                'WARP needs an engine on android: pkg install sing-box ' +
                '(warproxy cannot download one for bionic); connecting directly'
            );
        }
        return true;
    }

    // Brings the proxy up if it is not: start is detached, so it returns before
    // the tunnel is ready and the status is what says the tunnel is ready.
    async ensure() {
        if (!this.enabled) return false;
        if (Date.now() < this.blockedUntil) return false;
        // A tunnel started by hand is used as it is, engine or not.
        if (await this.available()) return true;
        if (this.needsAndroidEngine()) return false;

        const started = await this.call(...this.startArgs('start', await this.endpointForEngine()));
        if (!started.ok) {
            this.lastError = started.stderr || started.stdout || 'start failed';
            this.log?.warn?.(`warproxy did not start: ${this.lastError}`);
        }

        for (let attempt = 0; attempt < READY_TRIES; attempt += 1) {
            if (await this.available()) {
                this.lastError = null;
                return true;
            }
            await sleep(READY_DELAY_MS);
        }

        this.lastError = this.lastStatus || 'the proxy never came up';
        this.blockedUntil = Date.now() + 60000;
        this.log?.warn?.(`warproxy is not up: ${this.lastError}`);
        return false;
    }

    // A new address: a new WARP account, then the proxy again on it.
    async rotate() {
        if (!this.enabled) return false;
        if (this.needsAndroidEngine()) return false;

        await this.call('stop');

        const registered = await this.call('register', '--force');
        if (!registered.ok && !/already|exists/i.test(registered.stderr)) {
            this.lastError = registered.stderr || 'registration failed';
            this.log?.warn?.(`warp registration failed: ${this.lastError}`);
            return false;
        }

        const restarted = await this.call(...this.startArgs('restart', await this.endpointForEngine()));
        if (!restarted.ok) {
            this.lastError = restarted.stderr || restarted.stdout || 'restart failed';
            this.log?.warn?.(`warproxy did not restart: ${this.lastError}`);
            return false;
        }

        const up = await this.ensure();
        if (up) this.log?.info?.('warp address changed');
        return up;
    }

    // The socket the client should use: through the tunnel when the proxy is up.
    async openSocket({ host, port }) {
        await this.ensure();
        return this.openSocketOver({
            proxyHost: this.host,
            proxyPort: this.port,
            host,
            port,
            timeoutMs: this.timeoutMs
        });
    }

    // One line in the run: whether the connection went through the tunnel. It
    // carries nothing about the address itself.
    report(used) {
        if (this.reported === used) return;
        this.reported = used;
        console.log(used ? 'proxy: on (connected through WARP)' : 'proxy: off (connected directly)');
    }

    // Gives the client a socket to the server, through the tunnel, and falls back
    // to a direct connection when the proxy cannot carry it: being online without
    // WARP beats a reconnect loop that never gets in.
    async attach(client, { host, port }) {
        try {
            const socket = await this.openSocket({ host, port });
            if (clientGone(client)) {
                socket.destroy();
                return false;
            }
            client.setSocket(socket);
            // The socket is already connected, so the event the client waits for
            // has come and gone - but createClient only attaches the protocol
            // handlers (setProtocol listens for exactly this event) after this
            // callback returns. Emitting it here lands on nobody and the handshake
            // is never written, which looks like a bot that hangs in 'connecting'
            // with no error until the server drops it.
            setImmediate(() => {
                if (!clientGone(client)) client.emit('connect');
            });
            socket.resume?.();
            this.report(true);
            return true;
        } catch (error) {
            this.lastError = error.message;
            this.log?.warn?.(`the WARP proxy could not carry it (${error.message}); connecting directly`);
            this.report(false);
            if (clientGone(client)) return false;
            client.setSocket(net.connect({ host, port }));
            return false;
        }
    }
}

module.exports = { Warp, clientGone, runCommand, nodeScript, DEFAULT_PORT };
