---
title: Asset segments
status: implemented
created: 2026-12-17
supersedes: 0099-deployment-asset-packs.md
---

# Asset segments

Managed deployments kept every asset as its own R2 object, `assets/{projectId}/{hash}`. Each
managed Worker deployment uploads a new Cloudflare script, and Cloudflare dedupes uploaded assets
only within one script, so every deploy read every asset back from R2 with its own GET, six in
flight. About 11,000 assets reached the 10-minute deployment deadline. The same model also made
preflight and admission list the whole project prefix, kept three copies of the path-to-hash map
(the `asset_hashes` column, KV `manifest:{id}` and Durable Object snapshots), made dispatch parse
the whole map on every static cache miss, and left garbage collection able to see only the first
200 objects of a project per deploy.

This design stores assets in bounded, immutable bundles called segments, indexes them in
PostgreSQL, and gives each deployment one immutable index. It replaces asset packs
([0099](./0099-deployment-asset-packs.md)), which only helped from a project's second deploy.

## Storage

| What                | Where                                                          | Written by                             |
| ------------------- | -------------------------------------------------------------- | -------------------------------------- |
| Segment bytes       | R2 `asset-segments/{projectId}/{sha256}.{layout}`              | The CLI, one presigned conditional PUT |
| Legacy asset bytes  | R2 `assets/{projectId}/{hash}`                                 | Older CLIs; registered as segments     |
| Segment rows        | `asset_segments`                                               | Presign (pending), admission (stored)  |
| Where an asset is   | `asset_locations`                                              | Presign                                |
| What a deploy reads | `deployment_segments`                                          | Admission, under the project lock      |
| Deployment index    | R2 `asset-indexes/{projectId}/{deploymentId}.json`             | The executor, before go-live           |
| Dispatch index      | KV `manifest:{deploymentId}` and `manifest:{deploymentId}:{n}` | The executor                           |

A segment is the plain concatenation of its assets' bytes, with no header. The CLI fills a segment
up to `ASSET_SEGMENT_TARGET_BYTES` (8 MiB); a larger asset is a segment on its own. The key is
`{sha256}.{layout}`: the SHA-256 of the bytes, and the SHA-256 of the declared assets'
`[hash, offset, size]`, ordered by offset and then hash, which the platform computes. So the same
files packed the same way produce the same key, each key has exactly one layout, and the same bytes
declared as other assets (a zero-byte file packed with them, say) are another segment. The
presigned PUT signs the bytes' SHA-256 as `x-amz-checksum-sha256`, so R2 refuses bytes that don't
hash to it (400 BadDigest), and carries `If-None-Match: *` and the segment's MD5, so a stored
segment never changes. The key is a content address, not a claim. A 412 answer means the segment is
already stored. `asset-segment-urls` answers in request order, a URL or `null` for a stored segment per entry,
since two segments in one request may hold the same bytes as different assets.

`asset_segments` has one row per R2 object: its key, size, state and, while pending, when the
presign expires. Presigning a segment creates the row as `pending` with an expiry of twice the
URL lifetime and inserts its `asset_locations`: (segment, hash) → offset and size, indexed by
(project, hash). Admission checks pending segments the deployment reads with one HEAD each, marks
them `stored`, and binds them to the deployment in `deployment_segments`. A hash can live in more
than one segment; every reader picks the most recently stored one.

One step, `admitSegments`, is the only way a location becomes part of a deployment. Deploy
admission, the per-project backfill and the operator asset migration all call it. Under the
project lock it marks stored the uploads its caller verified, unless GC revoked them meanwhile,
finds the newest stored location of every hash, and binds the deployment to exactly those
segments. That replaces whatever the deployment was bound to before: the stored segments it
reuses, bound when the deployment is created so GC keeps them until admission, and segments a
repack superseded. GC protection follows from that binding alone. Each caller verifies its own
way: a HEAD for an upload, a full read-back for the migration, and a protected deployment's
listing for the backfill. The HEAD runs outside the lock, so a wave of R2 round trips does not
hold GC or the project's other deploys. That is safe because callers pass the row ids they
verified, not keys: GC deletes an object in the transaction that deletes its row, so a row that
survives still has its object, and `admitSegments` never stores a revoked one. A key could by
then name a new row whose object was never uploaded.

Each deployment row keeps `asset_count`, `asset_bytes` and `asset_index`, the SHA-256 of its index
object. History queries read those columns, never `asset_hashes` or `manifest`.

## Preflight and admission

Preflight is one query: the newest stored location of each declared hash whose size matches.
Hashes with none are needed. CLIs that send `assetSegments: true` also get the segment rule: if the
locations would make the deployment read more than `DEPLOYMENT_SEGMENT_LIMIT` (256) segments,
preflight also asks for the hashes of the segments that hold the fewest of this deployment's bytes,
until the rest plus the new segments fit. This keeps the Worker upload's read count bounded, packs
old single-asset objects into segments on the next deploy, and needs no background compaction. An
older CLI never gets the rule, since it would upload to the same per-asset keys again.

Admission is one query for the same locations. Every unexpired pending segment holding a declared
hash is checked with a HEAD, including repacks of hashes already stored elsewhere, so the bundle
the segment rule asked for replaces the objects it packs and the next preflight asks for nothing.
When an older CLI uploaded more than six per-asset objects, admission
lists `assets/{projectId}/` instead, as before, so a large upload stays within the subrequest
budget. That is the slow path older CLIs keep.

A connected app's publish approval uploads under its own prefix,
`asset-segments/{projectId}/approvals/{approvalId}/`: segments by the same name, and per-asset
objects from `upload-urls` under `assets/{blake3}`, since R2 cannot check BLAKE3. Admission finds
those like an older CLI's, a HEAD each for one wave and a listing of the prefix past it. The layout is the app's
claim, so the prefix keeps it the app's own. An owner deploy never admits a pending segment under an
approval prefix, and an approval's deploy admits only those under its own, after reading every asset
in them and checking BLAKE3 against the approved artifact. One that differs is discarded. Once
stored, a segment there is an ordinary one any deploy may reuse. The approval's deploy also reads
the already stored assets it reuses, and skips the segments it read at admission.

## The segment reader

One reader serves the Worker upload, the Durable Object host restore, approved-asset checks, the
security scan input and dispatch. It takes the hashes to read and their locations, groups them by
segment, merges ranges with gaps of at most 256 KiB, and reads each merged range with one ranged
GET, six at a time.

The Worker upload reads per Cloudflare bucket: the first part a bucket needs reads every part of
that bucket at once. So a bucket costs one GET per segment it touches, whatever order Cloudflare
picks. Cloudflare's session may group hashes differently from segments; a deploy that sent hashes
in segment order and had Cloudflare keep that order would read each segment once. That needs a
measurement against a real account, which this change did not make.

Every part is still checked against its BLAKE3 asset hash as the upload body encodes it. On a
mismatch the deploy fails, the segment's R2 object is deleted, its locations are removed and its
row goes back to an expired `pending`, so preflight asks for those assets again and a re-upload of
the same bytes can reuse the key.

## Deployment index

The executor writes the index before the routing switch. Its JSON is
`{"v":1,"segments":[key,...],"files":[[path,hash,size,segment,offset],...]}`, sorted by path.
`segment` is `-1` for the deploy-local cache buster, whose bytes live with the deployment. The
digest is the SHA-256 of those bytes.

Dispatch never reads the R2 object. The executor also writes KV shards `manifest:{d}:{n}` of about
512 files each, `{"v":1,"segments":[...],"files":{path:[segment,offset,size,hash]}}`, placed by
FNV-1a of the path modulo the shard count, and a header `manifest:{d}` = `{"v":2,"shards":N}`,
written after its shards. Dispatch keeps each deployment's shard count and its parsed shards in
per-isolate caches, since neither key ever changes, and serves an asset with one ranged GET.

Deleting an index takes the shard count from the header, or from the index object when the
header is missing or unreadable, deletes the shards, then the header, then the object. The object
is written first and deleted last, so a publish or a cleanup that stops partway leaves enough to
finish on a retry. Worker and static deploys record the index for compensation before they
publish it.

The routing record does not carry the shard count. About ten callers rebuild routing JSON
(suspension, Zero Trust, rollback, recovery, domains), and each would have to thread the count
through. Reading the immutable header once per isolate costs one cached KV read per deployment. Legacy `manifest:{id}` maps are still read as before, without the isolate cache.

A Durable Object snapshot stores the index digest instead of the full manifest. Its restore reads
the index, checks the digest, and reads the bytes through the segment reader.

## Garbage collection

GC is one statement under the project lock: delete the project's segments that are stored, or
pending past their expiry, and that no protected deployment reads. Protected deployments are the
same as before: retained, holding a stored bundle, active, or not yet terminal. It revokes them
first, removing their locations; then, one R2 delete batch of 1,000 per transaction, it takes the
lock again, deletes the rows still revoked and their objects. A deploy that registered a key again
in between keeps it, and a failed batch leaves its rows revoked for the next run. There is no budget, no listing and no JSON. Evicted
deployments' index objects and KV keys are deleted with their bundle.

An object R2 holds that no row names is never deleted, except by project teardown.

## Migration

The first preflight or admission of a project after the upgrade registers, under the project lock,
every `assets/{projectId}/{hash}` object its protected deployments list in `asset_hashes` as a
single-asset segment, without copying, admits it for those deployments, skips hashes with a
`revoked-assets/` marker from 0099, and records `asset_locations_backfilled_at`. GC stays off for a
project until then. Objects uploaded before the upgrade that no deployment lists are never
collected.

The operator asset migration copies a legacy deployment's KV and shared R2 assets to
`assets/{projectId}/{hash}`, or reads back an object already there, such as one an older CLI
uploaded and abandoned. It registers the page's objects in a short locked transaction before
reading them, which keeps a pending row from expiring meanwhile, and admits exactly those rows in
the transaction that publishes the page, so GC keeps every object its serving manifest names. A
row already stored but bound to no deployment stays stored, so GC can still collect it during the
copy. That fails safe: admission matches rows by id, reports the asset missing, and the operator
applies the page again.

Projects with more than 256 assets then re-upload them once, as segments, on their first deploy
with a new CLI. Old deployments keep their single `manifest:{id}` key and `asset_hashes`.
`asset_hashes` is read-only from this release and can be dropped once no protected deployment of
any installation still needs it: the first release after every project with a protected deployment
from before this one has deployed again, or one release later with a migration that backfills the
index for the rest.

## Rollback

The schema change only adds tables and columns, so the previous release runs on it. Deployments
made after the upgrade have no `asset_hashes`, no full `manifest:{id}` and, when uploaded as
segments, no per-asset objects, so the previous release cannot serve, roll back to or restore them.
Do not roll the platform back past this release once a deploy has run on it; deploy again after
upgrading if it happened.

## Not chosen

- A larger pack cap, or packs the platform builds: neither helps a first deploy.
- Giving Cloudflare's upload token to the CLI: every deploy would upload the whole site, and the
  platform would lose its BLAKE3 check.
- One row per asset per deployment: 100,000 rows per deploy for data that never changes.
- `jsonb` set operations on `asset_hashes`: still loads and compares whole manifests.
- A background compaction job: the segment rule repacks on the next deploy without one.
