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
HAS_DOMAIN=0
HAS_WORKERS_DEV=0
HAS_RESUME=0
ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build)
      NO_BUILD=1
      shift
      ;;
    --application-domain|--zone|--domain)
      HAS_DOMAIN=1
      ARGS+=("$1")
      if [[ $# -ge 2 ]]; then
        ARGS+=("$2")
        shift 2
      else
        shift
      fi
      ;;
    --application-domain=*|--zone=*|--domain=*|--dedicated-zone)
      HAS_DOMAIN=1
      ARGS+=("$1")
      shift
      ;;
    --workers-dev)
      HAS_WORKERS_DEV=1
      ARGS+=("$1")
      shift
      ;;
    --resume)
      HAS_RESUME=1
      ARGS+=("$1")
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: platform/scripts/test/install.sh [--no-build] [void platform install options...]

Installs the $INSTALL platform using $RUNTIME.
Defaults to --workers-dev for fresh installs unless --application-domain,
--zone, --dedicated-zone, or --resume is passed.
Builds core packages automatically if $RUNTIME or the CLI dist is missing.

Examples:
  platform/scripts/test/install.sh --plan
  platform/scripts/test/install.sh
  platform/scripts/test/install.sh --resume
  platform/scripts/test/install.sh --application-domain apps.example.com
  platform/scripts/test/install.sh --protected-projects-only
EOF
      exit 0
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ "$NO_BUILD" -eq 0 && ( ! -f "$ROOT/packages/void/dist/cli/cli.mjs" || ! -d "$RUNTIME" ) ]]; then
  echo "Building Void CLI and platform runtime..."
  (cd "$ROOT" && vp run build:core)
fi
require_built_void

CMD=(platform install --name "$INSTALL" --runtime "$RUNTIME")
if [[ "$HAS_DOMAIN" -eq 0 && "$HAS_WORKERS_DEV" -eq 0 && "$HAS_RESUME" -eq 0 ]]; then
  CMD+=(--workers-dev)
fi
if [[ "${#ARGS[@]}" -gt 0 ]]; then
  CMD+=("${ARGS[@]}")
fi

void-branch "${CMD[@]}"
