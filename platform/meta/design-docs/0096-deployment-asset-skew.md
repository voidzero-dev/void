---
title: Hashed assets across a deployment cutover
status: implemented
created: 2026-12-09
---

# Hashed assets across a deployment cutover

A page and its hashed assets can resolve against different deployments. Dispatch reads the routing record from KV with a 60-second cache, so for a while after a cutover a request sees either the old or the new record. A document served by one deployment can then request its CSS and JavaScript from the other, which does not have those file names. A page loaded before the cutover has the same problem for as long as it stays open and lazy-loads chunks.

## Recent deployments

The API keeps a per-project list of the most recent deployments that have a serving manifest, newest first, at `recent-deployments/{projectId}.json` in the assets R2 bucket. After a successful deploy, recovered cutover, or rollback, the API rebuilds the list from committed, retained deployments. It prioritizes the new deployment and the one it replaced. The write is best effort, so an R2 failure does not stop a deploy.

Both sides of a cutover must be findable from the first request that sees the new routing record. Right before a cutover changes routing, also when recovery finishes one that died, it updates the list under the project lock:

- It adds the live deployment if it is missing, as on the first deploy after a platform upgrade or after a failed write.
- It records the new deployment as `pending`, next to the committed ones instead of among them. Dispatch looks there first. A location with the old routing record can then serve the new page's files before the cutover commits.

The commit's own write drops `pending`. A failed deploy or rollback withdraws it in the step that restores routing, and leaves the committed deployments as they were. So does a deploy or recovery that settles a cutover somebody else abandoned: `restoreCommittedProject` puts back the committed deployment and ends the entry of the one that did not commit. Cutovers can overlap: a rollback records its history after it gives up the project, when a deploy may already be pending. All writes therefore go through one function under the project lock, which lets a cutover end only its own entry. Deleting the failed deployment's asset index would not be enough: KV keeps serving the index for a minute, dispatch keeps it in memory for longer, and a cutover that fails after routing changed keeps it. Dispatch reads the list from R2 on every lookup, so a withdrawal takes effect at once. If the API dies before that, `pending` expires after two minutes, longer than any location keeps an old routing record.

The lookup never remembers that a pending deployment has a file, and a browser keeps such a file for a minute at most. Its bytes may be cached, since they are kept by their hash.

A deployment's asset index exists before anything points at the deployment, in the list or in routing. Otherwise a request in between makes KV report the index as missing for a minute, and the files stay 404 although the cutover succeeded. A deploy publishes its index before it claims the cutover. A recovery checks the index of the cutover it finishes, and repairs a missing one, before it announces it. A deploy that fails before routing changes deletes its index. If the API dies right after that, the recovery refuses the cutover and restores the live deployment. A rollback, and whatever restores the live deployment, needs no check under the lock: it only goes to a retained deployment, and an index is deleted only once its deployment is no longer retained.

The list only helps, so it can't hold up a deploy. A connection that sits idle in a transaction for about 10 seconds is closed ([0097](./0097-content-addressed-worker-modules.md)). Each update of the list therefore has two seconds for its read, its write and one retry, and the deploy goes on without it after that. The retry waits 1.2 seconds, because R2 allows one write a second to a key and a small deploy can commit sooner than that after its announcement. R2 calls can't be aborted, so a write that was given up on can still land once the lock is gone. Each write is conditional on the version it read, so it can't replace a newer list.

That leaves three cases where the list is out of date for a while:

- **An announcement that gives up.** The new deployment is never `pending`. A freshly loaded page at a location that still has the old routing record can get 404 for its own files, for up to 60 seconds. It ends sooner if the commit can update the list.
- **A commit that gives up.** The new deployment stays `pending` until that lapses. Requests find its files through routing, and the next cutover adds it to the list before it changes routing. If the next deploy can't update the list either, open pages of this deployment get 404 for its files until a deploy can.
- **A withdrawal that gives up, or an announcement that lands after its own withdrawal.** The failed deployment stays `pending` for at most two minutes from its announcement. Until then, dispatch looks there first for a file the live deployment doesn't have, so a page of the failed deployment that is still open can load its files. The answer stays private for at most 60 seconds. The live deployment's own files don't change.

A router from before `pending` reads only the committed deployments, and an API from before it writes none.

When a path in the build's folder is not in the routed deployment's index, dispatch reads the list and looks the path up in the other listed indexes. It sends the file only when that deployment marked it as fingerprinted ([0107](./0107-asset-segments.md#deployment-index)), with the headers that deployment stored for it. A header rule can change how long a file is kept, and never whether it is found. For an index from before fingerprints were stored, the deployment's Vite client manifest has to list the file in `immutableFiles`. When no deployment has the file, dispatch answers `404` with `no-store` without starting the app. A framework's app is asked, because it can have a route in the folder.

When `run_worker_first` gives the path to the app, dispatch waits for the app to mark a missing file (`X-Void-Asset-Miss`) after middleware has run. That answer stays private and starts the app on the next request. What the lookup found is remembered in the edge cache for every other path and request, since a fingerprinted name always means the same bytes.

## The time a lookup takes

The lookup reads the list, the other deployment's index, its build manifest and the file, one after another. Until December 2026 it gave up after one second and answered 404. The first lookups at a location after a cutover find none of these cached, so they could run out of time although the file was there. Later ones found the index in KV's cache and succeeded, which made the gap look like a propagation delay. The lookup now has the same 10-second budget as any other asset read. A request that needs it would otherwise fail, so waiting is the better answer, and the routed deployment's own budget does not pay for it. The cost falls on files that no deployment has. Dispatch only knows that after reading every listed one, so with slow storage their 404 can take the whole budget.

## The replaced deployment

Requests that still see the old routing record run the replaced Worker. Worker retention therefore never evicts the deployment that was live before the cutover, even when the plan retains fewer deployments; the next deploy evicts it as usual. On a plan that retains one deployment, the project briefly holds two, and the replaced deployment stays available for rollback until the next deploy.

The protection lasts one deploy, not a fixed time. Two deploys of one project less than a minute apart can still evict a deployment that some locations route to.

## Rules to keep

- Read another deployment's manifest with a short KV cache. KV caches a miss like a hit, and the routed deployment later reads the same key with a day-long cache.
- The fallback never makes a response worse. Any failure keeps the routed deployment's own answer.
- Never cache a miss as the asset. Only the index says that a file exists, so an app's HTML at the URL of a script is never taken for the script.
- List only deployments that went live, and keep one that is going live apart in `pending`.
- The list is advisory. An evicted deployment with no manifest is skipped. Assets are project-scoped, and private previews are separate projects, so the list cannot expose another project's files.

The list holds five deployments. A file deleted in a newer deployment stays reachable by its exact hashed URL until its deployment leaves the list or retention removes its bytes, and at a location that cached it until that entry goes.

Recording is `announceAssetCutover` and `publishRecentAssetDeployments` in [recovery](../../packages/api/src/deploy/recovery.ts); the lookup is `findRecentFile` in [dispatch](../../packages/dispatch/src/deployed-file.ts). Document and unhashed-asset requests are not covered: they always come from the routed deployment.
