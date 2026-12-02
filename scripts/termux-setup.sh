#!/data/data/com.termux/files/usr/bin/bash
# One-shot setup for running vbot inside Termux, from either build: the
# maintained F-Droid/GitHub app or the experimental Google Play fork.
#
#   bash scripts/termux-setup.sh [--boot]
#
# It installs Node.js (the store is node:sqlite, so the runtime has to be 22.5
# or newer), the optional tor fallback route and the optional sing-box engine
# WARP needs on Android, installs the npm dependencies, and creates config.json
# from the example when there is none.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

say() { printf '%s\n' "$*"; }
note() { printf '  %s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

case "${PREFIX:-}" in
    */com.termux/files/usr) ;;
    *) fail "run this inside Termux: PREFIX is not a Termux prefix (${PREFIX:-unset})" ;;
esac

VERSION_NAME="${TERMUX_APP__VERSION_NAME:-${TERMUX_VERSION:-unknown}}"
case "$VERSION_NAME" in
    googleplay*)
        say "Termux build: Google Play ($VERSION_NAME, experimental fork)"
        note "It uses the same package repository as the F-Droid build, but its"
        note "signing keys can fall out of date. If pkg fails with NO_PUBKEY or"
        note "'Unable to locate package', run 'pkg upgrade' first, or install"
        note "Termux from F-Droid/GitHub instead."
        ;;
    *)
        say "Termux build: F-Droid/GitHub ($VERSION_NAME)"
        ;;
esac

PKG="$(command -v pkg || command -v apt || true)"
[ -n "$PKG" ] || fail "neither pkg nor apt is on PATH"

say "Updating the package list..."
if ! "$PKG" update; then
    say "warning: pkg update reported a problem; continuing with what is installed"
fi

say "Installing Node.js..."
"$PKG" install -y nodejs || fail "could not install nodejs; on the Google Play build install Termux from F-Droid or GitHub first"

command -v node >/dev/null 2>&1 || fail "node is still not on PATH after installing nodejs"

if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 5) ? 0 : 1)'; then
    fail "vbot needs Node.js 22.5 or newer for node:sqlite, and this is $(node -v). Run 'pkg upgrade' and try again."
fi
say "Node.js $(node -v), npm $(npm -v)"

# Both are optional: the bot runs without a fallback route and without WARP.
for package in tor sing-box; do
    if command -v "$package" >/dev/null 2>&1; then
        say "$package: already installed"
        continue
    fi
    say "Installing $package (optional)..."
    "$PKG" install -y "$package" || say "warning: $package could not be installed; vbot runs without it"
done

if [ -f package-lock.json ]; then
    say "Installing npm dependencies..."
    npm ci --omit=dev --no-audit --no-fund
else
    say "Installing npm dependencies..."
    npm install --omit=dev --no-audit --no-fund
fi

if [ ! -f config.json ]; then
    cp config.example.json config.json
    say "config.json created from config.example.json (edit the servers before starting)"
fi

if command -v sing-box >/dev/null 2>&1; then
    say "WARP engine: $(command -v sing-box) (used automatically on Android)"
fi
if command -v tor >/dev/null 2>&1; then
    say "tor: $(command -v tor) (used when tor.enabled is on)"
fi

if [ "${1:-}" = "--boot" ]; then
    mkdir -p "$HOME/.termux/boot"
    cat > "$HOME/.termux/boot/vbot" <<EOF
#!$PREFIX/bin/sh
termux-wake-lock
cd "$ROOT" && scripts/termux-service.sh start >> "\$HOME/.termux/boot/vbot.log" 2>&1
EOF
    chmod +x "$HOME/.termux/boot/vbot"
    say "Boot hook installed at ~/.termux/boot/vbot (it runs when the Termux:Boot app starts)"
fi

say ""
say "Done. Start the bot with one of:"
note "scripts/termux-service.sh start    # background, holds a wake lock, restarts on exit"
note "npm start                          # foreground"
note "scripts/termux-service.sh logs     # the log it writes"
