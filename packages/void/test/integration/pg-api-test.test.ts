import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createServer } from 'pglite-server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const USERS = [
  { id: 1, name: 'Ada', email: 'ada@example.com' },
  { id: 2, name: 'Linus', email: 'linus@example.com' },
];

// One query for each call, however it ends.
const ONE_QUERY = `import { defineHandler } from 'void';
import { db } from 'void/db';
import { users } from '@schema';
export const GET = defineHandler(async (c) => {
  await db.select().from(users);
  const end = c.req.query('end');
  if (end === 'fail') throw new Error('no answer');
  if (!end) return 'answered';
  let parts = 2;
  return new Response(new ReadableStream({
    async pull(controller) {
      await db.select().from(users);
      if (parts-- === 0) return controller.close();
      controller.enqueue(new TextEncoder().encode('part'));
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
});
`;
// Goes on for half a second after its calls, less than an unused connection stays open.
const CALLS = `import { defineHandler } from 'void';
import { fetch } from 'void/client';
export const POST = defineHandler(async (c) => {
  const { kind, headers } = await c.req.json();
  const one = (query = {}) => fetch('/api/one', { headers, query, retry: 0 });
  if (kind === 'at once') {
    await Promise.all(Array.from({ length: 20 }, () => one()));
  }
  for (let call = 0; kind !== 'at once' && call < 20; call++) {
    if (kind === 'in turn') {
      await one();
    } else if (kind === 'failed') {
      await one({ end: 'fail' }).then(() => { throw new Error('did not fail'); }, () => {});
    } else {
      const parts = (await one({ end: 'stream' })).getReader();
      await parts.read();
      if (kind === 'cancelled') await parts.cancel();
      while (!(await parts.read()).done);
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  return 'done';
});
`;

// No db/migrations and no auth: no other Void module imports pg, so void/db's own import
// must reach workerd prebundled.
describe('playground/pg-api-test', () => {
  let fixture: IsolatedPlayground;
  let pglite: PGlite;
  let pgServer: ReturnType<typeof createServer>;
  let child: ChildProcess | undefined;
  const connections = { total: 0, open: 0, most: 0 };

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, 'playground/pg-api-test');
    await writeFile(join(fixture.root, 'routes/api/one.ts'), ONE_QUERY);
    await writeFile(join(fixture.root, 'routes/api/calls.ts'), CALLS);
    pglite = new PGlite();
    await pglite.exec(
      'CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE);',
    );
    for (const user of USERS) {
      await pglite.query('INSERT INTO users (name, email) VALUES ($1, $2)', [
        user.name,
        user.email,
      ]);
    }
    pgServer = createServer(pglite);
    pgServer.on('connection', (socket: Socket) => {
      connections.total++;
      connections.most = Math.max(connections.most, ++connections.open);
      socket.once('close', () => connections.open--);
    });
    pgServer.listen(0);
    await once(pgServer, 'listening');
    const { port } = pgServer.address() as AddressInfo;
    await writeFile(
      join(fixture.root, '.env'),
      `DATABASE_URL=postgresql://postgres@127.0.0.1:${port}/postgres\n`,
    );
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    if (pgServer) {
      pgServer.close();
      await once(pgServer, 'close');
    }
    await pglite?.close();
    await fixture?.cleanup();
  });

  function start(script: 'dev' | 'preview'): Promise<StartedServer> {
    return startServer((port) => (child = spawnFixtureServer(fixture.root, script, port)), 30_000);
  }

  async function stop(): Promise<void> {
    if (child) {
      await killChild(child);
      child = undefined;
    }
  }

  async function expectUsers({ base, output }: StartedServer): Promise<void> {
    for (const path of ['/api/users', '/api/users/create-db']) {
      const response = await fetch(base + path);
      const result = { path, status: response.status, body: await response.text() };
      expect(result, output().slice(-4000)).toEqual({
        path,
        status: 200,
        body: JSON.stringify(USERS),
      });
    }
  }

  it('queries PostgreSQL through void/db and createDb in dev', async () => {
    const server = await start('dev');
    try {
      await expectUsers(server);
    } finally {
      await stop();
    }
  });

  it('queries PostgreSQL through void/db and createDb in the built Worker', async () => {
    await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
    const server = await start('preview');
    try {
      await expectUsers(server);
    } finally {
      await stop();
    }
  });

  it.each(['dev', 'preview'] as const)(
    'shares its connection with ordinary calls of the app to itself, and closes that of any other when it ends (%s)',
    async (script) => {
      if (script === 'preview') {
        await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
      }
      const { base, output } = await start(script);
      const calls = async (kind: string, headers: Record<string, string>) => {
        const response = await fetch(`${base}/api/calls`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: new URL(base).origin },
          body: JSON.stringify({ kind, headers }),
        });
        expect(await response.text(), `${kind}\n${output().slice(-4000)}`).toBe('done');
      };
      const reset = async () => {
        await vi.waitFor(() => expect(connections.open).toBe(0), { timeout: 5000 });
        Object.assign(connections, { total: 0, most: 0 });
      };
      try {
        // Void signs a user in by one of these headers, and an app can by any other.
        for (const [kind, header] of [
          ['in turn', 'authorization'],
          ['at once', 'authorization'],
          ['streamed', 'authorization'],
          ['failed', 'authorization'],
          ['cancelled', 'authorization'],
          ['in turn', 'x-api-key'],
        ]) {
          await reset();
          await calls(kind, { accept: 'text/plain' });
          expect(connections.total, kind).toBe(1);

          await reset();
          let ended = false;
          const answer = calls(kind, { [header]: 'service' }).finally(() => (ended = true));
          await vi.waitFor(() => expect({ ...connections }).toMatchObject({ total: 20, open: 0 }), {
            timeout: 10_000,
            interval: 5,
          });
          expect(ended, `${kind}: closed before the caller ended`).toBe(false);
          if (kind !== 'at once') {
            expect(connections.most, kind).toBeLessThanOrEqual(2);
          }
          await answer;
        }
      } finally {
        await stop();
      }
    },
    60_000,
  );
});
