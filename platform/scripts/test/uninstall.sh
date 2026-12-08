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

PLAN=0
AUTO_YES=0
SKIP_PREFLIGHT=0
PURGE_RESOURCES=1
HAS_PURGE_FLAG=0
UNINSTALL_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --plan)
      PLAN=1
      UNINSTALL_ARGS+=("$1")
      shift
      ;;
    --yes)
      AUTO_YES=1
      UNINSTALL_ARGS+=("$1")
      shift
      ;;
    --keep-resources|--no-purge-resources)
      PURGE_RESOURCES=0
      shift
      ;;
    --purge-resources)
      PURGE_RESOURCES=1
      HAS_PURGE_FLAG=1
      UNINSTALL_ARGS+=("$1")
      shift
      ;;
    --purge-data)
      PURGE_RESOURCES=0
      UNINSTALL_ARGS+=("$1")
      shift
      ;;
    --skip-preflight)
      SKIP_PREFLIGHT=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: platform/scripts/test/uninstall.sh [options] [void platform uninstall options...]

Safely tears down $INSTALL in order (defaults to --purge-resources):
  1. Checks for remaining tenant projects and asks confirmation before deleting them.
  2. Checks Project Zero Trust on $INSTALL and asks confirmation before disabling it
     (removes only $INSTALL's Void-managed Access applications).
  3. Checks for leftover workers.dev project forwarder Workers for $INSTALL via cf
     and asks confirmation before deleting them.
  4. Runs `void-local platform uninstall "$INSTALL" --purge-resources` (unless
     --keep-resources or --purge-data is passed).

Options:
  --plan                  Preview without making any changes
  --yes                   Confirm prompts non-interactively
  --keep-resources        Do not pass --purge-resources (alias: --no-purge-resources)
  --purge-data            Pass --purge-data instead of --purge-resources
  --skip-preflight        Skip steps 1–3 (e.g. when resuming after API shutdown)
  -h, --help              Show this help message

Examples:
  platform/scripts/test/uninstall.sh --plan
  platform/scripts/test/uninstall.sh
  platform/scripts/test/uninstall.sh --keep-resources
EOF
      exit 0
      ;;
    *)
      UNINSTALL_ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ "$PURGE_RESOURCES" -eq 1 && "$HAS_PURGE_FLAG" -eq 0 ]]; then
  UNINSTALL_ARGS+=(--purge-resources)
fi

# Record manifest metadata before uninstall modifies local state.
META="$(resolve_install_manifest_meta)"
MANIFEST_ACCOUNT_ID=""
WORKERS_DEV_PREFIX=""
if [[ -n "$META" ]]; then
  IFS=$'\t' read -r MANIFEST_ACCOUNT_ID WORKERS_DEV_PREFIX <<< "$META"
fi
EFFECTIVE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-$MANIFEST_ACCOUNT_ID}"

fetch_all_projects() {
  local page=1
  local all_rows=""
  while true; do
    local out=""
    if ! out="$(void-local platform project list --limit 100 --page "$page" --json 2>&1)"; then
      printf '%s\n' "$out" >&2
      return 1
    fi
    local parsed=""
    parsed="$(printf '%s' "$out" | node -e '
      const fs = require("node:fs");
      const raw = fs.readFileSync(0, "utf8").trim();
      const data = JSON.parse(raw);
      const list = Array.isArray(data?.projects) ? data.projects : [];
      const totalPages = Number(data?.totalPages ?? 1);
      console.log(`META\t${totalPages}`);
      for (const p of list) {
        const id = String(p?.id ?? "");
        const slug = String(p?.slug ?? "");
        const owner = String(p?.owner_login ?? "");
        if (id) console.log(`ROW\t${id}\t${slug}\t${owner}`);
      }
    ')"
    local total_pages=1
    while IFS=$'\t' read -r tag f1 f2 f3; do
      if [[ "$tag" == "META" ]]; then
        total_pages="$f1"
      elif [[ "$tag" == "ROW" ]]; then
        all_rows+="${f1}"$'\t'"${f2}"$'\t'"${f3}"$'\n'
      fi
    done <<< "$parsed"
    if (( page >= total_pages )); then
      break
    fi
    page=$((page + 1))
  done
  printf '%s' "$all_rows"
}

if [[ "$SKIP_PREFLIGHT" -eq 0 ]]; then
  echo "==> Selecting platform: ${INSTALL}"
  void-local platform use "$INSTALL"

  # Ensure an active operator session (log in once if missing/expired).
  echo "==> Checking tenant projects on ${INSTALL}"
  PROJECT_ROWS=""
  ERR_FILE="$(mktemp)"
  if ! PROJECT_ROWS="$(fetch_all_projects 2>"$ERR_FILE")"; then
    ERR_TEXT="$(cat "$ERR_FILE" || true)"
    rm -f "$ERR_FILE"
    if [[ "$ERR_TEXT" == *"login"* || "$ERR_TEXT" == *"401"* || "$ERR_TEXT" == *"Unauthorized"* || "$ERR_TEXT" == *"session"* || "$ERR_TEXT" == *"token"* ]]; then
      echo "Operator session is missing or expired. Running \`void-local platform auth login\`..."
      void-local platform auth login
      if ! PROJECT_ROWS="$(fetch_all_projects)"; then
        echo "error: Could not list tenant projects on ${INSTALL}. Refusing to uninstall while tenant projects cannot be verified." >&2
        echo "If the platform API is already shut down, rerun with --skip-preflight." >&2
        exit 1
      fi
    else
      printf '%s\n' "$ERR_TEXT" >&2
      echo "error: Could not list tenant projects on ${INSTALL}. Refusing to uninstall while tenant projects cannot be verified." >&2
      echo "If the platform API is already shut down, rerun with --skip-preflight." >&2
      exit 1
    fi
  else
    rm -f "$ERR_FILE"
  fi

  # Step 1: Tenant projects must be deleted before disabling Zero Trust or uninstalling.
  PROJECT_IDS=()
  PROJECT_LABELS=()
  if [[ -n "$PROJECT_ROWS" ]]; then
    while IFS=$'\t' read -r pid pslug powner; do
      [[ -n "$pid" ]] || continue
      PROJECT_IDS+=("$pid")
      if [[ -n "$powner" ]]; then
        PROJECT_LABELS+=("${pslug} (id: ${pid}, owner: ${powner})")
      else
        PROJECT_LABELS+=("${pslug} (id: ${pid})")
      fi
    done <<< "$PROJECT_ROWS"
  fi

  if [[ "${#PROJECT_IDS[@]}" -gt 0 ]]; then
    echo ""
    echo "Found ${#PROJECT_IDS[@]} tenant project(s) on ${INSTALL}:"
    for label in "${PROJECT_LABELS[@]}"; do
      echo "  - ${label}"
    done
    if [[ "$PLAN" -eq 1 ]]; then
      echo ""
      echo "Plan: These tenant projects must be deleted before uninstalling ${INSTALL}."
    else
      echo ""
      if ! confirm_yes_no "Delete all ${#PROJECT_IDS[@]} tenant project(s) and their resources before uninstalling ${INSTALL}?" "$AUTO_YES"; then
        echo "Aborted: tenant projects still exist on ${INSTALL}. No changes made." >&2
        exit 1
      fi
      for i in "${!PROJECT_IDS[@]}"; do
        echo "==> Deleting tenant project: ${PROJECT_LABELS[$i]}"
        void-local platform project delete "${PROJECT_IDS[$i]}" --yes
      done
      REMAINING="$(fetch_all_projects)"
      if [[ -n "$REMAINING" ]]; then
        echo "error: Some tenant projects still exist on ${INSTALL} after deletion. Refusing to continue." >&2
        exit 1
      fi
      echo "Confirmed: 0 tenant projects remain on ${INSTALL}."
    fi
  else
    echo "No tenant projects found on ${INSTALL}."
  fi

  # Step 2: Check & disable Project Zero Trust scoped to $INSTALL.
  echo ""
  echo "==> Checking Project Zero Trust on ${INSTALL}"
  ZT_JSON="$(void-local platform zero-trust status --json)"
  ZT_STATE="$(printf '%s' "$ZT_JSON" | node -e '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(0, "utf8"));
    const enabled = data?.enabled === true ? "1" : "0";
    const hasOp = data?.operation ? "1" : "0";
    const protectedOnly = data?.protectedProjectsOnly === true ? "1" : "0";
    const status = String(data?.status ?? "");
    console.log([enabled, hasOp, protectedOnly, status].join("\t"));
  ')"
  IFS=$'\t' read -r ZT_ENABLED ZT_HAS_OP ZT_PROTECTED_ONLY ZT_STATUS <<< "$ZT_STATE"

  if [[ "$ZT_ENABLED" == "1" || "$ZT_HAS_OP" == "1" ]]; then
    if [[ "$ZT_PROTECTED_ONLY" == "1" ]]; then
      echo "error: Project Zero Trust on ${INSTALL} has protected-projects-only enabled." >&2
      echo "Turn it off first with \`void-local platform zero-trust configure ... --allow-public-projects\`, then rerun uninstall.sh." >&2
      exit 1
    fi
    if [[ "$PLAN" -eq 1 ]]; then
      echo "Plan: Project Zero Trust on ${INSTALL} is active (status: ${ZT_STATUS:-enabled}) and will be disabled before uninstalling."
      echo "      This removes only ${INSTALL}'s Void-managed Access applications (not account Zero Trust or Default-Deny)."
    else
      echo "Project Zero Trust is active on ${INSTALL} (status: ${ZT_STATUS:-enabled})."
      echo "Disabling removes only ${INSTALL}'s Void-managed Access applications (not account Zero Trust or Default-Deny)."
      if ! confirm_yes_no "Disable Project Zero Trust on ${INSTALL} now?" "$AUTO_YES"; then
        echo "Aborted: Project Zero Trust is still enabled on ${INSTALL}. No changes made." >&2
        exit 1
      fi
      for attempt in $(seq 1 15); do
        echo "==> Disabling Project Zero Trust on ${INSTALL} (pass ${attempt})"
        void-local platform zero-trust disable --yes
        ZT_JSON="$(void-local platform zero-trust status --json)"
        ZT_DONE="$(printf '%s' "$ZT_JSON" | node -e '
          const fs = require("node:fs");
          const data = JSON.parse(fs.readFileSync(0, "utf8"));
          console.log(data?.enabled !== true && !data?.operation ? "1" : "0");
        ')"
        if [[ "$ZT_DONE" == "1" ]]; then
          echo "Confirmed: Project Zero Trust is disabled on ${INSTALL}."
          break
        fi
        if [[ "$attempt" -eq 15 ]]; then
          echo "error: Project Zero Trust on ${INSTALL} is still disabling after 15 passes. Check \`void-local platform zero-trust status\` and retry." >&2
          exit 1
        fi
        sleep 2
      done
    fi
  else
    echo "Project Zero Trust is already disabled on ${INSTALL}."
  fi

  # Step 3: Check for leftover workers.dev project forwarder Workers for $INSTALL.
  if [[ -n "$WORKERS_DEV_PREFIX" && -n "$EFFECTIVE_ACCOUNT_ID" ]] && command -v cf >/dev/null 2>&1; then
    echo ""
    echo "==> Checking for leftover workers.dev forwarder Workers (${WORKERS_DEV_PREFIX}*)"
    FWD_JSON="$(CLOUDFLARE_ACCOUNT_ID="$EFFECTIVE_ACCOUNT_ID" cf workers scripts search --name "$WORKERS_DEV_PREFIX" --per-page 100 2>/dev/null || true)"
    FWD_WORKERS=()
    if [[ -n "$FWD_JSON" ]]; then
      while IFS= read -r wname; do
        [[ -n "$wname" ]] || continue
        FWD_WORKERS+=("$wname")
      done < <(printf '%s' "$FWD_JSON" | node -e '
        const fs = require("node:fs");
        const prefix = process.argv[1];
        const raw = fs.readFileSync(0, "utf8").trim();
        if (!raw) process.exit(0);
        try {
          const parsed = JSON.parse(raw);
          const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.result) ? parsed.result : []);
          for (const item of list) {
            const name = typeof item?.script_name === "string" ? item.script_name : "";
            if (name.startsWith(prefix)) console.log(name);
          }
        } catch {}
      ' "$WORKERS_DEV_PREFIX")
    fi
    if [[ "${#FWD_WORKERS[@]}" -gt 0 ]]; then
      echo "Found ${#FWD_WORKERS[@]} workers.dev forwarder Worker(s) for ${INSTALL}:"
      for w in "${FWD_WORKERS[@]}"; do
        echo "  - ${w}"
      done
      if [[ "$PLAN" -eq 1 ]]; then
        echo "Plan: These forwarder Workers remain for cleanup (and reference the dispatch Worker)."
      else
        if confirm_yes_no "Delete these ${#FWD_WORKERS[@]} leftover workers.dev forwarder Worker(s) via cf?" "$AUTO_YES"; then
          for w in "${FWD_WORKERS[@]}"; do
            echo "==> Deleting forwarder Worker: ${w}"
            CLOUDFLARE_ACCOUNT_ID="$EFFECTIVE_ACCOUNT_ID" cf workers delete "$w" --force
          done
        else
          echo "Keeping forwarder Workers. Note: --purge-resources may stop if they still reference the dispatch Worker."
        fi
      fi
    else
      echo "No leftover workers.dev forwarder Workers found."
    fi
  fi
fi

# Step 4: Uninstall the platform.
echo ""
echo "==> Uninstalling platform: ${INSTALL}"
if [[ "${#UNINSTALL_ARGS[@]}" -gt 0 ]]; then
  void-local platform uninstall "$INSTALL" "${UNINSTALL_ARGS[@]}"
else
  void-local platform uninstall "$INSTALL"
fi

if [[ "$PLAN" -eq 0 ]]; then
  echo ""
  echo "Reminder:"
  echo "  - External PostgreSQL (e.g. Neon) is never deleted by uninstall; delete or reset it separately."
  echo "  - Revoke any Cloudflare API tokens created for this installation."
fi
