/**
 * `beginRequest()` and `waitUntil()` in Workers whose entry the app wrote. Each Worker decides from
 * its own flags and compatibility date whether it can run requests, however it gets the helpers.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const packageDir = join(import.meta.dirname, '../..');

type WorkerCase = {
  name: string;
  /** Where the Worker imports the helpers from. `books` is a package that bundles them. */
  from: 'void' | 'void/handler' | 'books';
  flags?: Array<string>;
  date?: string;
  /** Whether it has `AsyncLocalStorage`, which a request needs. */
  begins: boolean;
};

const durableObject = {
  durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room' }] },
  migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }],
};

const workerConfig = ({ name, flags = [], date = '2026-02-24' }: WorkerCase) => ({
  name,
  main: `workers/${name}.ts`,
  compatibility_date: date,
  compatibility_flags: flags,
  ...durableObject,
});

/** Runs a call in the Durable Object of the Worker that the path names, `/<worker>/<method>`. */
const workerSource = ({ name, from }: WorkerCase) => `
import { DurableObject } from 'cloudflare:workers';
import { beginRequest, requestLocal, waitUntil } from '${from}';
const greeting = requestLocal(() => 'a request local');
export class Room extends DurableObject {
  begin() {
    try { return beginRequest(() => greeting.get()); } catch (error) { return error.message; }
  }
  keep() { waitUntil(scheduler.wait(20).then(() => this.ctx.storage.put('work', 'kept'))); }
  kept() { return this.ctx.storage.get('work'); }
}
export default {
  async fetch(request, env) {
    const [, worker, method] = new URL(request.url).pathname.split('/');
    if (worker !== '${name}') return env[worker].fetch(request);
    const room = env.ROOM.get(env.ROOM.idFromName('a'));
    return Response.json((await room[method]()) ?? null);
  },
};`;

async function createApp(files: Record<string, string>): Promise<string> {
  const fixture = await createIsolatedPlayground(
    join(import.meta.dirname, '../../../..'),
    'playground/websockets',
  );
  onTestFinished(() => fixture.cleanup());
  const { root } = fixture;
  await Promise.all(
    ['routes', 'pages', 'middleware', 'void.lock.json', 'tsconfig.json'].map((name) =>
      rm(join(root, name), { recursive: true, force: true }),
    ),
  );
  await build({
    stdin: {
      contents: "export { beginRequest, requestLocal, waitUntil } from 'void/handler';",
      resolveDir: packageDir,
    },
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    external: ['cloudflare:*'],
    outfile: join(root, 'node_modules/books/index.js'),
  });
  const packageJson = { name: 'books', version: '1.0.0', type: 'module', exports: './index.js' };
  await Promise.all(
    Object.entries({
      'node_modules/books/package.json': JSON.stringify(packageJson),
      ...files,
    }).map(async ([name, source]) => {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }),
  );
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  return root;
}

const viteConfig = (auxiliary: Array<WorkerCase>) =>
  `import { voidPlugin } from 'void';
export default { plugins: [voidPlugin({ auxiliaryWorkers: ${JSON.stringify(
    auxiliary.map((worker) => ({ config: workerConfig(worker) })),
  )} })] };`;

const sources = (workers: Array<WorkerCase>) =>
  Object.fromEntries(
    workers.map((worker) => [`workers/${worker.name}.ts`, workerSource(worker)] as const),
  );

const services = (workers: Array<WorkerCase>) =>
  workers.map(({ name }) => ({ binding: name, service: name }));

async function expectHelpersToWork(root: string, workers: Array<WorkerCase>): Promise<void> {
  for (const mode of ['dev', 'preview']) {
    const { base, child } = await startServer(
      (port) => spawnFixtureServer(root, mode, port),
      30_000,
    );
    onTestFinished(() => killChild(child));
    for (const { name, begins } of workers) {
      const call = async (method: string) => {
        const response = await fetch(`${base}/${name}/${method}`);
        const body = await response.text();
        expect(response.status, `${mode} ${name}: ${body}`).toBe(200);
        return JSON.parse(body) as unknown;
      };
      // First, so that `waitUntil()` has to be ready for the first request.
      await call('keep');
      expect(await call('begin'), `${mode} ${name}`).toEqual(
        begins ? 'a request local' : expect.stringContaining("needs Void's server runtime"),
      );
      await vi.waitFor(
        async () => expect(await call('kept'), `${mode} ${name}`).toBe('kept'),
        5000,
      );
    }
  }
}

const auxiliaryWorkers: Array<WorkerCase> = [
  { name: 'plain', from: 'void/handler', begins: false },
  { name: 'plainbundled', from: 'books', begins: false },
  { name: 'als', from: 'void', flags: ['nodejs_als'], begins: true },
  { name: 'alsbundled', from: 'books', flags: ['nodejs_als'], begins: true },
  { name: 'compat', from: 'books', flags: ['nodejs_compat'], begins: true },
  // Cloudflare turns `nodejs_compat` on by itself from 2026-08-04.
  { name: 'dated', from: 'books', date: '2026-08-04', begins: true },
  {
    name: 'without',
    from: 'void',
    flags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
    date: '2026-08-04',
    begins: false,
  },
];

describe('the helpers of void', () => {
  it.each<{ title: string; main: WorkerCase; own?: Array<string> }>([
    {
      title: 'a main Worker with flags in both configs',
      main: { name: 'main', from: 'void', flags: ['nodejs_als'], begins: true },
      own: ['no_global_navigator'],
    },
    {
      title: 'a main Worker that gets them from a dependency',
      main: { name: 'main', from: 'books', flags: ['nodejs_als'], begins: true },
    },
    {
      title: 'a main Worker without AsyncLocalStorage',
      main: { name: 'main', from: 'void', begins: false },
    },
  ])(
    'work in $title and in the Workers beside it',
    async ({ main, own }) => {
      const root = await createApp({
        ...sources([main, ...auxiliaryWorkers]),
        'void.config.ts': `export default ${JSON.stringify({
          cloudflare: { ...workerConfig(main), services: services(auxiliaryWorkers) },
          ...(own && { worker: { compatibility_flags: own } }),
        })};`,
        'vite.config.ts': viteConfig(auxiliaryWorkers),
      });
      await expectHelpersToWork(root, [main, ...auxiliaryWorkers]);
    },
    120_000,
  );

  it('work in the Workers beside an app with routes', async () => {
    const root = await createApp({
      ...sources(auxiliaryWorkers),
      'routes/[worker]/[method].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.env[c.req.param('worker')].fetch(c.req.raw));`,
      'void.config.ts': `export default ${JSON.stringify({
        cloudflare: { name: 'app', services: services(auxiliaryWorkers) },
      })};`,
      'vite.config.ts': viteConfig(auxiliaryWorkers),
    });
    await expectHelpersToWork(root, auxiliaryWorkers);
  }, 120_000);

  it('leave node:async_hooks out of a Worker that cannot load it', async () => {
    const plain: WorkerCase = { name: 'plain', from: 'void', begins: false };
    const root = await createApp({
      ...sources([plain]),
      'void.config.ts': `export default ${JSON.stringify({ cloudflare: workerConfig(plain) })};`,
      'vite.config.ts': viteConfig([]),
    });
    const { main } = JSON.parse(await readFile(join(root, 'dist/ssr/wrangler.json'), 'utf8')) as {
      main: string;
    };
    expect(await readFile(join(root, 'dist/ssr', main), 'utf8')).not.toContain('async_hooks');
  }, 60_000);
});
