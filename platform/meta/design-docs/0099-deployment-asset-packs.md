---
title: Asset packs per deployment
status: superseded
superseded-by: 0107-asset-segments.md
created: 2026-12-11
---

# Asset packs per deployment

Every managed deployment uploads its Worker to a new script, `user-{slug}-{deploymentId}`, and
Cloudflare keeps uploaded assets per script. So each deployment's asset upload session asks for
every asset again, and the executor reads each one from the store with its own R2 GET. This design
keeps a deployment's requested asset bytes in one R2 object, and has the next deployment read the
assets it shares from that object in one GET. It changes no CLI or protocol, and it keeps one
immutable script per deployment.

## Where the time goes

Workers Logs of a hosted deploy of a 655-asset, 16 MB site (2026-12-12):

| Field                                          | Value                  |
| ---------------------------------------------- | ---------------------- |
| `asset_upload` phase                           | 37,698 ms              |
| `[assets] session created` (app script)        | 3 buckets, 655 hashes  |
| `[assets] session created` (DO host, same run) | 1 bucket, 1 hash       |
| Reads before the first bucket upload           | 33.8 s for 655 R2 GETs |

All 655 assets were requested, plus the deploy's cache buster. The DO host keeps its script name
and was asked for one hash, which confirms the dedupe is per script. Reads ran six at a time, the
Workers limit of [connections waiting for headers](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections),
so about 0.31 s per GET on average. The bucket uploads that followed took about 3 s. Since #1161
reads happen per bucket and share those six slots with the bucket POSTs, so the count of GETs, not
bytes, still sets the time.

## The pack

While it uploads the asset buckets, the executor also writes the bytes it reads to
`worker-bundles/{projectId}/{deploymentId}/assets.pack`:

```
u32 big-endian N | N bytes of UTF-8 JSON {"v":1,"entries":[[hash,size],...]} | bytes in entry order
```

The entries are the hashes Cloudflare asked for, in bucket order, without the deploy-local cache
buster. The sizes come from the manifest, which admission checked against the store. So the
whole length is known before the first byte, and the pack is written with `writeReleasePack`
from [release module packs](./0098-durable-object-release-packs.md): a fixed-length PUT that stores
nothing if it ends early, and a failed write that drops the pack and never the deployment. Its
10-second idle limit applies here too: a PUT that takes no chunk for that long while writes wait
drops the pack, and the writes queued behind it end with it.

Buckets read in parallel, so bytes can arrive out of order. The writer writes each entry once, in
order, holding entries that arrive early until the gap before them fills. A bucket that retries
reads its files again, and the writer ignores the second copy. If the asset step ends with entries
missing, for example because a read failed, the writer aborts and nothing is stored.

The deploy does not wait for the PUT, and no `waitUntil` is needed. The PUT is a subrequest of the
executor's invocation, which goes on to the Worker upload, the Durable Object hosts and the
routing switch, tens of seconds after the last asset byte is written. If the invocation ends
first, the PUT is cancelled before its fixed length is reached and R2 stores nothing. Even an
object cut short could not be used: the reader rejects a pack whose size differs from the total
its header lists. One that never lands only costs the next deploy its base.

The PUT holds one of the six connections while the asset step runs, so a deploy without a base
reads the store about a sixth slower. With a base, matched assets need no connection.

### Index placement

| Option                       | Reads for a base | Writer                                      | Migration |
| ---------------------------- | ---------------- | ------------------------------------------- | --------- |
| Header in the pack (chosen)  | 1                | Writes in bucket order, holds early entries | No        |
| Sidecar `assets.pack.json`   | 2                | Writes in arrival order, index PUT after    | No        |
| Column on the deployment row | 1 + DB read      | Writes in arrival order, row update after   | Yes       |

The header keeps the pack self-describing: one GET returns the index and the bytes, and a pack
whose header disagrees with its size is rejected without trusting anything else. Holding early
entries is bounded by the memory budget below. Most held entries are slices of the base pack,
already in memory. A sidecar avoids the holding but adds an
object and a GET, and has to be written after the pack is stored. The persisted asset manifest
can't serve as the index, because Cloudflare picks the bucket order.

## Reading a pack

The base is the project's `active_deployment_id` as read at admission, the same cache key as the
release module pack. On the first asset the upload needs from the store, the executor reads the
base pack with one GET into memory. Requested hashes in its header are served as slices of that
buffer. The rest read the store as today.

| Case                                                           | Result                             |
| -------------------------------------------------------------- | ---------------------------------- |
| No live deployment, or the live deployment is this one         | Store reads. No pack read.         |
| The pack is missing                                            | Store reads.                       |
| The pack is larger than the cap                                | Store reads. The body is not read. |
| The header can't be parsed, or its total differs from the size | Store reads.                       |
| A served slice fails verification                              | The deploy fails; see below.       |

The base pack is dropped when the asset step ends, before the Worker upload.

## Verification

The upload body hashes every part with Cloudflare's asset hash, BLAKE3 of the base64 bytes plus
the extension, as it writes the base64 chunks. That reuses chunks the body already encodes and
adds about 30 ms of CPU per 16 MB, measured locally. Store reads and pack slices are checked
alike, in the deploy upload and in the Durable Object host restore, which shares the body. The
CLI has computed asset hashes this way since its first version, and the cache buster uses the same
function, so every manifest the platform can replay matches.

A part that fails stops the body before its trailing boundary, so Cloudflare cannot accept the
request, and the bucket is not retried. The deploy also fails if Cloudflare answers success
anyway, or answers before the body ends, since the parts after that point were never checked. Today those bytes would ship: Cloudflare doesn't check the
hash, and admission checks only the size outside OAuth approvals. This closes the Workers for
Platforms half of security finding M6. R2-served paths still need M6's PUT-side fix.

### Tamper handling

| Option                                                                | Next deploy                                                                                            |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Fail the deploy and delete the source of the bad bytes (chosen)       | Preflight reports the object missing; the CLI re-uploads it. Or the pack is gone and the store serves. |
| Fail the deploy and leave the object                                  | Fails the same way until someone deletes the object.                                                   |
| Fall back to the store for a bad pack slice, fail only on store bytes | Succeeds, but needs a check before the part streams (a second base64 pass) or a bucket replay.         |

Decision: on a mismatch the deploy fails and the bad copy is deleted, since leaving it fails every
later deploy the same way. Review of this change settled it: preflight must then ask for the
deleted asset, which the marker below does. If the part came from the base pack, the base pack is
deleted. If it came from the store, `assets/{projectId}/{hash}` is deleted, after writing a marker at
`revoked-assets/{projectId}/{hash}`. The live deployment's `asset_hashes` still lists the hash, and
preflight and admission skip the store check for what it lists. They now leave out the marked
hashes, so preflight asks the CLI for the asset again and admission rejects a deploy without it.
The marker stays until teardown, so a rollback to an older deployment that lists the hash is
checked too. When the project has a live deployment, every preflight and admission lists the
markers, one R2 list call per 1,000 markers. A marked hash the deploy declares is also checked in
the store at each preflight and admission, even after it is uploaded again. If removing the bad
copy fails, the deploy still reports the mismatch, and the next deploy finds the same bytes and
tries again.

This deployment's own pack is left alone: a failed deployment never becomes a base, and the
failed-bundle sweep removes it. Deleting it would also race its PUT, which can land after the
delete. A live deployment that serves that hash from R2 through the dispatch fallback loses it
until the next deploy uploads it again, but it was serving bytes that don't match their hash. The
DO host restore fails closed without deleting, since it replays saved releases.

## The cap

The pack is read whole into memory, so it is only written, and only read, while the requested
bytes are within `ASSET_PACK_MAX_BYTES`. Above it, deploys read the store as today.

The base pack and the new pack share one memory budget, the cap. The new pack keeps two kinds of
bytes alive until R2 takes them: slices of the base pack, which cost nothing more, and assets read
from the store, which are copies. The writer counts the copies it holds or has queued, and gives up
(storing nothing) once they and the base pack together would pass the cap. Peak memory in the asset
step is then at most the cap plus the three buckets in flight that the upload already holds
(#1161), against a 128 MiB isolate. The writer's copies are the buckets' own store reads, not
further bytes, and the multipart body encodes base64 in 64 KiB chunks. Cloudflare
doesn't document bucket sizes.

The cap is **16 MiB for now**. It will be raised once the hosted p95 of asset bytes per deploy,
which the deploy timing fields (#1189) log, is in. What supports it today:

- One measured site. Hosted code before #1161 held all 655 of its requested assets (16 MB by the
  logs) in memory at once, and the deploy succeeded. Its local build is 654 files, 14.32 MiB, so
  its pack is about 14.35 MiB with the header.
- No distribution of asset bytes per deploy across projects yet.

A base near the cap leaves the new pack little budget, so a site near the cap can alternate:
one deploy reads a base and writes no pack, and the next reads the store and writes one. The site
above leaves about 1.65 MiB for the store reads the new pack holds at once, which should be enough
for a deploy that changes a few assets. When it isn't, the next deploy logs
`packFallback: missing` on its `asset_pack` line.

A wrong cap costs only speed: too low and large sites read the store; too high risks the isolate
limit only for sites near it, which the measurements should show before raising it.

### Benchmark on staging

Ranged reads would make the cap unnecessary if they are about as fast as one large GET. To decide,
run in a scratch Worker bound to the staging assets bucket (not deployed by this change):

1. Put a 16 MiB and a 32 MiB object, and 655 objects with the size distribution of a real site.
2. Time ten runs each of: one GET plus `arrayBuffer()` of the whole object; the same bytes as range
   GETs merged into runs of up to 8 MiB, six in flight; and 655 single GETs, six in flight.
3. Compare p50 and p95. If the merged ranges are within about 10% of the whole read, read ranges
   per bucket instead (gaps of 64 KiB or less merged, runs up to 8 MiB) and drop the cap.

Ranged reads are not in this change. They matter only for sites above the cap, and none is known
yet.

## Cleanup and compatibility

The pack lives under the deployment's `worker-bundles/` prefix, so retention eviction, project
teardown and the failed-bundle sweep remove it. Older platform code ignores it, so a platform
rollback keeps working. The first deploy per project after this ships has no base. Static-only
deploys have no asset session and are unaffected. Native Cloudflare deploys don't run this code.

### Old packs

Only the live deployment's pack is kept, since it is the only one read. Once a deployment goes
live, the cutover deletes the previous live deployment's pack. That delete is best effort: a
failure is logged and the deploy still goes live, and retention eviction removes the pack later.
A rollback goes live without a pack, so the first deploy after it reads the store once and writes
a new pack.

### Deploys sharing an isolate

Several deploys can share one 128 MB isolate: the deployment queue sets no `max_concurrency`, and
inline deploys run in request isolates. Decision: no limit in this change. Each deploy adds at
most the cap to the three buckets it already held before packs, and the cap stays at 16 MiB
until the hosted measurements are in. Future work: a queue `max_concurrency` or a budget shared
across the isolate, if deploys start failing on the isolate memory limit.

## Not in this design

- **The Durable Object host's asset upload.** The host keeps its script name, so Cloudflare asks it
  only for new hashes (one, the cache buster, in the run above). A pack would help only a new host
  or a replay of a release with different assets, and needs its own tamper path.
- **A CLI-written pack.** It would help the first deploy, but needs a protocol change.
- **Ranged reads above the cap**, until the benchmark and the timing fields call for them.

## Verification of this design

- Pack round trip: a deploy writes a pack of the requested assets; the next reads them with one
  GET and no per-asset store reads.
- A partial match reads the rest from the store.
- Missing, truncated, oversized and malformed packs fall back to the store.
- A tampered store object and a tampered pack slice both fail the deploy before Cloudflare accepts
  the body, and the bad object or pack is deleted. A success response doesn't hide the mismatch.
- After a store object is deleted, preflight asks for it again and admission rejects a deploy
  that skips it, although the live deployment lists it.
- Going live deletes the previous live deployment's pack, and a failed delete does not fail the
  deploy.
- Deploys above the cap write and read no pack, and a writer past its budget stores nothing.
- A write that fails part way leaves nothing the reader accepts.
- Fixed Cloudflare asset hash vectors, computed with an independent BLAKE3, pass both the hash
  function and the upload body's check, so a hash bug can't delete good objects.
