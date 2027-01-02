/**
 * The responses of deployments without `filesFirst`. They were made for the router of their time, and
 * a platform upgrade doesn't deploy them again, so it must not change what they respond.
 *
 * The expected responses in `fixtures/earlier-deployments.json` are the responses of the dispatch
 * before `filesFirst`. They were recorded with `RECORD_EARLIER_DEPLOYMENTS=1` in a checkout of it. Do
 * not record them again from newer code.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';
import {
  createAssetStore,
  createAssetStoreEnv,
  fakeAssetHash,
  writeShardedDeployment,
} from '../asset-index-fixture.ts';
import { createMockExecutionContext, waitForBackgroundTasks } from '../execution-context.ts';

const PROJECT = 'proj-earlier';
const RECORDED = fileURLToPath(
  new URL('../fixtures/earlier-deployments.json', import.meta.url).href,
);

const FILES: Record<string, string> = {
  '/index.html': 'home page',
  '/404.html': 'missing page',
  '/about.html': 'about page',
  '/both': 'both, without an extension',
  '/both.html': 'both, the page',
  '/docs/index.html': 'docs page',
  '/docs/404.html': 'missing page of docs',
  '/robots.txt': 'robots',
  '/empty.txt': '',
  '/LICENSE': 'license',
  '/a b.txt': 'name with a space',
  '/café.txt': 'name with an accent',
  '/assets/app-1a2b.js': 'current script',
  '/assets/config.json': '{"public":"file"}',
  '/assets/guide.html': 'page in the assets folder',
  '/assets/v1%20doc.txt': 'name with a percent sign',
  '/assets/v1 doc.txt': 'the same name with a space',
};
const RECENT_FILES: Record<string, string> = {
  '/assets/old-9z.js': 'script of the previous deployment',
  '/assets/removed.json': 'public file of the previous deployment',
  '/.vite/manifest.json': JSON.stringify({
    main: { file: 'assets/old-9z.js', immutableFiles: ['assets/old-9z.js'] },
  }),
};
const PATHS = [
  '/',
  '/index.html',
  '/about',
  '/about/',
  '/about.html',
  '/both',
  '/both.html',
  '/docs',
  '/docs/',
  '/docs/none',
  '/robots.txt',
  '/empty.txt',
  '/LICENSE',
  '/a%20b.txt',
  '/caf%C3%A9.txt',
  '/%72obots.txt',
  '/none',
  '/none.js',
  '/api/none',
  '/.vite/manifest.json',
  '/assets/',
  '/assets/app-1a2b.js',
  '/assets/app-1a2b.js?v=1',
  '/assets/config.json',
  '/assets/guide',
  '/assets/guide.html',
  '/assets/v1%20doc.txt',
  '/assets/v1%2520doc.txt',
  '/assets/old-9z.js',
  '/assets/removed.json',
  '/assets/none.js',
  '/assets/none',
  '/assets/current',
  '/latest.js',
  '/shop/none',
  '/rewritten.js',
  '/rewritten-name',
  '/moved?a=1',
];
/** The paths where storage matters: a file, a page, and what stands in for a missing one. */
const STORAGE_PATHS = [
  '/robots.txt',
  '/about',
  '/none',
  '/assets/app-1a2b.js',
  '/assets/old-9z.js',
  '/assets/none.js',
  '/assets/current',
  '/latest.js',
];

const headerRules = [
  { pattern: '/', headers: [['Link', '</hero.png>; rel=preload']] },
  { pattern: '/*', headers: [['X-Every', '1']] },
  { pattern: '/robots.txt', headers: [['Cache-Control', 'public, max-age=60']] },
  { pattern: '/about', headers: [['X-Rule', 'about']] },
  { pattern: '/:name', headers: [['X-Name', 'text']] },
  {
    pattern: '/assets/*',
    headers: [
      ['X-Rule', 'assets'],
      ['Cache-Control', 'no-store'],
    ],
  },
];
const redirectRules = [
  { source: '/moved', destination: '/about', status: 301 },
  { source: '/rewritten.js', destination: '/assets/app-1a2b.js', status: 200 },
  { source: '/rewritten-name', destination: '/a b.txt', status: 200 },
];
const fallbackRules = [
  { source: '/latest.js', destination: '/assets/app-1a2b.js', status: 200 },
  { source: '/assets/current', destination: '/robots.txt', status: 200 },
  { source: '/shop/*', destination: '/about.html', status: 200 },
];

type Visit = Readonly<{ label: string; init?: RequestInit; again?: boolean }>;
const VISITS: ReadonlyArray<Visit> = [
  { label: 'GET', again: true },
  { label: 'GET signed in', init: { headers: { Cookie: 'session=1' } } },
  { label: 'HEAD', init: { method: 'HEAD' } },
  { label: 'GET part', init: { headers: { Range: 'bytes=0-3' } } },
  { label: 'GET part signed in', init: { headers: { Range: 'bytes=0-3', Cookie: 'session=1' } } },
];

type Storage = Readonly<{
  /** Whether a read of a KV or R2 key goes wrong. */
  affects: (key: string) => boolean;
  read: () => Promise<void>;
}>;
const wait = async (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
const fails = async () => {
  throw new Error('storage is down');
};
const hangs = async () => new Promise<void>(() => {});
const isIndex = (key: string) => key.startsWith('manifest:');
const isBytes = (key: string) => key.startsWith('asset-segments/');
const STORAGE: Record<string, Storage> = {
  'every read takes 150 ms': { affects: () => true, read: async () => wait(150) },
  'every read takes 400 ms': { affects: () => true, read: async () => wait(400) },
  'the lists of files fail': { affects: isIndex, read: fails },
  'the lists of files hang': { affects: isIndex, read: hangs },
  'the bytes fail': { affects: isBytes, read: fails },
  'the bytes hang': { affects: isBytes, read: hangs },
  'the recent deployments fail': { affects: (key) => key.startsWith('recent-'), read: fails },
  'the recent deployments hang': { affects: (key) => key.startsWith('recent-'), read: hangs },
  'the previous list fails': { affects: (key) => key.includes(':previous'), read: fails },
};

/** Cloudflare's asset layer in front of an app, and the app behind it. */
function workerAnswer(request: Request): Response {
  const { pathname } = new URL(request.url);
  if (pathname === '/feed.xml') {
    return new Response('feed of the app', { headers: { 'Content-Type': 'application/xml' } });
  }
  const file = [pathname, `${pathname}.html`, `${pathname}index.html`].find(
    (path) => path in FILES,
  );
  return file
    ? new Response(FILES[file], {
        headers: {
          'Cache-Control': 'public, max-age=0, must-revalidate',
          'Content-Type': file.endsWith('.html') ? 'text/html' : 'application/octet-stream',
          ETag: `"${fakeAssetHash(FILES[file])}"`,
        },
      })
    : new Response('the app has nothing here', {
        status: 404,
        headers: { 'X-Void-No-Match': '1', 'X-Void-Asset-Miss': '1' },
      });
}

const PAGES: Record<string, HeadersInit> = {
  '/news': { 'X-Page': 'news' },
  '/news.xml': {},
  '/own-policy': { 'Cache-Control': 'private' },
  '/own-cookie': { 'Set-Cookie': 'visit=1' },
  '/languages': { Vary: 'Accept-Language' },
};
/** Pages that a platform keeps. Each render has another number. */
function createPages() {
  let renders = 0;
  return (request: Request): Response => {
    const { pathname } = new URL(request.url);
    const count = ++renders;
    if (!(pathname in PAGES)) {
      return new Response(`missing ${count}`, { status: 404 });
    }
    const headers = new Headers(PAGES[pathname]);
    headers.set('Content-Type', 'text/html; charset=utf-8');
    const data = `<script id="__VOID_PAGE_DATA__" type="application/json">{"n":${count}}</script>`;
    return new Response(`<p>${count}</p>${data}`, { headers });
  };
}
/** Visits to one page, in this order. A number is a pause in seconds. */
const PAGE_VISITS: ReadonlyArray<Visit | number> = [
  { label: '1 GET' },
  { label: '2 GET' },
  { label: '3 GET signed in', init: { headers: { Cookie: 'session=1' } } },
  { label: '4 HEAD', init: { method: 'HEAD' } },
  { label: '5 GET part', init: { headers: { Range: 'bytes=0-3' } } },
  {
    label: '6 GET data',
    init: { headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': '2' } },
  },
  { label: '7 POST', init: { method: 'POST' } },
  { label: '8 GET' },
  61,
  { label: '9 GET, 61 seconds later' },
  { label: '10 GET' },
];

const isStatic = (id: string) => ({ staticDeploymentId: id, version: id });
const isWorker = (id: string) => ({
  workerName: 'app',
  assetManifestId: id,
  version: id,
  type: 'void',
  ssr: true,
});
type Deployment = {
  routing: (id: string) => Record<string, unknown>;
  /** The files that it doesn't have. */
  without?: Array<string>;
  paths?: Array<string>;
};
const DEPLOYMENTS: Record<string, Deployment> = {
  'a static site': {
    routing: (id) => ({
      ...isStatic(id),
      type: 'static',
      assetConfig: { not_found_handling: '404-page' },
    }),
  },
  'a static site with rules': {
    routing: (id) => ({
      ...isStatic(id),
      type: 'static',
      assetConfig: { not_found_handling: '404-page' },
      headerRules,
      redirectRules,
      fallbackRules,
    }),
  },
  'a static site without a 404 page': {
    routing: (id) => ({ ...isStatic(id), type: 'static' }),
    without: ['/404.html', '/docs/404.html'],
  },
  'a single-page app': {
    routing: (id) => ({
      ...isStatic(id),
      type: 'spa',
      assetConfig: { not_found_handling: 'single-page-application' },
    }),
  },
  'a single-page app with rules': {
    routing: (id) => ({
      ...isStatic(id),
      type: 'spa',
      assetConfig: { not_found_handling: 'single-page-application' },
      headerRules,
      redirectRules,
      fallbackRules,
    }),
  },
  'an app with a Worker': {
    routing: isWorker,
    paths: [...PATHS, '/feed.xml'],
  },
  'an app with a Worker and rules': {
    routing: (id) => ({ ...isWorker(id), headerRules, redirectRules, fallbackRules }),
    paths: [...PATHS, '/feed.xml'],
  },
  'an app whose Worker sees every request first': {
    routing: (id) => ({
      ...isWorker(id),
      assetConfig: { run_worker_first: ['/**'] },
      headerRules,
      fallbackRules,
    }),
    paths: [...PATHS, '/feed.xml'],
  },
};

const edgeCache = new Map<string, Response>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('caches', {
    default: {
      match: async (key: Request) => edgeCache.get(key.url)?.clone(),
      put: async (key: Request, response: Response) => {
        edgeCache.set(key.url, response.clone());
      },
      delete: async (key: Request) => edgeCache.delete(key.url),
    },
  });
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function start(
  { routing, without = [] }: Deployment,
  storage?: Storage,
  answer: (request: Request) => Response = workerAnswer,
) {
  const store = createAssetStore();
  const files = Object.fromEntries(
    Object.entries(FILES).filter(([path]) => !without.includes(path)),
  );
  writeShardedDeployment(store, PROJECT, 'current', files, { shards: 5 });
  writeShardedDeployment(store, PROJECT, 'previous', RECENT_FILES, { shards: 2 });
  store.r2.set(
    `recent-deployments/${PROJECT}.json`,
    JSON.stringify({ deployments: ['current', 'previous'] }),
  );
  const { env: stored } = createAssetStoreEnv(store, {
    projectId: PROJECT,
    hashedAssetsPrefix: 'assets',
    ...routing('current'),
  });
  const pages = new Map<string, Pick<R2PutOptions, 'customMetadata'> & { value: ArrayBuffer }>();
  const affect = async (key: string) => {
    if (storage?.affects(key)) {
      await storage.read();
    }
  };
  const env = {
    ...stored,
    DISPATCH: { get: () => ({ fetch: async (request: Request) => answer(request) }) },
    DISPATCH_TIMEOUT_MS: '3000',
    ROUTING: {
      get: async (key: string) => {
        // The routing record itself isn't what this is about.
        await (isIndex(key) ? affect(key) : undefined);
        return stored.ROUTING.get(key);
      },
    },
    STATIC_ASSETS_R2: {
      get: async (key: string, options?: R2GetOptions) => {
        await affect(key);
        const page = pages.get(key);
        return page
          ? { arrayBuffer: async () => page.value, customMetadata: page.customMetadata }
          : stored.STATIC_ASSETS_R2.get(key, options);
      },
      put: async (
        key: string,
        value: ArrayBuffer,
        options: Pick<R2PutOptions, 'customMetadata'>,
      ) => {
        pages.set(key, { value, customMetadata: options.customMetadata });
      },
      delete: async (key: string) => {
        pages.delete(key);
      },
      head: async (key: string) => pages.get(key) ?? null,
      list: async ({ prefix = '' }: R2ListOptions) => ({
        objects: [...pages.keys()].flatMap((key) => (key.startsWith(prefix) ? [{ key }] : [])),
        truncated: false,
      }),
    },
  } as unknown as Env;
  edgeCache.clear();
  return async (path: string, init?: RequestInit): Promise<string> => {
    const ctx = createMockExecutionContext();
    const pending = app.fetch(new Request(`https://app.void.app${path}`, init), env, ctx);
    for (let waited = 0; waited < 40; waited++) {
      await vi.advanceTimersByTimeAsync(100);
    }
    const response = await pending;
    const body = await response.text();
    await waitForBackgroundTasks(ctx);
    const headers = [...response.headers].map(([header, value]) => `${header}: ${value}`).sort();
    // The platform's own error page is long, and its text isn't what this is about.
    const bytes = body.length > 80 ? `${body.length} bytes ${fakeAssetHash(body)}` : body;
    return [response.status, ...headers, '', bytes].join('\n');
  };
}

/** Requests by the response they get, so that equal ones are recorded once. */
type RecordedResponses = Record<string, Array<string>>;

async function visitEach(
  name: string,
  paths: ReadonlyArray<string>,
  visits: ReadonlyArray<Visit>,
  storage?: Storage,
): Promise<RecordedResponses> {
  const responses: RecordedResponses = {};
  for (const path of paths) {
    for (const { label, init, again } of visits) {
      const ask = start(DEPLOYMENTS[name], storage);
      (responses[await ask(path, init)] ??= []).push(`${label} ${path}`);
      if (again) {
        (responses[await ask(path, init)] ??= []).push(`${label} ${path} again`);
      }
    }
  }
  return responses;
}

const isRecording = process.env.RECORD_EARLIER_DEPLOYMENTS === '1';
const recorded: Record<string, RecordedResponses> = isRecording
  ? {}
  : (JSON.parse(readFileSync(RECORDED, 'utf8')) as Record<string, RecordedResponses>);

function expectRecorded(name: string, responses: RecordedResponses): void {
  if (isRecording) {
    recorded[name] = responses;
    writeFileSync(RECORDED, `${JSON.stringify(recorded, null, 2)}\n`);
  }
  // By request, so that a difference names the ones that changed.
  const byRequest = (all: RecordedResponses) =>
    Object.fromEntries(
      Object.entries(all).flatMap(([response, requests]) =>
        requests.map((request) => [request, response]),
      ),
    );
  expect(byRequest(responses)).toEqual(byRequest(recorded[name]));
}

async function visitPage(path: string, deployment: Deployment): Promise<RecordedResponses> {
  const responses: RecordedResponses = {};
  const ask = start(deployment, undefined, createPages());
  for (const visit of PAGE_VISITS) {
    if (typeof visit === 'number') {
      await vi.advanceTimersByTimeAsync(visit * 1000);
    } else {
      (responses[await ask(path, visit.init)] ??= []).push(`${visit.label} ${path}`);
    }
  }
  return responses;
}

describe('a deployment without `filesFirst` keeps its responses', () => {
  for (const [name, { paths = PATHS }] of Object.entries(DEPLOYMENTS)) {
    it(name, async () => {
      expectRecorded(name, await visitEach(name, paths, VISITS));
    });
  }

  it.each([...Object.keys(PAGES), '/moved', '/latest', '/none'])(
    'an app with cached pages, at %s',
    async (path) => {
      const deployment: Deployment = {
        routing: (id) => ({
          ...isWorker(id),
          headerRules,
          redirectRules: [{ source: '/moved', destination: '/news', status: 200 }],
          fallbackRules: [{ source: '/latest', destination: '/news', status: 200 }],
          revalidate: { '/*': 60 },
          pages: Object.keys(PAGES).map((pattern) => ({ pattern, revalidate: 60 })),
        }),
      };
      expectRecorded(`cached pages, at ${path}`, await visitPage(path, deployment));
    },
  );

  for (const name of [
    'a static site with rules',
    'a single-page app with rules',
    'an app with a Worker and rules',
  ]) {
    for (const [state, storage] of Object.entries(STORAGE)) {
      it(`${name}, when ${state}`, async () => {
        const visits = VISITS.filter(({ label }) => label === 'GET' || label === 'GET signed in');
        expectRecorded(
          `${name}, when ${state}`,
          await visitEach(name, STORAGE_PATHS, visits, storage),
        );
      });
    }
  }
});
