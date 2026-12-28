---
title: Route-Aware ISR TTL Resolution
status: implemented
created: 2026-07-10
---

# Route-aware ISR TTL resolution

A flat map of patterns to TTLs loses pages that have no TTL. A catch-all such
as `/docs/*` can then cache a more-specific page that never opted into ISR.
The cache must resolve the same winning route as the application before
choosing its policy.

Managed deployments store renders in R2. After a purge, falling back to an older
KV entry could bring deleted HTML back for its original TTL. Legacy KV entries
therefore participate only in cleanup. Native Cloudflare deployments use their
own ISR KV namespace. Both scope renders to the deployment and routing variant.

See the [revalidation guide](../../../docs/guide/edge/revalidation.md) for cache
configuration and the [platform store](../../packages/api/src/isr-store.ts) for purge handling.

## Ordered page table

Void Pages builds emit every page in the router's authoritative match order,
including pages without `revalidate`. Platform validation and routing
serialization preserve that order. Consumers must not invent another
specificity ranking.

The shared [`resolvePageTtl`](../../../packages/isr/src/core.ts) applies the
winning page's policy:

- A positive page TTL enables ISR; an explicit zero opts out.
- A page with no explicit TTL consults the raw per-path configuration.
- A path that matches no page, or a legacy manifest without a page table,
  falls back to the flattened revalidation configuration.

Keep raw user configuration separate from the flattened map containing other
pages' TTLs. Otherwise a specific page can accidentally inherit its sibling
catch-all's policy. The API prewarm path, direct runtime and platform dispatch
use the shared resolver so writes and reads agree.

## Cache eligibility

Route policy alone does not authorize shared caching. API paths and asset
paths must bypass page ISR. Authentication, dynamic rendering, cookies,
response cache opt-outs and the shared page-cache policy also constrain reads
and writes. Do not repair only the write path: an earlier cached response can
be served before the application runs.

## Middleware runs before a stored page

A stored page saves rendering it and nothing else, so middleware for its path runs first, on every
target. The copy takes the place of the page's last step: after `middleware/`, and after the
middleware that `defineHandler()` or a `_middleware` file gives the page or route.

- **Native Cloudflare.** The Worker asks its own store at that step, in
  [`page-store.ts`](../../../packages/void/src/runtime/routing/page-store.ts).
- **A platform.** Dispatch has the store. Where `pageMiddleware` in the manifest covers the path, it
  sends the copy to the app as the body of a `POST` below `/__void/stored-page`, with the visitor's
  headers and the copy's in `Void-Stored-Page`. The app runs the visitor's request and answers from
  the copy. It returns `Void-Stored-Page: used`, or `unused` when middleware or another page answered.
  Dispatch refreshes a stale copy only after `used` with a 2xx or 304 response, because the refresh
  sends the same visitor's request. Any other path is answered without the app.

The app takes a copy only with that header, which dispatch strips from every visitor and the runtime
deletes unless a dispatch that strips it is in front (record 0103). The path alone means nothing.

What is stored is the page before middleware added anything. The app lists the page's own headers in
`Void-Page-Headers` when dispatch or the prewarm asks. It lists none when middleware replaced the body,
and then nothing is stored. A page that a fallback rule led to isn't stored either when middleware covers
the requested path or the destination. The answer as sent decides whether the page may be stored: a cookie,
`Cache-Control: private` or `Vary` from middleware says that it was made for one visitor.

The page can also change what middleware set, and a hit has to keep that. `headersForCopy()` in
`page-store.ts` compares the headers before and after the page, for every store:

- **Kept.** The copy leaves the header out. Middleware sets it again for the next visitor.
- **Replaced or removed.** The copy lists the name in `Void-Page-Overrides`, and a hit doesn't add
  middleware's value.
- **Added to.** The value has a part for one visitor. The copy says `Cache-Control: private`, so no
  store takes it, and a refresh deletes the copy it had.
- **Added to where middleware set nothing.** The copy lists the name with a `+`. A hit puts the value
  after the one that middleware sets for the next visitor.

The app also records which headers the page passed to `c.header()`. The result alone doesn't show that a
page removed a header which middleware sets only for others. A response that takes no header of
middleware, such as `new Response()`, is compared with none.

A rewrite in middleware can pick another page for the same URL. The copy says which page it is of in
`Void-Page-Path`, and is sent only when middleware picks that page again.

An app whose manifest has no `pageMiddleware` was built before this. Dispatch then answers with the
stored page itself and stores the whole answer, as it did. A stale routing record can also name an app
that doesn't know the request. It answers without `Void-Stored-Page`, and dispatch renders the page.

## Compatibility and verification

The ordered page table is an additive manifest field. Keep the flat map for
legacy consumers and non-page patterns. Absence is valid; malformed supplied
entries are rejected.

Regression coverage must include a specific page without a TTL below a
catch-all with a TTL, explicit zero, raw path-config inheritance, a path with
no page, legacy manifests, and API paths under a root catch-all. Verify
producer order, platform pass-through, prewarming and request-time behavior
together.

A TTL-zero exclusion list was rejected because it obscures general route
precedence. An application response header alone cannot fix cache reads that
happen before rendering. The full ordered page table preserves the information
every consumer needs without duplicating the router.
