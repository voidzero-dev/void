import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { getWorkerConfigPath } from '@cloudflare/build-output-utils';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { createTestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const roots: Array<string> = [];

async function project(files: Record<string, string>) {
  const root = await createPackageFixtureDir(packageRoot, 'testing-app-');
  roots.push(root);
  await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, source);
    }),
  );
  return root;
}

async function buildProject(files: Record<string, string>, env: Record<string, string> = {}) {
  const root = await project({
    'package.json': '{"name":"test-app","type":"module"}',
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    ...files,
  });
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], {
    cwd: root,
    stdio: 'pipe',
    env: { ...process.env, ...env },
  });
  return root;
}

afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('createTestApp build requirements', () => {
  it('asks for a build when the default Worker is missing', async () => {
    // A documentation dependency doesn't make a Worker app static.
    const root = await project({
      'package.json': '{"devDependencies":{"vitepress":"*"}}',
      'routes/index.ts': 'export const GET = () => "ok";',
    });
    await expect(createTestApp({ root })).rejects.toThrow('Run "vp build"');
  });

  it('asks for a new build when the sources need a database the build lacks', async () => {
    const root = await buildProject({ 'routes/index.ts': 'export const GET = c => c.text("ok");' });
    await mkdir(join(root, 'db/migrations'), { recursive: true });
    await writeFile(join(root, 'db/migrations/0001_notes.sql'), 'CREATE TABLE notes (title TEXT);');
    await expect(createTestApp({ root })).rejects.toThrow(
      'The built Worker has no D1 binding "DB". Run "vp build" again',
    );
  });

  it.each([
    ['nuxt', 'package.json', '{"dependencies":{"nuxt":"*"}}'],
    ['static', 'index.html', '<title>Static</title>'],
    ['static', 'void.config.ts', "export default { inference: { appType: 'static' } };"],
    ['node', 'void.config.ts', "export default { target: 'node' };"],
  ])('explains why %s apps (%s) are unsupported', async (name, file, source) => {
    await expect(createTestApp({ root: await project({ [file]: source }) })).rejects.toThrow(
      `does not yet support ${name} apps`,
    );
  });

  it('serves prerendered Pages and a dynamic route with output: static', async () => {
    const { root, cleanup } = await createIsolatedPlayground(
      join(packageRoot, '../..'),
      'playground/static-pages',
    );
    try {
      await mkdir(join(root, 'routes'));
      await writeFile(join(root, 'routes/ping.ts'), 'export const GET = c => c.text("pong");');
      await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
      await using app = await createTestApp({ root });
      expect(await (await app.fetch('/')).text()).toContain('This is the static pages playground.');
      expect(await (await app.fetch('/ping')).text()).toBe('pong');
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('serves a built React Router app with local queue producers', async () => {
    const { root, cleanup } = await createIsolatedPlayground(
      join(packageRoot, '../..'),
      'playground/react-router',
    );
    try {
      await mkdir(join(root, 'queues'));
      await writeFile(join(root, 'queues/inbox.ts'), 'export default async () => {};');
      await writeFile(join(root, 'queues/reserved.ts'), 'export default async () => {};');
      await writeFile(
        join(root, 'env.ts'),
        `import { defineEnv, string } from 'void/env';
         export default defineEnv({ QUEUE_RESERVED: string().default("reserved") });`,
      );
      await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
      await using app = await createTestApp({ root });
      const users = await app.fetch('/users');
      expect(users.status, JSON.stringify(app.logs)).toBe(200);
      expect(await users.text()).toContain('Fetched from D1 via a loader');
      await (app.env.QUEUE_INBOX as Queue).send('first');
      expect('QUEUE_RESERVED' in app.env).toBe(false);
      await app.reset();
      await (app.env.QUEUE_INBOX as Queue).send('second');
    } finally {
      await cleanup();
    }
  }, 60_000);
});

describe('Hyperdrive in a built Worker', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('drops bindings without a local connection and rejects shell overrides', async () => {
    const prefix = 'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_';
    const url = (database: string) => `postgres://user:pass@127.0.0.1:5432/${database}`;
    const hyperdrive = [
      { binding: 'HYPERDRIVE', id: 'a'.repeat(32) },
      { binding: 'LOCAL', id: 'b'.repeat(32), localConnectionString: url('test') },
    ];
    const root = await buildProject({
      'void.config.ts': `export default ${JSON.stringify({ database: 'pg', cloudflare: { hyperdrive } })};`,
      'routes/index.ts': 'export const GET = c => c.text("ok");',
    });
    vi.stubEnv(`${prefix}HYPERDRIVE`, url('shell'));
    await expect(createTestApp({ root, vars: { HYPERDRIVE: 'oops' } })).rejects.toThrow(
      /resource binding "HYPERDRIVE"/,
    );
    await using app = await createTestApp({ root });
    expect('HYPERDRIVE' in app.env).toBe(false);
    expect((app.env.LOCAL as Hyperdrive).database).toBe('test');
    vi.stubEnv(`${prefix}LOCAL`, url('shell'));
    await expect(app.reset()).rejects.toThrow(`${prefix}LOCAL`);
  });
});

describe('Artifacts in a built Worker', () => {
  it('creates, forks, clones and deletes local repositories without credentials', async () => {
    const root = await buildProject({
      'void.config.ts': `export default ${JSON.stringify({
        cloudflare: { artifacts: [{ binding: 'ARTIFACTS', namespace: 'default' }] },
      })};`,
      'routes/repos.ts': `export const POST = async c => {
        const created = await c.env.ARTIFACTS.create('notes');
        using repo = await c.env.ARTIFACTS.get('notes');
        const read = await repo.createToken('read', 3600);
        const forked = await repo.fork('notes-copy');
        await c.env.ARTIFACTS.delete('notes-copy');
        return { remote: created.remote, token: created.token, read: read.plaintext, forked: forked.name };
      };`,
    });
    await using app = await createTestApp({ root });

    const response = await app.fetch('/repos', { method: 'POST' });
    expect(response.status).toBe(200);
    const created = await response.json<{
      remote: string;
      token: string;
      read: string;
      forked: string;
    }>();
    expect(created.forked).toBe('notes-copy');
    expect(created.remote).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+\//);
    const clone = join(await project({}), 'notes');
    // Asynchronously: the simulator answers Git from this process's event loop.
    await promisify(execFile)(
      'git',
      [
        '-c',
        `http.extraHeader=Authorization: Bearer ${created.read}`,
        'clone',
        created.remote,
        clone,
      ],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 30_000 },
    );
    expect(await readdir(clone)).toContain('.git');
  });
});

describe('the built Worker', () => {
  let root: string;
  let temp: string;
  let original: string;
  const vars = { TEST_KEY: 'test', LIMIT: 7, ENABLED: true, LABEL: 'override' };
  const directories = async () =>
    (await readdir(temp)).filter((name) => name.startsWith('void-test-app-'));

  beforeAll(async () => {
    root = await buildProject(
      {
        'void.config.ts': `export default {
        auth: { providers: ['email'] },
        inference: { bindings: { db: 'DATA', storage: true, ai: true } },
        cloudflare: {
          compatibility_date: '2026-03-24',
          kv_namespaces: [{ binding: 'CACHE', id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', remote: true }],
          oidc_tokens: [{ binding: 'IDENTITY', audience: 'https://example.test', remote: true }],
          federated_credentials: [{
            binding: 'CLOUD', provider: 'aws', region: 'us-east-1',
            role_arn: 'arn:aws:iam::123456789012:role/example', remote: true,
          }],
          vars: { LABEL: 'default', NICKNAMES: 'on' },
        },
      };`,
        'env.ts': `import { boolean, defineEnv, number, string } from 'void/env';
        export default defineEnv({
          TEST_KEY: string(), LIMIT: number().default(1), ENABLED: boolean().default(false),
        });`,
        'auth.ts': `import { defineAuth } from 'void/auth';
        export default defineAuth(({ defaults, env }) => {
          if (env.LOCAL_ONLY) throw new Error('Unexpected local secret');
          const nickname = { type: 'string', required: false };
          return env.NICKNAMES === 'on'
            ? { ...defaults, user: { additionalFields: { nickname } } }
            : defaults;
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
        import { number, string } from 'valibot';
        async function increment(ctx) {
          const count = ((await ctx.storage.get('count')) ?? 0) + 1;
          await ctx.storage.put('count', count);
          return count;
        }
        export default defineRoom({
          messages: { client: string(), server: number() },
          onConnect: async (ctx) => ctx.connection.send(await increment(ctx)),
          actions: { increment },
        });`,
        'routes/visits.ts': `import { getRoom } from 'void/ws/server';
        export const GET = async () => ({ count: await getRoom('/counter').actions.increment() });`,
        'public/hello.txt': 'Hello from assets',
        'public/_headers': '/hello.txt\n  X-Test-Asset: hello\n',
      },
      // The build reads the auth config's env from the shell for its Drizzle schema.
      { NICKNAMES: 'on' },
    );
    original = await readFile(getWorkerConfigPath(root), 'utf8');
    await writeFile(join(root, '.env'), 'TEST_KEY=dotenv\nLOCAL_ONLY=dotenv\n');
    await writeFile(join(root, '.dev.vars'), 'TEST_KEY=dev-vars\n');
    const home = await project({});
    temp = await project({});
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    vi.stubEnv('CI', '1');
    vi.stubEnv('TEST_KEY', 'shell');
    vi.stubEnv(process.platform === 'win32' ? 'TEMP' : 'TMPDIR', temp);
  }, 60_000);

  it('rejects resource overrides and non-finite numbers before starting the server', async () => {
    await expect(createTestApp({ root, vars: { DATA: 'oops' } })).rejects.toThrow(
      /resource binding "DATA"/,
    );
    await expect(createTestApp({ root, vars: { LIMIT: Number.NaN } })).rejects.toThrow(
      /LIMIT.*finite/,
    );
    expect(await directories()).toEqual([]);
  });

  it('cleans up the running server if a migration fails', async () => {
    const bad = join(root, 'db/migrations/0002_bad.sql');
    await writeFile(bad, 'CREATE TABLE (;');
    try {
      await expect(createTestApp({ root, vars })).rejects.toThrow(/migration 0002_bad\.sql failed/);
      expect(await directories()).toEqual([]);
    } finally {
      await rm(bad);
    }
  });

  it('leaves omitted secrets unset even when local credentials exist', async () => {
    await using app = await createTestApp({ root });
    expect(app.env.TEST_KEY).toBeUndefined();
  });

  it('resets after a WebSocket client uses only the URL', async () => {
    await using app = await createTestApp({ root, vars });
    const url = new URL('/counter', app.url);
    url.protocol = 'ws:';
    const socket = new WebSocket(url.href);
    const message = await new Promise<MessageEvent>((resolve, reject) => {
      socket.addEventListener('message', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    socket.close();
    expect(message.data).toBe('1');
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
    expect(await readFile(getWorkerConfigPath(root), 'utf8')).toBe(original);
  });

  it('routes outbound HTTP through Node fetch', async () => {
    await using app = await createTestApp({ root, vars });
    using outbound = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('mocked'));
    expect(await (await app.fetch('/external')).text()).toBe('mocked');
    expect(outbound).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://example.test/upstream' }),
    );
  });

  it('creates a Better Auth session with a field from declared vars and resets both schemas', async () => {
    await using app = await createTestApp({ root, vars });
    expect((await app.fetch('/profile')).status).toBe(401);
    const signUp = await app.fetch('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.url.origin },
      body: JSON.stringify({
        name: 'Ada',
        email: 'ada@example.com',
        password: 'correct horse battery',
        // The declared NICKNAMES var adds this field. `vars` doesn't repeat it.
        nickname: 'Countess',
      }),
    });
    expect(signUp.status, JSON.stringify(app.logs)).toBe(200);
    const users = (app.env.DATA as D1Database).prepare('SELECT nickname FROM user');
    expect(await users.first('nickname')).toBe('Countess');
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
    for (const binding of ['IDENTITY', 'CLOUD']) {
      await expect((app.env[binding] as Fetcher).fetch('https://example.test')).rejects.toThrow(
        'Remote binding is stubbed in createTestApp()',
      );
    }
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
    const visits = async () => (await app.fetch('/visits')).json();
    expect(await visits()).toEqual({ count: 1 });
    expect(await visits()).toEqual({ count: 2 });
    await (previous.DATA as D1Database).prepare('DELETE FROM notes').run();
    await (previous.CACHE as KVNamespace).put('key', 'value');
    await (previous.STORAGE as R2Bucket).put('object', 'data');
    await app.reset();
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
      expect(await directories()).toHaveLength(1);
      expect(await Promise.race([app.reset().then(() => true), setImmediate(false)])).toBe(true);
    } finally {
      await app.dispose();
    }
    await app[Symbol.asyncDispose]();
    expect(await directories()).toEqual([]);
    const message = 'testing: This test app has been disposed.';
    expect(() => app.url).toThrow(message);
    expect(() => app.env).toThrow(message);
    expect(() => app.logs).toThrow(message);
    await expect(app.fetch('/')).rejects.toThrow(message);
    await expect(app.reset()).rejects.toThrow(message);
  });
});
