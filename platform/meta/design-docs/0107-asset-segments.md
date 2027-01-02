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
| What a deploy reads | `deployment_segments`                                          | Deploy creation and admission          |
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

One step, `admitSegments`, is the only way a deploy's locations become part of a deployment.
Under the project lock it marks stored the uploads admission verified, unless GC revoked them
meanwhile, finds the newest stored location of every hash, and binds the deployment to exactly
those segments. That replaces whatever the deployment was bound to before: the stored segments it
reuses, bound when the deployment is created, and segments a repack superseded. The binding
protects a deployment until it publishes its index (see [Garbage collection](#garbage-collection)).
The HEAD runs outside the lock, so a wave of R2 round trips does not hold GC or the project's other
deploys. That is safe because admission passes the row ids it verified, not keys: GC deletes an
object in the transaction that deletes its row, so a row that survives still has its object, and
`admitSegments` never stores a revoked one. A key could by then name a new row whose object was
never uploaded.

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
`{"v":1,"segments":[key,...],"policies":[...],"files":[[path,hash,size,segment,offset,policy],...]}`, sorted by path.
`segment` is `-1` for the deploy-local cache buster, whose bytes live with the deployment. The
digest is the SHA-256 of those bytes.

Dispatch never reads the R2 object. The executor also writes KV shards `manifest:{d}:{n}` of about
512 files each, `{"v":1,"segments":[...],"policies":[...],"files":{path:[segment,offset,size,hash,policy]}}`, placed by
FNV-1a of the path modulo the shard count, and a header `manifest:{d}` = `{"v":2,"shards":N}`,
written after its shards. Dispatch keeps each deployment's shard count and its parsed shards in
per-isolate caches, since neither key ever changes, and serves an asset with one ranged GET.

A policy is what a file is sent with: `{"fingerprinted":true,"headers":[[name,value],...]}`. The API works
it out once, when the app is deployed, from the header rules and from what the CLI says about each file:
whether its name changes with its content, and whether `_headers` takes the one-year default away. Files
share a policy, so there are few. A fingerprint and a cache policy are two facts: the first decides
whether another deployment may still send the file ([0096](./0096-deployment-asset-skew.md)), the second
what a browser does with it.

Dispatch looks a path up in the routed deployment's index after redirects, rewrites and access checks,
unless `run_worker_first` gives the path to the app, and before the page cache and the app
(`answerWithFile` in [deployed-file.ts](../../packages/dispatch/src/deployed-file.ts)). It finds a file as
Cloudflare does, with one URL for each, and sends the stored headers to every visitor. Nothing depends on
what the URL looks like, on the visitor's cookies or on the app's answer. The bytes are cached by their
hash, so a file that didn't change stays cached across deploys. They come from Cloudflare's asset layer,
and from the segment when that layer has no usable copy.

The deployment's manifest and routing record say `filesFirst` when its build follows these rules. Without
it, the index has no policies, and dispatch goes by what the deployment was made with: the assets folder is
kept for a year whatever a rule says, a missing path goes to the app, `:name` in a header rule is literal
text, cached pages get no header rules, and a static site keeps its order (`answerInEarlierOrder`).
`fingerprinted` is left out for a file when the build doesn't say, as for another tool's. The file is then
kept for a year if it's in the assets folder, and never looked for in an earlier deployment.
`GET /capabilities` reports `filesFirst` as well. Without it, the CLI keeps sending
`run_worker_first: ["/**"]`, since an older dispatch relies on the app for its files.

Deleting an index first clears `asset_index` on the row, so a deployment that stays protected,
such as one whose stored bundle a later step fails to delete, is protected by its bindings instead
of naming an index GC would find missing. The hourly bundle sweep retries that bundle delete for an
evicted deployment as for a failed one, and clears `bundle_stored`, so GC then collects its
segments.

After clearing `asset_index`, the delete takes the shard count from the header, or from the index
object when the header is missing or unreadable, and deletes the shards, then the header, then the
object. The object is written first and deleted last, so a publish or a cleanup that stops partway
leaves enough to finish on a retry. Worker and static deploys record the index for compensation
before they publish it.

The routing record does not carry the shard count. About ten callers rebuild routing JSON
(suspension, Zero Trust, rollback, recovery, domains), and each would have to thread the count
through. Reading the immutable header once per isolate costs one cached KV read per deployment. Legacy `manifest:{id}` maps are still read as before, without the isolate cache.

A Durable Object snapshot stores the index digest instead of the full manifest. Its restore reads
the index, checks the digest, and reads the bytes through the segment reader.

## Garbage collection

GC deletes an object only when no protected deployment serves it. Protected deployments are the
same as before: retained, holding a stored bundle, active, or not yet terminal. What a deployment
serves is read from what it published, not from bookkeeping kept beside it:

| Deployment                            | Its references                                                      | Read from                        |
| ------------------------------------- | ------------------------------------------------------------------- | -------------------------------- |
| Published index (`asset_index` set)   | Every key in the index's `segments`                                 | The R2 index object              |
| Legacy (`asset_hashes` set, no index) | `assets/{projectId}/{hash}` for every hash, whatever store or scope | `asset_hashes`, in the statement |
| Not yet published (no `asset_index`)  | The segments it is bound to in `deployment_segments`                | `deployment_segments`            |

Dispatch reads a deployment's KV shards, which hold the same keys as its index object, since the
executor derives them from it. GC reads the object: one source per deployment, written before the
deployment can be routed, and immutable. Its `segments` list comes before `files`, so one 64 KiB
ranged read of the start usually holds it; a longer list is read whole. A protected deployment
whose index object is missing stops the run before anything is revoked.

A legacy deployment's KV `manifest:{id}` names a subset of the hashes in its `asset_hashes`: the
deploy wrote both from one manifest, and the operator migration changes a path's store, never its
hash. So the column covers every key the deployment could serve from R2, and GC reads it in the
same statement, under the lock, instead of KV, which another location may not see yet. This is
the rule the per-asset sweep before segments used. It also covers an operator migration whose
database transaction rolled back after its KV write: KV then names `assets/{projectId}/{hash}`
while `asset_hashes` still says `kv`, and the hash is listed either way.

Bindings remain for deployments that have not published an index: an in-flight deploy between
creation and publication, or one that failed before publishing and keeps a stored bundle. For
every other deployment they are a prefilter. GC first selects, under the project lock, the
segments that are stored or pending past their expiry, that no protected deployment is bound to,
and that no protected legacy deployment lists. If there are none, it stops without reading R2,
which is the common case right after a deploy. Otherwise it reads the index objects of the
protected deployments that have one and revokes the candidates none of them names, removing their
locations, in the same transaction. Then, one R2 delete batch of 1,000 per transaction, it takes
the lock again and deletes the rows still revoked and their objects. A deploy that registered a
key again in between keeps it, and a failed batch leaves its rows revoked for the next run.

The delete batches need not read the references again. A deployment can come to name a revoked
key only through admission, and a revoked row has no locations for admission to find. What a
deployment has already published never changes. A deployment that was unprotected when GC
selected and gains protection before a batch runs (an operator repairing the active pointer)
loses those objects as it would had GC finished first.

GC deletes only objects that have a row. Objects from before segments have none: those an older
platform wrote for a deployment, including Void 0.22's project-scoped R2 objects recorded with
`store: 'r2'` and no `scope`, and those the operator migration copies. They get one only when
an older CLI presigns the same hash again or the backfill registers them, and from then on GC
deletes them once no protected deployment lists their hash. Evicted deployments' index objects and
KV keys are deleted with their bundle. An object R2 holds that no row names is never deleted,
except by project teardown.

## Migration

The first preflight or admission of a project after the upgrade registers, under the project lock,
every `assets/{projectId}/{hash}` object its protected deployments list in `asset_hashes` with
`scope: 'project'` as a stored single-asset segment, without copying, so new deploys reuse it. It
skips hashes with a `revoked-assets/` marker from 0099 and records `asset_locations_backfilled_at`.
The listing is what proves the object was admitted. GC keeps these objects because the
deployments list them, not because of the backfill. Objects uploaded before the upgrade that no
deployment lists are never collected.

The operator asset migration copies a legacy deployment's KV and shared R2 assets to
`assets/{projectId}/{hash}`, or reads back an object already there, such as one an older CLI
uploaded and abandoned, then publishes the page under the project lock. It registers nothing: the
deployment it migrates is protected and lists every hash it copies, so GC keeps those keys before,
during and after the copy, including when the publish fails after its KV write.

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
- `jsonb` set operations on `asset_hashes` for every deployment: still loads and compares whole
  manifests. GC expands it only for legacy deployments, until the column is dropped.
- GC protection from bindings alone: every path that publishes something would have to keep them
  complete, and an older deployment shape or a rolled-back publish could leave a served object
  unprotected.
- A background compaction job: the segment rule repacks on the next deploy without one.
