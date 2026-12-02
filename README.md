# Potential Meme

![meme](https://img.shields.io/badge/status-potential%20meme-ff69b4)
![vibes](https://img.shields.io/badge/vibes-immaculate-blueviolet)
![bot](https://img.shields.io/badge/bot-probably%20fine-success)

## What is this

It is a, regrettably, a meme. The potential was always there.

## Requirements

- Node.js 22.5 or newer: the store is `node:sqlite`, which arrived in 22.5.
- `npm ci` once for dependencies.
- Optional: `tor` (the fallback route for a server that never answers) and
  `sing-box` (the engine Cloudflare WARP needs on Android).
- Linux, macOS, Windows, and Android through Termux.

## Running it

```sh
npm ci
cp config.example.json config.json   # then edit the servers and keys
npm start                            # or: npm run dev
```

`npm run selfcheck` runs the offline checks, and `npm run token -- admin`
prints an in-game rank token.

## Android / Termux

vbot runs in Termux on Android, from either build of the app:

| Termux build | Status |
| --- | --- |
| F-Droid or the project's GitHub releases | supported; install packages, Node.js and the optional engines here |
| Google Play (`googleplay.*`) | experimental fork, supported as far as its packages install; it shares `$PREFIX` with the other builds, so nothing else changes |

The Play build is a separate, experimental fork of Termux and its package
signing keys sometimes fall out of date, so `pkg` can answer `NO_PUBKEY` or
`Unable to locate package`. If that happens, `pkg upgrade` first; if it keeps
failing, install Termux from F-Droid or GitHub. vbot prints which build it is
on at startup and never needs anything a stock Termux does not have.

### Set up

```sh
pkg install git nodejs
git clone <this repo> && cd my-new-repo
bash scripts/termux-setup.sh          # add --boot for a Termux:Boot hook
```

The setup script detects the build, installs `nodejs`, `tor` and `sing-box`
when the repository has them, runs `npm ci`, and creates `config.json` from the
example. It stops with a clear message if Node.js is older than 22.5.

### Keep it running

Android suspends apps it does not consider busy, and a bot is not busy:

```sh
scripts/termux-service.sh start     # background, wake lock, restarts on exit
scripts/termux-service.sh status
scripts/termux-service.sh logs 200
scripts/termux-service.sh stop
```

`start` takes the Termux wake lock (`termux-wake-lock`), so the bot survives the
screen going off, and runs a supervisor that restarts it after an error. For a
bot that comes back after a reboot, install the Termux:Boot app and run the
setup with `--boot`, which writes `~/.termux/boot/vbot`.

### tor and WARP on Android

Both are optional and both are wired up for Termux:

- `pkg install tor` gives the fallback route; its geoip files are found under
  `$PREFIX/share/tor` instead of `/usr/share/tor`, and `tor.binary` can stay
  `"tor"`.
- `pkg install sing-box` gives WARP its engine: warproxy has no prebuilt one
  for Android, so the installed `sing-box` is used automatically. Its endpoint
  is looked up by vbot and passed to the engine as an address, because the
  engine has no local resolver on Android (there is no `/etc/resolv.conf`).

Minecraft servers are reached through their `_minecraft._tcp` SRV record. A
Termux build without a resolver configuration cannot look those up, so vbot
asks public resolvers for that one record and otherwise uses the system
resolver.

## License

MIT. Meme responsibly.
