import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { createAppFiles, createFileServer } from '../../src/runtime/routing/files.ts';
import type { AppFileList } from '../../src/runtime/routing/files.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';
import { createNodeAssets, readNodeFileList } from '../../src/runtime/routing/node-files.ts';

vi.mock('node:fs/promises', async (load) => {
  const original = await load<Record<string, unknown> & { open: typeof open }>();
  return { ...original, open: vi.fn(original.open) };
});

const BIG = 'x'.repeat(200_000);
const list: AppFileList = {
  policies: [
    [['cache-control', 'public, max-age=0, must-revalidate']],
    [['cache-control', 'public, max-age=31536000, immutable']],
  ],
  files: { '/a.txt': 0, '/big.bin': 0, '/about.html': 0, '/LICENSE': 0, '/assets/x-1.js': 1 },
  buildFolder: { path: '/assets/', patterns: [] },
  internal: ['/page.html', '/404.html', '/.vite/manifest.json'],
  ignored: ['/.env'],
};
let directory: string;
let url: URL;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'void-node-files-'));
  url = pathToFileURL(`${join(directory, 'client')}/`);
  await mkdir(join(directory, 'client/assets'), { recursive: true });
  await mkdir(join(directory, 'client/.vite'));
  await mkdir(join(directory, 'br/assets'), { recursive: true });
  for (const [file, content] of [
    ['client/a.txt', 'hello'],
    ['client/big.bin', BIG],
    ['client/about.html', 'about'],
    ['client/LICENSE', 'license'],
    ['client/page.html', 'prerendered'],
    ['client/404.html', 'not found'],
    ['client/.env', 'SECRET=1'],
    ['client/added.xml', '<added/>'],
    ['client/.vite/manifest.json', '{}'],
    ['client/assets/x-1.js', 'script()'],
    ['br/assets/x-1.js', 'compressed'],
  ]) {
    await writeFile(join(directory, file), content);
  }
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

const request = (path: string, init?: RequestInit) =>
  new Request(`http://app.test${path}`, { redirect: 'manual', ...init });

/** The file handler behind `next()`, as the generated app uses it. */
function createApp(files: AppFileList = list) {
  const assets = createNodeAssets(url, files);
  const app = new Hono();
  const routing = createRoutingRuntime(app, { nodeTarget: true });
  app.use(routing.contextMiddleware);
  app.use('*', async (c, next) => {
    await next();
    const status = Number(c.req.header('X-Refuse'));
    if (status) {
      c.res = c.text('no', status as 403);
    }
  });
  app.use(createAppFiles(files).handler(routing));
  app.all('*', (c) => c.text('page'));
  return (path: string, init?: RequestInit) => app.fetch(request(path, init), { ASSETS: assets });
}

describe('createNodeAssets', () => {
  it('sends a file with what a browser needs to keep it, and nothing the second time', async () => {
    const assets = createNodeAssets(url, list);
    const first = await assets.fetch(request('/a.txt'));
    expect(first.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(first.headers.get('Content-Length')).toBe('5');
    expect(await first.text()).toBe('hello');
    const headers = { 'If-None-Match': `"other", ${first.headers.get('ETag')}` };
    const second = await assets.fetch(request('/a.txt', { headers }));
    expect(second.status).toBe(304);
    expect(second.body).toBeNull();
    // Browsers show such a file only when it has no type, as on Cloudflare.
    const license = await assets.fetch(request('/LICENSE'));
    expect(license.headers.has('Content-Type')).toBe(false);
    await license.body?.cancel();
  });

  it('gives a file that was replaced on disk another ETag', async () => {
    const assets = createNodeAssets(url, { ...list, files: { ...list.files, '/config.js': 0 } });
    await writeFile(join(directory, 'client/config.js'), 'a = 1');
    const before = await assets.fetch(request('/config.js', { method: 'HEAD' }));
    await writeFile(join(directory, 'client/config.js'), 'a = 1000');
    const after = await assets.fetch(request('/config.js'));
    expect(after.headers.get('ETag')).not.toBe(before.headers.get('ETag'));
    expect(after.headers.get('Content-Length')).toBe('8');
    expect(await after.text()).toBe('a = 1000');
    await rm(join(directory, 'client/config.js'));
  });

  it.each([
    ['bytes=0-1', 206, 'he', 'bytes 0-1/5'],
    ['bytes=3-', 206, 'lo', 'bytes 3-4/5'],
    ['bytes=-2', 206, 'lo', 'bytes 3-4/5'],
    ['bytes=2-99', 206, 'llo', 'bytes 2-4/5'],
    ['bytes=0-4', 200, 'hello', null],
    ['bytes=5-', 416, '', 'bytes */5'],
    ['bytes=-0', 416, '', 'bytes */5'],
    ['bytes=0-1,3-4', 200, 'hello', null],
    ['lines=1-2', 200, 'hello', null],
  ])('answers Range %s', async (range, status, body, contentRange) => {
    const response = await createNodeAssets(url, list).fetch(
      request('/a.txt', { headers: { Range: range } }),
    );
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(body);
    expect(response.headers.get('Content-Range')).toBe(contentRange);
  });

  it('answers only for listed names, whatever the disk says', async () => {
    const assets = createNodeAssets(url, list);
    for (const path of ['/A.TXT', '/a.txt/', '/.env', '/none', '/../br/assets/x-1.js']) {
      expect((await assets.fetch(request(path))).status, path).toBe(404);
    }
    expect((await assets.fetch(request('/a.txt', { method: 'POST' }))).status).toBe(405);
    const redirect = await assets.fetch(request('/about.html?q=1'));
    expect([redirect.status, redirect.headers.get('Location')]).toEqual([307, '/about?q=1']);
    const followed = await assets.fetch(request('/about.html', { redirect: 'follow' }));
    expect(await followed.text()).toBe('about');
  });

  it('gives the app its own files, which no visitor gets before a route', async () => {
    const own = await createNodeAssets(url, list).fetch(new Request('http://app.test/404.html'));
    expect(await own.text()).toBe('not found');
    for (const path of ['/page', '/404.html', '/.vite/manifest.json', '/.env']) {
      expect(await (await createApp()(path)).text(), path).toBe('page');
    }
  });

  it('sends the compressed variant to a client that takes it', async () => {
    const variants = new Map([
      ['br', pathToFileURL(`${join(directory, 'br')}/`)],
      ['gzip', pathToFileURL(`${join(directory, 'none')}/`)],
    ]);
    const assets = createNodeAssets(url, list, variants);
    const get = async (headers: Record<string, string>) => {
      const response = await assets.fetch(request('/assets/x-1.js', { headers }));
      expect(response.headers.get('Vary')).toBe('Accept-Encoding');
      return [response.headers.get('Content-Encoding'), await response.text()];
    };
    expect(await get({ 'Accept-Encoding': 'gzip, br' })).toEqual(['br', 'compressed']);
    expect(await get({ 'Accept-Encoding': 'br;q=0, *;q=0' })).toEqual([null, 'script()']);
    expect(await get({ 'Accept-Encoding': 'br', Range: 'bytes=0-5' })).toEqual([null, 'script']);
  });

  it('adds files that a script put in the output after the build', async () => {
    const files = readNodeFileList(url, list, [
      { pattern: '/*.xml', headers: [['Cache-Control', 'no-store']] },
    ]);
    expect(Object.keys(files.files)).toEqual([...Object.keys(list.files), '/added.xml']);
    const response = await createApp(files)('/added.xml');
    expect(await response.text()).toBe('<added/>');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    // A single executable has no folder.
    expect(readNodeFileList(null, list, [])).toBe(list);
  });
});

describe('the file handler', () => {
  it('opens no file for an answer that middleware replaces, and keeps none of its headers', async () => {
    const send = createApp();
    vi.mocked(open).mockClear();
    for (const path of ['/big.bin', '/assets/x-1.js']) {
      const refused = await send(path, { headers: { 'X-Refuse': '403' } });
      expect(refused.status).toBe(403);
      expect(await refused.text()).toBe('no');
      for (const name of ['Content-Length', 'ETag', 'Cache-Control', 'Content-Encoding']) {
        expect(refused.headers.get(name), name).toBeNull();
      }
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('closes the file when the client stops reading', async () => {
    vi.mocked(open).mockClear();
    const response = await createApp()('/big.bin');
    expect(response.headers.get('Content-Length')).toBe(String(BIG.length));
    const reader = response.body!.getReader();
    await reader.read();
    const handle = await vi.mocked(open).mock.results[0].value;
    await reader.cancel();
    expect(handle.fd).toBe(-1);
    // Cancelled while the file is still being opened.
    const early = (await createApp()('/big.bin')).body!.getReader();
    const reading = early.read();
    await early.cancel();
    await reading;
    await vi.waitFor(async () => {
      expect((await vi.mocked(open).mock.results[1].value).fd).toBe(-1);
    });
  });

  it('answers a missing file of the build itself and leaves other URLs to the app', async () => {
    const send = createApp();
    const missing = await send('/assets/old-2.js');
    expect([missing.status, missing.headers.get('Cache-Control')]).toEqual([404, 'no-store']);
    for (const path of ['/assets/list', '/assets/.draft/edit', '/assets/x/']) {
      expect((await send(path)).status, path).toBe(404);
    }
    expect((await send('/assets/old-2.js', { method: 'POST' })).status).toBe(404);
    for (const path of ['/assets/', '/assets', '/other.js']) {
      expect(await (await send(path)).text(), path).toBe('page');
    }
    expect((await send('/a.txt', { method: 'DELETE' })).status).toBe(405);
  });
});

describe('createFileServer', () => {
  it('answers without the app unless middleware or a rule covers the path', async () => {
    const files = createAppFiles({
      ...list,
      files: { ...list.files, '/@me/x.txt': 0, '/moved.txt': 0 },
    });
    const assets = { fetch: async () => new Response('file') };
    const serve = createFileServer(files, {
      middlewarePaths: ['/@me/**'],
      rules: [{ source: '/moved.*' }],
    });
    const answered = await serve(request('/a.txt'), assets);
    expect(answered?.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    for (const path of ['/%40me/x.txt', '/@me/x.txt', '/@me%2Fx.txt', '/moved.txt', '/none']) {
      expect(await serve(request(path), assets), path).toBeNull();
    }
    const everything = createFileServer(files, { middlewarePaths: null });
    expect(await everything(request('/a.txt'), assets)).toBeNull();
  });
});
