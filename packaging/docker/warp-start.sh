#!/bin/sh
# Shared entrypoint for WARP sidecar containers.
# Serializes initial WARP daemon startup with a per-stack flock to prevent
# concurrent routing/watchdog deadlocks, keeps nftables/policy routing open for
# SOCKS traffic from sibling containers on the private Docker network, monitors
# warp-svc liveness so dead daemons trigger container restart, and optionally
# stops idle containers when WARP_IDLE_TIMEOUT > 0.
LOCK_DIR="${WARP_START_LOCK_DIR:-/ct-vpn-lock}"
LOCK_WAIT="${WARP_START_LOCK_WAIT:-180}"
ENTRYPOINT="${WARP_START_ENTRYPOINT:-/entrypoint.sh}"
SOCKS_PORT="${WARP_SOCKS_PORT:-1080}"
SOCKS_CHECK_INTERVAL="${WARP_SOCKS_CHECK_INTERVAL:-10}"
DAEMON_FAIL_LIMIT="${WARP_DAEMON_CHECK_FAILURES:-3}"
DAEMON_START_GRACE="${WARP_DAEMON_START_GRACE:-60}"
DAEMON_CHECK_TIMEOUT="${WARP_DAEMON_CHECK_TIMEOUT:-5}"
IDLE_TIMEOUT="${WARP_IDLE_TIMEOUT:-0}"

validate_uint_range() {
  name=$1
  value=$2
  min=$3
  max=$4
  case "$value" in
    '') echo "[ct-warp] invalid $name: expected $min-$max" >&2; exit 2 ;;
    0)
      if [ "$min" -gt 0 ]; then
        echo "[ct-warp] invalid $name: expected $min-$max" >&2; exit 2
      fi
      ;;
    0*|*[!0-9]*)
      echo "[ct-warp] invalid $name: expected $min-$max" >&2; exit 2
      ;;
  esac
  if [ "${#value}" -gt "${#max}" ] || [ "$value" -lt "$min" ] || [ "$value" -gt "$max" ]; then
    echo "[ct-warp] invalid $name: expected $min-$max" >&2; exit 2
  fi
}

validate_uint_range WARP_START_LOCK_WAIT "$LOCK_WAIT" 1 3600
validate_uint_range WARP_SOCKS_PORT "$SOCKS_PORT" 1 65535
validate_uint_range WARP_SOCKS_CHECK_INTERVAL "$SOCKS_CHECK_INTERVAL" 1 86400
validate_uint_range WARP_DAEMON_CHECK_FAILURES "$DAEMON_FAIL_LIMIT" 1 60
validate_uint_range WARP_DAEMON_START_GRACE "$DAEMON_START_GRACE" 0 600
validate_uint_range WARP_DAEMON_CHECK_TIMEOUT "$DAEMON_CHECK_TIMEOUT" 1 60
validate_uint_range WARP_IDLE_TIMEOUT "$IDLE_TIMEOUT" 0 604800

# Allow sibling containers on the private Docker network to reach the local
# SOCKS5 listener and route replies back through the main routing table instead
# of into the WARP tunnel.
allow_socks() {
  sudo nft list table inet cloudflare-warp >/dev/null 2>&1 || return 0
  for chain in input output; do
    comment="ct-vpn-socks-$chain-$SOCKS_PORT"
    rules=$(sudo nft list chain inet cloudflare-warp "$chain") || return 1
    if [ "$chain" = input ]; then
      rule=$(printf '%s\n' "$rules" | grep -F "comment \"$comment\"")
      case "$rule" in
        *" counter "*) continue ;;
        "")
          sudo nft insert rule inet cloudflare-warp input tcp dport "$SOCKS_PORT" counter accept comment "\"$comment\"" || return 1
          ;;
        *)
          rules=$(sudo nft -a list chain inet cloudflare-warp input) || return 1
          handle=$(printf '%s\n' "$rules" | grep -F "comment \"$comment\"" | sed -n 's/.*# handle \([0-9][0-9]*\)$/\1/p')
          [ -n "$handle" ] || return 1
          sudo nft replace rule inet cloudflare-warp input handle "$handle" tcp dport "$SOCKS_PORT" counter accept comment "\"$comment\"" || return 1
          ;;
      esac
    else
      if printf '%s\n' "$rules" | grep -Fq "comment \"$comment\""; then continue; fi
      sudo nft insert rule inet cloudflare-warp output tcp sport "$SOCKS_PORT" accept comment "\"$comment\"" || return 1
    fi
    echo "[ct-warp] allowed SOCKS port $SOCKS_PORT in WARP $chain chain"
  done
  rules=$(ip -4 rule show) || return 1
  if ! printf '%s\n' "$rules" | grep -Eq "^100:[[:space:]]+from all ipproto tcp sport $SOCKS_PORT lookup main[[:space:]]*$"; then
    sudo ip -4 rule add ipproto tcp sport "$SOCKS_PORT" lookup main pref 100 || return 1
    echo "[ct-warp] routed SOCKS port $SOCKS_PORT replies through main table"
  fi
}

check_socks_idle() {
  now=$(date +%s)
  if ! connections=$(ss -tnH state established "( sport = :$SOCKS_PORT )") ||
     ! rules=$(sudo nft list chain inet cloudflare-warp input); then
    last_active_ts=$now
    return
  fi
  packets=$(printf '%s\n' "$rules" | grep -F "comment \"ct-vpn-socks-input-$SOCKS_PORT\"" |
    sed -n 's/.* counter packets \([0-9][0-9]*\) bytes .*/\1/p')
  if [ -z "$packets" ] || [ -n "$connections" ]; then
    last_active_ts=$now
  elif [ -n "$prev_packets" ] &&
       { [ "$packets" -gt "$prev_packets" ] ||
         { [ "$packets" -lt "$prev_packets" ] && [ "$packets" -gt 0 ]; }; }; then
    last_active_ts=$now
  fi
  if [ -n "$packets" ]; then prev_packets=$packets; fi

  if [ $((now - last_active_ts)) -ge "$IDLE_TIMEOUT" ]; then
    echo "[ct-warp] idle for ${IDLE_TIMEOUT}s (no SOCKS traffic), stopping container cleanly"
    kill -USR2 "$PARENT_PID" 2>/dev/null || true
    exit 0
  fi
}

warp_daemon_alive() {
  if command -v timeout >/dev/null 2>&1; then
    status_out=$(timeout "$DAEMON_CHECK_TIMEOUT" warp-cli --accept-tos status 2>&1)
  else
    status_out=$(warp-cli --accept-tos status 2>&1)
  fi
  status_rc=$?
  case "$status_out" in
    *"Unable to connect to the CloudflareWARP daemon"*) return 1 ;;
  esac
  [ "$status_rc" -eq 0 ] && return 0
  case "$status_out" in
    *"Status update:"*) return 0 ;;
  esac
  return 1
}

PARENT_PID=$$
ENTRYPOINT_PID=""
GUARD_PID=""
LOCK_WATCHER_PID=""
RESTART_TRIGGERED=0
IDLE_EXIT_TRIGGERED=0
STOP_SIGNAL=""

cleanup_children() {
  if [ -n "$ENTRYPOINT_PID" ]; then
    kill -TERM "$ENTRYPOINT_PID" 2>/dev/null || true
    if command -v pkill >/dev/null 2>&1; then
      pkill -TERM -P "$ENTRYPOINT_PID" 2>/dev/null || true
    fi
  fi
  for pid in "$GUARD_PID" "$LOCK_WATCHER_PID"; do
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null || true
      if command -v pkill >/dev/null 2>&1; then
        pkill -TERM -P "$pid" 2>/dev/null || true
      fi
    fi
  done
}

on_daemon_failure() {
  RESTART_TRIGGERED=1
  cleanup_children
}

on_idle_exit() {
  IDLE_EXIT_TRIGGERED=1
  cleanup_children
}

on_stop_signal() {
  STOP_SIGNAL="$1"
  cleanup_children
}

trap 'on_daemon_failure' USR1
trap 'on_idle_exit' USR2
trap 'on_stop_signal TERM' TERM
trap 'on_stop_signal INT' INT

sudo mkdir -p "$LOCK_DIR"
sudo chmod 1777 "$LOCK_DIR"
exec 9>>"$LOCK_DIR/start.lock"
echo "[ct-warp] waiting for start lock"
if flock -w "$LOCK_WAIT" 9; then
  echo "[ct-warp] start lock acquired"
else
  echo "[ct-warp] start lock wait timed out after ${LOCK_WAIT}s, starting anyway"
fi

if [ -n "$STOP_SIGNAL" ]; then
  exec 9>&-
  if [ "$STOP_SIGNAL" = "INT" ]; then exit 130; fi
  exit 143
fi

(
  deadline=$(($(date +%s) + LOCK_WAIT))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if warp-cli --accept-tos status 9>&- 2>/dev/null | grep -q 'Connected'; then
      echo "[ct-warp] connected, releasing start lock"
      break
    fi
    sleep 2 9>&-
  done
  flock -u 9
) &
LOCK_WATCHER_PID=$!

exec 9>&-

"$ENTRYPOINT" &
ENTRYPOINT_PID=$!
START_TIME=$(date +%s)

(
  daemon_seen=0
  daemon_failures=0
  last_active_ts=$START_TIME
  prev_packets=""
  while :; do
    allow_socks || echo "[ct-warp] SOCKS rules not ready; retrying" >&2
    if warp_daemon_alive; then
      daemon_seen=1
      daemon_failures=0
    else
      now=$(date +%s)
      if [ "$daemon_seen" -eq 1 ] || [ $((now - START_TIME)) -ge "$DAEMON_START_GRACE" ]; then
        daemon_failures=$((daemon_failures + 1))
        echo "[ct-warp] WARP daemon unreachable ($daemon_failures/$DAEMON_FAIL_LIMIT)" >&2
        if [ "$daemon_failures" -ge "$DAEMON_FAIL_LIMIT" ]; then
          echo "[ct-warp] WARP daemon exited or hung; stopping container for restart" >&2
          kill -USR1 "$PARENT_PID" 2>/dev/null || true
          exit 1
        fi
      fi
    fi
    if [ "$IDLE_TIMEOUT" -gt 0 ]; then check_socks_idle; fi
    sleep "$SOCKS_CHECK_INTERVAL" || exit 1
  done
) &
GUARD_PID=$!

ENTRYPOINT_RC=0
if [ "$RESTART_TRIGGERED" -eq 0 ] && [ "$IDLE_EXIT_TRIGGERED" -eq 0 ] && [ -z "$STOP_SIGNAL" ]; then
  wait "$ENTRYPOINT_PID" || ENTRYPOINT_RC=$?
fi

if [ "$RESTART_TRIGGERED" -eq 1 ]; then
  cleanup_children
  exit 1
fi
if [ -n "$STOP_SIGNAL" ]; then
  cleanup_children
  if [ "$STOP_SIGNAL" = "INT" ]; then
    exit 130
  fi
  exit 143
fi

cleanup_children
if [ "$IDLE_EXIT_TRIGGERED" -eq 1 ]; then exit 0; fi
exit "$ENTRYPOINT_RC"
