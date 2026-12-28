# Release acceptance

Local verification and credentialed provider acceptance establish different
boundaries. Record which was performed for the candidate release; a passing
mock or local runtime test is not live deployment evidence.

## Local acceptance

Follow [Testing Void](../../TESTING.md) for builds, typechecking, lint and the
complete SDK/platform suite. Exercise the full packed-consumer matrix against
the actual public-package tarballs:

```sh
vp run build
VOID_PACKED_SUITE=full node .github/scripts/packed-consumer.mjs
```

The matrix tests npm and pnpm, public Vite, real initialization and frozen
reinstalls, all four Pages adapters, Markdown, development, preview, KV,
assets, hydration and navigation. Use the documented selectors for focused
reruns, not as a substitute for release coverage.

Use disposable PostgreSQL for concurrency and schema-compatibility checks.
Upgrade a populated database from the immutable previous runtime and verify
preserved users, projects and encrypted secrets before testing the old runtime
against the upgraded schema. An empty fresh database does not prove upgrade
or rollback compatibility. Respect the runtime safety floor after arming
deployment-admission or legacy Sandbox-drain protocols.

## Live signoff

Select a disposable account, domain, database and protected credentials for
these checks. Review the resource plan before provisioning; keep unrelated
account resources outside the test.

1. Run the gated [native Cloudflare suite](../../packages/void/test/e2e/README.md)
   on Workers Free. Include a Pages app and inspect data, logs, routing rules,
   failed-candidate secret rotation, rollback and an existing-Worker handoff.
2. Run the packaged `void platform install --plan`, review its account and
   resource names, then install into an eligible disposable platform account.
   Complete actual GitHub OAuth login and have a second developer connect and
   deploy an app.
3. Exercise the documented minimal runtime token, R2 uploads, D1/KV,
   queue/cron, AI and ISR. A health response alone is insufficient.
4. Interrupt and resume installation or upgrade. Recover local installation
   records on another machine, recreate a missing API Worker from the complete
   saved keyring, and verify existing project secrets still decrypt.
5. Verify compatible runtime rollback and roll-forward. For a legacy Sandbox
   installation, verify maintenance login, bounded draining, provider-side
   container termination and rejection of unsafe runtimes before restoring
   traffic.
6. Verify disable/enable and both uninstall retention modes. Check retained
   resources and confirm unrelated account resources remain intact.

Record the candidate commit, artifact digest, nonsecret resource identifiers,
results and times outside this reusable checklist. Keep credentials in the
secret manager. This document records a procedure, not a completed signoff.

## Sandbox acceptance

Before release, deploy a Sandbox app on a disposable platform installation with Containers access and on native Cloudflare. Miniflare stubs the container and pumps RPC streams itself, so these are the facts only Cloudflare can show. Record each result, and update the [Sandbox guide](../../docs/guide/sandboxes.md) where one differs from what it says.

- **WebSockets through dispatch.** `sandbox.fetch()` with a WebSocket upgrade reaches the app as a `101` through the dispatch Worker, and a real container's inactivity timeout doesn't stop a Sandbox while the relay holds an open socket.
- **Unread output.** Start a process that writes output forever and never read it. If Workers RPC pulls a transferred stream only as the app reads it, read output can count as use: set `OUTPUT_IS_ACTIVITY` in `sandbox/container.ts` and update the guide. If RPC pumps it eagerly, keep the shipped behavior, where only holds count.
- **Default image.** Record `node --version` and the tools in `cloudflare/debian-trixie`. Native keeps its Node.js 26 image until that image provides the version the guide promises.
- **Snapshots.** Restore a snapshot in a Sandbox of another container application of the same account, and record whether it works. Delete a container application and record whether its snapshots remain. Restore a snapshot under a different image and check the error. Time a snapshot and a restore at 1 GB and 10 GB.
- **`snapshotOnIdle`.** Check that an idle snapshot at those sizes finishes within the alarm, before Cloudflare's inactivity backstop stops the container, and whether that backstop can stop a container while its snapshot is taken. Run a command during a snapshot and record whether exec works then. Take an idle snapshot of a container restored from another snapshot, then delete the older one: record whether the new one is its child, since `409 SNAPSHOT_HAS_CHILDREN` would block replacing idle snapshots. Restore a snapshot of another image and record how the failure shows: whether `start()` throws, and whether `running` is false once exec or `setInactivityTimeout` rejects. The idle fallback starts without the snapshot when the container isn't running after a failed boot. It stays documented as experimental until this passes.
- **One controller per project.** Upgrade a platform with a running Sandbox from the previous release and deploy once. The new release's controller source differs, so that deploy updates the promoted controller: expect its Durable Objects to keep their storage and running containers, with their processes and WebSockets, to restart. Record what happens. Then redeploy with the same image: the Sandbox keeps its process, files and WebSocket. Change the image and confirm containers restart.
- **Apps deployed before the upgrade.** Before upgrading, deploy a Sandbox app with the previous release's SDK. After the upgrade, call `getSandbox()` from that deployment through its original binding, deploy once, then roll back to the pre-upgrade deployment and call it again.
- **Image change while a Sandbox runs.** Start a Sandbox with a running process and an open WebSocket, then deploy a different Sandbox image. While the deploy prerenders, the running Sandbox keeps its process and WebSocket, and the deploy's own `getSandbox()` calls reach a separate, empty Sandbox. At cutover running containers restart on the new image, the deployment's Worker reaches the project's controller through the rebound `__VOID_SANDBOX` binding with no code upload, and the candidate controller and its container application are gone. Record whether Cloudflare deletes a container application while containers started during prerender still run.
- **Interrupted deploy.** Start a deploy that changes the Sandbox image and stop its runner after upload. Running Sandboxes keep the live image throughout, and once recovery marks the deploy failed, its candidate controller and container application are gone.
- **Transfer, then delete.** Transfer a project with a running Sandbox to another owner, then delete the project before any other deploy. Deletion removes the controller and its container application, and neither owner's Sandbox concurrency stays held.
- **Snapshot restore.** Restore a snapshot after the upgrade and after a redeploy, in the same Sandbox and in another one.
- **Deploy time.** Time a Sandbox app's first deploy and an unchanged redeploy, against the previous release.
- **Outbound connections.** `connect()` from `cloudflare:sockets` in a managed Sandbox app, with the outbound network policy off and on.
- **WebSocket throughput.** Send 100 MB over a `sandbox.fetch()` WebSocket, and confirm a receiver more than 16 MiB behind is closed with `1013`.

## Email acceptance

Before enabling production email, verify the native and platform paths with live Cloudflare resources and disposable accounts:

- Route a shared sender and two project subdomains on one zone. Exercise unknown and disabled domains, BCC, plus tags, conflicting rules, concurrent add/remove, and sibling routes after project deletion.
- Reject cross-zone secret replay, forged project or domain claims, public access to the reserved tenant handler, expired capabilities, and unauthorized owner or administrator actions.
- Inject failures around provider writes and database commits. Kill and resume reconciliation, delay a provider response, fail cache publication, and verify both phases of secret rotation. Resolve an uncertain write only after proving or attesting its outcome.
- Verify concurrent recipient-attempt quotas, duplicate and conflicting idempotency keys, partial batches, month rollover, provider refusals, and unknown outcomes.
- Test oversized and stalled tenant responses, truncated MIME, excessive frames, and concurrent dispatch. Measure memory use under adversarial payloads.
- Confirm that provider acceptance, forwarding and reply outcomes, blocked actions, lost responses, and crashes around attempt recording remain visible without replaying a successful recipient.
- Exercise scoped tokens, routing and Sending permissions, plan refusals, real MIME and recipient limits, and original-event failure behavior against Cloudflare.
- Confirm native Workers Free routing and verified sends, plus the paid Sending opt-in. Apps without email must emit no paid binding or entitlement probe.

## Artifacts

Before advertising Artifacts on a release that changes it, verify on a disposable platform with `void platform feature artifacts on`:

- Deploy an app with two `cloudflare.artifacts` bindings into the dispatch namespace. This is the first live proof that a dispatch-namespace upload accepts an `artifacts` binding to a namespace that does not exist yet; the unit and integration suites only check the upload metadata.
- From the deployed app, create, fork and delete a repository, mint read and write tokens, clone and push with Git, and revoke a token. Confirm a second project cannot see the first project's repositories.
- Transfer the project to another owner and confirm every token issued before the transfer stops working after the cleanup job runs.
- Delete the project. Confirm its repositories and namespaces are gone, and that the cleanup job retried until Cloudflare finished deleting the repositories.
- Confirm an app without Artifacts gets no binding, and that a runtime token without Artifacts Write fails the upgrade preflight with the permission named.

## AI Search

Before advertising AI Search on a release that changes it, verify on a disposable platform, in an account without an AI Search service token, with `void platform feature ai-search on`:

- Deploy two projects that bind `cloudflare.ai_search_namespaces` and open an index with the same name. Add an item in each and confirm neither project can find, list or open the other's. A Worker in a dispatch namespace was confirmed to accept the binding, and to stay in its namespace, outside an installed platform.
- From one project, call `create({ type: 'r2', source: '<a bucket in the account>' })` and confirm Cloudflare refuses it.
- Deploy again, rename the binding and roll back. Confirm the items are still found.
- Delete a project. Confirm its indexes and namespace are gone.
- Confirm an app without AI Search gets no binding.
- With a runtime token that has no AI Search access, confirm the upgrade preflight stops and names **Account → AI Search → Write**. The preflight only lists namespaces and service tokens, so a read-only token can pass. Verify Write access by deploying a new project and deleting it.
- Confirm the upgrade refuses an account with an AI Search service token.

## Pipelines

Before advertising Pipelines on a release that changes it, verify on a disposable platform with `void platform feature pipelines on`:

- Deploy a new project that uses `void/storage` and binds a pipeline. Its first deploy creates the bucket and the sink together, which was only tested against a fake API. Confirm Cloudflare accepts the key for a bucket that new.
- Send events and confirm a file appears under `pipelines/` in that project's bucket, and in no other.
- Replace the R2 key with an upgrade, wait for the next hourly run, then revoke the old key. Confirm that the pipeline is still running and new files appear. Cloudflare documents that a pipeline keeps its sink's old key until it's updated, and this was only tested against a fake API.
- Delete the project while it still sends events. Confirm its stream, sink and pipeline are gone, then its bucket and every file in it once the background cleanup has run.

## Vectorize

Before advertising Vectorize on a release that changes it, verify on a disposable platform with `void platform feature vectorize on`:

- Deploy a new project whose index has `metadata_indexes`, on the platform and with `--platform cloudflare`. Confirm its first deploy succeeds. It adds the metadata indexes right after creating the index, and Cloudflare doesn't say how soon a new index accepts them.
- Deploy two projects with the same `index_name`. Add a vector in each and confirm neither project's query finds the other's.
- Filter by a property from `metadata_indexes`. Add another property, deploy, and confirm it filters vectors added afterwards.
- Change `dimensions` and deploy. Confirm the deploy stops and the old vectors are still found.
- Delete a project and confirm its index is gone.

## Dynamic Workers

With the outbound network policy on, deploy a project that loads a Dynamic Worker without `globalOutbound`. Confirm its `fetch()` to a denied host gets a `403`. Cloudflare doesn't document that an outbound Worker covers loaded code, so check it again on each release that changes either.

## Analytics Engine

Before advertising Analytics Engine on a release that changes it, verify on a disposable platform with `void platform feature analytics-engine on`:

- Deploy an app whose `dataset` is 64 characters long, the most Void accepts. With the project's ID in front, the name on Cloudflare has 82. Cloudflare documents no limit, so confirm that the deploy succeeds.
- Write an event and find it with the SQL API under that full name. Cloudflare can't delete a dataset, so its events stay for three months.

## AI Gateway logging

On a disposable gateway with logging enabled, send identifiable test requests through a linked project after its logging policy has propagated.

- **A.** In `metadata` mode, exercise both Workers AI binding methods, `run` and `toMarkdown`. Confirm that each has a gateway log entry with neither a request nor a response body.
- **B.** In `off` mode, confirm that the binding call still appears in `aiGatewayRequestsAdaptiveGroups` with the metadata and cost used for metering.
- For provider-native calls, check that `full` records a body, `metadata` records an entry without bodies, and `off` records no log entry.

Allow up to five minutes for log entries and fifteen minutes for analytics before evaluating the result. Record the evidence with the release. The [policy decision table](./design-docs/0094-ai-gateway-logging-policy.md#live-checks-a-and-b) describes the consequences of each binding result.

## Security audits

Use the [staging smoke procedure](../scripts/security-smoke-test.md) for a live scan. Check the workflow result for the candidate and environment in question. A successful default-model scan covers only that model and credential path. Verify provider-specific paths separately when changing them, including copying full-size engine images to an operator registry, Unified Billing and BYOK, and the disposable runtime copy. Keep provider and distribution signoff with the release owner, including image and binary redistribution, notices, naming, and customer data terms.
