import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import spawn from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

function build(root: string): { status: number | null; output: string } {
  const result = spawn.sync('vp', ['build'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('playground/workerd-app build', () => {
  let playground: IsolatedPlayground;
  let output: string;
  let running: ReturnType<typeof spawn> | undefined;

  beforeAll(() => {
    playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    output = join(playground.root, '.void/workerd');
    const built = build(playground.root);
    expect(built.status, built.output).toBe(0);
  });

  afterAll(async () => {
    // Also after a failed test, so no workerd outlives the run.
    if (running) {
      await killChild(running);
    }
    playground?.cleanup();
  });

  it('writes the config, the Worker modules and the assets to .void/workerd/', () => {
    expect(readdirSync(output).sort()).toEqual(['assets', 'worker', 'wrangler.json']);
    for (const entry of ['assets', 'worker', 'wrangler.json']) {
      expect(lstatSync(join(output, entry)).isSymbolicLink(), entry).toBe(false);
    }

    const config = readJson(join(output, 'wrangler.json'));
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
    expect(existsSync(join(output, 'worker/index.js'))).toBe(true);
    expect(existsSync(join(output, 'worker/wrangler.json'))).toBe(false);
    expect(existsSync(join(output, 'worker/.vite'))).toBe(false);
    expect(existsSync(join(output, 'worker/hello.txt'))).toBe(false);
    expect(existsSync(join(output, 'assets/hello.txt'))).toBe(true);
    expect(readFileSync(join(output, 'assets/_headers'), 'utf8')).toContain(
      'Cache-Control: public, max-age=31536000, immutable',
    );
  });

  it('compiles the Worker to take the scheme of a request from X-Forwarded-Proto', () => {
    // The parity test sends the header to a build. This reads what the build compiled.
    expect(readFileSync(join(playground.root, '.void/entry.ts'), 'utf8')).toContain(
      'forwardedProto: true',
    );
  });

  it('leaves the regular build output as it is', () => {
    const built = readJson(join(playground.root, 'dist/ssr/wrangler.json'));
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
    expect(readFileSync(join(output, 'worker/index.js'))).toEqual(
      readFileSync(join(playground.root, 'dist/ssr/index.js')),
    );
    expect(readdirSync(join(output, 'assets')).sort()).toEqual(
      readdirSync(join(playground.root, 'dist/client')).sort(),
    );
  });

  // Run on Linux and macOS only: Windows has no SIGTERM, which is how workerd is asked to stop.
  describe.skipIf(process.platform === 'win32')('served by standalone workerd', () => {
    let workerd: { default: string; version: string };
    let base: string;

    /** The command of the docs, on a free port. State stays where workerd puts it by default. */
    async function start(): Promise<void> {
      const server = await startServer((port) => {
        running = spawnTestServer(
          workerd.default,
          ['serve', '--experimental', '--socket-addr', `http=127.0.0.1:${port}`, '.void/workerd/'],
          { cwd: playground.root },
        );
        return running;
      }, 20_000);
      base = server.base;
    }

    /**
     * SIGTERM asks workerd to finish open requests and exit. Returns its exit code: the supervisor
     * of the test server passes the signal on to workerd, and exits with the code of workerd.
     */
    async function stop(): Promise<number | null> {
      const child = running;
      if (!child) {
        throw new Error('workerd is not running.');
      }
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
      running = undefined;
      return child.exitCode;
    }

    const json = (value: unknown) => ({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });

    beforeAll(async () => {
      // The binary of the playground's own dependency, never one found on PATH.
      const playgroundRequire = createRequire(join(playground.root, 'package.json'));
      workerd = playgroundRequire('workerd') as typeof workerd;
      await start();
    });

    it('uses the workerd that Miniflare depends on, so an install has one binary', () => {
      const voidRequire = createRequire(join(ROOT, 'packages/void/package.json'));
      const miniflare = readJson(voidRequire.resolve('miniflare/package.json')) as {
        dependencies: Record<string, string>;
      };
      // When this fails after a Miniflare update, set `workerd` in the pnpm catalog to its version.
      expect(workerd.version).toBe(miniflare.dependencies.workerd);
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
          new Uint8Array(readFileSync(join(playground.root, 'public', path))),
        );
      }
    });

    it('serves fingerprinted assets with an immutable cache policy', async () => {
      const script = readdirSync(join(output, 'assets/assets')).find((file) =>
        /^pages-client-.+\.js$/.test(file),
      );
      expect(script).toBeDefined();
      const response = await fetch(`${base}/assets/${script}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('javascript');
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(sha256(new Uint8Array(await response.arrayBuffer()))).toBe(
        sha256(readFileSync(join(output, 'assets/assets', script!))),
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
      for (let tries = 0; (await greeting()).body.status !== 'waiting' && tries < 50; tries++) {
        await delay(100);
      }
      expect(await greeting()).toEqual(sleeping);

      expect(await stop()).toBe(0);
      // workerd keeps its state next to the config it was given.
      const state = join(output, '.wrangler/state/workerd');
      const stored = readdirSync(state).sort();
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
      writeFileSync(
        join(playground.root, 'void.config.ts'),
        `import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  target: 'workerd',\n  worker: { compatibility_date: '2026-03-24' },\n  cloudflare: ${JSON.stringify(cloudflare)},\n});\n`,
      );
      const before = readJson(join(output, 'wrangler.json'));
      const rebuilt = build(playground.root);
      expect(rebuilt.status, rebuilt.output).toBe(0);
      expect(readJson(join(playground.root, 'dist/ssr/wrangler.json'))).toMatchObject({
        ...cloudflare,
        workflows: [{ name: 'workerd-app-on-cloudflare_greet', binding: 'WORKFLOW_GREET' }],
      });
      const after = readJson(join(output, 'wrangler.json'));
      for (const field of ['name', 'kv_namespaces', 'r2_buckets', 'workflows']) {
        expect(after[field], field).toEqual(before[field]);
      }
      expect(readdirSync(state).sort()).toEqual(stored);
      expect(readdirSync(output).sort()).toEqual([
        '.wrangler',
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
    let running: ReturnType<typeof spawn> | undefined;

    afterAll(async () => {
      if (running) {
        await killChild(running);
      }
      playground?.cleanup();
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
      playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
      writeFileSync(
        join(playground.root, 'void.config.ts'),
        "import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  target: 'workerd',\n  worker: { compatibility_date: '2026-03-24' },\n  routing: { alwaysUseHttps: true },\n});\n",
      );
      const built = build(playground.root);
      expect(built.status, built.output).toBe(0);
      const { root } = playground;
      const workerd = createRequire(join(root, 'package.json'))('workerd') as { default: string };
      const server = await startServer((port) => {
        running = spawnTestServer(
          workerd.default,
          ['serve', '--experimental', '--socket-addr', `http=127.0.0.1:${port}`, '.void/workerd/'],
          { cwd: root },
        );
        return running;
      }, 20_000);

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

describe('target workerd with a feature it does not support', () => {
  const playgrounds: Array<IsolatedPlayground> = [];

  afterAll(() => {
    for (const playground of playgrounds) {
      playground.cleanup();
    }
  });

  function write(root: string, path: string, content: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  /** Replace the config of a copy of `playground/workerd-app`. */
  function configure(root: string, fields: string): void {
    write(
      root,
      'void.config.ts',
      `import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  target: 'workerd',\n  worker: { compatibility_date: '2026-03-24' },\n  ${fields}\n});\n`,
    );
  }

  /** Select the target in the config of a copied framework playground. */
  function selectWorkerd(root: string): void {
    const path = join(root, 'void.config.ts');
    const config = readFileSync(path, 'utf8');
    expect(config).toContain('defineConfig({');
    writeFileSync(path, config.replace('defineConfig({', "defineConfig({\n  target: 'workerd',"));
  }

  it.each<[string, string, (root: string) => void, string]>([
    [
      'a database',
      'playground/workerd-app',
      (root) => {
        write(
          root,
          'db/schema.ts',
          "import { integer, sqliteTable, text } from 'void/schema-d1';\n\nexport const notes = sqliteTable('notes', {\n  id: integer('id').primaryKey({ autoIncrement: true }),\n  body: text('body').notNull(),\n});\n",
        );
        write(
          root,
          'routes/api/notes.ts',
          "import { notes } from '@schema';\nimport { defineHandler } from 'void';\nimport { db } from 'void/db';\n\nexport const GET = defineHandler(async () => db.select().from(notes));\n",
        );
      },
      `db: void/db and db/ require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'Void-managed auth',
      'playground/workerd-app',
      (root) => configure(root, "auth: { providers: ['email'] },"),
      `auth: Void-managed auth (void/auth) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'email, for which a build adds no config field',
      'playground/workerd-app',
      (root) => {
        write(
          root,
          'routes/api/mail.ts',
          "import { defineHandler } from 'void';\nimport { sendEmail } from 'void/email';\n\nexport const POST = defineHandler(async () => {\n  await sendEmail({ to: 'a@example.com', from: 'b@example.com', subject: 'Hi', text: 'Hi' });\n  return { sent: true };\n});\n",
        );
        write(
          root,
          'email/_default.ts',
          "import { defineEmail } from 'void/email';\n\nexport default defineEmail(async (message) => {\n  message.setReject('No handler');\n});\n",
        );
      },
      `email: void/email and inbound email handlers (email/) require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'static output',
      'playground/workerd-app',
      (root) => configure(root, "output: 'static',"),
      `static: output: "static" requires target: "cloudflare", "node", "bun" or "deno". It is not available with target: 'workerd'.`,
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
      'a queue setting that workerd does not read',
      'playground/workerd-app',
      (root) =>
        configure(
          root,
          "cloudflare: { queues: { producers: [{ queue: 'audit', binding: 'AUDIT', delivery_delay: 60 }] } },",
        ),
      `workerd: the Worker config field "queues.producers.delivery_delay" requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'a framework whose Worker Void wraps',
      'playground/tanstack-start',
      selectWorkerd,
      `framework: framework adapter mode (tanstack-start) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'a framework with its own Cloudflare adapter',
      'playground/sveltekit',
      selectWorkerd,
      `framework: framework adapter mode (sveltekit) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
  ])('fails the build of an app with %s', (_title, source, change, message) => {
    const playground = createIsolatedPlayground(ROOT, source);
    playgrounds.push(playground);
    change(playground.root);

    const built = build(playground.root);
    expect(built.status, built.output).not.toBe(0);
    expect(built.output).toContain(message);
    // No output that looks ready to run.
    expect(existsSync(join(playground.root, '.void/workerd'))).toBe(false);
  });

  it('names every unsupported feature of an app in one failed build', () => {
    const playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    playgrounds.push(playground);
    configure(playground.root, "output: 'static',\n  auth: { providers: ['email'] },");

    const built = build(playground.root);
    expect(built.status, built.output).not.toBe(0);
    expect(built.output).toContain(`static: output: "static" requires target:`);
    expect(built.output).toContain('auth: Void-managed auth (void/auth) requires target:');
  });

  // Each field is one that workerd reads, so no list of fields refuses these. The dev server
  // shares the data of the two bindings, and does not start with the two consumers either.
  it('fails the build of an app whose bindings share a KV namespace, and whose queue has a second consumer', () => {
    const playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    playgrounds.push(playground);
    configure(
      playground.root,
      "cloudflare: {\n    kv_namespaces: [{ binding: 'KV', id: 'shared' }, { binding: 'CACHE', id: 'shared' }],\n    queues: { consumers: [{ queue: 'jobs', dead_letter_queue: 'jobs-dlq' }] },\n  },",
    );

    const built = build(playground.root);
    expect(built.status, built.output).not.toBe(0);
    // A build would give each binding a namespace of its own, without an error.
    expect(built.output).toContain(
      `kv: target: 'workerd' cannot give the bindings "KV" and "CACHE" the one KV namespace that they share ("shared"). workerd keeps the data of each binding under the name of the binding, so each would get data of its own. Use one binding for the KV namespace.`,
    );
    // workerd would exit with `queue "jobs" has more than one consumer`.
    expect(built.output).toContain(
      `queues: target: 'workerd' cannot run the queue "jobs" with 2 consumers. workerd does not start with more than one consumer of a queue. A file in queues/ is the consumer of its queue: remove the other consumer of "jobs" from the "cloudflare" settings in void.config.ts.`,
    );
    expect(existsSync(join(playground.root, '.void/workerd'))).toBe(false);
  });
});

describe('target workerd with an output directory that its build would overwrite', () => {
  const VITE_CONFIG = (settings: string) =>
    `import { voidReact } from '@void/react/plugin';\nimport { defineConfig } from 'vite-plus';\nimport { voidPlugin } from 'void';\n\nexport default defineConfig({\n  plugins: [voidPlugin(), voidReact()],\n  ${settings}\n});\n`;

  /**
   * False where the file system of the fixtures takes names that differ only in the case of
   * their letters for one name, as the default volumes of macOS and Windows do.
   */
  const caseCounts = !existsSync(join(ROOT, 'PACKAGE.JSON'));

  type Case = [
    title: string,
    settings: string,
    environment: string,
    directory: string,
    /** The option below `build` that names the directory, and what the app needs besides. */
    more?: { setting?: string; prepare?: (root: string) => void },
  ];

  it.each<Case>([
    // The Cloudflare build empties this directory: the data of the app would be gone.
    [
      'the output of the target itself',
      "environments: { void_worker: { build: { outDir: '.void/workerd' } } },",
      'void_worker',
      '.void/workerd',
    ],
    // The target replaces this directory with a copy of the Worker: of nothing, here.
    [
      'the Worker directory in the output of the target',
      "environments: { void_worker: { build: { outDir: '.void/workerd/worker' } } },",
      'void_worker',
      '.void/workerd/worker',
    ],
    [
      'a directory of the client build below build.outDir',
      "build: { outDir: '.void/workerd' },",
      'client',
      '.void/workerd/client',
    ],
    // Vite itself empties this directory and writes the client build there. Such a build
    // passed, and the data of the app was gone.
    [
      'a directory that the output options of an environment name',
      "environments: { client: { build: { rolldownOptions: { output: { dir: '.void/workerd' } } } } },",
      'client',
      '.void/workerd',
      { setting: 'rolldownOptions.output.dir' },
    ],
    // Two paths that do not look like the output, and name it. Creating a symbolic link needs
    // a privilege on Windows.
    ...(process.platform === 'win32'
      ? []
      : ([
          [
            'a directory that a link leads into the output of the target',
            "environments: { void_worker: { build: { outDir: 'state/workerd' } } },",
            'void_worker',
            'state/workerd',
            { prepare: (root) => symlinkSync(join(root, '.void'), join(root, 'state')) },
          ],
        ] satisfies Array<Case>)),
    ...(caseCounts
      ? []
      : ([
          [
            'the output of the target under a name in another case',
            "environments: { void_worker: { build: { outDir: '.void/WORKERD' } } },",
            'void_worker',
            '.void/WORKERD',
          ],
        ] satisfies Array<Case>)),
  ])(
    'fails the build before it writes anything, for %s',
    (_title, settings, environment, directory, more) => {
      const setting = more?.setting ?? 'outDir';
      const playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
      try {
        // What workerd keeps of an app that ran before, and the build that it ran.
        const state = join(playground.root, '.void/workerd/.wrangler/state/workerd/kv/data.sqlite');
        const worker = join(playground.root, '.void/workerd/worker/index.js');
        for (const path of [state, worker]) {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, 'kept');
        }
        more?.prepare?.(playground.root);
        writeFileSync(join(playground.root, 'vite.config.ts'), VITE_CONFIG(settings));

        const built = build(playground.root);
        expect(built.status, built.output).not.toBe(0);
        expect(built.output).toContain(
          `output: target: 'workerd' keeps its build and the data of the app in .void/workerd/. The output directory of the "${environment}" environment ("${directory}") must neither hold that directory nor lie in it. Set another directory as build.${setting} or environments.${environment}.build.${setting} in the Vite config.`,
        );
        expect(readFileSync(state, 'utf8')).toBe('kept');
        expect(readFileSync(worker, 'utf8')).toBe('kept');
        // No environment was built: the build stops while Vite resolves its config.
        expect(existsSync(join(playground.root, 'dist'))).toBe(false);
      } finally {
        playground.cleanup();
      }
    },
  );
});

describe('an app without target workerd', () => {
  it('gets no .void/workerd/ from a build', () => {
    const playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    try {
      writeFileSync(
        join(playground.root, 'void.config.ts'),
        "import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  worker: { compatibility_date: '2026-03-24' },\n});\n",
      );
      const built = build(playground.root);
      expect(built.status, built.output).toBe(0);
      expect(existsSync(join(playground.root, 'dist/ssr/wrangler.json'))).toBe(true);
      expect(existsSync(join(playground.root, '.void/workerd'))).toBe(false);
      // Cloudflare gives a Worker the scheme of the client: its entry reads no header for it.
      expect(readFileSync(join(playground.root, '.void/entry.ts'), 'utf8')).not.toContain(
        'forwardedProto',
      );
    } finally {
      playground.cleanup();
    }
  });
});
