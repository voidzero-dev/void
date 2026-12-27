/**
 * `void/db` queries inside `storage.transaction()`, in Durable State and rooms. workerd doesn't
 * deliver data on a connection opened before the callback until the callback returns, so these run a
 * built Worker. A query that hangs fails its test by timeout.
 */
import { once } from 'node:events';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createServer } from 'pglite-server';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { resolveVoidAuthMigrationSchema } from '../../src/auth/drizzle.ts';
import { loadVoidAuthRuntime } from '../../src/auth/node.ts';
import { applyPgAuthMigrations, pgMigrationRunner } from '../../src/runtime/auth/migrations.ts';
import { createTestApp } from '../../src/testing/index.ts';
import type { TestApp } from '../../src/testing/index.ts';
import { startFakeMySqlServer } from '../helpers/fake-mysql-server.ts';

type SqlServer = {
  url: string;
  openConnections(): number;
  close(): Promise<void>;
};

const packageRoot = join(import.meta.dirname, '../..');
const origin = 'https://app.test';
/** Calls take a few milliseconds. */
const LIMIT = 10_000;

const room = (extra: string) => `import { defineRoom } from 'void/ws';
import { cases, query } from '../src/cases.ts';
const any = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
export default defineRoom({
  messages: { client: any, server: any },
  actions: { run: (ctx, name) => cases[name](ctx.storage) },
  ${extra}
});
`;

const files = {
  'package.json': '{"name":"critical-sections","type":"module"}',
  'vite.config.ts':
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  'src/cases.ts': `import { requestLocal } from 'void';
import { db, sql } from 'void/db';

const visit = requestLocal(() => crypto.randomUUID());
// On PostgreSQL this returns a query that runs when awaited.
export const query = (client = db) => client.execute(sql\`select 1\`);

// Closing a connection takes a few milliseconds. An idle connection closes after a second.
const closing = () => new Promise((resolve) => setTimeout(resolve, 50));

export const cases = {
  async before(storage) {
    await query();
    await storage.transaction(() => query());
    await query();
  },
  async nested(storage) {
    await query();
    await storage.transaction(async () => {
      await query();
      await storage.transaction(() => query());
      await query();
    });
  },
  async atOnce(storage) {
    await Promise.all([query(), storage.transaction(() => query()), query()]);
  },
  async databaseTransaction(storage) {
    await query();
    await storage.transaction(() => db.transaction((tx) => query(tx)));
    await db.transaction(async (tx) => {
      await query(tx);
      await storage.transaction(() => query());
    });
  },
  async many(storage) {
    await query();
    for (let count = 0; count < 6; count++) {
      await storage.transaction(() => query());
      await closing();
    }
  },
  async manyThatThrow(storage) {
    await query();
    for (let count = 0; count < 6; count++) {
      const message = await storage
        .transaction(async () => {
          await query();
          throw new Error('Out of stock');
        })
        .catch((error) => error.message);
      if (message !== 'Out of stock') throw new Error('Expected its own error, got ' + message);
      await closing();
    }
    await query();
  },
  async rolledBack(storage) {
    await query();
    await storage.put('stock', 1);
    await storage.transaction(async (txn) => {
      await txn.put('stock', 0);
      await query();
      txn.rollback();
    });
    await query();
    if ((await storage.get('stock')) !== 1) throw new Error('The rollback was lost');
  },
  async notAwaited(storage) {
    let late;
    await storage.transaction(async () => {
      late = Promise.all([query(), query(), query()]);
    });
    await late;
  },
  async sameRequest(storage) {
    const outside = visit.get();
    const inside = await storage.transaction(async () => visit.get());
    if (inside !== outside) throw new Error('A request local changed in the transaction');
  },
};
`,
  'durable-objects/stock.ts': `import { defineDurableState } from 'void/durable';
import { cases } from '../src/cases.ts';
export const Stock = defineDurableState({
  initialState: {},
  methods: { run: (context, name) => cases[name](context.storage) },
});
export default Stock;
`,
  'routes/lobby.ws.ts': room(`async onRequest(ctx) {
    // Better Auth has already queried the session in this room, through void/db.
    await ctx.storage.transaction(() => query());
    return Response.json(ctx.user?.email ?? null);
  },`),
  'routes/inbox.ws.ts': `export const allowApps = ['dashboard'];\n${room('')}`,
  'routes/run.ts': `import { defineHandler } from 'void';
import { getRoom } from 'void/ws/server';
import { Stock } from '../durable-objects/stock.ts';
export const GET = defineHandler(async (c) => {
  const { where, name } = c.req.query();
  await (where === 'state' ? Stock.get(name).run(name) : getRoom('/' + where).actions.run(name));
  return c.text('answered');
});
`,
};

async function servePostgres(root: string): Promise<SqlServer> {
  const pglite = new PGlite();
  const runtime = await loadVoidAuthRuntime(root, 'postgresql', null);
  await applyPgAuthMigrations(
    pgMigrationRunner(pglite),
    resolveVoidAuthMigrationSchema(runtime, { BETTER_AUTH_SECRET: 'schema-only' }),
  );
  let open = 0;
  const server = createServer(pglite);
  server.on('connection', (socket) => {
    open++;
    socket.once('close', () => open--);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    openConnections: () => open,
    async close() {
      server.close();
      await pglite.close();
    },
  };
}

async function serveMySql(): Promise<SqlServer> {
  const { port, openConnections, close } = await startFakeMySqlServer([{ one: 1 }]);
  return { url: `mysql://void@127.0.0.1:${port}/app`, openConnections, close };
}

describe.each(['pg', 'mysql'] as const)('a query in storage.transaction() on %s', (database) => {
  let root: string;
  let server: SqlServer;
  let app: TestApp;

  beforeAll(async () => {
    root = await createPackageFixtureDir(packageRoot, 'critical-sections-');
    const auth = database === 'pg' ? "auth: { providers: ['email'] }," : '';
    const project = {
      ...files,
      'void.config.ts': `export default {
  database: '${database}',
  ${auth}
  callers: { dashboard: 'dashboard' },
  cloudflare: { compatibility_date: '2026-03-24' },
};`,
    };
    for (const [name, source] of Object.entries(project)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }
    await mkdir(join(root, 'node_modules'));
    await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    server = database === 'pg' ? await servePostgres(root) : await serveMySql();
    app = await createTestApp({ root, vars: { DATABASE_URL: server.url } });
  }, 120_000);

  afterAll(async () => {
    await app?.dispose();
    await server?.close();
    await rm(root, { recursive: true, force: true });
  });

  async function expectAnswer(where: string, name: string): Promise<void> {
    const response = await app.fetch(`/run?where=${where}&name=${name}`);
    expect(await response.text(), JSON.stringify(app.logs)).toBe('answered');
  }

  /** Every connection closes once idle for a second. */
  const allClosed = () =>
    vi.waitFor(() => expect(server.openConnections()).toBe(0), { timeout: 5000 });

  describe.each(['state', 'lobby', 'inbox'])('in %s', (where) => {
    it.each([
      'before',
      'nested',
      'atOnce',
      'databaseTransaction',
      'rolledBack',
      'notAwaited',
      'sameRequest',
    ])('answers: %s', (name) => expectAnswer(where, name), LIMIT);

    it.each(['many', 'manyThatThrow'])(
      'closes the connection of each transaction when it ends: %s',
      async (name) => {
        await allClosed();
        let most = 0;
        const sampling = setInterval(() => {
          most = Math.max(most, server.openConnections());
        }, 2);
        onTestFinished(() => clearInterval(sampling));
        await expectAnswer(where, name);
        // The call's connection, the transaction's, and the previous transaction's while it closes.
        expect(most).toBeLessThanOrEqual(3);
        await allClosed();
      },
      LIMIT * 2,
    );
  });

  it.runIf(database === 'pg')(
    'answers in a room that looked up the signed-in user first',
    async () => {
      const signUp = await app.fetch(new URL('/api/auth/sign-up/email', origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({
          email: 'ada@example.test',
          password: 'correct-horse-battery-staple',
          name: 'Ada',
        }),
      });
      expect(signUp.status, JSON.stringify(app.logs)).toBe(200);
      const cookie = signUp.headers
        .getSetCookie()
        .map((value) => value.split(';', 1)[0])
        .join('; ');

      const answer = await app.fetch(new URL('/lobby', origin), { headers: { cookie } });

      expect(await answer.json()).toBe('ada@example.test');
    },
    LIMIT,
  );
});
