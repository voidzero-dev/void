# Void

Void ships a Vite SDK, a CLI, and a self-hosted Cloudflare platform. Public packages in
`packages/` may depend on each other, never on `platform/`. Use `void` and `@void/*`
in app code, examples, playgrounds, and manifests. See the [core SDK](./packages/void/AGENTS.md)
or [platform](./platform/README.md) guidance when working there.

## Changes and reviews

- For a bug fix, reproduce the failure through the affected entry point. Get a regression
  test failing on the original code, then passing with the fix. For generated code, exercise
  the generated Worker or a real consumer build. A source-string assertion can pass while
  the shipped feature is broken. If a fix grows past about 100 production lines, or a review
  finding survives two rounds, revisit the approach before adding more code.
- Check which consumers share a change. Pages behavior can reach React, Vue, Svelte and
  Solid. Deployment changes can reach both native Cloudflare and managed Void, and both Void
  Workers and framework Workers such as Astro and TanStack Start. Test new public functions
  through the entry point apps import. Cover the affected paths, including an existing
  installation when defaults or persisted data change. Look for existing helpers and upstream
  APIs before adding a wrapper. Keep Void's API small:
  when Hono or another upstream already covers a need, such as `secureHeaders` middleware or
  `ContextVariableMap` augmentation, make Void work with it instead of adding a Void option.
  Add Void API only where there is no upstream escape hatch. Surface unresolved API or default
  choices before implementing them. Once implemented, state the choices made and why, and list
  known gaps in the user docs and PR description.
- Use forward slashes in module IDs, import specifiers and cache keys. Use Vite's
  `normalizePath` for module IDs and `toSlash` from `pathslash` to convert filesystem paths.
  Add the `test: windows` label to run Windows CI on a PR.
- Review the current PR head. Trace callers and try the case most likely to break. Keep the
  verdict short and say which behavior you verified, where a finding occurs, and what still
  needs verification. For CI failures, inspect the failing job and step. Verify the current
  head's checks before reporting green. Don't name private or customer apps in public PRs,
  issues, commits or test fixtures.

## Verification

Use the repo's Node version and Vite+. Use Node.js, shell or PowerShell for scripts and
automation, including ad hoc commands. Do not use Python.

- Start with `vp test run <file>` (optionally `-t <case>`). Before opening a PR, run
  `vp run build:all`, then `vp check` and `vp run check:types` on the whole repo, not just
  changed files, plus the suites for the area touched, such as `vp run test:pages:react-vue`,
  `test:pages:svelte-solid` or `test:platform`. Then run `vp run test`, which builds the
  workspace and replays unchanged test groups.
- Finish with `vpr test:all`. For an uncached suite use `vp test run`.
  Investigate hangs or slow tests with isolation enabled. For performance claims,
  compare the same workload and distinguish a cache replay from a measured run.
  [Testing and profiling](./TESTING.md)

## Public docs

Follow [Writing Void docs](./WRITING-DOCS.md) when writing or reviewing public documentation.
Edit `docs/`. The build copies it into the npm package. Update guides and shipped skills when
public behavior changes. Capture one-off failures in regression tests. Add agent guidance
only when it changes how a contributor approaches a task.

When asked to link the theme, set `@voidzero-dev/vitepress-theme` in `docs/package.json`
to `link:../../../theme` and run `vp install`. Revert the link when asked to unlink it.

## Deployment and packaging

- Keep native Cloudflare deploys Workers Free-compatible by default. Gate paid functionality
  on explicit use and check entitlement before provisioning or building. Test that an app
  without the feature emits no paid binding and makes no entitlement probe. The deploy error
  and docs should name the required plan, link to enable it and explain token permissions.
- Keep compatible ranges for published runtime dependencies and `workspace:*` for Void
  dependencies and peers. For dependency changes, follow the [update workflow](./.agents/skills/void-deps-updates/SKILL.md)
  for coordinated Cloudflare pins, starter versions, and measuring a fresh production install.
- For releases use the [repository release skill](./.agents/skills/void-release/SKILL.md).
  Verify upgrades and post-success rollback on every release, including patches with
  unchanged SQL. Rollback requires each supported version and its exact schema digest
  in [compatibility.json](./platform/packages/api/drizzle/compatibility.json).
  Prepare on main, then promote the approved SHA. Deploy hosted production before
  publishing npm packages. The [release policy](./.github/scripts/release-policy.ts)
  tracks unavailable versions. [Release operations](./platform/meta/operations.md#github-actions)
