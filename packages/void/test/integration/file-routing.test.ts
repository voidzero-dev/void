import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type spawn from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';
import type { RoutingConfig } from '../../src/config.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');
const REVALIDATE = 'public, max-age=0, must-revalidate';

const page = (name: string) =>
  `export default function Page() { return <main>page ${name}</main>; }\n`;

/** One app with a file beside everything that could answer in its place. */
const sources: Record<string, string> = {
  'middleware/01.guard.ts': `import { defineMiddleware } from 'void';
export const paths = ['/account/**', '/@me/**'];
export default defineMiddleware(async (c, next) => {
  if (!c.req.header('X-Signed-In')) return c.text('sign in', 401);
  await next();
  if (c.req.header('X-Refuse')) c.res = c.text('refused', 403);
});
`,
  'pages/index.tsx': page('home'),
  'pages/[...slug].tsx': page('any'),
  'pages/[...slug].server.ts': `export const action = (c) => c.text('action');\n`,
  'pages/assets/list/[id].tsx': page('list'),
  'routes/files/[name].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('route ' + c.req.param('name')));
`,
  'public/robots.txt': 'file robots',
  'public/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'public/LICENSE': 'file license',
  'public/terms.html': 'file terms',
  'public/help/index.html': 'file help',
  'public/files/a.txt': 'file a',
  'public/a b.txt': 'file space',
  'public/@scope/pkg.txt': 'file scope',
  'public/account/welcome.txt': 'file welcome',
  'public/@me/notes.txt': 'file notes',
  'public/ruled.txt': 'file ruled',
};

type FileRoutingCase = {
  path: string;
  init?: { method?: string; headers?: Record<string, string> };
  status: number;
  /** What the answer contains, which says who gave it. */
  body?: string;
  /** What the answer doesn't contain. */
  lacks?: string;
  type?: string | null;
  location?: string;
  /** Only in a build. In dev the browser always asks again. */
  cache?: string | null;
  rule?: string;
};

const signedIn = { headers: { 'X-Signed-In': '1' } };

/** The same request gets the same answer on every target. A difference belongs in the docs. */
const cases: Array<FileRoutingCase> = [
  // Files answer before pages and routes with a parameter.
  {
    path: '/robots.txt',
    status: 200,
    body: 'file robots',
    type: 'text/plain; charset=utf-8',
    cache: REVALIDATE,
  },
  { path: '/icon.svg', status: 200, body: '<svg', type: 'image/svg+xml', cache: REVALIDATE },
  { path: '/LICENSE', status: 200, body: 'file license', cache: REVALIDATE },
  { path: '/files/a.txt', status: 200, body: 'file a', cache: REVALIDATE },
  { path: '/files/b.txt', status: 200, body: 'route b.txt' },
  { path: '/docs/v1.2', status: 200, body: 'page any' },
  { path: '/', status: 200, body: 'page home' },
  // One spelling of each file answers, and the others lead to it.
  { path: '/terms', status: 200, body: 'file terms', type: 'text/html; charset=utf-8' },
  { path: '/terms.html?a=1', status: 307, location: '/terms?a=1' },
  { path: '/terms/', status: 307, location: '/terms' },
  { path: '/help/', status: 200, body: 'file help' },
  { path: '/help', status: 307, location: '/help/' },
  { path: '/a%20b.txt', status: 200, body: 'file space' },
  { path: '/%40scope/pkg.txt', status: 200, body: 'file scope' },
  { path: '/@scope/pkg.txt', status: 307, location: '/%40scope/pkg.txt' },
  { path: '//robots.txt', status: 307, location: '/robots.txt' },
  { path: '/ROBOTS.TXT', status: 200, body: 'page any' },
  // Other methods.
  { path: '/robots.txt', init: { method: 'HEAD' }, status: 200, type: 'text/plain; charset=utf-8' },
  { path: '/robots.txt', init: { method: 'POST' }, status: 405 },
  { path: '/files/a.txt', init: { method: 'DELETE' }, status: 405 },
  // Middleware comes first, however the path is spelled.
  { path: '/account/welcome.txt', status: 401, body: 'sign in' },
  { path: '/account/welcome.txt', init: { method: 'POST' }, status: 401 },
  { path: '/account%2Fwelcome.txt', status: 401 },
  { path: '/%61ccount/welcome.txt', status: 401 },
  { path: '/%40me/notes.txt', status: 401 },
  { path: '/@me/notes.txt', status: 401 },
  { path: '//account/welcome.txt', status: 307, location: '/account/welcome.txt' },
  {
    path: '/account/welcome.txt',
    init: signedIn,
    status: 200,
    body: 'file welcome',
    cache: REVALIDATE,
  },
  {
    path: '/account/welcome.txt',
    init: { headers: { 'X-Signed-In': '1', 'X-Refuse': '1' } },
    status: 403,
    body: 'refused',
    cache: null,
  },
  // A script of an older version is missing, and no rule may make that last.
  { path: '/assets/client-old.js', status: 404, cache: 'no-store' },
  // Only a page that is itself in the folder answers there, whatever the name looks like.
  { path: '/assets/client-old.js', init: { method: 'POST' }, status: 404, cache: 'no-store' },
  { path: '/assets/overview', status: 404, cache: 'no-store' },
  { path: '/assets/.draft/edit', status: 404, cache: 'no-store' },
  { path: '/assets/list/v1.2', status: 200, body: 'page list' },
  { path: '/assets/', status: 200, body: 'page any' },
  { path: '/overview', init: { method: 'POST' }, status: 200, body: 'action' },
  // Header rules.
  {
    path: '/ruled.txt',
    status: 200,
    body: 'file ruled',
    cache: 'public, max-age=60',
    rule: 'named',
  },
  { path: '/ruled.md', status: 200, body: 'page any', rule: 'named' },
  { path: '/terms', status: 200, body: 'file terms', rule: 'page' },
  { path: '/help', status: 307, location: '/help/', rule: 'moved' },
  // A rewrite that names an HTML file keeps the visitor's URL.
  { path: '/legal', status: 200, body: 'file terms' },
];

type FileRoutingTarget = 'cloudflare' | 'node';

/** Builds an app and starts it both ways: the built one, and the dev server. */
function serveApp(
  target: FileRoutingTarget,
  app: {
    files: Record<string, string>;
    routing: RoutingConfig;
    /** The client output of an app without pages, which a Node.js build leaves to the app. */
    nodeClient?: Record<string, string>;
  },
) {
  let fixture: IsolatedPlayground;
  const children: Array<ReturnType<typeof spawn>> = [];
  const servers = new Map<'dev' | 'production', string>();

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(repository, 'playground/node-app');
    const write = async (file: string, content: string) => {
      await mkdir(dirname(join(fixture.root, file)), { recursive: true });
      await writeFile(join(fixture.root, file), content);
    };
    for (const folder of ['pages', 'routes', 'middleware', 'public']) {
      await rm(join(fixture.root, folder), { recursive: true, force: true });
    }
    await write(
      'void.config.ts',
      renderVoidConfig({ ...readConfig(fixture.root), target, routing: app.routing }),
    );
    await Promise.all(Object.entries(app.files).map(async ([file, source]) => write(file, source)));
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
    if (target === 'node') {
      for (const [file, content] of Object.entries(app.nodeClient ?? {})) {
        await write(`dist/client/${file}`, content);
      }
    }
    // One after the other: both open the same local database when they start.
    for (const mode of ['dev', 'production'] as const) {
      const built = target === 'node' && mode === 'production';
      const server = await startServer((port) => {
        const child = spawnTestServer(
          built ? process.execPath : 'vp',
          built
            ? ['dist/ssr/index.js']
            : [
                mode === 'dev' ? 'dev' : 'preview',
                '--host',
                '127.0.0.1',
                '--port',
                String(port),
                '--strictPort',
              ],
          {
            cwd: fixture.root,
            env: { ...process.env, VOID_INSPECTOR_PORT: 'false', PORT: String(port) },
          },
        );
        children.push(child);
        return child;
      }, 30_000);
      await (await fetch(server.base)).text();
      servers.set(mode, server.base);
    }
  }, 120_000);

  afterAll(async () => {
    await Promise.all(children.map(async (child) => killChild(child)));
    await fixture?.cleanup();
  });
  return {
    servers,
    get root() {
      return fixture.root;
    },
  };
}

function checkCases(
  servers: ReadonlyMap<'dev' | 'production', string>,
  table: ReadonlyArray<FileRoutingCase>,
): void {
  describe.each(['production', 'dev'] as const)('in %s', (mode) => {
    it.each(
      table.map((entry) => ({
        ...entry,
        method: entry.init?.method ?? 'GET',
        request: JSON.stringify(entry.init?.headers ?? {}),
      })),
    )(
      '$method $path $request',
      async ({ path, init, method: _method, request: _request, ...expected }) => {
        const response = await fetch(servers.get(mode)! + path, {
          redirect: 'manual',
          ...init,
          headers: { Origin: servers.get(mode)!, ...init?.headers },
        });
        const body = await response.text();
        expect(response.status, body).toBe(expected.status);
        if (expected.body !== undefined) {
          expect(body).toContain(expected.body);
        }
        if (expected.lacks !== undefined) {
          expect(body).not.toContain(expected.lacks);
        }
        if (expected.location !== undefined) {
          expect(response.headers.get('Location')).toBe(expected.location);
        }
        if (expected.type !== undefined) {
          // Vite writes no space before the charset.
          expect(response.headers.get('Content-Type')?.replace(/;\s*/, '; ')).toBe(expected.type);
        }
        if (expected.rule !== undefined) {
          expect(response.headers.get('X-Rule')).toBe(expected.rule);
        }
        if (expected.cache !== undefined && mode === 'production') {
          expect(response.headers.get('Cache-Control')).toBe(expected.cache);
        }
      },
    );
  });
}

describe.each(['cloudflare', 'node'] as const)('files, routes and pages on %s', (target) => {
  const app = serveApp(target, {
    files: sources,
    routing: {
      headers: {
        '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
        '/ruled.:extension': ['X-Rule: named'],
        '/ruled.txt': ['Cache-Control: public, max-age=60'],
        '/terms': ['X-Rule: page'],
        '/help': ['X-Rule: moved'],
      },
      rewrites: { '/legal': '/terms.html' },
    },
  });
  const { servers } = app;
  checkCases(servers, cases);

  it('keeps a script for a year and asks again for a public file', async () => {
    const base = servers.get('production')!;
    const [script] = (await readdir(join(app.root, 'dist/client/assets'))).filter((file) =>
      file.endsWith('.js'),
    );
    for (const [path, cache] of [
      [`/assets/${script}`, 'public, max-age=31536000, immutable'],
      ['/robots.txt', REVALIDATE],
    ]) {
      const first = await fetch(base + path);
      await first.text();
      expect(first.headers.get('Cache-Control'), path).toBe(cache);
      const again = await fetch(base + path, {
        headers: { 'If-None-Match': first.headers.get('ETag')! },
      });
      expect(again.status, path).toBe(304);
      expect(await again.text(), path).toBe('');
    }
  });

  it('follows files that are added and removed in dev', async () => {
    const base = servers.get('dev')!;
    const file = join(app.root, 'public/late.txt');
    const get = async () => (await fetch(`${base}/late.txt`)).text();
    expect(await get()).toContain('page any');
    await writeFile(file, 'file late');
    await expect.poll(get, { timeout: 10_000 }).toBe('file late');
    await rm(file);
    await expect.poll(get, { timeout: 10_000 }).toContain('page any');
  });

  it('shows a conflict in dev until it is gone, and stops a build with it', async () => {
    const base = servers.get('dev')!;
    const file = join(app.root, 'pages/robots.txt.tsx');
    const get = async () => (await fetch(`${base}/`)).text();
    await writeFile(file, page('robots'));
    try {
      await expect.poll(get, { timeout: 10_000 }).toContain('/robots.txt has two answers:');
      const build = execFileAsync('vp', ['build'], {
        cwd: app.root,
        stdio: 'pipe',
        timeout: 60_000,
      });
      await expect(build).rejects.toThrow(
        /\/robots\.txt has two answers:\s+public\/robots\.txt\s+pages\/robots\.txt\.tsx/,
      );
    } finally {
      await rm(file);
    }
    await expect.poll(get, { timeout: 10_000 }).toContain('page home');
  });
});

const asked = (destination: string) => ({ headers: { 'Sec-Fetch-Dest': destination } });

const api = {
  'routes/api/hello.ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('route hello'));
`,
  'vite.config.ts': `import { voidPlugin } from 'void';
export default { plugins: [voidPlugin()] };
`,
};

/** Who gets the page of a path that nothing answers. No cache keeps it, whatever a rule says. */
const missing = (body: string, status: number): Array<FileRoutingCase> => [
  { path: '/settings', init: asked('document'), status, body, cache: 'no-store' },
  // Link previews and curl don't say what they need.
  { path: '/settings', status, body },
  { path: '/settings', init: { headers: { Accept: 'application/json' } }, status, body },
  { path: '/settings', init: asked('iframe'), status, body },
  { path: '/settings', init: { method: 'HEAD' }, status },
  { path: '/u/john.doe', status, body },
  { path: '/old-script.js', status, body, cache: 'no-store' },
];
/** Who gets a plain 404 instead. */
const refused: Array<FileRoutingCase> = [
  ...['empty', 'image', 'script', 'style'].map((kind) => ({
    path: '/settings',
    init: asked(kind),
    status: 404,
    lacks: '<',
  })),
  { path: '/old-script.js', init: asked('script'), status: 404, cache: 'no-store' },
  { path: '/api/nope', init: asked('document'), status: 404 },
  { path: '/settings', init: { method: 'POST' }, status: 404 },
  { path: '/assets/old.js', status: 404, cache: 'no-store' },
  { path: '/assets/old', init: asked('document'), status: 404, cache: 'no-store' },
];

describe.each(['cloudflare', 'node'] as const)('a path without a file on %s', (target) => {
  describe('in a single-page app', () => {
    const { servers } = serveApp(target, {
      files: {
        ...api,
        'index.html':
          '<!doctype html><title>shell</title><script type="module" src="/src/m.js"></script>',
        'src/m.js': 'console.log(1);',
        'public/robots.txt': 'file robots',
      },
      nodeClient: { 'index.html': '<title>shell</title>', 'robots.txt': 'file robots' },
      routing: {
        headers: {
          '/settings': ['X-Rule: page'],
          '/*.js': ['Cache-Control: public, max-age=31536000, immutable'],
        },
      },
    });
    checkCases(servers, [
      { path: '/', init: asked('document'), status: 200, body: 'shell', cache: REVALIDATE },
      { path: '/robots.txt', status: 200, body: 'file robots' },
      { path: '/api/hello', status: 200, body: 'route hello' },
      { path: '/settings', status: 200, rule: 'page' },
      ...missing('shell', 200),
      ...refused,
    ]);
  });

  describe('in an app with pages', () => {
    const { servers } = serveApp(target, {
      files: { 'pages/index.tsx': page('home'), 'pages/_not-found.tsx': page('missing') },
      routing: {
        headers: { '/*.js': ['Cache-Control: public, max-age=31536000, immutable'] },
      },
    });
    checkCases(servers, [...missing('page missing', 404), ...refused]);
  });

  describe('with a 404 page', () => {
    const { servers } = serveApp(target, {
      files: {
        ...api,
        'public/404.html': 'closest root',
        'public/docs/404.html': 'closest docs',
      },
      nodeClient: { '404.html': 'closest root', 'docs/404.html': 'closest docs' },
      routing: { notFound: '404-page' },
    });
    checkCases(servers, [
      { path: '/docs/a/b', status: 404, body: 'closest docs' },
      ...missing('closest root', 404),
      ...refused,
    ]);
  });
});
