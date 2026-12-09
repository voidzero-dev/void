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

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'EOF'
Usage: platform/scripts/test/deploy.sh [playground] [project] [extra void deploy options...]

Deploys a playground app to the connected Void platform and checks project status.
  playground  Name under playground/ or path to an app directory (default: image-gen)
  project     Project slug on the platform (default: <playground-basename>-test)

Examples:
  platform/scripts/test/deploy.sh
  platform/scripts/test/deploy.sh image-gen image-gen-test
  platform/scripts/test/deploy.sh kitchen-sink kitchen-sink-test
EOF
  exit 0
fi

PLAYGROUND="${1:-image-gen}"
if [[ $# -ge 1 ]]; then
  shift
fi

if [[ -d "$PLAYGROUND" ]]; then
  APP_DIR="$(cd -- "$PLAYGROUND" && pwd)"
elif [[ -d "$ROOT/playground/$PLAYGROUND" ]]; then
  APP_DIR="$ROOT/playground/$PLAYGROUND"
elif [[ -d "$ROOT/$PLAYGROUND" ]]; then
  APP_DIR="$ROOT/$PLAYGROUND"
else
  echo "error: Could not find app directory for '$PLAYGROUND' (checked cwd, playground/, and \$ROOT)." >&2
  exit 1
fi

DEFAULT_PROJECT="$(basename -- "$APP_DIR")-test"
PROJECT="$DEFAULT_PROJECT"
if [[ $# -ge 1 && "${1}" != -* ]]; then
  PROJECT="$1"
  shift
fi

API_URL="$(resolve_install_api_url || true)"
if [[ -z "$API_URL" ]]; then
  echo "error: Could not determine API URL for ${INSTALL}. Set API='https://...' or run platform/scripts/test/connect.sh first." >&2
  exit 1
fi

echo "==> Deploying ${APP_DIR} to project ${PROJECT} (platform: ${INSTALL}, api: ${API_URL})"
cd "$APP_DIR"
# Pin VOID_API_URL to $INSTALL's resolved origin so an inherited VOID_API_URL,
# another active connection, or a stale .void/project.json cannot redirect the deploy.
if [[ $# -gt 0 ]]; then
  VOID_API_URL="$API_URL" void-branch deploy --platform void --project "$PROJECT" "$@"
else
  VOID_API_URL="$API_URL" void-branch deploy --platform void --project "$PROJECT"
fi

echo "==> Checking project status: ${PROJECT}"
VOID_API_URL="$API_URL" void-branch project status --project "$PROJECT"
