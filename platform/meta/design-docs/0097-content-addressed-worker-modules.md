---
title: Content-addressed Worker modules
status: proposed
created: 2026-12-10
---

# Content-addressed Worker modules

A redeploy should upload and store only the Worker modules that changed. Today a managed
deploy of a 1,303-module app with a custom Durable Object moves every module twice. The
CLI PUTs all of them to `deployment-inputs/{project}/{uuid}/{i}`. Before the Cloudflare
upload, `storeDurableObjectSnapshot` copies them again to
`worker-bundles/{project}/{deployment}/durable/modules/{name}`. That copy streams through
the API isolate and is estimated at about 215 seconds for this app. Native Cloudflare
deploys are not affected and do not change.

## Module store

Modules live in one store per project, keyed by content:
`worker-modules/{projectId}/{sha256}`. The store is outside `worker-bundles/{projectId}/`,
where every segment after the project is a deployment ID, and outside `deployment-inputs/`,
which run cleanup and the 24-hour sweep delete. Keeping it per project means teardown stays
per project, and a deployer cannot learn about another project's code from which hashes
the store already holds.

The bytes stored under a key must hash to that key. Each writer enforces this:

- **The CLI writes to the store directly** through presigned PUTs. The signature covers
  `Content-Length`, `Content-MD5` and `If-None-Match: *`, the same headers the asset upload
  and the security local check already sign. R2 rejects a body of the wrong size or MD5,
  and it refuses to overwrite an object that already exists. A URL therefore cannot replace
  a good module after it is uploaded, which was the reason not to point snapshots at deploy
  inputs. R2 does not tie a key to its SHA-256, so an object can still hold wrong bytes.
  When the listing shows a stored object whose size, or whose ETag (the MD5 of a one-part
  object), differs from the request, the platform reads that object once. Only if its bytes
  do not hash to the key does it sign `If-Match: "<that ETag>"` instead, so the PUT
  replaces exactly the object it checked. An object larger than any module Cloudflare
  accepts (64 MiB) is wrong without a read. One request reads at most 32 objects, and the
  reads share a 30 second deadline; none starts after it. An object not checked gets no
  URL, so the CLI takes it as stored, admission (another size) or the run's digest check
  (the same size) reports it, and the next request reads it. The CLI treats `412` as
  success under either condition: another upload got there first, admission checks sizes
  again, and readers check bytes.
- **The platform promotes modules into the store** from inputs that did not go there
  directly: inline deploys, connected apps, and CLIs that predate the store. It uses the
  existing verified streaming copy (`putDurableSnapshotModule`), and only for hashes the
  store does not hold. Old CLIs sign only the length of their input objects, so the copy
  must hash what it reads. A stored object of another size, or, for an inline module hashed
  in memory, another MD5, holds wrong bytes. The copy overwrites it with
  `onlyIf: { etagMatches }` and reads it back. A staged module of the same size is not read
  again to compare, because that read would cost the time the snapshot saves. Readers
  catch such an object instead.
- **Every reader checks the bytes again.** `r2WorkerModule` verifies size and SHA-256 as it
  streams, so a store object with the wrong bytes fails the deploy or restore. It cannot
  ship different code. Nothing deletes a store object because a read or a listing found it
  wrong. R2 deletes take no condition, so a delete could remove a repair that landed after
  the check, and a short read may be the connection, not the object. A failed reader
  leaves the object, and repairs only overwrite it with an ETag condition, as above. The
  next deploy repairs it: a new CLI's `worker-upload-urls` sees the size or ETag differ
  from the module's and signs an `If-Match` PUT, and a promotion overwrites an object of
  another size, or another MD5 for an inline module. A staged module from an old CLI with
  the same size and wrong bytes stays until a new CLI deploys it, as described above.

### Rejected: S3 `CopyObject` for promotion

The API already holds R2 S3 credentials, so promotion could use server-side `CopyObject`.
That costs one Class A operation per module, sends no bytes through the isolate, and does
not hold one of the Worker's six connections while bytes stream. A first promotion of
1,303 modules would take seconds instead of minutes. However, `CopyObject` does not hash
what it copies. An old CLI's input can be overwritten for 30 minutes through its presigned
URL, so a copy could store different bytes under a hash key. That would break every later
deploy and restore that uses the key until a conditional overwrite repairs it. After this
design, promotion happens only for old CLIs and inline deploys, and only for modules that
changed. The streaming copy is cheap enough there. We can use `CopyObject` later for
sources the platform wrote and hashed itself (inline inputs) if a first deploy through
those paths turns out to matter.

## Upload protocol

The API's discovery document advertises `workerModuleStore: true`. The CLI uses the store
only when that flag is present:

```ts
// POST /projects/:id/deploy/worker-upload-urls
type Request = { modules: Array<{ name; size; sha256; md5 }>; store: true };
type Response = { id: string; uploads: Record<string, { url; headers }> }; // keyed by sha256
```

To decide which modules are missing, the platform lists `worker-modules/{projectId}/`,
starting each listing just before the first requested hash it has not yet seen. Listings
return sizes and ETags for up to 1,000 keys, so this costs at most one call per requested
hash and never more than one call per 1,000 keys of the store. It is never dearer than a
HEAD per module, and a store that grows with old uploads does not slow it down. The
response presigns only missing hashes, once per hash, even when two module names share the
same bytes. The CLI uploads those and then finalizes with
`workerInput: { id, modules, store: true }`. The admitted input points each module's `key`
at `worker-modules/{projectId}/{sha256}`. The executor streams every module from
`DeploymentInput.modules[i].key`, and the security scan reads staged input the same way.
Before it runs, the queued executor confirms each module and its size with one listing;
store keys are confirmed by one listing of the store instead of the upload prefix. The
`id` prefix still holds the input receipt, so idempotency and input cleanup do not change.

Admission repeats the store check **before** its transaction, so no R2 call holds the
project row lock or a database transaction open. A Hyperdrive connection left idle inside a
transaction while R2 answers can be closed under it. Before it starts, admission counts a
check in `projects.worker_module_checks` and the garbage collector counts a collection in
`projects.worker_module_collections`, both outside the lock, so a module present at the
check stays present while the operation runs:

- The count waits for a collection holding the lock, so that collection's deletions land
  before admission's check reads the store.
- A collection counted before admission's check, but locking after it, finds the check
  count moved and deletes nothing.
- A collection counted after admission's check either waits for the lock until admission
  has committed the references that protect its modules, or moves the collection count.
  Admission finds that under the lock, leaves the transaction before changing anything,
  checks the store again and retries.

A collection's count commits before it deletes anything, so a collection whose transaction
fails after deleting still moves it. Concurrent admissions do not disturb each other.

If a module disappeared between the URL request and admission, admission returns `409
worker_modules_missing` with the missing hashes. The CLI requests URLs for those hashes,
uploads them, and retries once. Store keys skip the 12-hour input age check, because
references protect them instead of time.

Compatibility:

| CLI | Platform | Behaviour                                                                                                             |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------- |
| new | old      | No discovery flag. The CLI uses today's protocol: one URL for each module index.                                      |
| old | new      | The request has no `store`, so the platform answers with today's response. The snapshot promotes only missing hashes. |
| new | new      | The CLI uploads only missing hashes. The snapshot copies nothing.                                                     |

### Original sources

Worker source maps leave out `sourcesContent`, which Cloudflare does not need to remap
stacks and which was most of a large app's upload. The build keeps that text as the
deployment's original sources instead: one file beside the Worker directory listing, for
each map, its `sources` and their text. It is a deliberate artifact of the deployment, not a
copy for one reader. Security scans read it today, and later checks such as build
verification can compare it with the repository or the bundle. A store CLI sends it as
`originalSources: { size, sha256, md5 }` in the URL request and
`workerInput.originalSources: { size, sha256 }` at finalize. It goes to the store like a
module but is not one. It does not count toward Cloudflare's Worker size, the input digest
leaves it out, and the executor never uploads it. Admission checks it with the modules, and
its hash is in the deployment's `modules.json`, so an unchanged rebuild does not upload it
again. The admitted input names it as `originalSources: { key, digest, size }`, which the
collector also counts as a reference. The security scan copies it into its snapshot as
`original-sources.json` and reads each map's text from it, so findings name the original
files. Old deployments and inline inputs keep their text in the maps.

## Snapshot version 2

`storeDurableObjectSnapshot` writes the encrypted `snapshot.json` with `version: 2`. Each
`files` entry carries `key` and `size` in addition to `name`, `contentType` and `sha256`.
`loadSnapshot` and `loadStoredWorkerModules` read v2 entries directly and need no listing.
They keep reading v1 snapshots, which have no `key`, from the per-deployment prefix. The
security scan's stored-bundle path goes through `loadStoredWorkerModules`, so it handles
both versions.

Every Worker deployment that uses the store, with or without a Durable Object, also gets a
plain `worker-bundles/{projectId}/{deploymentId}/modules.json` listing the hashes it
references. It holds no bindings, so the collector can read it without decrypting
anything. **This file is written before anything relies on the objects it protects.**
For a store upload, admission writes it inside the locked transaction that confirmed the
modules, which also covers deploys that run inside their request without the Queue. Until
that transaction commits, other connections see the file but no deployment row. The hourly
bundle sweep therefore leaves a prefix without a deployment row until nothing in it is newer
than `WORKER_MODULE_PROTECTION_MS`. For other inputs, the snapshot publishes the index under
the same project lock as the collector. After releasing the lock it checks which modules
are still present and copies any that are missing.

## Garbage collection

The existing deletion paths need no change. Retention eviction, failed-candidate recovery
in `deployment-recovery.ts`, and project teardown already delete the per-deployment
prefix, and with it `modules.json` and any v1 modules. Eviction currently
deletes the prefix only for `bundle_stored` deployments. It must now delete it for every
evicted Worker deployment. `deleteWorkerBundle` costs one listing when the prefix is empty.

A new collector, `collectWorkerModules`, runs after retention cleanup on each successful
Worker deploy. It holds the project row lock (`FOR UPDATE`), like
`withProjectAssetGcFence`:

1. **Referenced hashes.** The collector reads the `modules.json` of every deployment that
   is retained, `bundle_stored`, active, or not yet terminal. A missing file means a v1
   or pre-store deployment, which references nothing in the store. It adds the store keys
   in the payload of every `deployment_operations` row with `inputs_deleted = false`.
   That covers queued and running operations, and inputs that a waiting security scan
   holds.
   It deletes nothing when an admission began a store check since the collection was
   counted (see admission above).
2. **Unreferenced objects.** It lists `worker-modules/{projectId}/` and deletes keys that
   are not referenced and were uploaded more than an hour ago, using the window of
   `PENDING_UPLOAD_PROTECTION_SECONDS`. The window covers modules uploaded but not yet
   admitted, because a URL lives for 30 minutes.

Project teardown deletes the store prefix with the project's other R2 prefixes, in
`deleteProjectAssets`. A presigned PUT issued before teardown can still land afterwards, which is the same
gap direct asset uploads have. An hourly sweep closes it: it walks `worker-modules/` with a
cursor, like `deployment-input-sweep:v1`, and deletes the prefixes of projects that no
longer exist. The sweep also removes store prefixes left behind by a platform rollback.

## Migration and rollback

**No data migration.** The change adds no tables or columns, and existing snapshots stay
v1 and are read in place until retention evicts them. The store fills lazily. The first
deploy after the upgrade uploads every module once, and from then on deploys upload only
the modules that changed. `bundle_stored` keeps its meaning.

**Two releases.** Roll back the old code here, not the schema:

1. **Reader release.** Reads v2 snapshots and store keys in admitted inputs, runs the
   collector, the store teardown and the orphan sweep. It writes nothing new and does not
   advertise the discovery flag.
2. **Writer release.** Advertises `workerModuleStore`, accepts `store: true`, and writes v2
   snapshots and `modules.json`.

Rolling back from the writer release to the reader release is safe. Rolling back below
the reader release after the writer release has run would break restores. Code from before
the reader release looks for v2 modules under the per-deployment prefix and fails
"Custom Durable Object release module is missing", so rolling back or cutting over to a
v2 Durable Object deployment would fail. Operations notes will say so, like the existing
notes on token generations. For a forced rollback, an operator command
`void platform system materialize-durable-snapshots` copies each stored v2 snapshot's modules to
`worker-bundles/{p}/{d}/durable/modules/{name}`. v1 readers ignore the extra `key` and
`size` fields, so a materialized v2 `snapshot.json` restores under old code without
rewriting it. Run it on the newer release before rolling back. Each call copies six
modules at a time and starts no copy after four minutes, inside the CLI's 300-second
operator request timeout, or once its R2 calls could pass the 10,000 subrequests a Workers
Paid invocation may make. It reads up to six releases at once. It returns the release it stopped in as `nextCursor`, so a
release too large for one call continues on the next. Older executors confirm inputs
under the upload prefix, so an operation admitted with store keys and still queued fails
with "Durable deployment input is missing" and must be deployed again. Older code does not
collect store objects, so they accumulate until the platform is upgraded again.

## R2 operations for a 1,303-module redeploy

These counts assume 20 changed objects (10 modules and their source maps), a store of up
to 3,000 keys (three listing pages), and five deployments that hold references. Deletes are
free on R2 and are not counted.

| Step                                    | Today (`sebmck/durable-snapshot-deadline`) | New CLI, new platform | Old CLI, new platform |
| --------------------------------------- | -----------------------------------------: | --------------------: | --------------------: |
| `worker-upload-urls` store listing      |                                          — |                   3 A |                     — |
| CLI module PUTs                         |                                    1,303 A |                  20 A |               1,303 A |
| Admission listing and receipt           |                                        3 A |                   4 A |                   3 A |
| Application upload reads                |                                    1,303 B |               1,303 B |               1,303 B |
| Snapshot module copies                  |                          1,303 A + 1,303 B |                     0 |     3 A + 20 A + 20 B |
| `snapshot.json` and `modules.json`      |                                        1 A |                   2 A |                   2 A |
| Durable Object restore (listing, reads) |                              2 A + 1,303 B |               1,303 B |               1,303 B |
| Input cleanup and eviction listings     |                                        4 A |                   2 A |                   3 A |
| Collector                               |                                          — |             3 A + 5 B |             3 A + 5 B |
| **Total**                               |                      **2,616 A + 3,909 B** |    **34 A + 2,611 B** | **1,337 A + 2,631 B** |

The remaining 2,606 Class B reads are the two Cloudflare uploads. One is the application
Worker and the other is the Durable Object host at cutover. Cloudflare needs the whole
script both times, so the store cannot remove those reads. The latency saving is the
snapshot step, which drops to two small PUTs, and the CLI upload, which drops from 1,303 PUTs to 20. A Worker deploy without
a Durable Object has no snapshot or restore. With the new CLI it goes from 1,308 A +
1,303 B to about 33 A + 1,308 B.

## Out of scope

- The Durable Object host upload at cutover still sends every module, source maps
  included. Dropping maps from that upload would halve it but lose stack traces.
- Sharing one store across projects. It would save storage, but it would expose which
  hashes exist across tenants and complicate teardown.

## Verification plan

- Regression tests through the deploy route and the queued executor: a redeploy issues URLs
  only for changed hashes; a v2 snapshot restores at cutover and on rollback; a v1 snapshot
  still restores; a security scan reads both.
- Collector races under the project lock: concurrent admission of a module that only an
  evicted deployment referenced; `409 worker_modules_missing` and the CLI retry; a held
  security-scan input keeps its modules.
- Compatibility: the fake platform in `packages/void/test` without the discovery flag, and
  an old-protocol request against the new route.
- Live (checked 2026-12-10 with the platform's presigner): R2 refuses a second presigned PUT
  to an existing store key with `412`, a body whose MD5 differs with `400`, and a body of
  another length with `403`.
- Live (2026-12-11): a presigned PUT with a signed `If-Match` of the stored ETag, quoted or
  not, replaces the object; another ETag, or a missing key, gives `412`. A one-part
  object's ETag is the hex MD5 of its bytes. R2 accepts any bytes that match the signed MD5
  and length under any key. Neither the binding nor S3 `DeleteObject` takes a condition.
- Live (2026-12-11, a test platform on its own account, Workers Paid, an app of 2,611
  modules whose Durable Object class host also takes every module). R2 counts are from
  sampled analytics.

  | Deploy                      | Total | CLI uploads   | Snapshot | R2 Class A / B |
  | --------------------------- | ----: | ------------- | -------: | -------------: |
  | Before the store            | fails | 2,611         |  > 240 s |  5,050 / 2,134 |
  | New CLI, empty store        | 288 s | 2,611 in 71 s |    1.2 s |  2,612 / 5,196 |
  | New CLI, unchanged          | 111 s | 1             |    1.2 s |     18 / 5,087 |
  | New CLI, one module changed | 166 s | 6             |    1.1 s |     53 / 5,382 |
  | Old CLI, new platform       | 305 s | 2,611 in 99 s |    4.5 s |  2,684 / 2,083 |

  Before the store, every deploy of that app failed at the snapshot deadline. The remaining
  time is the two Cloudflare uploads and the steps after them. Restores of v1 and v2
  releases kept Durable Object state across rollbacks in both directions, between the
  reader and writer releases. A store object overwritten with other bytes of the same
  size failed the next deploy and was deleted; the deploy after that uploaded it again.
  That run predates the rule above: such an object now stays, and the next deploy
  replaces it with an `If-Match` PUT.
  A materialized v2 release restored on the release before the store.
