/**
 * The Better Auth instances a built Worker keeps. Without an `auth.ts`, or with one that exports
 * a plain config, later requests reuse the first one's. A function gets a new instance for each
 * request, because a connection it opens belongs to that request in Workers. What is shared
 * depends on the env that the Worker's entry hands the app, so these requests go through it.
 */
import { once } from 'node:events';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { connect, createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createServer } from 'pglite-server';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { resolveVoidAuthMigrationSchema } from '../../src/auth/drizzle.ts';
import { loadVoidAuthRuntime } from '../../src/auth/node.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { applyPgAuthMigrations, pgMigrationRunner } from '../../src/runtime/auth/migrations.ts';
import { createTestApp } from '../../src/testing/index.ts';
import type { TestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const origin = 'https://app.test';

type AuthApp = {
  name: string;
  database: 'sqlite' | 'pg';
  authConfig: string | null;
  shared: boolean;
};
type Visit = { user: string | null; instances: number };
type Rename = { before: string; after: string; row: string; hook: string | null };

const hookPlugin = `{
  id: 'record-hook-user',
  hooks: { after: [{
    matcher: (ctx) => ctx.path === '/update-user',
    handler: createAuthMiddleware(async (ctx) => {
      seen.hooks.set(ctx.headers.get('x-visitor'), ctx.context.session.user.email);
    }),
  }] },
}`;
const authImports = `import { createAuthMiddleware } from 'better-auth/api';
import { defineAuth } from 'void/auth';
import { seen } from './src/seen.ts';
`;
const plainConfig = `${authImports}export default defineAuth({ plugins: [${hookPlugin}] });\n`;
const poolConfig = `${authImports}import { Pool } from 'pg';
export default defineAuth(({ defaults, env }) => ({
  ...defaults,
  database: new Pool({ connectionString: env.DATABASE_URL, max: 1 }),
  plugins: [${hookPlugin}],
}));
`;

const apps: Array<AuthApp> = [
  { name: 'no auth.ts, on D1', database: 'sqlite', authConfig: null, shared: true },
  { name: 'a plain config, on D1', database: 'sqlite', authConfig: plainConfig, shared: true },
  { name: 'a plain config, on Postgres', database: 'pg', authConfig: plainConfig, shared: true },
  {
    name: 'a function that opens its own connection',
    database: 'pg',
    authConfig: poolConfig,
    shared: false,
  },
];

const files = ({ database, authConfig }: AuthApp): Record<string, string> => ({
  'package.json': JSON.stringify({ name: 'auth-instances', type: 'module' }),
  'vite.config.ts':
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  'void.config.ts': `export default {
  ${database === 'pg' ? "database: 'pg'," : ''}
  auth: { providers: ['email'] },
  cloudflare: { compatibility_date: '2026-03-24' },
};`,
  ...(authConfig !== null && { 'auth.ts': authConfig }),
  'src/seen.ts': `export const seen = { instances: new Set(), arrived: 0, hooks: new Map() };\n`,
  'routes/api/me.ts': `import { defineHandler } from 'void';
import { getAuth, getUser } from 'void/auth';
import { seen } from '../../src/seen.ts';
export const GET = defineHandler((c) => {
  seen.instances.add(getAuth(c));
  return { user: getUser()?.email ?? null, instances: seen.instances.size };
});
`,
  // Neither request goes on until both are here, so their auth calls overlap.
  'routes/api/rename.ts': `import { defineHandler } from 'void';
import { getAuth, getUser } from 'void/auth';
import { seen } from '../../src/seen.ts';
export const POST = defineHandler(async (c) => {
  const before = getUser().email;
  seen.instances.add(getAuth(c));
  seen.arrived++;
  for (let wait = 0; seen.arrived < 2; wait++) {
    if (wait === 500) throw new Error('The other request never arrived.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const { api } = getAuth(c);
  const { headers } = c.req.raw;
  await api.updateUser({ body: { name: before + ' renamed' }, headers });
  const session = await api.getSession({ headers });
  return {
    before,
    after: getUser().email,
    row: session.user.name,
    hook: seen.hooks.get(c.req.header('x-visitor')) ?? null,
  };
});
`,
});

async function buildApp(authApp: AuthApp): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, 'auth-instances-');
  for (const [name, source] of Object.entries(files(authApp))) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), source);
  }
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  return root;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/**
 * Gives connections turns at the Postgres server on `port`. PGlite has one session for all of
 * them, so each query or transaction must finish before another connection's begins.
 */
function createTurnServer(port: number): Server {
  // Postgres ends each answer with ReadyForQuery, here outside a transaction: 'Z', length 5, 'I'.
  const READY_AND_IDLE = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
  let lastTurn = Promise.resolve();
  return createTcpServer((client) => {
    const upstream = connect(port, '127.0.0.1');
    let endTurn: (() => void) | undefined;
    let sending = Promise.resolve();
    client.on('data', (data: Buffer) => {
      sending = sending.then(async () => {
        if (!endTurn) {
          const previous = lastTurn;
          lastTurn = new Promise((resolve) => {
            endTurn = resolve;
          });
          await previous;
        }
        upstream.write(data);
      });
    });
    upstream.on('data', (data: Buffer) => {
      client.write(data);
      if (data.subarray(-READY_AND_IDLE.length).equals(READY_AND_IDLE)) {
        endTurn?.();
        endTurn = undefined;
      }
    });
    const close = () => {
      endTurn?.();
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      socket.on('close', close).on('error', close);
    }
  });
}

/** Serves a Postgres database that has the app's auth tables. */
async function servePostgres(root: string) {
  const pglite = new PGlite();
  const runtime = await loadVoidAuthRuntime(root, 'postgresql', join(root, 'auth.ts'));
  await applyPgAuthMigrations(
    pgMigrationRunner(pglite),
    resolveVoidAuthMigrationSchema(runtime, { BETTER_AUTH_SECRET: 'schema-only' }),
  );
  const server = createServer(pglite);
  const turns = createTurnServer(await listen(server));
  const port = await listen(turns);
  return {
    url: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    async close() {
      turns.close();
      server.close();
      await pglite.close();
    },
  };
}

describe.each(apps)('Better Auth instances in a built Worker: $name', (authApp) => {
  let root: string;
  let postgres: Awaited<ReturnType<typeof servePostgres>> | undefined;
  let app: TestApp;

  beforeAll(async () => {
    root = await buildApp(authApp);
    postgres = authApp.database === 'pg' ? await servePostgres(root) : undefined;
    app = await createTestApp({ root, vars: postgres && { DATABASE_URL: postgres.url } });
  }, 120_000);

  afterAll(async () => {
    await app?.dispose();
    await postgres?.close();
    await rm(root, { recursive: true, force: true });
  });

  async function send<T>(path: string, init?: RequestInit): Promise<{ body: T; cookie: string }> {
    const response = await app.fetch(new URL(path, origin), init);
    expect(response.status, JSON.stringify(app.logs)).toBe(200);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(';', 1)[0])
      .join('; ');
    return { body: await response.json<T>(), cookie };
  }

  async function signUp(email: string): Promise<string> {
    const { cookie } = await send('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email, password: 'correct-horse-battery-staple', name: email }),
    });
    return cookie;
  }

  it(`${authApp.shared ? 'reuses one for' : 'builds one for each of'} several requests`, async () => {
    const cookie = await signUp('visitor@example.test');
    const visits: Array<Visit> = [];
    for (const sent of [cookie, '', cookie, '']) {
      visits.push((await send<Visit>('/api/me', { headers: { cookie: sent } })).body);
    }

    const users = ['visitor@example.test', null, 'visitor@example.test', null];
    expect(visits).toEqual(
      users.map((user, index) => ({ user, instances: authApp.shared ? 1 : index + 1 })),
    );
  });

  it('keeps the sessions of two people apart in requests that overlap', async () => {
    const emails = ['alice@example.test', 'bob@example.test'];
    const cookies = [await signUp(emails[0]), await signUp(emails[1])];

    const { instances } = (await send<Visit>('/api/me')).body;
    const answers = await Promise.all(
      cookies.map((cookie, index) =>
        send<Rename>('/api/rename', {
          method: 'POST',
          headers: { cookie, origin, 'x-visitor': emails[index] },
        }),
      ),
    );

    expect(answers.map(({ body }) => body)).toEqual(
      emails.map((email) => ({
        before: email,
        after: email,
        row: `${email} renamed`,
        hook: authApp.authConfig === null ? null : email,
      })),
    );
    // The renames used the shared instance, or one each, as did both visits.
    expect((await send<Visit>('/api/me')).body.instances).toBe(authApp.shared ? 1 : instances + 3);
  });
});
