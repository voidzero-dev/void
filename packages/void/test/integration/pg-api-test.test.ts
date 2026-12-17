import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createServer } from 'pglite-server';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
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

// No db/migrations and no auth: no other Void module imports pg, so void/db's own import
// must reach workerd prebundled.
describe('playground/pg-api-test', () => {
  let fixture: IsolatedPlayground;
  let pglite: PGlite;
  let pgServer: ReturnType<typeof createServer>;
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, 'playground/pg-api-test');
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
});
