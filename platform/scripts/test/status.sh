#!/usr/bin/env bash
set -euo pipefail

_SRC="${BASH_SOURCE[0]}"
while [[ -L "$_SRC" ]]; do
  _DIR="$(cd -- "$(dirname -- "$_SRC")" && pwd)"
  _SRC="$(readlink "$_SRC")"
  [[ "$_SRC" == /* ]] || _SRC="${_DIR}/${_SRC}"
done
SCRIPT_DIR="$(cd -- "$(dirname -- "$_SRC")" && pwd)"
# shellcheck source=platform/scripts/test/_env.sh
source "${SCRIPT_DIR}/_env.sh"
require_void_test_env
require_built_void

CHECK_ZERO_TRUST=0
SKIP_HEALTH=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --zero-trust|--zt)
      CHECK_ZERO_TRUST=1
      shift
      ;;
    --no-health)
      SKIP_HEALTH=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: platform/scripts/test/status.sh [--zero-trust] [--no-health]

Checks installation status and platform system health for $INSTALL.
  --zero-trust, --zt  Also run `void-branch platform zero-trust status --check`
  --no-health         Skip `void-branch platform system health`
EOF
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      exit 1
      ;;
  esac
done

echo "==> Selecting platform: ${INSTALL}"
void-branch platform use "$INSTALL"

echo "==> Platform status: ${INSTALL}"
void-branch platform status "$INSTALL"

if [[ "$SKIP_HEALTH" -eq 0 ]]; then
  echo ""
  echo "==> System health"
  void_branch_operator system health
fi

if [[ "$CHECK_ZERO_TRUST" -eq 1 ]]; then
  echo ""
  echo "==> Zero Trust status (--check)"
  void_branch_operator zero-trust status --check
fi
