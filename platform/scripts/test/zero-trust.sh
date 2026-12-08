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

if [[ $# -eq 0 || "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'EOF'
Usage: platform/scripts/test/zero-trust.sh <subcommand> [options...]

Selects $INSTALL via `void-branch platform use "$INSTALL"` and runs
`void-branch platform zero-trust <subcommand> ...` pinned to $INSTALL.

Examples:
  platform/scripts/test/zero-trust.sh status --check
  platform/scripts/test/zero-trust.sh reconcile --plan
  platform/scripts/test/zero-trust.sh disable --yes
EOF
  exit 0
fi

void-branch platform use "$INSTALL" >/dev/null
void_branch_operator zero-trust "$@"
