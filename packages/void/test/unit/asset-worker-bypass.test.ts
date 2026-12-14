import { describe, expect, it } from 'vite-plus/test';
import {
  GENERATED_ASSET_HEADERS_MARKER,
  isAssetBypassRule,
  isGeneratedAssetHeaders,
  normalizeAssetsDir,
  patternCanReachUnder,
  resolveAssetWorkerBypass,
} from '../../src/asset-worker-bypass.ts';
import type { AssetWorkerBypassFacts } from '../../src/asset-worker-bypass.ts';

const clientAssets = (chunks: Array<string>, assets: Array<string> = []) => [
  ...chunks.map((file) => ({ file, chunk: true })),
  ...assets.map((file) => ({ file, chunk: false })),
];

function facts(overrides: Partial<AssetWorkerBypassFacts> = {}): AssetWorkerBypassFacts {
  return {
    runWorkerFirst: ['/**'],
    notFoundHandling: 'none',
    base: '/',
    hasMiddleware: false,
    authEnabled: false,
    liveEnabled: false,
    alwaysUseHttps: false,
    headerRuleCount: 0,
    redirectRuleCount: 0,
    fallbackRuleCount: 0,
    publicEdgeFiles: false,
    patterns: ['/', '/api/users/:id', '/blog/:slug'],
    assetsDir: 'assets',
    clientAssets: clientAssets(['assets/main-abcdefgh.js', 'assets/chunk-12345678.js']),
    ...overrides,
  };
}

const files = (count: number) =>
  Array.from({ length: count }, (_, i) => `assets/chunk-${String(i).padStart(8, '0')}.js`);

const svgFiles = Array.from(
  { length: 120 },
  (_, i) => `assets/a-${String(i).padStart(3, '0')}.svg`,
);

describe('patternCanReachUnder', () => {
  it.each(['/assets/:id', '/:a/:b', '/:slug{.+}', '*', '/*', '/Assets/x', '/assets/*'])(
    '%s can reach /assets/*',
    (pattern) => {
      expect(patternCanReachUnder(pattern, 'assets')).toBe(true);
    },
  );

  it.each(['/:slug', '/assets', '/api/*', '/blog/:id', '/'])(
    '%s cannot reach /assets/*',
    (pattern) => {
      expect(patternCanReachUnder(pattern, 'assets')).toBe(false);
    },
  );

  it('walks nested asset directories segment by segment', () => {
    expect(patternCanReachUnder('/static/:x/:y', 'static/build')).toBe(true);
    expect(patternCanReachUnder('/static/:x', 'static/build')).toBe(false);
  });
});

describe('normalizeAssetsDir', () => {
  it('trims slashes and rejects an empty directory', () => {
    expect(normalizeAssetsDir('/assets/')).toBe('assets');
    expect(normalizeAssetsDir('static/build')).toBe('static/build');
    expect(normalizeAssetsDir('')).toBeNull();
    expect(normalizeAssetsDir('/')).toBeNull();
    expect(normalizeAssetsDir('.')).toBeNull();
  });
});

describe('resolveAssetWorkerBypass', () => {
  it('lets eligible apps, including auth apps, skip the Worker for the assets folder', () => {
    const expected = {
      runWorkerFirst: ['/**', '!/assets/chunk-12345678.js', '!/assets/main-abcdefgh.js'],
      headers: `${GENERATED_ASSET_HEADERS_MARKER}
/assets/chunk-12345678.js
  Cache-Control: public, max-age=31536000, immutable
/assets/main-abcdefgh.js
  Cache-Control: public, max-age=31536000, immutable
`,
    };
    expect(resolveAssetWorkerBypass(facts())).toEqual(expected);
    expect(resolveAssetWorkerBypass(facts({ authEnabled: true }))).toEqual(expected);
  });

  it('lists only immutable files under the assets folder', () => {
    const headers = resolveAssetWorkerBypass(
      facts({ clientAssets: clientAssets(['root-abcdefgh.js', 'assets/a-12345678.js']) }),
    )?.headers;
    expect(headers).toContain('/assets/a-12345678.js\n');
    expect(headers).not.toContain('root-abcdefgh');
  });

  it.each<[string, Partial<AssetWorkerBypassFacts>]>([
    ['run_worker_first true', { runWorkerFirst: true }],
    ['an API-only run_worker_first', { runWorkerFirst: ['/api', '/api/*'] }],
    ['an extra run_worker_first rule', { runWorkerFirst: ['/**', '/x'] }],
    ['an earlier bypass rule', { runWorkerFirst: ['/**', '!/assets/old-12345678.js'] }],
    ['a SPA not_found_handling', { notFoundHandling: 'single-page-application' }],
    ['a non-root base', { base: '/app/' }],
    ['middleware', { hasMiddleware: true }],
    ['a header rule', { headerRuleCount: 1 }],
    ['a redirect rule', { redirectRuleCount: 1 }],
    ['a fallback rule', { fallbackRuleCount: 1 }],
    ['public edge files', { publicEdgeFiles: true }],
    ['an empty assetsDir', { assetsDir: '' }],
    ['an assetsDir with a placeholder', { assetsDir: 'a:b' }],
    ['a revalidate * key', { patterns: ['*'] }],
    ['a clashing page pattern', { patterns: ['/:section/:slug'] }],
    [
      'Void internal paths',
      { assetsDir: '__void', clientAssets: clientAssets(['__void/a-12345678.js']) },
    ],
    [
      'auth paths',
      {
        authEnabled: true,
        assetsDir: 'api/auth',
        clientAssets: clientAssets(['api/auth/a-12345678.js']),
      },
    ],
    ['no hash-substituted chunks', { clientAssets: clientAssets([], svgFiles) }],
    ['100 chunks', { clientAssets: clientAssets(files(100)) }],
    ['a chunk name with a placeholder', { clientAssets: clientAssets(['assets/a:b-12345678.js']) }],
    [
      'a rule over 100 characters',
      {
        assetsDir: 'a'.repeat(97),
        clientAssets: clientAssets([`${'a'.repeat(97)}/x-12345678.js`]),
      },
    ],
  ])('keeps the Worker in front for %s', (_name, overrides) => {
    expect(resolveAssetWorkerBypass(facts(overrides))).toBeNull();
  });

  it('accepts 99 immutable files, one run_worker_first rule each', () => {
    const bypass = resolveAssetWorkerBypass(facts({ clientAssets: clientAssets(files(99)) }));
    expect(bypass?.runWorkerFirst).toHaveLength(100);
    expect(bypass?.headers?.split('\n').filter((line) => line.startsWith('/'))).toHaveLength(99);
  });

  it('keeps exactly the chunk negatives when the manifest stamps other assets', () => {
    const chunks = files(3);
    const bypass = resolveAssetWorkerBypass(
      facts({ clientAssets: clientAssets([...chunks].reverse(), [...svgFiles].reverse()) }),
    );
    expect(bypass?.runWorkerFirst).toEqual(['/**', ...chunks.map((file) => '!/' + file)]);
    expect(bypass?.headers?.split('\n').filter((line) => line.startsWith('/'))).toEqual(
      chunks.map((file) => '/' + file),
    );
  });

  it('appends eligible public files after chunks without adding _headers entries', () => {
    const bypass = resolveAssetWorkerBypass(
      facts({
        publicFiles: ['robots.txt', 'favicon.ico', 'img/logo.png'],
      }),
    );
    expect(bypass).toEqual({
      runWorkerFirst: [
        '/**',
        '!/assets/chunk-12345678.js',
        '!/assets/main-abcdefgh.js',
        '!/favicon.ico',
        '!/robots.txt',
        '!/img/logo.png',
      ],
      headers: `${GENERATED_ASSET_HEADERS_MARKER}
/assets/chunk-12345678.js
  Cache-Control: public, max-age=31536000, immutable
/assets/main-abcdefgh.js
  Cache-Control: public, max-age=31536000, immutable
`,
    });
  });

  it('excludes HTML, edge config, chunks, non-plain, too-long, and route-matched public files', () => {
    const longFile = 'a'.repeat(99);
    const maxLenFile = 'b'.repeat(98);
    const bypass = resolveAssetWorkerBypass(
      facts({
        authEnabled: true,
        patterns: ['/', '/api/users/:id', '/blog/:slug', '/docs/:path{.+}'],
        publicFiles: [
          'favicon.ico',
          'index.html',
          'about.HTM',
          '_headers',
          '_redirects',
          'assets/main-abcdefgh.js',
          'my icon.png',
          longFile,
          maxLenFile,
          'blog/post.png',
          'docs/nested/guide.png',
          '__void/info.txt',
          'api/auth/logo.png',
        ],
      }),
    );
    expect(bypass?.runWorkerFirst).toEqual([
      '/**',
      '!/assets/chunk-12345678.js',
      '!/assets/main-abcdefgh.js',
      '!/' + maxLenFile,
      '!/favicon.ico',
    ]);
  });

  it('keeps public files on the Worker when a root param or wildcard route matches them', () => {
    const withSlug = resolveAssetWorkerBypass(
      facts({
        patterns: ['/', '/:slug'],
        publicFiles: ['favicon.ico', 'img/logo.png'],
      }),
    );
    expect(withSlug?.runWorkerFirst).toEqual([
      '/**',
      '!/assets/chunk-12345678.js',
      '!/assets/main-abcdefgh.js',
      '!/img/logo.png',
    ]);

    const withWildcard = resolveAssetWorkerBypass(
      facts({
        patterns: ['/', '/*'],
        publicFiles: ['favicon.ico', 'img/logo.png'],
      }),
    );
    expect(withWildcard).toBeNull();
  });

  it('orders public files shallowest first, then alphabetically, and caps at 100 rules', () => {
    const bypass = resolveAssetWorkerBypass(
      facts({
        publicFiles: ['a/b/c.png', 'z/icon.png', 'robots.txt', 'a/icon.png', 'favicon.ico'],
      }),
    );
    expect(bypass?.runWorkerFirst).toEqual([
      '/**',
      '!/assets/chunk-12345678.js',
      '!/assets/main-abcdefgh.js',
      '!/favicon.ico',
      '!/robots.txt',
      '!/a/icon.png',
      '!/z/icon.png',
      '!/a/b/c.png',
    ]);

    const full = resolveAssetWorkerBypass(
      facts({
        clientAssets: clientAssets(files(99)),
        publicFiles: ['favicon.ico', 'robots.txt'],
      }),
    );
    expect(full?.runWorkerFirst).toHaveLength(100);
    expect(full?.runWorkerFirst).not.toContain('!/favicon.ico');

    const partial = resolveAssetWorkerBypass(
      facts({
        clientAssets: clientAssets(files(98)),
        publicFiles: ['z/deep.png', 'robots.txt', 'favicon.ico'],
      }),
    );
    expect(partial?.runWorkerFirst).toHaveLength(100);
    expect(partial?.runWorkerFirst.at(-1)).toBe('!/favicon.ico');
  });

  it('bypasses eligible public files with null headers when there are no chunks', () => {
    const bypass = resolveAssetWorkerBypass(
      facts({
        clientAssets: [],
        publicFiles: ['favicon.ico', 'robots.txt'],
      }),
    );
    expect(bypass).toEqual({
      runWorkerFirst: ['/**', '!/favicon.ico', '!/robots.txt'],
      headers: null,
    });

    expect(
      resolveAssetWorkerBypass(
        facts({
          clientAssets: [],
          publicFiles: ['index.html'],
        }),
      ),
    ).toBeNull();
  });
});

describe('resolveAssetWorkerBypass for output: "static" Pages builds', () => {
  const chunkRule = ['/**', '!/assets/chunk-12345678.js', '!/assets/main-abcdefgh.js'];

  it('lists only paths with server code, widened before the first parameter', () => {
    expect(
      resolveAssetWorkerBypass(
        facts({
          serverPatterns: [
            '/api/hello',
            '/api/users/:id',
            '/products',
            '/blog/:slug/edit',
            '/docs/:path{.+}',
            '/feed.xml',
            '/api/hello',
          ],
        }),
      )?.runWorkerFirst,
    ).toEqual([
      '/__void',
      '/__void/*',
      '/api/hello',
      '/api/users/*',
      '/blog/*',
      '/docs/*',
      '/feed.xml',
      '/products',
    ]);
  });

  it('keeps a root page with server code exact', () => {
    expect(resolveAssetWorkerBypass(facts({ serverPatterns: ['/'] }))?.runWorkerFirst).toEqual([
      '/__void',
      '/__void/*',
      '/',
    ]);
  });

  it('also lists the prefix a trailing wildcard matches, unlike a named catch-all', () => {
    expect(
      resolveAssetWorkerBypass(facts({ serverPatterns: ['/proxy/*', '/docs/:path{.+}'] }))
        ?.runWorkerFirst,
    ).toEqual(['/__void', '/__void/*', '/docs/*', '/proxy', '/proxy/*']);
  });

  it('leaves out rules that a wider prefix rule already matches', () => {
    expect(
      resolveAssetWorkerBypass(
        facts({
          serverPatterns: [
            '/api/hello',
            '/api/:name',
            '/api-docs',
            '/blog/:slug',
            '/blog/tags/:tag',
            '/blog/tags/featured',
            '/docs/archive',
            '/docs/:path{.+}',
            '/proxy/*',
            '/proxy/health',
          ],
        }),
      )?.runWorkerFirst,
    ).toEqual([
      '/__void',
      '/__void/*',
      '/api-docs',
      '/api/*',
      '/blog/*',
      '/docs/*',
      '/proxy',
      '/proxy/*',
    ]);
  });

  it.each<[string, Partial<AssetWorkerBypassFacts>, number | null]>([
    ['no hashed files', { clientAssets: [] }, null],
    ['an empty assetsDir', { assetsDir: '' }, null],
    ['a page in the assets folder', { patterns: ['/assets/guide'] }, 2],
    ['100 chunks', { clientAssets: clientAssets(files(100)) }, 100],
  ])('serves pages from assets with %s', (_name, overrides, headerRules) => {
    const bypass = resolveAssetWorkerBypass(facts({ serverPatterns: ['/products'], ...overrides }));
    expect(bypass?.runWorkerFirst).toEqual(['/__void', '/__void/*', '/products']);
    expect(bypass?.headers?.split('\n').filter((line) => line.startsWith('/')).length ?? null).toBe(
      headerRules,
    );
  });

  it('lists chunks first, then literal asset URLs within the header limits', () => {
    const chunks = files(3);
    const assets = [
      'assets/a space.svg',
      'assets/a*.svg',
      'assets/0-' + 'é'.repeat(340) + '.svg',
      ...svgFiles,
    ].reverse();
    const bypass = resolveAssetWorkerBypass(
      facts({
        serverPatterns: [],
        clientAssets: clientAssets([...chunks].reverse(), assets),
      }),
    );
    expect(bypass?.runWorkerFirst).toEqual(['/__void', '/__void/*']);
    expect(bypass?.headers?.split('\n').filter((line) => line.startsWith('/'))).toEqual(
      [...chunks, 'assets/a%20space.svg', ...svgFiles.slice(0, 96)].map((file) => '/' + file),
    );
  });

  it.each<[string, Partial<AssetWorkerBypassFacts>]>([
    ['more than 100 chunks', { clientAssets: clientAssets(files(101)) }],
    ['a chunk name with a placeholder', { clientAssets: clientAssets(['assets/a:b-12345678.js']) }],
  ])('keeps hashed files on the Worker with %s', (_name, overrides) => {
    expect(
      resolveAssetWorkerBypass(facts({ serverPatterns: ['/products'], ...overrides })),
    ).toEqual({
      runWorkerFirst: ['/__void', '/__void/*', '/assets/*', '/products'],
      headers: null,
    });
  });

  it('leaves out a server path that the assets folder rule already matches', () => {
    expect(
      resolveAssetWorkerBypass(
        facts({
          serverPatterns: ['/products', '/assets/guide'],
          clientAssets: clientAssets(files(101)),
        }),
      ),
    ).toEqual({
      runWorkerFirst: ['/__void', '/__void/*', '/assets/*', '/products'],
      headers: null,
    });
  });

  it('keeps every path on the Worker when no rule can cover the hashed files', () => {
    expect(
      resolveAssetWorkerBypass(
        facts({
          serverPatterns: ['/products'],
          assetsDir: 'a:b',
          clientAssets: clientAssets(['a:b/x-12345678.js']),
        }),
      ),
    ).toBeNull();
  });

  it.each<[string, Partial<AssetWorkerBypassFacts>]>([
    ['auth', { authEnabled: true }],
    ['live updates', { liveEnabled: true }],
    ['routing.alwaysUseHttps', { alwaysUseHttps: true }],
    ['a root parameter', { serverPatterns: ['/:slug'] }],
    ['a root wildcard', { serverPatterns: ['/*'] }],
    ['a path that needs encoding', { serverPatterns: ['/caf\u00e9'] }],
    ['a trailing slash', { serverPatterns: ['/blog/'] }],
    ['a rule over 100 characters', { serverPatterns: ['/' + 'a'.repeat(100)] }],
    ['more than 100 rules', { serverPatterns: Array.from({ length: 99 }, (_, i) => `/r${i}`) }],
  ])('keeps every page on the Worker with %s', (_name, overrides) => {
    expect(
      resolveAssetWorkerBypass(facts({ serverPatterns: ['/products'], ...overrides }))
        ?.runWorkerFirst,
    ).toEqual(chunkRule);
  });
});

describe('isAssetBypassRule', () => {
  it('recognises only /** followed by negative rules in the assets folder or known public files', () => {
    expect(isAssetBypassRule(['/**', '!/assets/a-12345678.js'], '/assets/')).toBe(true);
    expect(
      isAssetBypassRule(
        ['/**', '!/assets/a-12345678.js', '!/favicon.ico', '!/img/logo.png'],
        '/assets/',
        ['favicon.ico', 'img/logo.png'],
      ),
    ).toBe(true);
    expect(isAssetBypassRule(['/**', '!/favicon.ico'], 'assets', ['favicon.ico'])).toBe(true);
    expect(isAssetBypassRule(['/**', '!/favicon.ico'], '', ['favicon.ico'])).toBe(true);
    expect(isAssetBypassRule(['/**', '!/favicon.ico'], 'assets')).toBe(false);
    expect(isAssetBypassRule(['/**'], 'assets')).toBe(false);
    expect(isAssetBypassRule(['/**', '/x'], 'assets')).toBe(false);
    expect(isAssetBypassRule(['/**', '!/other/a-12345678.js'], 'assets', ['favicon.ico'])).toBe(
      false,
    );
    expect(isAssetBypassRule(['/api/*', '!/assets/a-12345678.js'], 'assets')).toBe(false);
    expect(isAssetBypassRule(true, 'assets')).toBe(false);
  });
});

describe('isGeneratedAssetHeaders', () => {
  it('recognises only the marker line', () => {
    expect(isGeneratedAssetHeaders(`${GENERATED_ASSET_HEADERS_MARKER}\n/a\n`)).toBe(true);
    expect(isGeneratedAssetHeaders(`${GENERATED_ASSET_HEADERS_MARKER}\r\n/a\r\n`)).toBe(true);
    expect(isGeneratedAssetHeaders(GENERATED_ASSET_HEADERS_MARKER)).toBe(true);
    expect(isGeneratedAssetHeaders('/assets/*\n  Cache-Control: no-store\n')).toBe(false);
    expect(isGeneratedAssetHeaders(`# note\n${GENERATED_ASSET_HEADERS_MARKER}\n`)).toBe(false);
  });
});
