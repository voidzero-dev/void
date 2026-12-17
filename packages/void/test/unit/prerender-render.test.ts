import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { deserializePageData, serializePageData } from '../../src/pages/serialize.ts';
import {
  assertNoPrerenderFailures,
  outputFileForPath,
  readPrerenderPathsResponse,
  renderPrerenderPaths,
  renderBoundary404,
} from '../../src/prerender-render.ts';
import { createAssetFallback } from '../../src/runtime/routing/worker.ts';

const roots: Array<string> = [];
const pageHtml = (pageData: unknown) =>
  `<script id="__VOID_PAGE_DATA__" type="application/json">${serializePageData(pageData)}</script>`;
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-render-pool-'));
  roots.push(root);
  return root;
};
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('prerender pool', () => {
  it('writes directory indexes and page data for trailing-slash paths', async () => {
    const root = await fixture();
    const paths = ['/', '/posts/', '/posts/hello/', '/caf%C3%A9/'];
    const result = await renderPrerenderPaths(
      paths,
      root,
      async (path) => new Response(pageHtml({ path })),
    );
    expect(result.failed).toEqual([]);
    await Promise.all(
      ['index.html', 'posts/index.html', 'posts/hello/index.html', 'café/index.html'].map(
        async (file) => {
          expect(await pathExists(join(root, file)), file).toBe(true);
        },
      ),
    );
    expect(
      deserializePageData(await readFile(join(root, '_void/pages/posts/index.json'), 'utf8')),
    ).toEqual({
      path: '/posts/',
    });
    expect(outputFileForPath('/404/')).toBe('404.html');
  });

  it.each([301, 302, 303, 307, 308])(
    'skips HTTP %i redirects without emitting HTML or page data',
    async (status) => {
      const root = await fixture();
      const result = await renderPrerenderPaths(['/old', '/new'], root, async (path) =>
        path === '/old'
          ? new Response(null, { status, headers: { Location: '/new' } })
          : new Response(pageHtml({ path })),
      );

      expect(result).toEqual({ rendered: ['/new'], failed: [] });
      expect(() => assertNoPrerenderFailures(result.failed)).not.toThrow();
      expect(await pathExists(join(root, 'old.html'))).toBe(false);
      expect(await pathExists(join(root, '_void/pages/old.json'))).toBe(false);
      expect(await readFile(join(root, 'new.html'), 'utf8')).toBe(pageHtml({ path: '/new' }));
    },
  );

  it.each([302, 304, 404, 500])(
    'still rejects HTTP %i without a redirect destination',
    async (status) => {
      const root = await fixture();
      const result = await renderPrerenderPaths(
        ['/broken'],
        root,
        async () => new Response(null, { status }),
      );

      expect(result).toEqual({
        rendered: [],
        failed: [{ path: '/broken', error: `HTTP ${status}` }],
      });
      expect(() => assertNoPrerenderFailures(result.failed)).toThrow(`/broken: HTTP ${status}`);
      expect(await pathExists(join(root, 'broken.html'))).toBe(false);
    },
  );

  it('bounds overlapping renders, keeps result order, and writes page data from one render', async () => {
    const root = await fixture();
    const paths = Array.from({ length: 12 }, (_, i) => `/page-${i}`);
    // Characters the embedded script escapes; the JSON file must keep the plain text.
    const escapedPage = { path: '/page-11', props: { title: '</script><b>a&b</b>\u2028' } };
    let active = 0;
    let peak = 0;
    const dataRequests: Array<string> = [];
    const result = await renderPrerenderPaths(
      paths,
      root,
      async (path) => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => {
          setTimeout(resolve, path === '/page-0' ? 12 : 2);
        });
        active--;
        return new Response(pageHtml(path === escapedPage.path ? escapedPage : { path }), {
          status: path === '/page-3' ? 503 : 200,
        });
      },
      async (path) => {
        dataRequests.push(path);
        return Response.json({ path }, { headers: { 'X-VoidPages': 'true' } });
      },
    );
    expect(peak).toBe(4);
    expect(result.rendered).toEqual(paths.filter((path) => path !== '/page-3'));
    expect(result.failed).toEqual([{ path: '/page-3', error: 'HTTP 503' }]);
    expect(dataRequests).toEqual([]);
    expect(
      deserializePageData(await readFile(join(root, '_void/pages/page-11.json'), 'utf8')),
    ).toEqual(escapedPage);
    expect(
      deserializePageData(await readFile(join(root, '_void/pages/page-10.json'), 'utf8')),
    ).toEqual({
      path: '/page-10',
    });
  });

  it('writes resolved page data for deferred pages and none for HTML without page data', async () => {
    const root = await fixture();
    const dataRequests: Array<string> = [];
    const result = await renderPrerenderPaths(
      ['/deferred', '/island'],
      root,
      async (path) =>
        new Response(
          path === '/deferred'
            ? pageHtml({ component: 'deferred', props: {}, deferredKeys: { stats: 'stats' } })
            : '<h1>island</h1>',
        ),
      async (path) => {
        dataRequests.push(path);
        if (path !== '/deferred') {
          return new Response('<h1>island</h1>');
        }
        expect(await pathExists(join(root, 'deferred.html'))).toBe(true);
        return Response.json(
          { component: 'deferred', props: { stats: 1 }, deferredKeys: { stats: 'stats' } },
          { headers: { 'X-VoidPages': 'true' } },
        );
      },
    );
    expect(result).toEqual({ rendered: ['/deferred', '/island'], failed: [] });
    expect(dataRequests).toEqual(['/deferred']);
    expect(
      deserializePageData(await readFile(join(root, '_void/pages/deferred.json'), 'utf8')),
    ).toEqual({
      component: 'deferred',
      props: { stats: 1 },
      deferredKeys: { stats: 'stats' },
    });
    expect(await pathExists(join(root, '_void/pages/island.json'))).toBe(false);
  });

  it.each([
    ['/', '/index'],
    ['/same', '/same'],
    ['/Page', '/page'],
    ['/a', '/a.html/b'],
  ])('preserves serial execution for colliding outputs %j', async (...paths) => {
    let active = 0;
    let peak = 0;
    const root = await fixture();
    const result = await renderPrerenderPaths(paths, root, async (path) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => {
        setTimeout(resolve, 2);
      });
      active--;
      return new Response(path);
    });
    expect(peak).toBe(1);
    if (paths[0] === '/') {
      expect(result.rendered).toEqual(paths);
      expect(await readFile(join(root, 'index.html'), 'utf8')).toBe('/index');
    }
    if (paths[0] === '/a') {
      expect(result.rendered).toEqual(['/a']);
      expect(result.failed.map((failure) => failure.path)).toEqual(['/a.html/b']);
    }
  });

  it.each([
    ['/foo', '/foo.html'],
    ['/guide/index', '/guide'],
    ['/encoded#asset', '/encoded%23asset.html'],
  ])(
    'preserves generated-asset fallthrough semantics between %s and %s',
    async (generatedPath, fallbackPath) => {
      const root = await fixture();
      const serveWithAssets = createAssetFallback();
      const assets = {
        async fetch(request: Request): Promise<Response> {
          let file = join(root, decodeURIComponent(new URL(request.url).pathname));
          if ((await pathExists(file)) && (await stat(file)).isDirectory()) {
            file = join(file, 'index.html');
          }
          try {
            return new Response(await readFile(file), { status: 200 });
          } catch {
            return new Response('missing', { status: 404 });
          }
        },
      };
      const result = await renderPrerenderPaths(
        [generatedPath, fallbackPath],
        root,
        async (path) => {
          if (path === generatedPath) {
            await new Promise((resolve) => {
              setTimeout(resolve, 10);
            });
            return new Response(`generated by ${path}`);
          }
          return serveWithAssets(
            new Request(`https://app.test${path}`),
            { ASSETS: assets },
            new Response('route missing', { status: 404 }),
          );
        },
      );
      expect(result).toEqual({ rendered: [generatedPath, fallbackPath], failed: [] });
      // Files are written at the decoded path the asset host looks up.
      const fallbackFile = `${decodeURIComponent(fallbackPath.slice(1))}.html`;
      expect(await readFile(join(root, fallbackFile), 'utf8')).toBe(
        `generated by ${generatedPath}`,
      );
    },
  );

  it.each([
    ['cloudflare', 't/a#b?c.html'],
    ['node', 't/a%23b%3Fc.html'],
  ] as const)('maps reserved URL characters for %s static hosting', (host, file) => {
    expect(outputFileForPath('/t/a%23b%3Fc', host)).toBe(file);
  });

  it.each([
    // Cloudflare assets decode every escape in a segment before the file lookup.
    ['cloudflare', 't/a#b'],
    // Hono serveStatic (Node, Bun, Deno) uses decodeURI, which keeps reserved characters encoded.
    ['node', 't/a%23b'],
  ] as const)(
    'writes percent-encoded paths to the files %s static hosting reads',
    async (host, reservedFile) => {
      const clientDir = await fixture();
      const result = await renderPrerenderPaths(
        ['/router-url/a%20b', '/t/a%23b', '/caf%C3%A9'],
        clientDir,
        async (path) => new Response(pageHtml({ path })),
        undefined,
        undefined,
        host,
      );
      expect(result.failed).toEqual([]);
      await Promise.all(
        [
          ['/router-url/a%20b', 'router-url/a b'],
          ['/t/a%23b', reservedFile],
          ['/caf%C3%A9', 'café'],
        ].map(async ([path, file]) => {
          expect(await readFile(join(clientDir, `${file}.html`), 'utf8')).toBe(pageHtml({ path }));
          expect(
            deserializePageData(
              await readFile(join(clientDir, `_void/pages/${file}.json`), 'utf8'),
            ),
          ).toEqual({ path });
        }),
      );
    },
  );

  // Windows cannot create a literal '?' filename; its URL mapping is tested above.
  it.skipIf(process.platform === 'win32')(
    'writes encoded question marks to Cloudflare HTML and page-data filenames',
    async () => {
      const clientDir = await fixture();
      const path = '/t/a%23b%3Fc';
      const result = await renderPrerenderPaths(
        [path],
        clientDir,
        async () => new Response(pageHtml({ path })),
      );
      expect(result).toEqual({ rendered: [path], failed: [] });
      expect(await readFile(join(clientDir, 't/a#b?c.html'), 'utf8')).toBe(pageHtml({ path }));
      expect(
        deserializePageData(await readFile(join(clientDir, '_void/pages/t/a#b?c.json'), 'utf8')),
      ).toEqual({ path });
    },
  );

  it('refuses prerender paths that escape the output directory', async () => {
    const root = await fixture();
    const clientDir = join(root, 'client');
    const fetched: Array<string> = [];
    const dataRequests: Array<string> = [];
    const outputs: Array<[string, string, string | undefined]> = [];
    const result = await renderPrerenderPaths(
      ['/blog/../../escape', '/ok', '/../client/data-escape', '/%2E%2E/%2E%2E/encoded-escape'],
      clientDir,
      async (path) => {
        fetched.push(path);
        return new Response(pageHtml({ path }));
      },
      async (path) => {
        dataRequests.push(path);
        return Response.json({ path }, { headers: { 'X-VoidPages': 'true' } });
      },
      (path, outputFile, error) => outputs.push([path, outputFile, error]),
    );
    const error = 'prerender path resolves outside the output directory';
    expect(result.rendered).toEqual(['/ok']);
    expect(result.failed).toEqual([
      { path: '/blog/../../escape', error },
      { path: '/../client/data-escape', error },
      // Decoding the file name must not let an encoded `..` escape either.
      { path: '/%2E%2E/%2E%2E/encoded-escape', error },
    ]);
    expect(fetched).toEqual(['/ok']);
    expect(dataRequests).toEqual([]);
    expect(outputs).toContainEqual(['/blog/../../escape', 'blog/../../escape.html', error]);
    expect(await pathExists(join(root, 'escape.html'))).toBe(false);
    expect(await pathExists(join(clientDir, '_void/escape.json'))).toBe(false);
    expect(await pathExists(join(clientDir, 'data-escape.html'))).toBe(false);
    expect(await pathExists(join(clientDir, '_void/client/data-escape.json'))).toBe(false);
    expect(await readFile(join(clientDir, 'ok.html'), 'utf8')).toBe(pageHtml({ path: '/ok' }));
    expect(
      deserializePageData(await readFile(join(clientDir, '_void/pages/ok.json'), 'utf8')),
    ).toEqual({
      path: '/ok',
    });
  });
});

describe('readPrerenderPathsResponse', () => {
  it('includes the error the app returned for path collection', async () => {
    await expect(
      readPrerenderPathsResponse(
        Response.json({ error: 'pages/a.server.ts getPrerenderPaths()[0]: bad' }, { status: 500 }),
      ),
    ).rejects.toThrow(
      'prerender: Failed to collect prerender paths. pages/a.server.ts getPrerenderPaths()[0]: bad',
    );
  });

  it('reports the HTTP status when the response has no error message', async () => {
    await expect(
      readPrerenderPathsResponse(new Response('Internal Server Error', { status: 500 })),
    ).rejects.toThrow('prerender: Failed to collect prerender paths. HTTP 500.');
  });
});

describe('assertNoPrerenderFailures', () => {
  it('does nothing when there are no failures', () => {
    expect(() => assertNoPrerenderFailures([])).not.toThrow();
  });

  it('throws with path details when prerender failed', () => {
    expect(() => assertNoPrerenderFailures([{ path: '/throws', error: 'HTTP 500' }])).toThrow(
      '1 page(s) failed to prerender:\n  /throws: HTTP 500',
    );
  });
});

describe('boundary 404 document', () => {
  it('writes only a document and preserves an existing explicit 404', async () => {
    const root = await fixture();
    await renderBoundary404(
      root,
      async () =>
        new Response('<h1>Custom missing page</h1>', {
          status: 404,
          headers: { 'Content-Type': 'text/html' },
        }),
    );
    expect(await readFile(join(root, '404.html'), 'utf8')).toContain('Custom missing page');
    expect(await pathExists(join(root, '_void'))).toBe(false);
    await renderBoundary404(root, async () => {
      throw new Error('must not replace explicit document');
    });
  });
  it.each([200, 500])('rejects a failed artifact (HTTP %s)', async (status) => {
    const root = await fixture();
    await expect(
      renderBoundary404(
        root,
        async () => new Response('failure', { status, headers: { 'Content-Type': 'text/html' } }),
      ),
    ).rejects.toThrow('not-found document');
    expect(await pathExists(join(root, '404.html'))).toBe(false);
  });
  it('does nothing for apps without a root boundary', async () => {
    const root = await fixture();
    await renderBoundary404(root, async () => new Response(null, { status: 204 }));
    expect(await pathExists(join(root, '404.html'))).toBe(false);
  });
});
