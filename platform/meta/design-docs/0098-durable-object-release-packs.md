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

The platform logs each application upload (`worker_upload attempt_done`). On a test installation,
a 2,612-module app with a 10.2 MB body took 41 to 128 seconds. Waiting for R2 reads
(`sourceWaitMs`) accounted for 99.9% of it, and Cloudflare answered about 1.5 seconds after the
body ended. A 52-module app took 1.3 to 2.2 seconds.

The upload opens up to four modules ahead of the one it sends. A local run with a 50 ms mocked
read finished 200 modules in 2.55 seconds, against 10 seconds one at a time, so each live read
takes about 100 to 200 ms. Workers count R2 calls toward six connections waiting for response
headers. The PUT to Cloudflare holds one of those until its body ends, so at most five reads can
be in flight. Opening more modules ahead would gain about 20%.

Bytes are not the cost, and neither are source maps. They make up 69% of a 51.7 MB bundle
(35.5 MB of maps beside 16.2 MB of JavaScript, 1,331 files), but dropping them from the host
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
gets its headers, which takes about 100 to 200 ms.

The pack is an optimization, not a record. If it cannot be written, or a write stalls for 15
seconds, the platform drops it and the upload goes on. A pack that does not end at the expected
length is not stored, because the write has a fixed length. A retried upload writes the pack
again only if no earlier attempt stored it. An app without custom Durable Objects writes no pack
and makes no extra call.

## Reading a pack

A host replay of a release saved in the version 2 snapshot layout reads the pack once, on the
first module it opens. The pack is used only if its size equals the sum of the snapshot sizes.
Otherwise every module is read from the store, as before. Each module is a slice of the one
stream, read only when the upload body reaches it, and checked against its size and SHA-256
before it ends. A slice that fails the check stops the body before its closing boundary, as a
store module that fails does. The platform then deletes the pack and replays the release once
more from the store, within the same deadline. A store module that fails its check still fails
the replay.

Security scans and `materialize-durable-snapshots` read the store, not the pack.

## Relation to the module store

The pack duplicates bytes the store already holds. `modules.json` keeps listing store hashes,
and the collector keeps the store objects of a release as long as the release keeps its
`bundle_stored` mark. The pack never stands in for a store object, so losing it costs time and
not correctness.

Each pack is about the size of its bundle. For the 1,307-module app that is 51.7 MB per retained
release with custom Durable Objects. That is the same order as the per-release module copies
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
