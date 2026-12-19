---
name: void-deps-updates
description: Update Void’s dependencies and generated starters, align the Cloudflare runtime packages, and compare the unpacked production install against main or a requested release.
---

# Void dependency updates

## Measure before editing

Use the Node version in `.node-version`. Start from the revision the user asked to compare, or the pre-update checkout. Install that revision’s locked dependencies and build its public packages together, including `@void/platform`. From the repository root, use a new output directory outside the checkout for each measurement.

```sh
vp install --frozen-lockfile
vp run build
node .agents/skills/void-deps-updates/scripts/measure-install.mjs --repo . --out /tmp/void-size-before
```

For a release tag, build in a separate worktree. If the tag predates the measurement script, invoke the current script by absolute path with `--repo` pointing to the built worktree. [Measurement notes](references/measurement.md) cover compatibility with older checkouts and interpreting the results.

## Update the graph and starters

- Use Vite+ to update direct and transitive dependencies within the requested scope. Preserve compatible published ranges, `workspace:*`, and intentional TypeScript or Svelte constraints. Check package-extension selectors and overrides against the new versions.
- Coordinate the exact pins in `pnpm-workspace.yaml` for `cf`, `@cloudflare/vite-plugin`, `@cloudflare/test-server`, `miniflare`, `@cloudflare/config`, `@cloudflare/build-output-utils`, and `@cloudflare/runtime-types`. Inspect the candidate releases’ dependencies with `npm view <package>@<version> dependencies`, including Wrangler and workerd. The `workerd` entry serves `playground/workerd-app`: keep it equal to the version Miniflare depends on. Check dist-tags when following a beta. If the newest releases require incompatible runtimes, hold back the package that would introduce a second copy. Keep prerender redesigns separate from dependency updates.
- When `@cloudflare/test-server` changes, compare the remote-only binding lists in `packages/void/src/testing/app.ts` with its `BINDING_LOCAL_SUPPORT`, then run `vp test run packages/void/test/integration/testing-app.test.ts`.
- Carry Vite+ updates through both `void init` and `create-void`. Check bootstrap versions and the generated commands. When upgrading the React plugin, check its compiler peer range. For Sandbox upgrades, keep the SDK, Docker helper and verified helper layer aligned.

## Update pnpm and deduplicate dependencies

After updating the dependencies and starters, run these commands from the repository root in order.

```sh
pnpm self-update
pnpm install
pnpm dedupe
```

Review the `packageManager` version in `package.json` and the changes to `pnpm-lock.yaml`. Check which dependencies are still outdated.

## Verify and report

Follow [the repository testing guide](../../../TESTING.md) for focused tests and final checks. After the update, rebuild and exercise fresh npm and pnpm apps across React, Vue, Svelte and Solid, including the generated Vite+ commands. After a workerd update, also build and run the Dockerfile of the [workerd guide](../../../docs/integrations/workerd.md#run-in-a-container) by hand.

```sh
vp run build
VOID_PACKED_SUITE=full node .github/scripts/packed-consumer.mjs
node .agents/skills/void-deps-updates/scripts/measure-install.mjs --repo . --out /tmp/void-size-after
```

Report before and after `uniqueMiB` and the delta, both revisions, Node/npm, OS and architecture. Use the installed runtime versions and paths in `footprint.json` to explain duplication and identify any packages held back. If the update still exceeds the requested size budget, give the measured trade-off. When asked to commit a dependency update, use `Update deps.` unless the user supplies another subject. Follow the requested push and CI scope.
