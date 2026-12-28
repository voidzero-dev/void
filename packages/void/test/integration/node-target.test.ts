import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import spawn from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { renderPrerenderPaths } from '../../src/prerender-render.ts';
import { buildPrerenderPath } from '../../src/runtime/routing/prerender-path.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
let DEV_BASE: string;
let PROD_BASE: string;

const routeNotFounds = {
  json: 'return c.json({ missing: true }, 404);',
  text: "return c.text('missing', 404);",
  explicit: 'return c.notFound();',
  thrown:
    "throw Object.assign(new Error('missing'), { getResponse: () => c.text('missing', 404) });",
};

// The file has the route's path, so the server would send it if it took the 404 for a miss.
async function writeMissingItemRoute(root: string): Promise<void> {
  await mkdir(join(root, 'routes/api/items'), { recursive: true });
  await writeFile(
    join(root, 'routes/api/items/[id].ts'),
    `import { defineHandler } from 'void';
export const GET = defineHandler((c) => {
  c.status(404);
  c.header('x-route', 'yes');
  c.header('set-cookie', 'seen=1');
  return { missing: c.req.param('id') };
});
`,
  );
  for (const [name, answer] of Object.entries(routeNotFounds)) {
    await writeFile(
      join(root, `routes/api/${name}.ts`),
      `export const GET = (c) => { c.header('x-route', 'yes'); ${answer} };`,
    );
  }
  // Answers every path without a route, and Vite still has to serve its files.
  await mkdir(join(root, 'routes/any'), { recursive: true });
  await writeFile(
    join(root, 'routes/any/[...path].ts'),
    "export const GET = (c) => c.json({ error: 'No such path' }, 404);",
  );
  await mkdir(join(root, 'any'), { recursive: true });
  await writeFile(join(root, 'any/module.ts'), 'export const fromVite = 1;');
  await mkdir(join(root, 'public/any'), { recursive: true });
  await writeFile(join(root, 'public/any/logo.txt'), 'logo');
  await mkdir(join(root, 'public/api/items'), { recursive: true });
  await writeFile(join(root, 'public/api/items/test.json'), '{"stale":true}');
}

async function expectMissingItems(base: string): Promise<void> {
  // The runtime copies a request to delete a header such as `Void-Access-Email`.
  for (const [id, headers] of [
    ['7', {}],
    ['test.json', {}],
    ['8', { 'void-access-email': 'ceo@example.com' }],
  ] as const) {
    const response = await fetch(`${base}/api/items/${id}`, { headers });
    expect(response.status, id).toBe(404);
    expect(response.headers.get('x-route'), id).toBe('yes');
    expect(response.headers.getSetCookie(), id).toEqual(['seen=1']);
    expect(await response.json(), id).toEqual({ missing: id });
  }
}

async function expectRouteNotFounds(base: string): Promise<void> {
  for (const name of Object.keys(routeNotFounds)) {
    const response = await fetch(`${base}/api/${name}`);
    expect(response.status, name).toBe(404);
    expect(response.headers.get('x-route'), name).toBe('yes');
    expect(await response.text(), name).not.toBe('');
  }
  const caught = await fetch(`${base}/any/nothing`);
  expect(caught.status).toBe(404);
  expect(await caught.json()).toEqual({ error: 'No such path' });
}

describe('playground/node-app dev', () => {
  let playground: IsolatedPlayground;
  let child: ReturnType<typeof spawn>;

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, 'playground/node-app');
    await writeMissingItemRoute(playground.root);
    const server = await startServer((port) => {
      child = spawnTestServer(
        'vp',
        ['dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
        {
          cwd: playground.root,
        },
      );
      return child;
    }, 20_000);
    DEV_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await playground?.cleanup();
  });

  it('serves API routes via Hono in Node.js', async () => {
    const response = await fetch(`${DEV_BASE}/api/hello`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const data = await response.json();
    expect(data).toEqual({ message: 'Hello from Node.js!' });
  });

  it('serves pages with SSR HTML at root', async () => {
    const response = await fetch(`${DEV_BASE}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    // React inserts <!-- --> comment nodes between text siblings
    expect(html).toContain('data-testid="title"');
    expect(html).toContain('Welcome');
    expect(html).toContain('<title>Home | Node App</title>');
  });

  it('serves the about page with SSR HTML', async () => {
    const response = await fetch(`${DEV_BASE}/about`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-testid="about-title"');
    expect(html).toContain('Void running on Node.js with React Pages');
    expect(html).toContain('<title>About | Node App</title>');
  });

  it('returns 404 for unregistered routes', async () => {
    const response = await fetch(`${DEV_BASE}/api/nonexistent`);
    expect(response.status).toBe(404);
    // The runtime's fallback signal is for platform dispatch, which isn't in front of dev.
    expect(response.headers.has('x-void-no-match')).toBe(false);
  });

  it('sends the 404 of a returned value instead of a public file', async () => {
    await expectMissingItems(DEV_BASE);
  });

  it("sends a route's own 404 and still serves files that Vite has", async () => {
    await expectRouteNotFounds(DEV_BASE);
    const module = await fetch(`${DEV_BASE}/any/module.ts`);
    expect(module.status).toBe(200);
    expect(await module.text()).toContain('fromVite');
    const file = await fetch(`${DEV_BASE}/any/logo.txt`);
    expect(await file.text()).toBe('logo');
  });

  // Nothing strips asserted headers in front of the dev server, so it does, both ways.
  it('dev server deletes asserted headers before app code and after it', async () => {
    const response = await fetch(`${DEV_BASE}/api/headers`, {
      headers: { 'void-access-email': 'ceo@example.com', 'x-voidpages': '1' },
    });
    expect(await response.json()).toEqual({ accessEmail: null, pages: '1' });
    expect(response.headers.has('void-future')).toBe(false);
  });
});

const authoredArchive = gzipSync('An existing public download');

describe('playground/node-app build + production', () => {
  let playground: IsolatedPlayground;
  let child: ReturnType<typeof spawn>;

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, 'playground/node-app');
    await writeMissingItemRoute(playground.root);
    const publicAssets = join(playground.root, 'public/assets');
    await mkdir(publicAssets, { recursive: true });
    await writeFile(join(publicAssets, 'release.json'), '{}');
    await writeFile(join(publicAssets, 'release.json.gz'), authoredArchive);
    const build = spawn.sync('vp', ['build'], {
      cwd: playground.root,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    expect(build.status, `${build.stdout ?? ''}${build.stderr ?? ''}`).toBe(0);

    const server = await startServer((port) => {
      child = spawnTestServer('node', ['dist/ssr/index.js'], {
        cwd: playground.root,
        env: { ...process.env, PORT: String(port) },
      });
      return child;
    }, 20_000);
    PROD_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await playground?.cleanup();
  });

  it('emits app.js, index.js, and client assets', async () => {
    expect(await pathExists(join(playground.root, 'dist/ssr/app.js'))).toBe(true);
    expect(await pathExists(join(playground.root, 'dist/ssr/index.js'))).toBe(true);
    expect(await pathExists(join(playground.root, 'dist/client'))).toBe(true);

    const index = await readFile(join(playground.root, 'dist/ssr/index.js'), 'utf8');
    expect(index).toContain('@hono/node-server');
  });

  it('preview server sends the 404 of a returned value and of a route', async () => {
    let preview: ReturnType<typeof spawn> | undefined;
    try {
      const { base } = await startServer((port) => {
        preview = spawnTestServer(
          'vp',
          ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
          { cwd: playground.root },
        );
        return preview;
      }, 20_000);
      await expectMissingItems(base);
      await expectRouteNotFounds(base);
    } finally {
      if (preview) {
        await killChild(preview);
      }
    }
  });

  it('production server serves API routes', async () => {
    const response = await fetch(`${PROD_BASE}/api/hello`);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data).toEqual({ message: 'Hello from Node.js!' });
  });

  // Nothing strips asserted headers in front of a Node server, so the server does, both ways.
  it('production server deletes asserted headers before app code and after it', async () => {
    const response = await fetch(`${PROD_BASE}/api/headers`, {
      headers: { 'void-access-email': 'ceo@example.com', 'x-voidpages': '1' },
    });
    expect(await response.json()).toEqual({ accessEmail: null, pages: '1' });
    expect(response.headers.has('void-future')).toBe(false);
  });

  it('production server serves pages with SSR HTML', async () => {
    const response = await fetch(`${PROD_BASE}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Welcome');
    expect(html).toContain('<title>Home | Node App</title>');
  });

  it('serves precompressed client assets to clients that accept them', async () => {
    const assetsDir = join(playground.root, 'dist/client/assets');
    const brotliDir = join(playground.root, 'dist/ssr/.void-precompressed/br/assets');
    const script = (await readdir(brotliDir)).find((file) => file.endsWith('.js'));
    expect(script).toBeDefined();
    const source = await readFile(join(assetsDir, script!), 'utf8');
    for (const [acceptEncoding, contentEncoding] of [
      ['gzip, deflate, br, zstd', 'br'],
      ['gzip', 'gzip'],
      ['identity', null],
      ['br;q=0.4, gzip;q=1', 'gzip'],
      ['br;q=0, gzip;q=0', null],
    ] as const) {
      const response = await fetch(`${PROD_BASE}/assets/${script}`, {
        headers: { 'accept-encoding': acceptEncoding },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding'), acceptEncoding).toBe(contentEncoding);
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect(response.headers.get('content-type')).toContain('javascript');
      // fetch decodes the body, so every encoding yields the built file.
      expect(await response.text()).toBe(source);
    }
    const privateFile = await fetch(`${PROD_BASE}/.void-precompressed/br/assets/${script}`);
    expect(privateFile.status).toBe(404);
    await privateFile.text();
  });

  it('keeps and serves authored compressed downloads unchanged', async () => {
    const response = await fetch(`${PROD_BASE}/assets/release.json.gz`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(authoredArchive));
  });

  it('serves byte ranges of the original asset when the client accepts gzip', async () => {
    const assetsDir = join(playground.root, 'dist/client/assets');
    const gzipDir = join(playground.root, 'dist/ssr/.void-precompressed/gzip/assets');
    const script = (await readdir(gzipDir)).find((file) => file.endsWith('.js'))!;
    const response = await fetch(`${PROD_BASE}/assets/${script}`, {
      headers: { range: 'bytes=100-119', 'accept-encoding': 'gzip' },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array((await readFile(join(assetsDir, script))).subarray(100, 120)),
    );
  });

  it.each(['plain', 'a b?c#d', 'a%b', '%20', 'café'])(
    'serves prerendered HTML and page data for parameter %j',
    async (slug) => {
      const path = buildPrerenderPath(
        '/assets/prerender/:slug',
        { slug },
        'pages/[slug].server.ts',
        0,
      );
      const data = { component: 'prerender', props: { slug }, url: path };
      const html = `<script id="__VOID_PAGE_DATA__" type="application/json">${JSON.stringify(data)}</script>`;
      const result = await renderPrerenderPaths(
        [path],
        join(playground.root, 'dist/client'),
        async () => new Response(html),
        undefined,
        undefined,
        'node',
      );
      expect(result).toEqual({ rendered: [path], failed: [] });

      const document = await fetch(`${PROD_BASE}${path}.html`);
      expect(document.status).toBe(200);
      expect(await document.text()).toBe(html);

      const pageData = await fetch(`${PROD_BASE}/_void/pages${path}.json`);
      expect(pageData.status).toBe(200);
      expect(await pageData.json()).toEqual(data);
    },
  );

  it.each([
    '/assets/%252e%252e/%252e%252e/%252e%252e/package.json',
    '/assets/..%2F..%2F..%2Fpackage.json',
    '/assets/%5C..%5C..%5C..%5Cpackage.json',
  ])('does not serve files outside the client directory via %s', async (path) => {
    const response = await fetch(`${PROD_BASE}${path}`);
    expect(response.status).toBe(404);
    await response.text();
  });
});
