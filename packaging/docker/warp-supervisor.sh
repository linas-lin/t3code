#!/bin/bash
# Supervisor for one WARP sidecar. The container stays up while WARP itself runs only on demand, so CT Code can start,
# stop and register a VPN without Docker access. CT Code drops a request file into a shared in-memory volume and
# reads back the status file written here.
#
# request (key=value lines, consumed once): id, action=start|stop|register, org, vnet, idle, timeout, token
# status  (key=value lines): updated, state, registered, org, vnet, warp, request_id, result, error
set -u

ENV_NAME="${WARP_ENV:-}"
CONTROL_ROOT="${WARP_CONTROL_DIR:-/ct-vpn-control}"
LOCK_FILE="${WARP_START_LOCK_DIR:-/ct-vpn-lock}/start.lock"
# CT Ops waits for lock + daemon + connect (its own timeout) + margin; keep sidecarControl.ts in step.
LOCK_WAIT=60
DAEMON_WAIT=30
SOCKS_PORT=1080
DATA_DIR=/var/lib/cloudflare-warp
GUARD_INTERVAL=3
DAEMON_FAIL_LIMIT=3
CALLBACK_RE='^com\.cloudflare\.warp://([a-z0-9][a-z0-9-]*)\.cloudflareaccess\.com/auth\?([^[:space:]]*&)?token=[^[:space:]]+$'

case "$ENV_NAME" in
  qa | uat | prod | ba) ;;
  *) echo "[ct-warp] WARP_ENV must be qa, uat, prod or ba" >&2; exit 2 ;;
esac

CONTROL_DIR="$CONTROL_ROOT/$ENV_NAME"
STATE=stopped
ORG=""
VNET=""
WARP=Disconnected
REQUEST_ID=""
RESULT=""
ERROR=""
IDLE=0
CONNECT_TIMEOUT=35
GOST_PID=""
LAST_ACTIVE=0
PREV_PACKETS=""
DAEMON_FAILURES=0
NEXT_GUARD=0

log() { echo "[ct-warp] $ENV_NAME: $*"; }
now() { printf '%(%s)T' -1; }

publish() {
  local registered=false
  [ -f "$DATA_DIR/reg.json" ] && registered=true
  printf 'updated=%s\nstate=%s\nregistered=%s\norg=%s\nvnet=%s\nwarp=%s\nrequest_id=%s\nresult=%s\nerror=%s\n' \
    "$(now)" "$STATE" "$registered" "$ORG" "$VNET" "$WARP" "$REQUEST_ID" "$RESULT" "$ERROR" >"$CONTROL_DIR/.status" &&
    mv -f "$CONTROL_DIR/.status" "$CONTROL_DIR/status"
}

# Every call can take seconds, so each one also refreshes the heartbeat.
warp() { publish; timeout 10 warp-cli --accept-tos "$@" 2>&1; }

# Sleeps one second while keeping the heartbeat fresh during long operations.
tick() { publish; sleep 1; }

fail() { ERROR="$1"; log "failed: $1"; return 1; }

refresh_warp() {
  WARP=Disconnected
  warp status | grep -q '^Status update: Connected' && WARP=Connected
  VNET="$(warp vnet | sed -n 's/^[[:space:]]*Currently selected:[[:space:]]*//p' | head -n 1)"
}

# Lets CT Code reach the SOCKS5 port and routes replies through the private network instead of the tunnel.
# WARP rebuilds its table on reconnect, so the guard loop reapplies this.
allow_socks() {
  nft list table inet cloudflare-warp >/dev/null 2>&1 || return 0
  local chain match verdict
  for chain in input output; do
    match="dport"; verdict="counter accept"
    [ "$chain" = output ] && { match="sport"; verdict="accept"; }
    nft list chain inet cloudflare-warp "$chain" | grep -Fq "ct-vpn-socks-$chain" ||
      nft insert rule inet cloudflare-warp "$chain" tcp "$match" "$SOCKS_PORT" $verdict comment "\"ct-vpn-socks-$chain\"" || return 1
  done
  ip -4 rule show | grep -q "^100:.*sport $SOCKS_PORT lookup main" ||
    ip -4 rule add ipproto tcp sport "$SOCKS_PORT" lookup main pref 100
}

start_daemon() {
  pgrep -x warp-svc >/dev/null && return 0
  mkdir -p /run/dbus
  if ! pgrep -x dbus-daemon >/dev/null; then
    rm -f /run/dbus/pid
    dbus-daemon --config-file=/usr/share/dbus-1/system.conf 9>&- || return 1
  fi
  # Its own logs stay in the data volume; stdout would put IPC traffic into `docker logs`.
  warp-svc --accept-tos >/dev/null 2>&1 9>&- &
  local deadline=$(($(now) + DAEMON_WAIT))
  while [ "$(now)" -lt "$deadline" ]; do
    warp status | grep -q 'Status update:' && return 0
    tick
  done
  return 1
}

stop_warp() {
  local i
  [ -n "$GOST_PID" ] && kill "$GOST_PID" 2>/dev/null && wait "$GOST_PID" 2>/dev/null
  GOST_PID=""
  if pkill -TERM -x warp-svc; then
    for ((i = 0; i < 10; i += 1)); do
      pgrep -x warp-svc >/dev/null || break
      tick
    done
    pkill -KILL -x warp-svc
  fi
  ip -4 rule del pref 100 2>/dev/null
  STATE=stopped; WARP=Disconnected; VNET=""
}

# WARP daemons that connect at the same moment can deadlock on routing, so sidecars of one stack take turns.
lock_start() {
  local deadline=$(($(now) + LOCK_WAIT))
  exec 9>>"$LOCK_FILE" || return 0
  until flock -n 9; do
    [ "$(now)" -ge "$deadline" ] && { log "start lock wait timed out, continuing"; break; }
    tick
  done
}

connect() {
  local want_vnet="$1" deadline connected=false
  if [ -n "$want_vnet" ]; then
    warp vnet "$want_vnet" >/dev/null || return 1
  fi
  warp connect >/dev/null
  deadline=$(($(now) + CONNECT_TIMEOUT))
  while [ "$(now)" -lt "$deadline" ]; do
    refresh_warp
    # Right after switching VNets the old connection may still be reported.
    [ "$WARP" = Connected ] && [ "$VNET" = "${want_vnet:-$VNET}" ] && { connected=true; break; }
    tick
  done
  [ "$connected" = true ] || return 1
  allow_socks || return 1
  if [ -z "$GOST_PID" ] || ! kill -0 "$GOST_PID" 2>/dev/null; then
    gost -L ":$SOCKS_PORT" >/dev/null 2>&1 9>&- &
    GOST_PID=$!
  fi
  LAST_ACTIVE="$(now)"; PREV_PACKETS=""; DAEMON_FAILURES=0
  STATE=running
}

do_start() {
  local org="$1" vnet="$2" reg_out="" status_out=""
  [ -f "$DATA_DIR/reg.json" ] || { fail not_registered; return; }
  if [ "$STATE" = running ] && [ "$ORG" = "$org" ]; then
    refresh_warp
    [ "$WARP" = Connected ] && [ "$VNET" = "${vnet:-$VNET}" ] && kill -0 "$GOST_PID" 2>/dev/null && allow_socks && return
  fi
  [ "$STATE" = running ] || STATE=starting
  lock_start
  start_daemon || { fail daemon_failed; return; }
  reg_out="$(warp registration show 2>&1 || true)"
  if printf '%s\n' "$reg_out" | grep -qiE 'registration missing|not registered|invalid registration'; then
    fail token_rejected
    return
  fi
  ORG="$(printf '%s\n' "$reg_out" | sed -n 's/^Organization:[[:space:]]*//p' | head -n 1)"
  # Also rejects a personal WARP registration, which connects but never reaches the company network.
  [ "$ORG" = "$org" ] || { fail wrong_organization; return; }
  if ! connect "$vnet"; then
    status_out="$(warp status 2>&1 || true)"
    if printf '%s\n' "$status_out" | grep -qiE 'registration missing|invalid registration|token.*expired|re-?authenticate'; then
      fail token_rejected
    else
      fail connect_failed
    fi
  fi
}

do_register() {
  local org="$1" vnet="$2" token="$3"
  STATE=registering
  lock_start
  start_daemon || { fail daemon_failed; return; }
  warp registration delete >/dev/null
  warp registration new "$org" >/dev/null || { fail registration_failed; return; }
  warp registration token "$token" >/dev/null || { fail token_rejected; return; }
  ORG="$org"
  warp tunnel endpoint reset >/dev/null
  connect "$vnet" || fail connect_failed
}

handle_request() {
  local id="" action="" org="" vnet="" idle="" timeout="" token="" key value
  mv -f "$CONTROL_DIR/request" "$CONTROL_DIR/.taken" 2>/dev/null || return 0
  while IFS='=' read -r key value; do
    case "$key" in
      id) id="$value" ;;
      action) action="$value" ;;
      org) org="$value" ;;
      vnet) vnet="$value" ;;
      idle) idle="$value" ;;
      timeout) timeout="$value" ;;
      token) token="$value" ;;
    esac
  done <"$CONTROL_DIR/.taken"
  rm -f "$CONTROL_DIR/.taken"

  [[ "$id" =~ ^[a-zA-Z0-9-]{8,64}$ ]] || { log "ignored a request without a valid id"; return; }
  REQUEST_ID="$id"; RESULT=""; ERROR=""
  log "request: ${action//[^a-z]/}"
  if [ "$action" = stop ]; then
    stop_warp
  elif ! [[ "$org" =~ ^[a-z0-9][a-z0-9-]*$ && "$vnet" =~ ^[a-fA-F0-9-]*$ && "$idle" =~ ^[0-9]{1,6}$ && "$timeout" =~ ^[0-9]{1,3}$ ]]; then
    fail invalid_request
  elif [ "$action" = start ]; then
    IDLE="$idle"; CONNECT_TIMEOUT="$timeout"
    do_start "$org" "$vnet"
  elif [ "$action" = register ] && [[ "$token" =~ $CALLBACK_RE && "${BASH_REMATCH[1]}" = "$org" ]]; then
    IDLE="$idle"; CONNECT_TIMEOUT="$timeout"
    do_register "$org" "$vnet" "$token"
  else
    fail invalid_request
  fi
  exec 9>&-
  if [ -n "$ERROR" ]; then
    # Publish the outcome only once the cleanup is visible too.
    [ "$ERROR" = invalid_request ] || stop_warp
    RESULT=error
  else
    RESULT=ok
  fi
  publish
  log "state: $STATE"
}

# Runs only while WARP is up: keeps SOCKS reachable, exits on a dead daemon (Docker restarts the container), and
# stops WARP once no SOCKS traffic arrived for the idle period.
guard() {
  local packets connections
  if ! warp status | grep -q 'Status update:' || ! kill -0 "$GOST_PID" 2>/dev/null; then
    DAEMON_FAILURES=$((DAEMON_FAILURES + 1))
    if [ "$DAEMON_FAILURES" -ge "$DAEMON_FAIL_LIMIT" ]; then
      log "WARP stopped responding, restarting the container"
      stop_warp; publish
      exit 1
    fi
    return
  fi
  DAEMON_FAILURES=0
  refresh_warp
  allow_socks || log "SOCKS rules not ready, retrying"
  [ "$IDLE" -gt 0 ] || return
  connections="$(ss -tnH state established "( sport = :$SOCKS_PORT )")"
  packets="$(nft list chain inet cloudflare-warp input 2>/dev/null |
    sed -n 's/.*counter packets \([0-9]*\) .*ct-vpn-socks-input.*/\1/p')"
  # The counter disappears while disconnected; only an unreadable one on a live connection counts as in use.
  if [ -n "$connections" ] || { [ "$WARP" = Connected ] && { [ -z "$packets" ] || [ "$packets" != "$PREV_PACKETS" ]; }; }; then
    LAST_ACTIVE="$(now)"
  fi
  PREV_PACKETS="$packets"
  if [ $(($(now) - LAST_ACTIVE)) -ge "$IDLE" ]; then
    log "idle for ${IDLE}s, stopping WARP"
    stop_warp
  fi
}

trap 'rm -f "$CONTROL_DIR/request" "$CONTROL_DIR/.taken"; stop_warp; publish; exit 0' TERM INT

mkdir -p "$CONTROL_DIR" "$(dirname "$LOCK_FILE")"
chown --reference="$CONTROL_ROOT" "$CONTROL_DIR"
chmod 0700 "$CONTROL_DIR"
rm -f "$CONTROL_DIR/request" "$CONTROL_DIR/.taken"
log "ready"

while :; do
  [ -f "$CONTROL_DIR/request" ] && handle_request
  if [ "$STATE" = running ] && [ "$(now)" -ge "$NEXT_GUARD" ]; then
    guard
    NEXT_GUARD=$(($(now) + GUARD_INTERVAL))
  fi
  tick
done
