import type { HeaderRule } from '@void/edge';
import { describe, expect, it } from 'vite-plus/test';
import {
  GENERATED_ASSET_HEADERS_MARKER,
  isGeneratedAssetHeaders,
  normalizeAssetsDir,
  patternCanReachUnder,
  resolveAssetWorkerBypass,
  resolvePlatformAssetExclusions,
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
    hasUnscopedMiddleware: false,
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

describe('public file bypass', () => {
  it('keeps HTML, reserved paths and routes on the Worker, even without chunks', () => {
    const plan = resolveAssetWorkerBypass(
      facts({
        clientAssets: [],
        authEnabled: true,
        patterns: [
          '/feed.xml',
          '/blog/:id',
          '/posts/[id].json',
          '/docs/:path{.+}',
          '/shop/*',
          '/item.txt/*',
        ],
        publicFiles: [
          'feed.xml',
          'blog/foo.png',
          'posts/1.json',
          'docs/a/b.png',
          'item.txt',
          'shop/info.css',
          '__void/ready.txt',
          'api/auth/session.json',
          'index.html',
          'help.HTM',
          'not plain.txt',
          'a'.repeat(95) + '.txt',
          'icons/logo.svg',
          'robots.txt',
        ],
      }),
    );
    expect(plan).toEqual({
      runWorkerFirst: ['/**', '!/icons/logo.svg', '!/robots.txt'],
      headers: null,
    });
  });

  it('uses only the slots left after chunks and keeps HTTPS redirects on public files', () => {
    const publicFiles = ['favicon.ico', 'robots.txt'];
    const plan = resolveAssetWorkerBypass(
      facts({ clientAssets: clientAssets(files(98)), publicFiles }),
    );
    expect(plan?.runWorkerFirst).toEqual([
      '/**',
      ...files(98).map((file) => '!/' + file),
      '!/favicon.ico',
    ]);
    expect(resolveAssetWorkerBypass(facts({ alwaysUseHttps: true, publicFiles }))).toEqual(
      resolveAssetWorkerBypass(facts({ alwaysUseHttps: true })),
    );
  });
});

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
    ['unscoped middleware', { hasUnscopedMiddleware: true }],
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
    ['no fingerprinted files', { clientAssets: [] }],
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

  it('keeps fingerprinted .shtml files on the Worker', () => {
    expect(
      resolveAssetWorkerBypass(
        facts({ clientAssets: clientAssets([], ['assets/embed-abcdefgh.shtml']) }),
      ),
    ).toBeNull();
  });

  it.each([
    [95, 3],
    [93, 5],
  ])('prioritizes CSS, fonts and then images after %i chunks', (chunkCount, assetCount) => {
    const chunks = files(chunkCount);
    const priorityFiles = [
      'assets/y.css',
      'assets/z.css',
      'assets/a.ttf',
      'assets/z.woff2',
      'assets/a.svg',
    ];
    const selected = priorityFiles.slice(0, assetCount);
    const bypass = resolveAssetWorkerBypass(
      facts({
        clientAssets: clientAssets([...chunks].reverse(), [...priorityFiles].reverse()),
        publicFiles: ['favicon.ico'],
      }),
    );
    expect
      .soft(bypass?.runWorkerFirst)
      .toEqual([
        '/**',
        ...chunks.map((file) => '!/' + file),
        '!/favicon.ico',
        ...selected.map((file) => '!/' + file),
      ]);
    expect(bypass?.headers?.split('\n').filter((line) => line.startsWith('/'))).toEqual(
      [...chunks, ...selected].map((file) => '/' + file),
    );
  });
});

describe('resolvePlatformAssetExclusions', () => {
  const cacheRule = (pattern: string, value: string | null = 'no-cache'): HeaderRule => ({
    pattern,
    headers: [value === null ? ['! Cache-Control', ''] : ['Cache-Control', value]],
  });
  const DEFAULT = cacheRule('/assets/*', 'immutable,max-age=31536000, Public');
  const ONE_HOST = { ...DEFAULT, pattern: 'https://app.test/assets/*' };
  const NAMED_DEFAULT = { ...DEFAULT, pattern: '/assets/:file' };

  const exclusions = (
    overrides: Partial<Parameters<typeof resolvePlatformAssetExclusions>[0]> = {},
  ): Array<string> => {
    const hashed = ['assets/main-abcdefgh.js'];
    return resolvePlatformAssetExclusions({
      assetConfig: { not_found_handling: 'none', run_worker_first: ['/**'] },
      hashedAssetsPrefix: 'assets',
      files: hashed,
      immutableFiles: new Set(overrides.files ?? hashed),
      cacheRules: [],
      patterns: ['/', '/api/users/:id', '/blog/:slug'],
      hasUnscopedMiddleware: false,
      authEnabled: false,
      answersMissingFiles: false,
      publicFilesNeedWorker: false,
      ...overrides,
    });
  };

  it('covers any number of files, and files of earlier builds, with one rule per extension', () => {
    const hashed = [...files(500), 'assets/main-abcdefgh.css', ...svgFiles];
    expect(
      exclusions({
        files: [...hashed, 'robots.txt', 'index.html', '.vite/manifest.json'],
        immutableFiles: new Set(hashed),
      }),
    ).toEqual(['!/assets/*.js', '!/assets/*.css', '!/assets/*.svg', '!/robots.txt']);
  });

  it('never lets a rule below the hashed prefix match another file', () => {
    const hashed = ['js/a-abcdefgh.js', 'js/b-abcdefgh.css', 'assets/c-abcdefgh.js'];
    expect(
      exclusions({
        hashedAssetsPrefix: 'js',
        files: [...hashed, 'js/config.js', 'js/größe.css', 'js/page.html', 'assets/logo.png'],
        immutableFiles: new Set(hashed),
      }),
    ).toEqual(['!/js/a-abcdefgh.js', '!/js/b-abcdefgh.css', '!/assets/logo.png']);
  });

  it('leaves files with a Cache-Control rule to the app', () => {
    const hashed = ['assets/a-abcdefgh.js', 'assets/b-abcdefgh.css'];
    expect(
      exclusions({
        files: [...hashed, 'favicon.svg', 'robots.txt'],
        immutableFiles: new Set(hashed),
        cacheRules: [cacheRule('/favicon.svg'), cacheRule('/assets/*.css')],
      }),
    ).toEqual(['!/assets/*.js', '!/robots.txt']);
  });

  const NAMED = '!/assets/main-abcdefgh.js';
  const ANY = '!/assets/*.js';
  it.each<[string, Array<HeaderRule>, string | undefined]>([
    ['a file outside the folder', [cacheRule('/favicon.svg')], ANY],
    ['the folder itself', [cacheRule('/assets')], ANY],
    ['another file type', [cacheRule('/*.html')], ANY],
    ['some files of the type', [cacheRule('/assets/old-*')], NAMED],
    ['one file, on one host', [cacheRule('https://app.test/assets/old.js')], NAMED],
    ['files directly in the folder', [cacheRule('/:folder/old.js')], NAMED],
    ['every file', [cacheRule('/*')], undefined],
    ['every file, until a later rule repeats the default', [cacheRule('/*'), DEFAULT], ANY],
    ['the default, until a later rule changes it', [DEFAULT, cacheRule('/*')], undefined],
    ['the default, until it is removed', [DEFAULT, cacheRule('/assets/*', null)], undefined],
    ['every file but on one host', [cacheRule('/*'), ONE_HOST], undefined],
    ['one host, with the default', [ONE_HOST], ANY],
    ['every file but a :name', [cacheRule('/*'), NAMED_DEFAULT], undefined],
    ['a :name, with the default', [NAMED_DEFAULT], ANY],
  ])('with a rule for %s', (_name, cacheRules, rule) => {
    expect(exclusions({ cacheRules })).toEqual(rule === undefined ? [] : [rule]);
  });

  it('names each file for an app that answers missing ones, within the rule limit', () => {
    const rules = exclusions({ files: files(150), answersMissingFiles: true });
    expect(rules).toHaveLength(99);
    expect(rules[0]).toBe('!/' + files(1)[0]);
  });

  it('keeps public files on the Worker when middleware may protect them', () => {
    const hashed = ['assets/main-abcdefgh.js'];
    expect(
      exclusions({
        files: [...hashed, 'favicon.ico'],
        immutableFiles: new Set(hashed),
        publicFilesNeedWorker: true,
      }),
    ).toEqual(['!/assets/*.js']);
  });

  it.each([
    { hasUnscopedMiddleware: true },
    { assetConfig: { not_found_handling: 'single-page-application' as const } },
    { patterns: ['/:path{.+}'] },
    { patterns: ['/assets/**'] },
    { cacheRules: [cacheRule('/*')] },
    { files: [] },
  ])('changes nothing with %j', (overrides) => {
    expect(exclusions(overrides)).toEqual([]);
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

describe('isGeneratedAssetHeaders', () => {
  it('recognises only the marker line', () => {
    expect(isGeneratedAssetHeaders(`${GENERATED_ASSET_HEADERS_MARKER}\n/a\n`)).toBe(true);
    expect(isGeneratedAssetHeaders(`${GENERATED_ASSET_HEADERS_MARKER}\r\n/a\r\n`)).toBe(true);
    expect(isGeneratedAssetHeaders(GENERATED_ASSET_HEADERS_MARKER)).toBe(true);
    expect(isGeneratedAssetHeaders('/assets/*\n  Cache-Control: no-store\n')).toBe(false);
    expect(isGeneratedAssetHeaders(`# note\n${GENERATED_ASSET_HEADERS_MARKER}\n`)).toBe(false);
  });
});
