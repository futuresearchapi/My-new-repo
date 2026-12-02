#!/data/data/com.termux/files/usr/bin/bash
# Keeps vbot running in Termux.
#
#   scripts/termux-service.sh start     background it, hold a wake lock, restart on exit
#   scripts/termux-service.sh stop
#   scripts/termux-service.sh restart
#   scripts/termux-service.sh status
#   scripts/termux-service.sh logs [lines]
#
# Android suspends apps it does not consider busy, which a long-lived bot is not:
# termux-wake-lock is what keeps it alive with the screen off, so it is taken on
# start and released on stop. The supervisor restarts the bot when it exits with
# an error, and stops when it exits cleanly or a stop is asked for.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="$ROOT/data"
PID_FILE="$DATA/vbot.pid"
NODE_PID_FILE="$DATA/vbot.node.pid"
LOG_FILE="$DATA/vbot.log"
STOP_FILE="$DATA/vbot.stop"

say() { printf '%s\n' "$*"; }
pid_of() { [ -f "$1" ] && cat "$1" 2>/dev/null || true; }
alive() { local pid; pid="$(pid_of "$1")"; [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; }

wake_lock() {
    if command -v termux-wake-lock >/dev/null 2>&1; then
        termux-wake-lock >/dev/null 2>&1 || true
        say "wake lock held"
    fi
}

wake_unlock() {
    if command -v termux-wake-unlock >/dev/null 2>&1; then
        termux-wake-unlock >/dev/null 2>&1 || true
    fi
}

# The supervisor itself: node runs in the foreground of this loop so its exit
# status is seen, and a stop request ends the loop after it.
run() {
    mkdir -p "$DATA"
    trap 'touch "$STOP_FILE"' INT TERM
    local code=0
    while [ ! -f "$STOP_FILE" ]; do
        node "$ROOT/src/index.js" &
        local child=$!
        printf '%s\n' "$child" > "$NODE_PID_FILE"
        wait "$child" && code=0 || code=$?
        rm -f "$NODE_PID_FILE"
        if [ -f "$STOP_FILE" ] || [ "$code" -eq 0 ]; then
            break
        fi
        printf '%s vbot exited (%s), restarting in 5 seconds\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$code" >> "$LOG_FILE"
        sleep 5 &
        wait $! || true
    done
    rm -f "$PID_FILE" "$NODE_PID_FILE"
}

start() {
    mkdir -p "$DATA"
    if alive "$PID_FILE"; then
        say "vbot is already running (pid $(pid_of "$PID_FILE"))"
        return 0
    fi
    rm -f "$STOP_FILE"
    wake_lock
    nohup bash "$0" run >> "$LOG_FILE" 2>&1 &
    printf '%s\n' "$!" > "$PID_FILE"
    sleep 2
    if alive "$PID_FILE"; then
        say "vbot started (pid $(pid_of "$PID_FILE")); log: $LOG_FILE"
        return 0
    fi
    say "vbot did not stay up; the end of $LOG_FILE:"
    tail -n 20 "$LOG_FILE" || true
    return 1
}

stop() {
    local sup node waited=0
    sup="$(pid_of "$PID_FILE")"
    node="$(pid_of "$NODE_PID_FILE")"
    if [ -z "$sup" ] && [ -z "$node" ]; then
        say "vbot is not running"
        wake_unlock
        return 0
    fi
    touch "$STOP_FILE"
    [ -n "$node" ] && kill -TERM "$node" 2>/dev/null || true
    [ -n "$sup" ] && kill -TERM "$sup" 2>/dev/null || true
    while [ "$waited" -lt 20 ]; do
        if ! alive "$PID_FILE" && ! alive "$NODE_PID_FILE"; then
            break
        fi
        sleep 0.5
        waited=$((waited + 1))
    done
    [ -n "$node" ] && kill -KILL "$node" 2>/dev/null || true
    [ -n "$sup" ] && kill -KILL "$sup" 2>/dev/null || true
    rm -f "$PID_FILE" "$NODE_PID_FILE"
    wake_unlock
    say "vbot stopped"
}

status() {
    if alive "$PID_FILE"; then
        say "vbot is running (supervisor pid $(pid_of "$PID_FILE"), bot pid $(pid_of "$NODE_PID_FILE"))"
        return 0
    fi
    say "vbot is not running"
    return 1
}

case "${1:-start}" in
    start) start ;;
    stop) stop ;;
    restart) stop; start ;;
    status) status ;;
    logs) tail -n "${2:-100}" "$LOG_FILE" ;;
    run) run ;;
    *)
        say "usage: $0 {start|stop|restart|status|logs [lines]}"
        exit 2
        ;;
esac
