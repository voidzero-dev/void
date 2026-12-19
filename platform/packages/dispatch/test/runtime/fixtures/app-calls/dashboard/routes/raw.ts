/// <reference types="@cloudflare/workers-types" />
import { env } from 'cloudflare:workers';
import { defineHandler } from 'void';

type Binding = { fetch(request: Request): Promise<Response> };

// Calls `?app=` at `?path=` (or at the whole `?url=`, which `new URL(path, base)` would rewrite)
// straight through its binding, bypassing the SDK, with the headers in the JSON `x-raw-headers`
// request header and the `cf` in `x-raw-cf`, as code that forges a grant or a depth would. The
// answer describes the callee's response, since this app's own runtime would strip its headers.
export const GET = defineHandler(async (c) => {
  const app = (c.req.query('app') ?? 'inbox').toUpperCase().replaceAll('-', '_');
  const binding = (env as unknown as Record<string, Binding>)[`__VOID_APP_${app}`];
  const headers = JSON.parse(c.req.header('x-raw-headers') ?? '{}') as Record<string, string>;
  const response = await binding.fetch(
    new Request(
      c.req.query('url') ??
        new URL(c.req.query('path') ?? '/api/whoami', 'https://app-call.invalid'),
      {
        headers,
        cf: (JSON.parse(c.req.header('x-raw-cf') ?? 'null') as CfProperties | null) ?? undefined,
      },
    ),
  );
  return c.json({
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  });
});
