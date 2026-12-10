---
title: Hashed assets across a deployment cutover
status: implemented
created: 2026-12-09
---

# Hashed assets across a deployment cutover

A page and its hashed assets can resolve against different deployments. Dispatch reads the routing record from KV with a 60-second cache, so for a while after a cutover a request sees either the old or the new record. A document served by one deployment can then request its CSS and JavaScript from the other, which does not have those file names. A page loaded before the cutover has the same problem for as long as it stays open and lazy-loads chunks.

## Recent deployments

The API keeps a per-project list of the most recent deployments that have a serving manifest, newest first, at `recent-deployments/{projectId}.json` in the assets R2 bucket. After a successful deploy, recovered cutover, or rollback, the API rebuilds the list from committed, retained deployments. It prioritizes the new deployment and the one it replaced, including on the first deploy after a platform upgrade. Until the best-effort R2 write finishes, dispatch can still see the previous list.

When a GET under the hashed-assets prefix is not in the routed deployment, dispatch reads the list, looks the path up in the other listed manifests, and serves the mirrored bytes with the immutable cache policy only when that deployment’s Vite client manifest lists the file in `immutableFiles`. Builds without this metadata keep their routed response. The routed deployment counts as missing the file when a static manifest does not list it, or when a Worker deployment answers 404 or the HTML shell from `not_found_handling`. A request the shared asset cache skips (credentials, Range) takes the same fallback on the general serving path. On Worker-first Void Pages and SSR routes, dispatch waits for the SDK to mark a genuine asset miss after middleware runs. Recovered responses there stay private and run through the Worker on the next request.

## The replaced deployment

Requests that still see the old routing record run the replaced Worker. Worker retention therefore never evicts the deployment that was live before the cutover, even when the plan retains fewer deployments; the next deploy evicts it as usual. On a plan that retains one deployment, the project briefly holds two, and the replaced deployment stays available for rollback until the next deploy.

The protection lasts one deploy, not a fixed time. Two deploys of one project less than a minute apart can still evict a deployment that some locations route to.

## Rules to keep

- Read another deployment's manifest with a short KV cache. KV caches a miss like a hit, and the routed deployment later reads the same key with a day-long cache.
- The fallback never makes a response worse. Any failure keeps the routed deployment's own answer.
- Never cache a miss as the asset. HTML documents use the deployment-versioned serving path because a Worker can return the SPA shell for a missing `.html` or `.htm` file. For other asset paths, dispatch also rejects an HTML shell from both the Worker and the immutable cache.
- The list is advisory. An evicted deployment with no manifest is skipped. Assets are project-scoped, and private previews are separate projects, so the list cannot expose another project's files.

The list holds five deployments. A file deleted in a newer deployment stays reachable by its exact hashed URL until its deployment leaves the list or retention removes its bytes.

Recording is in [cutover finalization](../../packages/api/src/deploy/recovery.ts); the lookup is `serveRecentDeploymentAsset` in [dispatch](../../packages/dispatch/src/index.ts). Document and unhashed-asset requests are not covered: they always come from the routed deployment.
