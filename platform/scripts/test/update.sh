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

NO_BUILD=0
ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build)
      NO_BUILD=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: platform/scripts/test/update.sh [--no-build] [void platform upgrade options...]

Rebuilds core packages (unless --no-build is passed) and upgrades $INSTALL
using $RUNTIME.

Examples:
  platform/scripts/test/update.sh --plan
  platform/scripts/test/update.sh
  platform/scripts/test/update.sh --no-build --yes
EOF
      exit 0
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ "$NO_BUILD" -eq 0 ]]; then
  echo "==> Building Void core packages and platform runtime"
  (cd "$ROOT" && vp run build:core)
fi
require_built_void

echo "==> Upgrading platform: ${INSTALL}"
if [[ "${#ARGS[@]}" -gt 0 ]]; then
  void-branch platform upgrade "$INSTALL" --runtime "$RUNTIME" "${ARGS[@]}"
else
  void-branch platform upgrade "$INSTALL" --runtime "$RUNTIME"
fi
