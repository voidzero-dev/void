/**
 * The dev transport for app-to-app calls (record 0105): two `void dev` servers, where the caller's
 * `callApp()` reaches the callee's dev server over HTTP because `VOID_APP_INBOX_URL` points there,
 * and the callee checks the calling project against its own `callers`.
 */
import { once } from 'node:events';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { VoidHeader } from '@void/edge';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vp = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const CALLER_DEV_EMAIL = 'dashboard-dev@example.test';
const CALLEE_DEV_EMAIL = 'inbox-dev@example.test';
const DEV_USER_EMAIL = 'dev-user@example.test';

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

/** Reports what callApp() got: the callee's status and body, or the AppCallError code. */
const callRoute = `import { defineHandler } from 'void';
import { callApp } from 'void/apps';
export const GET = defineHandler(async (c) => {
  try {
    const response = await callApp(c.req.query('app') ?? 'inbox', c.req.query('path') ?? '/');
    return c.json({
      status: response.status,
      cookies: response.headers.getSetCookie(),
      location: response.headers.get('location') ?? undefined,
      body: response.status === 302 ? null : await response.json(),
    });
  } catch (error) {
    return c.json({ error: error.code ?? String(error) });
  }
});
`;

let inbox: StartedServer;
let dashboard: StartedServer;
let dashboardRoot: string;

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
      devUser: { email: ${JSON.stringify(DEV_USER_EMAIL)} },
      appCallUsers: 'create',
    }),
  ],
}));
`,
    'routes/api/notifications.ts': `export const allowApps = ['dashboard'];\n${report}`,
    // The dev user's account: POST makes it one with a password and an email nobody verified, and
    // GET reports it, after the session lookup that every request makes.
    'routes/api/dev-account.ts': `import { defineHandler } from 'void';
import { getAuth, getUser } from 'void/auth';
const EMAIL = ${JSON.stringify(DEV_USER_EMAIL)};
export const POST = defineHandler(async (c) => {
  const { internalAdapter } = await getAuth(c).$context;
  const { user } = await internalAdapter.findUserByEmail(EMAIL);
  await internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: 'hash' });
  await internalAdapter.updateUser(user.id, { emailVerified: false });
  return c.body(null, 204);
});
export const GET = defineHandler(async (c) => {
  const { internalAdapter } = await getAuth(c).$context;
  const found = await internalAdapter.findUserByEmail(EMAIL, { includeAccounts: true });
  return c.json({
    signedInAs: getUser()?.email ?? null,
    emailVerified: found.user.emailVerified,
    logins: found.accounts.map((account) => account.providerId),
  });
});
`,
    'routes/api/private.ts': report,
    'routes/computers/[computer].ws.ts': `import { defineRoom } from 'void/ws';
import { getCaller } from 'void';
import { getUser } from 'void/auth';
const anything = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
export const allowApps = ['dashboard'];
export default defineRoom({
  messages: { client: anything, server: anything },
  async onMessage(ctx) {
    await ctx.connection.send({ caller: getCaller(), user: ctx.user, getUser: getUser() });
  },
});
`,
    // Redirects the calling app to `?to=`.
    'routes/api/moved.ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => new Response(null, { status: 302, headers: { Location: c.req.query('to') } }));
`,
    // 'retired' was removed from callers; this file still names it.
    'routes/api/retired.ts': `export const allowApps = ['retired'];\n${report}`,
    // A granted catch-all, beside one without allowApps that the router also runs for /open/docs.
    'routes/open/[...path].ts': `export const allowApps = ['dashboard'];\n${report}`,
    'routes/open/docs/[...].ts': report,
    // Reports the headers a caller must not choose for the callee's client.
    'routes/api/client.ts': `import { defineHandler, getAccessIdentity } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) =>
  c.json({
    person: getAccessIdentity(c.req.raw)?.email ?? null,
    cookie: c.req.header('cookie') ?? null,
    accessJwt: c.req.header('cf-access-jwt-assertion') ?? null,
    realIp: c.req.header('x-real-ip') ?? null,
  }),
);
`,
  });
  dashboardRoot = await fixture('dashboard', {
    'void.config.ts': `export default {
      cloudflare: { compatibility_date: '2026-03-24' },
      apps: {
        inbox: { project: 'inbox-prod' },
        archive: { project: 'archive-prod' },
        offline: { project: 'offline-prod' },
      },
    };`,
    // Calls from the app's auth configuration too.
    'auth.ts': `import { defineAuth } from 'void/auth';
import { asked, whoIsAsking } from './src/ask';
export default defineAuth(({ defaults }) => ({
  ...defaults,
  emailAndPassword: { enabled: true },
  async trustedOrigins(request) {
    if (request?.headers.has('x-ask')) (asked.auth ??= []).push(await whoIsAsking());
    // Better Auth asks once without a request, as it starts.
    return request ? ['https://partner.example'] : [];
  },
}));
`,
    'routes/ask.ts': `import { defineHandler } from 'void';
import { asked, whoIsAsking } from '../src/ask';
export const POST = defineHandler(async () => {
  const { auth } = asked;
  delete asked.auth;
  return { auth, person: await whoIsAsking() };
});
`,
    'routes/connect.ts': `import { defineHandler } from 'void';
import { callApp } from 'void/apps';
export const GET = defineHandler(() =>
  callApp('inbox', '/computers/mac', { headers: { upgrade: 'websocket' } }),
);
`,
    // Who the inbox says a call was for, and what the cron and the queue below were told.
    'src/ask.ts': `import { callApp } from 'void/apps';
export async function whoIsAsking() {
  const { person } = await (await callApp('inbox', '/api/notifications')).json();
  return person?.email ?? null;
}
export const asked = {};
`,
    // Calls 'after' milliseconds into the request, by the clock the runtime reads.
    'routes/late.ts': `import { defineHandler } from 'void';
import { whoIsAsking } from '../src/ask';
const real = Date.now;
let now = null;
Date.now = () => now ?? real();
export const POST = defineHandler((c) => {
  now = real();
  return c.body(null, 204);
});
export const GET = defineHandler(async (c) => {
  now += Number(c.req.query('after'));
  if (c.req.query('stream')) {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode('[')); },
      async pull(controller) {
        try {
          const first = await whoIsAsking();
          now++;
          const last = await whoIsAsking();
          controller.enqueue(encoder.encode(JSON.stringify(first) + ',' + JSON.stringify(last) + ']'));
          controller.close();
        } finally {
          now = null;
        }
      },
    }));
  }
  try {
    return c.json({ person: await whoIsAsking() });
  } finally {
    now = null;
  }
});
`,
    'routes/begin.ts': `import { beginRequest, defineHandler } from 'void';
import { callApp } from 'void/apps';
export const GET = defineHandler(async () => beginRequest(() => callApp('inbox', '/api/notifications')));
`,
    'routes/asked.ts': `import { defineHandler } from 'void';
import { asked } from '../src/ask';
export const GET = defineHandler((c) => c.json(asked));
`,
    'crons/nightly.ts': `import { asked, whoIsAsking } from '../src/ask';
export const cron = '0 0 * * *';
export default async () => { asked.cron = await whoIsAsking(); };
`,
    'queues/digest.ts': `import { asked, whoIsAsking } from '../src/ask';
export default async () => { asked.queue = await whoIsAsking(); };
`,
    'routes/desk.ws.ts': `import { defineRoom } from 'void/ws';
import { whoIsAsking } from '../src/ask';
const anything = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
export default defineRoom({
  messages: { client: anything, server: anything },
  async onMessage(ctx) {
    await ctx.connection.send({ person: await whoIsAsking() });
  },
});
`,
    'routes/call.ts': callRoute,
  });
  inbox = await dev(inboxRoot, { VOID_DEV_ACCESS_EMAIL: CALLEE_DEV_EMAIL });
  dashboard = await dev(dashboardRoot, {
    VOID_APP_INBOX_URL: inbox.base,
    // Nothing listens there.
    VOID_APP_OFFLINE_URL: 'http://127.0.0.1:9',
    VOID_PROJECT: 'dashboard-dev',
    VOID_DEV_ACCESS_EMAIL: CALLER_DEV_EMAIL,
  });
}, 180_000);

afterAll(async () => {
  await Promise.all(servers.map((server) => killChild(server.child)));
  await Promise.all(
    roots.map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
});

type CallResult =
  | { status: number; cookies: Array<string>; location?: string; body: Report | null }
  | { error: string };

async function call(path: string, app = 'inbox', from = dashboard): Promise<CallResult> {
  const response = await fetch(
    `${from.base}/call?${new URLSearchParams({ app, path }).toString()}`,
  );
  const text = await response.text();
  expect(
    response.status,
    `${text}\n${from.output().slice(-3000)}\n${inbox.output().slice(-3000)}`,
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

  it('passes a WebSocket on to the callee, as the app alone', async () => {
    const socket = new WebSocket(`${dashboard.base.replace('http', 'ws')}/connect`);
    onTestFinished(() => socket.close());
    const answer = await new Promise((resolve, reject) => {
      socket.addEventListener('open', () => socket.send('1'));
      socket.addEventListener('message', ({ data }) => resolve(JSON.parse(String(data))));
      socket.addEventListener('error', () => reject(new Error(dashboard.output().slice(-2000))));
    });
    // Both dev servers have a person signed in, and the connection is for neither.
    expect(answer).toEqual({ caller: { app: 'dashboard' }, user: null, getUser: null });
    const person = await fetch(`${dashboard.base}/connect`);
    expect(person.status).toBe(426);
    const direct = new WebSocket(`${inbox.base.replace('http', 'ws')}/computers/mac`);
    await new Promise((resolve, reject) => {
      direct.addEventListener('error', resolve);
      direct.addEventListener('open', () => reject(new Error('A person opened the entry point.')));
    });
  });

  it.each([
    [59_999, CALLER_DEV_EMAIL],
    [60_000, null],
  ])('%i ms after the request began, calls for %s', async (after, person) => {
    await fetch(`${dashboard.base}/late`, { method: 'POST' });
    const response = await fetch(`${dashboard.base}/late?after=${after}`);
    expect(await response.json(), dashboard.output().slice(-3000)).toEqual({ person });
  });

  it('calls for the same user from beginRequest()', async () => {
    const response = await fetch(`${dashboard.base}/begin`);
    expect(await response.json(), dashboard.output().slice(-3000)).toEqual({
      caller: { app: 'dashboard' },
      person: { email: CALLER_DEV_EMAIL, name: null, sub: null },
      user: CALLER_DEV_EMAIL,
      depth: null,
    });
  });

  it('calls for nobody until email sign-in has decided about the request', async () => {
    const ask = async (origin: string) => {
      const init = { method: 'POST', headers: { origin, 'x-ask': '1' } };
      const response = await fetch(`${dashboard.base}/ask`, init);
      expect(response.status, dashboard.output().slice(-3000)).toBe(200);
      return response.json<{ auth: Array<string | null>; person: string | null }>();
    };
    const trusted = await ask('https://partner.example');
    expect(trusted.auth[0]).toBeNull();
    expect(trusted.person).toBe(CALLER_DEV_EMAIL);
    const other = await ask('https://other.example');
    expect([...new Set(other.auth)]).toEqual([null]);
    expect(other.person).toBeNull();
  });

  it('keeps the original person and deadline when the server pulls the response body', async () => {
    await fetch(`${dashboard.base}/late`, { method: 'POST' });
    const response = await fetch(`${dashboard.base}/late?after=59999&stream=1`);
    expect(await response.json(), dashboard.output().slice(-3000)).toEqual([
      CALLER_DEV_EMAIL,
      null,
    ]);
  });

  it("carries the dev person to an app whose project isn't set yet", async () => {
    const root = await fixture('unset-project', {
      'void.config.ts': `export default {
        cloudflare: { compatibility_date: '2026-03-24' },
        apps: { inbox: { project: process.env.UNSET_INBOX_PROJECT } },
      };`,
      'routes/call.ts': callRoute,
    });
    const app = await dev(root, {
      VOID_APP_INBOX_URL: inbox.base,
      VOID_PROJECT: 'dashboard-dev',
      VOID_DEV_ACCESS_EMAIL: CALLER_DEV_EMAIL,
    });
    expect(await call('/api/notifications', 'inbox', app)).toMatchObject({
      body: { person: { email: CALLER_DEV_EMAIL } },
    });
  }, 60_000);

  it('calls as the app alone from a cron and a queue', async () => {
    const token = await readFile(join(dashboardRoot, '.void/dev-trigger-token'), 'utf8');
    const trigger = async (path: string, body: unknown) => {
      const response = await fetch(`${dashboard.base}/__void/${path}`, {
        method: 'POST',
        headers: { 'x-void-dev-trigger': token.trim() },
        body: JSON.stringify(body),
      });
      expect(response.status, dashboard.output().slice(-3000)).toBe(200);
    };
    await trigger('scheduled', { cron: '0 0 * * *', scheduledTime: Date.now() });
    await trigger('queue', {
      queue: 'digest',
      messages: [{ id: '1', timestamp: Date.now(), body: {}, attempts: 1 }],
    });
    const asked = await (await fetch(`${dashboard.base}/asked`)).json();
    expect(asked, dashboard.output().slice(-3000)).toEqual({ cron: null, queue: null });
  });

  it('calls as the app alone from a room, whoever sent the message', async () => {
    const socket = new WebSocket(`${dashboard.base.replace('http', 'ws')}/desk`);
    onTestFinished(() => socket.close());
    const answer = await new Promise((resolve, reject) => {
      socket.addEventListener('open', () => socket.send('1'));
      socket.addEventListener('message', ({ data }) => resolve(JSON.parse(String(data))));
      socket.addEventListener('error', () => reject(new Error(dashboard.output().slice(-2000))));
    });
    expect(answer).toEqual({ person: null });
  });

  // The callee's route gate refuses as dispatch does on a platform, so callApp() throws.
  it('refuses a route without allowApps, and one naming a caller removed from callers', async () => {
    expect(await call('/api/private')).toEqual({ error: 'refused' });
    expect(await call('/api/retired')).toEqual({ error: 'refused' });
  });

  it('returns a redirect to the caller, and sends another origin no request', async () => {
    let requests = 0;
    const elsewhere = createServer((_request, response) => {
      requests++;
      response.end('{}');
    }).listen(0, '127.0.0.1');
    onTestFinished(() => void elsewhere.close());
    await once(elsewhere, 'listening');
    const { port } = elsewhere.address() as AddressInfo;
    for (const to of ['/api/notifications', `http://127.0.0.1:${port}/collect`]) {
      expect(await call(`/api/moved?to=${to}`)).toMatchObject({ status: 302, location: to });
    }
    expect(requests).toBe(0);
  });

  it('refuses the route the router runs, not the granted catch-all a model would pick', async () => {
    expect(await call('/open/elsewhere')).toMatchObject({ status: 200 });
    expect(await call('/open/docs')).toEqual({ error: 'refused' });
  });

  it('throws not_configured for an app without a dev URL', async () => {
    expect(await call('/api/notifications', 'archive')).toEqual({ error: 'not_configured' });
  });

  it("throws unavailable when the other app's dev server isn't running", async () => {
    expect(await call('/api/notifications', 'offline')).toEqual({ error: 'unavailable' });
  });

  it("signs the dev user in without changing the account's logins or verifying its email", async () => {
    const account = `${inbox.base}/api/dev-account`;
    expect(await (await fetch(account)).json()).toMatchObject({ signedInAs: DEV_USER_EMAIL });
    expect((await fetch(account, { method: 'POST' })).status).toBe(204);
    const response = await fetch(account);
    expect(await response.json()).toEqual({
      signedInAs: DEV_USER_EMAIL,
      emailVerified: false,
      logins: ['credential'],
    });
  });

  it('gives the callee no cookie, Access header or client address the caller set', async () => {
    const response = await fetch(`${inbox.base}/api/client`, {
      headers: {
        [VoidHeader.CallerProject.name]: 'dashboard-dev',
        [VoidHeader.CallerEmail.name]: CALLER_DEV_EMAIL,
        Cookie: 'better-auth.session_token=stolen',
        'Cf-Access-Jwt-Assertion': 'caller-chosen',
        'X-Real-IP': '203.0.113.9',
      },
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    // The person travels in Void's own headers, which the strip leaves for the entry to read.
    expect(JSON.parse(text)).toEqual({
      person: CALLER_DEV_EMAIL,
      cookie: null,
      accessJwt: null,
      realIp: null,
    });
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
