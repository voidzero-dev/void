# Platform Test Installation Scripts

Helper scripts for managing branch Void Platform test installations.

## Quick start

1. Initialize `.void-env/activate.sh`, `.void-env/activate.fish`, and `.void-env/bin/`:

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
   source .void-env/activate.sh

   # fish
   source .void-env/activate.fish
   ```

   This exports `ROOT`, `RUNTIME`, `INSTALL`, `CLOUDFLARE_ACCOUNT_ID` (when selected), `API` (when known), and `VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES=1` (unsetting omitted variables from earlier activations), and prepends `$ROOT/.void-env/bin` to `PATH`.

   `.void-env/bin` provides:
   - `void-branch` — runs the current branch CLI (`node "$ROOT/packages/void/dist/cli/cli.mjs"`)
   - `void` — forwards to `void-branch` so accidentally typing `void` still uses the current branch build
   - `void-branch-<name>` symlinks for every script in `platform/scripts/test/`

3. Run lifecycle commands (all require the activated `.void-env/activate.*` environment):

   | Command / Script                                                 | Action                                                                                                                                                                                                                                                                                                                |
   | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `void-branch-build` (`platform/scripts/test/build.sh`)           | Build Void CLI and platform runtime (`vp run build:core`, or `--full`)                                                                                                                                                                                                                                                |
   | `void-branch-install` (`platform/scripts/test/install.sh`)       | Run `void-branch platform install --name "$INSTALL" --runtime "$RUNTIME"` (defaults to `--workers-dev` unless `--application-domain`, `--zone`, `--dedicated-zone`, or `--resume` is passed)                                                                                                                          |
   | `void-branch-connect` (`platform/scripts/test/connect.sh`)       | `platform use`, `platform status`, `platform auth login`, `system health`, `connect`                                                                                                                                                                                                                                  |
   | `void-branch-status` (`platform/scripts/test/status.sh`)         | `platform use`, `platform status`, `system health` (add `--zero-trust` for live Zero Trust)                                                                                                                                                                                                                           |
   | `void-branch-zero-trust` (`platform/scripts/test/zero-trust.sh`) | Select `$INSTALL` and run `void-branch platform zero-trust <args...>` pinned to `$INSTALL`                                                                                                                                                                                                                            |
   | `void-branch-update` (`platform/scripts/test/update.sh`)         | Rebuild core and run `void-branch platform upgrade "$INSTALL" --runtime "$RUNTIME"`                                                                                                                                                                                                                                   |
   | `void-branch-repair` (`platform/scripts/test/repair.sh`)         | Rebuild core and run `void-branch platform repair "$INSTALL" --runtime "$RUNTIME"`                                                                                                                                                                                                                                    |
   | `void-branch-deploy` (`platform/scripts/test/deploy.sh`)         | Deploy a playground (default: `image-gen` → `image-gen-test`) and check project status                                                                                                                                                                                                                                |
   | `void-branch-uninstall` (`platform/scripts/test/uninstall.sh`)   | Preflight & confirm tenant project deletion, disable `$INSTALL`'s Project Zero Trust, clean up verified leftover `workers.dev` forwarder Workers, then run `void-branch platform uninstall "$INSTALL" --purge-resources` (`--keep-resources` / `--no-purge-resources` to opt out, `--skip-preflight` skips preflight) |
