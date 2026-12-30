---
name: void-release
description: Prepare Void release notes, validate a stable release candidate on main, or ship a previously approved candidate to Void Cloud and npm.
---

# Void releases

Read AGENTS.md, packages/void/AGENTS.md, the [runbook](../../../platform/meta/operations.md#github-actions)
and [.github/scripts/release-policy.ts](../../../.github/scripts/release-policy.ts).
Use the checkout's Node version, Vite+ and GitHub CLI. Preserve unrelated changes.

## Scope and release notes

- A notes-only request permits research and a dry run. Keep remote changes, image publishing,
  staging and production deployments for requests authorizing the corresponding operation.
- Compare the previous stable tag to the intended source SHA. Check merged PRs, the final
  code and docs. Use the last published notes as a style guide. Omit internal refactors.
- Lead with the most useful user-visible changes. Group related work in concise New,
  Improved and Fixed bullets. For performance claims compare the same workload on the
  final revision. State what was measured. Use short examples and documentation links
  for substantial new features. Give concrete migration steps under Upgrade Guide.
- Write the [upgrade notes](../../../platform/meta/operations.md#write-the-upgrade-notes) too. They
  are a JSON file that platforms show their administrators: what changes for a platform, and what to
  do after the upgrade. Every release needs them, and `prepare`, `mock` and `run` take the file as
  `--notes <file>`. Leave out changes that only app developers see.
- Verify contributor handles and omit employees. Return copyable Markdown. Leave posting
  the notes to the requester unless explicitly authorized.

## Rehearse

For a mock release, run `node .github/scripts/release.ts mock X.Y.Z --notes <file>` on clean main.
Use an available version. It builds an isolated copy and runs npm offline in dry-run mode.
Check actual CI times separately. Identify the live steps left untested, including scanner
publication, rollout and npm authentication. A rehearsal never authorizes shipping.

## Prepare

### Upgrade and rollback checks for every release

- Compare the [migration history](../../../platform/meta/development/schema-ci.md) and runtime
  protocols with the previous stable release and the deployed production revision. Check the
  published `@void/platform` runtime manifest for each stable version sharing the previous
  schema. Verify its version, lineage, migration prefix and schema digest.
- Even with unchanged SQL, post-success rollback needs each verified version and digest in
  [rollbackSafeFrom](../../../platform/packages/api/drizzle/compatibility.json). Test the old
  runtime against the upgraded schema before recording compatibility. If a protocol or stored
  state prevents safe rollback, stop and resolve it. Never add an entry just to pass preparation.
- Run the platform database migration, management upgrade and rollback tests. Check the built
  candidate manifest against the previous published runtime and confirm all six staging
  schema checks passed against production before promotion. Review the CLI minimum separately.

### Release candidate

1. Review main, recent CI failures, server changes, migration compatibility, due fallback
   removals and the planned CLI minimum. Resolve any unavailable or uncertain version.
   Run `node .github/scripts/release.ts prepare X.Y.Z --notes <file> --dry-run`.
2. When authorized to ship the version end to end, run
   `node --use-system-ca .github/scripts/release.ts run X.Y.Z --notes <file>` after the checks above. It prepares
   the candidate, watches main, then ships that exact SHA as soon as the gate passes. Monitor
   the run through npm verification. If interrupted, inspect the printed SHA and resume with
   the appropriate step below. Do not prepare a second candidate just to retry.
3. For preparation alone, run `node .github/scripts/release.ts prepare X.Y.Z --notes <file>`
   on clean, up-to-date main. The upgrade notes must exist before this command. It publishes any
   needed scanner images and pushes a candidate to main. Draft the release notes while CI,
   staging and the full packed tests run.
4. Watch the main push runs and app checks for the printed SHA. Inspect failures before
   retrying jobs. Use `node .github/scripts/release.ts ready SHA` to confirm the candidate.
   Stop here unless the user has authorized shipping. New source changes require a fresh
   candidate. Keep every previously published tag intact.

## Ship

An explicit request to ship a version authorizes preparation and release. Never promote
a different version or substitute a new SHA for an explicitly approved candidate.

1. Verify the candidate against the requested scope. Run
   `node --use-system-ca .github/scripts/release.ts ship SHA` with the full SHA. This advances prod, checks
   production and pushes the annotated tag. Keep the deployment and publishing runs under
   observation. Never cancel a deployment during migration or Worker rollout.
2. Follow the [recovery steps](../../../platform/meta/operations.md#ship-an-approved-candidate)
   for partial deployments or publication. A transient registry 404 after a successful
   publish calls for waiting. Check the Verify npm propagation job separately.
3. Report the version, exact SHA, production and CI status, publish link and npm verification
   status. Distinguish a successful publish from completed registry propagation.
