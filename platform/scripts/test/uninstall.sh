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
  3. Checks for verified leftover workers.dev forwarder Workers for $INSTALL via cf
     and asks confirmation before deleting them.
  4. Runs `void-branch platform uninstall "$INSTALL" --purge-resources` (unless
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
WD_INSTALL_ID=""
DISPATCH_WORKER=""
MANIFEST_API_URL=""
if [[ -n "$META" ]]; then
  IFS=$'\t' read -r MANIFEST_ACCOUNT_ID WORKERS_DEV_PREFIX WD_INSTALL_ID DISPATCH_WORKER MANIFEST_API_URL <<< "$META"
fi
EFFECTIVE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-$MANIFEST_ACCOUNT_ID}"
CONNECTION_TARGET="${MANIFEST_API_URL:-$INSTALL}"

run_operator() {
  env -u VOID_API_URL node "$ROOT/packages/void/dist/cli/cli.mjs" platform --connection "$CONNECTION_TARGET" "$@"
}

fetch_all_projects() {
  local page=1
  local all_rows=""
  while true; do
    local out=""
    if ! out="$(run_operator project list --limit 100 --page "$page" --json 2>&1)"; then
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
  OPERATOR_PREFLIGHT_OK=1
  echo "==> Selecting platform: ${INSTALL}"
  if ! void-branch platform use "$INSTALL"; then
    if [[ "$PLAN" -eq 1 ]]; then
      echo "Plan note: Could not select a local connection for ${INSTALL}; skipping operator API checks."
      OPERATOR_PREFLIGHT_OK=0
    else
      echo "Note: Could not select a registered platform connection for ${INSTALL} (e.g. partial install before first login)." >&2
      if confirm_yes_no "Continue uninstalling ${INSTALL} without operator preflight?" "$AUTO_YES"; then
        OPERATOR_PREFLIGHT_OK=0
      else
        echo "Aborted. No changes made." >&2
        exit 1
      fi
    fi
  fi

  if [[ "$OPERATOR_PREFLIGHT_OK" -eq 1 ]]; then
    # Ensure an active operator session (log in once if missing/expired; never launch interactive login during --plan).
    echo "==> Checking tenant projects on ${INSTALL} (${CONNECTION_TARGET})"
    PROJECT_ROWS=""
    ERR_FILE="$(mktemp)"
    if ! PROJECT_ROWS="$(fetch_all_projects 2>"$ERR_FILE")"; then
      ERR_TEXT="$(cat "$ERR_FILE" || true)"
      rm -f "$ERR_FILE"
      if [[ "$ERR_TEXT" == *"login"* || "$ERR_TEXT" == *"401"* || "$ERR_TEXT" == *"Unauthorized"* || "$ERR_TEXT" == *"session"* || "$ERR_TEXT" == *"token"* ]]; then
        if [[ "$PLAN" -eq 1 ]]; then
          echo "Plan note: Operator session for ${INSTALL} is missing or expired; skipping tenant project and Zero Trust inspection."
          echo "           Run \`void-branch platform auth login\` first to include them in the plan."
          OPERATOR_PREFLIGHT_OK=0
        else
          echo "Operator session is missing or expired. Running \`void-branch platform auth login\`..."
          if run_operator auth login && PROJECT_ROWS="$(fetch_all_projects)"; then
            :
          else
            echo "error: Could not list tenant projects on ${INSTALL}. Refusing to uninstall while tenant projects cannot be verified." >&2
            echo "If ${INSTALL} was never logged into or its API is already shut down, rerun with --skip-preflight." >&2
            exit 1
          fi
        fi
      else
        printf '%s\n' "$ERR_TEXT" >&2
        if [[ "$PLAN" -eq 1 ]]; then
          echo "Plan note: Could not reach operator API on ${INSTALL}; skipping tenant project and Zero Trust inspection."
          OPERATOR_PREFLIGHT_OK=0
        else
          echo "error: Could not list tenant projects on ${INSTALL}. Refusing to uninstall while tenant projects cannot be verified." >&2
          echo "If the platform API is already shut down, rerun with --skip-preflight." >&2
          exit 1
        fi
      fi
    else
      rm -f "$ERR_FILE"
    fi
  fi

  if [[ "$OPERATOR_PREFLIGHT_OK" -eq 1 ]]; then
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
          run_operator project delete "${PROJECT_IDS[$i]}" --yes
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
    ZT_JSON="$(run_operator zero-trust status --json)"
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
        if [[ "$PLAN" -eq 1 ]]; then
          echo "Plan blocker: Project Zero Trust on ${INSTALL} has protected-projects-only enabled."
          echo "              Turn it off first with \`void-branch platform zero-trust configure --allow-public-projects\`, then rerun uninstall."
        else
          echo "error: Project Zero Trust on ${INSTALL} has protected-projects-only enabled." >&2
          echo "Turn it off first with \`void-branch platform zero-trust configure --allow-public-projects\`, then rerun uninstall." >&2
          exit 1
        fi
      elif [[ "$PLAN" -eq 1 ]]; then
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
          run_operator zero-trust disable --yes
          ZT_JSON="$(run_operator zero-trust status --json)"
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
            echo "error: Project Zero Trust on ${INSTALL} is still disabling after 15 passes. Check \`void-branch platform zero-trust status\` and retry." >&2
            exit 1
          fi
          sleep 2
        done
      fi
    else
      echo "Project Zero Trust is already disabled on ${INSTALL}."
    fi
  fi

  # Step 3: Check for leftover workers.dev project forwarder Workers verified to belong to $INSTALL.
  if [[ -n "$WORKERS_DEV_PREFIX" && -n "$EFFECTIVE_ACCOUNT_ID" ]] && command -v cf >/dev/null 2>&1; then
    echo ""
    echo "==> Checking for leftover workers.dev forwarder Workers (${WORKERS_DEV_PREFIX}*)"
    CANDIDATE_WORKERS=()
    page=1
    while (( page <= 20 )); do
      FWD_JSON="$(CLOUDFLARE_ACCOUNT_ID="$EFFECTIVE_ACCOUNT_ID" cf workers scripts search --name "$WORKERS_DEV_PREFIX" --per-page 100 --page "$page" 2>/dev/null || true)"
      [[ -n "$FWD_JSON" ]] || break
      PAGE_OUT="$(printf '%s' "$FWD_JSON" | node -e '
        const fs = require("node:fs");
        const prefix = process.argv[1];
        const raw = fs.readFileSync(0, "utf8").trim();
        if (!raw) process.exit(0);
        try {
          const parsed = JSON.parse(raw);
          const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.result) ? parsed.result : []);
          console.log(`COUNT\t${list.length}`);
          for (const item of list) {
            const name = typeof item?.script_name === "string" ? item.script_name : "";
            if (name.startsWith(prefix)) console.log(`ROW\t${name}`);
          }
        } catch {}
      ' "$WORKERS_DEV_PREFIX")"
      page_count=0
      while IFS=$'\t' read -r tag val; do
        if [[ "$tag" == "COUNT" ]]; then
          page_count="$val"
        elif [[ "$tag" == "ROW" && -n "$val" ]]; then
          CANDIDATE_WORKERS+=("$val")
        fi
      done <<< "$PAGE_OUT"
      (( page_count >= 100 )) || break
      page=$((page + 1))
    done

    VERIFIED_FWD_WORKERS=()
    UNVERIFIED_FWD_WORKERS=()
    if [[ "${#CANDIDATE_WORKERS[@]}" -gt 0 ]]; then
      # Deduplicate candidate Worker names and verify bindings point to this installation.
      UNIQUE_CANDIDATES=()
      while IFS= read -r w; do
        [[ -n "$w" ]] || continue
        UNIQUE_CANDIDATES+=("$w")
      done < <(printf '%s\n' "${CANDIDATE_WORKERS[@]}" | sort -u)

      for w in "${UNIQUE_CANDIDATES[@]}"; do
        if [[ -z "$WD_INSTALL_ID" || -z "$DISPATCH_WORKER" ]]; then
          UNVERIFIED_FWD_WORKERS+=("$w")
          continue
        fi
        VER_JSON="$(CLOUDFLARE_ACCOUNT_ID="$EFFECTIVE_ACCOUNT_ID" cf workers versions get latest --worker "$w" 2>/dev/null || true)"
        MATCHED="$(printf '%s' "$VER_JSON" | node -e '
          const fs = require("node:fs");
          const [installId, dispatchWorker] = process.argv.slice(1);
          const raw = fs.readFileSync(0, "utf8").trim();
          if (!raw) process.exit(0);
          try {
            const parsed = JSON.parse(raw);
            const root = parsed?.result && typeof parsed.result === "object" ? parsed.result : parsed;
            const bindings = Array.isArray(root?.bindings) ? root.bindings : [];
            const hasInstall = bindings.some(
              (b) => b?.type === "plain_text" && b?.name === "PLATFORM_INSTALLATION_ID" && b?.text === installId,
            );
            const hasDispatch = bindings.some(
              (b) => b?.type === "service" && b?.name === "PLATFORM_DISPATCH" && b?.service === dispatchWorker,
            );
            if (hasInstall && hasDispatch) console.log("1");
          } catch {}
        ' "$WD_INSTALL_ID" "$DISPATCH_WORKER")"
        if [[ "$MATCHED" == "1" ]]; then
          VERIFIED_FWD_WORKERS+=("$w")
        else
          UNVERIFIED_FWD_WORKERS+=("$w")
        fi
      done
    fi

    if [[ "${#UNVERIFIED_FWD_WORKERS[@]}" -gt 0 ]]; then
      echo "Skipping ${#UNVERIFIED_FWD_WORKERS[@]} Worker(s) matching prefix ${WORKERS_DEV_PREFIX} whose bindings do not match ${INSTALL}:"
      for w in "${UNVERIFIED_FWD_WORKERS[@]}"; do
        echo "  - ${w} (unverified — inspect manually)"
      done
    fi

    if [[ "${#VERIFIED_FWD_WORKERS[@]}" -gt 0 ]]; then
      echo "Found ${#VERIFIED_FWD_WORKERS[@]} verified workers.dev forwarder Worker(s) for ${INSTALL}:"
      for w in "${VERIFIED_FWD_WORKERS[@]}"; do
        echo "  - ${w}"
      done
      if [[ "$PLAN" -eq 1 ]]; then
        echo "Plan: These verified forwarder Workers remain for cleanup (and reference ${DISPATCH_WORKER})."
      else
        if confirm_yes_no "Delete these ${#VERIFIED_FWD_WORKERS[@]} verified workers.dev forwarder Worker(s) via cf?" "$AUTO_YES"; then
          for w in "${VERIFIED_FWD_WORKERS[@]}"; do
            echo "==> Deleting forwarder Worker: ${w}"
            CLOUDFLARE_ACCOUNT_ID="$EFFECTIVE_ACCOUNT_ID" cf workers delete "$w" --force
          done
        else
          echo "Keeping forwarder Workers. Note: --purge-resources may stop if they still reference ${DISPATCH_WORKER}."
        fi
      fi
    else
      echo "No verified leftover workers.dev forwarder Workers found."
    fi
  fi
fi

# Step 4: Uninstall the platform.
echo ""
echo "==> Uninstalling platform: ${INSTALL}"
if [[ "${#UNINSTALL_ARGS[@]}" -gt 0 ]]; then
  void-branch platform uninstall "$INSTALL" "${UNINSTALL_ARGS[@]}"
else
  void-branch platform uninstall "$INSTALL"
fi

if [[ "$PLAN" -eq 0 ]]; then
  echo ""
  echo "Reminder:"
  echo "  - External PostgreSQL (e.g. Neon) is never deleted by uninstall; delete or reset it separately."
  echo "  - Revoke any Cloudflare API tokens created for this installation."
fi
