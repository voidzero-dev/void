# Void CI pilot

The Worker runs the two Linux jobs from [ci.yml](../../.github/workflows/ci.yml) on
`workflows/node` with four vCPUs. Build and unit run in parallel after installation.
Typecheck consumes the built workspace, including generated playground types.
GitHub receives three advisory checks when both jobs settle. GitHub Actions still
owns the required `done` check, Windows, browser integration, PostgreSQL, deployment
and releases. Keep branch protection unchanged.

## Local verification

Run from the repository root with the version in `.node-version`.

```sh
vp install --frozen-lockfile
node --test .cloudflare/ci/pipeline.test.mjs
vp exec tsc -p .cloudflare/ci
vp check .cloudflare/ci
cd .cloudflare/ci
wrangler=../../packages/void/node_modules/.bin/wrangler
node registration.mjs
mkdir -p .wrangler
jq 'del(.unsafe, ."$schema") | .main = "../src/index.ts"' wrangler.json > .wrangler/bootstrap.json
"$wrangler" deploy --dry-run --config .wrangler/bootstrap.json
"$wrangler" deploy --dry-run --config wrangler.json
```

The registration script only prints JSON. The tests simulate Workflows and GitHub.
A dry run checks bundling and bindings. The managed runner, its snapshot transport
and its remote cache require an enabled account.

## First deployment

Use the commands below from `.cloudflare/ci`. Stop before making changes until the
CI team has approved this repository and verified **both** `managed-ci` and
`ownership-enforcement-scm` on the selected account. Get the account owner's
approval for the pilot costs and deployment. Obtain separate approval for the
GitHub connection, grant and triggers, and for publishing any PR.

1. Run `"$wrangler" whoami` and sign in with `"$wrangler" login` if needed. Select
   the approved account with `CLOUDFLARE_ACCOUNT_ID`. Use an operator with Workers
   edit and Workflow management access. Only trusted operators should be able to
   create Workflow instances. API callers control their payloads and can choose
   instance IDs. The Workflow cannot inspect the authoritative trigger inside `run`.
2. Use an authenticated operator client for the Cloudflare API. All paths below
   are relative to `https://api.cloudflare.com/client/v4/accounts/<account-id>`.
   Keep credentials, OAuth codes and state out of the checkout, runner variables,
   command history and logs. Verify that the Worker and Workflow names are unused.
   Stop on any collision.
3. Deploy the bootstrap configuration with `"$wrangler" deploy --config .wrangler/bootstrap.json`.
   This creates the script without the SCM binding so a grant can reference it.
4. Wrangler initially creates an ordinary Workflow. Its type is immutable. Inspect
   `GET /workflows/void-ci-pilot` and verify it is the new, unused Workflow for this
   script. If already type `ci`, skip replacement. Otherwise, with explicit approval
   to replace **only that empty Workflow**, send `DELETE /workflows/void-ci-pilot`
   followed by `PUT /workflows/void-ci-pilot` with the body from
   `node registration.mjs | jq .workflow`. Verify type `ci` and wait about a minute.
   Subsequent deploys preserve the type. Never repeat the deletion on upgrades.

## Baseline and caching

Before enabling GitHub delivery, trigger a manual run. Use the same full SHA as
the GitHub Actions run. Set `instance_id` to the ID returned by the trigger.

```sh
sha=5c22df77e7a4965e4e0f8c71d8e43647d78a852c
"$wrangler" workflows trigger void-ci-pilot "$(jq -nc --arg sha "$sha" '{sha}')"
"$wrangler" workflows instances describe void-ci-pilot "$instance_id" --json
```

Manual runs never post checks. The default disables step caching, remote caching
and Vite+ task caching. After a passing baseline repeat with
`jq -nc --arg sha "$sha" '{sha,cache:true}'` as the payload generator. This enables
`cache: "auto"` on the dependency fetch and read-only remote task caching.

- The four fetch inputs pin Node, pnpm and the dependency graph. The job caches
  the Node and pnpm binaries, pnpm store and registry metadata. The frozen offline
  install recreates all workspace links. Only that command uses `GITHUB_ACTIONS=true`
  to skip the root prepare hook's redundant core build. The jobs use the installed
  workspace `vp` and verify its version against the catalog.
- Only a main push whose SHA still matches the public main tip uses
  `VP_REMOTE_CACHE=read-write`. Superseded pushes and same-repository PRs use
  `read`. The main dependency cache has a separate key. Leave `VP_REMOTE_CACHE_URL`
  unset so the runner can supply the managed endpoint. The mode is a client setting.
  Keep forks disabled and restrict manual access.
- Each job gets its own complete workspace snapshot. Saving only root
  `node_modules` loses package links. Only the dependency fetch is eligible for
  step replay. Record snapshot transfer time separately when comparing builds.

## Connect GitHub

1. Verify the existing Workers and Pages App covers `voidzero-dev/void`. A GitHub
   repository admin must approve the account connection. Check
   `GET /connections/github`. If necessary, request
   `GET /connections/github/auth/authorize?redirect_uri=https%3A%2F%2Fdash.cloudflare.com%2Fpages%2Finstallations%2Fgithub`,
   open the returned authorization URL and complete the callback through
   `GET /connections/github/auth/callback` with the returned code and state.
   Check `GET /connections/github/repos` for this repository, paging as needed.
2. Read `result.default_environment.script.tag` from
   `GET /workers/services/void-ci-pilot`. Set `SCRIPT_TAG` to this value and export
   it locally. Inspect existing grants with
   `GET /connections/github/grants?script_tag=<script-tag>`. A POST replaces the
   existing scopes. Review `node registration.mjs | jq .grant` and verify the tag
   has replaced the placeholder. Send that body to `POST /connections/github/grants`.
   Save the grant ID for rollback. Anonymous public checkout requires no token.
   The binding only writes checks. The grant also allows webhook delivery.
3. Deploy `"$wrangler" deploy --config wrangler.json`. Recheck Workflow type.
   Inspect `GET /triggers/void-ci-pilot` before replacing any triggers. Use
   `node registration.mjs | jq .triggers` as the body for
   `PUT /triggers/void-ci-pilot`. Read back all four filters. A fork event can start
   a Workflow, but it exits before checkout, cache access or check publication.

## Validate on the service

- Compare the GitHub event SHA, checked-out SHA and check target. GitHub Actions
  may run on a synthetic PR merge commit. Use main pushes for identical inputs.
  Measure build through typecheck and unit separately. Include shared setup once
  when computing wall time. Record queue time separately.
- With a fresh Workflow, record the first cached main push, then rerun its SHA
  manually with `cache: true`. Repeat that manual run to warm its separate
  dependency cache. Use a small source edit for the incremental run. Record
  `dependenciesCached`, `mode`, Vite+ hit counts, durations and artifact validation.
  Confirm remote hits from a fresh workspace and inspect cache diagnostics.
  A successful build alone does not prove remote caching worked.
- Use an approved same-repo draft PR to verify all three checks. Add one
  deliberately failing unit assertion on that branch. Expect unit and the
  Workflow to fail, then revert and verify green. Reopen the PR to test delivery.
  Confirm the existing Actions checks and required `done` are unchanged.

## Troubleshooting and rollback

- Missing `runner` RPC or immutable-type error — verify the account gates and
  Workflow type. Start a new instance after enablement.
- Offline metadata error — verify `store/metadata` was restored along with the
  packages. Retry the baseline without caching. Keep supply-chain checks enabled.
- Missing checks — inspect the instance trigger source, script tag, selected App
  repositories, grant scopes and trigger filters. Manual and fork runs post none.
  Check the failing runner's log tail in the instance details. Deterministic
  command failures have zero retries. A build failure skips typecheck.
- To stop delivery, inspect and then delete only the pilot trigger set with
  `DELETE /triggers/void-ci-pilot`. Let active runs finish or terminate them.
  Revoke the recorded grant with `DELETE /connections/github/grants/<grant-id>`
  and verify removal. After approval, remove the dedicated Worker and Workflow
  and verify both names are gone. Leave the shared GitHub App, Workers Builds,
  repository permissions for other services and GitHub Actions intact.
