/**
 * App-to-app calls on a native Cloudflare deploy (record 0105), through the built Worker's
 * `VoidAppCall` entrypoint. `createTestApp().fetch(path, { caller })` reaches it through a
 * Worker whose service bindings carry each caller's project in their props, as the calling app's
 * own native deploy would.
 */
import { once } from 'node:events';
import { cp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { VoidHeader } from '@void/edge';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { createTestApp } from '../../src/testing/index.ts';
import type { TestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const AUDIENCE = 'inbox-aud';
const KNOWN = 'known@example.test';
const UNVERIFIED = 'unverified@example.test';
const STRANGER = 'stranger@example.test';

const teamKey = await generateKeyPair('RS256', { extractable: true });
const publicJwk = { ...(await exportJWK(teamKey.publicKey)), kid: 'team-key', use: 'sig' };
const certs = createServer((request, response) => {
  if (request.url === '/cdn-cgi/access/certs') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [publicJwk] }));
    return;
  }
  response.writeHead(404).end();
});
certs.listen(0, '127.0.0.1');
await once(certs, 'listening');
const team = `http://127.0.0.1:${(certs.address() as AddressInfo).port}`;

function accessToken(email: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: team, aud: [AUDIENCE], email, type: 'app', iat: now - 60 })
    .setExpirationTime(now + 3600)
    .setProtectedHeader({ alg: 'RS256', kid: 'team-key' })
    .sign(teamKey.privateKey);
}

/** What the inbox's routes report about the request they ran for. */
type Report = {
  caller: { app: string } | null;
  person: { email: string; name: string | null; sub: string | null } | null;
  user: string | null;
};

const report = `import { defineHandler, getAccessIdentity, getCaller } from 'void';
import { getUser } from 'void/auth';
const report = defineHandler((c) =>
  c.json({ caller: getCaller(), person: getAccessIdentity(c.req.raw), user: getUser()?.email ?? null }),
);
export const GET = report;
export const POST = report;
`;

/**
 * Copies this package into a dependency as void 1.21.1, for what matters here: its copy looks for the
 * app call under the key that version uses, whatever this version uses.
 */
async function copyOlderVoid(target: string): Promise<void> {
  await cp(join(packageRoot, 'package.json'), join(target, 'package.json'));
  await cp(join(packageRoot, 'dist'), join(target, 'dist'), { recursive: true });
  const key = /void\.appCallScope\.v\d+/;
  let replaced = 0;
  for (const name of await readdir(join(target, 'dist'))) {
    if (!name.endsWith('.mjs')) {
      continue;
    }
    const file = join(target, 'dist', name);
    const source = await readFile(file, 'utf8');
    if (key.test(source)) {
      await writeFile(file, source.replace(key, 'void.appCallScope.v1'));
      replaced++;
    }
  }
  expect(replaced).toBe(1);
}

let root: string;

beforeAll(async () => {
  root = await createPackageFixtureDir(packageRoot, 'app-calls-native-');
  const files: Record<string, string> = {
    'package.json': '{"name":"inbox","type":"module"}',
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    'void.config.ts': `export default {
      cloudflare: { compatibility_date: '2026-03-24' },
      callers: { dashboard: 'dashboard-prod', feeds: 'feed-importer' },
      routing: {
        // Moves a path the gate allows (items/[id]) to a route without allowApps.
        rewrites: {
          '/api/items/rewritten': '/api/rewrite-target',
          '/api/swapped/rewritten': '/api/rewrite-target',
        },
        // Would answer an app call from a route without allowApps.
        fallbacks: {
          '/api/gone': '/api/rewrite-target',
          '/api/swapped/gone': '/api/rewrite-target',
          '/api/missing': '/api/rewrite-target',
        },
      },
    };`,
    // `APP_CALL_USERS` picks `appCallUsers` per test app, so one build covers all three settings.
    // `ACCESS_FROM` picks whose `cloudflareAccess()` it uses.
    'auth.ts': `import { cloudflareAccess as helperAccess } from 'helper/access.js';
import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';
// A value only the deployed Worker has, which nothing sees when it's built or started.
const deployed = (env) =>
  typeof WebSocketPair === 'undefined' ? undefined : env.DEPLOYED_APP_CALL_USERS;
export default defineAuth(({ defaults, env }) => ({
  ...defaults,
  // Tests read a reset link's token back from the verification table, as the email would carry it.
  emailAndPassword: { ...defaults.emailAndPassword, sendResetPassword: async () => {} },
  // A provider whose ID token is the email it vouches for, so a test can sign in with it.
  socialProviders: {
    google: {
      clientId: 'test',
      clientSecret: 'test',
      verifyIdToken: async () => true,
      getUserInfo: async ({ idToken }) => ({
        user: { id: 'google-' + idToken, email: idToken, emailVerified: true, name: idToken.split('@')[0] },
        data: { sub: 'google-' + idToken, email: idToken, email_verified: true },
      }),
    },
  },
  plugins: [
    (env.ACCESS_FROM === 'helper' ? helperAccess : cloudflareAccess)({
      teamDomain: String(env.ACCESS_TEAM_DOMAIN),
      audience: ${JSON.stringify(AUDIENCE)},
      appCallUsers:
        deployed(env) ?? (env.APP_CALL_USERS === 'omitted' ? undefined : env.APP_CALL_USERS),
    }),
  ],
}));
`,
    'middleware/01.items.ts': `import { defineMiddleware } from 'void';
export const paths = ['/api/items/**'];
export default defineMiddleware(async (c, next) => {
  await next();
  c.res.headers.set('x-items-middleware', 'ran');
});
`,
    'routes/api/notifications.ts': `export const allowApps = ['dashboard'];\n${report}`,
    'routes/api/private.ts': report,
    // Reports from a request of its own, which it also rewrites from.
    'routes/api/apart.ts': `import { beginRequest, defineHandler, getAccessIdentity, getCaller } from 'void';
import { getUser } from 'void/auth';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) =>
  beginRequest(() =>
    c.req.query('rewrite')
      ? c.rewrite(c.req.query('rewrite'))
      : c.json({ caller: getCaller(), person: getAccessIdentity(c.req.raw), user: getUser()?.email ?? null }),
  ),
);
export const DELETE = GET;
`,
    'routes/api/feeds-only.ts': `export const allowApps = ['feeds'];\n${report}`,
    // 'retired' was removed from callers; this file still names it.
    'routes/api/retired.ts': `export const allowApps = ['retired'];\n${report}`,
    // A dynamic route that takes app calls beside a static one that does not.
    'routes/api/items/[id].ts': `export const allowApps = ['dashboard'];\n${report}`,
    'routes/api/items/secret.ts': report,
    'routes/api/files/[...path].ts': `export const allowApps = ['dashboard'];\n${report}`,
    'routes/api/files/admin.ts': report,
    // Answers only GET, so the router sends POST on to items/[id].
    'routes/api/items/drafts.ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.json({ drafts: true }));
`,
    // Takes calls on POST only; the router sends a GET on to the root catch-all.
    'routes/api/submit.ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const POST = defineHandler((c) => c.json({ submitted: true }));
`,
    // Better Auth answers /api/auth/* ahead of every route file, so this allowApps opens nothing.
    'routes/api/auth/[...rest].ts': `export const allowApps = ['dashboard'];\n${report}`,
    // A password sign-up or sign-in through Better Auth's server API, which the Access plugin's
    // 404 for its other endpoints doesn't cover, as an app with its own sign-in form would call it.
    // Takes Better Auth's lock on cleaning up an account, as a request still cleaning it up holds
    // it, or as one that stopped partway leaves it.
    'routes/api/hold-cleanup.ts': `import { defineHandler } from 'void';
import { getAuth } from 'void/auth';
export const POST = defineHandler(async (c) => {
  const { email } = await c.req.json();
  const context = await getAuth(c).$context;
  const { user } = await context.internalAdapter.findUserByEmail(email);
  const reserved = await context.internalAdapter.reserveVerificationValue({
    identifier: 'revoke-unproven-account-access:' + user.id,
    value: user.id,
    expiresAt: new Date(Date.now() + 5000),
  });
  return c.json({ reserved });
});
`,
    // Better Auth's password and provider sign-ins through its server API, which the Access plugin's
    // 404 for its other endpoints doesn't cover, as an app with its own sign-in form would call them.
    'routes/api/password.ts': `import { defineHandler } from 'void';
import { getAuth } from 'void/auth';
export const POST = defineHandler(async (c) => {
  const { action, email, password, token } = await c.req.json();
  const api = getAuth(c).api;
  const headers = c.req.raw.headers;
  try {
    if (action === 'sign-up' || action === 'sign-in') {
      const { headers: set, response } = action === 'sign-up'
        ? await api.signUpEmail({ body: { email, password, name: email.split('@')[0] }, returnHeaders: true })
        : await api.signInEmail({ body: { email, password }, returnHeaders: true });
      return c.json({ token: response.token, userId: response.user.id, cookie: set.get('set-cookie') });
    }
    if (action === 'request-reset') return c.json(await api.requestPasswordReset({ body: { email } }));
    if (action === 'reset') return c.json(await api.resetPassword({ body: { newPassword: password, token } }));
    if (action === 'set') return c.json(await api.setPassword({ body: { newPassword: password }, headers }));
    const result = await api.signInSocial({ body: { provider: 'google', idToken: { token: email } } });
    return c.json({ token: result.token ?? null, userId: result.user?.id ?? null });
  } catch (error) {
    return c.json({ token: null, error: String(error?.message ?? error) });
  }
});
`,
    // A granted root catch-all, beside a catch-all without allowApps that Hono also runs for /docs.
    'routes/[...path].ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => c.json({ catchAll: c.req.path }));
`,
    'routes/docs/[...].ts': report,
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
    // Sets a cookie of its own and reports what it would take for its client.
    'routes/api/client.ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => {
  const response = c.json({
    connectingIp: c.req.header('cf-connecting-ip') ?? null,
    forwardedFor: c.req.header('x-forwarded-for') ?? null,
    realIp: c.req.header('x-real-ip') ?? null,
    cookie: c.req.header('cookie') ?? null,
    accessJwt: c.req.header('cf-access-jwt-assertion') ?? null,
    accessClientId: c.req.header('cf-access-client-id') ?? null,
    country: c.req.raw.cf?.country ?? null,
  });
  response.headers.append('Set-Cookie', 'inbox-own=1; Path=/');
  return response;
});
`,
    // A dependency with its own copy of Void, which `copyOlderVoid()` adds. Its stream sends the owner
    // it picked instead of connecting.
    'node_modules/helper/package.json': JSON.stringify({ type: 'module' }),
    'node_modules/helper/access.js':
      "export { cloudflareAccess } from 'void/auth/cloudflare-access';\n",
    'node_modules/helper/live.js': `import { defineLiveStream } from 'void/live';
export const oldLive = defineLiveStream({
  id: 'old-live',
  onConnect: ({ owner }) => Response.json({ owner }),
});
`,
    'routes/api/old-live.ts': `import { oldLive } from 'helper/live.js';
import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => oldLive.connect(c, { owner: 'person-1' }));
`,
    // Calls this Worker's own VoidAppCall entrypoint as the dashboard's Worker would, with a cf
    // of the caller's choosing, which the test harness's caller can't send.
    'routes/loopback.ts': `import { exports } from 'cloudflare:workers';
import { defineHandler } from 'void';
export const GET = defineHandler(() =>
  exports.VoidAppCall({ props: { caller: 'dashboard-prod' } }).fetch(
    new Request('https://inbox.invalid/api/client', { cf: { country: 'ZZ' } }),
  ),
);
`,
    // A granted route that sets the header that says an app call was refused.
    'routes/api/self-refusal.ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => c.json({ ran: true }, 200, { 'Void-App-Error': 'refused' }));
`,
    // Hands a call it took to a route without allowApps, as the inbox's own decision.
    'routes/api/hands-off.ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => c.rewrite('/api/private'));
`,
    'routes/api/gone.ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => c.notFound());
export const DELETE = defineHandler((c) => c.rewrite('/api/missing'));
`,
    // Middleware that replaces the request before the granted routes below run.
    'routes/api/swapped/_middleware.ts': `export default async (c, next) => {
  c.req.raw = new Request(c.req.raw);
  await next();
};
`,
    'routes/api/swapped/gone.ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => c.notFound());
export const DELETE = defineHandler((c) => c.rewrite('/api/missing'));
`,
    'routes/api/swapped/[id].ts': `export const allowApps = ['dashboard'];\n${report}`,
    'routes/api/rewrite-target.ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.json({ target: true }));
export const DELETE = GET;
`,
  };
  await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }),
  );
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await copyOlderVoid(join(root, 'node_modules/helper/node_modules/void'));
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
}, 120_000);

afterAll(async () => {
  certs.close();
  await rm(root, { recursive: true, force: true });
});

async function start(appCallUsers: string, accessFrom = 'app'): Promise<TestApp> {
  return await createTestApp({
    root,
    vars: { ACCESS_TEAM_DOMAIN: team, APP_CALL_USERS: appCallUsers, ACCESS_FROM: accessFrom },
  });
}

const dashboard = (email?: string) =>
  ({ app: 'dashboard', ...(email ? { person: { email } } : {}) }) as const;

async function reportFrom(response: Response, app: TestApp): Promise<Report> {
  const text = await response.text();
  expect(response.status, `${text}\n${JSON.stringify(app.logs)}`).toBe(200);
  return JSON.parse(text) as Report;
}

/**
 * A refusal, which `callApp()` throws as `AppCallError('refused')`: the entrypoint's of who is
 * calling (a caller `callers` doesn't list, depth, an upgrade), or the route gate's.
 */
async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(response.headers.get(VoidHeader.AppError.name)).toBe('refused');
  await response.body?.cancel();
}

/** The user table's columns, whatever casing the auth schema uses. */
async function userColumns(database: D1Database) {
  const { results } = await database.prepare('pragma table_info("user")').all<{ name: string }>();
  const names = results.map(({ name }) => name);
  const pick = (...candidates: Array<string>) => {
    const found = candidates.find((name) => names.includes(name));
    if (!found) {
      throw new Error(`user table has none of ${candidates.join(', ')}: ${names.join(', ')}`);
    }
    return found;
  };
  return {
    verified: pick('emailVerified', 'email_verified'),
    created: pick('createdAt', 'created_at'),
    updated: pick('updatedAt', 'updated_at'),
  };
}

async function insertUser(app: TestApp, email: string, verified: boolean): Promise<void> {
  const database = app.env.DB as D1Database;
  const columns = await userColumns(database);
  const now = Date.now();
  await database
    .prepare(
      `insert into "user" (id, name, email, "${columns.verified}", "${columns.created}", "${columns.updated}") values (?, ?, ?, ?, ?, ?)`,
    )
    .bind(crypto.randomUUID(), email.split('@')[0], email, verified ? 1 : 0, now, now)
    .run();
}

async function usersWithEmail(app: TestApp, email: string) {
  const database = app.env.DB as D1Database;
  const columns = await userColumns(database);
  const { results } = await database
    .prepare(`select "${columns.verified}" as verified from "user" where email = ?`)
    .bind(email)
    .all<{ verified: number }>();
  return results.map(({ verified }) => ({ verified: Boolean(verified) }));
}

describe('the VoidAppCall entrypoint of a built Worker', () => {
  let app: TestApp;

  beforeAll(async () => {
    app = await start('omitted');
  }, 60_000);

  afterAll(async () => {
    await app?.dispose();
  });

  it('runs an allowed route for a listed caller with the person it carries', async () => {
    const response = await app.fetch('/api/notifications', {
      caller: {
        app: 'dashboard',
        person: { email: KNOWN, name: 'Known Person', sub: 'sub-known' },
      },
    });
    expect(await reportFrom(response, app)).toEqual({
      caller: { app: 'dashboard' },
      person: { email: KNOWN, name: 'Known Person', sub: 'sub-known' },
      user: null,
    });
  });

  it('runs middleware limited to some paths on the paths a browser request would run it on', async () => {
    const ran = async (path: string, init?: Parameters<TestApp['fetch']>[1]) =>
      (await app.fetch(path, init)).headers.get('x-items-middleware');
    for (const path of ['/api/items/7', '/api/notifications']) {
      expect(await ran(path, { caller: dashboard(KNOWN) })).toBe(await ran(path));
    }
    expect(await ran('/api/items/7', { caller: dashboard(KNOWN) })).toBe('ran');
    expect(await ran('/api/notifications', { caller: dashboard(KNOWN) })).toBeNull();
  });

  it('gives a call with no person a null identity', async () => {
    const response = await app.fetch('/api/notifications', { caller: dashboard() });
    expect(await reportFrom(response, app)).toEqual({
      caller: { app: 'dashboard' },
      person: null,
      user: null,
    });
  });

  it('runs every method the route file exports', async () => {
    const response = await app.fetch('/api/notifications', {
      method: 'POST',
      body: '{}',
      caller: dashboard(KNOWN),
    });
    expect((await reportFrom(response, app)).caller).toEqual({ app: 'dashboard' });
  });

  it('gives a browser request no caller', async () => {
    expect(await reportFrom(await app.fetch('/api/notifications'), app)).toEqual({
      caller: null,
      person: null,
      user: null,
    });
  });

  it('ignores caller headers a browser request sends itself', async () => {
    const response = await app.fetch('/api/notifications', {
      headers: {
        [VoidHeader.CallerTarget.name]: '',
        [VoidHeader.CallerApp.name]: 'dashboard',
        [VoidHeader.CallerEmail.name]: KNOWN,
        [VoidHeader.CallerProject.name]: 'dashboard-prod',
      },
    });
    expect(await reportFrom(response, app)).toEqual({ caller: null, person: null, user: null });
  });

  it('refuses a caller that callers does not list', async () => {
    await expectRefused(
      await app.fetch('/api/notifications', {
        caller: { app: 'stranger', person: { email: KNOWN } },
      }),
    );
  });

  it('refuses a route file without allowApps', async () => {
    await expectRefused(await app.fetch('/api/private', { caller: dashboard(KNOWN) }));
  });

  it('gives no route a way to refuse a call by setting Void-App-Error itself', async () => {
    const response = await app.fetch('/api/self-refusal', { caller: dashboard(KNOWN) });
    expect(response.headers.get(VoidHeader.AppError.name)).toBeNull();
    expect(await response.json()).toEqual({ ran: true });
  });

  it("refuses a route whose allowApps doesn't name the caller", async () => {
    await expectRefused(await app.fetch('/api/feeds-only', { caller: dashboard(KNOWN) }));
    const feeds = await app.fetch('/api/feeds-only', { caller: { app: 'feeds' } });
    expect((await reportFrom(feeds, app)).caller).toEqual({ app: 'feeds' });
  });

  it('refuses a static route without allowApps beside a dynamic route that has it', async () => {
    const item = await app.fetch('/api/items/7', { caller: dashboard(KNOWN) });
    expect((await reportFrom(item, app)).caller).toEqual({ app: 'dashboard' });
    const file = await app.fetch('/api/files/a/b', { caller: dashboard(KNOWN) });
    expect((await reportFrom(file, app)).caller).toEqual({ app: 'dashboard' });
    // The router runs secret.ts and admin.ts here, and neither lists dashboard.
    await expectRefused(await app.fetch('/api/items/secret', { caller: dashboard(KNOWN) }));
    await expectRefused(await app.fetch('/api/files/admin', { caller: dashboard(KNOWN) }));
  });

  it('checks the route file that answers the method, not the first that matches the path', async () => {
    const post = await app.fetch('/api/items/drafts', {
      method: 'POST',
      body: '{}',
      caller: dashboard(KNOWN),
    });
    expect((await reportFrom(post, app)).caller).toEqual({ app: 'dashboard' });
    await expectRefused(await app.fetch('/api/items/drafts', { caller: dashboard(KNOWN) }));
    const submit = await app.fetch('/api/submit', { method: 'POST', caller: dashboard(KNOWN) });
    expect(await submit.json()).toEqual({ submitted: true });
    // submit.ts answers POST only, so the router runs a GET on the root catch-all.
    const get = await app.fetch('/api/submit', { caller: dashboard(KNOWN) });
    expect(await get.json()).toEqual({ catchAll: '/api/submit' });
  });

  it('refuses the Better Auth routes, even under a route file whose allowApps names the caller', async () => {
    await expectRefused(await app.fetch('/api/auth/get-session', { caller: dashboard(KNOWN) }));
    await expectRefused(await app.fetch('/api/auth', { caller: dashboard(KNOWN) }));
  });

  it('refuses what the router runs instead of a granted root catch-all', async () => {
    const granted = await app.fetch('/elsewhere', { caller: dashboard(KNOWN) });
    expect(await granted.json()).toEqual({ catchAll: '/elsewhere' });
    // docs/[...].ts answers /docs as well as /docs/a.
    await expectRefused(await app.fetch('/docs', { caller: dashboard(KNOWN) }));
    await expectRefused(await app.fetch('/docs/a', { caller: dashboard(KNOWN) }));
    // Void answers its own endpoints ahead of the catch-all.
    await expectRefused(await app.fetch('/__void/ready', { caller: dashboard(KNOWN) }));
    // The catch-all answers GET only.
    await expectRefused(
      await app.fetch('/elsewhere', { method: 'POST', body: '{}', caller: dashboard(KNOWN) }),
    );
  });

  it('gives the caller no Set-Cookie and the callee no client address', async () => {
    const response = await app.fetch('/api/client', {
      headers: {
        'CF-Connecting-IP': '203.0.113.7',
        'X-Forwarded-For': '203.0.113.8',
        'X-Real-IP': '203.0.113.9',
      },
      caller: dashboard(KNOWN),
    });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.json()).toMatchObject({
      connectingIp: null,
      forwardedFor: null,
      realIp: null,
    });
    // A browser request keeps both.
    const visit = await app.fetch('/api/client', { headers: { 'X-Real-IP': '203.0.113.9' } });
    expect(visit.headers.getSetCookie()).toEqual(['inbox-own=1; Path=/']);
    expect(await visit.json()).toMatchObject({ realIp: '203.0.113.9' });
  });

  it('gives the callee no cookie or Access header the caller set, as dispatch does', async () => {
    const response = await app.fetch('/api/client', {
      headers: {
        Cookie: 'better-auth.session_token=stolen',
        'Cf-Access-Jwt-Assertion': 'caller-chosen',
        'Cf-Access-Client-Id': 'caller-chosen',
      },
      caller: dashboard(KNOWN),
    });
    expect(await response.json()).toMatchObject({
      cookie: null,
      accessJwt: null,
      accessClientId: null,
    });
  });

  it('gives the callee no cf the calling Worker set', async () => {
    const response = await app.fetch('/loopback');
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ country: null });
  });

  it('skips routing rules on an app call, as dispatch does on a platform', async () => {
    // The gate checked items/[id]; a rewrite must not move the call to a route without allowApps.
    const call = await app.fetch('/api/items/rewritten', { caller: dashboard(KNOWN) });
    expect((await reportFrom(call, app)).caller).toEqual({ app: 'dashboard' });
    // A browser request still follows the rewrite.
    const visit = await app.fetch('/api/items/rewritten');
    expect(await visit.json()).toEqual({ target: true });
  });

  it("runs the route a granted handler's c.rewrite() picks, as the inbox's own decision", async () => {
    const call = await app.fetch('/api/hands-off', { caller: dashboard(KNOWN) });
    expect((await reportFrom(call, app)).caller).toEqual({ app: 'dashboard' });
  });

  it("answers a granted route's 404 without a fallback rule, even when middleware replaced the request", async () => {
    for (const path of ['/api/gone', '/api/swapped/gone']) {
      const call = await app.fetch(path, { caller: dashboard(KNOWN) });
      expect(call.status, path).toBe(404);
      await call.body?.cancel();
      // A browser request keeps the route's 404 too.
      const visit = await app.fetch(path);
      expect(visit.status, path).toBe(404);
      await visit.body?.cancel();
      // DELETE rewrites to a path no route answers, where only a browser request gets the fallback.
      const missed = await app.fetch(path, { method: 'DELETE', caller: dashboard(KNOWN) });
      expect(missed.status, path).toBe(404);
      await missed.body?.cancel();
      const fallback = await app.fetch(path, { method: 'DELETE' });
      expect(await fallback.json()).toEqual({ target: true });
    }
  });

  it('skips routing rules on an app call when middleware replaced the request', async () => {
    const call = await app.fetch('/api/swapped/rewritten', { caller: dashboard(KNOWN) });
    expect((await reportFrom(call, app)).caller).toEqual({ app: 'dashboard' });
    const visit = await app.fetch('/api/swapped/rewritten');
    expect(await visit.json()).toEqual({ target: true });
  });

  it('refuses a route that names a caller removed from callers', async () => {
    await expectRefused(await app.fetch('/api/retired', { caller: { app: 'retired' } }));
    await expectRefused(await app.fetch('/api/retired', { caller: dashboard() }));
  });

  it('opens a WebSocket on a route file with allowApps, as the app alone', async () => {
    const upgrade = { upgrade: 'websocket' };
    const response = await app.fetch('/computers/mac', {
      headers: upgrade,
      caller: dashboard(),
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const answer = new Promise((resolve) => {
      socket.addEventListener('message', ({ data }) => resolve(JSON.parse(String(data))));
    });
    socket.accept();
    socket.send('1');
    // `appCallUsers` signs in a person a call is for, and there is none.
    expect(await answer).toEqual({ caller: { app: 'dashboard' }, user: null, getUser: null });
    socket.close(1000);
    await expectRefused(
      await app.fetch('/computers/mac', { headers: upgrade, caller: dashboard(KNOWN) }),
    );
    await expectRefused(
      await app.fetch('/computers/mac', { headers: upgrade, caller: { app: 'feeds' } }),
    );
    expect((await app.fetch('/computers/mac', { headers: upgrade })).status).toBe(403);
  });

  it('refuses a WebSocket on an HTTP route, whatever its allowApps', async () => {
    await expectRefused(
      await app.fetch('/api/notifications', {
        headers: { upgrade: 'websocket', connection: 'Upgrade' },
        caller: dashboard(KNOWN),
      }),
    );
  });

  it('keeps the calling app but not the person in beginRequest()', async () => {
    const answer = await app.fetch('/api/apart', { caller: dashboard(KNOWN) });
    expect(await reportFrom(answer, app)).toEqual({
      caller: { app: 'dashboard' },
      person: null,
      user: null,
    });
    // The root catch-all answers any GET, so these use a method it doesn't have.
    const rewrite = (path: string) =>
      app.fetch(`/api/apart?rewrite=${path}`, { method: 'DELETE', caller: dashboard(KNOWN) });
    // The gate admitted this call before the route ran, so it may still rewrite.
    expect(await (await rewrite('/api/rewrite-target')).json()).toEqual({ target: true });
    // And routing rules still leave it alone: a fallback would answer this path.
    expect((await rewrite('/api/missing')).status).toBe(404);
  });

  it("gives a dependency's older void/live the calling app as the owner", async () => {
    const connect = (init?: Parameters<TestApp['fetch']>[1]) =>
      app.fetch(`/api/old-live?connectionId=${crypto.randomUUID()}`, init);
    expect(await (await connect()).json()).toEqual({ owner: 'person-1' });
    expect(await (await connect({ caller: dashboard() })).json()).toEqual({
      owner: 'app:dashboard',
    });
    expect((await connect({ caller: dashboard(KNOWN) })).status).toBe(403);
  });

  it('refuses a call past the depth limit and takes one at it', async () => {
    await expectRefused(
      await app.fetch('/api/notifications', {
        headers: { [VoidHeader.CallerDepth.name]: '4' },
        caller: dashboard(KNOWN),
      }),
    );
    const atLimit = await app.fetch('/api/notifications', {
      headers: { [VoidHeader.CallerDepth.name]: '3' },
      caller: dashboard(KNOWN),
    });
    expect((await reportFrom(atLimit, app)).caller).toEqual({ app: 'dashboard' });
  });
});

const PASSWORD = 'password-123456';

/** What the app's password route answers. */
type SignInAnswer = {
  token?: string | null;
  userId?: string;
  cookie?: string | null;
  status?: boolean;
  error?: string;
};

/** Runs one of Better Auth's sign-in actions through the app's password route. */
async function signInAction(
  app: TestApp,
  body: { action: string; email?: string; password?: string; token?: string },
  headers: Record<string, string> = {},
): Promise<SignInAnswer> {
  const response = await app.fetch('/api/password', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as SignInAnswer;
}

/** Signs up or in with `PASSWORD` through the app's password route: the session token, or `null`. */
async function password(app: TestApp, action: 'sign-up' | 'sign-in', email: string) {
  return (await signInAction(app, { action, email, password: PASSWORD })).token ?? null;
}

/** The session cookie in a `Set-Cookie` header, as `name=value`, or `null`. */
function sessionCookie(setCookie: string | null | undefined): string | null {
  return setCookie?.match(/(?:__Secure-)?better-auth\.session_token=[^;]+/)?.[0] ?? null;
}

async function userIdOf(app: TestApp, email: string): Promise<string | null> {
  const row = await (app.env.DB as D1Database)
    .prepare('select id from "user" where email = ?')
    .bind(email)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/** Which of `tokens` still have a session row. */
async function savedSessions(app: TestApp, tokens: Array<string | null>) {
  const database = app.env.DB as D1Database;
  const saved: Array<string> = [];
  for (const token of tokens) {
    const row = await database
      .prepare('select token from "session" where token = ?')
      .bind(token)
      .first<{ token: string }>();
    if (row) {
      saved.push(row.token);
    }
  }
  return saved;
}

describe('appCallUsers on a built Worker', () => {
  it('gives app calls no local user when omitted, even when one exists', async () => {
    await using app = await start('omitted');
    await insertUser(app, KNOWN, true);
    const response = await app.fetch('/api/notifications', { caller: dashboard(KNOWN) });
    expect(await reportFrom(response, app)).toEqual({
      caller: { app: 'dashboard' },
      person: { email: KNOWN, name: null, sub: null },
      user: null,
    });
  });

  it("'existing' matches a verified user and creates nobody", async () => {
    await using app = await start('existing');
    await insertUser(app, KNOWN, true);
    const known = await app.fetch('/api/notifications', { caller: dashboard(KNOWN) });
    expect(known.headers.getSetCookie()).toEqual([]);
    expect((await reportFrom(known, app)).user).toBe(KNOWN);

    const stranger = await app.fetch('/api/notifications', { caller: dashboard(STRANGER) });
    expect(await reportFrom(stranger, app)).toEqual({
      caller: { app: 'dashboard' },
      person: { email: STRANGER, name: null, sub: null },
      user: null,
    });
    expect(await usersWithEmail(app, STRANGER)).toEqual([]);
  });

  it("signs in the user of an app call with a dependency's older cloudflareAccess()", async () => {
    await using app = await start('existing', 'helper');
    await insertUser(app, KNOWN, true);
    const known = await app.fetch('/api/notifications', { caller: dashboard(KNOWN) });
    expect((await reportFrom(known, app)).user).toBe(KNOWN);
  });

  it("'create' creates a user for a new person and sets no cookie", async () => {
    await using app = await start('create');
    const response = await app.fetch('/api/notifications', { caller: dashboard(STRANGER) });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect((await reportFrom(response, app)).user).toBe(STRANGER);
    expect(await usersWithEmail(app, STRANGER)).toEqual([{ verified: true }]);
    // The same person again gets the same account.
    const again = await app.fetch('/api/notifications', { caller: dashboard(STRANGER) });
    expect((await reportFrom(again, app)).user).toBe(STRANGER);
    expect(await usersWithEmail(app, STRANGER)).toHaveLength(1);
  });

  // The value comes from the environment, so its type never sees these.
  it.each(['existing ', 'false', ''])('fails to load auth.ts with %j', async (value) => {
    await expect(start(value)).rejects.toThrow(
      "appCallUsers must be 'existing' or 'create', or left out",
    );
  });

  it('fails every request, and creates nobody, with a bad value only the deployed Worker has', async () => {
    await using app = await createTestApp({
      root,
      vars: {
        ACCESS_TEAM_DOMAIN: team,
        APP_CALL_USERS: 'omitted',
        DEPLOYED_APP_CALL_USERS: 'existing ',
      },
    });
    const response = await app.fetch('/api/notifications', { caller: dashboard(STRANGER) });
    await response.body?.cancel();
    expect(response.status).toBe(500);
    expect(JSON.stringify(app.logs)).toContain(
      "appCallUsers must be 'existing' or 'create', or left out",
    );
    expect(await usersWithEmail(app, STRANGER)).toEqual([]);
  });

  it("'create' gives a call with no person no user", async () => {
    await using app = await start('create');
    const response = await app.fetch('/api/notifications', { caller: dashboard() });
    expect(await reportFrom(response, app)).toEqual({
      caller: { app: 'dashboard' },
      person: null,
      user: null,
    });
  });

  it.each(['existing', 'create'] as const)(
    "%s never matches an unverified account until the person's own visit verifies it",
    async (appCallUsers) => {
      await using app = await start(appCallUsers);
      await insertUser(app, UNVERIFIED, false);
      const call = await app.fetch('/api/notifications', { caller: dashboard(UNVERIFIED) });
      expect((await reportFrom(call, app)).user).toBeNull();
      expect(await usersWithEmail(app, UNVERIFIED)).toEqual([{ verified: false }]);

      // A direct visit through Access signs them in and marks the email verified.
      const visit = await app.fetch('/api/private', {
        headers: { 'cf-access-jwt-assertion': await accessToken(UNVERIFIED) },
      });
      expect(await reportFrom(visit, app)).toMatchObject({ caller: null, user: UNVERIFIED });
      expect(await usersWithEmail(app, UNVERIFIED)).toEqual([{ verified: true }]);

      const after = await app.fetch('/api/notifications', { caller: dashboard(UNVERIFIED) });
      expect((await reportFrom(after, app)).user).toBe(UNVERIFIED);
    },
  );

  it.each(['omitted', 'existing', 'create'] as const)(
    "appCallUsers %s: the person's own visit ends the logins and sessions a stranger could have set up, and keeps the user",
    async (appCallUsers) => {
      await using app = await start(appCallUsers);
      // Anyone could sign up with the email before its owner proved it.
      const signUp = await signInAction(app, {
        action: 'sign-up',
        email: UNVERIFIED,
        password: PASSWORD,
      });
      const signIn = await password(app, 'sign-in', UNVERIFIED);
      expect(signUp.token).toEqual(expect.any(String));
      expect(signIn).toEqual(expect.any(String));
      const strangerCookie = sessionCookie(signUp.cookie);
      expect(strangerCookie).toEqual(expect.any(String));
      expect(await usersWithEmail(app, UNVERIFIED)).toEqual([{ verified: false }]);
      expect(await savedSessions(app, [signUp.token ?? null, signIn])).toEqual([
        signUp.token,
        signIn,
      ]);
      // The app's own data for the user.
      const database = app.env.DB as D1Database;
      await database.prepare('create table note (user_id text not null, body text)').run();
      await database
        .prepare('insert into note (user_id, body) values (?, ?)')
        .bind(signUp.userId, 'kept')
        .run();

      const accessHeaders = { 'cf-access-jwt-assertion': await accessToken(UNVERIFIED) };
      const visit = await app.fetch('/api/private', { headers: accessHeaders });
      expect(await reportFrom(visit, app)).toMatchObject({ caller: null, user: UNVERIFIED });
      expect(await usersWithEmail(app, UNVERIFIED)).toEqual([{ verified: true }]);
      expect(await userIdOf(app, UNVERIFIED)).toBe(signUp.userId);
      expect(await database.prepare('select user_id, body from note').all()).toMatchObject({
        results: [{ user_id: signUp.userId, body: 'kept' }],
      });

      // Nothing from before the proof gets into the account: the old password, or an old session
      // cookie even beside the person's own Access token, which gets a new session instead.
      expect(await savedSessions(app, [signUp.token ?? null, signIn])).toEqual([]);
      expect(await password(app, 'sign-in', UNVERIFIED)).toBeNull();
      const oldCookie = await app.fetch('/api/private', {
        headers: { ...accessHeaders, cookie: strangerCookie ?? '' },
      });
      expect(await reportFrom(oldCookie, app)).toMatchObject({ user: UNVERIFIED });
      const replaced = sessionCookie(oldCookie.headers.getSetCookie().join('; '));
      expect(replaced).toEqual(expect.any(String));
      expect(replaced).not.toBe(strangerCookie);

      const call = await app.fetch('/api/notifications', { caller: dashboard(UNVERIFIED) });
      expect((await reportFrom(call, app)).user).toBe(
        appCallUsers === 'omitted' ? null : UNVERIFIED,
      );
    },
  );

  // An app that also signs people in without Access, such as on a route outside the Access app.
  it.each(['reset', 'set'] as const)(
    'gives the person a password again after the cleanup, through %s, on the same user',
    async (way) => {
      await using app = await start('omitted');
      const signUp = await signInAction(app, {
        action: 'sign-up',
        email: UNVERIFIED,
        password: PASSWORD,
      });
      const accessHeaders = { 'cf-access-jwt-assertion': await accessToken(UNVERIFIED) };
      const visit = await app.fetch('/api/private', { headers: accessHeaders });
      expect(await reportFrom(visit, app)).toMatchObject({ user: UNVERIFIED });
      const newPassword = 'new-password-123456';
      if (way === 'reset') {
        expect(
          await signInAction(app, { action: 'request-reset', email: UNVERIFIED }),
        ).toMatchObject({
          status: true,
        });
        const row = await (app.env.DB as D1Database)
          .prepare("select identifier from verification where identifier like 'reset-password:%'")
          .first<{ identifier: string }>();
        const token = row?.identifier.slice('reset-password:'.length) ?? '';
        expect(await signInAction(app, { action: 'reset', token, password: newPassword })).toEqual({
          status: true,
        });
      } else {
        // setPassword runs for the signed-in person: their Access session.
        const cookie = sessionCookie(visit.headers.getSetCookie().join('; ')) ?? '';
        expect(
          await signInAction(
            app,
            { action: 'set', password: newPassword },
            { ...accessHeaders, cookie },
          ),
        ).toEqual({ status: true });
      }
      const again = await signInAction(app, {
        action: 'sign-in',
        email: UNVERIFIED,
        password: newPassword,
      });
      expect(again).toMatchObject({ token: expect.any(String), userId: signUp.userId });
    },
  );

  it('links a provider login again after the cleanup, on the same user', async () => {
    await using app = await start('omitted');
    const signUp = await signInAction(app, {
      action: 'sign-up',
      email: UNVERIFIED,
      password: PASSWORD,
    });
    // Better Auth links a provider only to a user whose email is verified.
    expect(await signInAction(app, { action: 'google', email: UNVERIFIED })).toEqual({
      token: null,
      error: 'account not linked',
    });
    const visit = await app.fetch('/api/private', {
      headers: { 'cf-access-jwt-assertion': await accessToken(UNVERIFIED) },
    });
    expect(await reportFrom(visit, app)).toMatchObject({ user: UNVERIFIED });
    expect(await signInAction(app, { action: 'google', email: UNVERIFIED })).toMatchObject({
      token: expect.any(String),
      userId: signUp.userId,
    });
  }, 30_000);

  /** Takes Better Auth's cleanup lock on the account with `email`. */
  async function holdCleanup(app: TestApp, email: string): Promise<void> {
    const hold = await app.fetch('/api/hold-cleanup', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
    expect(await hold.json()).toEqual({ reserved: true });
  }

  // While the lock is held, Better Auth waits up to 2 seconds for it, then returns the user as it
  // finds it, which can still be unverified.
  it('signs nobody in while another request holds the cleanup', async () => {
    await using app = await start('existing');
    const signUp = await password(app, 'sign-up', UNVERIFIED);
    await holdCleanup(app, UNVERIFIED);
    const visit = await app.fetch('/api/private', {
      headers: { 'cf-access-jwt-assertion': await accessToken(UNVERIFIED) },
    });
    expect((await reportFrom(visit, app)).user).toBeNull();
    // The stranger's password and session are still there, so the account stays unverified.
    expect(await usersWithEmail(app, UNVERIFIED)).toEqual([{ verified: false }]);
    expect(await savedSessions(app, [signUp])).toEqual([signUp]);
  }, 30_000);

  it('signs nobody in to an account whose email changed while the cleanup was held', async () => {
    await using app = await start('existing');
    await password(app, 'sign-up', UNVERIFIED);
    await holdCleanup(app, UNVERIFIED);
    const visit = app.fetch('/api/private', {
      headers: { 'cf-access-jwt-assertion': await accessToken(UNVERIFIED) },
    });
    await delay(500);
    // As the stranger changing the account's email would.
    await (app.env.DB as D1Database)
      .prepare('update "user" set email = ? where email = ?')
      .bind(STRANGER, UNVERIFIED)
      .run();
    expect((await reportFrom(await visit, app)).user).toBeNull();
    expect(await usersWithEmail(app, STRANGER)).toEqual([{ verified: false }]);
  }, 30_000);

  it('signs nobody in to an account that a held cleanup hands back verified for another email', async () => {
    await using app = await start('existing');
    await password(app, 'sign-up', UNVERIFIED);
    await holdCleanup(app, UNVERIFIED);
    const visit = app.fetch('/api/private', {
      headers: { 'cf-access-jwt-assertion': await accessToken(UNVERIFIED) },
    });
    await delay(500);
    // As an app's own change-email flow would once the stranger confirms their own address, and
    // then as the request holding the lock would on finishing.
    const database = app.env.DB as D1Database;
    const { verified } = await userColumns(database);
    await database
      .prepare(`update "user" set email = ?, "${verified}" = 1 where email = ?`)
      .bind(STRANGER, UNVERIFIED)
      .run();
    await database
      .prepare("delete from verification where identifier like 'revoke-unproven-account-access:%'")
      .run();
    expect((await reportFrom(await visit, app)).user).toBeNull();
    expect(await usersWithEmail(app, STRANGER)).toEqual([{ verified: true }]);
  }, 30_000);
});
