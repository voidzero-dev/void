import { glob, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { startFakeMySqlServer } from '../helpers/fake-mysql-server.ts';
import type { FakeMySqlServer } from '../helpers/fake-mysql-server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/react-router';
let DEV_BASE: string;

describe('playground/react-router dev', { retry: 2 }, () => {
  let child: ReturnType<typeof spawn>;
  let fixture: IsolatedPlayground;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    const server = await startServer(
      (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
      30_000,
    );
    DEV_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('applies env.ts to server routes', async () => {
    const response = await fetch(`${DEV_BASE}/api/env`);
    expect(await response.json()).toEqual({ SCHEMA_DEFAULT: 48_213 });
  });

  it('renders home page with SSR', async () => {
    const response = await fetch(`${DEV_BASE}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('React Router + Void');
  });

  it('smoke route exercises D1 and KV', async () => {
    const response = await fetch(`${DEV_BASE}/smoke`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Alice');
    expect(html).toContain('ok');
  });
});

it('renders the home document without an app server entry', { retry: 2 }, async () => {
  const fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
  onTestFinished(() => fixture.cleanup());
  await rm(join(fixture.root, 'app/entry.server.tsx'));
  const packagePath = join(fixture.root, 'package.json');
  const pkg = JSON.parse(await readFile(packagePath, 'utf8'));
  // Select the Node default and skip React Router's automatic isbot install.
  pkg.dependencies['@react-router/node'] = '*';
  pkg.dependencies.isbot = '*';
  await writeFile(packagePath, JSON.stringify(pkg));
  // A shell past React's 12.8KB default chunk size, then a finished boundary over 500 bytes.
  await writeFile(
    join(fixture.root, 'app/routes/inline.tsx'),
    `import { Suspense } from 'react';
export default function Inline() {
  return (
    <main>
      <p>{'s'.repeat(14_000)}</p>
      <Suspense fallback={<p>Loading</p>}>
        <p id="inline">{'b'.repeat(1000)}</p>
      </Suspense>
    </main>
  );
}
`,
  );
  const routesPath = join(fixture.root, 'app/routes.ts');
  await writeFile(
    routesPath,
    (await readFile(routesPath, 'utf8')).replace(
      "index('routes/home.tsx'),",
      "index('routes/home.tsx'),\n  route('inline', 'routes/inline.tsx'),",
    ),
  );
  const server = await startServer((port) => spawnFixtureServer(fixture.root, 'dev', port), 30_000);
  onTestFinished(() => killChild(server.child));
  const response = await fetch(`${server.base}/`);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/html/);
  expect(await response.text()).toContain('React Router + Void');

  // React would otherwise outline the finished boundary and reveal it with $RC after a paint.
  const inline = await (await fetch(`${server.base}/inline`)).text();
  expect(inline).toContain(`<!--$--><p id="inline">${'b'.repeat(1000)}</p><!--/$-->`);
  expect(inline).not.toContain('<template id="B:');
  expect(inline).not.toContain('$RC(');
  expect(inline).not.toContain('Loading');
});

it('ships a minified Worker when only SSR selects esbuild', async () => {
  const fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
  onTestFinished(() => fixture.cleanup());
  const config = join(fixture.root, 'vite.config.ts');
  await writeFile(
    config,
    (await readFile(config, 'utf8')).replace(
      'defineConfig({',
      "defineConfig({ environments: { ssr: { build: { minify: 'esbuild' } } },",
    ),
  );
  await writeFile(
    join(fixture.root, 'app/routes/api-env.ts'),
    `
    class WorkerMinificationProbeError extends Error {}
    export const loader = () => { throw new WorkerMinificationProbeError('void-minification-probe'); };
  `,
  );

  await execFileAsync('vp', ['run', 'build'], {
    cwd: fixture.root,
    stdio: 'pipe',
    shell: process.platform === 'win32',
  });
  const bundleFiles: Array<string> = [];
  for await (const file of glob('.cloudflare/output/v1/workers/default/bundle/**/*.js', {
    cwd: fixture.root,
  })) {
    bundleFiles.push(file);
  }
  const bundle = (
    await Promise.all(bundleFiles.map((file) => readFile(join(fixture.root, file), 'utf8')))
  ).find((code) => code.includes('void-minification-probe'));
  expect(bundle).toBeDefined();
  expect(bundle?.includes('WorkerMinificationProbeError')).toBe(false);
});

it.each(['dev', 'preview'] as const)('runs a custom Worker entry in %s', async (script) => {
  const fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
  onTestFinished(() => fixture.cleanup());
  const config = join(fixture.root, 'void.config.ts');
  await writeFile(
    config,
    (await readFile(config, 'utf8')).replace(
      'defineConfig({',
      "defineConfig({\n  cloudflare: { main: './worker.ts' },",
    ),
  );
  await writeFile(
    join(fixture.root, 'worker.ts'),
    `import { WorkerEntrypoint } from 'cloudflare:workers';
import { createRequestHandler } from 'react-router';

const handleRequest = createRequestHandler(
  () => import('virtual:react-router/server-build'),
  import.meta.env.MODE,
);

export class Marker extends WorkerEntrypoint {
  value() {
    return 'custom Worker entry';
  }
}

export default {
  async fetch(request, _env, ctx) {
    if (new URL(request.url).pathname === '/custom-worker') {
      return new Response(await ctx.exports.Marker.value());
    }
    return handleRequest(request);
  },
};
`,
  );
  if (script === 'preview') {
    await execFileAsync('vp', ['run', 'build'], {
      cwd: fixture.root,
      stdio: 'pipe',
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
      shell: process.platform === 'win32',
    });
  }
  const server = await startServer(
    (port) =>
      spawnTestServer(
        'vp',
        [script, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
        {
          cwd: fixture.root,
          env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
        },
      ),
    30_000,
  );
  onTestFinished(() => killChild(server.child));
  const response = await fetch(`${server.base}/custom-worker`);
  expect(response.status, server.output().slice(-4000)).toBe(200);
  expect(await response.text()).toBe('custom Worker entry');
  const home = await fetch(`${server.base}/`);
  expect(home.status).toBe(200);
  expect(await home.text()).toContain('React Router + Void');
});

// React Router owns its request handler; void/db must still reach MySQL from a loader.
describe('playground/react-router with MySQL', () => {
  const USERS = [
    { id: 1, name: 'Ada', email: 'ada@example.com' },
    { id: 2, name: 'Linus', email: 'linus@example.com' },
  ];
  let mysqlServer: FakeMySqlServer;
  let playground: IsolatedPlayground;
  let child: ReturnType<typeof spawn> | undefined;

  beforeAll(async () => {
    mysqlServer = await startFakeMySqlServer(USERS);
    playground = await createIsolatedPlayground(ROOT, PLAYGROUND);
    const root = playground.root;
    const configPath = join(root, 'void.config.ts');
    await writeFile(
      configPath,
      (await readFile(configPath, 'utf8')).replace(
        'defineConfig({',
        "defineConfig({\n  database: 'mysql',",
      ),
    );
    await rm(join(root, 'db/migrations'), { recursive: true, force: true });
    await rm(join(root, 'crons'), { recursive: true, force: true });
    // The import the jobs guide shows. The package entry is Void's Vite plugin, which workerd
    // cannot load.
    await mkdir(join(root, 'crons'));
    await writeFile(
      join(root, 'crons/tick.ts'),
      `import { defineScheduled } from 'void';

export const cron = '*/5 * * * *';

export default defineScheduled(async () => {});
`,
    );
    await writeFile(
      join(root, 'db/schema.ts'),
      `import { int, mysqlTable, varchar } from 'void/schema-mysql';

export const users = mysqlTable('users', {
  id: int('id').primaryKey().autoincrement(),
  name: varchar('name', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }).notNull(),
});
`,
    );
    await writeFile(
      join(root, 'app/routes/api.users.ts'),
      `import { users } from '@schema';
import { db } from 'void/db';

export async function loader() {
  return Response.json(await db.select().from(users));
}
`,
    );
    await writeFile(
      join(root, 'app/routes/api.user-count.ts'),
      `import { users } from '@schema';
import { db } from 'void/db';

// Built when the module loads, run by every request.
const allUsers = db.select().from(users);

export async function loader() {
  return Response.json((await allUsers).length);
}
`,
    );
    const routesPath = join(root, 'app/routes.ts');
    await writeFile(
      routesPath,
      (await readFile(routesPath, 'utf8')).replace(
        "route('smoke', 'routes/smoke.tsx'),",
        "route('smoke', 'routes/smoke.tsx'),\n  route('api/users', 'routes/api.users.ts'),\n  route('api/user-count', 'routes/api.user-count.ts'),",
      ),
    );
    await writeFile(
      join(root, '.env'),
      `DATABASE_URL=mysql://void@127.0.0.1:${mysqlServer.port}/app\n`,
    );
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await mysqlServer?.close();
    await playground?.cleanup();
  });

  function start(script: 'dev' | 'preview'): Promise<StartedServer> {
    return startServer((port) => {
      child = spawnTestServer(
        'vp',
        [script, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
        {
          cwd: playground.root,
          env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
        },
      );
      return child;
    }, 30_000);
  }

  async function expectUsers({ base, output }: StartedServer): Promise<void> {
    const response = await fetch(`${base}/api/users`);
    const result = { status: response.status, body: await response.text() };
    expect(result, output().slice(-4000)).toEqual({ status: 200, body: JSON.stringify(USERS) });
    // Each request runs the module-level query on its own connection.
    for (const _request of [1, 2]) {
      const count = await fetch(`${base}/api/user-count`);
      expect({ status: count.status, body: await count.text() }, output().slice(-4000)).toEqual({
        status: 200,
        body: String(USERS.length),
      });
    }
  }

  it('queries MySQL through void/db and runs a cron in dev', async () => {
    const server = await start('dev');
    try {
      await expectUsers(server);
      const token = (
        await readFile(join(playground.root, '.void/dev-trigger-token'), 'utf8')
      ).trim();
      const response = await fetch(`${server.base}/__void/scheduled`, {
        method: 'POST',
        headers: { 'x-void-dev-trigger': token },
        body: JSON.stringify({ cron: '*/5 * * * *', scheduledTime: Date.now() }),
      });
      const result = { status: response.status, body: await response.text() };
      expect(result, server.output().slice(-4000)).toEqual({ status: 200, body: '{"ok":true}' });
    } finally {
      await killChild(server.child);
      child = undefined;
    }
  });

  it('generates route types from scratch and queries MySQL in the built Worker', async () => {
    // The preceding dev test writes both directories, but CI builds from a clean checkout.
    await Promise.all(
      ['.react-router', '.void'].map(async (directory) => {
        await rm(join(playground.root, directory), { recursive: true, force: true });
      }),
    );
    await execFileAsync('vp', ['run', 'build'], {
      cwd: playground.root,
      stdio: 'pipe',
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
      shell: process.platform === 'win32',
    });
    expect(await pathExists(join(playground.root, '.void/tsconfig.json'))).toBe(true);
    await Promise.all(
      ['smoke', 'users'].map(async (route) => {
        expect(
          await pathExists(
            join(playground.root, '.react-router/types/app/routes/+types', `${route}.ts`),
          ),
          `The build should generate ${route} route types`,
        ).toBe(true);
      }),
    );
    const server = await start('preview');
    try {
      await expectUsers(server);
    } finally {
      await killChild(server.child);
      child = undefined;
    }
  });
});
