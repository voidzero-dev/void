/**
 * The dev transport for app-to-app calls (record 0105): two `void dev` servers, where the caller's
 * `callApp()` reaches the callee's dev server over HTTP because `VOID_APP_INBOX_URL` points there,
 * and the callee checks the calling project against its own `callers`.
 */
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { VoidHeader } from '@void/edge';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vp = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const CALLER_DEV_EMAIL = 'dashboard-dev@example.test';
const CALLEE_DEV_EMAIL = 'inbox-dev@example.test';

const roots: Array<string> = [];
const servers: Array<StartedServer> = [];

async function fixture(name: string, files: Record<string, string>): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, `app-calls-dev-${name}-`);
  roots.push(root);
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name, type: 'module' }),
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    'routes/index.ts': "export const GET = () => new Response('ok');",
    ...files,
  };
  await Promise.all(
    Object.entries(all).map(async ([path, source]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), source);
    }),
  );
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  return root;
}

async function dev(root: string, env: Record<string, string>): Promise<StartedServer> {
  const server = await startServer(
    (port) =>
      spawnTestServer(
        process.execPath,
        [vp, 'dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
        { cwd: root, env: { ...process.env, VOID_INSPECTOR_PORT: 'false', ...env } },
      ),
    60_000,
    { expectStatus: 200 },
  );
  servers.push(server);
  return server;
}

/** What the inbox's routes report about the request they ran for. */
type Report = {
  caller: { app: string } | null;
  person: { email: string; name: string | null; sub: string | null } | null;
  user: string | null;
  depth: string | null;
};

const report = `import { defineHandler, getAccessIdentity, getCaller } from 'void';
import { getUser } from 'void/auth';
const report = defineHandler((c) =>
  c.json({
    caller: getCaller(),
    person: getAccessIdentity(c.req.raw),
    user: getUser()?.email ?? null,
    depth: c.req.header(${JSON.stringify(VoidHeader.CallerDepth.name)}) ?? null,
  }),
);
export const GET = report;
export const POST = report;
`;

let inbox: StartedServer;
let dashboard: StartedServer;

beforeAll(async () => {
  const inboxRoot = await fixture('inbox', {
    'void.config.ts': `export default {
      cloudflare: { compatibility_date: '2026-03-24' },
      callers: { dashboard: 'dashboard-dev' },
    };`,
    'auth.ts': `import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';
export default defineAuth(({ defaults }) => ({
  ...defaults,
  plugins: [
    cloudflareAccess({
      teamDomain: 'https://inbox.cloudflareaccess.example',
      audience: 'inbox-aud',
      appCallUsers: 'create',
    }),
  ],
}));
`,
    'routes/api/notifications.ts': `export const allowApps = ['dashboard'];\n${report}`,
    'routes/api/private.ts': report,
    // 'retired' was removed from callers; this file still names it.
    'routes/api/retired.ts': `export const allowApps = ['retired'];\n${report}`,
    // A granted catch-all, beside one without allowApps that the router also runs for /open/docs.
    'routes/open/[...path].ts': `export const allowApps = ['dashboard'];\n${report}`,
    'routes/open/docs/[...].ts': report,
  });
  const dashboardRoot = await fixture('dashboard', {
    'void.config.ts': `export default {
      cloudflare: { compatibility_date: '2026-03-24' },
      apps: { inbox: { project: 'inbox-prod' }, archive: { project: 'archive-prod' } },
    };`,
    // Reports what callApp() got: the callee's status and body, or the AppCallError code.
    'routes/call.ts': `import { defineHandler } from 'void';
import { callApp } from 'void/apps';
export const GET = defineHandler(async (c) => {
  try {
    const response = await callApp(c.req.query('app') ?? 'inbox', c.req.query('path') ?? '/');
    const text = await response.text();
    return c.json({
      status: response.status,
      cookies: response.headers.getSetCookie(),
      body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text,
    });
  } catch (error) {
    return c.json({ error: error.code ?? String(error) });
  }
});
`,
  });
  inbox = await dev(inboxRoot, { VOID_DEV_ACCESS_EMAIL: CALLEE_DEV_EMAIL });
  dashboard = await dev(dashboardRoot, {
    VOID_APP_INBOX_URL: inbox.base,
    VOID_PROJECT: 'dashboard-dev',
    VOID_DEV_ACCESS_EMAIL: CALLER_DEV_EMAIL,
  });
}, 180_000);

afterAll(async () => {
  await Promise.all(servers.map((server) => killChild(server.child)));
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

type CallResult =
  | { status: number; cookies: Array<string>; body: Report | string }
  | { error: string };

async function call(path: string, app = 'inbox'): Promise<CallResult> {
  const response = await fetch(
    `${dashboard.base}/call?${new URLSearchParams({ app, path }).toString()}`,
  );
  const text = await response.text();
  expect(
    response.status,
    `${text}\n${dashboard.output().slice(-3000)}\n${inbox.output().slice(-3000)}`,
  ).toBe(200);
  return JSON.parse(text) as CallResult;
}

describe('app calls between two void dev servers', () => {
  it("gives the callee's allowed route the caller and the caller's dev person", async () => {
    expect(await call('/api/notifications')).toEqual({
      status: 200,
      cookies: [],
      body: {
        caller: { app: 'dashboard' },
        person: { email: CALLER_DEV_EMAIL, name: null, sub: null },
        // appCallUsers: 'create' applies on dev as in production.
        user: CALLER_DEV_EMAIL,
        // The runtime takes the caller headers before app code runs.
        depth: null,
      },
    });
  });

  // The callee's route gate answers with its own plain 403, which callApp() returns as is.
  const refusedByRoute = { status: 403, cookies: [], body: 'Forbidden' };

  it('refuses a route without allowApps, and one naming a caller removed from callers', async () => {
    expect(await call('/api/private')).toEqual(refusedByRoute);
    expect(await call('/api/retired')).toEqual(refusedByRoute);
  });

  it('refuses the route the router runs, not the granted catch-all a model would pick', async () => {
    expect(await call('/open/elsewhere')).toMatchObject({ status: 200 });
    expect(await call('/open/docs')).toEqual(refusedByRoute);
  });

  it('throws not_configured for an app without a dev URL', async () => {
    expect(await call('/api/notifications', 'archive')).toEqual({ error: 'not_configured' });
  });

  it('refuses a call from a project that callers does not list', async () => {
    const response = await fetch(`${inbox.base}/api/notifications`, {
      headers: {
        [VoidHeader.CallerProject.name]: 'stranger-dev',
        [VoidHeader.CallerEmail.name]: CALLER_DEV_EMAIL,
      },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get(VoidHeader.AppError.name)).toBe('refused');
  });

  it('refuses a dev call past the depth limit', async () => {
    const response = await fetch(`${inbox.base}/api/notifications`, {
      headers: {
        [VoidHeader.CallerProject.name]: 'dashboard-dev',
        [VoidHeader.CallerDepth.name]: '4',
      },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get(VoidHeader.AppError.name)).toBe('refused');
  });

  it('gives a browser request to the callee no caller', async () => {
    const response = await fetch(`${inbox.base}/api/notifications`);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({
      caller: null,
      person: { email: CALLEE_DEV_EMAIL },
    });
  });
});
