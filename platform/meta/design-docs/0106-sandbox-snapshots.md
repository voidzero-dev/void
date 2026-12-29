---
title: Sandbox snapshots
status: proposed
created: 2026-12-16
---

# Sandbox snapshots

Background: [managed Sandbox restoration](./0082-managed-sandbox-restoration.md) and the
[Sandbox guide](../../../docs/guide/sandboxes.md). `api/src/` means `platform/packages/api/src/`,
and `sandbox/` means `packages/void/src/runtime/sandbox/`.

Phases 1 and 2 are built. [As built](#as-built) lists where the implementation differs from the
proposal below. This record stays proposed, and `snapshotOnIdle` experimental, until the live check
in [Verification](#verification) passes in release acceptance.

## Problem

A Sandbox's files last only as long as its container. Idle stops, crashes and restarts all lose
them, and the guide tells apps to copy anything they need into a database, KV or R2. Restoring a
prepared environment (installed dependencies, a cloned repository, build caches) therefore means
writing custom R2 backup code and replaying it on every cold start.

Cloudflare Containers can now snapshot a running container's root filesystem and start a new
container from that snapshot. This record proposes exposing that through `void/sandbox` instead of
building R2 backups.

## What Cloudflare offers

Snapshots were checked against Cloudflare's docs and `@cloudflare/workers-types` 5.20261210 in
December 2026. They are in public beta.

|                     |                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create              | `ctx.container.snapshotContainer({ name? })` returns `{ id, size, name? }`. It throws if the container isn't running.                                                                                                                                                                                                                       |
| What's captured     | The writable root filesystem. Memory, running processes and mounted filesystems aren't captured. A restored container runs its entrypoint again.                                                                                                                                                                                            |
| Restore             | `ctx.container.start({ containerSnapshot: { id } })`. This can't be combined with `image`. Restoring "including from another Durable Object" is supported.                                                                                                                                                                                  |
| Image               | "A snapshot is tied to the image it was created from." After an image changes, new snapshots must be taken.                                                                                                                                                                                                                                 |
| Scheduling          | Needs the `durable_object` scheduling policy. Native (`sandbox/config.ts`) and managed (`api/src/provisioning/containers.ts`) applications already use it.                                                                                                                                                                                  |
| Retention           | An implicit 30-day TTL that each restore resets. There's no custom TTL yet.                                                                                                                                                                                                                                                                 |
| Limits              | 20 GB per snapshot. No count limit or account-wide storage limit is documented.                                                                                                                                                                                                                                                             |
| Price               | Free during the beta. GA pricing hasn't been announced.                                                                                                                                                                                                                                                                                     |
| List, get, delete   | Not in the Worker API. REST and `cf` only: `GET`, `GET /{id}` and `DELETE /{id}` on `/accounts/{account}/containers/snapshots`. Listing filters by `application_id`. Delete can return `202` (still running), `409 SNAPSHOT_HAS_CHILDREN` and `409 SNAPSHOT_IN_USE` (with `expires_at`). Changes take up to a minute to appear in listings. |
| Directory snapshots | `start()` accepts `directorySnapshots`, and the types define `ContainerDirectorySnapshot`. But no Worker method creates one, and the docs don't mention them.                                                                                                                                                                               |

**Missing:**

- Worker-side list and delete. The platform must hold a token, and a native Worker can't delete.
- A custom TTL.
- Pricing.
- A documented answer to whether any Durable Object in the account can restore any snapshot id, across applications.
- Whether deleting a container application deletes its snapshots.

The last two decide the scoping below and are part of [acceptance](#verification).

## What we'd build

### API

There are three additions to `void/sandbox` and no new configuration.

```ts
import { defineHandler } from 'void';
import { deleteSandboxSnapshot, getSandbox } from 'void/sandbox';
import type { SandboxSnapshot } from 'void/sandbox';

// Prepare once, then snapshot.
export const POST = defineHandler(async (c) => {
  const sandbox = await getSandbox('template');
  await sandbox.run(['git', 'clone', 'https://github.com/example/app', '/workspace/app']);
  await sandbox.run(['npm', 'ci'], { cwd: '/workspace/app' });
  const snapshot: SandboxSnapshot = await sandbox.snapshot({ name: 'app-deps' });
  // { id: 'snap_…', size: 412_000_000, name: 'app-deps' }
  return c.json(snapshot);
});

// Start any Sandbox from it. The snapshot is restored on the next container start.
export const PUT = defineHandler(async (c) => {
  const { snapshotId, user } = await c.req.json<{ snapshotId: string; user: string }>();
  const sandbox = await getSandbox(`user-${user}`, { snapshot: snapshotId });
  const result = await sandbox.run(['npm', 'test'], { cwd: '/workspace/app' });
  return c.json({ exitCode: result.exitCode });
});

export const DELETE = defineHandler(async (c) => {
  await deleteSandboxSnapshot(c.req.param('id'));
  return c.body(null, 204);
});
```

- `sandbox.snapshot(options?: { name?: string }): Promise<SandboxSnapshot>`. It starts the container if it isn't running, the same as every other operation.
- The new `getSandbox()` option `snapshot?: string` says which snapshot the next container start restores, in place of the image. Like `enableInternet`, it takes effect on the next start. A running container is not replaced.
- `deleteSandboxSnapshot(id: string): Promise<void>`.
- `SandboxSnapshot` is `{ id: string; size: number; name?: string }`, the handle Cloudflare returns.
- Errors reuse what exists:
  - `SandboxLimitError` with a new reason, `snapshots`, for the snapshot quota.
  - `SandboxUnavailableError` for a snapshot this app can't use: unknown, deleted, expired, from another project, or from a different image.
  - `TypeError` for a malformed id.

**Container snapshots only.** Directory snapshots have no way to create one from a Worker and no
docs. A container snapshot already covers `/workspace` and installed packages. If Cloudflare
documents directory snapshots, a `snapshot({ dir })` option can be added later without breaking
this API.

### Managed platforms: ownership and validation

On a managed platform every tenant's snapshots live in the platform's one Cloudflare account. A
snapshot id is a bearer handle: any Durable Object in that account can probably restore it. So the
id an app passes must be checked against a platform record before the controller restores it.

A new table, `sandbox_snapshots`:

| Column                                   |                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `id`                                     | Cloudflare snapshot id, the primary key.                                                               |
| `project_id`, `deployment_id`, `user_id` | The owner. Snapshots belong to the project and stay usable from later deployments with the same image. |
| `image`                                  | The image digest the snapshot came from. A restore must match the deployment's image.                  |
| `name`, `size`                           | From Cloudflare.                                                                                       |
| `state`                                  | `pending`, `ready` or `deleting`.                                                                      |
| `created_at`, `expires_at`               | `expires_at` is 30 days after creation or the last restore.                                            |

The flow goes through `SandboxControl` in `api/src/sandbox-control.ts`, the controller's existing
authority binding, whose props carry the deployment identity:

1. **Create.** The controller calls `control.reserveSnapshot()`. That checks the project's quota and inserts a `pending` row with a generated reservation id. The controller then calls `snapshotContainer()`, and finally `control.commitSnapshot(reservation, { id, size })`, which fills in the id and marks the row `ready`. If the snapshot succeeds but the commit fails, the snapshot is orphaned; the sweeper deletes it (see [Cleanup](#cleanup)).
2. **Restore.** `getSandbox(id, { snapshot })` stores the id with the other options (`configure`). In `beforeStart`, the controller calls `control.authorizeSnapshot(id)`. That succeeds only for a `ready` row of the same project whose `image` matches this deployment and that hasn't expired. It then extends `expires_at`. The controller starts with `containerSnapshot` instead of `image`. A denial fails the start with `SandboxUnavailableError`, and nothing is reserved.
3. **Delete.** `deleteSandboxSnapshot(id)` goes over the `__VOID_SANDBOX` binding to `control.deleteSnapshot(id)`. That checks the owner, marks the row `deleting`, and calls the REST `DELETE` with the platform token. The token already needs Containers Edit (`assertManagedSandboxEntitlement`).

The app still never sees the Durable Object namespace, the control binding or the token.
`SandboxCapability` gains `snapshot`, and `SandboxService` gains `deleteSnapshot`. Both are
checked the same way as the existing operations.

Startup also changes: `SandboxContainer.setup()` passes either `image` or `containerSnapshot`.
For `cloudflare/debian-trixie`, `initialize()` still installs the helper after a restore, because
the entrypoint runs again. It's idempotent.

### Native Cloudflare

An app on its own account has no other tenant to protect, so the generated
`VoidPlatformSandbox` passes ids straight to `start()` and records nothing.

- `snapshot()` calls `ctx.container.snapshotContainer()`.
- `deleteSandboxSnapshot()` can't work from a Worker without an API token. It throws `SandboxUnavailableError`, naming `cf containers snapshots delete <id>` and the 30-day expiry. This is the one behavior difference between native and managed. Adding a token secret to native config is listed under [ideas we're not building](#ideas-were-not-building).
- **Workers Free stays unaffected.** Snapshots add no binding, no entitlement probe and no build step. Only apps that already use Sandboxes, which need Workers Paid, can call them.
- `SandboxNativeContainer` (`sandbox/container.ts`) gains `snapshotContainer` and the restore option, so consumers on workers-types 4.x keep compiling.

### Limits and quotas

These are new plan limits, next to `sandboxMaxConcurrentInstances` in
[installation plans](./0090-installation-plans.md):

| Limit                     | Recommended default | Enforced at                                                                                                                                                              |
| ------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sandboxMaxSnapshots`     | 10 per project      | `reserveSnapshot` counts `pending` and `ready` rows.                                                                                                                     |
| `sandboxMaxSnapshotBytes` | 20 GB per project   | `commitSnapshot`: the size is known only after creation. If the total goes over, the new snapshot is deleted and the call rejects with `SandboxLimitError('snapshots')`. |

Cloudflare's 20 GB per-snapshot limit applies on top. Snapshots are free during the beta. When
GA pricing arrives, administrators can lower these limits. Usage counters for snapshot storage are
out of scope until there's a price.

### Cleanup

- **Project deletion** deletes every row's snapshot through the REST API, then the rows. It runs with the existing Sandbox cleanup in `api/src/provisioning/cleanup.ts` and retries the same way.
- **Deployment eviction** leaves snapshots alone while any live or retained deployment of the project uses the same image, because they belong to the project. Once none does, they can't be restored, so evicting the last deployment with that image deletes them.
- **Sweeper.** The existing scheduled `retrySandboxControllerCleanup` pass also does this:
  - It lists `/containers/snapshots?application_id=` for each managed Sandbox application, and deletes ids with no `ready` row that are older than an hour (failed commits).
  - It deletes rows whose snapshot returns `404` (expired).
  - It retries `deleting` rows:
    - `202`: try again on the next pass.
    - `409 SNAPSHOT_IN_USE`: retry after `expires_at`.
    - `409 SNAPSHOT_HAS_CHILDREN`: delete the listed children first, if this project owns them.
- **The 30-day TTL bounds every leak.** If cleanup fails, or an older platform doesn't know about snapshots, nothing outlives 30 days after its last restore.

### Snapshot before an idle stop (phase 2)

`getSandbox(id, { snapshotOnIdle: true })` takes a snapshot in `alarm()` just before the idle stop.
The next start of the same Sandbox id restores it automatically, which makes files survive idle
stops.

- **Semantics.**
  - Only the idle stop snapshots. `destroy()`, crashes, admission denials and budget stops don't.
  - Each Sandbox id keeps one automatic snapshot. The new one replaces the old one after it succeeds.
  - `destroy()` discards the automatic snapshot: an app destroys a sandbox to drop its files.
  - The automatic snapshot wins over an explicit `snapshot` option, since it descends from it. The explicit one seeds only the first start, and is the fallback when the automatic one can't be restored or descends from another `snapshot`.
- **Opt-in.** It's off by default, because it changes what an idle stop means and uses quota.
- **Cost.**
  - The container keeps running, and billing, while the snapshot is taken, which can take a while for a large filesystem.
  - It counts toward `sandboxMaxSnapshots` and `sandboxMaxSnapshotBytes`. The snapshot it replaces doesn't: reserving and committing the new one leave the old one out, and the commit marks it `deleting` in the same transaction. Otherwise a project at its limit would lose its files at the next idle stop.
  - The alarm must finish within its time limit.
  - If the snapshot fails, the stop goes ahead and the previous automatic snapshot stays.
- **Not a lifecycle hook.** On managed platforms no app code runs in the controller. A hook would mean calling back into the tenant Worker during an alarm, with no request to attribute it to.

It ships after explicit snapshots are proven in live acceptance.

### Rollback and older platforms

- **New SDK, older platform.** The old `SandboxCapability` rejects `snapshot` as an unsupported operation. The old `validateSandboxOptions` rejects the `snapshot` option as `Unsupported Sandbox option: snapshot`, so an old controller never silently starts from the image instead. The SDK turns both into `SandboxUnavailableError`: "This Void platform doesn't support Sandbox snapshots. Upgrade it and redeploy."
- **Rolling back to an older deployment.** Its controller has no snapshot support. Rows and snapshots are left alone, and a later deployment can use them again.
- **Platform downgrade.** The table is additive, so the previous version's schema digest in [`compatibility.json`](../../packages/api/drizzle/compatibility.json) needs the new table recorded as tolerated. A downgraded platform doesn't sweep or delete snapshots. They expire within 30 days.
- **Existing installations.** No data to migrate. The plan limits take their defaults.

## Now

| Today                                                                                        | With snapshots                                                                                                  |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Files are lost on every idle stop, crash and restart. The guide says to save them elsewhere. | A Sandbox can start from a saved filesystem. With phase 2, idle stops keep files.                               |
| Apps tar directories into R2 themselves, then download and unpack them after each start.     | One call to save, one option to restore. Cloudflare stores the data, outside the app's R2 quota.                |
| Restoring means a cold start, then the restore, then reinstalling dependencies.              | The container boots from the restored filesystem. Dependencies installed before the snapshot are already there. |
| Nothing for a platform to track or clean up.                                                 | A table, two plan limits and a sweeper.                                                                         |
| The same on native and managed.                                                              | The same, except `deleteSandboxSnapshot()` on native.                                                           |

## Verification

Live acceptance on a test account, before implementation is accepted:

1. Restore a snapshot from a Durable Object in a **different container application** with the same image. If this fails, snapshots are per deployment: they can't survive redeploys, and the record changes before implementation.
2. Delete a container application and check whether its snapshots survive. If they're deleted, deployment eviction becomes snapshot cleanup for that deployment.
3. Restore across a `cloudflare/debian-trixie` platform image update to confirm the "tied to the image" error, and record its message for the SDK's mapping.
4. Measure snapshot time and restore start time for a 1 GB and a 10 GB filesystem, for the phase 2 alarm budget.

Tests go through the real controller in the Miniflare harness (`api/test/unit/sandbox-controller-*.test.ts`), with `snapshotContainer` and `start` stubbed:

- quota;
- another project's id;
- a mismatched image;
- a failed commit picked up by the sweeper;
- a restore extending `expires_at`.

## Decision

Approved as listed:

1. The API: `sandbox.snapshot()`, `getSandbox(id, { snapshot })`, `deleteSandboxSnapshot(id)` and `SandboxSnapshot`. Container snapshots only.
2. Snapshots belong to the project, not the deployment, subject to verification item 1.
3. `deleteSandboxSnapshot()` throws on native Cloudflare instead of needing an API token.
4. The new persisted data: the `sandbox_snapshots` table, and the plan limits `sandboxMaxSnapshots` (default 10 per project) and `sandboxMaxSnapshotBytes` (default 20 GB per project).
5. `SandboxLimitError` gains the reason `snapshots`.
6. Snapshot-before-idle as an opt-in `snapshotOnIdle` option, not a lifecycle hook. It ships only if the live check shows a snapshot fits the alarm's time budget.

## As built

**Saved files come back after any deploy, until the sandbox is destroyed or the app asks for a
different image.** This replaces every rule above that ties a restore to the deployment's image, on
native Cloudflare and on platforms. A snapshot carries its own image, so what a deploy did to that
image since doesn't matter. The proposal refused such a snapshot. That lost files whenever an image
was updated, and on native, where each deploy builds the Dockerfile again, it could have lost them
at every deploy. The cost: such a sandbox keeps its image's old tools until it's destroyed.

- The platform authorizes a restore by project, state and expiry. It returns the `image` it stored, which the controller needs for the entrypoint and the helper. Controllers from 1.21 use their own image for both and send it, so they only get a snapshot of that image.
- An idle snapshot is saved with what its files descend from: a `snapshot` id, `image/<name>` for an image from `sandbox.images`, or nothing for the default. A start that asks for something else skips it but keeps it, until the next idle stop replaces it.
- Releases up to 1.21 support only the default image and read one storage key, `__voidSandboxIdleSnapshot`. Idle snapshots of a named image are stored under `__voidSandboxNamedIdleSnapshot`, so 1.21 neither restores nor replaces them.
- If a container with a named image is running when the app is downgraded, 1.21 can save it. The snapshot under the second key is then outdated, also if 1.21 has replaced the newer one with a snapshot of the default image. To detect this, a start stores the ID of the snapshot under the first key in `beside`. If the ID is different when the snapshots are read again, the snapshot under the second key is discarded. Stopping without a save removes `beside`.
- 1.21 records the default image for every snapshot it takes. For snapshots that 1.21 may have taken, this release uses the image of the seed.

Both phases were built together. Where the code differs from the proposal:

- **Table keys.** `id` is the reservation id, and Cloudflare's id is a unique `snapshot_id` column, filled in on commit. A reservation exists before Cloudflare has an id, so the id can't be the key. `image` is the reference the sandbox started from: a digest-pinned image, or `cloudflare/debian-trixie`. Rows have no foreign key to `projects`, so they outlive project deletion until the sweep deletes their snapshots.
- **Repeated commits.** A controller whose commit times out retries it once. The platform answers a repeated commit of the same reservation with the first one's outcome, so a snapshot it already recorded isn't lost or orphaned against the limits.
- **Over the storage limit.** `commitSnapshot` marks the row `deleting`, deletes the snapshot at once, and removes the row when Cloudflare confirms. If the delete can't finish, the sweep retries it.
- **Project deletion** marks every row `deleting` in `cleanupCriticalResources`, and the scheduled sweep deletes the snapshots, at most 200 per pass. Teardown makes no snapshot API calls, so it stays inside its subrequest budget.
- **No eviction cleanup and no account listing.** Two of the proposed sweeper jobs are left to Cloudflare's 30-day expiry:
  - snapshots of an image no remaining deployment uses;
  - a snapshot whose commit never reached the platform.

  Both are rare, bounded by the expiry, and still counted by Cloudflare, not by the plan. Finding them would need a per-application listing on every sweep, with listings that lag by up to a minute.

- **The sweep** runs with `retrySandboxControllerCleanup` in the hourly pass:
  - it drops reservations older than an hour and `ready` rows past `expires_at`;
  - it retries `deleting` rows, treating `2xx` and `404` as deleted and `409` as "try again next pass";
  - it drops `deleting` rows past `expires_at`, which Cloudflare has removed by then.
- **`deleteSandboxSnapshot()` resolves once the platform accepts the delete.** The row is `deleting` and can't be restored. If Cloudflare answers `409`, the sweep finishes the delete later.
- **`snapshot` is a sandbox option**, so every container start of that sandbox restores it, not only the next one. It's stored with the other options and compared by `getSandbox()` like them.
- **Idle snapshots** are stored in the sandbox's Durable Object storage. Only the newest is kept. The controller names the previous one when it reserves and commits the new one, so the previous one counts toward neither limit then. Reservations and commits take the same per-project advisory lock, so concurrent commits can't pass the storage limit. An idle snapshot is stored with the `snapshot` option its container started from, and wins over that option while the option is unchanged. The option can change while the container runs, and `getSandbox()` replaces every option on each call, so a start skips an idle snapshot of another `snapshot` but keeps it: the next idle stop replaces it, and a call site that passes other options in between loses nothing. One from another image is skipped and kept the same way. One the platform refuses, because it expired, is skipped and kept the same way, so the next idle stop names it as replaced and it stops counting. When the container doesn't come up from it, the controller asks Cloudflare why, through `monitor()`, which still answers after the container stopped. Only a snapshot that's gone lets the sandbox start from the `snapshot` option or the image instead, and discards the idle snapshot. Any other failure, such as a disk that's too small or no capacity, fails the start and keeps the files, because an empty sandbox would replace them at its next idle stop. A disk that was too small is remembered, since Cloudflare takes up to a minute to refuse it. `destroy()` discards it, including when the app destroys the sandbox while the alarm is taking it. Turning `snapshotOnIdle` off keeps it, for the same reason a call without `snapshot` does; `destroy()` still discards it. The controller deletes the replaced one after the save. A discard that fails is retried at the next save or stop. Use during the snapshot cancels the stop and keeps the snapshot.
- **One run at a time.** A run lasts from a start until a stop begins. Answers can arrive later than that: Cloudflare's reason for a refused start, an admission check, or a snapshot. So the lifecycle checks that its run isn't over after each wait, right before it writes storage or touches the container. Stops run one after another. A start waits for the stop before it, and finishes one that failed. Cloudflare gets 30 seconds to confirm a stop. `destroy()` forgets the idle snapshot before it stops the container, so the files can't come back when it fails halfway.
- **Only `destroy()` drops a save in progress.** When a run ends for another reason, its idle snapshot still completes, and the next start waits for it, up to 30 seconds for Cloudflare to finish the snapshot.
- **One saved copy always works.** The new copy goes on the sandbox's discard list as soon as it's taken. Once the platform has recorded it, one storage write points the sandbox to it, takes it off the list and puts the last copy there instead. The sandbox works through that list after each save and each stop, except for a copy that's still being saved, and takes an id off only once its delete is done. So a crash, a restart or a lost answer leaves the last copy in use and the new one to be cleaned up. A platform that deleted the last copy in the commit left the sandbox without any when the answer got lost. The cost: an answer that's lost twice also loses the changes since the last copy.
- **Snapshots build on each other.** A snapshot of a restored container stores only what changed. Cloudflare reports only that size, and refuses to delete a snapshot while another is built on it. So each row stores its parent, which the controller knows from the run's start, and the disk it was taken on.
  - **Limits.** A copy's files are those of its parent and its own size, but never more than its disk held. Cloudflare reports how much a copy wrote, not what it replaced. So a copy is taken to hold its own layer and then the ones below, newest first, and each layer counts for the most that one copy holds of it. It can count too little when copies replaced different parts of what they share. Without the chain, 3 GB of files counted as 141 bytes. Without the cap, a sandbox that rewrites 500 MB between stops would fill 20 GB after 40 stops. The cap applies to each layer, not only to the copy, or a move to a larger disk would bring that history back. Cloudflare stores the full chain, and no call shortens one. That's the platform's cost until `destroy()`. The disk stays unknown when an older controller doesn't send it, and then nothing caps the count. The deployment's own size can't stand in: `getSandbox()` can ask for a larger one.
  - **Expiry.** A restore renews the rows of the whole chain, and a row stays while another is built on it. A parent that has expired itself is marked `deleting` then, so it stays only for the ones built on it and can't be restored. Cloudflare says a restore renews the restored snapshot, but not whether it renews its parents. If it drops one, the restore fails as a snapshot that's gone. Until that's known, `snapshotOnIdle` stays experimental.
  - **Sweep.** It only asks for a snapshot with nothing built on it, so a chain goes from its newest copy, and each delete frees the one below. The delete that was asked for first goes first, and one that others are built on keeps its place. One that Cloudflare refuses is due again almost an hour later, behind those that wait already. A sweep takes one at a time, asks right before it whether a sandbox runs from it, and stops at a rate limit, an outage, a timeout or after two minutes. Those two minutes also limit the wait for Cloudflare. A run counter gets five seconds. If it doesn't answer, all deletes of its account are due again almost an hour later, so the sweep goes on with the other accounts. It asks for at most 200: Cloudflare allows an account's token 1,200 calls in five minutes, and deploys share them. The records of an expired chain go in one statement.
  - **Older rows.** A row from before this stores no parent and no disk, and neither does one that a rolled back platform wrote. It counts its own size. Cloudflare refuses to delete what it's built on, and that delete waits its turn. Nothing asks Cloudflare for its parent.
- **A snapshot in use isn't deleted.** On a real account, deleting the snapshot that a running sandbox started from made its next idle snapshot fail, and its work was lost without an error. The account's run counter now knows what each run started from. The controller sends it with every call after the container has started, and once more before a container restarts within a run, because it can then start from another snapshot. A call from before the restart can arrive after that, so each one also has the time of the start. The counter answers from what it last saved, without waiting for a heartbeat that is sending a usage event. A deleted snapshot can't be restored from then on, but it stays at Cloudflare until those runs have stopped, or for as long as a copy is built on it. A restore also holds it for 10 minutes, while its container comes up. Native can't do this, because the delete goes straight to Cloudflare, so the guide warns.
- **Idle saves of one sandbox share one slot.** Each save replaces the one before, so together they count as one snapshot, from the reservation on. Two sandboxes at the limit can therefore save at the same moment. `replaces_snapshot_id` has the ID of the sandbox's first save. Every later save gets the same value, so they stay together when one in between is deleted first. Toward the storage limit, the slot counts for the copy that adds the most. A new save has to fit without the copies it replaces, because the sandbox keeps only one of them.
- **Late and lost messages.** The controller, the platform's API and the account's run counter exchange messages that can arrive late, twice or not at all. Each fact has one side that decides it, and each message carries what the other side needs to recognize an old one:

  | Fact                                          | Decided by                                         | What the message carries                                                                                   | A late, repeated or lost message                                                                                                                                                                                                          |
  | --------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Which container runs, and from which snapshot | The controller. Its lease has `boot`.              | `started` and `heartbeat` carry the run's `generation` and `boot`: the time of the start and the snapshot. | The counter keeps the `boot` with the later time. The answer to a heartbeat changes only `admittedAt` in the lease.                                                                                                                       |
  | Whether a run may go on                       | The platform.                                      | The run's `generation`.                                                                                    | The counter refuses a run that has ended, and the controller drops an answer for one.                                                                                                                                                     |
  | Whether a snapshot is recorded                | The platform, in one transaction for each project. | `commitSnapshot` carries the reservation and Cloudflare's snapshot ID.                                     | A repeated commit returns the first result. A commit without a pending reservation returns `unavailable`. After two commits without an answer, the controller gives the reservation back, so a commit that arrives later records nothing. |
  | Which copy a sandbox keeps                    | The controller, in one storage write.              | `deleteSnapshot` carries the ID of a copy that it doesn't keep.                                            | The controller repeats it until it gets an answer. Until then, the platform counts the larger copy.                                                                                                                                       |

  `boot` has a time and not a number, because 1.21 removes it from the lease. After a downgrade to 1.21 and an upgrade, a number would start at 1 again, and the counter would ignore it.

- **Protection of a snapshot in use starts with the app's next deploy.** An older controller doesn't say what its sandboxes started from.
- **A requested snapshot that doesn't boot** rejects with `SandboxUnavailableError` instead of starting an empty sandbox. Cloudflare's docs allow a restore from another Durable Object but don't say whether another container application can restore it, so the platform keeps project ownership and fails clearly when one can't.
- **`snapshotOnIdle` is experimental** until [release acceptance](../release-acceptance.md#sandbox-acceptance) times large snapshots against the alarm.
- **Managed platforms serve each project's sandboxes from one controller**, so a managed sandbox normally restores in the container application that took its snapshot. See [0082](./0082-managed-sandbox-restoration.md#one-controller-per-project). A native app has one container application per Worker already.
- **Rollback.** The two plan limits come with a runtime manifest flag, `sandboxSnapshotLimits`. The CLI refuses a rollback to a runtime without it while a plan saves a non-default snapshot limit. Releases 1.16 and 1.17 already have `projectLimits` and reject unknown limit keys, so the new limits can't share that flag. The schema digest in `compatibility.json` is recorded at release, as for every additive table.
- **Older platforms.** The SDK maps every refusal an older controller can give to `SandboxUnavailableError` with "Upgrade it and redeploy": the unsupported `snapshot` operation, the unsupported `snapshot` and `snapshotOnIdle` options, and the missing `deleteSnapshot` RPC method.
- **The helper in a snapshot.** A restored sandbox runs the helper it was saved with, except with `cloudflare/debian-trixie`, where the platform's controller installs its own at every start. The SDK checks only the helper's protocol number: the 1.0.0 helper works with SDK 1.0.3, and another number fails every file operation with `SandboxProtocolError`. An SDK update that changes the protocol number therefore breaks file operations on older snapshots, and needs a plan before it ships.
- **Native.** The generated `VoidPlatformSandbox` needed no change: the shared `SandboxContainer` base snapshots and restores. The managed controller overrides `takeSnapshot`, `allowSnapshot` and `discardSnapshot` to go through `SandboxControl`; the base's private `#startSource` picks what a start restores. A native Worker has no API token, so its `discardSnapshot` does nothing and a replaced idle snapshot expires.

Tests:

- `api/test/unit/sandbox-controller-snapshots.test.ts` runs the real controller and SDK in Miniflare:
  - snapshot and restore into another sandbox;
  - a refused restore;
  - the quota as `SandboxLimitError`;
  - a failed snapshot giving back its reservation;
  - delete;
  - a commit whose reply was lost;
  - `snapshotOnIdle` resuming and replacing its snapshot, naming the replaced one to the platform, including in a commit whose reply was lost, starting fresh once it's refused, and discarding it on `destroy()`;
  - an older platform.
- `api/test/integration/sandbox-snapshots.test.ts` covers the store against Postgres:
  - count and storage limits, including concurrent reservations and commits, repeated commits, and the idle saves of one sandbox counted as one;
  - the project and expiry a restore needs, and the image it returns;
  - renewal on restore;
  - delete retries;
  - the sweep;
  - project deletion.

## Ideas we're not building

<details>
<summary>Custom R2 backups</summary>

Tar directories into a platform-owned R2 bucket, using the Sandbox SDK's backup helpers. It works
on images without snapshot support, and the platform fully controls retention. But it streams every
byte through the controller and a container process. It needs its own encryption, quota and
cleanup, and restore still means a cold start plus an unpack. Snapshots do the same job inside
Cloudflare's own storage.

</details>

<details>
<summary>Directory snapshots</summary>

`start({ directorySnapshots })` would restore only `/workspace` onto a fresh image, which could
survive image updates. Nothing in the Worker API creates one, and the docs don't describe them.
This can be revisited when Cloudflare documents them, as a `snapshot({ dir })` option.

</details>

<details>
<summary>Signed snapshot handles instead of a table</summary>

The controller could hand out an HMAC-signed `{ snapshotId, projectId, image }` token and verify
the signature on restore, without a database lookup. That checks ownership, but it can't count
quota, can't revoke a deleted snapshot, and gives teardown nothing to list. The table is needed
anyway.

</details>

<details>
<summary>Per-deployment snapshots</summary>

Scope snapshots to the deployment that took them and delete them when it's evicted. That's simpler
cleanup, but every redeploy loses every snapshot, even with an unchanged image, which defeats the
point. It stays the fallback if verification item 1 fails.

</details>

<details>
<summary>An API token for native deletes</summary>

Native apps could configure a Cloudflare API token secret so `deleteSandboxSnapshot()` works
everywhere. That adds a config option and puts an account-wide token in the app, all for something
the 30-day expiry and `cf` already handle.

</details>

<details>
<summary>A lifecycle hook for snapshot-before-idle</summary>

`onIdle(sandbox)` app code that decides whether to snapshot. On managed platforms the controller
loads no app code. Calling the tenant Worker from an alarm has no request to attribute, and could
delay the idle stop indefinitely.

</details>
