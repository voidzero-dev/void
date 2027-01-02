/**
 * An app on the published void 1.22.0 whose dependency bundles this version of Void. The app's
 * `void/db` keeps a request's PostgreSQL connection, and doesn't know the requests that
 * `beginRequest()` starts.
 */
import { once } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { build } from 'esbuild';
import { createServer } from 'pglite-server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  linkFixtureDependencies,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';

const HOST_VERSION = '1.22.0';
const packageDir = join(import.meta.dirname, '../..');

const files = {
  'durable-objects/library.ts': `import { beginRequest, waitUntil } from 'books';
import { DurableObject } from 'cloudflare:workers';
import { defineDurableObject } from 'void/durable';

class LibraryObject extends DurableObject {
  // Loads void/db only once the request runs, as an app may.
  async queryThenBlock() {
    let ran = false;
    try {
      await beginRequest(async () => {
        ran = true;
        const { db, sql } = await import('void/db');
        await db.execute(sql\`select 1\`);
        await this.ctx.blockConcurrencyWhile(() => db.execute(sql\`select 1\`));
      });
    } catch (error) {
      return { ran, message: error.message };
    }
    return { ran };
  }
  keep() {
    waitUntil(new Promise((resolve) => setTimeout(resolve, 20)).then(() => this.ctx.storage.put('kept', true)));
  }
  kept() { return this.ctx.storage.get('kept'); }
}

export const Library = defineDurableObject({ class: LibraryObject });
export default Library;
`,
  'routes/library.ts': `import { defineHandler } from 'void';
import { Library } from '../durable-objects/library.ts';
export const GET = defineHandler(async (c) =>
  c.json((await Library.get(c.req.query('name'))[c.req.query('call')]()) ?? null));
`,
  // What a dependency does in a request that the app's version of Void began.
  'routes/shared.ts': `import { beginRequest, requestLocal as newer, waitUntil } from 'books';
import { defineHandler, requestLocal } from 'void';
import { db, sql } from 'void/db';
const visit = requestLocal(() => ({ id: crypto.randomUUID() }));
const newerVisit = newer(() => ({ id: crypto.randomUUID() }));
const backend = async () => (await db.execute(sql\`select 'answered' as said\`)).rows[0].said;
let kept = 0;
export const GET = defineHandler(async (c) => {
  const [outer, newerOuter] = [visit.get(), newerVisit.get()];
  const inside = await beginRequest(async () => {
    waitUntil(Promise.resolve().then(() => kept++));
    return { same: visit.get() === outer, newer: newerVisit.get() === newerOuter, said: await backend() };
  });
  return c.json({ ...inside, kept });
});
`,
  'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ database: 'pg', worker: { compatibility_date: '2026-02-24' } });
`,
};

/** Downloads a published package into `directory`. */
async function unpackPublished(name: string, directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  const archive = await execFileAsync('npm', ['pack', `${name}@${HOST_VERSION}`, '--silent'], {
    cwd: directory,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  await execFileAsync('tar', ['-xzf', archive.trim(), '--strip-components=1'], { cwd: directory });
}

/** Installs void 1.22.0 with its own `@void/*` packages. The workspace has everything else it needs. */
async function installHost(nodeModules: string): Promise<void> {
  const host = join(nodeModules, 'void');
  await rm(host, { recursive: true, force: true });
  await unpackPublished('void', host);
  await mkdir(join(host, 'node_modules'));
  await linkFixtureDependencies(join(packageDir, 'node_modules'), join(host, 'node_modules'), [
    '@void',
  ]);
  const own = ['deploy-cloudflare', 'deploy-core', 'edge', 'isr', 'platform'];
  await Promise.all(
    own.map((name) => unpackPublished(`@void/${name}`, join(host, 'node_modules/@void', name))),
  );
}

/** Installs a package that bundles what `contents` exports from this version, and builds the app. */
async function buildWithDependency(contents: string): Promise<void> {
  const directory = join(fixture.root, 'node_modules/books');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: 'books', version: '1.0.0', type: 'module', exports: './index.js' }),
  );
  await build({
    stdin: { contents, resolveDir: packageDir },
    bundle: true,
    format: 'esm',
    platform: 'node',
    conditions: ['workerd', 'worker', 'import'],
    external: ['cloudflare:*'],
    outfile: join(directory, 'index.js'),
  });
  // The dev server's optimized copy of the package that an earlier test installed.
  await rm(join(fixture.root, 'node_modules/.vite'), { recursive: true, force: true });
  await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe' });
}

let fixture: IsolatedPlayground;
let postgres: PGlite;
let postgresServer: ReturnType<typeof createServer>;
let databaseUrl: string;

beforeAll(async () => {
  postgres = new PGlite();
  postgresServer = createServer(postgres);
  postgresServer.listen(0, '127.0.0.1');
  await once(postgresServer, 'listening');
  const { port } = postgresServer.address() as AddressInfo;
  databaseUrl = `postgresql://postgres@127.0.0.1:${port}/postgres`;

  fixture = await createIsolatedPlayground(
    join(import.meta.dirname, '../../../..'),
    'playground/pg-api-test',
  );
  await installHost(join(fixture.root, 'node_modules'));
  await Promise.all(
    Object.entries({ ...files, '.env': `DATABASE_URL=${databaseUrl}\n` }).map(
      async ([name, source]) => {
        await mkdir(dirname(join(fixture.root, name)), { recursive: true });
        await writeFile(join(fixture.root, name), source);
      },
    ),
  );
}, 120_000);

afterAll(async () => {
  postgresServer?.close();
  await postgres?.close();
  await fixture?.cleanup();
});

const helpers = "export { beginRequest, requestLocal, waitUntil } from 'void/handler';";

// Only `void/auth` brings a request scope of this version, which has `AsyncLocalStorage`.
describe.each([
  { bundles: 'void/handler', contents: helpers },
  {
    bundles: 'void/handler and void/auth',
    contents: `${helpers}\nexport { getUser } from 'void/auth';`,
  },
])('a dependency with $bundles of this version', ({ contents }) => {
  beforeAll(() => buildWithDependency(contents), 60_000);

  describe.each(['dev', 'preview'])('in %s', (mode) => {
    let server: StartedServer;
    const get = async <T>(path: string): Promise<T> => {
      const response = await fetch(new URL(path, server.base));
      const body = await response.text();
      expect(response.status, body).toBe(200);
      return JSON.parse(body) as T;
    };
    // Each method has an object of its own, so one that hangs doesn't block the others.
    const call = <T>(method: string, name = method) =>
      get<T>(`/library?name=${mode} ${name}&call=${method}`);

    beforeAll(async () => {
      server = await startServer((port) => spawnFixtureServer(fixture.root, mode, port), 30_000);
    }, 40_000);

    afterAll(async () => {
      await (server && killChild(server.child));
    });

    it('fails in beginRequest() before it runs the function', async () => {
      expect(await call('queryThenBlock')).toEqual({
        ran: false,
        message: expect.stringContaining('the app may need a newer version of void') as string,
      });
    }, 10_000);

    it("runs in a request that the app's version began", async () => {
      expect(await get('/shared')).toEqual({ same: true, newer: true, said: 'answered', kept: 1 });
    });

    it('finishes waitUntil() work outside a request', async () => {
      await call('keep');
      await vi.waitFor(async () => expect(await call('kept', 'keep')).toBe(true), 5000);
    });
  });
});
