import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findDeployFile, matchPattern, matchSegmentPattern } from '@void/edge';
import { toSlash } from 'pathslash';
import { createServer } from 'vite';
import type { ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { findDevReceiver } from '../../src/plugin-dev-requests.ts';
import type { DevAppPaths } from '../../src/plugin-dev-requests.ts';
import { namedPathMatcher } from '../../src/runtime/routing/vite-module.ts';

let root: string;
let server: ViteDevServer;
const FILES = [
  'LICENSE',
  'main.ts',
  'pages/login.tsx',
  'pages/login.css',
  'src/main.ts',
  'src/notes.md',
  'docs/v1.2/index.md',
  'releases/1.2.json',
  'media/part.ts',
  '.cache/main.ts',
  '__generated/main.ts',
  'public/account/list.ts',
  'public/media/part.ts',
  'public/src/hello.ts.html',
  'public/src/demo.ts/index.html',
  'public/draft.txt',
];

beforeAll(async () => {
  root = toSlash(realpathSync.native(await mkdtemp(join(tmpdir(), 'void-dev-requests-'))));
  for (const file of FILES) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), '');
  }
  await symlink(join(root, 'public'), join(root, 'src/link'), 'junction');
  server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
    plugins: [
      { name: 'made-up', resolveId: (id) => (id === '/styles/made-up.css' ? id : undefined) },
    ],
  });
});
afterAll(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
});

function appWith(
  options: Partial<Record<'routes' | 'pages' | 'redirects' | 'paths', Array<string>>> = {},
): DevAppPaths {
  const { routes = [], pages = [], redirects = [], paths = [] } = options;
  const isRoute = (path: string) => routes.some((pattern) => matchSegmentPattern(pattern, path));
  const files = Object.fromEntries(
    FILES.flatMap((file) =>
      // `.assetsignore` can leave a file out.
      file.startsWith('public/') && file !== 'public/draft.txt' ? [[file.slice(6), 0]] : [],
    ),
  );
  return {
    publicDir: `${root}/public`,
    isPublicFile: (path) => findDeployFile(files, path) !== undefined,
    isRedirected: ({ pathname }) => redirects.some((source) => matchPattern(source, pathname)),
    isRoute,
    isRouted: (path) =>
      isRoute(path) || pages.some((pattern) => matchSegmentPattern(pattern, path)),
    hasHeaderRule: (path) => path.startsWith('/workers/'),
    isNamedByMiddleware: namedPathMatcher(paths),
  };
}

const module = { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' };
const image = { 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' };
const fetched = { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', accept: '*/*' };
/** Plain HTTP from another computer. `secureHeaders()` keeps the browser from sending `Referer` too. */
const plain = { accept: '*/*', host: '192.0.2.1:5173' };
const document = { 'sec-fetch-dest': 'document', accept: 'text/html' };

describe('who a request in dev is for', () => {
  it.each<[string, Awaited<ReturnType<typeof findDevReceiver>>]>([
    ['/@vite/client', 'vite'],
    ['/node_modules/a/index.js', 'vite'],
    ['/src/main.ts', 'vite'],
    ['/src/main.ts?t=1', 'vite'],
    ['/src/missing.ts', 'vite'],
    ['/pages/login.tsx', 'vite'],
    // A public file, at each URL that leads to it.
    ['/media/part.ts', 'app'],
    ['/src/hello.ts', 'app'],
    ['/src/hello.ts.html', 'app'],
    ['/src/demo.ts', 'app'],
    ['/src/demo.ts/', 'app'],
    ['/src//hello.ts', 'app'],
    // One segment for a route such as `/:slug`, and no file for Vite.
    ['/src%2Fmain.ts', 'app'],
    ['/src/%6Dain.ts', 'vite'],
    ['/src/h%65llo.ts', 'app'],
    // Its folder is not a way around that.
    ['/public/account/list.ts', 'app'],
    ['/src/../account/list.ts', 'app'],
    ['/src/%2e%2e/account/list.ts', 'app'],
    ['/src/..%2Fpublic/account/list.ts', 'app'],
    ['/src%5C..%5Cpublic/account/list.ts', 'app'],
    ['//public/account/list.ts', 'app'],
    ['/src/link/account/list.ts', 'app'],
    // Not in a folder of the project, or in one that starts with a dot.
    ['/main.ts', 'app'],
    ['/video/part.ts', 'app'],
    ['/.cache/main.ts', 'app'],
    ['/__generated/main.ts', 'vite'],
    ['/src', 'app'],
    ['/src/protected', 'app'],
    ['/src/notes.md', 'app'],
    ['/pages/login.css', 'app'],
    ['*', 'app'],
    ['/src/%00.ts', 'vite'],
    [`/src/${'a'.repeat(5000)}.ts`, 'vite'],
  ])('%s: %s', async (url, receiver) => {
    expect(
      await findDevReceiver(root, appWith(), server, { url, method: 'GET', headers: {} }),
    ).toBe(receiver);
    expect(
      await findDevReceiver(root, appWith(), server, { url, method: 'GET', headers: document }),
    ).toBe(receiver);
  });

  // Where case matters there is no such folder, so this is not a module either.
  it('is the app for a public file in any case that the file system accepts', async () => {
    const request = { url: '/PUBLIC/account/list.ts', method: 'GET', headers: {} };
    expect(await findDevReceiver(root, appWith(), server, request)).toBe('app');
  });

  const receive = (app: DevAppPaths, url: string, headers: IncomingHttpHeaders) =>
    findDevReceiver(root, app, server, { url, method: 'GET', headers });

  it('is a route for each URL that it matches, except for an import of a file on disk', async () => {
    const app = appWith({ routes: ['/:path{.+}'] });
    for (const url of ['/pages/login.tsx', '/pages/login.css', '/main.ts']) {
      expect(await receive(app, url, module), url).toBe('module');
      expect(await receive(app, url, { 'sec-fetch-dest': 'worker' }), url).toBe('module');
      // A browser says here what it loads.
      for (const headers of [{}, document, image, fetched, { host: 'localhost:5173' }]) {
        expect(await receive(app, url, headers), url).toBe('app');
      }
    }
    expect(await receive(app, '/LICENSE?raw', module)).toBe('module');
    expect(await receive(app, '/main.ts', plain)).toBe('module');
    expect(await receive(app, '/pages/login.css', plain)).toBe('app');
    for (const url of ['/styles/made-up.css', '/docs/v1.2', '/draft.txt', '/src/%00.ts']) {
      expect(await receive(app, url, module), url).toBe('app');
    }
  });

  it('is a page only for a request for a page', async () => {
    const app = appWith({ pages: ['/:path{.+}'] });
    for (const url of [
      '/pages/login.tsx',
      '/src/notes.md',
      '/styles/made-up.css?t=1766700000000',
    ]) {
      for (const headers of [module, image, fetched, plain]) {
        expect(await receive(app, url, headers), url).toBe('module');
      }
      expect(await receive(app, url, document), url).toBe('app');
    }
    // Only an import says that a URL without an extension is no page.
    expect(await receive(app, '/LICENSE?raw', module)).toBe('module');
    expect(await receive(app, '/LICENSE', document)).toBe('app');
    for (const url of [
      '/pages/none.tsx',
      '/account',
      '/media/part.ts',
      '/draft.txt',
      '/public/account/list.ts',
      // A folder, and a file whose extension Vite adds.
      '/docs/v1.2',
      '/releases/1.2',
      '/src/%00.ts',
      `/src/${'a'.repeat(5000)}.ts`,
    ]) {
      for (const headers of [module, image, fetched, plain]) {
        expect(await receive(app, url, headers), url).toBe('app');
      }
    }
  });

  it('is the app for a Host that has more than a hostname and a port', async () => {
    for (const host of [
      'localhost/src/main.ts?',
      'localhost/src/main.ts#',
      String.raw`localhost\src/main.ts?`,
    ]) {
      expect(await receive(appWith(), '/draft.txt', { host }), host).toBe('app');
    }
    expect(await receive(appWith(), '/src/main.ts', { host: 'a@localhost' })).toBe('app');
  });

  it('is the app where a redirect matches', async () => {
    const app = appWith({ redirects: ['/src/*'] });
    expect(await receive(app, '/src/main.ts', module)).toBe('app');
  });

  it('is the Worker first where middleware names the path, or a header rule matches', async () => {
    const named = appWith({ paths: ['/**', '!/assets/**', '/src/**'] });
    expect(await receive(named, '/src/main.ts', {})).toBe('module');
    expect(await receive(named, '/pages/login.tsx', {})).toBe('vite');
  });
});
