# Void CI pilot

The Worker script is `ci-void`. Its Workflow keeps the name `void-ci-pilot` so
existing runs and caches stay associated with the same Workflow.

The Worker runs the two Linux jobs from [ci.yml](../../.github/workflows/ci.yml) on
`workflows/node` with four vCPUs. After installation one runner builds the
workspace and typechecks it in place. A second runner builds core and runs
unit tests in parallel. The first runner records when artifact validation
passes so a typecheck failure still leaves the build check green.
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
jq 'del(.workflows)' .wrangler/bootstrap.json > .wrangler/script-only.json
"$wrangler" deploy --dry-run --config .wrangler/script-only.json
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

1. Select the approved account with `CLOUDFLARE_ACCOUNT_ID`. For a separate login,
   run `"$wrangler" auth create void-ci-pilot` once, then
   `export CLOUDFLARE_AUTH_PROFILE=void-ci-pilot` in the operator shell. Check
   `"$wrangler" whoami --account "$CLOUDFLARE_ACCOUNT_ID"`. Use an operator with Workers
   edit and Workflow management access. Only trusted operators should be able to
   create Workflow instances. API callers control their payloads and can choose
   instance IDs. The Workflow cannot inspect the authoritative trigger inside `run`.
2. Use an authenticated operator client for the Cloudflare API. All paths below
   are relative to `https://api.cloudflare.com/client/v4/accounts/<account-id>`.
   Keep credentials, OAuth codes and state out of the checkout, runner variables,
   command history and logs. Verify that the Worker and Workflow names are unused.
   Stop on any collision.
3. Upload the script with `"$wrangler" deploy --config .wrangler/script-only.json`.
   Omitting the Workflow binding on this first upload prevents Wrangler from
   creating an ordinary Workflow with an immutable type. The script has no
   public endpoint, GitHub binding or automatic trigger.
4. Confirm `GET /workflows/void-ci-pilot` still returns Workflow not found. Send
   `PUT /workflows/void-ci-pilot` with the body from `node registration.mjs | jq .workflow`.
   Read it back and verify type `ci`, script `ci-void` and class `CI`. Check
   `GET /workflows/void-ci-pilot/versions` for a version before starting a run.
   For later manual-only revisions use `"$wrangler" deploy --config .wrangler/bootstrap.json`.
   This preserves the Workflow type and run history. Leave the SCM binding out
   until the repository grant is approved.

## Baseline and caching

Before enabling GitHub delivery, use the same full SHA as a successful main
push on GitHub Actions. For an uncached baseline, explicitly disable caching.
Set `instance_id` to the ID returned by the trigger.

```sh
sha=86cf879704bdc9248337f1ce1b87820dc01a1f73
"$wrangler" workflows trigger void-ci-pilot "$(jq -nc --arg sha "$sha" '{sha,cache:false}')"
"$wrangler" workflows instances describe void-ci-pilot "$instance_id" --json
```

Manual runs never post checks. Pass just `{ "sha": "<full SHA>" }` for normal
cached runs. The Workflow reports `dependenciesCached` for the pnpm fetch,
`installCached` for the frozen install, and Vite+ task counts under `tasks.build`
and `tasks.core`. A missing task summary is reported as `null`.

- The four fetch inputs pin Node, pnpm and the dependency graph. The job caches
  the Node and pnpm binaries, pnpm store and registry metadata. The frozen offline
  install recreates all workspace links. Only that command uses `GITHUB_ACTIONS=true`
  to skip the root prepare hook's redundant core build. The jobs use the installed
  workspace `vp` and verify its version against the catalog.
- The fetch uses `cache: "auto"`. The install caches the whole workspace, including
  nested pnpm links, against the full source tree, tools and store. Each job
  restores the current checkout's Git metadata separately. A source edit
  invalidates the install but can reuse the dependency fetch.
- Main, PR and manual dependency caches have separate keys. A main push whose SHA
  still matches the public main tip uses `VP_REMOTE_CACHE=read-write`. Other runs
  default to `read`. Leave `VP_REMOTE_CACHE_URL` unset for the managed endpoint.
  Vite+ caches `build:all` and `build:core`. The two job runners always execute,
  including artifact checks, typechecking and the unit test suite.
- The build runner uses Playwright's `install-deps chromium` to install Linux
  libraries for the image playground's prerender. Miniflare downloads Chrome.
  Browser integration tests stay on Actions. Unit runs under `tini -s` so the
  container reaps orphaned processes during server shutdown tests.

### Benchmark without GitHub delivery

For a one-time cache seed, get approval and verify the exact SHA of a trusted
main push independently. Deploy the manual-only config with a temporary
`--var MAIN_REPLAY_SHA:"$sha"` and trigger with `{ "sha": "<full SHA>", "replayMain": true }`.
The Worker rejects an unapproved replay. Immediately after the run, redeploy
the same config without the variable and confirm it is absent. Never set the
variable in the checked-in config. Keep forks disabled and API access restricted.

Repeat the SHA with default read-only settings for the warm measurement. Use a
different commit with the same lockfile and toolchain for the incremental run.
Verify the cache flags and remote hit counts as well as the check results.

## Connect GitHub

1. Verify the existing Workers and Pages App covers `voidzero-dev/void`. A GitHub
   repository admin must approve the account connection. Check
   `GET /connections/github`. If necessary, request
   `GET /connections/github/auth/authorize?redirect_uri=https%3A%2F%2Fdash.cloudflare.com%2Fpages%2Finstallations%2Fgithub`,
   open the returned authorization URL and complete the callback through
   `GET /connections/github/auth/callback` with the returned code and state.
   Check `GET /connections/github/repos` for this repository, paging as needed.
2. Read `result.default_environment.script.tag` from
   `GET /workers/services/ci-void`. Set `SCRIPT_TAG` to this value and export
   it locally. Inspect existing grants with
   `GET /connections/github/grants?script_tag=<script-tag>`. A POST replaces the
   existing scopes. Review `node registration.mjs | jq .grant` and verify the tag
   has replaced the placeholder. Send that body to `POST /connections/github/grants`.
   Save the grant ID for rollback. Anonymous public checkout requires no token.
   The binding only writes checks. The grant also allows webhook delivery.
3. Deploy `"$wrangler" deploy --config wrangler.json`. Recheck Workflow type.
   Inspect `GET /triggers/ci-void` before replacing any triggers. Use
   `node registration.mjs | jq .triggers` as the body for
   `PUT /triggers/ci-void`. Read back all four filters. A fork event can start
   a Workflow, but it exits before checkout, cache access or check publication.

## Validate on the service

- Compare the GitHub event SHA, checked-out SHA and check target. GitHub Actions
  may run on a synthetic PR merge commit. Use main pushes for identical inputs.
  Measure build through typecheck and unit separately. Include shared setup once
  when computing wall time. Record queue time separately.
- Run the same SHA in a fresh workspace and check the Vite+ remote hit counts.
  The main push and manual runs share Vite+ entries but use separate dependency
  caches. Record shared setup time, both runner durations and cache modes.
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
  `DELETE /triggers/ci-void`. Let active runs finish or terminate them.
  Revoke the recorded grant with `DELETE /connections/github/grants/<grant-id>`
  and verify removal. After approval, remove the dedicated Worker and Workflow
  and verify both names are gone. Leave the shared GitHub App, Workers Builds,
  repository permissions for other services and GitHub Actions intact.
