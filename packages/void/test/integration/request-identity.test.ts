/**
 * Whose request app code runs in: a call of `fetch` from `void/client` to the app itself, and the
 * top of the app's modules, which load when a request first needs them.
 */
import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createPackageFixtureDir,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { createTestApp } from '../../src/testing/index.ts';

const packages = join(import.meta.dirname, '../../..');

type Seen = { user: string | null; name: string; begun: string };
type Called = { before: Seen; inner: Seen; after: Seen };
type Sent = { inner?: { text: string | null; by: Seen }; error?: string; seen: Array<Seen> };

const see = `{
  user: signedIn(),
  name: who.get().name,
  begun: beginRequest(() => who.get().name),
}`;

/** A native Durable Object class that reads D1 and calls a route that does, in no request of Void's. */
const shelf = {
  'src/sessions.ts': `import { env } from 'cloudflare:workers';
/** Where each D1 session of the app started. */
export const starts = [];
export function record() {
  const database = Object.getPrototypeOf(env.DB);
  const { withSession } = database;
  database.withSession = function (start) {
    starts.push(start);
    return withSession.call(this, start);
  };
}
`,
  'routes/books.ts': `import { defineHandler } from 'void';
import { db, sql } from 'void/db';
export const GET = defineHandler(async () => (await db.all(sql\`select 1 as book\`)).length);
`,
  'durable-objects/shelf.ts': `import { DurableObject } from 'cloudflare:workers';
import { beginRequest } from 'void';
import { fetch } from 'void/client';
import { db, sql } from 'void/db';
import { defineDurableObject } from 'void/durable';
import { record, starts } from '../src/sessions.ts';
class ShelfObject extends DurableObject {
  async look() {
    record();
    await db.run(sql\`select 1\`);
    await fetch('/books');
    await beginRequest(() => fetch('/books'));
    return [...new Set(starts)];
  }
}
export const Shelf = defineDurableObject({ class: ShelfObject });
export default Shelf;
`,
  'routes/shelf.ts': `import { defineHandler } from 'void';
import { Shelf } from '../durable-objects/shelf.ts';
export const GET = defineHandler(() => Shelf.get('one').look());
`,
};

/** What the app's auth configuration sees, and what a route it calls does. */
const configuredAuth = {
  'auth.ts': `import { defineAuth } from 'void/auth';
import { seeFromAuth } from './src/from-auth.ts';
export default defineAuth(({ defaults }) => ({
  ...defaults,
  async trustedOrigins(request) {
    if (request?.headers.has('x-see')) await seeFromAuth();
    // Better Auth asks once without a request, as it starts.
    return request ? ['https://partner.example'] : [];
  },
}));
`,
  // `vp dev` loads auth.ts before it has written the files that `void/client` needs.
  'src/from-auth.ts': `import { signedIn } from './user.ts';
export const seenFromAuth = [];
export async function seeFromAuth() {
  const { fetch } = await import('void/client');
  seenFromAuth.push({ here: signedIn(), called: (await fetch('/me')).user });
}
`,
  'routes/seen-from-auth.ts': `import { defineHandler } from 'void';
import { fetch } from 'void/client';
import { seenFromAuth } from '../src/from-auth.ts';
import { signedIn } from '../src/user.ts';
export const POST = defineHandler(async () => ({
  auth: seenFromAuth.splice(0),
  route: { here: signedIn(), called: (await fetch('/me')).user },
}));
`,
  'middleware/02.rewrite.ts': `import { defineMiddleware } from 'void';
import { seenFromAuth } from '../src/from-auth.ts';
export default defineMiddleware((c, next) => {
  if (c.req.path !== '/rewritten') return next();
  seenFromAuth.length = 0;
  return c.rewrite('/seen-from-auth');
});
`,
};

const files = (node: boolean): Record<string, string> => ({
  'package.json': JSON.stringify({ name: 'request-identity', type: 'module' }),
  'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { voidPlugin } from 'void';
export default { plugins: [voidPlugin(), voidReact()] };
`,
  'void.config.ts': node
    ? "export default { target: 'node' };"
    : "export default { auth: { providers: ['email'] }, cloudflare: { compatibility_date: '2026-03-24' } };",
  // Void's auth needs Cloudflare. On Node.js the app only has its own idea of a user.
  'src/user.ts': node
    ? 'export const signedIn = () => null;\n'
    : "import { getUser } from 'void/auth';\nexport const signedIn = () => getUser()?.email ?? null;\n",
  'src/who.ts': `import { beginRequest, requestLocal } from 'void';
import { signedIn } from './user.ts';
export const who = requestLocal(() => ({ name: 'nobody' }));
export const see = () => (${see});
/** The user that the top of each file saw when it loaded. */
export const tops = {};
export function atTop(file) {
  let name = 'no request';
  try { name = who.get().name; } catch {}
  tops[file] = { user: signedIn(), name };
}
`,
  // It loads before the routes, so `void/client` does too.
  'middleware/01.who.ts': `import { defineMiddleware } from 'void';
import { fetch } from 'void/client';
import { who } from '../src/who.ts';
export default defineMiddleware(async (c, next) => {
  who.set({ name: c.req.header('authorization') ?? 'nobody' });
  if (c.req.path === '/from-middleware') return c.json(await fetch('/me'));
  await next();
});
`,
  'routes/me.ts': `import { defineHandler } from 'void';
import { atTop, see } from '../src/who.ts';
atTop('route');
export const GET = defineHandler(() => see());
`,
  'routes/call.ts': `import { defineHandler } from 'void';
import { fetch } from 'void/client';
import { see } from '../src/who.ts';
export const POST = defineHandler(async (c) => {
  const { path, headers } = await c.req.json();
  const before = see();
  const inner = await fetch(path, { headers });
  return { before, inner: typeof inner === 'string' ? JSON.parse(inner) : inner, after: see() };
});
`,
  'routes/stream.ts': `import { defineHandler } from 'void';
import { see } from '../src/who.ts';
export const GET = defineHandler(() => new Response(new ReadableStream({
  async pull(controller) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.enqueue(new TextEncoder().encode(JSON.stringify(see())));
    controller.close();
  },
}, { highWaterMark: 0 })));
`,
  // A byte stream that ends on the `pull()` after its only part.
  'routes/bytes.ts': `import { defineHandler } from 'void';
import { see } from '../src/who.ts';
export const GET = defineHandler(() => {
  let sent = false;
  return new Response(new ReadableStream({
    type: 'bytes',
    pull(controller) {
      if (sent) return controller.close();
      sent = true;
      controller.enqueue(new TextEncoder().encode(JSON.stringify(see())));
    },
  }));
});
`,
  'routes/upload.ts': `import { defineHandler } from 'void';
import { see } from '../src/who.ts';
export const POST = defineHandler(async (c) => {
  if (c.req.query('stop') === undefined) return { text: await c.req.raw.text(), by: see() };
  const parts = c.req.raw.body.getReader();
  await parts.read();
  await parts.cancel('enough');
  return { text: null, by: see() };
});
`,
  // Uploads a body that runs code of this route while `/upload` reads it.
  'routes/send.ts': `import { defineHandler } from 'void';
import { fetch } from 'void/client';
import { see } from '../src/who.ts';
const encode = (value) => new TextEncoder().encode(value);
export const POST = defineHandler(async (c) => {
  const { kind, path, headers } = await c.req.json();
  const seen = [];
  async function* generate() {
    try {
      for (const part of ['1', '2']) {
        seen.push(see());
        yield encode(part);
      }
    } finally {
      seen.push(see());
    }
  }
  const stream = () => new ReadableStream({
    ...(kind === 'byte stream' && { type: 'bytes' }),
    pull(controller) {
      seen.push(see());
      if (seen.length < 3) return controller.enqueue(encode(String(seen.length)));
      if (kind === 'broken') throw new Error('upload broke off');
      controller.close();
    },
    cancel() { seen.push(see()); },
  }, { highWaterMark: 0 });
  const body = kind === 'generator' ? generate() : stream();
  try {
    return { inner: await fetch(path, { method: 'POST', body, headers, retry: 0 }), seen };
  } catch (error) {
    return { error: String(error), seen };
  }
});
`,
  'routes/early.ts': `import { defineHandler } from 'void';
import { who } from '../src/who.ts';
const first = who.get();
export const GET = defineHandler(() => first);
`,
  'routes/tops.ts': `import { defineHandler } from 'void';
import { tops } from '../src/who.ts';
export const GET = defineHandler(() => tops);
`,
  ...(node ? {} : { ...shelf, ...configuredAuth }),
  'pages/layout.tsx': `import { atTop } from '../src/who.ts';
atTop('layout');
export default ({ children }) => <main>{children}</main>;
`,
  'pages/hello.server.ts': `import { defineHandler } from 'void';
import { atTop } from '../src/who.ts';
atTop('page server file');
export const loader = defineHandler(() => ({ greeting: 'hello' }));
`,
  'pages/hello.tsx': `import { atTop } from '../src/who.ts';
atTop('page');
export default ({ greeting }) => <p>{greeting}</p>;
`,
});

async function writeApp(node: boolean): Promise<string> {
  const root = await createPackageFixtureDir(join(packages, 'react'), 'request-identity-');
  for (const [name, source] of Object.entries(files(node))) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), source);
  }
  await mkdir(join(root, 'node_modules/@void'), { recursive: true });
  await symlink(join(packages, 'void'), join(root, 'node_modules/void'), 'junction');
  await symlink(join(packages, 'react'), join(root, 'node_modules/@void/react'), 'junction');
  if (node) {
    // The built server imports it.
    await mkdir(join(root, 'node_modules/@hono'));
    await symlink(
      await realpath(join(packages, '../playground/node-app/node_modules/@hono/node-server')),
      join(root, 'node_modules/@hono/node-server'),
      'junction',
    );
  }
  return root;
}

type RunningApp = {
  origin: string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  stop(): Promise<void>;
};

async function serve(
  root: string,
  command: string,
  args: (port: number) => Array<string>,
): Promise<RunningApp> {
  const server = await startServer(
    (port) =>
      spawnTestServer(command, args(port), {
        cwd: root,
        env: { ...process.env, PORT: String(port), VOID_INSPECTOR_PORT: 'false' },
      }),
    60_000,
  );
  const origin = String(server.base).replace(/\/$/, '');
  return {
    origin,
    fetch: (path, init) => fetch(new URL(path, origin), init),
    stop: () => killChild(server.child),
  };
}

const dev = (root: string) =>
  serve(root, 'vp', (port) => [
    'dev',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
  ]);

const targets: Array<{ target: string; node: boolean; start(root: string): Promise<RunningApp> }> =
  [
    {
      target: 'a built Worker',
      node: false,
      async start(root) {
        await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
        const app = await createTestApp({ root });
        const origin = 'https://app.test';
        return {
          origin,
          fetch: (path, init) => app.fetch(new URL(path, origin), init),
          stop: () => app.dispose(),
        };
      },
    },
    { target: 'vp dev', node: false, start: dev },
    {
      target: 'a built Node.js server',
      node: true,
      async start(root) {
        await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
        return serve(root, process.execPath, () => ['dist/ssr/index.js']);
      },
    },
    { target: 'vp dev on Node.js', node: true, start: dev },
  ];

describe.each(targets)('$target', ({ node, start }) => {
  let root: string;
  let app: RunningApp;
  const cookies: Record<string, string> = { ada: '', bob: '' };

  const headersOf = (name: string): Record<string, string> => ({
    authorization: name,
    ...(node ? {} : { cookie: cookies[name] }),
  });
  const seen = (name: string): Seen => ({
    user: node ? null : `${name}@example.test`,
    name,
    begun: name,
  });
  async function get<T>(path: string, name: string): Promise<T> {
    const response = await app.fetch(path, { headers: headersOf(name) });
    expect(response.status).toBe(200);
    return (await response.json()) as T;
  }
  async function call(
    name: string,
    path: string,
    headers: Record<string, string>,
  ): Promise<Called> {
    const response = await app.fetch('/call', {
      method: 'POST',
      headers: { ...headersOf(name), 'content-type': 'application/json', origin: app.origin },
      body: JSON.stringify({ path, headers }),
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return JSON.parse(text) as Called;
  }

  beforeAll(async () => {
    root = await writeApp(node);
    app = await start(root);
    for (const name of node ? [] : Object.keys(cookies)) {
      const response = await app.fetch('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: app.origin },
        body: JSON.stringify({
          email: `${name}@example.test`,
          password: 'correct-horse-battery-staple',
          name,
        }),
      });
      expect(response.status, await response.text()).toBe(200);
      cookies[name] = response.headers
        .getSetCookie()
        .map((value) => value.split(';', 1)[0])
        .join('; ');
    }
  }, 120_000);

  afterAll(async () => {
    await app?.stop();
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('loads a route, page, layout and page server file outside the request that needs them', async () => {
    await get('/me', 'ada');
    expect((await app.fetch('/hello', { headers: headersOf('bob') })).status).toBe(200);
    const outside = { user: null, name: 'no request' };
    expect(await get('/tops', 'bob')).toEqual({
      route: outside,
      'page server file': outside,
      page: outside,
      layout: outside,
    });
  });

  it('calls a route from middleware', async () => {
    expect(await get('/from-middleware', 'ada')).toEqual(seen('ada'));
  });

  it('answers each request for a file whose top reads a request local with an error', async () => {
    for (const status of [500, 500]) {
      expect((await app.fetch('/early')).status).toBe(status);
    }
    expect((await app.fetch('/me')).status).toBe(200);
  });

  it.each(['/me', '/stream', '/bytes'])(
    'runs a call of %s without credentials for the visitor',
    async (path) => {
      const ada = seen('ada');
      expect(await call('ada', path, {})).toEqual({ before: ada, inner: ada, after: ada });
    },
  );

  it.each(['/me', '/stream', '/bytes'])(
    'runs a call of %s with other credentials for their user, and keeps the visitor',
    async (path) => {
      for (const [visitor, other] of [
        ['bob', 'ada'],
        ['ada', 'bob'],
      ]) {
        const own = seen(visitor);
        expect(await call(visitor, path, headersOf(other))).toEqual({
          before: own,
          inner: seen(other),
          after: own,
        });
      }
    },
  );

  // Only Void's auth on Cloudflare signs in with cookies.
  it.skipIf(node)('runs a call for the user that the request is signed in as', async () => {
    const send = async (origin: string): Promise<Called> => {
      const response = await app.fetch('/call', {
        method: 'POST',
        headers: { ...headersOf('ada'), 'content-type': 'application/json', origin },
        body: JSON.stringify({ path: '/me', headers: {} }),
      });
      return response.json<Called>();
    };
    const ada = seen('ada');
    expect(await send(app.origin)).toEqual({ before: ada, inner: ada, after: ada });
    // The app reads its Authorization header itself.
    const nobody = { ...ada, user: null };
    expect(await send('https://other.example')).toEqual({
      before: nobody,
      inner: nobody,
      after: nobody,
    });
  });

  it.skipIf(node)('calls for nobody until auth has decided who is signed in', async () => {
    type SeenFromAuth = { here: string | null; called: string | null };
    const send = async (path: string, origin: string) => {
      const response = await app.fetch(path, {
        method: 'POST',
        headers: { cookie: cookies.ada, origin, 'x-see': '1' },
      });
      expect(response.status).toBe(200);
      return response.json<{ auth: Array<SeenFromAuth>; route: SeenFromAuth }>();
    };
    const ada = { here: 'ada@example.test', called: 'ada@example.test' };
    const nobody = { here: null, called: null };
    const trusted = await send('/seen-from-auth', 'https://partner.example');
    expect(trusted.auth[0]).toEqual(nobody);
    expect(trusted.route).toEqual(ada);
    const other = await send('/seen-from-auth', 'https://other.example');
    expect(other.auth.length).toBeGreaterThan(0);
    expect(other.auth).toEqual(other.auth.map(() => nobody));
    expect(other.route).toEqual(nobody);

    // A rewrite looks the user up again. The request keeps the first decision until then.
    const rewritten = await send('/rewritten', 'https://partner.example');
    expect(rewritten.auth[0]).toEqual(ada);
    expect(rewritten.route).toEqual(ada);
  });

  it.skipIf(node)(
    'reads the D1 primary in a route that a native Durable Object class calls, as the class does',
    async () => {
      expect(await get('/shelf', 'ada')).toEqual(['first-primary']);
    },
  );

  it('reads the body that a call uploads as the visitor, whoever the call is for', async () => {
    const send = async (kind: string, path: string): Promise<Sent> => {
      const response = await app.fetch('/send', {
        method: 'POST',
        headers: { ...headersOf('ada'), 'content-type': 'application/json', origin: app.origin },
        body: JSON.stringify({ kind, path, headers: headersOf('bob') }),
      });
      const text = await response.text();
      expect(response.status, text).toBe(200);
      return JSON.parse(text) as Sent;
    };
    const ada = seen('ada');
    const by = seen('bob');
    for (const kind of ['stream', 'byte stream', 'generator']) {
      expect(await send(kind, '/upload'), kind).toEqual({
        inner: { text: '12', by },
        seen: [ada, ada, ada],
      });
      expect(await send(kind, '/upload?stop'), kind).toEqual({
        inner: { text: null, by },
        seen: [ada, ada],
      });
    }
    const broken = await send('broken', '/upload');
    expect(broken.error).toBeTruthy();
    expect(broken.seen).toEqual([ada, ada, ada]);
  });

  it('keeps two visitors apart who call as each other at the same time', async () => {
    const [ada, bob] = await Promise.all([
      call('ada', '/stream', headersOf('bob')),
      call('bob', '/stream', headersOf('ada')),
    ]);
    expect(ada).toEqual({ before: seen('ada'), inner: seen('bob'), after: seen('ada') });
    expect(bob).toEqual({ before: seen('bob'), inner: seen('ada'), after: seen('bob') });
  });
});
