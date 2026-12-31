/**
 * `beginRequest()`, `waitUntil()` and `env` in Workers whose entry the app wrote. Each Worker decides
 * from its own flags and compatibility date whether it can run requests, however it gets the helpers.
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  linkFixtureDependencies,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const packageDir = join(import.meta.dirname, '../..');

type WorkerCase = {
  name: string;
  /**
   * Where the Worker imports the helpers from. `books` is a package that bundles them, and
   * `journal` one that only loads its bundle once a helper is called.
   */
  from: 'void' | 'void/handler' | 'books' | 'journal';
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

/** Installs a package that bundles its own copy of the helpers. */
async function installHelpers(root: string, name: string): Promise<void> {
  await bundleVoid(HELPERS, join(root, 'node_modules', name, 'index.js'), 'esm');
  await writeFile(
    join(root, 'node_modules', name, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', type: 'module', exports: './index.js' }),
  );
}

const HELPERS = "export { beginRequest, requestLocal, waitUntil } from 'void/handler';";

async function bundleVoid(contents: string, outfile: string, format: 'cjs' | 'esm'): Promise<void> {
  await build({
    stdin: { contents, resolveDir: packageDir },
    bundle: true,
    format,
    platform: 'neutral',
    external: ['cloudflare:*', 'node:*'],
    outfile,
  });
}

/** Installs a CommonJS package that loads its copy of Void with `require('./void.js')` in each call. */
async function installLazyPackage(
  root: string,
  name: string,
  contents: string,
  api: string,
): Promise<void> {
  await bundleVoid(contents, join(root, 'node_modules', name, 'void.js'), 'cjs');
  await writeFile(
    join(root, 'node_modules', name, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', type: 'commonjs', main: './index.js' }),
  );
  await writeFile(join(root, 'node_modules', name, 'index.js'), api);
}

const LAZY_HELPERS = `exports.beginRequest = (fn) => require('./void.js').beginRequest(fn);
exports.waitUntil = (work) => require('./void.js').waitUntil(work);
exports.requestLocal = (init) => {
  let local;
  return { get: () => (local ??= require('./void.js').requestLocal(init)).get() };
};
`;

/** Puts Void in `node_modules` as a folder, as npm installs it, instead of a link out of the app. */
async function copyVoid(root: string): Promise<void> {
  const directory = join(root, 'node_modules/void');
  await rm(directory, { recursive: true, force: true });
  await mkdir(join(directory, 'node_modules'), { recursive: true });
  await Promise.all([
    cp(join(packageDir, 'dist'), join(directory, 'dist'), { recursive: true }),
    cp(join(packageDir, 'package.json'), join(directory, 'package.json')),
    linkFixtureDependencies(join(packageDir, 'node_modules'), join(directory, 'node_modules'), []),
  ]);
}

async function createApp(
  files: Record<string, string>,
  prepare?: (root: string) => Promise<void>,
): Promise<string> {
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
  await Promise.all([
    installHelpers(root, 'books'),
    installHelpers(root, 'notes'),
    installLazyPackage(root, 'journal', HELPERS, LAZY_HELPERS),
  ]);
  await prepare?.(root);
  await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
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
  { name: 'plainlazy', from: 'journal', begins: false },
  { name: 'alslazy', from: 'journal', flags: ['nodejs_als'], begins: true },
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
      title: 'a main Worker whose dependency loads them on the first call',
      main: { name: 'main', from: 'journal', begins: false },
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

  // In dev, this copy's own import of `cloudflare:workers` is still running when the handler calls it.
  it('keep work right after an import() of a file with its own copy', async () => {
    const lazy: WorkerCase = { name: 'lazy', from: 'void', begins: false };
    const root = await createApp({
      'workers/late.ts': `import { waitUntil } from 'notes';
export const keep = (work) => waitUntil(work());`,
      'workers/lazy.ts': `${workerSource(lazy).replace('export default {', 'const handler = {')}
const fetchRoom = handler.fetch;
export default {
  async fetch(request, env) {
    if (!request.url.endsWith('/late')) return fetchRoom(request, env);
    const { keep } = await import('./late.ts');
    const room = env.ROOM.get(env.ROOM.idFromName('a'));
    keep(() => scheduler.wait(50).then(() => room.store('kept late')));
    return Response.json(null);
  },
};`.replace(
        '  kept() {',
        "  store(work) { return this.ctx.storage.put('work', work); }\n  kept() {",
      ),
      'void.config.ts': `export default ${JSON.stringify({ cloudflare: workerConfig(lazy) })};`,
      'vite.config.ts': viteConfig([]),
    });
    for (const mode of ['dev', 'preview']) {
      const { base, child } = await startServer(
        (port) => spawnFixtureServer(root, mode, port),
        30_000,
      );
      onTestFinished(() => killChild(child));
      const response = await fetch(`${base}/lazy/late`);
      expect(response.status, `${mode}: ${await response.text()}`).toBe(200);
      await vi.waitFor(async () => {
        const kept = await fetch(`${base}/lazy/kept`);
        expect(await kept.json(), mode).toBe('kept late');
      }, 5000);
    }
  }, 60_000);

  // The Workers of the other tests call a helper first, so these two only read `env`.
  it('read env from a dependency that loads it on the first read', async () => {
    const flags = ['nodejs_compat'];
    const inFetch: WorkerCase = { name: 'infetch', from: 'void', flags, begins: true };
    const inObject: WorkerCase = { name: 'inobject', from: 'void', flags, begins: true };
    const withGreeting = (worker: WorkerCase) => ({
      ...workerConfig(worker),
      vars: { GREETING: `hello from ${worker.name}` },
    });
    const root = await createApp(
      {
        'workers/infetch.ts': `import { DurableObject } from 'cloudflare:workers';
import { readGreeting } from 'settings';
export class Room extends DurableObject {}
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/inobject') return env.inobject.fetch(request);
    return new Response(pathname === '/infetch' ? readGreeting() : 'ready');
  },
};`,
        'workers/inobject.ts': `import { DurableObject } from 'cloudflare:workers';
import { readGreeting } from 'settings';
export class Room extends DurableObject {
  read() { return readGreeting(); }
}
export default {
  async fetch(request, env) {
    return new Response(await env.ROOM.get(env.ROOM.idFromName('a')).read());
  },
};`,
        'void.config.ts': `export default ${JSON.stringify({
          cloudflare: { ...withGreeting(inFetch), services: services([inObject]) },
        })};`,
        'vite.config.ts': `import { voidPlugin } from 'void';
export default { plugins: [voidPlugin({ auxiliaryWorkers: ${JSON.stringify([
          { config: withGreeting(inObject) },
        ])} })] };`,
      },
      async (directory) =>
        await installLazyPackage(
          directory,
          'settings',
          "export { env } from 'void/env';",
          "exports.readGreeting = () => require('./void.js').env.GREETING;\n",
        ),
    );
    for (const mode of ['dev', 'preview']) {
      const { base, child } = await startServer(
        (port) => spawnFixtureServer(root, mode, port),
        30_000,
      );
      onTestFinished(() => killChild(child));
      for (const { name } of [inFetch, inObject]) {
        const response = await fetch(`${base}/${name}`);
        expect(await response.text(), mode).toBe(`hello from ${name}`);
      }
    }
  }, 60_000);

  it("work with a module rule that matches Void's own files", async () => {
    const ruled: WorkerCase = {
      name: 'ruled',
      from: 'void',
      flags: ['nodejs_als'],
      begins: true,
    };
    const root = await createApp(
      {
        'workers/ruled.ts': `import page from './page.mjs';
${workerSource(ruled).replace("() => 'a request local'", '() => page')}`,
        'workers/page.mjs': 'a request local',
        'void.config.ts': `export default ${JSON.stringify({
          cloudflare: { ...workerConfig(ruled), rules: [{ type: 'Text', globs: ['**/*.mjs'] }] },
        })};`,
        'vite.config.ts': viteConfig([]),
      },
      copyVoid,
    );
    await expectHelpersToWork(root, [ruled]);
  }, 60_000);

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
