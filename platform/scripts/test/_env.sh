#!/usr/bin/env bash
# Shared environment guard and helpers for platform/scripts/test/*.sh.
# Not intended to be executed directly.

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  echo "error: platform/scripts/test/_env.sh is a helper library; run one of the other scripts in platform/scripts/test/." >&2
  exit 1
fi

_VOID_TEST_SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
_VOID_TEST_REPO_ROOT="$(cd -- "${_VOID_TEST_SCRIPT_DIR}/../../.." && pwd)"

require_void_test_env() {
  local missing=()
  [[ "${VOID_TEST_ENV:-}" == "1" ]] || missing+=("VOID_TEST_ENV")
  [[ -n "${ROOT:-}" ]] || missing+=("ROOT")
  [[ -n "${RUNTIME:-}" ]] || missing+=("RUNTIME")
  [[ -n "${INSTALL:-}" ]] || missing+=("INSTALL")

  if [[ "${#missing[@]}" -gt 0 ]]; then
    echo "error: Void test environment is not active (missing: ${missing[*]})." >&2
    if [[ -f "${_VOID_TEST_REPO_ROOT}/.void-env/activate.sh" || -f "${_VOID_TEST_REPO_ROOT}/.void-env/activate.fish" ]]; then
      echo "Activate it first:" >&2
      echo "  bash/zsh: source .void-env/activate.sh" >&2
      echo "  fish:     source .void-env/activate.fish" >&2
    else
      echo "Generate and activate it first:" >&2
      echo "  platform/scripts/test/init.sh" >&2
      echo "  source .void-env/activate.sh   # or: source .void-env/activate.fish" >&2
    fi
    exit 1
  fi

  local actual_root
  actual_root="$(cd -- "$ROOT" 2>/dev/null && pwd || true)"
  if [[ -z "$actual_root" || "$actual_root" != "$_VOID_TEST_REPO_ROOT" ]]; then
    echo "error: Active Void test environment points to a different checkout:" >&2
    echo "  active ROOT:  ${ROOT}" >&2
    echo "  this repo:    ${_VOID_TEST_REPO_ROOT}" >&2
    echo "Re-activate this checkout's environment:" >&2
    echo "  bash/zsh: source .void-env/activate.sh" >&2
    echo "  fish:     source .void-env/activate.fish" >&2
    exit 1
  fi
}

void-branch() {
  node "$ROOT/packages/void/dist/cli/cli.mjs" "$@"
}

require_built_void() {
  local cli="$ROOT/packages/void/dist/cli/cli.mjs"
  if [[ ! -f "$cli" || ! -d "$RUNTIME" ]]; then
    echo "error: Built Void CLI or platform runtime not found." >&2
    echo "  CLI:     $cli" >&2
    echo "  RUNTIME: $RUNTIME" >&2
    echo "Run platform/scripts/test/build.sh (or: vp run build:core) first." >&2
    exit 1
  fi
}

# Print "<accountId>\t<workersDevPrefix>\t<workersDevInstallationId>\t<dispatchWorker>\t<apiUrl>"
# from local ~/.void/platforms manifests for $INSTALL.
resolve_install_manifest_meta() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const os = require("node:os");
    const install = process.argv[1].toLowerCase();
    const accountFilter = process.argv[2] || "";
    const base = process.env.VOID_PLATFORM_REGISTRY_DIR || path.join(os.homedir(), ".void", "platforms");
    if (!fs.existsSync(base)) process.exit(0);
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (accountFilter && entry.name !== accountFilter) continue;
      const dir = path.join(base, entry.name);
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
          const slug = manifest?.deployment?.installationSlug?.toLowerCase();
          const id = manifest?.id?.toLowerCase();
          if (slug === install || id === install) {
            const accountId = manifest?.account?.id || entry.name;
            const wdInstallId = manifest?.deployment?.application?.workersDev?.installationId || "";
            const prefix = wdInstallId ? `void-${wdInstallId.slice(-12)}-` : "";
            const resources = Array.isArray(manifest?.resources) ? manifest.resources : [];
            const dispatchResource = resources.find((r) => r && r.key === "dispatch-worker");
            const dispatchWorker =
              (typeof dispatchResource?.name === "string" && dispatchResource.name) ||
              (slug ? `void-${slug}-dispatch` : "");
            const apiUrl = typeof manifest?.endpoints?.apiUrl === "string" ? manifest.endpoints.apiUrl : "";
            console.log([accountId, prefix, wdInstallId, dispatchWorker, apiUrl].join("\t"));
            process.exit(0);
          }
        } catch {}
      }
    }
  ' "$INSTALL" "${CLOUDFLARE_ACCOUNT_ID:-}" 2>/dev/null || true
}

# Resolve API URL from local ~/.void/platforms manifests, $API, or `void-branch platform status`.
resolve_install_api_url() {
  local meta=""
  meta="$(resolve_install_manifest_meta)"
  if [[ -n "$meta" ]]; then
    local _acc _pfx _wdid _disp manifest_api=""
    IFS=$'\t' read -r _acc _pfx _wdid _disp manifest_api <<< "$meta"
    if [[ -n "$manifest_api" ]]; then
      printf '%s\n' "$manifest_api"
      return 0
    fi
  fi

  if [[ -n "${API:-}" ]]; then
    printf '%s\n' "$API"
    return 0
  fi

  local status_output=""
  status_output="$(void-branch platform status "$INSTALL" 2>/dev/null || true)"
  local found=""
  found="$(printf '%s\n' "$status_output" | node -e '
    const fs = require("node:fs");
    const text = fs.readFileSync(0, "utf8");
    const match = text.match(/\bAPI:\s*(https?:\/\/\S+)/);
    if (match) console.log(match[1]);
  ' 2>/dev/null || true)"

  if [[ -n "$found" ]]; then
    printf '%s\n' "$found"
    return 0
  fi

  return 1
}

# Run a `void-branch platform <operator...>` command pinned to $INSTALL so an inherited
# VOID_API_URL in the calling shell can never redirect it to a different platform.
void_branch_operator() {
  local has_connection=0
  local arg
  for arg in "$@"; do
    if [[ "$arg" == "--connection" ]]; then
      has_connection=1
      break
    fi
  done
  if [[ "$has_connection" -eq 1 ]]; then
    env -u VOID_API_URL node "$ROOT/packages/void/dist/cli/cli.mjs" platform "$@"
    return
  fi
  local target=""
  target="$(resolve_install_api_url || true)"
  if [[ -z "$target" ]]; then
    target="$INSTALL"
  fi
  env -u VOID_API_URL node "$ROOT/packages/void/dist/cli/cli.mjs" platform --connection "$target" "$@"
}

confirm_yes_no() {
  local prompt="$1"
  local auto_yes="${2:-0}"
  if [[ "$auto_yes" -eq 1 ]]; then
    return 0
  fi
  if [[ ! -t 0 ]]; then
    echo "error: Refusing without interactive confirmation (pass --yes to confirm non-interactively)." >&2
    return 1
  fi
  local reply=""
  read -r -p "${prompt} [y/N] " reply
  [[ "$reply" =~ ^[Yy]([Ee][Ss])?$ ]]
}
