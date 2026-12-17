import { once } from 'node:events';
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createServer as createPgServer } from 'pglite-server';
import { parseSync } from 'vite';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { createTestPostgres, emptyPostgresDataDir } from '../../../../test/postgres.ts';
import {
  bundleEntry,
  cleanupWrapper,
  needsWrapper,
  generateWrapper,
  selectBundledEntryFilename,
} from '../../src/cli/wrapper.ts';
import type { WrapperFeatures } from '../../src/cli/wrapper.ts';
import { startFakeMySqlServer } from '../helpers/fake-mysql-server.ts';

const base: WrapperFeatures = {
  crons: [],
  queues: [],
};

// Wrappers in these tests use plain objects for bindings and execution context.
type FixtureWorker = {
  fetch(
    request: Request,
    env: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<Response>;
  scheduled(): unknown;
  email(): unknown;
  queue(
    batch: Record<string, unknown>,
    env: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<void>;
};

async function loadWrappedWorker(root: string): Promise<FixtureWorker> {
  const { default: worker } = (await import(pathToFileURL(join(root, 'index.mjs')).href)) as {
    default: FixtureWorker;
  };
  return worker;
}

describe('repeated wrapper generation', () => {
  const roots: Array<string> = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('reports the served framework version through its authored metadata binding', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-version-'));
    roots.push(root);
    await writeFile(
      join(root, 'index.mjs'),
      'export default { fetch() { throw new Error("app reached"); } };',
    );
    await generateWrapper(root, 'index.mjs', root, {
      ...base,
      readiness: true,
      versionMetadataBinding: 'AUTHORED_VERSION',
    });
    const worker = await loadWrappedWorker(root);
    const response = await worker.fetch(
      new Request('https://app.example/__void/ready', {
        headers: { 'Cloudflare-Workers-Version-Overrides': 'app="new-version"' },
      }),
      { AUTHORED_VERSION: { id: 'old-version', tag: 'private-tag' } },
      {},
    );
    expect(await response.json()).toEqual({ ready: true, versionId: 'old-version' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(
      await (await worker.fetch(new Request('https://app.example/__void/ready'), {}, {})).json(),
    ).toEqual({ ready: true });
  });

  it('rejects a non-callable framework queue handler for native and relayed batches', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-queue-'));
    roots.push(root);
    await writeFile(
      join(root, 'index.mjs'),
      'export default { fetch() { return new Response(); } };',
    );
    await mkdir(join(root, 'queues'));
    await writeFile(join(root, 'queues', 'mail.ts'), 'export default {};');
    await generateWrapper(root, 'index.mjs', root, {
      ...base,
      queues: [{ name: 'mail', filePath: 'mail.ts', bindingName: 'QUEUE_MAIL' }],
    });
    const worker = await loadWrappedWorker(root);
    const batch = {
      queue: 'mail',
      messages: [{ id: 'one', timestamp: new Date().toISOString(), body: {}, attempts: 1 }],
    };
    await expect(worker.queue(batch, {}, {})).rejects.toThrow('queues/mail.ts');
    const response = await worker.fetch(
      new Request('https://worker/__void/queue', {
        method: 'POST',
        headers: { 'x-void-internal': 'token' },
        body: JSON.stringify(batch),
      }),
      { __VOID_PROXY_TOKEN: 'token' },
      {},
    );
    expect(await response.json()).toEqual({ ok: false });
  });

  it('preserves the real application across repeated skip-build preparation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-repeat-wrapper-'));
    roots.push(root);
    const original = 'export default { fetch() { return new Response("application"); } };';
    await writeFile(join(root, 'index.mjs'), original);
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    expect(await readFile(join(root, '__original.mjs'), 'utf8')).toBe(original);
    const worker = await loadWrappedWorker(root);
    expect(await (await worker.fetch(new Request('https://app/'), {}, {})).text()).toBe(
      'application',
    );
    expect((await worker.fetch(new Request('https://app/__void/ready'), {}, {})).status).toBe(200);
  });

  it('keeps the named exports of the wrapped entry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-exports-'));
    roots.push(root);
    await writeFile(
      join(root, 'index.mjs'),
      'export class Counter {}\nexport default { fetch() { return new Response("app"); } };',
    );
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    const wrapped = await import(pathToFileURL(join(root, 'index.mjs')).href);
    // Cloudflare rejects an upload whose Durable Object class is not exported.
    expect(Object.keys(wrapped).sort()).toEqual(['Counter', 'default']);
    expect(wrapped.Counter.name).toBe('Counter');
  });

  it("keeps the entry's own default handlers", async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-handlers-'));
    roots.push(root);
    await writeFile(
      join(root, 'index.mjs'),
      'export default { fetch() { return new Response("app"); }, scheduled() { return "cron"; }, email() { return "mail"; } };',
    );
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    const worker = await loadWrappedWorker(root);
    expect(worker.scheduled()).toBe('cron');
    expect(worker.email()).toBe('mail');
    expect((await worker.fetch(new Request('https://app/__void/ready'), {}, {})).status).toBe(200);
  });

  it('fails readiness when the wrapped entry has no fetch handler', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-no-fetch-'));
    roots.push(root);
    await writeFile(
      join(root, 'index.mjs'),
      'export default function handler() { return new Response("bare"); }',
    );
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    const worker = await loadWrappedWorker(root);
    const response = await worker.fetch(new Request('https://app/__void/ready'), {}, {});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ready: false,
      error: 'worker entry has no fetch handler',
    });
  });

  it('serves cached framework HTML while leaving client data requests live', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-framework-isr-'));
    roots.push(root);
    await writeFile(
      join(root, 'index.mjs'),
      `export default {
      fetch(request, env) {
        env.renders++;
        return request.headers.get('accept') === 'application/json'
          ? Response.json({ live: env.renders })
          : new Response('<html>page</html>', { headers: { 'content-type': 'text/html' } });
      }
    };`,
    );
    const kvStore = new Map<string, { value: ArrayBuffer; metadata: unknown }>();
    const edgeStore = new Map<string, Response>();
    const env = {
      renders: 0,
      ISR_CACHE: {
        getWithMetadata: async (key: string) => kvStore.get(key) ?? { value: null, metadata: null },
        put: async (key: string, value: ArrayBuffer, options?: { metadata?: unknown }) => {
          kvStore.set(key, { value, metadata: options?.metadata ?? null });
        },
        delete: async (key: string) => {
          kvStore.delete(key);
        },
        list: async () => ({ keys: [], list_complete: true, cursor: '' }),
      },
    };
    vi.stubGlobal('caches', {
      default: {
        match: async (key: string) => edgeStore.get(key)?.clone(),
        put: async (key: string, response: Response) => {
          edgeStore.set(key, response);
        },
        delete: async (key: string) => edgeStore.delete(key),
      },
    });
    try {
      await generateWrapper(root, 'index.mjs', root, { ...base, isr: { revalidate: 60 } });
      const worker = await loadWrappedWorker(root);
      const tasks: Array<Promise<unknown>> = [];
      const ctx = {
        waitUntil: (task: Promise<unknown>) => {
          tasks.push(task);
        },
      };
      const document = new Request('https://app.test/news', { headers: { accept: 'text/html' } });

      const first = await worker.fetch(document, env, ctx);
      expect(first.headers.get('x-isr-cache')).toBe('MISS');
      await Promise.all(tasks);
      const second = await worker.fetch(document, env, ctx);
      expect(second.headers.get('x-isr-cache')).toBe('HIT');
      expect(env.renders).toBe(1);

      const data = await worker.fetch(
        new Request('https://app.test/news', { headers: { accept: 'application/json' } }),
        env,
        ctx,
      );
      expect(await data.json()).toEqual({ live: 2 });
      expect(env.renders).toBe(2);

      const nextRoot = await mkdtemp(join(tmpdir(), 'void-framework-isr-'));
      roots.push(nextRoot);
      await writeFile(join(nextRoot, 'index.mjs'), await readFile(join(root, '__original.mjs')));
      await generateWrapper(nextRoot, 'index.mjs', nextRoot, { ...base, isr: { revalidate: 1 } });
      const nextWorker = await loadWrappedWorker(nextRoot);
      const nextEnv = { ISR_CACHE: env.ISR_CACHE, renders: 0 };
      const updated = await nextWorker.fetch(document, nextEnv, ctx);
      expect(updated.headers.get('x-isr-cache')).toBe('MISS');
      expect(nextEnv.renders).toBe(1);
      await Promise.all(tasks);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('writes the same ISR wrapper for the same build and keys a native deploy by version', async () => {
    const features: WrapperFeatures = {
      ...base,
      isr: { revalidate: 60 },
      versionMetadataBinding: '__VOID_VERSION_METADATA',
    };
    const wrap = async (source: string, chunk = 'export const page = "a";') => {
      const root = await mkdtemp(join(tmpdir(), 'void-framework-isr-id-'));
      roots.push(root);
      await writeFile(join(root, 'index.mjs'), source);
      await mkdir(join(root, 'chunks'));
      await writeFile(join(root, 'chunks', 'page.mjs'), chunk);
      await generateWrapper(root, 'index.mjs', root, features);
      return root;
    };
    const app = 'export default { fetch() { return new Response("<html>a</html>"); } };';
    const first = await wrap(app);
    const wrapper = await readFile(join(first, 'index.mjs'), 'utf8');
    expect(await readFile(join(await wrap(app), 'index.mjs'), 'utf8')).toBe(wrapper);
    expect(
      await readFile(join(await wrap(app.replace('a</html>', 'b</html>')), 'index.mjs'), 'utf8'),
    ).not.toBe(wrapper);
    expect(
      await readFile(join(await wrap(app, 'export const page = "b";'), 'index.mjs'), 'utf8'),
    ).not.toBe(wrapper);

    const worker = await loadWrappedWorker(first);
    const native: Record<string, unknown> = { __VOID_VERSION_METADATA: { id: 'version-1' } };
    await worker.fetch(new Request('https://app.test/'), native, {});
    expect(native.__VOID_ISR_DEPLOYMENT_ID).toBe('version-1');
    const preview: Record<string, unknown> = {};
    await worker.fetch(new Request('https://app.test/'), preview, {});
    expect(preview.__VOID_ISR_DEPLOYMENT_ID).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the entry intact when compiling handlers fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-failed-wrapper-'));
    roots.push(root);
    const original = 'export default { fetch() { return new Response("application"); } };';
    await writeFile(join(root, 'index.mjs'), original);
    await expect(
      generateWrapper(root, 'index.mjs', root, {
        ...base,
        crons: [{ name: 'missing', filePath: 'missing.ts', crons: ['* * * * *'] }],
      }),
    ).rejects.toThrow();
    expect(await readFile(join(root, 'index.mjs'), 'utf8')).toBe(original);
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    expect(await readFile(join(root, '__original.mjs'), 'utf8')).toBe(original);
  });

  it('recognizes legacy wrappers and refreshes the original after a new build', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-legacy-wrapper-'));
    roots.push(root);
    const original = 'export default { fetch() { return new Response("first"); } };';
    await writeFile(join(root, 'index.mjs'), original);
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    const legacy = (await readFile(join(root, 'index.mjs'), 'utf8')).replace(
      /^\/\/ Generated[^\n]*\n/,
      '',
    );
    await writeFile(join(root, 'index.mjs'), legacy);
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    expect(await readFile(join(root, '__original.mjs'), 'utf8')).toBe(original);
    const rebuilt = original.replace('first', 'second');
    await writeFile(join(root, 'index.mjs'), rebuilt);
    await generateWrapper(root, 'index.mjs', root, { ...base, readiness: true });
    expect(await readFile(join(root, '__original.mjs'), 'utf8')).toBe(rebuilt);
  });

  it('requires a rebuild if an older repeated deploy already destroyed the original', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-corrupt-wrapper-'));
    roots.push(root);
    const wrapper =
      'import original from "./__original.mjs";\nexport default { fetch: original.fetch };';
    await writeFile(join(root, 'index.mjs'), wrapper);
    await writeFile(join(root, '__original.mjs'), wrapper);
    await expect(
      generateWrapper(root, 'index.mjs', root, { ...base, readiness: true }),
    ).rejects.toThrow('Rebuild');
  });
});

describe('needsWrapper', () => {
  it('returns false when no features are set', () => {
    expect(needsWrapper(base)).toBe(false);
  });

  it('returns true when crons are present', () => {
    expect(
      needsWrapper({
        ...base,
        crons: [{ name: 'daily', filePath: 'daily.ts', crons: ['0 0 * * *'] }],
      }),
    ).toBe(true);
  });

  it('returns true when queues are present', () => {
    expect(
      needsWrapper({
        ...base,
        queues: [{ name: 'emails', filePath: 'emails.ts', bindingName: 'EMAILS' }],
      }),
    ).toBe(true);
  });

  it('returns true when hasMigrations is set', () => {
    expect(needsWrapper({ ...base, hasMigrations: true })).toBe(true);
  });

  it('returns true when deployment readiness is required', () => {
    expect(needsWrapper({ ...base, readiness: true })).toBe(true);
  });

  it('returns false when hasMigrations is false', () => {
    expect(needsWrapper({ ...base, hasMigrations: false })).toBe(false);
  });
});

describe('selectBundledEntryFilename', () => {
  it('selects the exact bundled entry when index-prefixed chunks sort first', () => {
    expect(selectBundledEntryFilename(['index-server-Bo4VDtw5.js', 'index.js'])).toBe('index.js');
  });

  it('throws a helpful error when no exact bundled entry exists', () => {
    expect(() => selectBundledEntryFilename(['index-server-Bo4VDtw5.js'])).toThrow(
      'deploy: Bundled worker entry not found',
    );
  });
});

describe('bundleEntry', () => {
  const roots: Array<string> = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('resolves dependencies with Worker conditions in a production build', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-bundle-entry-conditions-'));
    roots.push(root);
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    const packages = {
      dual: {
        exports: { workerd: './worker.js', browser: './browser.js', default: './node.js' },
        files: {
          'worker.js': 'dual-workerd',
          'browser.js': 'dual-browser',
          'node.js': 'dual-node',
        },
      },
      modes: {
        exports: { development: './dev.js', production: './prod.js', default: './dev.js' },
        files: { 'dev.js': 'modes-development', 'prod.js': 'modes-production' },
      },
    };
    await Promise.all(
      Object.entries(packages).map(async ([name, { exports, files }]) => {
        const dir = join(root, 'node_modules', name);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, 'package.json'),
          JSON.stringify({ name, type: 'module', exports }),
        );
        await Promise.all(
          Object.entries(files).map(async ([file, value]) => {
            await writeFile(join(dir, file), `export const value = '${value}';\n`);
          }),
        );
      }),
    );
    const entry = join(root, 'build', '_worker.js');
    await mkdir(dirname(entry));
    await writeFile(
      entry,
      "import { value as target } from 'dual'; import { value as mode } from 'modes';\n" +
        'export default { fetch() { return new Response(target + mode) } };\n',
    );

    const { outputDir, entryFilename } = await bundleEntry(root, entry);

    const bundle = await readFile(join(outputDir, entryFilename), 'utf8');
    expect(bundle).toContain('dual-workerd');
    expect(bundle).not.toContain('dual-browser');
    expect(bundle).toContain('modes-production');
    expect(bundle).not.toContain('modes-development');
  });
});

describe('cleanupWrapper', () => {
  const roots: Array<string> = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0, roots.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('preserves the linked project config needed by remote commands', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-cleanup-'));
    roots.push(root);

    const voidDir = join(root, '.void');
    const projectFile = join(voidDir, 'project.json');
    const temporaryDirectories = ['handlers', 'migration-handler', 'isr', 'bundle'];
    await Promise.all(
      temporaryDirectories.map(async (directory) => {
        await mkdir(join(voidDir, directory), { recursive: true });
        await writeFile(join(voidDir, directory, 'generated.js'), 'export default {};');
      }),
    );
    await writeFile(projectFile, JSON.stringify({ projectId: 'proj_123', slug: 'speakers' }));
    await writeFile(join(voidDir, 'dev-trigger-token'), 'stable-token');

    cleanupWrapper(root);

    expect(await pathExists(projectFile)).toBe(true);
    expect(await readFile(join(voidDir, 'dev-trigger-token'), 'utf8')).toBe('stable-token');
    await Promise.all(
      temporaryDirectories.map(async (directory) => {
        expect(await pathExists(join(voidDir, directory))).toBe(false);
      }),
    );
  });
});

describe('generated wrapper queue dispatch', () => {
  const roots: Array<string> = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0, roots.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
    vi.restoreAllMocks();
  });

  async function createRelayWorker() {
    const root = await mkdtemp(join(tmpdir(), 'void-queue-relay-'));
    roots.push(root);
    await mkdir(join(root, 'queues'));
    await writeFile(
      join(root, 'index.mjs'),
      'export default { fetch() { return Response.json({ app: true }); } };',
    );
    await writeFile(
      join(root, 'queues/emails.ts'),
      `export default function(batch, env) {
      env.calls.push(batch.messages[0].timestamp.getTime());
      batch.messages[0].ack();
      if (env.fail) throw env.fail;
      batch.messages[0].retry();
      batch.messages[1].retry({ delaySeconds: 9 });
      batch.ackAll();
    }`,
    );
    await generateWrapper(root, 'index.mjs', root, {
      ...base,
      queues: [{ name: 'emails', filePath: 'emails.ts', bindingName: 'QUEUE_EMAILS' }],
    });
    return await loadWrappedWorker(root);
  }

  const relayRequest = (token?: string) =>
    new Request('https://worker/__void/queue', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-void-internal': token } : {}),
      },
      body: JSON.stringify({
        queue: 'emails',
        messages: ['one', 'two'].map((id) => ({
          id,
          timestamp: '2026-01-01T00:00:00Z',
          body: {},
          attempts: 1,
        })),
      }),
    });

  it('delivers managed HTTP batches and returns first-wins acknowledgment decisions', async () => {
    const worker = await createRelayWorker();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = { __VOID_PROXY_TOKEN: 'token', calls: [] as Array<number> };
    const response = await worker.fetch(relayRequest('token'), env, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      decisions: {
        one: { action: 'ack' },
        two: { action: 'retry', delaySeconds: 9 },
      },
    });
    expect(env.calls).toEqual([Date.parse('2026-01-01T00:00:00Z')]);
    expect(errorLog).not.toHaveBeenCalled();
    const failure = new Error('after first message');
    const failed = await worker.fetch(relayRequest('token'), { ...env, fail: failure }, {});
    expect(await failed.json()).toEqual({ ok: false, decisions: { one: { action: 'ack' } } });
    expect(errorLog.mock.calls).toHaveLength(1);
    expect(errorLog.mock.calls[0][0]).toBe('[void] Queue handler failed for queue "emails":');
    expect(errorLog.mock.calls[0][1]).toBe(failure);
    expect((await worker.fetch(new Request('https://worker/__void/ready'), env, {})).status).toBe(
      200,
    );
  });

  it('requires a configured token before invoking a managed queue consumer', async () => {
    const worker = await createRelayWorker();
    const calls: Array<number> = [];
    for (const [request, env] of [
      [relayRequest(), { __VOID_PROXY_TOKEN: 'token', calls }],
      [relayRequest('wrong'), { __VOID_PROXY_TOKEN: 'token', calls }],
      [relayRequest('token'), { calls }],
    ] as const) {
      expect((await worker.fetch(request, env, {})).status).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  it('uses exact or unique longest suffix matches and rejects unknown queues', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-queues-'));
    const workerDir = join(root, 'server');
    roots.push(root);
    await mkdir(workerDir, { recursive: true });
    await mkdir(join(root, 'queues'), { recursive: true });
    await writeFile(
      join(workerDir, 'index.mjs'),
      'export default { fetch() { return new Response("ok"); } };',
    );
    await writeFile(
      join(root, 'queues/emails.ts'),
      'export default async function(_batch, env) { env.calls.push("emails"); }',
    );
    await writeFile(
      join(root, 'queues/order-emails.ts'),
      'export default async function(_batch, env) { env.calls.push("order-emails"); }',
    );

    await generateWrapper(workerDir, 'index.mjs', root, {
      ...base,
      queues: [
        { name: 'emails', filePath: 'emails.ts', bindingName: 'QUEUE_EMAILS' },
        {
          name: 'order-emails',
          filePath: 'order-emails.ts',
          bindingName: 'CUSTOM_ORDER_EMAILS',
        },
      ],
    });

    const wrapper = (await import(
      `${pathToFileURL(join(workerDir, 'index.mjs')).href}?test=${crypto.randomUUID()}`
    )) as {
      default: {
        queue(
          batch: MessageBatch,
          env: { calls: Array<string> },
          ctx: ExecutionContext,
        ): Promise<void>;
      };
    };
    const makeBatch = (queue: string, retryAll = vi.fn()) =>
      ({
        queue,
        messages: [],
        ackAll: vi.fn(),
        retryAll,
      }) as unknown as MessageBatch;

    for (const [queue, expected] of [
      ['emails', 'emails'],
      ['project-emails', 'emails'],
      ['order-emails', 'order-emails'],
      ['project-order-emails', 'order-emails'],
    ]) {
      const env = { calls: [] as Array<string> };
      await wrapper.default.queue(makeBatch(queue), env, {} as ExecutionContext);
      expect(env.calls).toEqual([expected]);
    }

    const retryAll = vi.fn();
    const env = { calls: [] as Array<string> };
    await expect(
      wrapper.default.queue(makeBatch('project-unknown', retryAll), env, {} as ExecutionContext),
    ).rejects.toThrow('No unambiguous queue handler matches "project-unknown"');
    expect(retryAll).toHaveBeenCalledOnce();
    expect(env.calls).toEqual([]);
  });

  it('matches the Cloudflare queue names a deploy chose exactly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-queue-names-'));
    const workerDir = join(root, 'server');
    roots.push(root);
    await mkdir(workerDir, { recursive: true });
    await mkdir(join(root, 'queues'), { recursive: true });
    await writeFile(
      join(workerDir, 'index.mjs'),
      'export default { fetch() { return new Response("ok"); } };',
    );
    await Promise.all(
      ['jobs', 'staging-jobs'].map(async (name) => {
        await writeFile(
          join(root, `queues/${name}.ts`),
          `export default async function(_batch, env) { env.calls.push("${name}"); }`,
        );
      }),
    );

    // Worker `app-staging`: a suffix match would send `app-staging-jobs` to `staging-jobs`.
    await generateWrapper(workerDir, 'index.mjs', root, {
      ...base,
      queues: [
        { name: 'jobs', filePath: 'jobs.ts', bindingName: 'QUEUE_JOBS' },
        { name: 'staging-jobs', filePath: 'staging-jobs.ts', bindingName: 'QUEUE_STAGING_JOBS' },
      ],
      cloudflareQueueNames: {
        jobs: 'app-staging-jobs',
        'staging-jobs': 'app-staging-staging-jobs',
      },
    });

    const wrapper = (await import(
      `${pathToFileURL(join(workerDir, 'index.mjs')).href}?test=${crypto.randomUUID()}`
    )) as {
      default: {
        queue(
          batch: MessageBatch,
          env: { calls: Array<string> },
          ctx: ExecutionContext,
        ): Promise<void>;
      };
    };
    for (const [queue, expected] of [
      ['app-staging-jobs', 'jobs'],
      ['app-staging-staging-jobs', 'staging-jobs'],
    ]) {
      const env = { calls: [] as Array<string> };
      const batch = { queue, messages: [], ackAll: vi.fn(), retryAll: vi.fn() };
      await wrapper.default.queue(batch as unknown as MessageBatch, env, {} as ExecutionContext);
      expect(env.calls).toEqual([expected]);
    }
  });

  it('passes native queue messages, dates, and acknowledgment methods through unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-native-queue-'));
    roots.push(root);
    const workerDir = join(root, 'server');
    await mkdir(workerDir, { recursive: true });
    await mkdir(join(root, 'queues'));
    await writeFile(
      join(workerDir, 'index.mjs'),
      'export default { fetch() { return new Response("app"); } };',
    );
    await writeFile(
      join(root, 'queues/emails.ts'),
      `export default async function(batch, env) {
      env.received = batch;
      env.timestamp = batch.messages[0].timestamp.getTime();
      batch.messages[0].ack();
      batch.messages[1].retry({ delaySeconds: 12 });
      batch.ackAll();
      batch.retryAll({ delaySeconds: 30 });
    }`,
    );
    await generateWrapper(workerDir, 'index.mjs', root, {
      ...base,
      queues: [{ name: 'emails', filePath: 'emails.ts', bindingName: 'QUEUE_EMAILS' }],
    });
    const wrapper = await loadWrappedWorker(workerDir);
    const timestamp = new Date('2026-01-01T00:00:00Z');
    const batch = {
      queue: 'emails',
      ackAll: vi.fn(),
      retryAll: vi.fn(),
      messages: [
        { id: '1', body: {}, attempts: 1, timestamp, ack: vi.fn(), retry: vi.fn() },
        { id: '2', body: {}, attempts: 1, timestamp, ack: vi.fn(), retry: vi.fn() },
      ],
    };
    const env: { received?: unknown; timestamp?: number } = {};
    await wrapper.queue(batch, env, {});
    expect(env.received).toBe(batch);
    expect(env.timestamp).toBe(timestamp.getTime());
    expect(batch.messages[0].ack).toHaveBeenCalledOnce();
    expect(batch.messages[1].retry).toHaveBeenCalledWith({ delaySeconds: 12 });
    expect(batch.ackAll).toHaveBeenCalledOnce();
    expect(batch.retryAll).toHaveBeenCalledWith({ delaySeconds: 30 });
  });
});

// These tests bundle Workers and start workerd. Windows CI runners stall on disk and process start,
// so one test can take 20 seconds there. Keep the longer budget local to these tests.
const migrationTestTimeout = process.platform === 'win32' ? 60_000 : undefined;
describe('generateWrapper with migrations', { timeout: migrationTestTimeout }, () => {
  const roots: Array<string> = [];
  // Budget initdb separately from bundling and starting workerd on Windows CI.
  beforeAll(async () => {
    await emptyPostgresDataDir();
  }, 30_000);
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  async function createMigrationFixture(migration?: { name: string; sql: string }): Promise<{
    workerDir: string;
    projectRoot: string;
  }> {
    const root = await mkdtemp(join(tmpdir(), 'void-wrapper-migrations-'));
    roots.push(root);
    const workerDir = join(root, 'server');
    const projectRoot = join(root, 'project');
    await mkdir(workerDir, { recursive: true });
    await writeFile(
      join(workerDir, 'index.mjs'),
      'export default { fetch() { return new Response("ok"); } };',
    );
    await mkdir(join(projectRoot, 'db', 'migrations'), { recursive: true });
    if (migration) {
      await writeFile(join(projectRoot, 'db', 'migrations', migration.name), migration.sql);
    }
    return { workerDir, projectRoot };
  }

  it('embeds SQLite migrations, a self-contained handler and the readiness probe', async () => {
    const { workerDir, projectRoot } = await createMigrationFixture({
      name: '001_create_users.sql',
      sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);',
    });

    await generateWrapper(workerDir, 'index.mjs', projectRoot, {
      ...base,
      hasMigrations: true,
      migrationDialect: 'sqlite',
    });

    const wrapper = await readFile(join(workerDir, 'index.mjs'), 'utf8');
    expect(wrapper).toContain('__migrations');
    expect(wrapper).toContain('001_create_users.sql');
    expect(wrapper).toContain('CREATE TABLE users');

    const handler = await readFile(join(workerDir, '__void_migration_handler.mjs'), 'utf8');
    expect(handler).not.toMatch(/from\s+["']\.\.\//);
    expect(handler).not.toContain('../migrations/canonical-json');
    expect(handler).not.toContain('../canonical-json-');
    expect(handler).toContain('function canonicalJson');

    expect(wrapper).toMatch(/Response\.json\(\s*\{\s*ready:\s*true\s*\}\s*\)/);
    const readyIdx = wrapper.indexOf('/__void/ready');
    const originalIdx = wrapper.indexOf('original.fetch');
    expect(readyIdx).toBeGreaterThanOrEqual(0);
    expect(originalIdx).toBeGreaterThan(readyIdx);
  });

  it('uses PG migration handler when dialect is postgresql', async () => {
    const { workerDir, projectRoot } = await createMigrationFixture({
      name: '001_test.sql',
      sql: 'CREATE TABLE test (id SERIAL PRIMARY KEY);',
    });

    await generateWrapper(workerDir, 'index.mjs', projectRoot, {
      ...base,
      hasMigrations: true,
      migrationDialect: 'postgresql',
    });

    const handler = await readFile(join(workerDir, '__void_migration_handler.mjs'), 'utf8');
    expect(handler).not.toContain('import("pg")');
    expect(
      (await readdir(workerDir)).some((file) => file.startsWith('__void_migration_handler-')),
    ).toBe(true);
    const bundled = (
      await Promise.all(
        (await readdir(workerDir)).map((file) => readFile(join(workerDir, file), 'utf8')),
      )
    ).join('\n');
    expect(bundled).not.toContain('PGPASSFILE');
    expect(bundled).not.toContain('createReadStream');
    expect(bundled).not.toContain('__require("pgpass")');
    expect(bundled).not.toContain('createRequire(import.meta.url)');
    expect(bundled).not.toContain('createRequire("file:///__void_migration_handler.mjs")');
    expect(bundled).not.toContain('node:module');
    expect(bundled).not.toContain('empty module that is served up when outside of a workerd');
    expect(bundled).toContain('CloudflareSocket');
    expect(bundled).toContain('cloudflare:sockets');
    expect(bundled).toContain('node:events');
    expect(bundled).toContain('node:util/types');
    expect(bundled).toContain('"util/types": __voidNodeUtilTypes');
    expect(bundled).toContain('__voidNodeRequireModules');
    expect(bundled).toContain('__voidPgpassNoop');
  });

  /** Start the wrapped Worker in workerd, send one internal request and return its JSON body. */
  async function fetchWrappedWorker(
    workerDir: string,
    request: { path: string; body?: unknown },
    options: {
      bindings?: Record<string, unknown>;
      d1Databases?: Array<string>;
      compatibilityDate?: string;
      compatibilityFlags?: Array<string>;
    } = {},
  ): Promise<unknown> {
    // Upload every module, as the platform does; the wrapper imports the handler statically.
    const modules = (await readdir(workerDir))
      .filter((file) => file.endsWith('.mjs'))
      .sort((a, b) => Number(b === 'index.mjs') - Number(a === 'index.mjs'))
      .map((file) => ({ type: 'ESModule' as const, path: join(workerDir, file) }));
    let miniflare: Miniflare | undefined;
    try {
      miniflare = new Miniflare(
        convertV4MiniflareOptions({
          modulesRoot: workerDir,
          modules,
          compatibilityDate: options.compatibilityDate ?? '2026-02-24',
          compatibilityFlags: options.compatibilityFlags ?? ['nodejs_compat'],
          bindings: { __VOID_PROXY_TOKEN: 'proxy-token', ...options.bindings },
          d1Databases: options.d1Databases,
        }),
      );
      const response = await miniflare.dispatchFetch(`http://localhost${request.path}`, {
        method: 'POST',
        headers: { 'x-void-internal': 'proxy-token', 'content-type': 'application/json' },
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
      });
      return await response.json();
    } finally {
      await miniflare?.dispose();
    }
  }

  /** Run the wrapped MySQL Worker in workerd and return its `/__void/migrate` response body. */
  async function migrateMySqlInWorkerd(workerDir: string): Promise<unknown> {
    // The applied-migrations SELECT returns a row, so mysql2 also parses a result set.
    // No CLI run holds the named lock, so the deploy's lease is enough.
    const mysql = await startFakeMySqlServer((sql) => {
      if (sql.includes('DATABASE()')) {
        return [{ db: 'app' }];
      }
      if (sql.includes('IS_USED_LOCK')) {
        return [{ holder: null }];
      }
      return [{ name: '000_applied_elsewhere.sql' }];
    });
    try {
      return await fetchWrappedWorker(
        workerDir,
        { path: '/__void/migrate' },
        {
          bindings: {
            HYPERDRIVE: { connectionString: `mysql://void@127.0.0.1:${mysql.port}/app` },
          },
        },
      );
    } finally {
      await mysql.close();
    }
  }

  /**
   * npm, Yarn and Bun hoist dependencies into the app's node_modules, where the build finds them.
   * Copy each package there (copies, not symlinks, so this also runs on Windows).
   */
  async function hoistIntoApp(
    projectRoot: string,
    packages: Record<string, string>,
  ): Promise<void> {
    await Promise.all(
      Object.entries(packages).map(async ([name, source]) => {
        await cp(await realpath(source), join(projectRoot, 'node_modules', name), {
          recursive: true,
          filter: (path) => !path.endsWith(`${sep}node_modules`),
        });
      }),
    );
  }

  /** The dependencies of `packageName`, as they sit next to its installed copy. */
  async function dependencyDirs(packageName: string): Promise<Record<string, string>> {
    const packageJson = createRequire(import.meta.url).resolve(`${packageName}/package.json`);
    const { dependencies } = JSON.parse(await readFile(packageJson, 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const installDir = dirname(dirname(await realpath(packageJson)));
    return Object.fromEntries(
      Object.keys(dependencies).map((name) => [name, join(installDir, name)]),
    );
  }

  /** workerd loads only relative, `node:` and `cloudflare:` imports, and the shims serve built-ins. */
  async function expectSelfContainedHandler(
    workerDir: string,
    optionalRequires: Array<string> = [],
  ) {
    const handlers = (await readdir(workerDir)).filter((file) =>
      file.startsWith('__void_migration_handler'),
    );
    await Promise.all(
      handlers.map(async (file) => {
        const code = await readFile(join(workerDir, file), 'utf8');
        const { module } = parseSync(file, code);
        const imports = [
          ...module.staticImports.map((entry) => entry.moduleRequest.value),
          ...module.staticExports.flatMap((entry) =>
            entry.entries.flatMap((item) => (item.moduleRequest ? [item.moduleRequest.value] : [])),
          ),
        ];
        expect(imports.filter((id) => !/^(node:|cloudflare:|\.\/)/.test(id))).toEqual([]);
        const required = Array.from(
          code.matchAll(/\b__require\(\s*["']([^"']+)["']\s*\)/g),
          (match) => match[1],
        );
        expect(required.filter((id) => !isBuiltin(id) && !optionalRequires.includes(id))).toEqual(
          [],
        );
      }),
    );
  }

  it('runs MySQL migrations from the wrapped Worker in workerd', async () => {
    const { workerDir, projectRoot } = await createMigrationFixture({
      name: '001_test.sql',
      sql: 'CREATE TABLE test (id INT);',
    });
    await generateWrapper(workerDir, 'index.mjs', projectRoot, {
      ...base,
      hasMigrations: true,
      migrationDialect: 'mysql',
    });

    expect(await migrateMySqlInWorkerd(workerDir)).toEqual({
      ok: true,
      migrations: [{ name: '001_test.sql', applied: true, durationMs: expect.any(Number) }],
    });
  });

  // npm, Yarn and Bun hoist mysql2's dependencies into the app's node_modules. The build finds
  // them there, so anything it does not bundle stays a require that workerd cannot load.
  it('bundles the mysql2 dependencies that sit in the app node_modules', async () => {
    const { workerDir, projectRoot } = await createMigrationFixture({
      name: '001_test.sql',
      sql: 'CREATE TABLE test (id INT);',
    });
    await hoistIntoApp(projectRoot, await dependencyDirs('mysql2'));
    await generateWrapper(workerDir, 'index.mjs', projectRoot, {
      ...base,
      hasMigrations: true,
      migrationDialect: 'mysql',
    });

    expect(await migrateMySqlInWorkerd(workerDir)).toEqual({
      ok: true,
      migrations: [{ name: '001_test.sql', applied: true, durationMs: expect.any(Number) }],
    });
    // mysql2 requires its optional `cardinal` inside try/catch.
    await expectSelfContainedHandler(workerDir, ['cardinal']);
  });

  it('bundles the pg dependencies that sit in the app node_modules', async () => {
    const { workerDir, projectRoot } = await createMigrationFixture({
      name: '001_test.sql',
      sql: 'CREATE TABLE test (id SERIAL PRIMARY KEY);',
    });
    await hoistIntoApp(projectRoot, await dependencyDirs('pg'));
    await generateWrapper(workerDir, 'index.mjs', projectRoot, {
      ...base,
      hasMigrations: true,
      migrationDialect: 'postgresql',
    });

    const pglite = await createTestPostgres();
    const server = createPgServer(pglite);
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      expect(
        await fetchWrappedWorker(
          workerDir,
          { path: '/__void/migrate' },
          {
            bindings: {
              HYPERDRIVE: { connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` },
            },
          },
        ),
      ).toEqual({
        ok: true,
        migrations: [{ name: '001_test.sql', applied: true, durationMs: expect.any(Number) }],
      });
    } finally {
      server.close();
      await pglite.close();
    }
    await expectSelfContainedHandler(workerDir);
  });

  it('bundles @void/deploy-core when it sits in the app node_modules', async () => {
    const { workerDir, projectRoot } = await createMigrationFixture({
      name: '001_users.sql',
      sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY);',
    });
    await hoistIntoApp(projectRoot, {
      '@void/deploy-core': join(import.meta.dirname, '..', '..', '..', 'deploy-core'),
    });
    await generateWrapper(workerDir, 'index.mjs', projectRoot, {
      ...base,
      hasMigrations: true,
      migrationDialect: 'sqlite',
    });

    expect(
      await fetchWrappedWorker(
        workerDir,
        { path: '/__void/migrate/app', body: { attemptId: 'attempt-1', deploymentId: 'dep-1' } },
        { d1Databases: ['DB'] },
      ),
    ).toMatchObject({ ok: true, confirmedApplied: ['001_users.sql'] });
    await expectSelfContainedHandler(workerDir);
  });

  /**
   * An app whose cron, and with `queue` a queue consumer, reads its users through `void/db`.
   * The job throws unless each select and relational query, which needs the app's schema, returns
   * `users`. The last two run in parallel.
   */
  async function wrapUsersCron(
    database: 'pg' | 'mysql',
    users: Array<{ id: number; name: string }>,
    options: { schemaImport: string; schemaFolder?: boolean; queue?: boolean },
  ): Promise<string> {
    const { workerDir, projectRoot } = await createMigrationFixture();
    await writeFile(join(projectRoot, 'void.json'), JSON.stringify({ database }));
    const [table, id] = database === 'pg' ? ['pgTable', 'serial'] : ['mysqlTable', 'int'];
    const schema = `import { ${table}, ${id}, text } from 'void/schema-${database}';
export const users = ${table}('users', { id: ${id}('id').primaryKey(), name: text('name').notNull() });
`;
    // A schema folder's files are also importable one by one, as `@schema/<file>`.
    let fileImport = '';
    if (options.schemaFolder) {
      await mkdir(join(projectRoot, 'db', 'schema'));
      await writeFile(join(projectRoot, 'db', 'schema', 'users.ts'), schema);
      await writeFile(join(projectRoot, 'db', 'schema', 'index.ts'), "export * from './users';\n");
      fileImport = `import { users as usersFile } from '@schema/users';
if (usersFile !== users) throw new Error('@schema/users is another module');
`;
    } else {
      await writeFile(join(projectRoot, 'db', 'schema.ts'), schema);
    }
    const job = `import { users } from ${JSON.stringify(options.schemaImport)};
import { db } from 'void/db';
${fileImport}
export default async function () {
  const found = JSON.stringify([
    await db.select().from(users),
    ...(await Promise.all([db.select().from(users), db.query.users.findMany()])),
  ]);
  if (found !== ${JSON.stringify(JSON.stringify([users, users, users]))}) throw new Error(found);
}
`;
    await mkdir(join(projectRoot, 'crons'));
    await writeFile(join(projectRoot, 'crons', 'users.ts'), job);
    if (options.queue) {
      await mkdir(join(projectRoot, 'queues'));
      await writeFile(join(projectRoot, 'queues', 'users.ts'), job);
    }
    // The schema imports Void's SQL helpers by package name, as an app does.
    await mkdir(join(projectRoot, 'node_modules'));
    await symlink(
      join(import.meta.dirname, '..', '..'),
      join(projectRoot, 'node_modules', 'void'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await generateWrapper(workerDir, 'index.mjs', projectRoot, {
      ...base,
      crons: [{ name: 'users', filePath: 'users.ts', crons: ['0 * * * *'] }],
      ...(options.queue && {
        queues: [{ name: 'users', filePath: 'users.ts', bindingName: 'QUEUE_USERS' }],
      }),
    });
    return workerDir;
  }

  const runCron = (workerDir: string, connectionString: string, compatibilityDate?: string) =>
    fetchWrappedWorker(
      workerDir,
      { path: '/__void/scheduled', body: { cron: '0 * * * *', scheduledTime: Date.now() } },
      { bindings: { HYPERDRIVE: { connectionString } }, compatibilityDate },
    );

  /** Deliver one message to the wrapped `users` queue consumer through the relay endpoint. */
  const runQueue = (workerDir: string, connectionString: string) =>
    fetchWrappedWorker(
      workerDir,
      {
        path: '/__void/queue',
        body: {
          queue: 'users',
          messages: [{ id: 'one', timestamp: new Date().toISOString(), body: {}, attempts: 1 }],
        },
      },
      { bindings: { HYPERDRIVE: { connectionString } } },
    );

  /** Serve PGlite with one user to `run`, which can read how many connections the server took. */
  async function withPgUsers<T>(
    run: (connectionString: string, connections: () => number) => Promise<T>,
  ): Promise<T> {
    const pglite = await createTestPostgres();
    await pglite.exec(
      "CREATE TABLE users (id serial PRIMARY KEY, name text NOT NULL); INSERT INTO users (name) VALUES ('alice');",
    );
    const server = createPgServer(pglite);
    let connections = 0;
    server.on('connection', () => connections++);
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      return await run(`postgresql://postgres@127.0.0.1:${port}/postgres`, () => connections);
    } finally {
      server.close();
      await pglite.close();
    }
  }

  /** Run the wrapped PostgreSQL cron in workerd against PGlite with one user. */
  const runPgUsersCron = (workerDir: string, compatibilityDate?: string) =>
    withPgUsers((connectionString) => runCron(workerDir, connectionString, compatibilityDate));

  it('gives a PostgreSQL cron the app database and schema in workerd', async () => {
    const workerDir = await wrapUsersCron('pg', [{ id: 1, name: 'alice' }], {
      schemaImport: '@schema',
    });
    expect(await runPgUsersCron(workerDir)).toEqual({ ok: true });
  });

  // workerd provides node:fs only from compatibility date 2025-09-15, and apps keep older dates.
  it('starts a PostgreSQL cron Worker at a compatibility date without node:fs', async () => {
    const workerDir = await wrapUsersCron('pg', [{ id: 1, name: 'alice' }], {
      schemaImport: '@schema',
    });
    expect(await runPgUsersCron(workerDir, '2024-09-23')).toEqual({ ok: true });
  });

  it('gives a cron a schema folder through @schema', async () => {
    const workerDir = await wrapUsersCron('pg', [{ id: 1, name: 'alice' }], {
      schemaImport: '@schema',
      schemaFolder: true,
    });
    expect(await runPgUsersCron(workerDir)).toEqual({ ok: true });
  });

  it('gives a MySQL cron the app database and schema in workerd', async () => {
    const users = [{ id: 1, name: 'alice' }];
    // A relative import: the cron must get the app's database even without @schema.
    const workerDir = await wrapUsersCron('mysql', users, { schemaImport: '../db/schema.ts' });

    const mysql = await startFakeMySqlServer(users);
    try {
      expect(await runCron(workerDir, `mysql://void@127.0.0.1:${mysql.port}/app`)).toEqual({
        ok: true,
      });
    } finally {
      await mysql.close();
    }
  });

  // As in a Void app, each event runs in one request scope, so void/db opens one connection for
  // all of its queries, parallel ones included, instead of a pool for each query.
  it('runs a PostgreSQL cron event and queue batch on one connection each', async () => {
    const workerDir = await wrapUsersCron('pg', [{ id: 1, name: 'alice' }], {
      schemaImport: '@schema',
      queue: true,
    });
    await withPgUsers(async (connectionString, connections) => {
      expect(await runCron(workerDir, connectionString)).toEqual({ ok: true });
      expect(connections()).toBe(1);
      expect(await runQueue(workerDir, connectionString)).toEqual({ ok: true });
      expect(connections()).toBe(2);
    });
  });

  it('runs a MySQL cron event and queue batch on one connection each', async () => {
    const users = [{ id: 1, name: 'alice' }];
    const workerDir = await wrapUsersCron('mysql', users, { schemaImport: '@schema', queue: true });

    const mysql = await startFakeMySqlServer(users);
    try {
      const connectionString = `mysql://void@127.0.0.1:${mysql.port}/app`;
      expect(await runCron(workerDir, connectionString)).toEqual({ ok: true });
      expect(mysql.acceptedConnections()).toBe(1);
      expect(await runQueue(workerDir, connectionString)).toEqual({ ok: true });
      expect(mysql.acceptedConnections()).toBe(2);
    } finally {
      await mysql.close();
    }
  });

  // In a request scope, void/db reads D1 through a replica-capable session instead of the primary.
  // A framework app's jobs run as one request, as its HTTP requests do. Void carries no D1
  // bookmarks for them, so void/db shares no D1 session and reads the primary.
  it('runs D1 cron and queue jobs as one request that reads D1 from the primary', async () => {
    const { workerDir, projectRoot } = await createMigrationFixture();
    await writeFile(join(projectRoot, 'db', 'schema.ts'), 'export {};\n');
    const jobs = await writeReadEnvJobs(
      projectRoot,
      `import { requestLocal } from 'void/handler';
import { setSession } from 'void/db';

const runs = requestLocal(() => 0);

export default async function () {
  runs.set(runs.get() + 1);
  await Promise.resolve();
  if (runs.get() !== 1) throw new Error('lost the request local');
  try {
    setSession('first-primary');
  } catch (error) {
    if (String(error).includes("isn't available in a framework's handlers")) return;
    throw error;
  }
  throw new Error('shared a D1 session');
}
`,
    );

    await generateWrapper(workerDir, 'index.mjs', projectRoot, { ...base, ...jobs });

    await expectReadEnvJobsToPass(workerDir, { compatibilityFlags: ['nodejs_als'] });
    // Nor do the jobs of an app without env.ts prepare an env.
    const handlers = await readFile(join(projectRoot, '.void', 'handlers', 'handlers.ts'), 'utf8');
    expect(handlers).not.toContain('prepare');
  });

  /** Write `source` as a cron job and a queue consumer, both named `read-env`, that read `void/env`. */
  async function writeReadEnvJobs(
    projectRoot: string,
    source: string,
  ): Promise<Partial<WrapperFeatures>> {
    await mkdir(join(projectRoot, 'crons'));
    await writeFile(join(projectRoot, 'crons', 'read-env.ts'), source);
    await mkdir(join(projectRoot, 'queues'));
    await writeFile(join(projectRoot, 'queues', 'read-env.ts'), source);
    await mkdir(join(projectRoot, 'node_modules'));
    await symlink(
      join(import.meta.dirname, '..', '..'),
      join(projectRoot, 'node_modules', 'void'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    return {
      crons: [{ name: 'read-env', filePath: 'read-env.ts', crons: ['0 * * * *'] }],
      queues: [{ name: 'read-env', filePath: 'read-env.ts', bindingName: 'QUEUE_READ_ENV' }],
    };
  }

  /** Run the `read-env` cron job and queue consumer in workerd. Both succeed. */
  async function expectReadEnvJobsToPass(
    workerDir: string,
    options: Parameters<typeof fetchWrappedWorker>[2],
  ): Promise<void> {
    expect(
      await fetchWrappedWorker(
        workerDir,
        { path: '/__void/scheduled', body: { cron: '0 * * * *', scheduledTime: Date.now() } },
        options,
      ),
    ).toEqual({ ok: true });
    expect(
      await fetchWrappedWorker(
        workerDir,
        {
          path: '/__void/queue',
          body: {
            queue: 'read-env',
            messages: [{ id: 'one', timestamp: new Date().toISOString(), body: {}, attempts: 1 }],
          },
        },
        options,
      ),
    ).toMatchObject({ ok: true });
  }

  // A D1 framework Worker has only `nodejs_als`; PostgreSQL deploys add `nodejs_compat`, and run
  // jobs in a request scope. Under browser conditions, reading a server key from `void/env` throws.
  it.each([
    { database: 'D1', config: {}, compatibilityFlags: ['nodejs_als'] },
    { database: 'PostgreSQL', config: { database: 'pg' }, compatibilityFlags: ['nodejs_compat'] },
  ])(
    'gives $database cron and queue jobs server values from void/env in workerd',
    async ({ config, compatibilityFlags }) => {
      const { workerDir, projectRoot } = await createMigrationFixture();
      await writeFile(join(projectRoot, 'void.json'), JSON.stringify(config));
      const jobs = await writeReadEnvJobs(
        projectRoot,
        `import { env } from 'void/env';

export default async function () {
  if (env.STRIPE_KEY !== 'sk_test') throw new Error('unexpected STRIPE_KEY');
}
`,
      );

      await generateWrapper(workerDir, 'index.mjs', projectRoot, { ...base, ...jobs });

      await expectReadEnvJobsToPass(workerDir, {
        bindings: { STRIPE_KEY: 'sk_test' },
        compatibilityFlags,
      });
    },
  );

  // The jobs bundle a copy of `void/env` of their own. The app's Worker loads env.ts and prepares
  // the env, as the Class A wrapper does, and the jobs read what it resolved through the registry.
  it.each([
    { database: 'D1', config: {}, compatibilityFlags: ['nodejs_als'] },
    { database: 'PostgreSQL', config: { database: 'pg' }, compatibilityFlags: ['nodejs_compat'] },
  ])(
    'gives $database cron and queue jobs the env.ts values that the app prepared',
    async ({ config, compatibilityFlags }) => {
      const { workerDir, projectRoot } = await createMigrationFixture();
      await writeFile(join(projectRoot, 'void.json'), JSON.stringify(config));
      const jobs = await writeReadEnvJobs(
        projectRoot,
        `import { env } from 'void/env';

export default async function () {
  if (env.SCHEMA_DEFAULT !== 48213 || env.TOKEN !== 'SK_TEST') {
    throw new Error('unexpected env: ' + JSON.stringify([env.SCHEMA_DEFAULT, env.TOKEN]));
  }
}
`,
      );
      await writeFile(
        join(projectRoot, 'env.ts'),
        `import { defineEnv, number } from 'void/env';

// An async validator, like zod's async refine.
const upper = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: async (value) => ({ value: String(value).toUpperCase() }),
  },
};

export default defineEnv({ SCHEMA_DEFAULT: number().default(48213), TOKEN: upper });
`,
      );
      await writeFile(
        join(projectRoot, 'app.ts'),
        `import './env.ts';
import { _prepareEnv } from 'void/env';

export default {
  async fetch(request, env) {
    await _prepareEnv(env);
    return new Response('app');
  },
};
`,
      );
      const app = await bundleEntry(projectRoot, join(projectRoot, 'app.ts'));
      await copyFile(join(app.outputDir, app.entryFilename), join(workerDir, 'index.mjs'));

      await generateWrapper(workerDir, 'index.mjs', projectRoot, { ...base, ...jobs });

      await expectReadEnvJobsToPass(workerDir, {
        bindings: { TOKEN: 'sk_test' },
        compatibilityFlags,
      });
    },
  );

  it('does not generate migration handler when hasMigrations is false', async () => {
    const { workerDir, projectRoot } = await createMigrationFixture();
    await mkdir(join(projectRoot, 'crons'), { recursive: true });
    await writeFile(join(projectRoot, 'crons', 'daily.ts'), 'export default async () => {};');

    await generateWrapper(workerDir, 'index.mjs', projectRoot, {
      ...base,
      crons: [{ name: 'daily', filePath: 'daily.ts', crons: ['0 0 * * *'] }],
    });

    const wrapper = await readFile(join(workerDir, 'index.mjs'), 'utf8');
    expect(wrapper).not.toContain('/__void/migrate');
    expect(wrapper).toContain('/__void/scheduled');
  });
});
