import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import type { MemoryDB } from 'better-auth/adapters/memory';
import { createAuthMiddleware } from 'better-auth/api';
import { Hono } from 'hono';
import { describe, expect, it } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { createVoidAuthRuntime } from '../../src/runtime/auth/better-auth-shared.ts';
import type { VoidAuthRuntimeOptions } from '../../src/runtime/auth/better-auth-shared.ts';
import { getAuth, getUser } from '../../src/runtime/auth/index.ts';
import type { VoidAuthConfig } from '../../src/runtime/auth/index.ts';
import { withVoidAuthRequest } from '../../src/runtime/auth/request-plugins.ts';
import { getRuntimeRequestResource, withRuntimeEnv } from '../../src/runtime/env/runtime.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';

const env = { BETTER_AUTH_SECRET: 'local-test-secret-with-at-least-32-characters' };
const password = 'correct-horse-battery-staple';

/**
 * A database reached the way Void's generated auth database is: each request opens its own
 * connection through the request scope. `connections` lists the requests that used one.
 */
function requestScopedDatabase() {
  const tables: MemoryDB = { user: [], session: [], account: [], verification: [] };
  const connections: Array<{ id: number; uses: number }> = [];
  const connectionKey = {};
  const connection = () =>
    getRuntimeRequestResource(connectionKey, () => {
      const opened = { id: connections.length, uses: 0 };
      connections.push(opened);
      return opened;
    });
  // Accessors rather than a Proxy: the memory adapter copies the database with structuredClone.
  const db: MemoryDB = {};
  for (const model of Object.keys(tables)) {
    Object.defineProperty(db, model, {
      enumerable: true,
      get() {
        connection().uses++;
        return tables[model] as unknown;
      },
      set(rows: MemoryDB[string]) {
        connection().uses++;
        tables[model] = rows;
      },
    });
  }
  return { database: memoryAdapter(db), connection, connections };
}

/** Counts the Better Auth instances built: Better Auth runs a plugin's `init` once for each. */
function countBuilds(config: BetterAuthOptions = {}) {
  const builds = { count: 0 };
  const plugin: BetterAuthPlugin = {
    id: 'count-builds',
    init: () => {
      builds.count++;
    },
  };
  const userConfig: VoidAuthConfig = ({ defaults }) => ({
    ...defaults,
    ...config,
    plugins: [...(config.plugins ?? []), plugin],
  });
  return { builds, userConfig };
}

function fixture(
  userConfig: VoidAuthConfig | undefined,
  shared = {
    runtime: createVoidAuthRuntime('sqlite', async () => {}),
    ...requestScopedDatabase(),
  },
) {
  const { runtime, database } = shared;
  const options: VoidAuthRuntimeOptions = { dialect: 'sqlite', providers: null, userConfig };
  const app = new Hono();
  const routing = createRoutingRuntime(app, { nodeTarget: true });
  app.use(routing.contextMiddleware);
  app.use(routing.requestMiddleware);
  app.use(async (c, next) => runtime.runVoidAuthMiddleware(c, next, options, database));
  app.on(['GET', 'POST'], '/api/auth/*', (c) =>
    runtime.handleVoidAuthRequest(c, options, database),
  );
  const instances = new Set<unknown>();
  app.get('/me', (c) => {
    instances.add(getAuth(c));
    return c.json({ email: getUser()?.email ?? null, baseURL: getAuth(c).options.baseURL });
  });
  return { app, instances, shared };
}

async function signUp(app: Hono, email: string): Promise<string> {
  const response = await app.request(
    'https://app.test/api/auth/sign-up/email',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://app.test' },
      body: JSON.stringify({ email, password, name: email }),
    },
    env,
  );
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';', 1)[0])
    .join('; ');
}

describe('Better Auth instances', () => {
  it('builds one instance for many requests', async () => {
    const { builds, userConfig } = countBuilds();
    const { app, instances } = fixture(userConfig);

    for (let index = 0; index < 5; index++) {
      const response = await app.request('https://app.test/me', undefined, env);
      await expect(response.json()).resolves.toEqual({
        email: null,
        baseURL: 'https://app.test',
      });
    }

    expect(builds.count).toBe(1);
    expect(instances.size).toBe(1);
  });

  it('builds a separate instance for each origin and each config', async () => {
    const { builds, userConfig } = countBuilds();
    const other = countBuilds({ trustedOrigins: ['https://partner.test'] });
    const { app, instances, shared } = fixture(userConfig);
    const second = fixture(other.userConfig, shared);

    for (const origin of ['https://a.test', 'https://b.test', 'https://a.test']) {
      const response = await app.request(`${origin}/me`, undefined, env);
      await expect(response.json()).resolves.toMatchObject({ baseURL: origin });
    }
    await second.app.request('https://a.test/me', undefined, env);

    expect(builds.count).toBe(2);
    expect(instances.size).toBe(2);
    expect(other.builds.count).toBe(1);
    expect(second.instances.size).toBe(1);
    expect(instances).not.toContain([...second.instances][0]);
  });

  it('keeps each request’s session, cookies, request and database apart', async () => {
    // A plugin that reads the request Void hands it, as `cloudflareAccess()` does.
    const seen: Array<{ bound: string | null; sent: string | null }> = [];
    const plugin = withVoidAuthRequest({ id: 'request-reader' }, (bound) => ({
      id: 'request-reader',
      hooks: {
        after: [
          {
            matcher: (ctx) => ctx.path === '/get-session',
            handler: createAuthMiddleware(async (ctx) => {
              seen.push({
                bound: bound.request.headers.get('x-request-id'),
                sent: ctx.headers?.get('x-request-id') ?? null,
              });
            }),
          },
        ],
      },
    }));
    const { builds, userConfig } = countBuilds({
      session: { cookieCache: { enabled: true, maxAge: 60 } },
      plugins: [plugin],
    });
    const { app, shared } = fixture(userConfig);
    // Both requests reach the route before either goes on.
    let arrived = 0;
    let release!: () => void;
    const together = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.post('/rename', async (c) => {
      if (++arrived === 2) {
        release();
      }
      await together;
      const before = getUser()?.email;
      await getAuth(c).api.getSession({ headers: c.req.raw.headers });
      await getAuth(c).api.updateUser({
        body: { name: `${before} renamed` },
        headers: c.req.raw.headers,
      });
      return c.json({ before, after: getUser()?.email, connection: shared.connection().id });
    });
    const alice = await signUp(app, 'alice@example.test');
    const bob = await signUp(app, 'bob@example.test');
    const rename = (cookie: string, id: string) =>
      app.request(
        'https://app.test/rename',
        { method: 'POST', headers: { cookie, 'x-request-id': id, origin: 'https://app.test' } },
        env,
      );

    const connectionsBefore = shared.connections.length;
    const [first, second] = await Promise.all([rename(alice, 'alice'), rename(bob, 'bob')]);

    const firstBody = await first.json<RenameBody>();
    const secondBody = await second.json<RenameBody>();
    expect(firstBody).toMatchObject({
      before: 'alice@example.test',
      after: 'alice@example.test',
    });
    expect(secondBody).toMatchObject({ before: 'bob@example.test', after: 'bob@example.test' });
    // Each response carries only its own user's refreshed session cache.
    expect(sessionCacheNames(first)).toEqual(['alice@example.test renamed']);
    expect(sessionCacheNames(second)).toEqual(['bob@example.test renamed']);
    // Each request's lookups ran on its own connection.
    const opened = shared.connections.slice(connectionsBefore);
    expect(firstBody.connection).not.toBe(secondBody.connection);
    expect(opened.map(({ id }) => id)).toHaveLength(2);
    expect(opened.map(({ id }) => id)).toEqual(
      expect.arrayContaining([firstBody.connection, secondBody.connection]),
    );
    expect(opened.every(({ uses }) => uses > 0)).toBe(true);
    // The plugin saw the request each lookup belonged to.
    expect(seen.filter(({ sent }) => sent !== null)).toHaveLength(4);
    expect(seen.every(({ bound, sent }) => sent === null || bound === sent)).toBe(true);
    expect(builds.count).toBe(1);
  });

  it('builds separately for requests that miss together, then reuses one', async () => {
    const { builds, userConfig } = countBuilds();
    const { app, instances } = fixture(userConfig);

    await Promise.all([
      app.request('https://app.test/me', undefined, env),
      app.request('https://app.test/me', undefined, env),
    ]);
    expect(builds.count).toBe(2);

    await app.request('https://app.test/me', undefined, env);
    await app.request('https://app.test/me', undefined, env);
    expect(builds.count).toBe(2);
    expect(instances.size).toBe(2);
  });

  it('builds a separate instance for requests platform Access signs in', async () => {
    const platformEnv = { ...env, __VOID_ACCESS_IDENTITY: '1', __PROJECT_ID: 'project-a' };
    const { app } = fixture(undefined);
    const plugins = new Map<string, Array<string>>();
    app.get('/plugins', (c) => {
      const ids = (getAuth(c).options.plugins ?? []).map((plugin) => plugin.id);
      plugins.set(c.req.header('x-request-id') ?? '', ids);
      return c.json(ids);
    });
    const send = (id: string, headers: Record<string, string> = {}) =>
      withRuntimeEnv(platformEnv, () =>
        app.request(
          'https://app.test/plugins',
          { headers: { 'x-request-id': id, ...headers } },
          platformEnv,
        ),
      );

    await send('public');
    await send('protected', {
      'void-access-project': 'project-a',
      'void-access-email': 'person@example.test',
    });
    await send('public again');

    expect(plugins.get('public')).not.toContain('void-platform-access');
    expect(plugins.get('protected')).toContain('void-platform-access');
    expect(plugins.get('public again')).toEqual(plugins.get('public'));
  });
});

type RenameBody = { before: string; after: string; connection: number };

/** The user names in a response's Better Auth session cache cookies. */
function sessionCacheNames(response: Response): Array<string> {
  const names: Array<string> = [];
  for (const cookie of response.headers.getSetCookie()) {
    const [name = '', value = ''] = cookie.split(';', 1)[0].split('=');
    if (!name.endsWith('better-auth.session_data') || value === '') {
      continue;
    }
    const cache = JSON.parse(
      Buffer.from(decodeURIComponent(value), 'base64url').toString('utf8'),
    ) as { session: { user: { name: string } } };
    names.push(cache.session.user.name);
  }
  return names;
}
