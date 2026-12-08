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

SKIP_HEALTH=0
SKIP_LOGIN=0
CONNECT_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-login)
      SKIP_LOGIN=1
      shift
      ;;
    --skip-health)
      SKIP_HEALTH=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: platform/scripts/test/connect.sh [--skip-login] [--skip-health] [void connect options...]

Selects $INSTALL, checks status, logs in as platform operator, runs system health,
and connects the Void CLI to the installation's API origin.
EOF
      exit 0
      ;;
    *)
      CONNECT_ARGS+=("$1")
      shift
      ;;
  esac
done

echo "==> Selecting platform: ${INSTALL}"
void-branch platform use "$INSTALL"

echo "==> Checking platform status: ${INSTALL}"
void-branch platform status "$INSTALL"

if [[ "$SKIP_LOGIN" -eq 0 ]]; then
  echo "==> Logging into platform operator session"
  void_branch_operator auth login
fi

if [[ "$SKIP_HEALTH" -eq 0 ]]; then
  echo "==> Checking platform system health"
  void_branch_operator system health
fi

API_URL="$(resolve_install_api_url || true)"
if [[ -z "$API_URL" ]]; then
  echo "error: Could not determine API URL for ${INSTALL}. Set API='https://...' and rerun." >&2
  exit 1
fi

echo "==> Connecting CLI to ${API_URL}"
if [[ "${#CONNECT_ARGS[@]}" -gt 0 ]]; then
  void-branch connect "$API_URL" "${CONNECT_ARGS[@]}"
else
  void-branch connect "$API_URL"
fi
