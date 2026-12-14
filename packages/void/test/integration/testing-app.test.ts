import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { getWorkerConfigPath } from '@cloudflare/build-output-utils';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { createTestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const roots: Array<string> = [];

function project(files: Record<string, string>) {
  const root = createPackageFixtureDir(packageRoot, 'testing-app-');
  roots.push(root);
  for (const [name, source] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  return root;
}

function buildProject(files: Record<string, string>) {
  const root = project({
    'package.json': '{"name":"test-app","type":"module"}',
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    ...files,
  });
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(packageRoot, join(root, 'node_modules/void'), 'junction');
  execFileSync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  return root;
}

afterAll(() => {
  vi.unstubAllEnvs();
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('createTestApp build requirements', () => {
  it('asks for a build when the default Worker is missing', async () => {
    const root = project({ 'routes/index.ts': 'export const GET = () => "ok";' });
    await expect(createTestApp({ root })).rejects.toThrow('Run "vp build"');
  });

  it('asks for a new build when the sources need a database the build lacks', async () => {
    const root = buildProject({ 'routes/index.ts': 'export const GET = c => c.text("ok");' });
    mkdirSync(join(root, 'db/migrations'), { recursive: true });
    writeFileSync(join(root, 'db/migrations/0001_notes.sql'), 'CREATE TABLE notes (title TEXT);');
    await expect(createTestApp({ root })).rejects.toThrow(
      'The built Worker has no D1 binding "DB". Run "vp build" again',
    );
  });

  it.each([
    ['nuxt', 'nuxt'],
    ['@sveltejs/kit', 'sveltekit'],
    ['astro', 'astro'],
    ['@analogjs/platform', 'analog'],
  ])('explains why %s apps are unsupported', async (dependency, name) => {
    const root = project({
      'package.json': JSON.stringify({ dependencies: { [dependency]: '*' } }),
    });
    await expect(createTestApp({ root })).rejects.toThrow(`does not yet support ${name} apps`);
  });

  it('recognizes a static app without asking for a build', async () => {
    const root = project({ 'index.html': '<title>Static</title>' });
    await expect(createTestApp({ root })).rejects.toThrow('does not yet support static apps');
  });

  it.each(['node', 'bun', 'deno'])('explains why the %s target is unsupported', async (target) => {
    const root = project({ 'void.config.ts': `export default { target: '${target}' };` });
    await expect(createTestApp({ root })).rejects.toThrow(`does not yet support ${target} apps`);
  });

  it('recognizes a Worker with a documentation dependency before and after build', async () => {
    const files = {
      'package.json': '{"name":"with-docs","type":"module","devDependencies":{"vitepress":"*"}}',
      'routes/index.ts': 'export const GET = c => c.text("worker");',
    };
    await expect(createTestApp({ root: project(files) })).rejects.toThrow('Run "vp build"');
    await using app = await createTestApp({ root: buildProject(files) });
    expect(await (await app.fetch('/')).text()).toBe('worker');
  });

  it('serves prerendered Pages and a dynamic route with output: static', async () => {
    const { root, cleanup } = createIsolatedPlayground(
      join(packageRoot, '../..'),
      'playground/static-pages',
    );
    try {
      mkdirSync(join(root, 'routes'));
      writeFileSync(join(root, 'routes/ping.ts'), 'export const GET = c => c.text("pong");');
      execFileSync('vp', ['build'], { cwd: root, stdio: 'pipe' });
      await using app = await createTestApp({ root });
      expect(await (await app.fetch('/')).text()).toContain('This is the static pages playground.');
      expect(await (await app.fetch('/ping')).text()).toBe('pong');
    } finally {
      cleanup();
    }
  }, 60_000);

  it('provides local queue producers in a built React Router app', async () => {
    const { root, cleanup } = createIsolatedPlayground(
      join(packageRoot, '../..'),
      'playground/react-router',
    );
    try {
      mkdirSync(join(root, 'queues'));
      writeFileSync(join(root, 'queues/inbox.ts'), 'export default async () => {};');
      writeFileSync(join(root, 'queues/reserved.ts'), 'export default async () => {};');
      writeFileSync(
        join(root, 'env.ts'),
        `import { defineEnv, string } from 'void/env';
         export default defineEnv({ QUEUE_RESERVED: string().default("reserved") });`,
      );
      execFileSync('vp', ['build'], { cwd: root, stdio: 'pipe' });
      const original = readFileSync(getWorkerConfigPath(root), 'utf8');
      // Run a real preload in the env.ts child, with a stand-in for SystemRoot on Unix.
      const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? root;
      writeFileSync(
        join(root, 'probe.mjs'),
        `import { writeFileSync } from 'node:fs';
         const { SystemRoot, NODE_ENV, DATABASE_URL } = process.env;
         writeFileSync('probe.json', JSON.stringify({ SystemRoot, NODE_ENV, DATABASE_URL }));`,
      );
      vi.stubEnv('SystemRoot', systemRoot);
      vi.stubEnv('NODE_OPTIONS', '--import=./probe.mjs');
      vi.stubEnv('DATABASE_URL', 'shell-only');
      await using app = await createTestApp({ root });
      expect(JSON.parse(readFileSync(join(root, 'probe.json'), 'utf8'))).toEqual({
        SystemRoot: systemRoot,
        NODE_ENV: 'production',
      });
      await (app.env.QUEUE_INBOX as Queue).send('first');
      expect('QUEUE_RESERVED' in app.env).toBe(false);
      await app.reset();
      await (app.env.QUEUE_INBOX as Queue).send('second');
      expect(readFileSync(getWorkerConfigPath(root), 'utf8')).toBe(original);
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  }, 60_000);
});

describe('Hyperdrive in a built Worker', () => {
  const key = 'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE';
  const shell = 'postgres://user:pass@127.0.0.1:5432/shell';

  afterEach(() => vi.unstubAllEnvs());

  function build(database: 'pg' | 'mysql', localConnectionString?: string) {
    const hyperdrive = [{ binding: 'HYPERDRIVE', id: 'a'.repeat(32), localConnectionString }];
    return buildProject({
      'void.config.ts': `export default ${JSON.stringify({ database, cloudflare: { hyperdrive } })};`,
      'routes/index.ts': `export const GET = c => ({
        binding: 'HYPERDRIVE' in c.env, url: c.env.DATABASE_URL ?? null,
      });`,
    });
  }

  it('starts a provisioned PostgreSQL app without database credentials', async () => {
    vi.stubEnv(key, undefined);
    const root = build('pg');
    await using app = await createTestApp({ root });
    expect(await (await app.fetch('/')).json()).toEqual({ binding: false, url: null });
    await expect(createTestApp({ root, vars: { HYPERDRIVE: 'oops' } })).rejects.toThrow(
      /resource binding "HYPERDRIVE"/,
    );
  });

  it('keeps the shell out of a MySQL app using an explicit DATABASE_URL', async () => {
    const root = build('mysql');
    vi.stubEnv(key, shell);
    const url = 'mysql://user:pass@127.0.0.1:3306/test';
    await using app = await createTestApp({ root, vars: { DATABASE_URL: url } });
    expect(await (await app.fetch('/')).json()).toEqual({ binding: false, url });
    await app.reset();
    expect(app.env.HYPERDRIVE).toBeUndefined();
    expect(process.env[key]).toBe(shell);
  });

  it('preserves a configured local connection and rejects shell overrides', async () => {
    vi.stubEnv(key, undefined);
    const root = build('pg', 'postgres://user:pass@127.0.0.1:5432/test');
    await using app = await createTestApp({ root });
    expect((app.env.HYPERDRIVE as Hyperdrive).database).toBe('test');
    vi.stubEnv(key, shell);
    await expect(app.reset()).rejects.toThrow(key);
    await expect(createTestApp({ root })).rejects.toThrow(key);
  });
});

describe('the built Worker', () => {
  let root: string;
  let temp: string;
  let original: string;
  const vars = { TEST_KEY: 'test', LIMIT: 7, ENABLED: true, LABEL: 'override' };
  const directories = () => readdirSync(temp).filter((name) => name.startsWith('void-test-app-'));

  beforeAll(() => {
    root = buildProject({
      'void.config.ts': `export default {
        auth: { providers: ['email'] },
        inference: { bindings: { db: 'DATA', storage: true, ai: true } },
        cloudflare: {
          compatibility_date: '2026-03-24',
          kv_namespaces: [{ binding: 'CACHE', id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', remote: true }],
          vars: { LABEL: 'default' },
        },
      };`,
      'env.ts': `import { boolean, defineEnv, number, string } from 'void/env';
        export default defineEnv({
          TEST_KEY: string(), LIMIT: number().default(1), ENABLED: boolean().default(false),
        });`,
      'auth.ts': `import { defineAuth } from 'void/auth';
        export default defineAuth(({ defaults, env }) => {
          if (env.LOCAL_ONLY) throw new Error('Unexpected local secret');
          return defaults;
        });`,
      'db/migrations/0001_notes.sql': `CREATE TABLE notes (title TEXT);
        --> statement-breakpoint
        INSERT INTO notes VALUES ('seed');`,
      'middleware/trace.ts': `export default async (c, next) => {
        await next();
        c.header('x-middleware', 'yes');
      };`,
      'routes/values.ts': `import { env } from 'void/env';
        export const GET = c => ({
          TEST_KEY: env.TEST_KEY, LIMIT: env.LIMIT, ENABLED: env.ENABLED,
          LABEL: c.env.LABEL, local: c.env.LOCAL_ONLY ?? null,
        });
        export const POST = async c => c.text(c.req.header('x-marker') + ':' + await c.req.text());`,
      'routes/profile.ts': `import { requireAuth } from 'void/auth';
        export const GET = c => ({ email: requireAuth(c).email });`,
      'routes/external.ts': "export const GET = () => fetch('https://example.test/upstream');",
      'routes/failure.ts': "export const GET = () => { throw new Error('fixture failure'); };",
      'routes/ai.ts': "export const GET = async c => await c.env.AI.run('test', {});",
      'routes/counter.ws.ts': `import { defineRoom } from 'void/ws';
        import { string } from 'valibot';
        export default defineRoom({
          messages: { client: string(), server: string() },
          actions: {
            async increment(ctx) {
              const count = ((await ctx.storage.get('count')) ?? 0) + 1;
              await ctx.storage.put('count', count);
              return count;
            },
          },
        });`,
      'routes/visits.ts': `import { getRoom } from 'void/ws/server';
        export const GET = async () => ({ count: await getRoom('/counter').actions.increment() });`,
      'public/hello.txt': 'Hello from assets',
      'public/_headers': '/hello.txt\n  X-Test-Asset: hello\n',
    });
    original = readFileSync(getWorkerConfigPath(root), 'utf8');
    writeFileSync(join(root, '.env'), 'TEST_KEY=dotenv\nLOCAL_ONLY=dotenv\n');
    writeFileSync(join(root, '.dev.vars'), 'TEST_KEY=dev-vars\n');
    const home = project({});
    temp = project({});
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    vi.stubEnv('CI', '1');
    vi.stubEnv('TEST_KEY', 'shell');
    vi.stubEnv(process.platform === 'win32' ? 'TEMP' : 'TMPDIR', temp);
  }, 60_000);

  it('rejects resource overrides before starting the server', async () => {
    await expect(createTestApp({ root, vars: { DATA: 'oops' } })).rejects.toThrow(
      /resource binding "DATA"/,
    );
    expect(directories()).toEqual([]);
  });

  it('ignores undefined overrides and keeps the Worker default', async () => {
    await using app = await createTestApp({
      root,
      // @ts-expect-error JavaScript callers can pass an unset process.env value.
      vars: { LABEL: undefined, TEST_KEY: undefined },
    });
    expect(app.env.LABEL).toBe('default');
    expect(app.env.TEST_KEY).toBeUndefined();
  });

  it.each([Number.NaN, Infinity, -Infinity])(
    'rejects a non-finite variable (%s)',
    async (LIMIT) => {
      await expect(createTestApp({ root, vars: { LIMIT } })).rejects.toThrow(/LIMIT.*finite/);
      expect(directories()).toEqual([]);
    },
  );

  it('cleans up the running server if a migration fails', async () => {
    const bad = join(root, 'db/migrations/0002_bad.sql');
    writeFileSync(bad, 'CREATE TABLE (;');
    try {
      await expect(createTestApp({ root, vars })).rejects.toThrow(/migration 0002_bad\.sql failed/);
      expect(directories()).toEqual([]);
    } finally {
      rmSync(bad);
    }
  });

  it('leaves omitted secrets unset even when local credentials exist', async () => {
    await using app = await createTestApp({ root });
    expect(app.env.TEST_KEY).toBeUndefined();
  });

  it('resets after using only the URL from a browser client', async () => {
    await using app = await createTestApp({ root, vars });
    const first = await fetch(new URL('/visits', app.url));
    expect(await first.json()).toEqual({ count: 1 });
    await app.reset();
    expect(await (await app.fetch('/visits')).json()).toEqual({ count: 1 });
  });

  it('resets after using only a binding', async () => {
    await using app = await createTestApp({ root, vars });
    await (app.env.CACHE as KVNamespace).put('key', 'value');
    await app.reset();
    expect(await (app.env.CACHE as KVNamespace).get('key')).toBeNull();
  });

  it('serves routes, middleware and assets with explicit vars and no local secrets', async () => {
    await using app = await createTestApp({ root, vars });
    const response = await app.fetch('/values');
    expect(response.status, JSON.stringify(app.logs)).toBe(200);
    expect(response.headers.get('x-middleware')).toBe('yes');
    expect(await response.json()).toEqual({ ...vars, local: null });
    const asset = await app.fetch(new URL('/hello.txt', app.url));
    expect(await asset.text()).toBe('Hello from assets');
    expect(asset.headers.get('x-test-asset')).toBe('hello');
    const request = new Request(new URL('/values', app.url), { method: 'POST', body: 'body' });
    const post = await app.fetch(request, { headers: { 'x-marker': 'sent' } });
    expect(await post.text()).toBe('sent:body');
    expect(readFileSync(getWorkerConfigPath(root), 'utf8')).toBe(original);
  });

  it('routes outbound HTTP through Node fetch', async () => {
    await using app = await createTestApp({ root, vars });
    using outbound = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('mocked'));
    expect(await (await app.fetch('/external')).text()).toBe('mocked');
    expect(outbound).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://example.test/upstream' }),
    );
  });

  it('creates a Better Auth session and reapplies both schemas on reset', async () => {
    await using app = await createTestApp({ root, vars });
    expect((await app.fetch('/profile')).status).toBe(401);
    const signUp = await app.fetch('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.url.origin },
      body: JSON.stringify({
        name: 'Ada',
        email: 'ada@example.com',
        password: 'correct horse battery',
      }),
    });
    expect(signUp.status, JSON.stringify(app.logs)).toBe(200);
    const cookie = signUp.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const profile = () => app.fetch('/profile', { headers: { cookie } });
    expect(await (await profile()).json()).toEqual({ email: 'ada@example.com' });
    await app.reset();
    expect((await profile()).status).toBe(401);
    expect(
      (await (app.env.DATA as D1Database).prepare('SELECT title FROM notes').first())?.title,
    ).toBe('seed');
  });

  it('stubs remote bindings without login, captures errors and clears logs', async () => {
    await using app = await createTestApp({ root, vars });
    for (const [path, message] of [
      ['/ai', 'testing: Remote binding is stubbed in createTestApp().'],
      ['/failure', 'fixture failure'],
    ]) {
      expect((await app.fetch(path)).status).toBe(500);
      await vi.waitFor(() =>
        expect(
          app.logs.some((log) => log.message.includes(message)),
          JSON.stringify(app.logs),
        ).toBe(true),
      );
      await app.reset();
      expect(app.logs).toEqual([]);
    }
  });

  it('resets D1, KV, R2 and room storage and refreshes the URL and bindings', async () => {
    await using app = await createTestApp({ root, vars });
    const previous = app.env;
    const url = app.url;
    const visits = async () => (await app.fetch('/visits')).json();
    expect(await visits()).toEqual({ count: 1 });
    expect(await visits()).toEqual({ count: 2 });
    await (previous.DATA as D1Database).prepare('DELETE FROM notes').run();
    await (previous.CACHE as KVNamespace).put('key', 'value');
    await (previous.STORAGE as R2Bucket).put('object', 'data');
    await app.reset();
    // Comparing binding proxies with Vitest probes RPC methods such as asymmetricMatch.
    expect(Object.is(app.env, previous)).toBe(false);
    expect(app.url).not.toBe(url);
    expect(await (await fetch(new URL('/values', app.url))).json()).toEqual({
      ...vars,
      local: null,
    });
    expect(
      await (app.env.DATA as D1Database).prepare('SELECT title FROM notes').first('title'),
    ).toBe('seed');
    expect(await (app.env.CACHE as KVNamespace).get('key')).toBeNull();
    expect(await (app.env.STORAGE as R2Bucket).get('object')).toBeNull();
    expect(await visits()).toEqual({ count: 1 });
  });

  it('skips an untouched reset, disposes once and rejects later operations', async () => {
    const app = await createTestApp({ root, vars });
    try {
      expect(directories()).toHaveLength(1);
      expect(await Promise.race([app.reset().then(() => true), setImmediate(false)])).toBe(true);
    } finally {
      await app.dispose();
    }
    await app[Symbol.asyncDispose]();
    expect(directories()).toEqual([]);
    const message = 'testing: This test app has been disposed.';
    expect(() => app.url).toThrow(message);
    expect(() => app.env).toThrow(message);
    expect(() => app.logs).toThrow(message);
    await expect(app.fetch('/')).rejects.toThrow(message);
    await expect(app.reset()).rejects.toThrow(message);
  });
});
