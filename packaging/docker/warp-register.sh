#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE_COMPOSE="${SCRIPT_DIR}/docker-compose.yml"
WARP_COMPOSE="${SCRIPT_DIR}/docker-compose.warp.yml"
TOKEN_HELPER="${SCRIPT_DIR}/warp-token.mjs"

PROJECT=""
ENV_NAME=""
ORG=""
VNET_ID=""
TOKEN_FILE=""
AUTO_TOKEN_DIR=""
STATUS_ONLY=false
AUTO_CONFIRM=false
USE_BROWSER=false
COPY_TOKEN_ONLY=false
NO_CACHE=false

cleanup_auto_token() {
  if [ -n "${AUTO_TOKEN_DIR:-}" ]; then
    rm -rf "${AUTO_TOKEN_DIR}" 2>/dev/null || true
  fi
}
trap cleanup_auto_token EXIT

die() {
  echo "Error: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  ./packaging/docker/warp-register.sh --project <name> --env <qa|uat|prod|ba> --org <cf-org> [--vnet <vnet-id>] [--browser] [--no-cache] [--token-file <path>] [--yes]
  ./packaging/docker/warp-register.sh --org <cf-org> --copy-token [--no-cache]
  ./packaging/docker/warp-register.sh --project <name> --status [--env <qa|uat|prod|ba>]

Helper for registering or inspecting per-stack WARP sidecar containers
deployed with docker-compose.yml + docker-compose.warp.yml.

Options:
  -p, --project <name>     Docker Compose project name (e.g. ct-alice). Required unless --copy-token is used.
  -e, --env <env>          Target environment: qa, uat, prod, or ba.
      --org <cf-org>       Cloudflare Zero Trust organization name (subdomain before .cloudflareaccess.com).
      --vnet <vnet-id>     Optional Cloudflare WARP Virtual Network UUID to select after registration.
      --browser            Open a local Chrome/Chromium window (or reuse cached Access session) to capture the
                           callback URL automatically and feed it straight into the WARP sidecar.
      --copy-token         Open a local Chrome/Chromium window (or reuse cached Access session), capture the
                           callback URL automatically, and copy it to the system clipboard (ideal for remote Linux).
      --no-cache           Ignore cached Cloudflare Access cookie when using --browser or --copy-token.
      --token-file <path>  Optional file (0600 recommended) containing the com.cloudflare.warp:// callback URL.
                           If omitted (and without --browser), prompts interactively without echoing input.
      --status             Show container status, WARP connection state, VNet, and ct-code SOCKS5 reachability.
  -y, --yes                Skip confirmation before replacing an existing registration.
  -h, --help               Show this help.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -p|--project)
      [ "$#" -ge 2 ] || die "$1 requires a value"
      PROJECT="$2"
      shift 2
      ;;
    -e|--env)
      [ "$#" -ge 2 ] || die "$1 requires a value"
      ENV_NAME="$2"
      shift 2
      ;;
    --org)
      [ "$#" -ge 2 ] || die "$1 requires a value"
      ORG="$2"
      shift 2
      ;;
    --vnet)
      [ "$#" -ge 2 ] || die "$1 requires a value"
      VNET_ID="$2"
      shift 2
      ;;
    --token-file)
      [ "$#" -ge 2 ] || die "$1 requires a value"
      TOKEN_FILE="$2"
      shift 2
      ;;
    --browser)
      USE_BROWSER=true
      shift
      ;;
    --copy-token)
      COPY_TOKEN_ONLY=true
      shift
      ;;
    --no-cache)
      NO_CACHE=true
      shift
      ;;
    --status)
      STATUS_ONLY=true
      shift
      ;;
    -y|--yes)
      AUTO_CONFIRM=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

if [ "${COPY_TOKEN_ONLY}" = true ]; then
  if [ -n "${PROJECT}" ] || [ -n "${ENV_NAME}" ] || [ -n "${VNET_ID}" ] || [ "${USE_BROWSER}" = true ] || [ -n "${TOKEN_FILE}" ] || [ "${STATUS_ONLY}" = true ] || [ "${AUTO_CONFIRM}" = true ]; then
    die "--copy-token cannot be combined with --project, --env, --vnet, --browser, --token-file, --status, or --yes"
  fi
  [ -n "${ORG}" ] || die "--org is required with --copy-token"
  [[ "${ORG}" =~ ^[A-Za-z0-9][A-Za-z0-9-]*$ ]] || die "Invalid --org '${ORG}'"
  ORG="$(printf '%s' "${ORG}" | tr '[:upper:]' '[:lower:]')"
  command -v node >/dev/null 2>&1 || die "Node.js 22+ is required for --copy-token"
  [ -f "${TOKEN_HELPER}" ] || die "Missing helper script: ${TOKEN_HELPER}"
  HELPER_ARGS=(--org "${ORG}" --copy)
  if [ "${NO_CACHE}" = true ]; then
    HELPER_ARGS+=(--no-cache)
  fi
  exec node "${TOKEN_HELPER}" "${HELPER_ARGS[@]}"
fi

[ -n "${PROJECT}" ] || die "--project is required (e.g. --project ct-alice)"
[[ "${PROJECT}" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "Invalid --project '${PROJECT}' (expected lowercase letters, digits, '-' or '_')"

command -v docker >/dev/null 2>&1 || die "docker CLI is required"

compose() {
  docker compose -p "${PROJECT}" -f "${BASE_COMPOSE}" -f "${WARP_COMPOSE}" "$@"
}

local_port_for_env() {
  case "$1" in
    qa) echo "1081" ;;
    uat) echo "1082" ;;
    prod) echo "1083" ;;
    ba) echo "1084" ;;
    *) die "Unsupported env: $1 (expected qa, uat, prod, or ba)" ;;
  esac
}

check_env_status() {
  local env="$1"
  local service="warp-${env}"
  local local_port
  local_port="$(local_port_for_env "${env}")"

  local cid
  cid="$(compose --profile "${service}" ps -a -q "${service}" 2>/dev/null | head -n 1 || true)"
  if [ -z "${cid}" ]; then
    printf '%-10s not created\n' "${service}"
    return 0
  fi

  local state health warp_status warp_org selected_vnet proxy_check
  state="$(docker inspect --format '{{.State.Status}}' "${cid}" 2>/dev/null || echo unknown)"
  health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}' "${cid}" 2>/dev/null || echo n/a)"

  if [ "${state}" != "running" ]; then
    printf '%-10s state=%-10s health=%-10s\n' "${service}" "${state}" "${health}"
    return 0
  fi

  local status_out vnet_out org_out
  status_out="$(docker exec "${cid}" warp-cli --accept-tos status 2>&1 || true)"
  warp_status="$(printf '%s\n' "${status_out}" | sed -n 's/^Status update: //p' | head -n 1)"
  org_out="$(docker exec "${cid}" warp-cli --accept-tos registration organization 2>/dev/null || true)"
  warp_org="$(printf '%s\n' "${org_out}" | sed -n '/[^[:space:]]/p' | head -n 1 | tr -d '\r')"
  vnet_out="$(docker exec "${cid}" warp-cli --accept-tos vnet 2>/dev/null || true)"
  selected_vnet="$(printf '%s\n' "${vnet_out}" | sed -n 's/^[[:space:]]*Currently selected:[[:space:]]*//p' | head -n 1)"

  proxy_check="ct-code-stopped"
  local ct_cid
  ct_cid="$(compose ps -a -q ct-code 2>/dev/null | head -n 1 || true)"
  if [ -n "${ct_cid}" ] && [ "$(docker inspect --format '{{.State.Status}}' "${ct_cid}" 2>/dev/null || true)" = "running" ]; then
    if docker exec "${ct_cid}" curl --proxy "socks5h://127.0.0.1:${local_port}" --noproxy "" --connect-timeout 5 --max-time 12 -fsS -o /dev/null https://www.gstatic.com/generate_204 2>/dev/null; then
      proxy_check="socks5:${local_port}=ok"
    else
      proxy_check="socks5:${local_port}=failed"
    fi
  fi

  printf '%-10s state=%-8s health=%-9s warp=%-14s org=%-18s vnet=%-36s %s\n' \
    "${service}" "${state}" "${health}" "${warp_status:-unknown}" "${warp_org:-consumer}" "${selected_vnet:-none}" "${proxy_check}"
}

if [ "${STATUS_ONLY}" = true ]; then
  if [ "${USE_BROWSER}" = true ] || [ -n "${TOKEN_FILE}" ] || [ "${NO_CACHE}" = true ] || [ -n "${ORG}" ] || [ -n "${VNET_ID}" ]; then
    die "--status cannot be combined with registration options (--org, --vnet, --browser, --token-file, --no-cache)"
  fi
  if [ -n "${ENV_NAME}" ]; then
    local_port_for_env "${ENV_NAME}" >/dev/null
    check_env_status "${ENV_NAME}"
  else
    for env in qa uat prod ba; do
      check_env_status "${env}"
    done
  fi
  exit 0
fi

[ -n "${ENV_NAME}" ] || die "--env is required (qa, uat, prod, or ba)"
LOCAL_PORT="$(local_port_for_env "${ENV_NAME}")"
SERVICE="warp-${ENV_NAME}"

[ -n "${ORG}" ] || die "--org is required (Cloudflare Zero Trust organization subdomain)"
[[ "${ORG}" =~ ^[A-Za-z0-9][A-Za-z0-9-]*$ ]] || die "Invalid --org '${ORG}'"
ORG="$(printf '%s' "${ORG}" | tr '[:upper:]' '[:lower:]')"
if [ -n "${VNET_ID}" ] && [[ ! "${VNET_ID}" =~ ^[A-Za-z0-9-]+$ ]]; then
  die "Invalid --vnet '${VNET_ID}'"
fi

if [ "${USE_BROWSER}" = true ] && [ -n "${TOKEN_FILE}" ]; then
  die "--browser and --token-file cannot be used together"
fi
if [ "${NO_CACHE}" = true ] && [ "${USE_BROWSER}" != true ]; then
  die "--no-cache requires --browser or --copy-token"
fi
if [ "${USE_BROWSER}" = true ]; then
  command -v node >/dev/null 2>&1 || die "Node.js 22+ is required for --browser"
  [ -f "${TOKEN_HELPER}" ] || die "Missing helper script: ${TOKEN_HELPER}"
fi

if [ "${AUTO_CONFIRM}" != true ]; then
  echo "This will replace the WARP registration for project '${PROJECT}', service '${SERVICE}'."
  read -r -p "Continue? [y/N] " REPLY || die "Cancelled"
  [[ "${REPLY}" == "y" || "${REPLY}" == "Y" ]] || die "Cancelled"
fi

echo "Starting ${SERVICE} in project ${PROJECT}..."
compose --profile "${SERVICE}" up -d --no-deps "${SERVICE}"

CID="$(compose --profile "${SERVICE}" ps -a -q "${SERVICE}" 2>/dev/null | head -n 1 || true)"
[ -n "${CID}" ] || die "Failed to locate container for ${SERVICE}"

echo "Waiting for WARP daemon and SOCKS5 port 1080 inside ${SERVICE}..."
DAEMON_READY=false
for ((ATTEMPT = 1; ATTEMPT <= 75; ATTEMPT += 1)); do
  if [ "$(docker inspect --format '{{.State.Status}}' "${CID}" 2>/dev/null || true)" != "running" ]; then
    die "${SERVICE} stopped before WARP daemon became ready"
  fi
  if docker exec "${CID}" warp-cli --accept-tos status >/dev/null 2>&1; then
    LISTENERS="$(docker exec "${CID}" ss -H -ltn 'sport = :1080' 2>/dev/null || true)"
    if [ -n "${LISTENERS}" ]; then
      DAEMON_READY=true
      break
    fi
  fi
  sleep 2
done
[ "${DAEMON_READY}" = true ] || die "Timed out waiting for WARP daemon and port 1080 in ${SERVICE}"

TOKEN_CALLBACK_URL=""
if [ "${USE_BROWSER}" = true ]; then
  OLD_UMASK="$(umask)"
  umask 077
  AUTO_TOKEN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ct-warp-token.XXXXXX")"
  chmod 0700 "${AUTO_TOKEN_DIR}"
  umask "${OLD_UMASK}"
  AUTO_TOKEN_FILE="${AUTO_TOKEN_DIR}/token"
  HELPER_ARGS=(--org "${ORG}" --out-file "${AUTO_TOKEN_FILE}")
  if [ "${NO_CACHE}" = true ]; then
    HELPER_ARGS+=(--no-cache)
  fi
  node "${TOKEN_HELPER}" "${HELPER_ARGS[@]}" || die "Browser token capture failed"
  TOKEN_CALLBACK_URL="$(tr -d '\r\n' < "${AUTO_TOKEN_FILE}")"
  rm -rf "${AUTO_TOKEN_DIR}"
  AUTO_TOKEN_DIR=""
elif [ -n "${TOKEN_FILE}" ]; then
  [ -r "${TOKEN_FILE}" ] || die "Cannot read --token-file: ${TOKEN_FILE}"
  TOKEN_CALLBACK_URL="$(tr -d '\r\n' < "${TOKEN_FILE}")"
else
  echo ""
  echo "Open this URL in your browser and finish Cloudflare Zero Trust login:"
  echo "  https://${ORG}.cloudflareaccess.com/warp"
  echo ""
  echo "Tip: On a desktop machine (e.g. your Mac), run:"
  echo "  ./packaging/docker/warp-register.sh --org ${ORG} --copy-token"
  echo "to sign in with Chrome and copy the callback URL straight to your clipboard."
  read -r -s -p "Callback URL (input hidden): " TOKEN_CALLBACK_URL || die "Cancelled"
  echo ""
fi

# Strip surrounding whitespace / CR / LF before validating.
TOKEN_CALLBACK_URL="$(printf '%s' "${TOKEN_CALLBACK_URL}" | tr -d '\r\n' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"

# Validate before deleting any existing registration.
EXPECTED_PREFIX="com.cloudflare.warp://${ORG}.cloudflareaccess.com/auth?"
case "${TOKEN_CALLBACK_URL}" in
  "${EXPECTED_PREFIX}"*token=?*)
    case "${TOKEN_CALLBACK_URL}" in
      *"?token="*|*"&token="*) ;;
      *)
        unset TOKEN_CALLBACK_URL
        die "Invalid callback URL. Expected a non-empty 'token=' query parameter."
        ;;
    esac
    ;;
  *)
    unset TOKEN_CALLBACK_URL
    die "Invalid callback URL. Expected prefix '${EXPECTED_PREFIX}' with a non-empty 'token=' query parameter."
    ;;
esac

echo "Applying WARP registration to ${SERVICE}..."
docker exec "${CID}" warp-cli --accept-tos registration delete >/dev/null 2>&1 || true
docker exec "${CID}" warp-cli --accept-tos registration new "${ORG}" >/dev/null 2>&1 || {
  unset TOKEN_CALLBACK_URL
  die "warp-cli registration new failed"
}
# Pass the token URL via stdin so it never appears in host docker CLI argv or Docker exec API Cmd payloads.
if ! printf '%s\n' "${TOKEN_CALLBACK_URL}" | docker exec -i "${CID}" \
  sh -c 'IFS= read -r url && exec warp-cli --accept-tos registration token "$url"' >/dev/null 2>&1; then
  unset TOKEN_CALLBACK_URL
  die "WARP registration token was rejected (tokens expire quickly; retry the browser login)"
fi
unset TOKEN_CALLBACK_URL

if [ -n "${VNET_ID}" ]; then
  docker exec "${CID}" warp-cli --accept-tos vnet "${VNET_ID}" >/dev/null
fi
docker exec -u 0 "${CID}" warp-cli --accept-tos tunnel endpoint reset >/dev/null 2>&1 || true
docker exec "${CID}" warp-cli --accept-tos connect >/dev/null

echo "Waiting for WARP connection..."
CONNECTED=false
LAST_STATUS=""
for ((ATTEMPT = 1; ATTEMPT <= 60; ATTEMPT += 1)); do
  LAST_STATUS="$(docker exec "${CID}" warp-cli --accept-tos status 2>&1 || true)"
  if grep -q 'Status update: Connected' <<<"${LAST_STATUS}"; then
    CONNECTED=true
    break
  fi
  sleep 2
done
if [ "${CONNECTED}" != true ]; then
  printf '%s\n' "${LAST_STATUS}" >&2
  die "Timed out waiting for WARP connection in ${SERVICE}"
fi

VNET_OUTPUT="$(docker exec "${CID}" warp-cli --accept-tos vnet 2>/dev/null || true)"
SELECTED_VNET="$(
  printf '%s\n' "${VNET_OUTPUT}" |
    sed -n 's/^[[:space:]]*Currently selected:[[:space:]]*//p' |
    head -n 1
)"
if [ -n "${VNET_ID}" ] && [ "${SELECTED_VNET}" != "${VNET_ID}" ]; then
  die "Unexpected VNet selected in ${SERVICE}: ${SELECTED_VNET:-none} (expected ${VNET_ID})"
fi

HEALTH="n/a"
for ((ATTEMPT = 1; ATTEMPT <= 30; ATTEMPT += 1)); do
  HEALTH="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}' "${CID}" 2>/dev/null || echo n/a)"
  [ "${HEALTH}" = "healthy" ] && break
  sleep 2
done

CT_CID="$(compose ps -a -q ct-code 2>/dev/null | head -n 1 || true)"
PROXY_RESULT="skipped (ct-code container not running)"
if [ -n "${CT_CID}" ] && [ "$(docker inspect --format '{{.State.Status}}' "${CT_CID}" 2>/dev/null || true)" = "running" ]; then
  # Retry across warp-start.sh's 10s allow_socks guard interval after reconnect rebuilds nftables.
  PROXY_OK=false
  LAST_PROXY_RESULT=""
  for ((ATTEMPT = 1; ATTEMPT <= 6; ATTEMPT += 1)); do
    LAST_PROXY_RESULT="$(
      docker exec "${CT_CID}" curl \
        --proxy "socks5h://127.0.0.1:${LOCAL_PORT}" \
        --noproxy "" \
        --connect-timeout 5 \
        --max-time 12 \
        -sS -o /dev/null \
        -w 'http=%{http_code} total=%{time_total}s' \
        https://www.gstatic.com/generate_204 2>/dev/null || true
    )"
    case "${LAST_PROXY_RESULT}" in
      http=204\ *)
        PROXY_RESULT="${LAST_PROXY_RESULT}"
        PROXY_OK=true
        break
        ;;
    esac
    sleep 3
  done
  if [ "${PROXY_OK}" != true ]; then
    die "SOCKS5 verification through ct-code 127.0.0.1:${LOCAL_PORT} failed (last result: ${LAST_PROXY_RESULT:-error})"
  fi
fi

echo "WARP sidecar registration completed."
echo "  Project:  ${PROJECT}"
echo "  Service:  ${SERVICE}"
echo "  VNet:     ${SELECTED_VNET:-default}"
echo "  Health:   ${HEALTH}"
echo "  SOCKS5:   ct-code 127.0.0.1:${LOCAL_PORT} -> ${SERVICE}:1080 (${PROXY_RESULT})"
