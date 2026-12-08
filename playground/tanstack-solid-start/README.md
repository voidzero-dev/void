# TanStack Start for Solid Playground

Demonstrates Void integration with TanStack Start for Solid — TanStack handles routing and SSR, Void provides Cloudflare bindings, migrations, and deployment. The React counterpart is [`playground/tanstack-start`](../tanstack-start).

## Structure

```
src/
  router.tsx              # Router configuration
  routeTree.gen.ts        # Auto-generated route tree
  routes/
    __root.tsx            # Root layout with nav
    index.tsx             # Home page with server function
    users.tsx             # Users page — D1 query via server function
    smoke.tsx             # D1 and KV through server functions
    api/env.ts            # Server route reading `void/env`
crons/
  heartbeat.ts             # Scheduled handler
db/
  schema.ts                # Drizzle schema
  migrations/              # Users table with sample data
```

## Features

- **File-based routing** — TanStack's file-based routing from `src/routes/`
- **Server functions** — `createServerFn().handler()` from `@tanstack/solid-start`
- **D1 and KV** — server functions use `db` from `void/db` and `kv` from `void/kv`
- **SSR** — TanStack Start handles SSR + client hydration automatically
- **Plugin ordering** — `voidPlugin()` must come **before** `tanstackStart()` in the Vite plugins array, and `vite-plugin-solid` needs `ssr: true`
