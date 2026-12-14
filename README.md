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
- No Docker is needed. `npm ci` also installs a prebuilt terminal package for
  the in-game `shell` command; without it the shell still runs.
- Linux, macOS, Windows, and Android through Termux.

## Running it

```sh
npm ci
cp config.example.json config.json   # then edit the servers and keys
npm start                            # or: npm run dev
```

`npm run selfcheck` runs the offline checks, and `npm run token -- admin`
prints an in-game rank token.

## AI chat

`ai <message>` lets a player talk to the model configured in `config.ai`
(NVIDIA NIM by default). The model can also run this bot's commands for the
player through a tool: it is shown the commands that player's rank may run, and
a command it picks is executed by the registry under that player's name and
rank, exactly like one they typed. `ai reset` forgets the conversation.

The key never goes in `config.json`. Copy `.env.example` to `.env` and set
`NVIDIA_API_KEY`; `NVIDIA_API_KEY2`, `NVIDIA_API_KEY3`, ... are optional backups
used when a key is rejected or rate limited, and the same variable exported by a
workflow secret works too. Without a key the command says it is not configured
and the rest of the bot runs unchanged.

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

### tor and WARP

On Linux, tor needs no install: two npm packages carry a tor build and its
geoip data, and vbot unpacks them into `data/tor/bin` on first use. Set
`tor.bundle` to `false` to use a system `tor` instead. Other platforms use the
system tor.

Both routes are optional and both are wired up for Termux:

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
