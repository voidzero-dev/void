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
  'public/moved.txt': 'file moved',
  'public/old.htm': 'file htm',
  'public/BIG.HTML': 'file big',
  // Answers only where nothing else does.
  'public/_redirects': '/v/* /robots.txt 200',
  'public/.env': 'SECRET=1',
  'public/draft.txt': 'file draft',
  'public/.assetsignore': 'draft.txt',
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
  // Only `.html` has a URL without the ending.
  { path: '/old.htm', status: 200, body: 'file htm', type: 'text/html; charset=utf-8' },
  { path: '/BIG.HTML', status: 200, body: 'file big', type: 'text/html; charset=utf-8' },
  { path: '/v/1.2', status: 200, body: 'page any' },
  // Files that no deploy sends.
  { path: '/.env', status: 200, body: 'page any' },
  { path: '/draft.txt', status: 200, body: 'page any' },
  { path: '/.assetsignore', status: 200, body: 'page any' },
  { path: '/moved.txt', status: 302, location: '/robots.txt' },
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
  modes: ReadonlyArray<'dev' | 'production'> = ['production', 'dev'],
): void {
  describe.each(modes)('in %s', (mode) => {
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
          // A page's redirect has the whole URL.
          const location = response.headers.get('Location')?.replace(servers.get(mode)!, '');
          expect(location).toBe(expected.location);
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
          if (expected.cache === 'no-store') {
            expect(response.headers.get('CDN-Cache-Control')).toBeNull();
          }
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
        '/assets/*': [
          'Cache-Control: public, max-age=31536000, immutable',
          'CDN-Cache-Control: public, max-age=31536000',
        ],
        '/ruled.:extension': ['X-Rule: named'],
        '/ruled.txt': ['Cache-Control: public, max-age=60'],
        '/terms': ['X-Rule: page'],
        '/help': ['X-Rule: moved'],
      },
      rewrites: { '/legal': '/terms.html' },
      redirects: { '/moved.txt': '/robots.txt' },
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

/** Files at the URLs of routes and pages that check who asks, each in another way. */
const checks: Record<string, string> = {
  'src/guard.ts': `import { defineHandler, defineMiddleware } from 'void';
export const auth = defineMiddleware(async (c, next) => {
  if (!c.req.header('X-Signed-In')) return c.text('sign in to ' + c.req.param('name'), 401);
  await next();
});
export const guard = (handler) => defineHandler(auth, handler);
export const GET = defineHandler(auth, (c) => c.text('route'));
export const loader = defineHandler(auth, () => ({}));
`,
  'middleware/01.shout.ts': `import { defineMiddleware } from 'void';
export const paths = ['/shout/**'];
export default defineMiddleware(async (c, next) => {
  c.header('X-Early', 'kept');
  await next();
  c.res = new Response((await c.res.text()).toUpperCase(), c.res);
  c.header('X-Rule', c.res.headers.get('X-Early') ?? 'lost');
});
`,
  'routes/direct/[name].ts': `import { defineHandler } from 'void';
import { auth } from '../../src/guard.ts';
export const GET = defineHandler(auth, (c) => c.text('route'));
`,
  'routes/exported/[name].ts': `export { GET } from '../../src/guard.ts';\n`,
  'routes/imported/[name].ts': `import { GET } from '../../src/guard.ts';\nexport { GET };\n`,
  'routes/wrapped/[name].ts': `import { guard } from '../../src/guard.ts';
export const GET = guard((c) => c.text('route'));
`,
  'routes/namespace/[name].ts': `import * as v from 'void';
import { auth } from '../../src/guard.ts';
export const GET = v.defineHandler(auth, (c) => c.text('route'));
`,
  'routes/team/_middleware.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  await next();
  c.header('X-Rule', 'team');
});
`,
  'routes/team/[org]/[file].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('route'));
`,
  'src/refuse.ts': `import { defineMiddleware } from 'void';
export const refuse = defineMiddleware(async (c, next) => {
  if (!c.req.header('X-Signed-In')) return c.notFound();
  await next();
});
`,
  'middleware/02.members.ts': `export const paths = ['/members/**', '/assets/members/**', '/src/refuse.ts'];
export { refuse as default } from '../src/refuse.ts';
`,
  'routes/closed/[name].ts': `import { defineHandler } from 'void';
import { refuse } from '../../src/refuse.ts';
export const GET = defineHandler(refuse, (c) => c.text('route'));
`,
  'pages/hidden/[name].tsx': page('hidden'),
  'pages/hidden/[name].server.ts': `import { defineHandler } from 'void';
import { refuse } from '../../src/refuse.ts';
export const loader = defineHandler(refuse, () => ({}));
`,
  'pages/index.tsx': page('home'),
  'pages/account/[name].tsx': page('account'),
  'pages/account/[name].server.ts': `export { loader } from '../../src/guard.ts';\n`,
  'pages/emitted/[name].tsx': page('emitted'),
  'pages/emitted/[name].server.ts': `import { defineHandler } from 'void';
import { auth } from '../../src/guard.ts';
export const loader = defineHandler(auth, () => ({}));
`,
  // Middleware for every page, which only logs.
  'pages/[...slug].tsx': page('any'),
  'pages/[...slug].server.ts': `import { defineHandler } from 'void';
export const loader = defineHandler(async (c, next) => {
  await next();
  c.header('X-Rule', 'logged');
}, () => ({}));
`,
  'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
const emit = {
  name: 'emit',
  applyToEnvironment: (environment) => environment.name === 'client',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'emitted/data.json', source: '"file emitted"' });
  },
};
// Files in the project that only this plugin knows.
const made = { '/made/theme.css': 'main { color: teal }', '/made/start.ts': 'console.log("file made")' };
const makeUp = {
  name: 'make-up',
  // Vite adds a query to a stylesheet of a link.
  resolveId: (id) => (id.split('?')[0] in made ? import.meta.dirname + id : undefined),
  load: (id) =>
    // Vite also asks for the URL itself when no plugin resolves it.
    id === '/made/loaded.ts'
      ? 'console.log("file loaded")'
      : made[id.slice(import.meta.dirname.length).split('?')[0]],
};
export default defineConfig({ plugins: [voidPlugin(), voidReact(), emit, makeUp] });
`,
  'public/favicon.ico': 'file icon',
  'public/shout/a.txt': 'file shout',
  'public/team/void/a.txt': 'file team',
  'public/account/b.html': 'file html',
  'public/assets/pub.txt': 'file assets',
  ...Object.fromEntries(
    ['closed', 'hidden', 'members', 'assets/members'].map((folder) => [
      `public/${folder}/a.txt`,
      `file ${folder}`,
    ]),
  ),
  ...Object.fromEntries(
    ['direct', 'exported', 'imported', 'wrapped', 'namespace', 'account'].map((folder) => [
      `public/${folder}/a.txt`,
      `file ${folder}`,
    ]),
  ),
};

const asked = (destination: string) => ({ headers: { 'Sec-Fetch-Dest': destination } });

const checkedFiles: Array<FileRoutingCase> = [
  ...['direct', 'exported', 'imported', 'wrapped', 'namespace', 'account'].flatMap((folder) => [
    { path: `/${folder}/a.txt`, status: 401, body: 'sign in to a.txt' },
    { path: `/${folder}/a.txt`, init: signedIn, status: 200, body: `file ${folder}` },
  ]),
  { path: '/direct/a.txt', init: { method: 'HEAD' }, status: 401 },
  { path: '/direct/%61.txt', status: 401 },
  { path: '/direct//a.txt', status: 307, location: '/direct/a.txt' },
  { path: '/direct/b.txt', init: signedIn, status: 200, body: 'route' },
  // The redirect to a file's own URL would say that it exists.
  { path: '/account/b.html', status: 401 },
  { path: '/account/b', status: 401 },
  { path: '/account/b.html', init: signedIn, status: 307, location: '/account/b' },
  { path: '/account/b', init: signedIn, status: 200, body: 'file html' },
  // Middleware that lets everyone through.
  { path: '/team/void/a.txt', status: 200, body: 'file team', rule: 'team', cache: REVALIDATE },
  { path: '/favicon.ico', status: 200, body: 'file icon', rule: 'logged', cache: REVALIDATE },
  { path: '/favicon.ico', init: asked('image'), status: 200, body: 'file icon', rule: 'logged' },
  { path: '/other', status: 200, body: 'page any', rule: 'logged' },
  // Middleware that changes the file. Its headers are about other bytes.
  { path: '/shout/a.txt', status: 200, body: 'FILE SHOUT', cache: null, rule: 'kept' },
  // A check that refuses with `c.notFound()`, in a route, a page and `middleware/`.
  ...['closed', 'hidden', 'members', 'assets/members'].flatMap((folder) => [
    { path: `/${folder}/a.txt`, status: 404, lacks: 'file' },
    { path: `/${folder}/a.txt`, init: signedIn, status: 200, body: `file ${folder}` },
  ]),
  // The page's own middleware also runs for a public file in the build's folder.
  { path: '/assets/pub.txt', status: 200, body: 'file assets', rule: 'logged' },
];

/** Files that a Vite plugin makes up, as a page in dev loads them. A build bundles them. */
const madeUpFiles: Array<FileRoutingCase> = [
  {
    path: '/made/theme.css',
    init: { headers: { 'Sec-Fetch-Dest': 'style', Accept: 'text/css,*/*;q=0.1' } },
    status: 200,
    body: 'teal',
    // A module that adds the style has this.
    lacks: 'import',
  },
  { path: '/made/start.ts', init: asked('script'), status: 200, body: 'file made' },
  { path: '/made/start.ts?t=1766700000000', init: asked('script'), status: 200, body: 'file made' },
  // Plain HTTP to another host, where the browser doesn't say what it needs.
  {
    path: '/made/start.ts',
    init: { headers: { Referer: 'http://192.0.2.1/other' } },
    status: 200,
    body: 'file made',
  },
  { path: '/made/loaded.ts', init: asked('script'), status: 200, body: 'file loaded' },
  // Code fetches a `.wasm` file, for example.
  { path: '/made/start.ts', init: asked('empty'), status: 200, body: 'file made' },
  { path: '/made/missing.ts', init: asked('empty'), status: 200, body: 'page any' },
  { path: '/made/start.ts', init: asked('document'), status: 200, body: 'page any' },
  // Middleware can refuse a file of the project too.
  { path: '/src/refuse.ts', init: asked('script'), status: 404, lacks: 'defineMiddleware' },
  { path: '/made/missing.ts', init: asked('script'), status: 200, body: 'page any' },
];

const api = {
  'routes/api/hello.ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('route hello'));
`,
  'routes/item/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('no item', 404));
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
const itemRequests: Array<Pick<FileRoutingCase, 'path' | 'init'>> = [
  { path: '/item/1.js' },
  { path: '/item/1' },
  { path: '/item/1', init: { headers: { Accept: '*/*' } } },
  { path: '/item/1', init: asked('empty') },
  {
    path: '/item/1',
    init: { headers: { 'Sec-Fetch-Dest': 'document', Accept: 'text/html,*/*;q=0.8' } },
  },
];
/** A route that answers 404 itself keeps that answer. */
const ownNotFound = itemRequests.map((request) => ({ ...request, status: 404, body: 'no item' }));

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

describe.each(['cloudflare', 'node'] as const)('files behind a route on %s', (target) => {
  const app = serveApp(target, { files: checks, routing: {} });
  checkCases(app.servers, checkedFiles);
  checkCases(app.servers, madeUpFiles, ['dev']);

  it('checks a file that a build plugin wrote, and names it in a conflict', async () => {
    const url = `${app.servers.get('production')}/emitted/data.json`;
    const refused = await fetch(url);
    expect(refused.status).toBe(401);
    await refused.text();
    expect(await (await fetch(url, signedIn)).text()).toBe('"file emitted"');
    await rm(join(app.root, 'pages/emitted'), { recursive: true });
    await writeFile(join(app.root, 'pages/emitted.json.tsx'), page('conflict'));
    await writeFile(
      join(app.root, 'vite.config.ts'),
      checks['vite.config.ts'].replace('emitted/data.json', 'emitted.json'),
    );
    await expect(
      execFileAsync('vp', ['build'], { cwd: app.root, stdio: 'pipe', timeout: 60_000 }),
    ).rejects.toThrow('dist/client/emitted.json, which a build plugin wrote');
  });

  describe('with trailingSlash', () => {
    const { servers } = serveApp(target, {
      files: {
        'src/guard.ts': checks['src/guard.ts'],
        'pages/index.tsx': page('home'),
        'pages/account/[name].tsx': page('account'),
        'pages/account/[name].server.ts': checks['pages/account/[name].server.ts'],
        'public/account/a.txt': 'file account',
      },
      routing: { trailingSlash: true },
    });
    checkCases(servers, [
      { path: '/account/a.txt', status: 401, body: 'sign in to a.txt' },
      { path: '/account/a.txt', init: signedIn, status: 200, body: 'file account' },
      { path: '/account/ada', status: 301, location: '/account/ada/' },
      { path: '/account/ada/', status: 401 },
      { path: '/account/ada/', init: signedIn, status: 200, body: 'page account' },
      { path: '/logo.png', status: 404, cache: 'no-store' },
    ]);
  });
});

describe.each(['cloudflare', 'node'] as const)(
  'a page in the folder of the build on %s',
  (target) => {
    const app = serveApp(target, {
      files: {
        'middleware/01.log.ts': 'export default (c, next) => next();\n',
        'pages/index.tsx': page('home'),
        'pages/assets/[id].tsx': page('asset'),
      },
      routing: {},
    });

    it('answers for its own URLs, not for a script', async () => {
      const base = app.servers.get('production')!;
      const scripts = await readdir(join(app.root, 'dist/client/assets'));
      expect(scripts.length).toBeGreaterThan(0);
      for (const script of scripts) {
        const response = await fetch(`${base}/assets/${script}`);
        expect(await response.text(), script).not.toContain('<!doctype');
        expect(response.headers.get('Cache-Control'), script).toBe(
          'public, max-age=31536000, immutable',
        );
      }
      expect(await (await fetch(`${base}/assets/v1.2`)).text()).toContain('page asset');
    });
  },
);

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
      ...ownNotFound,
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
      ...ownNotFound,
      ...refused,
    ]);
  });
});
