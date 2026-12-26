---
description: 'Run local code against a project already deployed to your Void platform, including its database and storage.'
outline: deep
---

# Remote Development

To try a change against staging data, run your app locally and point its D1, KV, and R2 calls at the deployed project. The same `db.select()` now reads the staging database. Writes go there too.

## Prerequisites

Run `void connect <platform-address>` to sign in, then `void project link` and select the staging project. Deploy the project at least once so its resources exist.

## Enabling Remote Mode

### Via environment variable (one-off)

Start the dev server with remote bindings for this session:

```bash
VOID_REMOTE=1 vite dev
```

### Checking Remote Mode

Check the terminal before writing to staging. It lists the bindings that use remote data. For an app with D1, KV, and R2, you’ll see:

```
[void] Remote bindings active
         DB      → remote D1
         KV      → remote KV
         STORAGE → remote R2
```

If the terminal says it fell back to local bindings, follow the sign-in or project-link instructions and restart the dev server.

### In `void.config.ts` (persistent)

To use the linked project every time you start the dev server, set `remote` in your config.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  remote: true,
});
```

`VOID_REMOTE=0` switches back to local D1, KV, and R2 for one session.

## Supported Bindings

| Binding                                    | Local (default)                            | Remote                                     |
| ------------------------------------------ | ------------------------------------------ | ------------------------------------------ |
| D1                                         | Local SQLite via Miniflare                 | Remote D1 database                         |
| KV                                         | Local file-backed KV                       | Remote KV namespace                        |
| R2                                         | Local file-backed R2                       | Remote R2 bucket                           |
| AI                                         | Always proxied                             | Always proxied                             |
| [Feature flags](./flags.md#try-it-locally) | Declared fallback without a native binding | Linked project’s flag rules when available |

AI requests use your platform’s account and allowance in both local and remote mode. There is no local AI simulator.

## Limitations

- **Network latency:** each binding call makes a network request, so responses may be slower than local development.
- **Middleware and catch-all routes:** the deployed app's middleware and routes don't run for binding calls, but only with an updated project deployment. Without one, middleware that redirects signed-out visitors makes writes and D1 queries fail.
- **R2 multipart uploads:** `createMultipartUpload()` and `resumeMultipartUpload()` are not supported in remote mode.
- **R2 range and conditional reads:** in remote mode, `get()` ignores request headers passed as `range` or `onlyIf` and returns the whole object. For example, `get(key, { range: request.headers, onlyIf: request.headers })` returns the whole object when the request has a `Range` or `If-None-Match` header. `get()` throws when `range` or `onlyIf` is an object that asks for a byte range or a condition, such as `{ offset: 0, length: 100 }` or `{ etagMatches: etag }`.
- **R2 conditional writes:** `put(..., { onlyIf })` requires an updated platform and project deployment. Failed preconditions return `null`.
- **R2 metadata and list options:** custom metadata, HTTP metadata, and `list()` with `delimiter`, `startAfter`, or `include` require an updated project deployment. Without one, `list()` with these options and `put()` with metadata other than `contentType` throw an error.
- **KV metadata:** `put(..., { metadata })` and `getWithMetadata()` require an updated project deployment. Without one, `put()` with metadata throws an error and `getWithMetadata()` returns `null` metadata.
- **D1 rows from `run()`:** `run()` returns rows in `results`, for example from `INSERT ... RETURNING`, only with an updated project deployment. Without one, `results` is `undefined`. `all()` returns the rows in both cases.
- **Error messages:** a failed D1, KV, or R2 call reports the binding's error after `remote: Proxy request failed with 500:`, for example `D1_ERROR: UNIQUE constraint failed: users.email`, only with an updated project deployment. Without one, the message does not include the binding's error.
- **D1 dump:** `db.dump()` is not supported in remote mode.
- **D1 batches:** `db.batch()` requires an updated platform and project deployment.
