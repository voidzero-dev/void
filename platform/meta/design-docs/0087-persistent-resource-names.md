---
title: Persistent resource names
status: implemented
created: 2026-10-02
---

# Persistent resource names

## Contract

Keep every existing unnamed Durable State binding, class and migration tag, and
WebSocket class and ordered instance key unchanged. Optional static `name` pins
the existing identity before moving source. It belongs to `defineDurableState`,
`defineRoom` and `defineWebSocket`; it does not rename the HTTP endpoint or an
individual Durable Object instance.

`void info [--json]` uses shared application analysis locally, without executing
application source, authentication, provisioning or file writes. It displays
each current resource and this requested instruction:

```text
To preserve this resource when moving its code, add this to 'defineRoom':
  name: "chat-room",
```

Unmatched local identities in the existing `void.lock.json` are shown separately.
Suggestions must roundtrip to the recorded class/binding and, for Durable State,
the recorded migration tag. The CLI never guesses which moved definition owns
an old resource. Unknown identities require restoring the original source from
history to discover its name. No additional ledger or provider lookup is added.

## Implementation

The shared AST reader discovers static names, local constants, static spreads,
helper aliases and namespace imports. Dynamic explicit names fail; existing
unnamed dynamic definitions retain their prior scanning behavior. Identity
collision checks run before resource synchronization. Worker code imports only
the small name validator; parsing stays in tooling.

Generated class metadata and Durable State `__bind()` carry the authored name.
Runtime mismatches fail at startup instead of silently binding named definitions
to filename-derived replacements. The existing Cloudflare migration planner,
manifest versions, public imports and deployment orchestration remain in place.

For WebSocket parameter renames, optional synchronous `key({ params })` retains
the complete old key. Both request namespace selection and Durable Object hook
contexts use the callback. Without it, no-parameter routes use `default` and
parameter routes use ordered `name=value` pairs. Pinning a class alone cannot
preserve instances after parameter names change.

Native Void apps can use named Durable State on both direct Cloudflare and
[Void platform deployments](../../../docs/guide/durable-state.md). WebSocket
names and keys are supported on both targets. Pinning an existing name needs
no additional binding.

The [resource migration test](../../../packages/void/test/integration/resource-name-migration.test.ts)
builds Workers before and after a source move and exercises persisted state.
