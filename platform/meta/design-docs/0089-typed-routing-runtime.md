---
title: Typed routing runtime
status: implemented
created: 2026-10-02
---

# Typed routing runtime

## Contract

The router compiler emits application imports, route/page metadata, lazy loaders
and factory calls. Typed Worker-safe production modules own ordinary request
execution: request context, rewrites and redirects, headers and fallbacks, HTTP
return conversion, Pages loaders/actions, client assets, error rendering and
Worker fetch wiring. Registration and feature-specific module exports remain
in generated entries.

The [routing runtime](../../../packages/void/src/runtime/routing/index.ts) owns each app's recursive dispatch state and imports the asset,
Pages, error and Worker modules. The compiler resolves its packaged path through
the private `#self/runtime/routing` import, using the existing package convention.
Public exports and package-root rewriting remain unchanged.

Client route declarations reference each handler module directly. This lets TypeScript
resolve a route's input and output without inferring a single Hono application type
that grows with the entire route tree. See the [route type generator](../../../packages/void/src/codegen/route-types.ts).

## Preserved behavior

Keep middleware ordering, original URLs and rewrite guards, managed routing,
asset and SPA fallback, HEAD behavior, Pages protocol and layouts, manifest and
dev CSS loading, request-local environment scopes, hidden platform bindings,
internal endpoint authentication, ISR and error overlays. Development loaders
refresh while production loaders cache and retry rejected imports. The emitted
runtime adds no provider bindings, provisioning calls or plan requirements.

The [runtime tests](../../../packages/void/test/unit/routing-runtime.test.ts)
exercise request behavior directly. The [integration tests](../../../packages/void/test/integration/typed-routing-runtime.test.ts)
exercise generated Workers with the packaged runtime.
