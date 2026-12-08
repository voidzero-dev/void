# Platform Test Installation Scripts

Helper scripts for managing local/branch Void Platform test installations.

## Quick start

1. Initialize `.env/activate.sh`, `.env/activate.fish`, and `.env/bin/`:

   ```sh
   platform/scripts/test/init.sh
   ```

   Optional flags:
   - `--account <id>` — use a specific Cloudflare account ID
   - `--install <name>` — select or create a specific installation name non-interactively
   - `--no-preview-overrides` — omit `VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES=1` (exported by default)

2. Activate the environment in your shell:

   ```sh
   # bash / zsh
   source .env/activate.sh

   # fish
   source .env/activate.fish
   ```

   This exports `ROOT`, `RUNTIME`, `INSTALL`, `CLOUDFLARE_ACCOUNT_ID` (when selected), `API` (when known), and `VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES=1`, and prepends `$ROOT/.env/bin` to `PATH`.

   `.env/bin` provides:
   - `void-local` — runs the local branch CLI (`node "$ROOT/packages/void/dist/cli/cli.mjs"`)
   - `void` — forwards to `void-local` so accidentally typing `void` still uses the local branch build
   - `void-local-<name>` symlinks for every script in `platform/scripts/test/`

3. Run lifecycle commands (all require the activated `.env/activate.*` environment):

   | Command / Script                                                | Action                                                                                                                                                                                                                                                                                                      |
   | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `void-local-build` (`platform/scripts/test/build.sh`)           | Build Void CLI and platform runtime (`vp run build:core`, or `--full`)                                                                                                                                                                                                                                      |
   | `void-local-install` (`platform/scripts/test/install.sh`)       | Run `void-local platform install --name "$INSTALL" --runtime "$RUNTIME" --workers-dev`                                                                                                                                                                                                                      |
   | `void-local-connect` (`platform/scripts/test/connect.sh`)       | `platform use`, `platform status`, `platform auth login`, `system health`, `connect`                                                                                                                                                                                                                        |
   | `void-local-status` (`platform/scripts/test/status.sh`)         | `platform use`, `platform status`, `system health` (add `--zero-trust` for live Zero Trust)                                                                                                                                                                                                                 |
   | `void-local-zero-trust` (`platform/scripts/test/zero-trust.sh`) | Select `$INSTALL` and run `void-local platform zero-trust <args...>`                                                                                                                                                                                                                                        |
   | `void-local-update` (`platform/scripts/test/update.sh`)         | Rebuild core and run `void-local platform upgrade "$INSTALL" --runtime "$RUNTIME"`                                                                                                                                                                                                                          |
   | `void-local-repair` (`platform/scripts/test/repair.sh`)         | Rebuild core and run `void-local platform repair "$INSTALL" --runtime "$RUNTIME"`                                                                                                                                                                                                                           |
   | `void-local-deploy` (`platform/scripts/test/deploy.sh`)         | Deploy a playground (default: `image-gen` → `image-gen-test`) and check status                                                                                                                                                                                                                              |
   | `void-local-uninstall` (`platform/scripts/test/uninstall.sh`)   | Preflight & confirm tenant project deletion, disable `$INSTALL`'s Project Zero Trust, clean up leftover `workers.dev` forwarder Workers, then run `void-local platform uninstall "$INSTALL" --purge-resources` (`--keep-resources` / `--no-purge-resources` to opt out, `--skip-preflight` skips preflight) |
