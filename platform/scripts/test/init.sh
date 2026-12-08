#!/usr/bin/env bash
set -euo pipefail

_SRC="${BASH_SOURCE[0]}"
while [[ -L "$_SRC" ]]; do
  _DIR="$(cd -- "$(dirname -- "$_SRC")" && pwd)"
  _SRC="$(readlink "$_SRC")"
  [[ "$_SRC" == /* ]] || _SRC="${_DIR}/${_SRC}"
done
SCRIPT_DIR="$(cd -- "$(dirname -- "$_SRC")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../../.." && pwd)"
ENV_DIR="${REPO_ROOT}/.env"

usage() {
  cat <<'EOF'
Usage: platform/scripts/test/init.sh [options]

Interactively select a Cloudflare account and an existing or new Void Platform
installation, then generate .env/activate.sh and .env/activate.fish.

Options:
  --account <id>          Cloudflare account ID (defaults to CLOUDFLARE_ACCOUNT_ID or prompts)
  --install <name>        Installation slug/name (skips interactive install prompt)
  --no-preview-overrides  Do not export VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES=1 (enabled by default)
  -h, --help              Show this help message
EOF
}

ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-}"
SELECTED_INSTALL=""
PREVIEW_OVERRIDES="${VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES:-1}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --account)
      [[ $# -ge 2 ]] || { echo "error: --account requires a value" >&2; exit 1; }
      ACCOUNT_ID="$2"
      shift 2
      ;;
    --install)
      [[ $# -ge 2 ]] || { echo "error: --install requires a value" >&2; exit 1; }
      SELECTED_INSTALL="$2"
      shift 2
      ;;
    --preview-overrides)
      PREVIEW_OVERRIDES="1"
      shift
      ;;
    --no-preview-overrides)
      PREVIEW_OVERRIDES="0"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -e "$ENV_DIR" && ! -d "$ENV_DIR" ]]; then
  echo "error: ${ENV_DIR} exists and is not a directory. Move or remove it before running init.sh." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "error: node is required to run init.sh." >&2
  exit 1
fi

HAS_CF=0
if command -v cf >/dev/null 2>&1; then
  HAS_CF=1
fi

# 1. Select Cloudflare account if not supplied.
if [[ -z "$ACCOUNT_ID" && "$HAS_CF" -eq 1 ]]; then
  ACCOUNTS_JSON="$(cf accounts list 2>/dev/null || true)"
  ACCOUNT_ROWS="$(printf '%s' "$ACCOUNTS_JSON" | node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) process.exit(0);
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.result) ? parsed.result : []);
      for (const acc of list) {
        if (acc && typeof acc.id === "string" && acc.id) {
          const name = typeof acc.name === "string" ? acc.name : "";
          console.log(`${acc.id}\t${name}`);
        }
      }
    } catch {}
  ')"

  if [[ -n "$ACCOUNT_ROWS" ]]; then
    ACCOUNT_IDS=()
    ACCOUNT_NAMES=()
    while IFS=$'\t' read -r aid aname; do
      [[ -n "$aid" ]] || continue
      ACCOUNT_IDS+=("$aid")
      ACCOUNT_NAMES+=("$aname")
    done <<< "$ACCOUNT_ROWS"

    if [[ "${#ACCOUNT_IDS[@]}" -eq 1 ]]; then
      ACCOUNT_ID="${ACCOUNT_IDS[0]}"
      echo "Using Cloudflare account: ${ACCOUNT_NAMES[0]} (${ACCOUNT_ID})"
    elif [[ "${#ACCOUNT_IDS[@]}" -gt 1 ]]; then
      echo "Select Cloudflare account:"
      for i in "${!ACCOUNT_IDS[@]}"; do
        printf "  %d) %s (%s)\n" "$((i + 1))" "${ACCOUNT_NAMES[$i]}" "${ACCOUNT_IDS[$i]}"
      done
      while true; do
        read -r -p "Account [1-${#ACCOUNT_IDS[@]}]: " acc_choice
        if [[ "$acc_choice" =~ ^[0-9]+$ ]] && (( acc_choice >= 1 && acc_choice <= ${#ACCOUNT_IDS[@]} )); then
          ACCOUNT_ID="${ACCOUNT_IDS[$((acc_choice - 1))]}"
          break
        fi
        echo "Please enter a number between 1 and ${#ACCOUNT_IDS[@]}." >&2
      done
    fi
  fi
fi

# 2. Fetch existing installations from Cloudflare Workers (`cf`) and local `~/.void/platforms`.
WORKERS_JSON="[]"
if [[ "$HAS_CF" -eq 1 && -n "$ACCOUNT_ID" ]]; then
  echo "Fetching existing Void installations in account ${ACCOUNT_ID} via cf..."
  CF_OUT="$(CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID" cf workers scripts search --name void- --per-page 100 2>/dev/null || true)"
  if [[ -n "$CF_OUT" ]]; then
    WORKERS_JSON="$CF_OUT"
  fi
fi

DISCOVERED_ROWS="$(printf '%s' "$WORKERS_JSON" | node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const os = require("node:os");
  const accountId = process.argv[1] || "";
  const raw = fs.readFileSync(0, "utf8").trim();

  // Map slug -> { slug, sources: Set, apiUrl, displayName, id, modifiedOn }
  const installs = new Map();
  const ensure = (slug) => {
    let entry = installs.get(slug);
    if (!entry) {
      entry = { slug, sources: new Set(), apiUrl: "", displayName: "", id: "", modifiedOn: "" };
      installs.set(slug, entry);
    }
    return entry;
  };

  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.result) ? parsed.result : []);
      for (const item of list) {
        const name = typeof item?.script_name === "string"
          ? item.script_name
          : (typeof item?.id === "string" ? item.id : "");
        const match = name.match(/^void-([a-z0-9][a-z0-9-]*)-(api|dispatch)$/);
        if (!match) continue;
        const entry = ensure(match[1]);
        entry.sources.add("cloudflare");
        if (typeof item?.modified_on === "string" && item.modified_on > entry.modifiedOn) {
          entry.modifiedOn = item.modified_on;
        }
      }
    } catch {}
  }

  const base = process.env.VOID_PLATFORM_REGISTRY_DIR || path.join(os.homedir(), ".void", "platforms");
  if (fs.existsSync(base)) {
    for (const dirEntry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      if (accountId && dirEntry.name !== accountId) continue;
      const dir = path.join(base, dirEntry.name);
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
          const slug = manifest?.deployment?.installationSlug;
          if (typeof slug !== "string" || !slug) continue;
          const entry = ensure(slug);
          entry.sources.add("local");
          if (typeof manifest?.endpoints?.apiUrl === "string" && manifest.endpoints.apiUrl) {
            entry.apiUrl = manifest.endpoints.apiUrl;
          }
          if (typeof manifest?.deployment?.displayName === "string" && manifest.deployment.displayName) {
            entry.displayName = manifest.deployment.displayName;
          }
          if (typeof manifest?.id === "string" && manifest.id) {
            entry.id = manifest.id;
          }
        } catch {}
      }
    }
  }

  const sorted = [...installs.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  for (const item of sorted) {
    const source = [...item.sources].sort().join("+");
    console.log([item.slug, source, item.apiUrl, item.displayName, item.id].join("\t"));
  }
' "$ACCOUNT_ID")"

INSTALL_SLUGS=()
INSTALL_SOURCES=()
INSTALL_APIS=()
INSTALL_LABELS=()

if [[ -n "$DISCOVERED_ROWS" ]]; then
  while IFS=$'\t' read -r slug source api_url display_name install_id; do
    [[ -n "$slug" ]] || continue
    INSTALL_SLUGS+=("$slug")
    INSTALL_SOURCES+=("$source")
    INSTALL_APIS+=("$api_url")
    label="$slug [$source]"
    if [[ -n "$display_name" ]]; then
      label+=" — $display_name"
    fi
    if [[ -n "$api_url" ]]; then
      label+=" ($api_url)"
    fi
    INSTALL_LABELS+=("$label")
  done <<< "$DISCOVERED_ROWS"
fi

SELECTED_API=""

validate_install_name() {
  local value="$1"
  if [[ -z "$value" ]]; then
    echo "Installation name cannot be empty." >&2
    return 1
  fi
  if [[ ! "$value" =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]]; then
    echo "Installation name must use lowercase letters, digits, and hyphens (start with a letter or digit, max 40 chars)." >&2
    return 1
  fi
  return 0
}

# 3. Prompt for INSTALL (existing or new).
if [[ -n "$SELECTED_INSTALL" ]]; then
  validate_install_name "$SELECTED_INSTALL"
  for i in "${!INSTALL_SLUGS[@]}"; do
    if [[ "${INSTALL_SLUGS[$i]}" == "$SELECTED_INSTALL" ]]; then
      SELECTED_API="${INSTALL_APIS[$i]}"
      break
    fi
  done
else
  echo ""
  if [[ "${#INSTALL_SLUGS[@]}" -gt 0 ]]; then
    echo "Select an existing installation or add a new one:"
    for i in "${!INSTALL_SLUGS[@]}"; do
      printf "  %d) %s\n" "$((i + 1))" "${INSTALL_LABELS[$i]}"
    done
    new_idx=$(( ${#INSTALL_SLUGS[@]} + 1 ))
    printf "  %d) [+] Add new installation\n" "$new_idx"

    while true; do
      read -r -p "INSTALL [1-${new_idx} or new name]: " choice
      if [[ "$choice" =~ ^[0-9]+$ ]]; then
        if (( choice >= 1 && choice <= ${#INSTALL_SLUGS[@]} )); then
          SELECTED_INSTALL="${INSTALL_SLUGS[$((choice - 1))]}"
          SELECTED_API="${INSTALL_APIS[$((choice - 1))]}"
          break
        elif (( choice == new_idx )); then
          while true; do
            read -r -p "New installation name (e.g. my-test): " new_name
            if validate_install_name "$new_name"; then
              SELECTED_INSTALL="$new_name"
              break
            fi
          done
          break
        else
          echo "Please enter a number between 1 and ${new_idx}, or a new installation name." >&2
        fi
      elif validate_install_name "$choice"; then
        SELECTED_INSTALL="$choice"
        for i in "${!INSTALL_SLUGS[@]}"; do
          if [[ "${INSTALL_SLUGS[$i]}" == "$SELECTED_INSTALL" ]]; then
            SELECTED_API="${INSTALL_APIS[$i]}"
            break
          fi
        done
        break
      fi
    done
  else
    echo "No existing Void installations found."
    while true; do
      read -r -p "New installation name (e.g. my-test): " new_name
      if validate_install_name "$new_name"; then
        SELECTED_INSTALL="$new_name"
        break
      fi
    done
  fi
fi

# 4. Write .env/activate.sh, .env/activate.fish, and .env/bin/* shims/symlinks.
BIN_DIR="${ENV_DIR}/bin"
mkdir -p "$BIN_DIR"

node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const [envDir, binDir, scriptDir, repoRoot, installName, accountId, apiUrl, previewOverrides] =
    process.argv.slice(1);

  const shQuote = (s) => `'\''${s.replace(/'\''/g, "'\''\\\"'\''\\\"'\''")}'\''`;
  const fishQuote = (s) => `'\''${s.replace(/\\/g, "\\\\").replace(/'\''/g, "\\'\''")}'\''`;

  const shLines = [
    "# Generated by platform/scripts/test/init.sh",
    "# Usage (bash/zsh): source .env/activate.sh",
    "",
    `export ROOT=${shQuote(repoRoot)}`,
    `export RUNTIME="$ROOT/packages/platform/dist/runtime"`,
    `export INSTALL=${shQuote(installName)}`,
  ];
  if (accountId) {
    shLines.push(`export CLOUDFLARE_ACCOUNT_ID=${shQuote(accountId)}`);
  }
  if (apiUrl) {
    shLines.push(`export API=${shQuote(apiUrl)}`);
  } else {
    shLines.push(`# export API="https://void-${installName}-api.<subdomain>.workers.dev"`);
  }
  if (previewOverrides === "1" || previewOverrides === "true") {
    shLines.push(`export VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES=1`);
  }
  shLines.push(
    `export VOID_TEST_ENV=1`,
    `export VOID_TEST_ENV_ROOT="$ROOT"`,
    "",
    "unset -f void-local 2>/dev/null || true",
    "case \":$PATH:\" in",
    "  *\":$ROOT/.env/bin:\"*) ;;",
    "  *) export PATH=\"$ROOT/.env/bin:$PATH\" ;;",
    "esac",
    "",
  );

  const fishLines = [
    "# Generated by platform/scripts/test/init.sh",
    "# Usage (fish): source .env/activate.fish",
    "",
    `set -gx ROOT ${fishQuote(repoRoot)}`,
    `set -gx RUNTIME "$ROOT/packages/platform/dist/runtime"`,
    `set -gx INSTALL ${fishQuote(installName)}`,
  ];
  if (accountId) {
    fishLines.push(`set -gx CLOUDFLARE_ACCOUNT_ID ${fishQuote(accountId)}`);
  }
  if (apiUrl) {
    fishLines.push(`set -gx API ${fishQuote(apiUrl)}`);
  } else {
    fishLines.push(`# set -gx API "https://void-${installName}-api.<subdomain>.workers.dev"`);
  }
  if (previewOverrides === "1" || previewOverrides === "true") {
    fishLines.push(`set -gx VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES 1`);
  }
  fishLines.push(
    `set -gx VOID_TEST_ENV 1`,
    `set -gx VOID_TEST_ENV_ROOT "$ROOT"`,
    "",
    "functions -q void-local; and functions -e void-local",
    "if not contains -- \"$ROOT/.env/bin\" $PATH",
    "  set -gx PATH \"$ROOT/.env/bin\" $PATH",
    "end",
    "",
  );

  fs.writeFileSync(path.join(envDir, "activate.sh"), shLines.join("\n"), "utf8");
  fs.writeFileSync(path.join(envDir, "activate.fish"), fishLines.join("\n"), "utf8");

  // Refresh .env/bin/void-local-<script> symlinks for every public script in platform/scripts/test/.
  for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() && entry.name.startsWith("void-local-")) {
      fs.unlinkSync(path.join(binDir, entry.name));
    }
  }
  for (const file of fs.readdirSync(scriptDir)) {
    if (!file.endsWith(".sh") || file.startsWith("_")) continue;
    const stem = file.slice(0, -3);
    const linkPath = path.join(binDir, `void-local-${stem}`);
    const targetPath = path.join(scriptDir, file);
    if (fs.existsSync(linkPath) || fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
      fs.rmSync(linkPath, { force: true });
    }
    fs.symlinkSync(targetPath, linkPath);
  }

  // Executable shims for `void-local` and `void` (so accidentally calling `void` uses the branch build).
  const voidLocalShim = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "BIN_DIR=\"$(cd -- \"$(dirname -- \"${BASH_SOURCE[0]}\")\" && pwd)\"",
    "source \"${BIN_DIR}/../../platform/scripts/test/_env.sh\"",
    "require_void_test_env",
    "require_built_void",
    "exec node \"$ROOT/packages/void/dist/cli/cli.mjs\" \"$@\"",
    "",
  ].join("\n");
  const voidShim = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "BIN_DIR=\"$(cd -- \"$(dirname -- \"${BASH_SOURCE[0]}\")\" && pwd)\"",
    "exec \"${BIN_DIR}/void-local\" \"$@\"",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(binDir, "void-local"), voidLocalShim, { mode: 0o755 });
  fs.chmodSync(path.join(binDir, "void-local"), 0o755);
  fs.writeFileSync(path.join(binDir, "void"), voidShim, { mode: 0o755 });
  fs.chmodSync(path.join(binDir, "void"), 0o755);
' "$ENV_DIR" "$BIN_DIR" "$SCRIPT_DIR" "$REPO_ROOT" "$SELECTED_INSTALL" "$ACCOUNT_ID" "$SELECTED_API" "$PREVIEW_OVERRIDES"

echo ""
echo "Generated:"
echo "  ${ENV_DIR}/activate.sh"
echo "  ${ENV_DIR}/activate.fish"
echo "  ${BIN_DIR}/void, ${BIN_DIR}/void-local, ${BIN_DIR}/void-local-*"
echo ""
echo "Selected:"
echo "  INSTALL=${SELECTED_INSTALL}"
if [[ -n "$ACCOUNT_ID" ]]; then
  echo "  CLOUDFLARE_ACCOUNT_ID=${ACCOUNT_ID}"
fi
if [[ -n "$SELECTED_API" ]]; then
  echo "  API=${SELECTED_API}"
fi
if [[ "$PREVIEW_OVERRIDES" == "1" || "$PREVIEW_OVERRIDES" == "true" ]]; then
  echo "  VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES=1"
fi
echo ""
echo "Activate the environment in your shell:"
echo "  bash/zsh: source .env/activate.sh"
echo "  fish:     source .env/activate.fish"
echo ""
echo "Then manage the installation with (available on PATH once activated):"
echo "  void-local-build"
echo "  void-local-install [--plan | ...]"
echo "  void-local-connect"
echo "  void-local-status [--zero-trust]"
echo "  void-local-zero-trust [status --check | reconcile | disable]"
echo "  void-local-update [--plan | ...]"
echo "  void-local-repair [--plan | ...]"
echo "  void-local-deploy [playground] [project]"
echo "  void-local-uninstall [--plan | --keep-resources | ...]"
echo "  void / void-local <args...>  (runs the local branch CLI)"
