/**
 * The Better Auth instances a built Worker keeps, on D1 and on Postgres. The unit of sharing is
 * the env that the Worker's entry hands the app, so these requests go through that entry.
 */
import { once } from 'node:events';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createServer } from 'pglite-server';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { resolveVoidAuthMigrationSchema } from '../../src/auth/drizzle.ts';
import { loadVoidAuthRuntime } from '../../src/auth/node.ts';
import { applyPgAuthMigrations, pgMigrationRunner } from '../../src/runtime/auth/migrations.ts';
import { createTestApp } from '../../src/testing/index.ts';
import type { TestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const origin = 'https://app.test';

type Database = 'sqlite' | 'pg';
type Visit = { user: string | null; builds: number };
type Rename = { before: string; after: string; row: string; hook: string | null };

const files = (database: Database): Record<string, string> => ({
  'package.json': JSON.stringify({ name: `auth-instances-${database}`, type: 'module' }),
  'vite.config.ts':
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  'void.config.ts': `export default {
  ${database === 'pg' ? "database: 'pg'," : ''}
  cloudflare: { compatibility_date: '2026-03-24' },
};`,
  // Better Auth runs a plugin's \`init\` once for each instance.
  'auth.ts': `import { createAuthMiddleware } from 'better-auth/api';
import { defineAuth } from 'void/auth';
import { seen } from './src/seen.ts';
export default defineAuth(({ defaults }) => ({
  ...defaults,
  rateLimit: { enabled: false },
  plugins: [{
    id: 'count-builds',
    init() { seen.builds++; },
    hooks: { after: [{
      matcher: (ctx) => ctx.path === '/update-user',
      handler: createAuthMiddleware(async (ctx) => {
        seen.hooks.set(ctx.headers.get('x-visitor'), ctx.context.session.user.email);
      }),
    }] },
  }],
}));
`,
  'src/seen.ts': 'export const seen = { builds: 0, arrived: 0, hooks: new Map() };\n',
  'routes/api/me.ts': `import { defineHandler } from 'void';
import { getUser } from 'void/auth';
import { seen } from '../../src/seen.ts';
export const GET = defineHandler(() => ({ user: getUser()?.email ?? null, builds: seen.builds }));
`,
  // Neither request goes on until both are here, so their auth calls overlap.
  'routes/api/rename.ts': `import { defineHandler } from 'void';
import { getAuth, getUser } from 'void/auth';
import { seen } from '../../src/seen.ts';
export const POST = defineHandler(async (c) => {
  const before = getUser().email;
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

async function buildApp(database: Database): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, `auth-instances-${database}-`);
  for (const [name, source] of Object.entries(files(database))) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), source);
  }
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  return root;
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    async close() {
      server.close();
      await pglite.close();
    },
  };
}

describe.each<Database>(['sqlite', 'pg'])(
  'Better Auth instances in a built Worker on %s',
  (database) => {
    let root: string;
    let postgres: Awaited<ReturnType<typeof servePostgres>> | undefined;
    let app: TestApp;

    beforeAll(async () => {
      root = await buildApp(database);
      postgres = database === 'pg' ? await servePostgres(root) : undefined;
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

    it('builds one for several requests, whoever sends them', async () => {
      const cookie = await signUp('visitor@example.test');
      const visits: Array<Visit> = [];
      for (const sent of [cookie, '', cookie, '']) {
        visits.push((await send<Visit>('/api/me', { headers: { cookie: sent } })).body);
      }

      expect(visits).toEqual([
        { user: 'visitor@example.test', builds: 1 },
        { user: null, builds: 1 },
        { user: 'visitor@example.test', builds: 1 },
        { user: null, builds: 1 },
      ]);
    });

    it('keeps the sessions of two people apart in requests that overlap', async () => {
      const emails = ['alice@example.test', 'bob@example.test'];
      const cookies = [await signUp(emails[0]), await signUp(emails[1])];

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
          hook: email,
        })),
      );
      // Both really used the one instance.
      expect((await send<Visit>('/api/me')).body.builds).toBe(1);
    });
  },
);
