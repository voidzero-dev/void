---
title: Dispatch-Level Asset Caching
status: implemented
---

# Dispatch-level asset caching

Dispatch caches content-hashed static assets before invoking the tenant Worker. For eligible requests under the hashed asset prefix, the key includes the host, project ID, and rewritten asset path. This keeps immutable responses separate when a hostname moves between projects or a rewrite changes the target. Worker-first paths skip this cache. On a miss, dispatch obtains the asset and stores an immutable response. Non-hashed and dynamic paths follow their normal routing and cache rules.

The same edge layer caches successful mirrored responses when the Workers for Platforms asset fallback serves a missing Cloudflare asset. See [dispatch caching](../../../platform/packages/dispatch/src/index.ts), [asset fallback](./0066-wfp-asset-r2-fallback.md), and the [static assets guide](../../../docs/guide/edge/static-assets.md).
