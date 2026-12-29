import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findDeployFile, matchPattern, matchSegmentPattern } from '@void/edge';
import { toSlash } from 'pathslash';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { findDevReceiver } from '../../src/plugin-dev-requests.ts';
import type { DevAppPaths } from '../../src/plugin-dev-requests.ts';
import { namedPathMatcher } from '../../src/runtime/routing/vite-module.ts';

let root: string;
const FILES = [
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
});
afterAll(() => rm(root, { recursive: true, force: true }));

function appWith(
  options: { routes?: Array<string>; redirects?: Array<string>; paths?: Array<string> } = {},
): DevAppPaths {
  const { routes = [], redirects = [], paths = [] } = options;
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
    isRouted: (path) => routes.some((pattern) => matchSegmentPattern(pattern, path)),
    hasHeaderRule: (path) => path.startsWith('/workers/'),
    isNamedByMiddleware: namedPathMatcher(paths),
  };
}

/** Vite's graph has the files that the code of a page imports. */
const imported = new Set<string>();
const server = {
  config: { assetsInclude: () => false },
  environments: {
    client: {
      moduleGraph: {
        getModulesByFile: (file: string) => (imported.has(file) ? new Set() : undefined),
        getModuleByUrl: async () => undefined,
      },
      pluginContainer: {
        resolveId: async (id: string) => {
          if (id === '/styles/made-up.css' || id === '/draft.txt') {
            return { id };
          }
          return id === '/releases/1.2' ? { id: `${root}/releases/1.2.json` } : null;
        },
        load: async () => null,
      },
    },
  },
} as unknown as Parameters<typeof findDevReceiver>[2];

const script = { 'sec-fetch-dest': 'script' };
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
    // Not in a folder of the project, or in one that has no modules for the browser.
    ['/main.ts', 'app'],
    ['/video/part.ts', 'app'],
    ['/.cache/main.ts', 'app'],
    ['/__generated/main.ts', 'app'],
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

  it('is the app where a route matches, unless a page loads the module', async () => {
    const app = appWith({ routes: ['/:path{.+}'] });
    for (const url of ['/pages/login.tsx', '/pages/login.css', '/main.ts']) {
      expect(
        await findDevReceiver(root, app, server, { url, method: 'GET', headers: {} }),
        url,
      ).toBe('app');
      expect(
        await findDevReceiver(root, app, server, { url, method: 'GET', headers: document }),
        url,
      ).toBe('app');
      expect(
        await findDevReceiver(root, app, server, { url, method: 'GET', headers: script }),
        url,
      ).toBe('module');
    }
    for (const url of [
      '/pages/none.tsx',
      '/account',
      '/media/part.ts',
      '/public/account/list.ts',
      '/src/%00.ts',
      `/src/${'a'.repeat(5000)}.ts`,
    ]) {
      expect(
        await findDevReceiver(root, app, server, { url, method: 'GET', headers: script }),
        url,
      ).toBe('app');
    }
    // What `fetch()` asks for can be a route whose file only the server reads.
    const fetched = { 'sec-fetch-dest': 'empty', accept: '*/*' };
    // `secureHeaders()` keeps the browser from sending `Referer` too.
    const plainHttp = { accept: '*/*', host: '192.0.2.1:5173' };
    for (const headers of [fetched, plainHttp]) {
      const notes = { url: '/src/notes.md', method: 'GET', headers };
      expect(await findDevReceiver(root, app, server, notes)).toBe('app');
      imported.add(`${root}/src/notes.md`);
      expect(await findDevReceiver(root, app, server, notes)).toBe('module');
      imported.clear();
      const madeUp = { url: '/styles/made-up.css?t=1766700000000', method: 'GET', headers };
      expect(await findDevReceiver(root, app, server, madeUp)).toBe('module');
      // Vite adds the extension of a file to find one.
      const draft = { url: '/draft.txt', method: 'GET', headers };
      expect(await findDevReceiver(root, app, server, draft)).toBe('app');
      const release = { url: '/releases/1.2', method: 'GET', headers };
      expect(await findDevReceiver(root, app, server, release)).toBe('app');
    }
    // Not a browser, which would say what it loads here.
    imported.add(`${root}/src/notes.md`);
    const curl = { url: '/src/notes.md', method: 'GET', headers: { host: 'localhost:5173' } };
    expect(await findDevReceiver(root, app, server, curl)).toBe('app');
    imported.clear();
    // A folder that is named like a file.
    const folder = { url: '/docs/v1.2', method: 'GET', headers: script };
    expect(await findDevReceiver(root, app, server, folder)).toBe('app');
    const redirected = appWith({ redirects: ['/src/*'] });
    const main = { url: '/src/main.ts', method: 'GET', headers: script };
    expect(await findDevReceiver(root, redirected, server, main)).toBe('app');
  });

  it('is the Worker first where middleware names the path, or a header rule matches', async () => {
    const named = appWith({ paths: ['/**', '!/assets/**', '/src/**'] });
    const ask = (app: DevAppPaths, url: string) =>
      findDevReceiver(root, app, server, { url, method: 'GET', headers: {} });
    expect(await ask(named, '/src/main.ts')).toBe('module');
    expect(await ask(named, '/pages/login.tsx')).toBe('vite');
  });
});
