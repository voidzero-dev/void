# Solid Start Mode Playground

Solid 2's SSR start mode (`solid({ start: true, ssr: true, serverFunctions: true })` from `@solidjs/vite-plugin`) on Void. `void.config.ts` sets `inference.framework: 'solid-start'`, because `@solidjs/vite-plugin` also builds SPAs and Void can't tell the modes apart from `package.json`.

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
