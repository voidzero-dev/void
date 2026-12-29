import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

export const REVALIDATE = 'public, max-age=0, must-revalidate';

export const page = (name: string) =>
  `export default function Page() { return <main>page ${name}</main>; }\n`;

/** Longer than a line of Cloudflare's `_headers` can be, as a Content-Security-Policy with hashes is. */
const LONG_HEADER = 'long '.repeat(450).trim();

/** One app with a file beside everything that could answer in its place. */
const sources: Record<string, string> = {
  'middleware/01.guard.ts': `import { defineMiddleware } from 'void';
export const paths = ['/account/**', '/@me/**', '/plans', '/manual/'];
export default defineMiddleware(async (c, next) => {
  if (!c.req.header('X-Signed-In')) return c.text('sign in', 401);
  await next();
  if (c.req.header('X-Refuse')) c.res = c.text('refused', 403);
});
`,
  'middleware/02.tag.ts': `import { etag } from 'hono/etag';
export const paths = ['/tagged/**'];
export default etag();
`,
  'public/tagged/a.txt': 'file tagged',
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
  // A page beside a file that has its URL, and another file with the same bytes as the page.
  'public/guide': 'file alone',
  'public/guide.html': 'file guide page',
  'public/copy.txt': 'file guide page',
  'public/a b.txt': 'file space',
  'public/@scope/pkg.txt': 'file scope',
  'public/account/welcome.txt': 'file welcome',
  'public/@me/notes.txt': 'file notes',
  'public/ruled.txt': 'file ruled',
  'public/plans.html': 'file plans',
  'public/manual/index.html': 'file manual',
  'public/fresh.txt': 'file fresh',
  'public/long.txt': 'file long',
  'public/moved.txt': 'file moved',
  'public/old.htm': 'file htm',
  'public/BIG.HTML': 'file big',
  // Answers only where nothing else does.
  'public/_redirects': '/v/* /robots.txt 200',
  'public/.env': 'SECRET=1',
  'public/draft.txt': 'file draft',
  'public/.assetsignore': 'draft.txt',
};

export type FileRoutingCase = {
  path: string;
  init?: { method?: string; headers?: Record<string, string> };
  /** `0` for any, where only the body matters. */
  status: number;
  /** What the answer contains, which says who gave it. */
  body?: string;
  /** What the answer doesn't contain. */
  lacks?: string;
  type?: string | null;
  location?: string;
  /** Only in a build. In dev the browser always asks again. */
  cache?: string | null;
  rule?: string | null;
  /** What middleware put into `X-Ran`. */
  ran?: string | null;
  /** The other origin that may read it. */
  sharedWith?: string;
  /** Whether the answer names its version. */
  tag?: boolean;
  /** Not in dev, where Vite answers for `index.html` and ignores `If-Range`. */
  isBuilt?: true;
};

export const signedIn = { headers: { 'X-Signed-In': '1' } };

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
  { path: '/guide', status: 200, body: 'file alone', rule: 'alone' },
  {
    path: '/guide.html',
    status: 200,
    body: 'file guide page',
    type: 'text/html; charset=utf-8',
    rule: 'page',
  },
  {
    path: '/guide.html',
    init: { headers: { Range: 'bytes=5-14' } },
    status: 0,
    body: 'guide page',
  },
  // The browser has part of another version.
  {
    path: '/robots.txt',
    init: { headers: { Range: 'bytes=0-3', 'If-Range': '"earlier"' } },
    status: 200,
    body: 'file robots',
    isBuilt: true,
  },
  // Middleware can say that the browser has the file. Its headers are still right then.
  { path: '/tagged/a.txt', status: 200, body: 'file tagged', tag: true, cache: REVALIDATE },
  {
    path: '/tagged/a.txt',
    init: { headers: { 'If-None-Match': '*' } },
    status: 304,
    tag: true,
    cache: REVALIDATE,
  },
  { path: '/copy.txt', status: 200, body: 'file guide page', rule: null },
  { path: '/a%20b.txt', status: 200, body: 'file space' },
  { path: '/%40scope/pkg.txt', status: 200, body: 'file scope' },
  { path: '/%40scope/pkg.txt', status: 200, rule: 'scope' },
  { path: '/@scope/pkg.txt', status: 307, location: '/%40scope/pkg.txt', rule: 'scope' },
  { path: '//robots.txt', status: 307, location: '/robots.txt' },
  { path: '/ROBOTS.TXT', status: 200, body: 'page any' },
  { path: '/long.txt', status: 200, body: 'file long', rule: LONG_HEADER },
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
  { path: '/ruled.txt', init: { method: 'POST' }, status: 405, rule: 'named' },
  { path: '/ruled.txt', init: { method: 'OPTIONS' }, status: 405, rule: 'named' },
  // Middleware comes first, however the path is spelled.
  { path: '/account/welcome.txt', status: 401, body: 'sign in' },
  { path: '/account/welcome.txt', init: { method: 'POST' }, status: 401 },
  { path: '/account%2Fwelcome.txt', status: 401 },
  { path: '/%61ccount/welcome.txt', status: 401 },
  { path: '/%40me/notes.txt', status: 401 },
  { path: '/@me/notes.txt', status: 401 },
  // It leads to a file that middleware covers, so nobody learns more than there.
  { path: '//account/welcome.txt', status: 401 },
  { path: '//account/none.txt', status: 401 },
  { path: '//account/welcome.txt', init: signedIn, status: 307, location: '/account/welcome.txt' },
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
  // An encoded `:` or `*` in a rule is that character.
  { path: '/time/12:30', status: 200, rule: 'time' },
  { path: '/time/12%3A30', status: 200, rule: 'time' },
  { path: '/time/1230', status: 200, rule: null },
  { path: '/star/*', status: 200, rule: 'star' },
  { path: '/star/a', status: 200, rule: null },
  { path: '/terms', status: 200, body: 'file terms', rule: 'page' },
  { path: '/help', status: 307, location: '/help/', rule: 'moved' },
  // A rewrite that names an HTML file keeps the visitor's URL.
  { path: '/legal', status: 200, body: 'file terms' },
  // The visitor picked this name, so middleware at the file's own URL decides.
  { path: '/old/plans.html', status: 307, location: '/plans' },
  { path: '/old/manual/index.html', status: 307, location: '/manual/' },
  { path: '/plans', status: 401 },
  { path: '/manual/', status: 401 },
  { path: '/spaced', status: 200, body: 'file space' },
  { path: '/uncached', status: 200, body: 'file fresh', cache: 'no-store' },
];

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
  'middleware/03.late.ts': `export const paths = ['/src/guard.ts'];
export default async (c, next) => {
  await next();
  c.res = c.text('late', 403);
};
`,
  'routes/throws/[name].ts': `import { HTTPException } from 'hono/http-exception';
import { defineHandler, defineMiddleware } from 'void';
const deny = defineMiddleware(async () => { throw new HTTPException(401, { message: 'denied' }); });
export const GET = defineHandler(deny, (c) => c.text('route'));
`,
  'routes/crash/[name].ts': `export { GET } from '../../src/guard.ts';
if (typeof document === 'undefined') throw new Error('this module fails to load');
`,
  'pages/broken/[name].tsx': page('broken'),
  'pages/broken/[name].server.ts': `export { loader } from '../../src/guard.ts';
if (typeof document === 'undefined') throw new Error('this module fails to load');
`,
  // The app's own request for a public file, whose name the project has too.
  'both.txt': 'project both',
  'routes/both.ts': `export const GET = async (c) =>
  new Response((await c.env.ASSETS.fetch(new Request(new URL('/both.txt', c.req.url)))).body);
`,
  'routes/helper/[name].ts': `const withAuth = (handler) => (c) =>
  c.req.header('X-Signed-In') ? handler(c) : c.text('sign in', 401);
export const GET = withAuth((c) => c.text('route'));
`,
  'pages/hidden/[name].tsx': page('hidden'),
  'pages/hidden/[name].server.ts': `import { defineHandler } from 'void';
import { refuse } from '../../src/refuse.ts';
export const loader = defineHandler(refuse, () => ({}));
`,
  'src/dot.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'pages/index.tsx': `import dot from '../src/dot.svg?url&no-inline';
export default function Page() { return <main>page home<img src={dot} /></main>; }
`,
  'public/_headers': '/assets/dot-*.svg\n  ! Cache-Control\n',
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
    this.emitFile({ type: 'asset', fileName: 'NOTICE', source: 'file notice' });
    this.emitFile({ type: 'asset', fileName: 'emitted.html', source: 'file emitted page' });
    this.emitFile({ type: 'asset', fileName: 'emitted-docs/index.html', source: 'file emitted docs' });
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
  'public/direct/docs/index.html': 'folder direct',
  'public/direct/ü.txt': 'file odd',
  'public/direct/a b.txt': 'file odd',
  'public/account/docs/index.html': 'folder account',
  'public/hidden/b.html': 'file hidden page',
  'public/helper/a.txt': 'file helper',
  'public/both.txt': 'file both',
  'public/broken/a.txt': 'file broken',
  'public/crash/a.txt': 'file crash',
  'public/throws/a.txt': 'file throws',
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

export const asked = (destination: string): { headers: Record<string, string> } => ({
  headers: { 'Sec-Fetch-Dest': destination },
});

/** What a browser sends for a URL that someone opens. */
const navigation = {
  headers: { ...asked('document').headers, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
};

const checkedFiles: Array<FileRoutingCase> = [
  ...['direct', 'exported', 'imported', 'wrapped', 'namespace', 'account'].flatMap((folder) => [
    { path: `/${folder}/a.txt`, status: 401, body: 'sign in to a.txt' },
    { path: `/${folder}/a.txt`, init: signedIn, status: 200, body: `file ${folder}` },
  ]),
  { path: '/direct/a.txt', init: { method: 'HEAD' }, status: 401 },
  { path: '/direct/%61.txt', status: 401 },
  // The rule spells the name another way than a URL does.
  ...['/accent', '/space'].flatMap((path) => [
    { path, status: 401 },
    { path, init: signedIn, status: 200, body: 'file odd' },
  ]),
  // No route matches a doubled slash, so the page for every other path answers, file or not.
  ...['/direct//a.txt', '/direct//none.txt', '/account//a.txt'].map((path) => ({
    path,
    status: 200,
    body: 'page any',
  })),
  // The `index.html` of a folder, at its own URL and at the one that leads there.
  ...['direct', 'account'].flatMap((folder) => [
    { path: `/${folder}/docs`, status: 401 },
    { path: `/${folder}/docs/`, status: 401 },
    { path: `/${folder}/docs`, init: signedIn, status: 307, location: `/${folder}/docs/` },
    { path: `/${folder}/docs/`, init: signedIn, status: 200, body: `folder ${folder}` },
  ]),
  { path: '/hidden/b', status: 404, lacks: 'file' },
  { path: '/hidden/b', init: signedIn, status: 200, body: 'file hidden page' },
  { path: '/throws/a.txt', status: 401, body: 'denied' },
  // Its check can't load, so nothing says that this visitor may have the file.
  { path: '/broken/a.txt', status: 500, lacks: 'file broken' },
  { path: '/crash/a.txt', status: 500, lacks: 'file crash' },
  { path: '/both', status: 200, body: 'file both' },
  // Void can't see the check in this helper. The build warns about it.
  { path: '/helper/a.txt', status: 200, body: 'file helper' },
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
export const madeUpFiles: Array<FileRoutingCase> = [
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
  { path: '/src/guard.ts', init: asked('script'), status: 403, body: 'late' },
  { path: '/made/missing.ts', init: asked('script'), status: 200, body: 'page any' },
];

const api = {
  'routes/api/hello.ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('route hello'));
`,
  'routes/item/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('no item', 404));
`,
  'routes/value/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => {
  c.status(404);
  c.header('X-Rule', 'route');
  return { missing: 'no value' };
});
`,
  'vite.config.ts': `import { voidPlugin } from 'void';
export default { plugins: [voidPlugin()] };
`,
};

/** Who gets the page of a path that nothing answers. No cache keeps it, whatever a rule says. */
const otherOrigin = 'https://other.test';
const missing = (body: string, status: number): Array<FileRoutingCase> => [
  { path: '/settings', init: asked('document'), status, body, cache: 'no-store' },
  // Link previews and curl don't say what they need.
  { path: '/settings', status, body },
  // A header that only a platform may set. The server deletes it.
  {
    path: '/settings',
    init: { headers: { 'Sec-Fetch-Dest': 'document', 'Void-Access-Email': 'ada@app.test' } },
    status,
    body,
  },
  { path: '/settings', init: { headers: { Accept: 'application/json' } }, status, body },
  { path: '/settings', init: asked('iframe'), status, body },
  { path: '/settings', init: { method: 'HEAD' }, status },
  { path: '/u/john.doe', status, body },
  { path: '/old-script.js', status, body, cache: 'no-store' },
];
/** A rewrite decides which path is missing, and the visitor's request says what it needs. */
const missingRewrites = { '/api/view': '/store', '/order': '/api/pay' };
const opened = { headers: { Accept: 'text/html,*/*;q=0.8' } };
const rewrittenMissing = (body: string, status: number): Array<FileRoutingCase> => [
  { path: '/api/view', status, body, cache: 'no-store' },
  { path: '/api/view', init: { method: 'HEAD' }, status },
  { path: '/api/view', init: asked('document'), status, body },
  { path: '/api/view', init: asked('script'), status: 404, lacks: '<' },
  { path: '/order', status: 404, lacks: '<', cache: 'no-store' },
  { path: '/order', init: asked('empty'), status: 404, lacks: '<' },
];
/** A route that answers 404 itself keeps that answer: a response, or a value after `c.status(404)`. */
const ownNotFound = [
  { route: '/item', body: 'no item' },
  { route: '/value', body: '{"missing":"no value"}', rule: 'route' },
].flatMap(({ route, ...answer }): Array<FileRoutingCase> =>
  [
    { path: '/1.js' },
    { path: '/1' },
    { path: '/1', init: { headers: { Accept: '*/*' } } },
    { path: '/1', init: asked('empty') },
    {
      path: '/1',
      init: { headers: { 'Sec-Fetch-Dest': 'document', Accept: 'text/html,*/*;q=0.8' } },
    },
  ].map(({ path, init }) => ({ path: route + path, init, status: 404, ...answer })),
);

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

export type FileRoutingApp = {
  files: Record<string, string>;
  /** `routing` of `void.config.ts`. Not its type, which the platform's tests can't load. */
  routing: Record<string, unknown>;
  output?: 'static';
  csp?: true;
  /** `cloudflare` of `void.config.ts`. */
  cloudflare?: Record<string, unknown>;
  /** The client output of an app without pages, which a Node.js build leaves to the app. */
  nodeClient?: Record<string, string>;
};
/** How long a file of the build is kept. `_headers` takes the year away from the image. */
export const buildFilePolicy = (file: string): string =>
  file.startsWith('dot-') ? REVALIDATE : 'public, max-age=31536000, immutable';

type FileRoutingTable = { app: FileRoutingApp; cases: ReadonlyArray<FileRoutingCase> };

/** Files beside pages, routes, middleware and rules. */
export const mixed: FileRoutingTable = {
  app: {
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
        '/guide': ['X-Rule: alone'],
        '/guide.html': ['X-Rule: page'],
        '/long.txt': [`X-Rule: ${LONG_HEADER}`],
        '/help': ['X-Rule: moved'],
        '/@scope/*': ['X-Rule: scope'],
        '/time/12%3A30': ['X-Rule: time'],
        '/star/%2A': ['X-Rule: star'],
        '/fresh.txt': ['Cache-Control: no-store'],
      },
      rewrites: {
        '/legal': '/terms.html',
        '/old/*': '/:splat',
        '/spaced': '/a b.txt',
        '/uncached': '/fresh.txt',
      },
      redirects: { '/moved.txt': '/robots.txt' },
    },
  },
  cases,
};
/** Files at the URLs of routes and pages that check who asks. */
export const checked: FileRoutingTable = {
  app: {
    files: checks,
    routing: { rewrites: { '/accent': '/direct/ü.txt', '/space': '/direct/a b.txt' } },
  },
  cases: checkedFiles,
};
export const trailingSlash: FileRoutingTable = {
  app: {
    files: {
      'src/guard.ts': checks['src/guard.ts'],
      'pages/index.tsx': page('home'),
      'pages/assets/gallery.tsx': page('gallery'),
      'pages/account/[name].tsx': page('account'),
      'pages/account/[name].server.ts': checks['pages/account/[name].server.ts'],
      'public/account/a.txt': 'file account',
    },
    routing: { trailingSlash: true },
  },
  cases: [
    { path: '/account/a.txt', status: 401, body: 'sign in to a.txt' },
    { path: '/account/a.txt', init: signedIn, status: 200, body: 'file account' },
    { path: '/account/ada', status: 301, location: '/account/ada/' },
    { path: '/account/ada/', status: 401 },
    { path: '/account/ada/', init: signedIn, status: 200, body: 'page account' },
    { path: '/assets/gallery/', status: 200, body: 'page gallery' },
    { path: '/assets/gallery', status: 301, location: '/assets/gallery/' },
    { path: '/logo.png', status: 404, cache: 'no-store' },
  ],
};
/** What a missing path gets, in each kind of app. */
export const singlePage: FileRoutingTable = {
  app: {
    files: {
      ...api,
      'index.html':
        '<!doctype html><title>shell</title><script type="module" src="/src/m.js"></script>',
      // The build puts a hash in the name of the Web Worker's script.
      'src/m.js':
        "new Worker(new URL('./count.js', import.meta.url), { type: 'module' });\nconsole.log(1);\n",
      'src/count.js': 'postMessage(1);\n',
      'public/robots.txt': 'file robots',
    },
    nodeClient: {
      'index.html': '<title>shell</title>',
      'robots.txt': 'file robots',
      '.env': 'SECRET=1',
    },
    routing: {
      headers: {
        '/': ['X-Rule: home'],
        '/settings': ['X-Rule: page'],
        '/old-script.js': ['Cache-Control: public, max-age=31536000, immutable'],
        '/assets/old.js': ['Cache-Control: public, max-age=31536000, immutable'],
      },
      rewrites: missingRewrites,
    },
  },
  cases: [
    ...rewrittenMissing('shell', 200),
    { path: '/order', init: opened, status: 200, body: 'shell' },
    { path: '/', init: asked('document'), status: 200, body: 'shell', cache: REVALIDATE },
    { path: '/robots.txt', status: 200, body: 'file robots' },
    { path: '/api/hello', status: 200, body: 'route hello' },
    { path: '/', status: 200, rule: 'home' },
    { path: '/settings', status: 200, rule: 'page' },
    { path: '/settings/profile', status: 200, body: 'shell', rule: null },
    // Added to the output after the build. No target sends it.
    { path: '/.env', status: 200, body: 'shell', lacks: 'SECRET' },
    ...missing('shell', 200),
    ...ownNotFound,
    ...refused,
  ],
};
const shellFiles = {
  'index.html': singlePage.app.files['index.html'],
  'src/m.js': 'console.log(1);',
  'vite.config.ts': api['vite.config.ts'],
};
const shellCases: Array<FileRoutingCase> = [
  ...rewrittenMissing('shell', 200),
  { path: '/order', init: opened, status: 200, body: 'shell' },
  ...missing('shell', 200),
  ...refused,
  { path: '/api/nope', status: 404, lacks: '<' },
  { path: '/api/nope', init: asked('empty'), status: 404, lacks: '<' },
  {
    path: '/api/nope',
    init: { headers: { 'Sec-Fetch-Dest': 'document', Accept: 'text/html,*/*;q=0.8' } },
    status: 200,
    body: 'shell',
  },
];
/** The same without a route, so that no app runs on a platform. */
export const staticSinglePage: FileRoutingTable = {
  app: {
    files: shellFiles,
    nodeClient: { 'index.html': '<title>shell</title>' },
    output: 'static',
    routing: { rewrites: missingRewrites },
  },
  cases: shellCases,
};
/** With routes only below `/api`, so that a platform sends the shell and the app answers the rest. */
export const apiSinglePage: FileRoutingTable = {
  app: {
    files: { ...shellFiles, 'routes/api/hello.ts': api['routes/api/hello.ts'] },
    nodeClient: { 'index.html': '<title>shell</title>' },
    routing: { rewrites: missingRewrites },
  },
  cases: [{ path: '/api/hello', status: 200, body: 'route hello' }, ...shellCases],
};
const viteConfigBelowBase = `import { voidPlugin } from 'void';
export default { base: '/app/', plugins: [voidPlugin()] };
`;
/** Every case is for `vp dev`: Vite moves the whole app below its `base` there. */
const belowBase = (body: string, status: number): Array<FileRoutingCase> => [
  ...['/app/deep/link', '/app/docs/x', '/app/u/john.doe'].map((path) => ({
    path,
    init: opened,
    status,
    body,
    cache: 'no-store',
  })),
  { path: '/app/deep/link', init: { method: 'HEAD' }, status },
  { path: '/', init: opened, status: 302, location: '/app/' },
  { path: '/?q=1', init: opened, status: 302, location: '/app/?q=1' },
  { path: '/index.html', init: opened, status: 302, location: '/app/' },
  // Vite's modules, which another module or the page imports.
  ...['a.json?import', 'a.json', 'a.svg?import', 'a.svg?url', 'a.md?raw'].map((file) => ({
    path: `/app/src/${file}`,
    init: asked('script'),
    status: 200,
    body: 'export default',
  })),
  { path: '/app/src/a.json', init: asked('empty'), status: 200, body: '{"a":1}' },
  { path: '/app/src/gone.js', init: asked('script'), status: 404, lacks: '<' },
];
const importedFiles = { 'src/a.json': '{"a":1}', 'src/a.svg': '<svg/>', 'src/a.md': '# a' };
export const shellBelowBase: FileRoutingTable = {
  app: {
    files: { ...singlePage.app.files, ...importedFiles, 'vite.config.ts': viteConfigBelowBase },
    routing: { fallbacks: { '/app/old/*': '/index.html' } },
  },
  cases: [
    ...belowBase('shell', 200),
    { path: '/app/', init: opened, status: 200, body: 'shell' },
    { path: '/app/index.html', init: opened, status: 200, body: 'shell' },
    { path: '/app/old/x', init: opened, status: 200, body: 'shell' },
    { path: '/deep/link', init: opened, status: 404, body: 'did you mean to visit' },
    { path: '/app/robots.txt', status: 200, body: 'file robots' },
    { path: '/api/hello', status: 200, body: 'route hello' },
  ],
};
export const notFoundPageBelowBase: FileRoutingTable = {
  app: {
    files: {
      ...api,
      ...importedFiles,
      'public/404.html': 'closest root',
      'vite.config.ts': viteConfigBelowBase,
    },
    routing: { notFound: '404-page' },
  },
  cases: [
    ...belowBase('closest root', 404),
    { path: '/app/', init: opened, status: 404, body: 'closest root' },
  ],
};
export const withPages: FileRoutingTable = {
  app: {
    files: {
      'pages/index.tsx': page('home'),
      'pages/_not-found.tsx': page('missing'),
      'pages/assets/report.tsx': page('report'),
    },
    routing: {
      headers: { '/*.js': ['Cache-Control: public, max-age=31536000, immutable'] },
      rewrites: missingRewrites,
    },
  },
  cases: [
    ...rewrittenMissing('page missing', 404),
    // The app's not-found page is never for the API, whoever opens it.
    { path: '/order', init: opened, status: 404, lacks: '<' },
    { path: '/api/pay', init: opened, status: 404, lacks: '<' },
    { path: '/assets/report', status: 200, body: 'page report' },
    { path: '/assets/report/', status: 301, location: '/assets/report' },
    ...missing('page missing', 404),
    ...refused,
  ],
};
export const notFoundPage: FileRoutingTable = {
  app: {
    files: {
      ...api,
      'public/404.html': 'closest root',
      'public/docs/404.html': 'closest docs',
    },
    nodeClient: { '404.html': 'closest root', 'docs/404.html': 'closest docs' },
    routing: { notFound: '404-page', rewrites: { ...missingRewrites, '/help/*': '/docs/:splat' } },
  },
  cases: [
    ...rewrittenMissing('closest root', 404),
    { path: '/order', init: opened, status: 404, body: 'closest root' },
    { path: '/docs/a/b', status: 404, body: 'closest docs' },
    { path: '/help/a/b', status: 404, body: 'closest docs' },
    ...missing('closest root', 404),
    ...ownNotFound,
    ...refused,
  ],
};

const signIn = { status: 401, body: 'sign in' };

const fallbackFiles = {
  'shop.html': 'file shop',
  'guide.html': 'file guide',
  'files/demo.js': '// file demo',
  'members/list.txt': 'file members',
};
/** The same fallbacks in each kind of app. A destination gets what it would get as a request. */
const withFallbacks = (
  kind: Readonly<{
    files: Record<string, string>;
    client?: Record<string, string>;
    routing?: Record<string, unknown>;
    output?: 'static';
    fallbacks?: Record<string, string>;
    /** What a missing path gets. The rule for every path is the only one that a cache may keep. */
    missing: Readonly<Pick<FileRoutingCase, 'body' | 'status' | 'cache' | 'rule'>>;
    /** Whether a rule for every path sends a file, whoever asks. */
    answersAll?: boolean;
    cases?: ReadonlyArray<FileRoutingCase>;
  }>,
): FileRoutingTable => {
  const notFound = {
    cache: 'no-store',
    rule: null,
    ...kind.missing,
    ...(kind.answersAll && { isBuilt: true as const }),
  };
  const gone = { ...notFound, cache: 'no-store', rule: 'nowhere' };
  const refusal = kind.answersAll ? notFound : { status: 404, lacks: '<', cache: 'no-store' };
  return {
    app: {
      files: {
        ...kind.files,
        ...Object.fromEntries(
          Object.entries({ ...fallbackFiles, ...kind.client }).map(([name, content]) => [
            name === 'index.html' ? name : `public/${name}`,
            content,
          ]),
        ),
      },
      nodeClient: { ...fallbackFiles, ...kind.client },
      output: kind.output,
      routing: {
        ...kind.routing,
        headers: {
          '/': ['X-Rule: home'],
          '/shop': ['X-Rule: shop'],
          '/shop/*': ['X-Rule: request'],
          '/nowhere': ['X-Rule: nowhere', 'Cache-Control: public, max-age=60'],
          '/none.js': ['Cache-Control: public, max-age=31536000, immutable'],
        },
        fallbacks: {
          '/shop/*': '/shop.html',
          '/latest.js': '/files/demo.js',
          '/docs/*': '/guide',
          '/picked/*': '/:splat',
          '/gone/*': '/nowhere',
          '/loop/*': '/shop/none',
          '/robots.txt': '/files/demo.js',
          '/assets/old.js': '/files/demo.js',
          '/value/*': '/files/demo.js',
          ...kind.fallbacks,
        },
      },
    },
    cases: [
      // An HTML file that a rule names, at any URL below it.
      { path: '/shop/none', init: asked('document'), status: 200, body: 'file shop', rule: 'shop' },
      { path: '/shop/none', status: 200, body: 'file shop', cache: REVALIDATE },
      { path: '/shop/none', init: asked('empty'), status: 200, body: 'file shop' },
      { path: '/shop/none.js', init: asked('script'), status: 200, body: 'file shop' },
      { path: '/shop/none', init: { method: 'HEAD' }, status: 200, rule: 'shop' },
      // A page answers a `POST` to any path with 404.
      {
        path: '/shop/none',
        init: { method: 'POST' },
        ...(kind.files['pages/index.tsx']
          ? { status: 404 }
          : { status: 405, rule: kind.output === undefined ? 'shop' : undefined }),
      },
      // Another file, and the URL of an HTML file.
      { path: '/latest.js', status: 200, body: 'file demo', cache: REVALIDATE },
      { path: '/latest.js', init: asked('script'), status: 200, body: 'file demo' },
      { path: '/docs/none', status: 200, body: 'file guide' },
      { path: '/picked/guide', status: 200, body: 'file guide' },
      { path: '/picked/guide.html?a=1', status: 307, location: '/guide?a=1' },
      // A script of an older version stays missing. An app without scripts has no folder for them.
      ...(kind.files === api ? [] : [{ path: '/assets/old.js', status: 404, cache: 'no-store' }]),
      // Paths that no rule has, and destinations that don't exist. A fallback has no fallback.
      ...['/deep/link', '/none.js'].map((path) => ({ path, ...notFound })),
      { path: '/deep/link', init: asked('document'), ...notFound },
      ...['/deep/link', '/none.js'].map((path) => ({ path, init: asked('script'), ...refusal })),
      { path: '/api/none', init: asked('document'), ...refusal },
      { path: '/gone/a', init: asked('document'), ...gone },
      { path: '/gone/a', init: asked('script'), status: 404, lacks: '<', cache: 'no-store' },
      { path: '/loop/a', init: asked('document'), ...gone, rule: 'request', lacks: 'file shop' },
      ...(kind.cases ?? []),
    ],
  };
};
/** The answer of a route is no miss, so the rule for its path doesn't apply. */
const returnedNotFound = ['empty', 'document', 'script'].map((kind) => ({
  path: '/value/1',
  init: asked(kind),
  status: 404,
  body: 'no value',
}));
const apiRoute = {
  'routes/value/[id].ts': api['routes/value/[id].ts'],
  'routes/api/hello.ts': `${api['routes/api/hello.ts']}export const POST = defineHandler((c) => c.text('posted hello'));
`,
};
const shell = { body: 'shell', status: 200 };
const closest = { body: 'closest root', status: 404 };
const shellClient = { 'index.html': singlePage.app.files['index.html'] };
const shellSource = { 'src/m.js': shellFiles['src/m.js'], 'vite.config.ts': api['vite.config.ts'] };
const shellHome: FileRoutingCase = { path: '/', status: 200, body: 'shell', rule: 'home' };
/** `fallbacks` in each kind of app that a platform handles in its own way. */
export const fallbacks: ReadonlyArray<readonly [string, FileRoutingTable]> = [
  [
    'a single-page app without routes',
    withFallbacks({
      files: shellSource,
      client: shellClient,
      output: 'static',
      missing: shell,
      cases: [shellHome],
    }),
  ],
  [
    'a single-page app with an API',
    withFallbacks({
      files: { ...shellSource, ...apiRoute },
      client: shellClient,
      fallbacks: { '/old-api/*': '/api/:splat', '/api/old/*': '/api/:splat' },
      missing: shell,
      cases: [
        shellHome,
        ...returnedNotFound,
        { path: '/old-api/hello', status: 200, body: 'route hello' },
        // Whoever opened this URL in a browser asked for a page.
        { path: '/old-api/none', init: navigation, ...shell },
        { path: '/old-api/none', init: asked('empty'), status: 404, lacks: '<' },
        // A rule applies to every method, and below `/api` too.
        { path: '/old-api/hello', init: { method: 'POST' }, status: 200, body: 'posted hello' },
        { path: '/api/old/hello', status: 200, body: 'route hello' },
        { path: '/api/old/hello', init: asked('empty'), status: 200, body: 'route hello' },
      ],
    }),
  ],
  [
    'a single-page app with middleware',
    withFallbacks({
      files: {
        ...shellSource,
        ...apiRoute,
        'middleware/01.guard.ts': `import { defineMiddleware } from 'void';
export const paths = ['/members/**', '/plans'];
export default defineMiddleware(async (c, next) => {
  if (!c.req.header('X-Signed-In')) return c.text('sign in', 401);
  await next();
});
`,
        'middleware/02.cors.ts': `import { cors } from 'hono/cors';
export const paths = ['/shared/**'];
export default cors({ origin: '${otherOrigin}' });
`,
      },
      client: { ...shellClient, 'plans.html': 'file plans', 'shared/data.json': '"file shared"' },
      fallbacks: {
        '/team/*': '/members/list.txt',
        '/prices/*': '/plans',
        '/members/old/*': '/files/demo.js',
      },
      missing: shell,
      cases: [
        shellHome,
        ...returnedNotFound,
        // Another site reads a file with a header that the browser asks about first.
        {
          path: '/shared/data.json',
          init: {
            method: 'OPTIONS',
            headers: {
              Origin: otherOrigin,
              'Access-Control-Request-Method': 'GET',
              'Access-Control-Request-Headers': 'authorization',
            },
          },
          status: 204,
          sharedWith: otherOrigin,
        },
        {
          path: '/shared/data.json',
          init: { headers: { Origin: otherOrigin, Authorization: 'Bearer 1' } },
          status: 200,
          body: 'file shared',
          sharedWith: otherOrigin,
        },
        // Middleware at the asked path and at the destination decides.
        ...['/team/a', '/prices/a', '/members/old/a'].map((path) => ({ path, ...signIn })),
        { path: '/team/a', init: signedIn, status: 200, body: 'file members' },
        { path: '/prices/a', init: signedIn, status: 200, body: 'file plans' },
        { path: '/members/old/a', init: signedIn, status: 200, body: 'file demo' },
      ],
    }),
  ],
  [
    'a single-page app with middleware on every path',
    withFallbacks({
      files: {
        ...shellSource,
        ...apiRoute,
        'middleware/01.log.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => { await next(); c.header('X-Log', '1'); });
`,
      },
      client: shellClient,
      missing: shell,
      cases: [shellHome, ...returnedNotFound],
    }),
  ],
  [
    'a single-page app with its own rule for every path',
    withFallbacks({
      files: { ...shellSource, ...apiRoute },
      client: shellClient,
      fallbacks: { '/*': '/index.html' },
      missing: { ...shell, cache: REVALIDATE, rule: 'home' },
      answersAll: true,
      cases: returnedNotFound,
    }),
  ],
  [
    'a static site with a 404 page',
    withFallbacks({
      files: shellSource,
      client: { ...shellClient, '404.html': 'closest root' },
      output: 'static',
      routing: { notFound: '404-page' },
      missing: closest,
    }),
  ],
  [
    'an API with a 404 page',
    withFallbacks({
      files: api,
      client: { '404.html': 'closest root' },
      routing: { notFound: '404-page' },
      missing: closest,
      cases: returnedNotFound,
    }),
  ],
  [
    'an app with pages',
    withFallbacks({
      files: {
        'pages/index.tsx': page('home'),
        'pages/_not-found.tsx': page('missing'),
        'pages/news/[id].tsx': page('news'),
        'routes/value/[id].ts': api['routes/value/[id].ts'],
      },
      fallbacks: { '/old-news/*': '/news/:splat' },
      missing: { body: 'page missing', status: 404 },
      cases: [...returnedNotFound, { path: '/old-news/1', status: 200, body: 'page news' }],
    }),
  ],
];

const parts = ['kept', 'short', 'shared', 'plain'];
const lazyParts = parts.map((part) => `import('./${part}.js');\n`).join('');
const partFiles = Object.fromEntries(
  parts.map((part) => [`src/${part}.js`, `console.log('${part}');`]),
);
const stableRouting = {
  headers: {
    '/assets/kept-*': ['Cache-Control: public, max-age=31536000, immutable'],
    '/assets/short-*': ['Cache-Control: public, max-age=60'],
    // For caches between the app and its visitors, beside the policy that Void picks.
    '/assets/shared-*': ['CDN-Cache-Control: public, max-age=60'],
    '/latest/*': ['X-Rule: request'],
    '/shop': ['Cache-Control: public, max-age=31536000, immutable'],
  },
  rewrites: { '/latest/*': '/assets/:splat', '/newest': '/shop.html', '/app/*': '/:splat' },
  fallbacks: { '/current/*': '/assets/:splat', '/old-shop': '/shop.html', '/old-app/*': '/:splat' },
};
/** Rules that lead to files whose names change, in each kind of app. */
export const stableNames: ReadonlyArray<readonly [string, FileRoutingApp]> = [
  [
    'a single-page app without routes',
    {
      files: {
        ...shellFiles,
        ...partFiles,
        'src/m.js': lazyParts,
        'public/shop.html': 'file shop',
      },
      output: 'static',
      routing: stableRouting,
    },
  ],
  [
    'a single-page app with an API',
    {
      files: {
        ...shellFiles,
        ...partFiles,
        ...apiRoute,
        'src/m.js': lazyParts,
        'public/shop.html': 'file shop',
      },
      routing: stableRouting,
    },
  ],
  [
    'an app with pages',
    {
      files: {
        ...partFiles,
        'pages/index.tsx': `globalThis.__parts = import.meta.glob('../src/*.js');\n${page('home')}`,
        'public/shop.html': 'file shop',
      },
      routing: stableRouting,
    },
  ],
  [
    'an app with middleware on every path',
    {
      files: {
        ...partFiles,
        'middleware/01.log.ts': 'export default (c, next) => next();\n',
        'pages/index.tsx': `globalThis.__parts = import.meta.glob('../src/*.js');\n${page('home')}`,
        'public/shop.html': 'file shop',
      },
      routing: stableRouting,
    },
  ],
];

/** A URL is kept for a year if it has the file's whole path, and so the fingerprint, or if a header rule says so. */
export async function checkStableNames(
  scripts: ReadonlyArray<string>,
  { ask, origin }: FileRoutingServer,
): Promise<void> {
  expect(scripts.map((script) => script.split('-')[0])).toEqual(expect.arrayContaining(parts));
  const answers: Record<string, unknown> = {};
  const wanted: typeof answers = {};
  const year = 'public, max-age=31536000, immutable';
  for (const script of scripts.filter((name) => name.endsWith('.js'))) {
    const kind = script.split('-')[0];
    const cache = { kept: year, short: 'public, max-age=60' }[kind];
    for (const [folder, expected] of [
      ['assets', cache ?? year],
      ['latest', cache ?? REVALIDATE],
      ['current', cache ?? REVALIDATE],
      // As with `base: '/app/'`.
      ['app/assets', cache ?? year],
      ['old-app/assets', cache ?? year],
    ]) {
      const path = `/${folder}/${script}`;
      const send = async (method: string, headers: Record<string, string>) => {
        const response = await ask(path, {
          method,
          headers: { Origin: origin, ...headers },
          redirect: 'manual',
        });
        await response.text();
        return response;
      };
      const first = await send('GET', {});
      const etag = first.headers.get('ETag') ?? '';
      for (const [name, response] of [
        ['GET', first],
        ['HEAD', await send('HEAD', {})],
        ['304', await send('GET', { 'If-None-Match': etag })],
      ] as const) {
        const { headers, status } = response;
        answers[`${name} ${path}`] = [
          status,
          headers.get('Cache-Control'),
          headers.get('CDN-Cache-Control'),
        ];
        const shared = kind === 'shared' ? 'public, max-age=60' : null;
        wanted[`${name} ${path}`] = [name === '304' ? 304 : 200, expected, shared];
      }
    }
  }
  // An HTML file has no fingerprint, so only a rule for it can say this.
  for (const path of ['/shop', '/newest', '/old-shop']) {
    const response = await ask(path, { headers: {}, redirect: 'manual' });
    answers[path] = [await response.text(), response.headers.get('Cache-Control')];
    wanted[path] = ['file shop', year];
  }
  expect(answers).toEqual(wanted);
}

/** Where a build puts its scripts, with and without a hash in their names. */
const viteConfig = (build: string): string => `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
export default defineConfig({ environments: { client: { ${build} } }, plugins: [voidPlugin(), voidReact()] });
`;
const PLAIN_NAMES = `rollupOptions: { output: { entryFileNames: '%/[name].js', chunkFileNames: '%/[name].js', assetFileNames: '%/[name][extname]' } }`;
export type BuildFolderApp = Readonly<{
  app: FileRoutingApp;
  /** Undefined when the scripts are at the root. */
  folder: string | undefined;
  hashed: boolean;
  /** Whether a route in the folder checks who asks. */
  guarded: boolean;
}>;
export const buildFolders: ReadonlyArray<readonly [string, BuildFolderApp]> = [
  { folder: 'assets', hashed: true, guarded: false },
  { folder: 'assets', hashed: true, guarded: true },
  { folder: 'scripts', hashed: true, guarded: false },
  { folder: 'scripts', hashed: true, guarded: true },
  { folder: 'assets', hashed: false, guarded: false },
  { folder: 'scripts', hashed: false, guarded: false },
  { folder: 'scripts', hashed: false, guarded: true },
].map(({ folder, hashed, guarded }) => [
  `/${folder}/ ${hashed ? 'with' : 'without'} hashes${guarded ? ', behind a route' : ''}`,
  {
    folder,
    hashed,
    guarded,
    app: {
      files: {
        'src/guard.ts': checks['src/guard.ts'],
        'pages/index.tsx': page('home'),
        // Its middleware is about its own URLs, not about the scripts.
        'pages/[...slug].tsx': page('any'),
        'pages/[...slug].server.ts': checks['pages/[...slug].server.ts'],
        [`public/${folder}/plain.txt`]: 'file plain',
        ...(guarded && { [`routes/${folder}/[name].ts`]: checks['routes/direct/[name].ts'] }),
        'vite.config.ts': viteConfig(
          hashed
            ? `build: { assetsDir: '${folder}' }`
            : `build: { assetsDir: '${folder}', ${PLAIN_NAMES.replaceAll('%', folder)} }`,
        ),
      },
      routing: {},
    },
  },
]);

/** `files` are the client's files, relative to its root. */
export async function checkBuildFolder(
  { folder, guarded, hashed }: BuildFolderApp,
  files: ReadonlyArray<string>,
  { ask, origin }: FileRoutingServer,
): Promise<void> {
  const scripts = files.filter((file) => file.startsWith(`${folder}/`) && file.endsWith('.js'));
  expect(scripts.length).toBeGreaterThan(0);
  const answers: Record<string, unknown> = {};
  const wanted: typeof answers = {};
  const send = async (path: string, headers: Record<string, string> = {}) => {
    const response = await ask(path, {
      headers: { Origin: origin, ...headers },
      redirect: 'manual',
    });
    const body = await response.text();
    const kind = /^(?:sign in|route|file plain|<!doctype)/i.exec(body)?.[0] ?? 'other';
    return [
      response.status,
      kind,
      response.headers.get('Cache-Control'),
      // The page's middleware sets it.
      response.headers.get('X-Rule'),
    ];
  };
  const year = 'public, max-age=31536000, immutable';
  for (const [path, body, cache, rule] of [
    ...scripts.map((file) => [`/${file}`, 'other', hashed ? year : REVALIDATE, null] as const),
    // The page for every path also covers a public file.
    [`/${folder}/plain.txt`, 'file plain', REVALIDATE, guarded ? null : 'logged'] as const,
  ]) {
    answers[path] = [await send(path), await send(path, signedIn.headers)];
    const allowed = [200, body, cache, rule];
    wanted[path] = [guarded ? [401, 'sign in', null, null] : allowed, allowed];
  }
  const gone = `/${folder}/gone.js`;
  answers[gone] = [await send(gone), await send(gone, signedIn.headers)];
  wanted[gone] = guarded
    ? [
        [401, 'sign in', null, null],
        [200, 'route', null, null],
      ]
    : [
        [404, 'other', 'no-store', null],
        [404, 'other', 'no-store', null],
      ];
  expect(answers).toEqual(wanted);
}

/** Files whose response middleware reads, and whose headers rules change. */
export const changed: FileRoutingApp = {
  files: {
    'middleware/01.read.ts': `import { defineMiddleware } from 'void';
export const paths = ['/read/**'];
export default defineMiddleware(async (c, next) => {
  await next();
  c.header('X-Length', String((await c.res.clone().text()).length));
  c.header('X-Again', String((await c.res.clone().text()).length));
  c.header('Set-Cookie', 'visit=1', { append: true });
});
`,
    'pages/index.tsx': page('home'),
    'middleware/02.replace.ts': `import { defineMiddleware } from 'void';
export const paths = ['/copied/**', '/assets/copied.js', '/emptied/**'];
export default defineMiddleware(async (c, next) => {
  await next();
  c.res = c.req.path.startsWith('/emptied/') ? new Response(null) : new Response(c.res.body, c.res);
});
`,
    'middleware/03.zip.ts': `import { compress } from 'hono/compress';
export const paths = ['/assets/zipped.js'];
export default compress();
`,
    'public/copied/a.txt': 'file in a new response',
    'public/copied/empty.txt': '',
    'public/emptied/a.txt': 'file that middleware drops',
    'public/emptied/empty.txt': '',
    'public/read/a.txt': 'file read by middleware',
    'public/a.txt': 'file read by middleware',
    'public/assets/demo.js': `// ${'demo '.repeat(6000)}`,
    'public/assets/copied.js': `// ${'copied '.repeat(6000)}`,
    'public/assets/zipped.js': `// ${'zipped '.repeat(6000)}`,
    'public/assets/varied.js': `// ${'varied '.repeat(6000)}`,
  },
  routing: {
    headers: {
      '/read/*': ['Set-Cookie: rule=1'],
      '/a.txt': ['Set-Cookie: rule=1'],
      '/assets/varied.js': ['Vary: Origin'],
    },
    rewrites: { '/latest.js': '/assets/demo.js' },
    fallbacks: { '/any.js': '/assets/demo.js' },
  },
};

const numbered = (folder: string, count: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`public/${folder}/${index}.txt`, `file ${index}`]),
  );

/** More files behind a check than Cloudflare has room for in its list. */
export const manyChecked: FileRoutingTable = {
  app: {
    files: {
      'src/guard.ts': checks['src/guard.ts'],
      'pages/index.tsx': page('home'),
      'routes/private/[name].ts': checks['routes/direct/[name].ts'],
      ...numbered('private', 150),
      'public/open.txt': 'file open',
    },
    routing: {},
  },
  cases: [
    ...[0, 75, 99, 100, 149].flatMap((index) => [
      { path: `/private/${index}.txt`, status: 401 },
      { path: `/private/${index}.txt`, init: signedIn, status: 200, body: `file ${index}` },
    ]),
    { path: '/open.txt', status: 200, body: 'file open' },
  ],
};

/** More header rules than Cloudflare reads. */
export const manyRules: FileRoutingTable = {
  app: {
    files: { 'pages/index.tsx': page('home'), ...numbered('ruled', 130) },
    routing: {
      headers: Object.fromEntries(
        Array.from({ length: 130 }, (_, index) => [`/ruled/${index}.txt`, [`X-Rule: ${index}`]]),
      ),
    },
  },
  cases: [0, 99, 100, 129].map((index) => ({
    path: `/ruled/${index}.txt`,
    status: 200,
    body: `file ${index}`,
    rule: String(index),
  })),
};

/** Middleware on every path but two folders, one of them the build's. */
export const excluded: FileRoutingTable = {
  app: {
    files: {
      'middleware/01.guard.ts': `import { defineMiddleware } from 'void';
export const paths = ['/**', '!/assets/**', '!/open/**'];
export default defineMiddleware(async (c, next) => {
  if (!c.req.header('X-Signed-In')) return c.text('sign in', 401);
  await next();
});
`,
      'pages/index.tsx': page('home'),
      'pages/open/[id].tsx': page('open'),
      'public/open/a.txt': 'file open',
      'public/robots.txt': 'file robots',
    },
    routing: {
      headers: {
        '/assets/*': [
          'Cache-Control: public, max-age=31536000, immutable',
          'CDN-Cache-Control: public, max-age=31536000',
        ],
      },
    },
  },
  cases: [
    { path: '/open/a.txt', status: 200, body: 'file open' },
    { path: '/open/ada', status: 200, body: 'page open' },
    { path: '/', status: 401 },
    { path: '/robots.txt', status: 401 },
    { path: '/robots.txt', init: signedIn, status: 200, body: 'file robots' },
    // A script that is gone: no middleware runs, and nothing keeps the 404.
    { path: '/assets/gone.js', status: 404, cache: 'no-store' },
    { path: '/assets/gone.js', init: { method: 'HEAD' }, status: 404, cache: 'no-store' },
    // These can be read in another way, so middleware runs.
    ...['/Open/a.txt', '//open/a.txt', '/open//a.txt', '/open/%2e%2e%2frobots.txt'].map((path) => ({
      path,
      status: 401,
    })),
  ],
};

/** Rewrites to files, with and without middleware at the file's own URL. */
const byRule = 'public, max-age=3600';
/** A rule for every path, beside answers that say who may keep them, and beside `c.rewrite()`. */
export const policies: FileRoutingTable = {
  app: {
    files: {
      'middleware/01.send.ts': `import { defineMiddleware } from 'void';
export const paths = ['/to/**', '/refused/**'];
export default defineMiddleware((c) =>
  c.req.path.startsWith('/to/') ? c.rewrite(c.req.path.slice('/to'.length)) : c.notFound());
`,
      'middleware/02.replace.ts': `import { defineMiddleware } from 'void';
export const paths = ['/replaced/**'];
export default defineMiddleware(async (c, next) => {
  c.req.raw = new Request(c.req.raw, { headers: { 'X-By': 'middleware' } });
  await next();
});
`,
      'pages/index.tsx': page('home'),
      'pages/post/[id].tsx': page('post'),
      'pages/post/[id].server.ts': `export const revalidate = 60;
export const loader = (c) => c.notFound();
`,
      'pages/draft/[id].tsx': page('draft'),
      'pages/draft/[id].server.ts': 'export const loader = (c) => c.notFound();\n',
      'pages/mine/[id].tsx': page('mine'),
      'pages/mine/[id].server.ts': `export const revalidate = 60;
export const loader = (c) => (c.header('Cache-Control', 'private'), {});
`,
      'pages/inner/[id].tsx': page('inner'),
      'pages/stored/[id].tsx': page('stored'),
      'pages/stored/[id].server.ts': 'export const revalidate = 60;\n',
      'routes/item/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.notFound());
`,
      'routes/own/[status]/[policy].ts': `import { defineHandler } from 'void';
const policies = { private: 'private', 'no-store': 'no-store', public: 'public, max-age=5' };
export const GET = defineHandler((c) => {
  const policy = policies[c.req.param('policy')];
  return c.text('own', Number(c.req.param('status')), policy && { 'Cache-Control': policy });
});
`,
    },
    routing: {
      headers: {
        '/*': [`Cache-Control: ${byRule}`],
        '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
        '/post/*': [`CDN-Cache-Control: ${byRule}`],
        '/to/inner/*': [`CDN-Cache-Control: ${byRule}`],
        '/own/202/*': ['Cache-Control: no-store'],
        '/inner/*': ['X-Rule: inner', 'Cache-Control: no-store'],
        '/stored/*': ['X-Rule: stored', 'Cache-Control: public, max-age=60'],
        '/to/inner/ruled': ['X-Rule: asked'],
      },
      fallbacks: {
        '/lost/*': '/inner/lost',
        '/replaced/*': '/inner/replaced',
        '/to/none/*': '/inner/none',
      },
    },
  },
  cases: [
    // The second visit can get a stored answer.
    ...['/post/a', '/post/a', '/draft/a', '/item/a', '/refused/a', '/own/404/no-store'].map(
      (path) => ({ path, status: 404, cache: 'no-store' }),
    ),
    { path: '/own/404/none', status: 404, body: 'own', cache: byRule },
    { path: '/own/200/no-store', status: 200, cache: 'no-store' },
    { path: '/own/200/private', status: 200, cache: 'private' },
    { path: '/own/200/public', status: 200, cache: byRule },
    { path: '/own/200/none', status: 200, cache: byRule },
    { path: '/mine/a', status: 200, cache: 'private' },
    { path: '/mine/a', status: 200, cache: 'private' },
    // A rule can always be stricter.
    { path: '/own/202/private', status: 202, cache: 'no-store' },
    { path: '/own/202/public', status: 202, cache: 'no-store' },
    // After `c.rewrite()`, the rules of both paths. Those of the requested one come last.
    { path: '/to/inner/a', status: 200, body: 'page inner', rule: 'inner', cache: 'no-store' },
    { path: '/to/inner/ruled', status: 200, rule: 'asked', cache: 'no-store' },
    { path: '/to/stored/a', status: 200, body: 'page stored', rule: 'stored', cache: byRule },
    { path: '/to/stored/a', status: 200, body: 'page stored', rule: 'stored', cache: byRule },
    // Its `fallbacks` are for the path that has nothing.
    { path: '/to/lost/a', status: 200, body: 'page inner', rule: 'inner', cache: 'no-store' },
    { path: '/to/none/a', status: 404, rule: null, cache: 'no-store' },
    // Also when middleware there replaces `c.req.raw`.
    { path: '/to/replaced/a', status: 200, body: 'page inner', rule: 'inner', cache: 'no-store' },
  ],
};
export const rewritten: FileRoutingTable = {
  app: {
    files: {
      'middleware/01.guard.ts': `import { defineMiddleware } from 'void';
export const paths = ['/guard/**', '/plans', '/manual/'];
export default defineMiddleware(async (c, next) => {
  if (!c.req.header('X-Signed-In')) return c.text('sign in', 401);
  await next();
});
`,
      'pages/index.tsx': page('home'),
      ...Object.fromEntries(
        ['', 'guard/'].flatMap((folder) =>
          ['a b.txt', 'ü.txt', 'fresh.txt', 'page.html', 'docs/index.html'].map((name) => [
            `public/${folder}${name}`,
            `file ${folder}${name}`,
          ]),
        ),
      ),
      'public/plans.html': 'file plans',
      'public/manual/index.html': 'file manual',
    },
    routing: {
      headers: {
        '/fresh.txt': ['Cache-Control: no-store'],
        '/guard/fresh.txt': ['Cache-Control: no-store'],
        '/page': ['X-Rule: page'],
        '/docs/': ['X-Rule: folder'],
        '/guard/page': ['X-Rule: page'],
        '/guard/docs/': ['X-Rule: folder'],
      },
      rewrites: {
        '/to/*': '/:splat',
        '/space': '/a b.txt',
        '/accent': '/ü.txt',
        '/html': '/page.html',
        '/folder': '/docs/index.html',
        '/up': '/guard/../page.html',
        '/fresh': '/fresh.txt',
        '/guard-space': '/guard/a b.txt',
        '/guard-accent': '/guard/ü.txt',
        '/guard-html': '/guard/page.html',
        '/guard-folder': '/guard/docs/index.html',
        '/guard-up': '/docs/../guard/page.html',
        '/guard-fresh': '/guard/fresh.txt',
        // Middleware covers the page's URL, and the rule names its file.
        '/named-plans': '/plans.html',
      },
    },
  },
  cases: [
    // A rule that names the file.
    { path: '/space', status: 200, body: 'file a b.txt' },
    { path: '/accent', status: 200, body: 'file ü.txt' },
    { path: '/html', status: 200, body: 'file page.html' },
    { path: '/folder', status: 200, body: 'file docs/index.html' },
    { path: '/up', status: 200, body: 'file page.html' },
    { path: '/fresh', status: 200, body: 'file fresh.txt', cache: 'no-store' },
    { path: '/named-plans', status: 200, body: 'file plans' },
    // An HTML file has the headers of the URL that it answers at.
    ...[
      ['html', 'page'],
      ['up', 'page'],
      ['folder', 'folder'],
    ].flatMap(([name, rule]) => [
      { path: `/${name}`, status: 200, rule },
      { path: `/guard-${name}`, init: signedIn, status: 200, rule },
    ]),
    ...[
      ['/guard-space', 'a b.txt'],
      ['/guard-accent', 'ü.txt'],
      ['/guard-html', 'page.html'],
      ['/guard-folder', 'docs/index.html'],
      ['/guard-up', 'page.html'],
      ['/guard-fresh', 'fresh.txt'],
    ].flatMap(([path, name]) => [
      { path, ...signIn },
      { path, init: signedIn, status: 200, body: `file guard/${name}` },
    ]),
    { path: '/guard-fresh', init: signedIn, status: 200, cache: 'no-store' },
    // A refusal has them too.
    { path: '/guard-html', ...signIn, rule: 'page' },
    { path: '/guard-folder', ...signIn, rule: 'folder' },
    // A visitor who picks the name.
    { path: '/to/a%20b.txt', status: 200, body: 'file a b.txt' },
    { path: '/to/%C3%BC.txt', status: 200, body: 'file ü.txt' },
    { path: '/to/fresh.txt', status: 200, cache: 'no-store' },
    { path: '/to/page.html', status: 307, location: '/page' },
    { path: '/to/docs/index.html', status: 307, location: '/docs/' },
    { path: '/to/plans.html', status: 307, location: '/plans' },
    { path: '/to/manual/index.html', status: 307, location: '/manual/' },
    { path: '/to/plans', ...signIn },
    { path: '/to/manual/', ...signIn },
    ...['a%20b.txt', '%C3%BC.txt', 'page.html', 'page', 'docs/index.html', 'fresh.txt'].map(
      (name) => ({ path: `/to/guard/${name}`, ...signIn }),
    ),
    ...['/to/docs/..%2Fguard%2Fpage.html', '/to//guard/page.html', '/to/%67uard/page.html'].map(
      (path) => ({ path, lacks: 'file', status: 0 }),
    ),
  ],
};

/** Files at the URLs of WebSocket routes. Only Cloudflare and a platform have those. */
export const sockets: FileRoutingTable = {
  app: {
    files: {
      'pages/index.tsx': page('home'),
      'src/messages.ts': `const anything = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
};
export const messages = { client: anything, server: anything };
`,
      // Takes this app and nobody else, whatever they ask for.
      'routes/computers/[id].ws.ts': `import { defineRoom } from 'void/ws';
import { messages } from '../../src/messages.ts';
export const allowApps = ['front-door'];
export default defineRoom({ messages });
`,
      'routes/rooms/[id].ws.ts': `import { defineRoom } from 'void/ws';
import { messages } from '../../src/messages.ts';
export default defineRoom({ messages });
`,
      'public/computers/notes.txt': 'file notes',
      'public/rooms/notes.txt': 'file open',
    },
    routing: {},
  },
  cases: [
    { path: '/computers/notes.txt', status: 403, lacks: 'file' },
    { path: '/computers/notes.txt', init: { method: 'HEAD' }, status: 403 },
    { path: '/rooms/notes.txt', status: 200, body: 'file open' },
  ],
};

/** Pages that the build renders. It lists the files again after that, and keeps the app's rules. */
export const prerendered: FileRoutingTable = {
  app: {
    files: {
      'pages/index.tsx': page('home'),
      'pages/about.tsx': page('about'),
      'public/notes.txt': 'file notes',
      'public/_headers': '/about\n  X-Rule: authored\n/notes.txt\n  X-Rule: authored\n',
    },
    routing: { headers: { '/': ['X-Rule: configured'] } },
    output: 'static',
  },
  cases: [
    { path: '/', status: 200, body: 'page home', rule: 'configured' },
    { path: '/about', status: 200, body: 'page about', rule: 'authored' },
    { path: '/notes.txt', status: 200, body: 'file notes', rule: 'authored' },
  ],
};

/** Writes an app into a playground of its own. */
export async function writeFileRoutingApp(
  target: 'cloudflare' | 'node',
  app: FileRoutingApp,
): Promise<IsolatedPlayground> {
  const repository = join(import.meta.dirname, '..', '..', '..', '..');
  const fixture = await createIsolatedPlayground(repository, 'playground/node-app');
  for (const folder of ['pages', 'routes', 'middleware', 'public']) {
    await rm(join(fixture.root, folder), { recursive: true, force: true });
  }
  const files = {
    ...app.files,
    'void.config.ts': `export default ${JSON.stringify({ target, routing: app.routing, output: app.output, csp: app.csp, cloudflare: app.cloudflare })};\n`,
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(fixture.root, file)), { recursive: true });
    await writeFile(join(fixture.root, file), content);
  }
  return fixture;
}

export type FileRoutingServer = {
  origin: string;
  ask: (
    path: string,
    init: { method?: string; headers: Record<string, string>; redirect: 'manual'; body?: string },
  ) => Promise<Response>;
};

/** One test for each case. The server may start after this is called. */
export function checkFileRouting(
  table: ReadonlyArray<FileRoutingCase>,
  findServer: () => FileRoutingServer,
  mode: 'dev' | 'production',
): void {
  it.each(
    (mode === 'dev' ? table.filter((entry) => !entry.isBuilt) : table).map((entry) => ({
      ...entry,
      method: entry.init?.method ?? 'GET',
      request: JSON.stringify(entry.init?.headers ?? {}),
    })),
  )(
    '$method $path $request',
    async ({ path, init, method: _method, request: _request, isBuilt: _isBuilt, ...expected }) => {
      const { origin, ask } = findServer();
      const response = await ask(path, {
        redirect: 'manual',
        ...init,
        headers: { Origin: origin, ...init?.headers },
      });
      const body = await response.text();
      if (expected.status > 0) {
        expect(response.status, body).toBe(expected.status);
      }
      if (expected.body !== undefined) {
        expect(body).toContain(expected.body);
      }
      if (expected.lacks !== undefined) {
        expect(body).not.toContain(expected.lacks);
      }
      if (expected.location !== undefined) {
        // A page's redirect has the whole URL.
        const location = response.headers.get('Location')?.replace(origin, '');
        expect(location).toBe(expected.location);
      }
      if (expected.type !== undefined) {
        // Vite writes no space before the charset.
        expect(response.headers.get('Content-Type')?.replace(/;\s*/, '; ')).toBe(expected.type);
      }
      if (expected.tag !== undefined) {
        expect(response.headers.has('ETag')).toBe(expected.tag);
      }
      if (expected.rule !== undefined) {
        expect(response.headers.get('X-Rule')).toBe(expected.rule);
      }
      if (expected.ran !== undefined) {
        expect(response.headers.get('X-Ran')).toBe(expected.ran);
      }
      if (expected.sharedWith !== undefined) {
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(expected.sharedWith);
      }
      if (expected.cache !== undefined && mode === 'production') {
        expect(response.headers.get('Cache-Control')).toBe(expected.cache);
        if (expected.cache === 'no-store') {
          expect(response.headers.get('CDN-Cache-Control')).toBeNull();
        }
      }
    },
  );
}
