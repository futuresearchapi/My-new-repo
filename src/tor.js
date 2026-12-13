'use strict';

// Tor as the second way out. WARP is what the run uses by default, but a
// connection that never answers - a SYN that is dropped, a login that never
// comes - is the address being blocked rather than a login problem, and the
// same server has to be reached from somewhere else. That is what this is: a
// tor process with a fixed exit country, and the bot's socket through it.
//
// Nothing here assumes tor is installed. On Linux a tor binary and its geoip
// data ship in two npm packages, so a host with no tor at all still gets an
// onion route; the system binary is used when `binary` names one. Without
// either, the first attempt records why and every later call answers false, so
// the bot goes on trying the way it did before instead of waiting on a tunnel
// that will never come up.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { socksConnect } = require('./socks');
const { clientGone } = require('./warp');
const { ROOT } = require('./config');
const platform = require('./platform');

const DEFAULT_PORT = 9050;
const DEFAULT_COUNTRY = 'us';
const READY_DELAY_MS = 500;
const DEFAULT_TIMEOUT_MS = 180000;

// Where a packaged tor keeps the country data ExitNodes needs. A tor without
// these cannot pick an exit by country at all, so they are only written into
// the torrc when one of them is actually there.
const GEOIP_PATHS = [
    '/usr/share/tor/geoip',
    '/usr/local/share/tor/geoip',
    '/usr/share/tor/geoip6',
    '/usr/local/share/tor/geoip6'
];

// The npm packages that carry a tor build: the executable per architecture
// (gzipped, next to the libtor.so it loads) and the geoip files the exit
// country needs. They are optional dependencies, so a platform without a
// build simply falls back to a system tor.
const BUNDLE_EXEC = 'kmp-tor.resource-exec-tor.linux-libc';
const BUNDLE_GEOIP = 'kmp-tor.resource-geoip';
const ARCH_DIRS = {
    x64: 'x86_64',
    arm64: 'aarch64',
    arm: 'armv7',
    ia32: 'x86',
    ppc64: 'ppc64',
    riscv64: 'riscv64'
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Whether something already listens where the tunnel should be. A tor started
// by hand (or by an earlier run) is used as it is rather than started twice on
// the same port.
function portOpen({ host = '127.0.0.1', port, timeoutMs = 1000 } = {}) {
    return new Promise(resolve => {
        const socket = net.connect({ host, port: Number(port) });
        const finish = open => {
            clearTimeout(timer);
            socket.removeAllListeners();
            socket.destroy();
            resolve(open);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref?.();
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

// The exit location is decided here, not by the network: StrictNodes makes tor
// refuse every circuit that leaves from anywhere else, rather than falling back
// to an exit in whatever country happens to be available.
function torrcFor({ host = '127.0.0.1', port = DEFAULT_PORT, dataDir, country = DEFAULT_COUNTRY, geoip = null } = {}) {
    const code = String(country || '').trim().replace(/[{}]/g, '').toLowerCase();
    const lines = [
        `SocksPort ${host}:${Math.floor(Number(port) || DEFAULT_PORT)}`,
        `DataDirectory ${dataDir}`
    ];
    if (geoip) {
        lines.push(`GeoIPFile ${geoip}`);
        if (fs.existsSync(`${geoip}6`)) lines.push(`GeoIPv6File ${geoip}6`);
    }
    if (code) {
        lines.push(`ExitNodes {${code}}`, 'StrictNodes 1');
    }
    return `${lines.join('\n')}\n`;
}

function bundledDir(name) {
    const dir = path.join(ROOT, 'node_modules', name);
    return fs.existsSync(path.join(dir, 'package.json')) ? dir : null;
}

// Unpacks the npm tor into `dataDir/bin` once, then reuses it. The program
// loads libtor.so from its own directory, so both files live together and the
// child gets that directory in LD_LIBRARY_PATH.
//
// The build is glibc, so Android (bionic) and every non-Linux host return null
// and keep looking for a system tor. Nothing here throws: a corrupt archive or
// a read-only data directory only means the bundled route is not available.
function prepareBundle({ dataDir, platformInfo = platform.detect(), log } = {}) {
    if (!dataDir || process.platform !== 'linux') return null;
    if (platformInfo?.android) return null;
    const arch = ARCH_DIRS[process.arch];
    if (!arch) return null;

    const exec = bundledDir(BUNDLE_EXEC);
    if (!exec) return null;
    const source = path.join(exec, arch);
    const torSource = path.join(source, 'tor.gz');
    const libSource = path.join(source, 'libtor.so.gz');
    if (!fs.existsSync(torSource) || !fs.existsSync(libSource)) return null;

    const binDir = path.join(dataDir, 'bin');
    const binary = path.join(binDir, 'tor');
    const library = path.join(binDir, 'libtor.so');

    const unpack = (from, to, mode) => {
        fs.writeFileSync(to, zlib.gunzipSync(fs.readFileSync(from)), { mode });
    };

    try {
        fs.mkdirSync(binDir, { recursive: true });
        if (!fs.existsSync(binary)) unpack(torSource, binary, 0o755);
        if (!fs.existsSync(library)) unpack(libSource, library, 0o644);
    } catch (error) {
        log?.warn?.(`the bundled tor could not be unpacked (${error.message})`);
        return null;
    }

    // Without these, a pinned exit country cannot work: tor needs the address
    // ranges of each country to pick a circuit.
    let geoip = null;
    const geo = bundledDir(BUNDLE_GEOIP);
    if (geo && fs.existsSync(path.join(geo, 'geoip.gz'))) {
        const target = path.join(dataDir, 'geoip');
        try {
            if (!fs.existsSync(target)) {
                unpack(path.join(geo, 'geoip.gz'), target, 0o644);
            }
            if (fs.existsSync(path.join(geo, 'geoip6.gz')) && !fs.existsSync(`${target}6`)) {
                unpack(path.join(geo, 'geoip6.gz'), `${target}6`, 0o644);
            }
            geoip = target;
        } catch (error) {
            log?.warn?.(`the bundled tor geoip data could not be unpacked (${error.message})`);
        }
    }

    return { binary, binDir, geoip };
}

function geoipPath(binary) {
    const nearBinary = binary && !binary.includes(path.sep)
        ? null
        : path.join(path.dirname(String(binary || '')), '..', 'share', 'tor', 'geoip');
    // Termux keeps the package's data under $PREFIX, not /usr/share.
    const termux = platform.torGeoipPaths(platform.detect());
    for (const candidate of [nearBinary, ...termux, ...GEOIP_PATHS].filter(Boolean)) {
        try {
            if (fs.existsSync(candidate)) return candidate.replace(/6$/, '');
        } catch { /* an unreadable path is just not the one */ }
    }
    return null;
}

class Tor {
    constructor({ config = {}, logger, connect = socksConnect, platformInfo = platform.detect() } = {}) {
        this.config = config || {};
        this.log = logger;
        this.platformInfo = platformInfo;

        this.enabled = this.config.enabled !== false;
        this.host = String(this.config.host || '127.0.0.1');
        this.port = Number(this.config.port) > 0 ? Math.floor(Number(this.config.port)) : DEFAULT_PORT;
        // ISO country code: "us" pins every circuit to a US exit. An empty
        // string lets tor decide.
        this.country = String(this.config.country ?? DEFAULT_COUNTRY).trim().toLowerCase();
        this.binary = this.config.binary ? String(this.config.binary) : 'tor';
        // The npm tor is used unless the config names another binary. It needs
        // no root and no package manager, which is what a plain hosting gives.
        this.bundle = this.config.bundle !== false;
        this.source = null;
        this.bundleTried = false;
        this.dataDir = this.config.dataDir
            ? path.resolve(ROOT, String(this.config.dataDir))
            : path.join(ROOT, 'data', 'tor');
        this.timeoutMs = Number(this.config.timeoutMs) > 0 ? Number(this.config.timeoutMs) : DEFAULT_TIMEOUT_MS;

        this.openSocketOver = typeof connect === 'function' ? connect : socksConnect;
        this.child = null;
        this.starting = null;
        // Set once starting has failed for good: the reason is logged once, and
        // nothing waits on the tunnel again.
        this.failure = null;
        this.lastError = null;
        this.reported = null;
    }

    get proxyUrl() {
        return `socks5h://${this.host}:${this.port}`;
    }

    // The tunnel, started if it is not up. Resolves false - never rejects - so a
    // caller can carry on without it.
    async ensure() {
        if (!this.enabled) return false;
        // A tunnel that is already listening is the answer, whatever an earlier
        // attempt of this bot recorded: two bots can race to start one, and the
        // one that lost the port still has a working tunnel to use.
        if (await portOpen({ host: this.host, port: this.port })) {
            this.failure = null;
            return true;
        }
        if (this.failure) return false;

        if (!this.starting) {
            this.starting = this.start()
                .catch(error => {
                    this.failure = error.message;
                    this.log?.warn?.(`tor is not available (${error.message}); connecting without it`);
                    return false;
                })
                .finally(() => { this.starting = null; });
        }
        return this.starting;
    }

    async start() {
        fs.mkdirSync(this.dataDir, { recursive: true });
        const torrcPath = path.join(this.dataDir, 'torrc');

        // A binary named in the config is the answer; otherwise the bundled
        // one is preferred and a system tor is only the fallback.
        const wantBundled = this.bundle && (!this.config.binary || this.binary === 'tor');
        const bundled = wantBundled
            ? prepareBundle({ dataDir: this.dataDir, platformInfo: this.platformInfo, log: this.log })
            : null;
        this.bundleTried = wantBundled;
        const binary = bundled ? bundled.binary : this.binary;
        const geoip = bundled ? bundled.geoip : geoipPath(this.binary);
        this.source = bundled ? 'bundled' : 'system';

        fs.writeFileSync(torrcPath, torrcFor({
            host: this.host,
            port: this.port,
            dataDir: this.dataDir,
            country: this.country,
            geoip
        }));

        let stderr = '';
        const child = spawn(binary, ['-f', torrcPath], {
            stdio: ['ignore', 'ignore', 'pipe'],
            env: bundled
                ? {
                    ...process.env,
                    LD_LIBRARY_PATH: [bundled.binDir, process.env.LD_LIBRARY_PATH]
                        .filter(Boolean)
                        .join(path.delimiter)
                }
                : process.env
        });
        this.child = child;
        child.stderr?.on('data', chunk => {
            stderr = `${stderr}${chunk}`.slice(-4000);
        });

        const failed = new Promise((resolve, reject) => {
            child.once('error', error => {
                this.child = null;
                const missing = this.bundleTried
                    ? `no bundled tor for ${process.platform}/${process.arch} and ${this.binary} is not installed`
                    : `${this.binary} is not installed`;
                reject(new Error(error.code === 'ENOENT' ? missing : error.message));
            });
            child.once('exit', code => {
                this.child = null;
                if (code === 0) return;
                const last = stderr.trim().split('\n').filter(Boolean).slice(-2).join('; ');
                reject(new Error(last || `tor exited with ${code}`));
            });
        });
        // Nothing awaits this promise unless tor dies first; it must not be an
        // unhandled rejection when the tunnel comes up fine.
        failed.catch(() => {});

        const tries = Math.max(1, Math.ceil(this.timeoutMs / READY_DELAY_MS));
        for (let attempt = 0; attempt < tries; attempt += 1) {
            if (await portOpen({ host: this.host, port: this.port })) {
                this.log?.info?.(
                    `tor is up on ${this.proxyUrl}` +
                    (this.source === 'bundled' ? ' (bundled tor)' : '') +
                    (this.country ? ` (exit ${this.country.toUpperCase()} only)` : ' (any exit)')
                );
                return true;
            }
            await sleep(READY_DELAY_MS);
        }

        this.lastError = stderr.trim().split('\n').filter(Boolean).slice(-2).join('; ') || 'the tunnel never came up';
        child.kill();
        this.child = null;
        throw new Error(this.lastError);
    }

    // A socket to the server through the tunnel. Nothing is hidden when it
    // cannot be opened: the reason is logged and the caller decides.
    async openSocket({ host, port }) {
        if (!(await this.ensure())) throw new Error(this.failure || 'tor is not available');
        return this.openSocketOver({
            proxyHost: this.host,
            proxyPort: this.port,
            host,
            port,
            timeoutMs: this.config.socketTimeoutMs > 0 ? Number(this.config.socketTimeoutMs) : 120000
        });
    }

    // What minecraft-protocol wants: a connected socket, with the 'connect' event
    // emitted after the createClient call has returned (its protocol handlers are
    // attached then, and a socket that is already up has no event left to fire).
    async attach(client, { host, port }) {
        try {
            const socket = await this.openSocket({ host, port });
            if (clientGone(client)) {
                socket.destroy();
                return false;
            }
            client.setSocket(socket);
            setImmediate(() => {
                if (!clientGone(client)) client.emit('connect');
            });
            socket.resume?.();
            this.report(true);
            return true;
        } catch (error) {
            this.lastError = error.message;
            this.log?.warn?.(`the tor route could not carry it (${error.message})`);
            this.report(false);
            return false;
        }
    }

    // One line in the run, printed when it changes.
    report(used) {
        if (this.reported === used) return;
        this.reported = used;
        console.log(used ? `tor: on (connected through ${this.proxyUrl})` : 'tor: off (connected directly)');
    }

    status() {
        return {
            enabled: this.enabled,
            running: Boolean(this.child),
            source: this.source,
            country: this.country,
            proxyUrl: this.proxyUrl,
            failure: this.failure
        };
    }

    destroy() {
        if (!this.child) return false;
        try {
            this.child.kill();
        } catch { /* already gone */ }
        this.child = null;
        return true;
    }
}

module.exports = {
    Tor,
    torrcFor,
    portOpen,
    geoipPath,
    prepareBundle,
    DEFAULT_PORT,
    DEFAULT_COUNTRY
};
