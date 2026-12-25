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

The lookup never puts a pending deployment's file in a shared cache. In apps that don't run first for their files, a location that already routes to that deployment does cache them. Those entries span deployments, so it can still serve them after the cutover fails.

A deployment's asset index exists before anything points at the deployment, in the list or in routing. Otherwise a request in between makes KV report the index as missing for a minute, and the files stay 404 although the cutover succeeded. A deploy publishes its index before it claims the cutover. A recovery checks the index of the cutover it finishes, and repairs a missing one, before it announces it. A deploy that fails before routing changes deletes its index. If the API dies right after that, the recovery refuses the cutover and restores the live deployment. A rollback, and whatever restores the live deployment, needs no check under the lock: it only goes to a retained deployment, and an index is deleted only once its deployment is no longer retained.

The list only helps, so it can't hold up a deploy. A connection that sits idle in a transaction for about 10 seconds is closed ([0097](./0097-content-addressed-worker-modules.md)). Each update of the list therefore has two seconds for its read, its write and one retry, and the deploy goes on without it after that. The retry waits 1.2 seconds, because R2 allows one write a second to a key and a small deploy can commit sooner than that after its announcement. R2 calls can't be aborted, so a write that was given up on can still land once the lock is gone. Each write is conditional on the version it read, so it can't replace a newer list.

That leaves three cases where the list is out of date for a while:

- **An announcement that gives up.** The new deployment is never `pending`. A freshly loaded page at a location that still has the old routing record can get 404 for its own files, for up to 60 seconds. It ends sooner if the commit can update the list.
- **A commit that gives up.** The new deployment stays `pending` until that lapses. Requests find its files through routing, and the next cutover adds it to the list before it changes routing. If the next deploy can't update the list either, open pages of this deployment get 404 for its files until a deploy can.
- **A withdrawal that gives up, or an announcement that lands after its own withdrawal.** The failed deployment stays `pending` for at most two minutes from its announcement. Until then, dispatch looks there first for a file the live deployment doesn't have, so a page of the failed deployment that is still open can load its files. The answer stays private for at most 60 seconds. The live deployment's own files don't change.

A router from before `pending` reads only the committed deployments, and an API from before it writes none.

When a GET under the hashed-assets prefix is not in the routed deployment, dispatch reads the list, looks the path up in the other listed manifests, and serves the mirrored bytes with the immutable cache policy only when that deployment’s Vite client manifest lists the file in `immutableFiles`. No `Cache-Control` rule that can match a listed file sets anything but the default. The order of the rules doesn't matter, because the build and dispatch read some patterns differently, and a rule that only one of them matches must not make a file immutable. Every managed deploy checks the list again while it hashes the files, since a build command can replace `_headers` after Vite wrote it and one build can be deployed with different rules. It then sends a corrected copy of the client manifest, and leaves the build output as it is. Builds without this metadata keep their routed response. The routed deployment counts as missing the file when a static manifest does not list it, or when a Worker deployment answers 404 or the HTML shell from `not_found_handling`. A request the shared asset cache skips (credentials, Range) takes the same fallback on the general serving path. On Worker-first paths of a Void app, dispatch waits for the SDK to mark a genuine asset miss after middleware runs. Recovered responses there stay private and run through the Worker on the next request, but not through the lookup: the file itself is in the edge cache.

## The time a lookup takes

The lookup reads the list, the other deployment's index, its build manifest and the file, one after another. Until December 2026 it gave up after one second and answered 404. The first lookups at a location after a cutover find none of these cached, so they could run out of time although the file was there. Later ones found the index in KV's cache and succeeded, which made the gap look like a propagation delay. The lookup now has the same 10-second budget as any other asset read. A request that needs it would otherwise fail, so waiting is the better answer, and the routed deployment's own budget does not pay for it. The cost falls on files that no deployment has. Dispatch only knows that after reading every listed one, so with slow storage their 404 can take the whole budget.

## The replaced deployment

Requests that still see the old routing record run the replaced Worker. Worker retention therefore never evicts the deployment that was live before the cutover, even when the plan retains fewer deployments; the next deploy evicts it as usual. On a plan that retains one deployment, the project briefly holds two, and the replaced deployment stays available for rollback until the next deploy.

The protection lasts one deploy, not a fixed time. Two deploys of one project less than a minute apart can still evict a deployment that some locations route to.

## Rules to keep

- Read another deployment's manifest with a short KV cache. KV caches a miss like a hit, and the routed deployment later reads the same key with a day-long cache.
- The fallback never makes a response worse. Any failure keeps the routed deployment's own answer.
- Never cache a miss as the asset. HTML documents use the deployment-versioned serving path because a Worker can return the SPA shell for a missing `.html` or `.htm` file. For other asset paths, dispatch also rejects an HTML shell from both the Worker and the immutable cache.
- List only deployments that went live, and keep one that is going live apart in `pending`.
- The list is advisory. An evicted deployment with no manifest is skipped. Assets are project-scoped, and private previews are separate projects, so the list cannot expose another project's files.

The list holds five deployments. A file deleted in a newer deployment stays reachable by its exact hashed URL until its deployment leaves the list or retention removes its bytes, and at a location that cached it until that entry goes.

Recording is `announceAssetCutover` and `publishRecentAssetDeployments` in [recovery](../../packages/api/src/deploy/recovery.ts); the lookup is `readRecentBuildFile` in [dispatch](../../packages/dispatch/src/index.ts). Document and unhashed-asset requests are not covered: they always come from the routed deployment.
