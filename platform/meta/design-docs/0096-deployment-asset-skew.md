---
title: Hashed assets across a deployment cutover
status: implemented
created: 2026-12-09
---

# Hashed assets across a deployment cutover

A page and its hashed assets can resolve against different deployments. Dispatch reads the routing record from KV with a 60-second cache, so for a while after a cutover a request sees either the old or the new record. A document served by one deployment can then request its CSS and JavaScript from the other, which does not have those file names. A page loaded before the cutover has the same problem for as long as it stays open and lazy-loads chunks.

## Recent deployments

The API keeps a per-project list of the most recent deployments that have a serving manifest, newest first, at `recent-deployments/{projectId}.json` in the assets R2 bucket. It adds a deployment after writing that deployment's serving manifest and before routing changes. A rollback does not reorder the list: its target is normally still listed. R2 is strongly consistent, so the list names a new deployment before any routing record does. The write is best effort: a failure costs the fallback, not the deploy.

When a GET under the hashed-assets prefix is not in the routed deployment, dispatch reads the list, looks the path up in the other listed manifests, and serves the mirrored bytes with the immutable cache policy only when that deployment’s Vite client manifest lists the file in `immutableFiles`. Builds without this metadata keep their routed response. The routed deployment counts as missing the file when a static manifest does not list it, or when a Worker deployment answers 404 or the HTML shell from `not_found_handling`. A request the shared asset cache skips (credentials, Range) takes the same fallback on the general serving path.

## Rules to keep

- Read another deployment's manifest with a short KV cache. KV caches a miss like a hit, and the routed deployment later reads the same key with a day-long cache.
- The fallback never makes a response worse. Any failure keeps the routed deployment's own answer.
- Never cache a miss as the asset. A `text/html` 200 for a path that is not an HTML file is the not-found shell; dispatch neither stores it nor serves a stored one.
- The list is advisory. A listed deployment that failed or was evicted has no manifest and is skipped. Assets are project-scoped, and private previews are separate projects, so the list cannot expose another project's files.

The list holds five deployments. A file deleted in a newer deployment stays reachable by its exact hashed URL until its deployment leaves the list or retention removes its bytes.

Recording is in [assets](../../packages/api/src/assets.ts); the lookup is `serveRecentDeploymentAsset` in [dispatch](../../packages/dispatch/src/index.ts). Document and unhashed-asset requests are not covered: they always come from the routed deployment.
