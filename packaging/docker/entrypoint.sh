#!/usr/bin/env bash
set -euo pipefail

export T3CODE_HOME="${T3CODE_HOME:-/data/t3code}"
export T3CODE_HOST="${T3CODE_HOST:-0.0.0.0}"
export T3CODE_PORT="${T3CODE_PORT:-3773}"
export T3CODE_NO_BROWSER="${T3CODE_NO_BROWSER:-true}"
export SHELL="${SHELL:-/bin/bash}"

check_writable_dir() {
  local dir="$1"
  if [ -e "${dir}" ] && [ ! -w "${dir}" ]; then
    echo "Error: ${dir} is not writable by uid=$(id -u) gid=$(id -g)." >&2
    echo "If using a host bind mount, fix directory ownership or rebuild with --build-arg CT_UID/CT_GID." >&2
    exit 1
  fi
}

check_writable_dir "${T3CODE_HOME}"
check_writable_dir "${HOME}"

mkdir -p -m 0700 \
  "${T3CODE_HOME}" \
  "${HOME}/.config/gh" \
  "${HOME}/.gemini" \
  "${HOME}/.codex" \
  "${HOME}/.claude" \
  "${HOME}/.copilot" \
  "${HOME}/.azure" \
  "${HOME}/.kube"

validate_port() {
  local value="$1"
  [[ "${value}" =~ ^[1-9][0-9]*$ ]] && [ "${#value}" -le 5 ] && [ "${value}" -ge 1 ] && [ "${value}" -le 65535 ]
}

start_socks_forwards() {
  local spec="${CT_SOCKS_FORWARDS:-}"
  if [ -z "${spec}" ]; then
    return 0
  fi
  if ! command -v socat >/dev/null 2>&1; then
    echo "Error: CT_SOCKS_FORWARDS is set, but socat is not installed." >&2
    exit 1
  fi

  local entry local_port target target_host target_port
  local seen_ports=" "
  local -a raw_entries=()
  local -a pids=()
  local -a err_files=()

  # Split without filename glob expansion.
  IFS=$', \t\r\n' read -r -a raw_entries <<< "${spec}"

  for entry in "${raw_entries[@]}"; do
    [ -n "${entry}" ] || continue
    if [[ "${entry}" != *=*:* ]]; then
      echo "Error: invalid CT_SOCKS_FORWARDS entry '${entry}'. Expected local_port=target_host:target_port." >&2
      exit 1
    fi

    local_port="${entry%%=*}"
    target="${entry#*=}"
    target_host="${target%:*}"
    target_port="${target##*:}"

    if ! validate_port "${local_port}" || ! validate_port "${target_port}"; then
      echo "Error: invalid port in CT_SOCKS_FORWARDS entry '${entry}' (expected 1-65535)." >&2
      exit 1
    fi
    if [[ ! "${target_host}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
      echo "Error: invalid target host '${target_host}' in CT_SOCKS_FORWARDS entry '${entry}'." >&2
      exit 1
    fi
    if [[ "${seen_ports}" == *" ${local_port} "* ]]; then
      echo "Error: duplicate local port ${local_port} in CT_SOCKS_FORWARDS." >&2
      exit 1
    fi
    seen_ports+="${local_port} "

    local err_file
    err_file="$(mktemp "/tmp/ct-socat-${local_port}.XXXXXX")"
    socat \
      "TCP-LISTEN:${local_port},bind=127.0.0.1,reuseaddr,fork" \
      "TCP:${target_host}:${target_port}" \
      </dev/null >/dev/null 2>"${err_file}" &
    pids+=("$!")
    err_files+=("${err_file}")
    echo "[ct-code] forwarding 127.0.0.1:${local_port} -> ${target_host}:${target_port}" >&2
  done

  if [ "${#pids[@]}" -eq 0 ]; then
    return 0
  fi

  # Catch immediate bind/permission errors before exec'ing t3.
  sleep 0.2
  local idx pid err_file failed=0
  for idx in "${!pids[@]}"; do
    pid="${pids[${idx}]}"
    err_file="${err_files[${idx}]}"
    if ! kill -0 "${pid}" 2>/dev/null; then
      echo "Error: socat forwarder failed to start:" >&2
      cat "${err_file}" >&2 || true
      failed=1
    fi
    rm -f "${err_file}"
  done
  if [ "${failed}" -ne 0 ]; then
    exit 1
  fi
}

if [ "$#" -eq 0 ]; then
  set -- serve
fi

case "$1" in
  serve|start|up)
    start_socks_forwards
    exec /usr/local/bin/t3 "$@"
    ;;
  pair|status|service|--version|-v|--help|-h)
    exec /usr/local/bin/t3 "$@"
    ;;
  t3|ct-code)
    shift
    case "${1:-}" in
      serve|start|up|-*)
        start_socks_forwards
        ;;
    esac
    exec /usr/local/bin/t3 "$@"
    ;;
  -*)
    start_socks_forwards
    exec /usr/local/bin/t3 serve "$@"
    ;;
  *)
    exec "$@"
    ;;
esac
