import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground, killChild } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import {
  appWorkerd,
  build,
  eventually,
  json,
  readJson,
  sha256,
  startWorkerd,
  stopWorkerd,
  workerdConfig,
  write,
} from '../helpers/workerd-server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

describe('playground/workerd-app build', () => {
  let playground: IsolatedPlayground;
  let output: string;
  let running: StartedServer['child'] | undefined;

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    output = join(playground.root, '.void/workerd');
    const built = await build(playground.root);
    expect(built.status, built.output).toBe(0);
  });

  afterAll(async () => {
    // Also after a failed test, so no workerd outlives the run.
    if (running) {
      await killChild(running);
    }
    await playground?.cleanup();
  });

  it('writes the config, the Worker modules and the assets to .void/workerd/', async () => {
    expect((await readdir(output)).sort()).toEqual(['assets', 'worker', 'wrangler.json']);
    await Promise.all(
      ['assets', 'worker', 'wrangler.json'].map(async (entry) => {
        expect((await lstat(join(output, entry))).isSymbolicLink(), entry).toBe(false);
      }),
    );

    const config = await readJson(join(output, 'wrangler.json'));
    expect(config).not.toHaveProperty('rules');
    expect(config).toMatchObject({
      // workerd keeps data under these four: they do not follow the app's Cloudflare config.
      name: 'app',
      kv_namespaces: [{ binding: 'KV', id: 'KV' }],
      r2_buckets: [{ binding: 'STORAGE', bucket_name: 'STORAGE' }],
      workflows: [
        { name: 'WORKFLOW_GREET', binding: 'WORKFLOW_GREET', class_name: 'GreetWorkflow' },
      ],
      triggers: { crons: ['* * * * *'] },
      queues: {
        producers: [{ queue: 'jobs', binding: 'QUEUE_JOBS' }],
        consumers: [{ queue: 'jobs', max_batch_timeout: 1 }],
      },
      main: 'worker/index.js',
      no_bundle: true,
      compatibility_date: '2026-03-24',
      assets: { binding: 'ASSETS', directory: 'assets' },
      durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'CounterDurableObject' }] },
      migrations: [
        { tag: 'void-durable-counter-v1', new_sqlite_classes: ['CounterDurableObject'] },
      ],
    });
    // workerd refuses a field it does not know, so the config has these fields and no other.
    expect(Object.keys(config)).toEqual([
      'name',
      'main',
      'compatibility_date',
      'compatibility_flags',
      'no_bundle',
      'assets',
      'durable_objects',
      'migrations',
      'kv_namespaces',
      'r2_buckets',
      'triggers',
      'queues',
      'workflows',
    ]);

    // workerd loads every module file below the directory of `main` into the Worker.
    expect(await pathExists(join(output, 'worker/index.js'))).toBe(true);
    expect(await pathExists(join(output, 'worker/wrangler.json'))).toBe(false);
    expect(await pathExists(join(output, 'worker/.vite'))).toBe(false);
    // Nor a source map, which workerd does not read and which can hold the source of the app.
    expect(
      (await readdir(join(output, 'worker'), { recursive: true, encoding: 'utf8' })).filter(
        (name) => name.endsWith('.map'),
      ),
    ).toEqual([]);
    expect(await pathExists(join(output, 'worker/hello.txt'))).toBe(false);
    expect(await pathExists(join(output, 'assets/hello.txt'))).toBe(true);
    expect(await readFile(join(output, 'assets/_headers'), 'utf8')).toContain(
      'Cache-Control: public, max-age=31536000, immutable',
    );
  });

  it('compiles the Worker to take the scheme of a request from X-Forwarded-Proto', async () => {
    // The parity test sends the header to a build. This reads what the build compiled.
    expect(await readFile(join(playground.root, '.void/entry.ts'), 'utf8')).toContain(
      'forwardedProto: true',
    );
  });

  it('leaves the regular build output as it is', async () => {
    const built = await readJson(join(playground.root, 'dist/ssr/wrangler.json'));
    expect(built.rules).toEqual([{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }]);
    expect(built).toMatchObject({
      main: 'index.js',
      assets: { directory: '../client' },
      kv_namespaces: [{ binding: 'KV', id: 'local' }],
      r2_buckets: [{ binding: 'STORAGE', bucket_name: 'default' }],
    });
    // The name of the package, as a Worker on Cloudflare may be called. Its Workflows have it
    // in their names.
    expect(built.name).toMatch(/^playground-workerd-app-/);
    expect(built.workflows).toMatchObject([{ name: `${String(built.name)}_greet` }]);
    expect(await readFile(join(output, 'worker/index.js'))).toEqual(
      await readFile(join(playground.root, 'dist/ssr/index.js')),
    );
    // The source maps of the Worker stay here. The copy for workerd has none.
    expect(await pathExists(join(playground.root, 'dist/ssr/index.js.map'))).toBe(true);
    expect((await readdir(join(output, 'assets'))).sort()).toEqual(
      (await readdir(join(playground.root, 'dist/client'))).sort(),
    );
  });

  // Run on Linux and macOS only: Windows has no SIGTERM, which is how workerd is asked to stop.
  describe.skipIf(process.platform === 'win32')('served by standalone workerd', () => {
    let base: string;

    /** The command of the docs, on a free port. State stays where workerd puts it by default. */
    async function start(): Promise<void> {
      const server = await startWorkerd(playground.root);
      running = server.child;
      base = server.base;
    }

    async function stop(): Promise<number | null> {
      if (!running) {
        throw new Error('workerd is not running.');
      }
      const child = running;
      running = undefined;
      return stopWorkerd(child);
    }

    beforeAll(start);

    it('uses the workerd that Miniflare depends on, so an install has one binary', async () => {
      const voidRequire = createRequire(join(ROOT, 'packages/void/package.json'));
      const miniflare = (await readJson(voidRequire.resolve('miniflare/package.json'))) as {
        dependencies: Record<string, string>;
      };
      // When this fails after a Miniflare update, set `workerd` in the pnpm catalog to its version.
      expect(appWorkerd(playground.root).version).toBe(miniflare.dependencies.workerd);
    });

    it('serves API routes', async () => {
      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      expect(health.headers.get('content-type')).toContain('application/json');
      expect(await health.json()).toEqual({ status: 'ok', app: 'workerd-app' });

      const echo = await fetch(`${base}/api/echo/alice?q=1`);
      expect(echo.status).toBe(200);
      expect(await echo.json()).toEqual({ name: 'alice', query: '1' });

      const missing = await fetch(`${base}/api/does-not-exist`);
      expect(missing.status).toBe(404);
      await missing.text();
    });

    it('serves the server-rendered page', async () => {
      const response = await fetch(`${base}/`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      const html = await response.text();
      expect(html).toContain('<title>Void on workerd</title>');
      expect(html).toContain('<h1 id="ssr-title">Void on workerd</h1>');
      // React inserts <!-- --> comment nodes between text siblings
      expect(html).toContain('<p id="ssr-answer">loader-answer:<!-- -->42</p>');
    });

    it('serves static files', async () => {
      for (const [path, type] of [
        ['/hello.txt', 'text/plain'],
        ['/app.css', 'text/css'],
      ]) {
        const response = await fetch(`${base}${path}`);
        expect(response.status, path).toBe(200);
        expect(response.headers.get('content-type'), path).toContain(type);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(
          new Uint8Array(await readFile(join(playground.root, 'public', path))),
        );
      }
    });

    it('serves fingerprinted assets with an immutable cache policy', async () => {
      const script = (await readdir(join(output, 'assets/assets'))).find((file) =>
        /^pages-client-.+\.js$/.test(file),
      );
      expect(script).toBeDefined();
      const response = await fetch(`${base}/assets/${script}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('javascript');
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(sha256(new Uint8Array(await response.arrayBuffer()))).toBe(
        sha256(await readFile(join(output, 'assets/assets', script!))),
      );
    });

    it('counts in a Durable Object per name', async () => {
      const post = async (name: string) =>
        (await fetch(`${base}/api/counter/${name}`, { method: 'POST' })).json();
      expect(await post('counter-a')).toEqual({ name: 'counter-a', count: 1 });
      expect(await post('counter-a')).toEqual({ name: 'counter-a', count: 2 });
      expect(await post('counter-b')).toEqual({ name: 'counter-b', count: 1 });
      const read = await fetch(`${base}/api/counter/counter-a`);
      expect(await read.json()).toEqual({ name: 'counter-a', count: 2 });
    });

    it('writes and reads KV', async () => {
      const missing = await fetch(`${base}/api/kv/alpha`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ key: 'alpha', found: false });

      const value = { text: 'hello', n: 1 };
      const put = await fetch(`${base}/api/kv/alpha`, { method: 'PUT', ...json(value) });
      expect(await put.json()).toEqual({ key: 'alpha', stored: true });
      const read = await fetch(`${base}/api/kv/alpha`);
      expect(await read.json()).toEqual({ key: 'alpha', found: true, value });
      const list = await fetch(`${base}/api/kv`);
      expect(await list.json()).toMatchObject({ keys: expect.arrayContaining(['alpha']) });

      // Input validation runs in the Worker as it does on Cloudflare.
      const invalid = await fetch(`${base}/api/kv/alpha`, { method: 'PUT', ...json({ n: 1 }) });
      expect(invalid.status).toBe(400);
      await invalid.text();
    });

    it('writes and reads R2 objects', async () => {
      // Larger than one chunk, and not text.
      const bytes = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 31 + 7) % 251);
      const put = await fetch(`${base}/api/files/a.bin`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes,
      });
      const md5 = createHash('md5').update(bytes).digest('hex');
      expect(await put.json()).toEqual({ key: 'a.bin', size: bytes.length, etag: md5 });

      const read = await fetch(`${base}/api/files/a.bin`);
      expect(read.status).toBe(200);
      expect(read.headers.get('content-type')).toBe('application/octet-stream');
      expect(read.headers.get('etag')).toBe(`"${md5}"`);
      expect(read.headers.get('x-stored-by')).toBe('workerd-app');
      expect(sha256(new Uint8Array(await read.arrayBuffer()))).toBe(sha256(bytes));

      const list = await fetch(`${base}/api/files`);
      expect(await list.json()).toMatchObject({
        objects: expect.arrayContaining([{ key: 'a.bin', size: bytes.length }]),
      });
    });

    it('keeps its data when it stops, the app is rebuilt, and it starts again', async () => {
      const note = { text: 'kept across a rebuild', n: 7 };
      const count = async (method: 'GET' | 'POST') =>
        (await fetch(`${base}/api/counter/kept`, { method })).json();
      expect(await count('POST')).toEqual({ name: 'kept', count: 1 });
      expect(await count('POST')).toEqual({ name: 'kept', count: 2 });
      await (await fetch(`${base}/api/kv/kept`, { method: 'PUT', ...json(note) })).text();
      await (
        await fetch(`${base}/api/files/kept.txt`, {
          method: 'PUT',
          headers: { 'content-type': 'text/plain' },
          body: 'kept object',
        })
      ).text();
      // An instance of a Workflow that sleeps until long after this test.
      const created = await fetch(`${base}/api/greetings`, {
        method: 'POST',
        ...json({ name: 'kept', seconds: 3600 }),
      });
      const { id } = await created.json<{ id: string }>();
      const greeting = async () => {
        const response = await fetch(`${base}/api/greetings/${id}`);
        return { status: response.status, body: await response.json<{ status?: string }>() };
      };
      const sleeping = { status: 200, body: { id, status: 'waiting', output: null } };
      // The instance sleeps once it has run its first step.
      expect(await eventually(greeting, ({ body }) => body.status === 'waiting', 5000)).toEqual(
        sleeping,
      );

      expect(await stop()).toBe(0);
      // workerd keeps its state next to the config it was given.
      const state = join(output, '.cloudflare/state/workerd/v1');
      const stored = (await readdir(state)).sort();
      expect(stored).toEqual(
        expect.arrayContaining(['kv', 'r2', 'app-CounterDurableObject', 'workflows']),
      );

      // The app gets a name and resources on Cloudflare, as when it is also deployed there.
      // workerd keeps data under the name of a Worker, the id of a KV namespace, the name of a
      // bucket and the name of a Workflow, which a build starts with the name of the Worker. So
      // data that followed these would be gone after this build.
      const cloudflare = {
        name: 'workerd-app-on-cloudflare',
        kv_namespaces: [{ binding: 'KV', id: '0f2ac74b498b48028cb68387c421e279' }],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'workerd-app-files' }],
      };
      await write(
        playground.root,
        'void.config.ts',
        workerdConfig(`cloudflare: ${JSON.stringify(cloudflare)},`),
      );
      const before = await readJson(join(output, 'wrangler.json'));
      const rebuilt = await build(playground.root);
      expect(rebuilt.status, rebuilt.output).toBe(0);
      expect(await readJson(join(playground.root, 'dist/ssr/wrangler.json'))).toMatchObject({
        ...cloudflare,
        workflows: [{ name: 'workerd-app-on-cloudflare_greet', binding: 'WORKFLOW_GREET' }],
      });
      const after = await readJson(join(output, 'wrangler.json'));
      for (const field of ['name', 'kv_namespaces', 'r2_buckets', 'workflows']) {
        expect(after[field], field).toEqual(before[field]);
      }
      expect((await readdir(state)).sort()).toEqual(stored);
      expect((await readdir(output)).sort()).toEqual([
        '.cloudflare',
        'assets',
        'worker',
        'wrangler.json',
      ]);

      await start();
      expect(await count('GET')).toEqual({ name: 'kept', count: 2 });
      expect(await count('POST')).toEqual({ name: 'kept', count: 3 });
      const read = await fetch(`${base}/api/kv/kept`);
      expect(await read.json()).toEqual({ key: 'kept', found: true, value: note });
      const object = await fetch(`${base}/api/files/kept.txt`);
      expect(object.status).toBe(200);
      expect(await object.text()).toBe('kept object');
      // workerd does not find an instance of a Workflow that has got another name.
      expect(await greeting()).toEqual(sleeping);

      expect(await stop()).toBe(0);
    });
  });
});

// Run on Linux and macOS only, as the other tests that serve the build with workerd itself.
describe.skipIf(process.platform === 'win32')(
  'target workerd behind a proxy that serves HTTPS',
  () => {
    let playground: IsolatedPlayground | undefined;
    let running: StartedServer['child'] | undefined;

    afterAll(async () => {
      if (running) {
        await killChild(running);
      }
      await playground?.cleanup();
    });

    /** A GET with exactly these headers, Host included, as a proxy in front of workerd sends it. */
    function get(
      port: number,
      path: string,
      headers: Record<string, string>,
    ): Promise<{ status: number; location: string | undefined; body: string }> {
      return new Promise((resolve, reject) => {
        const outgoing = request(
          { host: '127.0.0.1', port, path, setHost: false, headers },
          (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk: string) => {
              body += chunk;
            });
            response.on('end', () =>
              resolve({
                status: response.statusCode ?? 0,
                location: response.headers.location,
                body,
              }),
            );
            response.on('error', reject);
          },
        );
        outgoing.on('error', reject);
        outgoing.end();
      });
    }

    it('redirects to HTTPS only the requests that the proxy got over HTTP', async () => {
      playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
      await write(
        playground.root,
        'void.config.ts',
        workerdConfig('routing: { alwaysUseHttps: true },'),
      );
      const built = await build(playground.root);
      expect(built.status, built.output).toBe(0);
      const server = await startWorkerd(playground.root);
      running = server.child;

      // workerd gets plain HTTP from the proxy, with the host that the client asked for and, in
      // X-Forwarded-Proto, the scheme that the client used.
      const ask = (proto?: string) =>
        get(server.port, '/api/health?x=1', {
          host: 'app.test',
          ...(proto === undefined ? {} : { 'x-forwarded-proto': proto }),
        });
      // Over HTTPS: served. A redirect here would lead the client back to this request.
      expect(await ask('https')).toMatchObject({
        status: 200,
        body: JSON.stringify({ status: 'ok', app: 'workerd-app' }),
      });
      // Over HTTP, or from a client that names no scheme: sent to HTTPS.
      for (const proto of ['http', undefined]) {
        expect(await ask(proto), String(proto)).toMatchObject({
          status: 308,
          location: 'https://app.test/api/health?x=1',
        });
      }
    });
  },
);

// `plugin-workerd-target.test.ts` checks the message of every feature. These builds show that a
// real build stops for a fact of the app, for a field or a resource of its Worker config, and
// for a framework that brings its own Cloudflare adapter.
describe('target workerd with a feature it does not support', () => {
  const playgrounds: Array<IsolatedPlayground> = [];

  afterAll(async () => {
    await Promise.all(playgrounds.map((playground) => playground.cleanup()));
  });

  it.each<[string, string, (root: string) => Promise<void>, string]>([
    [
      'a database',
      'playground/workerd-app',
      async (root) => {
        await write(
          root,
          'db/schema.ts',
          "import { integer, sqliteTable, text } from 'void/schema-d1';\n\nexport const notes = sqliteTable('notes', {\n  id: integer('id').primaryKey({ autoIncrement: true }),\n  body: text('body').notNull(),\n});\n",
        );
        await write(
          root,
          'routes/api/notes.ts',
          "import { notes } from '@schema';\nimport { defineHandler } from 'void';\nimport { db } from 'void/db';\n\nexport const GET = defineHandler(async () => db.select().from(notes));\n",
        );
      },
      `db: void/db and db/ require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'a CPU limit, which adds a config field that workerd is not given',
      'playground/workerd-app',
      (root) =>
        write(
          root,
          'void.config.ts',
          "import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  target: 'workerd',\n  worker: { compatibility_date: '2026-03-24', limits: { cpu_ms: 50 } },\n});\n",
        ),
      `workerd: the Worker config field "limits" requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      // The dev server shares the data of the two bindings. A build would give each a namespace
      // of its own, without an error.
      'bindings that share a KV namespace',
      'playground/workerd-app',
      (root) =>
        write(
          root,
          'void.config.ts',
          workerdConfig(
            "cloudflare: { kv_namespaces: [{ binding: 'KV', id: 'shared' }, { binding: 'CACHE', id: 'shared' }] },",
          ),
        ),
      `kv: target: 'workerd' cannot give the bindings "KV" and "CACHE" the one KV namespace that they share ("shared"). workerd keeps the data of each binding under the name of the binding, so each would get data of its own. Use one binding for the KV namespace.`,
    ],
    [
      // Void generates no Worker entry for it, so nothing would load the server env values.
      'a Worker entrypoint of its own and no routes',
      'playground/workerd-app',
      async (root) => {
        await Promise.all(
          ['crons', 'durable-objects', 'pages', 'queues', 'routes', 'workflows'].map((directory) =>
            rm(join(root, directory), { recursive: true }),
          ),
        );
        await write(root, 'void.config.ts', workerdConfig("cloudflare: { main: 'worker.ts' },"));
        await write(root, 'worker.ts', "export default { fetch: () => new Response('mine') };\n");
      },
      `worker: a Worker entrypoint of your own (cloudflare.main) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      // The entry would export the class without loading the server env values for it.
      'a Durable Object among its named Worker exports',
      'playground/workerd-app',
      async (root) => {
        await write(
          root,
          'void.config.ts',
          workerdConfig(
            "cloudflare: { durable_objects: { bindings: [{ name: 'CLOCK', class_name: 'Clock' }] }, migrations: [{ tag: 'v1', new_sqlite_classes: ['Clock'] }] },",
          ),
        );
        await write(
          root,
          'worker.exports.ts',
          "import { DurableObject } from 'cloudflare:workers';\n\nexport class Clock extends DurableObject {}\n",
        );
      },
      `worker: named Worker exports (worker.exports.ts) require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'a framework with its own Cloudflare adapter',
      'playground/sveltekit',
      async (root) => {
        const config = await readFile(join(root, 'void.config.ts'), 'utf8');
        expect(config).toContain('defineConfig({');
        await write(
          root,
          'void.config.ts',
          config.replace('defineConfig({', "defineConfig({\n  target: 'workerd',"),
        );
      },
      `framework: framework adapter mode (sveltekit) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
  ])('fails the build of an app with %s', async (_title, source, change, message) => {
    const playground = await createIsolatedPlayground(ROOT, source);
    playgrounds.push(playground);
    await change(playground.root);

    const built = await build(playground.root);
    expect(built.status, built.output).not.toBe(0);
    expect(built.output).toContain(message);
    // No output that looks ready to run.
    expect(await pathExists(join(playground.root, '.void/workerd'))).toBe(false);
  });
});

describe('target workerd with an output directory that its build would overwrite', () => {
  type Overwrite = {
    /** Options of the Vite config that name the output directory. */
    settings: string;
    environment: string;
    directory: string;
    /** The option below `build` that names the directory: `outDir`, unless it is given. */
    setting?: string;
    /** The link in `.void/workerd/` that leads to the directory, when it is elsewhere. */
    link?: string;
    /** Changes the app before the build, which already has the data of an earlier run. */
    prepare?: (root: string) => Promise<void>;
  };

  it.each<[string, Overwrite]>([
    // The Cloudflare build empties this directory: the data of the app would be gone.
    [
      'the output of the target itself',
      {
        settings: "environments: { void_worker: { build: { outDir: '.void/workerd' } } },",
        environment: 'void_worker',
        directory: '.void/workerd',
      },
    ],
    [
      'a directory of the client build below build.outDir',
      {
        settings: "build: { outDir: '.void/workerd' },",
        environment: 'client',
        directory: '.void/workerd/client',
      },
    ],
    // The data of the app, under a name that does not look like it. Creating a symbolic link
    // needs a privilege on Windows.
    ...(process.platform === 'win32'
      ? []
      : [
          [
            'the data of the app, which a link leads to',
            {
              settings: "environments: { client: { build: { outDir: 'alias/.cloudflare' } } },",
              environment: 'client',
              directory: 'alias/.cloudflare',
              prepare: (root: string) => symlink(join(root, '.void/workerd'), join(root, 'alias')),
            },
          ] satisfies [string, Overwrite],
        ]),
    // A link at any place can lead to another volume: with all the data that workerd reads now, with
    // that of one Durable Object class, and with the data that an earlier version left.
    ...[
      '.cloudflare',
      '.cloudflare/state/workerd/v1',
      '.cloudflare/state/workerd/v1/app-CounterDurableObject',
      '.wrangler',
      '.wrangler/state/workerd',
    ].map((link): [string, Overwrite] => [
      `the external directory where workerd keeps its data through a link at ${link}`,
      {
        settings: "environments: { client: { build: { outDir: 'state-volume' } } },",
        environment: 'client',
        directory: 'state-volume',
        link,
        async prepare(root) {
          const data = join(root, '.void/workerd', link);
          const volume = join(root, 'state-volume');
          await rename(data, volume);
          await symlink(volume, data, 'junction');
        },
      },
    ]),
    // On many volumes a name in another case names the same directory.
    [
      'the data of the app, under a name in another case',
      {
        settings: "environments: { client: { build: { outDir: '.void/WORKERD/.cloudflare' } } },",
        environment: 'client',
        directory: '.void/WORKERD/.cloudflare',
      },
    ],
    // Vite itself empties a directory that this option names, in place of `build.outDir`.
    [
      'the data of the app, named by build.rolldownOptions.output.dir',
      {
        settings:
          "environments: { client: { build: { rolldownOptions: { output: { dir: '.void/workerd/.cloudflare' } } } } },",
        environment: 'client',
        directory: '.void/workerd/.cloudflare',
        setting: 'rolldownOptions.output.dir',
      },
    ],
    // Vite writes an environment that the app builds itself to its own `build.outDir`, and
    // empties that directory first. The app builds it ahead of the Cloudflare build.
    [
      'the data of the app, named for an environment that the app builds itself',
      {
        settings:
          "environments: { extra: { build: { outDir: '.void/workerd/.cloudflare', rolldownOptions: { input: 'extra.js' } } } },\n  builder: { buildApp: async (builder) => { await builder.build(builder.environments.extra); } },",
        environment: 'extra',
        directory: '.void/workerd/.cloudflare',
        prepare: (root: string) => write(root, 'extra.js', 'export const extra = 1;\n'),
      },
    ],
  ])(
    'fails the build before it writes anything, for %s',
    async (_title, { settings, environment, directory, setting = 'outDir', link, prepare }) => {
      const playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
      try {
        // What workerd keeps of an app that ran before, what an earlier version of it kept, and
        // the build that it ran.
        const kept = [
          '.void/workerd/.cloudflare/state/workerd/v1/app-CounterDurableObject/metadata.sqlite',
          '.void/workerd/.wrangler/state/workerd/kv/data.sqlite',
          '.void/workerd/worker/index.js',
        ];
        for (const path of kept) {
          await write(playground.root, path, 'kept');
        }
        await prepare?.(playground.root);
        await write(
          playground.root,
          'vite.config.ts',
          `import { voidReact } from '@void/react/plugin';\nimport { defineConfig } from 'vite-plus';\nimport { voidPlugin } from 'void';\n\nexport default defineConfig({\n  plugins: [voidPlugin(), voidReact()],\n  ${settings}\n});\n`,
        );

        const built = await build(playground.root);
        expect(built.status, built.output).not.toBe(0);
        const place = link
          ? `.void/workerd/${link}, where workerd keeps data of the app`
          : 'the workerd build or its persistent data directory';
        expect(built.output).toContain(
          `output: The output directory of the "${environment}" environment ("${directory}") overlaps ${place}. Set another directory as build.${setting} or environments.${environment}.build.${setting} in the Vite config.`,
        );
        for (const path of kept) {
          expect(await readFile(join(playground.root, path), 'utf8'), path).toBe('kept');
        }
        // Nothing was built: the build stops while Vite resolves its config, or when the build
        // of an environment that the app builds itself starts.
        expect(await pathExists(join(playground.root, 'dist'))).toBe(false);
      } finally {
        await playground.cleanup();
      }
    },
  );
});

describe('target workerd with data of the app that a link leads to in another directory', () => {
  /** What every build empties, wherever the Vite config puts the output of its environments. */
  const replaced = ['.void/workerd/worker', '.void/workerd/assets', '.cloudflare/output'];

  /** The data of one Durable Object class, in the directory `volume` of the app at `root`. */
  async function linkData(root: string, volume: string, name: string): Promise<string> {
    const link = `.void/workerd/.cloudflare/state/workerd/v1/${name}`;
    await write(root, `${volume}/metadata.sqlite`, 'kept');
    await mkdir(dirname(join(root, link)), { recursive: true });
    await symlink(join(root, volume), join(root, link), 'junction');
    return link;
  }

  const readData = (root: string, volume: string) =>
    readFile(join(root, volume, 'metadata.sqlite'), 'utf8').catch(() => 'lost');

  it.each(replaced)('fails the build before it empties %s', async (directory) => {
    const playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    try {
      const volume = `${directory}/volume`;
      const link = await linkData(playground.root, volume, 'app-CounterDurableObject');
      const built = await build(playground.root);
      expect(built.status, built.output).not.toBe(0);
      expect(built.output).toContain(
        `output: ${link} overlaps ${directory}, which every build replaces. Keep the data of the app in a separate directory.`,
      );
      expect(await readData(playground.root, volume)).toBe('kept');
    } finally {
      await playground.cleanup();
    }
  });

  it('fails the build before it removes a link on the way to the data', async () => {
    const playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    try {
      const { root } = playground;
      await mkdir(join(root, 'state-volume'));
      await mkdir(join(root, 'dist/client'), { recursive: true });
      await symlink(join(root, 'state-volume'), join(root, 'dist/client/next'), 'junction');
      const link = await linkData(root, 'dist/client/next', 'app-CounterDurableObject');
      const built = await build(root);
      expect(built.status, built.output).not.toBe(0);
      expect(built.output).toContain(
        `The output directory of the "client" environment ("dist/client") overlaps ${link}, where workerd keeps data of the app.`,
      );
      expect(await readData(root, link)).toBe('kept');
    } finally {
      await playground.cleanup();
    }
  });

  // workerd itself does not list the directory: it knows the names in it. Root can list it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails the build when it cannot list a directory of the data',
    async () => {
      const playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
      const directory = join(playground.root, '.void/workerd/.cloudflare/state');
      try {
        const link = await linkData(playground.root, 'dist/client/volume', 'app-One');
        await chmod(directory, 0o311);
        const built = await build(playground.root);
        expect(built.status, built.output).not.toBe(0);
        expect(built.output).toMatch(
          /output: Cannot tell .* EACCES: permission denied, scandir '.*\/\.cloudflare\/state'\./,
        );
        expect(await readData(playground.root, link)).toBe('kept');
      } finally {
        await chmod(directory, 0o755);
        await playground.cleanup();
      }
    },
  );

  // The Cloudflare plugin decides which directories a build empties besides these. When it begins
  // to empty another one, the guard has to name that one too.
  it('leaves the data alone in every other directory of the app', async () => {
    const playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    try {
      const { root } = playground;
      const first = await build(root);
      expect(first.status, first.output).toBe(0);
      const others = ['node_modules', 'dist/client', 'dist/ssr', ...replaced];
      const directories = (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
        .filter((path) => !others.some((other) => `${path}/`.startsWith(`${other}/`)));
      expect(directories).toEqual(expect.arrayContaining(['.cloudflare', '.void/workerd', 'dist']));
      const volumes = ['.', ...directories].map((path, index) => `${path}/volume-${index}`);
      for (const [index, volume] of volumes.entries()) {
        await linkData(root, volume, `app-${index}`);
      }

      const again = await build(root);
      expect(again.status, again.output).toBe(0);
      for (const volume of volumes) {
        expect(await readData(root, volume), volume).toBe('kept');
      }
    } finally {
      await playground.cleanup();
    }
  });
});

describe('an app without target workerd', () => {
  it('gets no .void/workerd/ from a build', async () => {
    const playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    try {
      await write(
        playground.root,
        'void.config.ts',
        "import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  worker: { compatibility_date: '2026-03-24' },\n});\n",
      );
      const built = await build(playground.root);
      expect(built.status, built.output).toBe(0);
      expect(await pathExists(join(playground.root, 'dist/ssr/wrangler.json'))).toBe(true);
      expect(await pathExists(join(playground.root, '.void/workerd'))).toBe(false);
      // Cloudflare gives a Worker the scheme of the client: its entry reads no header for it.
      expect(await readFile(join(playground.root, '.void/entry.ts'), 'utf8')).not.toContain(
        'forwardedProto',
      );
    } finally {
      await playground.cleanup();
    }
  });
});
