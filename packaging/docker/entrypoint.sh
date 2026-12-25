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

if [ "$#" -eq 0 ]; then
  set -- serve
fi

case "$1" in
  serve|start|pair|status|up|service|--version|-v|--help|-h)
    exec /usr/local/bin/t3 "$@"
    ;;
  t3|ct-code)
    shift
    exec /usr/local/bin/t3 "$@"
    ;;
  -*)
    exec /usr/local/bin/t3 serve "$@"
    ;;
  *)
    exec "$@"
    ;;
esac
