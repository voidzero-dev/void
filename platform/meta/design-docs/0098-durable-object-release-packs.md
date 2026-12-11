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
goes on. The writer adds no timer. A write that hangs holds the body like a storage read that
hangs, and the upload's existing idle limit (`WORKER_UPLOAD_IDLE_MS`) cuts the attempt. The
watchdog then reports a stall on the copy, and later attempts go without a pack. After the body
ends, the platform waits for the pack only as long as the existing response limit
(`WORKER_UPLOAD_RESPONSE_MS`) and the deployment deadline allow. A pack that does not end at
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
more from the store, within the same deadline. If R2 stalls while opening or reading the pack,
the idle watchdog triggers the same fallback and leaves the pack in place. A store module that
fails its check still fails the replay.

Security scans and `materialize-durable-snapshots` read the store, not the pack.

## Relation to the module store

The pack duplicates bytes the store already holds. `modules.json` keeps listing store hashes,
and the collector keeps the store objects of a release as long as the release keeps its
`bundle_stored` mark. The pack never stands in for a store object, so losing it costs time and
not correctness.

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

The design adds no numeric constant. It relies on these:

| Limit                                      | Value                                         | Source                                                                                                     |
| ------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Connections waiting for headers            | 6 per invocation                              | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections) |
| R2 single PUT                              | 4.995 GiB                                     | [R2 limits](https://developers.cloudflare.com/r2/platform/limits/)                                         |
| Modules read ahead                         | `WORKER_UPLOAD_READ_AHEAD`, 4 modules / 8 MiB | Existing; leaves one connection beside the PUT                                                             |
| Idle limit, bounds a hung pack write       | `WORKER_UPLOAD_IDLE_MS`, 60 s                 | Existing upload watchdog                                                                                   |
| Response limit, bounds the final pack wait | `WORKER_UPLOAD_RESPONSE_MS`, 120 s            | Existing upload watchdog                                                                                   |

## Not in this design

- Reusing the previous release's pack for the next application upload. On a redeploy that
  changes few modules, this would cut 2,612 reads to about one plus the changed modules. Measure
  host replays with packs first.
- Uploading hosts in parallel. They share the same six connections, so the reads would not get
  faster.

## Verification

- Integration tests through the deploy and rollback routes: a deploy stores a pack of the
  release modules, and a cutover and a rollback replay the host with one pack read and no
  per-module store reads.
- An app without custom Durable Objects writes no pack.
- A missing pack falls back to the store. A corrupted pack is deleted, and the replay succeeds
  from the store. A changed store module still fails closed when the pack is gone.
- A failed pack write does not fail the deployment.
- A pack write that hangs is cut by the idle limit and reported as a stall on the copy.
