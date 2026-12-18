import type { ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/tanstack-start';
let DEV_BASE: string;

describe('playground/tanstack-start dev', () => {
  let fixture: IsolatedPlayground;
  let child: ChildProcess;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    // Another process can answer on the port before this server starts,
    // so only this app's page counts as ready.
    const server = await startServer(
      (port) => {
        child = spawnFixtureServer(fixture.root, 'dev', port);
        return child;
      },
      20_000,
      { expectBody: 'TanStack Start + Void' },
    );
    DEV_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('applies env.ts to server routes', async () => {
    const response = await fetch(`${DEV_BASE}/api/env`);
    expect(await response.json()).toEqual({ SCHEMA_DEFAULT: 48_213 });
  });

  it('renders home page with SSR', async () => {
    const response = await fetch(`${DEV_BASE}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('TanStack Start + Void');
  });

  it('smoke route exercises D1 and KV', async () => {
    const response = await fetch(`${DEV_BASE}/smoke`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Alice');
    expect(html).toContain('ok');
  });
});

describe.each([
  { name: 'default config', cloudflare: {}, expectedBinding: undefined },
  {
    name: 'R2 binding named ASSETS',
    cloudflare: { r2_buckets: [{ binding: 'ASSETS', bucket_name: 'files' }] },
    expectedBinding: 'function',
  },
  {
    name: 'Worker variable named ASSETS',
    cloudflare: { vars: { ASSETS: 'original-value' } },
    expectedBinding: 'original-value',
  },
])('playground/tanstack-start dev inbox with $name', ({ cloudflare, expectedBinding }) => {
  let fixture: IsolatedPlayground;
  let child: ChildProcess;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    writeFileSync(
      join(fixture.root, 'void.config.ts'),
      `import { defineConfig } from 'void/config';
export default defineConfig({
  worker: { compatibility_date: '2026-02-24' },
  cloudflare: ${JSON.stringify(cloudflare)},
});
`,
    );
    writeFileSync(
      join(fixture.root, 'src/routes/api/email.ts'),
      `import { createFileRoute } from '@tanstack/react-router';
import { env } from 'cloudflare:workers';
import { sendEmail } from 'void/email';

export const Route = createFileRoute('/api/email')({
  server: {
    handlers: {
      GET: () => Response.json({
        binding: typeof env.ASSETS === 'string' ? env.ASSETS : typeof env.ASSETS?.put,
      }),
      POST: async () => Response.json(await sendEmail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'TanStack Start dev inbox',
        text: 'Hello from a TanStack Start server route.',
      })),
    },
  },
});
`,
    );
    // Another process can answer on the port before this server starts,
    // so only this app's page counts as ready.
    const server = await startServer(
      (port) => {
        child = spawnFixtureServer(fixture.root, 'dev', port);
        return child;
      },
      20_000,
      { expectBody: 'TanStack Start + Void' },
    );
    DEV_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('captures email from a server route and preserves existing bindings', async () => {
    if (expectedBinding !== undefined) {
      const bindings = await fetch(`${DEV_BASE}/api/email`);
      expect(bindings.status).toBe(200);
      expect(await bindings.json()).toEqual({ binding: expectedBinding });
    }
    const response = await fetch(`${DEV_BASE}/api/email`, { method: 'POST' });
    const body = await response.text();
    expect(response.status, body).toBe(200);
    expect(JSON.parse(body), body).toMatchObject({
      ok: true,
      ids: [{ recipient: 'recipient@example.com', messageId: expect.stringMatching(/^dev_/) }],
    });

    const token = readFileSync(join(fixture.root, '.void', 'dev-trigger-token'), 'utf8').trim();
    const inbox = await fetch(`${DEV_BASE}/__void/inbox`, {
      headers: { 'x-void-dev-trigger': token },
    });
    expect(inbox.status).toBe(200);
    expect(await inbox.text()).toContain('TanStack Start dev inbox');
  });
});
