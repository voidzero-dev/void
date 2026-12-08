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

FULL=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --full)
      FULL=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: platform/scripts/test/build.sh [--full]

Builds the Void CLI and packaged platform runtime from $ROOT.
  (default)  vp run build:core
  --full     vp install && vp run build
EOF
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      exit 1
      ;;
  esac
done

cd "$ROOT"
if [[ "$FULL" -eq 1 ]]; then
  vp install
  vp run build
else
  vp run build:core
fi
