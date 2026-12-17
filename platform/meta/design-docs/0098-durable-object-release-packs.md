---
title: Release module packs for Durable Object hosts
status: proposed
created: 2026-12-11
---

# Release module packs for Durable Object hosts

A custom Durable Object class runs in its own host Worker, and every release replays the whole
application onto it. At cutover, on rollback and when compensation moves a host back, the
platform reads each module from the store again ([content-addressed Worker modules](./0097-content-addressed-worker-modules.md)).
That costs one R2 read per module, per host. This design keeps one more copy of a release's
modules, written as a single R2 object, so each host replay takes one read.

## Where the time goes

The platform logs each application upload (`worker_upload attempt_done`). Workers Logs of a
test installation, 2026-12-11, five deploys of a 2,612-module app with a 10.2 MB body:

| Field          |          Range |
| -------------- | -------------: |
| `sendMs`       | 41,549–127,977 |
| `sourceWaitMs` | 41,548–127,905 |
| `responseMs`   |    1,177–1,817 |

Waiting for R2 reads accounted for 99.9% of the send. Three deploys of a 52-module app took
1,305–2,169 ms. The 1,307-module app with two classes spent about 115 seconds in
`worker_upload` on each of two deploys, by the CLI's event timestamps.

The upload opens up to four modules ahead of the one it sends (`WORKER_UPLOAD_READ_AHEAD`). A
local run of `workerUploadBody` with a 50 ms mocked read finished 200 modules in 2.55 seconds,
against 10 seconds one at a time, with four reads in flight. So the live numbers mean
41.5–128 s × 4 / 2,612 modules ≈ 64–196 ms per read. Workers count R2 calls toward
[six connections waiting for response headers](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections).
The PUT to Cloudflare holds one of those until its body ends, so at most five reads can be in
flight: 5/4, or 25% more throughput at best.

Bytes are not the cost, and neither are source maps. In the 1,307-module app's build output
they make up 69% of 51.7 MB (650 maps, 35.5 MB, beside 681 JavaScript files, 16.2 MB), but dropping them from the host
would remove only half of its reads and would lose source-mapped stack traces in Durable Object
code. Cloudflare has no API that reuses modules across scripts or versions. The settings endpoint
changes bindings and tags without code, but cannot attach assets, and a host's code changes
whenever any application module does.

## The pack

While a deployment with custom Durable Objects uploads its application Worker, the platform also
writes the module bytes, in upload order, to `worker-bundles/{projectId}/{deploymentId}/durable/modules.pack`.
The pack has no header or index of its own. The release snapshot already lists every file with
its size and SHA-256 in upload order, so module `i` starts at the sum of the sizes before it.
The snapshot is encrypted and bound to the project and release, so it stays the only authority
on which bytes belong to a release.

The bytes are copied in step with the upload body as they stream from the store. The isolate
holds about one chunk for the pack at a time. No module is read twice and no extra read is
made. The copy holds one more connection while the upload runs, so the four reads ahead,
the Cloudflare PUT and the pack PUT use all six. Other I/O in that window queues until a read
gets its headers, which the measurements above put at 64–196 ms.

The pack is an optimization, not a record. A write that fails drops the pack, and the upload
goes on. The writer has its own idle limit (`RELEASE_PACK_IDLE_MS`, 10 seconds), well under the
upload's (`WORKER_UPLOAD_IDLE_MS`, 60 seconds). While the writer waits on R2, for a chunk or for
the put's answer after the body ended, R2 must take the chunk or answer within that limit.
Otherwise the writer drops the pack, ends every write still waiting, and the body goes on
without it. The limit runs from the last chunk R2 took, so a pack that stops taking chunks costs
an attempt at most 10 seconds and never the attempt itself, and after the body ends the platform
waits at most 10 seconds for the pack. A pack that keeps taking chunks, however slowly, paces the
body like a slow storage read, within the upload's own limits. A pack that does not end at
the expected length is not stored, because the write has a fixed length. A retried upload writes
the pack again only if no earlier attempt stored it. An app without custom Durable Objects writes
no pack and makes no extra call.

A pack holds the module bytes of one upload body, which Cloudflare takes in one request. R2
takes [up to 4.995 GiB in one PUT](https://developers.cloudflare.com/r2/platform/limits/). A
larger pack would fail to store and be dropped like any failed write, so no size check is added.

## Reading a pack

A host replay of a release saved in the version 2 snapshot layout reads the pack once, on the
first module it opens. The pack is used only if its size equals the sum of the snapshot sizes.
Otherwise every module is read from the store, as before. Each module is a slice of the one
stream, read only when the upload body reaches it, and checked against its size and SHA-256
before it ends. A slice that fails the check stops the body before its closing boundary, as a
store module that fails does. The platform then deletes the pack and replays the release once
more from the store. That replay gets the time a first attempt gets, still capped by the run
deadline, because a pack that fails late may have used most of its own. If R2 stalls while
opening or reading the pack, the idle watchdog triggers the same fallback and leaves the pack in
place. A store module that fails its check, or a body that reads the pack out of order, still
fails the replay. Each fallback is logged.

Security scans and `materialize-durable-snapshots` read the store, not the pack.

## Reusing the live release's pack in the next upload

A redeploy usually keeps most modules. When a deployment with custom Durable Objects uploads its
application Worker, it reads the modules it shares with the live release from that release's pack.
The live release is the project's `active_deployment_id` as read at admission. It is only a cache
key, so no lock is taken.

The platform reads the live release's version 2 snapshot for the pack's modules: SHA-256 and size,
in pack order. The upload body wrote the pack from the same module list, so the order matches. The
new modules are matched to these entries by digest and size, the n-th copy of a module to the n-th
copy in the base. Of those matches, the longest run whose base positions increase is kept (a
longest increasing subsequence), so one pass over the pack serves them all. A module that moved
costs one store read, not the rest.

Matched modules are slices of one pack read, taken in order. The bytes of base modules the new
release does not reuse are read and dropped, and the read is canceled after the last match. The
isolate holds about one chunk at a time. Other modules keep their store reads, and the upload still
opens them ahead. A redeploy that changes a few modules of a 1,290-module app thus takes one
pack read and one store read per changed module, instead of 1,290 reads. The pack read holds a
connection only until its headers arrive.

Each slice is checked against its size and SHA-256, like a store module. The new upload still writes
its own pack in step with the body, whichever source each module came from.

| Case                                                                                    | Result                                                                     |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| No live release, no snapshot, a version 1 snapshot, or no module with a matching digest | The upload reads as before. Inline modules have no digest and never match. |
| The snapshot read fails or outlasts its limit                                           | No base is used.                                                           |
| The pack is missing or has another size than its snapshot lists                         | Matched modules read the store.                                            |
| A slice differs from its digest                                                         | The attempt runs again without the base. The pack is deleted.              |
| A pack read fails, or the idle watchdog fires on storage while the pack is read         | The attempt runs again without the base. The pack stays.                   |
| The attempt reaches its base cutoff                                                     | The attempt runs again without the base. The pack stays.                   |

In the slice and read cases the body stopped before its closing boundary, so Cloudflare saved
nothing. The attempt runs again at once, does not count as a retry, and shares the upload's
deadline. A base problem never fails the deployment and is never reported as a changed module. A
slice that differs from the live release's own snapshot proves the pack wrong for every reader, so
it is deleted, as a host replay would delete it. The upload does not wait for that delete. A stall
or read error proves nothing about the bytes.

An attempt that reads the base must end `WORKER_UPLOAD_MIN_ATTEMPT_MS` before the upload deadline,
so one attempt from the store always fits. A pack that sends a byte now and then never trips the
idle watchdog, and without this cutoff it could hold the attempt until the deadline. A body that
ended before the cutoff may have been saved, and the next attempt checks for that as any retry
does. No attempt reads the base once the cutoff has passed.

The snapshot read's limit is `WORKER_UPLOAD_IDLE_MS`, cut to the base cutoff. With nothing left
it is skipped, as it is when no module has a digest (inline modules). The read adds one R2 read
and a decryption to each such deployment. Only apps with custom Durable Objects write packs, so
only they get a base. Writing packs for other apps would store a copy of every release and is not
part of this design.

## Time for host moves in a queued run

A queued deployment runs in one queue invocation, which Cloudflare ends after 15 minutes. The
application upload and the steps before it must end 10 minutes in, at the run's deadline. The
last 5 minutes are kept for compensation. A host move comes after the application upload, and it
must leave one upload attempt (`WORKER_UPLOAD_MIN_ATTEMPT_MS`, 60 seconds). It also keeps half of
what is left to move the host back, so each move needs about two minutes.

Host moves used to share the run's deadline, and nothing kept that time for them. A large app
with custom Durable Objects changed most of its 3,231 modules in one rebuild. Its application
upload read 2,165 of them from the store and 1,066 from the live release's pack:

| Field                  |   Value |
| ---------------------- | ------: |
| `sendMs`               | 358,860 |
| `sourceWaitMs`         | 358,820 |
| `latencyMs`            | 365,885 |
| Time left at the moves |   ~60 s |

The host move failed before sending a byte. The live deployment stayed, but a retry read the same
modules from the store and failed the same way.

A host move reads the pack that the application upload has just stored, so it costs one R2 read
and the bytes, not a read per module. That keeps it short whatever the module count, so host moves
now have a deadline of their own. The cutover deadline is 3.5 minutes past the run's deadline
(`DEPLOYMENT_CUTOVER_MS`), out of the compensation reserve.

Each custom class has its own host Worker. Moved one after another, each host had to keep time to
undo every earlier move as well as its own, so the second of two hosts fit only if the first took
about 40 seconds. Hosts now move in batches of four (`HOST_MOVES_AT_ONCE`). Each upload holds one of
the six connections until its body ends, and its body waits on a pack read that needs another, so
four leave two for those reads and the polls that confirm each move. A batch takes about as long as
one move, and so does undoing it. Each batch gets half of what is left before the cutover deadline
once earlier batches are paid for, and keeps the other half to undo itself. 3.5 minutes fits one
batch that starts when the run's deadline passes, and its undo: about 35 seconds to read the
snapshot and set up the host's assets, and one attempt, twice. So up to four classes fit however
late the application upload ends. A fifth class moves in a second batch, which fits only when the
application upload left time. Every host is checked before any moves, so a host that doesn't match
stops the pass before it changes anything.

A move that fails can still leave the other hosts of its batch moved. So a pass that puts hosts back
after a failure works host by host: the undo of a failed rollback, compensation's pass before the
project lock, and a superseded deployment's restore. A host that can't be checked or moved does
not stop the others. The pass puts back every host it can, while the caller still owns the
operation, then fails with one error that names the hosts it could not restore. Without that, a
host that became unreadable after the check stopped the undo, and another host stayed on the
target's code, or served 503 when the target had no such class.

Moving hosts together must not multiply what the isolate holds in memory. A host's asset bucket
holds its files only while it holds an upload slot, and one upload has three slots. The hosts of
a pass share one set of three, so a batch holds at most three buckets of asset bytes, as one move
did. Before that, four hosts with three slots each held twelve. Module bytes need no limit of their
own. An upload body opens a few modules ahead but reads none of them before its turn, so each move
holds about one chunk, whether it reads the pack or, after a pack failure, the store.

When the routing switch fails, compensation restores routing, queues and cron first, then moves the
hosts back. So the routing switch's provider writes, the reconcile inside the cutover fence and the
Workflow settings, end as long before the cutover deadline as the host moves took. A failure there
leaves compensation that long, and the last 90 seconds of the invocation are slack. Capping
compensation's own host pass at the end of the invocation would not help. When it stops, the
reconcile under the project lock moves the hosts anyway, with no deadline and inside a transaction.

The application upload keeps the run's deadline. A host that still runs out of time, for example
because its release has no pack and every module is read from the store, fails with "The
deployment ran out of time before the custom Durable Object upload could start", and the live
deployment stays.

Store reads are what made the application upload slow: about 0.17 seconds per module with four in
flight, so about 0.66 seconds each. The upload cannot read more at once. The Cloudflare PUT and the
pack write hold two of the six connections a Worker may have waiting for headers, which leaves four
for reads. The host moves already avoid these reads. Reading the application upload's changed
modules in fewer requests needs them stored together, which is not part of this design.

## Relation to the module store

The pack duplicates bytes the store already holds. `modules.json` keeps listing store hashes,
and the collector keeps the store objects of a release as long as the release keeps its
`bundle_stored` mark. The pack never stands in for a store object, so losing it costs time and
not correctness.

A module served from the base pack is not read from the store at upload, so a store object with
wrong bytes of the right size is not caught there. A current CLI's upload URL request catches it,
because its ETag differs from the module's MD5 (design doc 0097). Otherwise the next read of the
store object fails its digest check.

Each pack is the size of its upload's modules. For the 1,307-module app that is 51.7 MB per
retained release with custom Durable Objects. That is the same order as the per-release module copies
snapshots kept before the store.

## Cleanup and older platforms

The pack lives under the deployment's `worker-bundles/` prefix, so it is deleted by every path
that already deletes a release's bundle:

- retention eviction, which deletes the deployment prefix;
- project teardown, which deletes `worker-bundles/{projectId}/` (`deleteProjectAssets`);
- the sweep of bundles left by failed and canceled deployments.

Older platform code ignores the object, and it is deleted with the prefix. A rollback below
this release keeps working. Releases saved before packs, and version 1 snapshots, replay from
the store or the legacy prefix as before.

## Limits

The design adds three numeric constants: the pack idle limit, the cutover time and the hosts moved at once. It relies on these:

| Limit                                                             | Value                                         | Source                                                                                                     |
| ----------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Connections waiting for headers                                   | 6 per invocation                              | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections) |
| R2 single PUT                                                     | 4.995 GiB                                     | [R2 limits](https://developers.cloudflare.com/r2/platform/limits/)                                         |
| Modules read ahead                                                | `WORKER_UPLOAD_READ_AHEAD`, 4 modules / 8 MiB | Existing; leaves one connection beside the PUT                                                             |
| Pack idle limit, bounds a hung pack write and the final pack wait | `RELEASE_PACK_IDLE_MS`, 10 s                  | Release pack writer; under the 60 s upload idle limit                                                      |
| Queue invocation                                                  | 15 minutes                                    | `DEPLOYMENT_INVOCATION_MS`; the run's deadline is 5 minutes before its end                                 |
| Cutover time past the run's deadline                              | `DEPLOYMENT_CUTOVER_MS`, 3.5 minutes          | One batch of host moves and its undo, with 90 s of slack                                                   |
| Hosts moved at once                                               | `HOST_MOVES_AT_ONCE`, 4                       | Each upload holds a connection until its body ends; leaves two for pack reads and polls                    |

## Not in this design

- Packs for apps without custom Durable Objects, which would let their uploads use a base too.
- Uploading a host while the application uploads. A host serves the live application's
  Durable Objects, so it would run the new code before cutover. Workers for Platforms user
  Workers have no versions to upload without deploying.
- Moving hosts in a second queued run with its own 15 minutes. Recovery treats a run that ends
  before its deployment is terminal as lost, so this would change how every deployment is
  claimed, resumed and recovered. A host move from a pack fits in the reserve.
- Sizing the cutover by the number of hosts and moving them one after another. Two moves and
  their undos need about 6.5 minutes, more than the reserve has.
- Reusing a failed deployment's pack as the next upload's base. A retry would read one pack
  instead of the store, but the first deploy would still fail.

## Verification

- Integration tests through the deploy and rollback routes: a deploy stores a pack of the
  release modules, and a cutover and a rollback replay the host with one pack read and no
  per-module store reads.
- An app without custom Durable Objects writes no pack.
- A missing pack falls back to the store. A corrupted pack is deleted, and the replay succeeds
  from the store. A changed store module still fails closed when the pack is gone.
- A failed pack write does not fail the deployment.
- A pack write that hangs is dropped after the pack idle limit, and the upload finishes without it.
- A redeploy that changes one module reads the live release's pack once and the store once,
  stores a pack of its own modules, and both releases still replay from their packs.
- A base slice that differs, and a base read that stalls, fall back to the store and the
  deployment goes live. Only the differing pack is deleted.
- A queued deployment whose application upload ends 30 seconds before the run's deadline moves
  its host and goes live, with one class and with two whose moves take 100 seconds. A host move
  left less than one attempt fails before sending anything, and the live deployment stays.
- With five classes, the second batch keeps time to move the first back and stops when that
  leaves less than one attempt.
- Four hosts that move together, each with assets in several buckets, never have more than three
  asset uploads in flight.
- When one host becomes unreadable during a rollback, with a target that has both classes and one
  that lacks the second, the undo puts the other host back on the active release and reports the
  unreadable one. Compensating a failed deploy does the same.
- A host move that ends past the run's deadline leaves the routing switch's Workflow settings
  write time to run, and that write ends as long before the cutover deadline as the move took.
