# Void

Void ships a Vite SDK, a CLI, and a self-hosted Cloudflare platform. Public packages in
`packages/` may depend on each other, never on `platform/`. Use `void` and `@void/*`
in app code, examples, playgrounds, and manifests. Read the [core SDK](./packages/void/AGENTS.md)
or [platform](./platform/README.md) guidance before working there.

## What breaks here

Most bugs that review finds are one of these, and reading the diff rarely shows them.
Try the ones your change can reach, as its author and as its reviewer.

- **Run what ships.** Use the built package, Worker or browser page, through the import an
  app writes. Workspace aliases hide missing exports and Node-only imports.
- **Mix old and new.** The CLI, platform, browser client and saved data upgrade separately.
  Try a new CLI on an old platform, the reverse, an upgraded installation and a rollback.
  If the old side can't do it, fail before changing anything and say what to upgrade.
  Keep published exports and call shapes working.
- **Stop it halfway.** Fail each remote call once, run it again, and run two at once. A retry
  should finish the job, with nothing left locked, orphaned or half deleted.
- **Compare with main.** An app that doesn't use the feature should build and behave as before.
- **Try the edges.** Exactly at a limit, one over, empty, `undefined`, and the second page.
- **Fix the rule, not the report.** Look for the same mistake in dev, build and preview, in
  React, Vue, Svelte and Solid, on native Cloudflare and managed Void, and in framework Workers
  such as Astro. If a second review round finds another case, change the design.
- **Follow the docs.** Do what the guide and each error message say, including recovery steps.

## Making a change

- Reproduce a bug through its real entry point first. Its regression test must fail on the old
  code. Matching strings in generated source doesn't show that the feature works.
- Keep each PR to one idea. If a fix passes about 100 production lines, or needs its own
  algorithm or state machine, look for a simpler approach.
- Prefer an existing helper or upstream API, such as Hono's, over a new Void option. Raise
  new public API and changed defaults before building them.
- Use forward slashes in module IDs, import specifiers and cache keys: Vite's `normalizePath`
  for module IDs, `toSlash` from `pathslash` for filesystem paths. PRs skip the SDK's Windows
  tests. Add the `test: windows` label when you touch paths, subprocesses or test fixtures.
- Native Cloudflare deploys must work on Workers Free. Use a paid feature only when the app asks
  for it, check the plan before provisioning, and name the plan and token permissions in the error.
- Update `docs/` and the shipped skills with public behavior, and list known gaps.
  [Writing Void docs](./WRITING-DOCS.md)
- Use Node.js or shell for scripts, not Python. Don't name private or customer apps in public
  PRs, issues, commits or fixtures.

## Verification

Run the affected test with `vp test run <file>` while you work. Before pushing, run
`vp run build:all`, `vp check`, `vp run check:types`, `vp run test:unit` and the
[suite for the area you touched](./TESTING.md#local-test-runs). CI runs the full matrix.
Read the failing step before you rerun a job. In a review, say what you ran on the current head
and what is still unverified. Measure performance on the same workload, not on a cache replay.

For dependencies follow the [update workflow](./.agents/skills/void-deps-updates/SKILL.md), for
releases the [release skill](./.agents/skills/void-release/SKILL.md). Add guidance here only when
it changes how a contributor approaches a task.
