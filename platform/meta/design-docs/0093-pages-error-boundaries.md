---
title: Pages not-found and error boundaries
status: implemented
---

# Pages not-found and error boundaries

## Where recovery starts

A Pages loader's 404 or an unexpected rendering failure can use the matched page's
boundary. Recovery happens inside the Pages route so middleware can still wrap the
result and explicit API, auth and redirect responses keep their semantics. A wholly
unmatched page has no trustworthy nested route or params and can use only the root
not-found boundary. The [Pages errors guide](../../../docs/guide/pages-routing/errors.md)
describes the file conventions and behavior in React, Vue, Svelte and Solid.

Mutation responses keep their action protocol. A retry fetches the submitting view
with GET, so recovering from an error never repeats a mutation. For deferred props,
the framework's rendering behavior determines whether a rejection reaches a boundary.

## Which layouts survive

A boundary belongs to its source directory, inside that directory's layout. A named
replacement inherits the slot it replaced. Two pages that share one error component
can therefore need different layouts. The compiler emits a finite set of render plans
and the client validates each plan ID against its own build. Recovery preserves healthy
outer layouts. If the owning layout itself fails, recovery moves outward. See the
[render-plan compiler](../../../packages/void/src/pages/boundary-plans.ts).

One known scanner issue also affects named layouts. Its missing-layout diagnostic
always suggests a `.vue` filename, including for the other three adapters.
See the [scanner](../../../packages/void/src/pages/scan.ts).

## When a response can still change

Before SSR returns a ready shell, a failed render can be discarded. Each eligible plan
gets at most one attempt, using the completed request's shared data and params. Loaders,
middleware and actions are never replayed. Only the sanitized status and message cross
the wire. A replacement 404 preserves cookies and middleware headers while discarding
headers describing the old body. If every plan fails, the server can still send a
standalone error document.

Once the shell is ready, streaming continues with the committed status. A deferred
response on a route with an applicable boundary starts with `no-store` because a late
failure cannot change its headers. Error payloads stay out of visited, prefetch and
ISR caches. In the browser, recovery belongs to the active navigation, so a late failure
from a previous visit cannot take over. Explicit refresh bypasses visited data.
See the [client recovery code](../../../packages/void/src/pages/boundary-client.ts).

Island documents and generated static 404s stay server-only during boundary rendering.
Adding a router to recover would change which layouts hydrate and which data reaches
the browser. An independent island keeps its own framework's error handling. Static
output gives existing explicit 404 documents precedence over the generated one.
