# Solid Start Mode Playground

Solid 2's SSR start mode on Void. See [Solid Start Mode](../../docs/integrations/frameworks/solid-start.md) for the setup.

## Structure

```
src/
  App.tsx          # SSR page and a client counter
  smoke.server.ts  # "use server" functions reading D1 and KV
db/
  schema.ts        # Drizzle schema
  migrations/      # Users table with sample data
```

`vp dev` migrates local D1 on startup. Run `void db migrate` before `vp preview`.
