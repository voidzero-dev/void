import { describe, expect, it } from 'vite-plus/test';
import {
  assetIndexKvEntries,
  buildDeploymentAssetIndex,
  encodeDeploymentAssetIndex,
} from '../../src/asset-segments/deployment-index.ts';
import { resolveAssetFilePolicies } from '../../src/asset-segments/file-policies.ts';

const YEAR = ['cache-control', 'public, max-age=31536000, immutable'];
const ASK_AGAIN = ['cache-control', 'public, max-age=0, must-revalidate'];
const SCRIPT = ['content-type', 'text/javascript; charset=utf-8'];

/** What each file is sent with, as the deploy stores it. */
function headersOf(
  assets: Record<string, { fingerprinted?: boolean; revalidated?: boolean }>,
  headerRules: Array<{ pattern: string; headers: Array<[string, string]> }> = [],
  deployment: Parameters<typeof resolveAssetFilePolicies>[1] = { filesFirst: true },
) {
  const manifest = Object.fromEntries(
    Object.entries(assets).map(([path, flags]) => [path, { hash: path, size: 1, ...flags }]),
  );
  const found = resolveAssetFilePolicies(manifest, { ...deployment, headerRules });
  return (
    found &&
    Object.fromEntries(
      Object.entries(found.files).map(([path, policy]) => [path, found.policies[policy]]),
    )
  );
}

describe('resolveAssetFilePolicies', () => {
  it('keeps a fingerprinted file for a year, unless a rule or `! Cache-Control` says otherwise', () => {
    const policies = headersOf(
      {
        '/assets/a-1.js': { fingerprinted: true },
        '/assets/b-1.js': { fingerprinted: true },
        '/assets/c-1.js': { fingerprinted: true, revalidated: true },
        '/robots.js': { fingerprinted: false },
      },
      [{ pattern: '/assets/b-*', headers: [['Cache-Control', 'no-cache']] }],
    );
    // A rule changes how long a file is kept, and never whether a later deploy can still send it.
    expect(policies).toEqual({
      '/assets/a-1.js': { fingerprinted: true, headers: [YEAR, SCRIPT] },
      '/assets/b-1.js': { fingerprinted: true, headers: [['cache-control', 'no-cache'], SCRIPT] },
      '/assets/c-1.js': { fingerprinted: true, headers: [ASK_AGAIN, SCRIPT] },
      '/robots.js': { fingerprinted: false, headers: [ASK_AGAIN, SCRIPT] },
    });
  });

  it('gives the same files the same index in whatever order they were uploaded', async () => {
    const files = Object.entries({
      '/index.html': false,
      '/robots.txt': false,
      '/docs/index.html': false,
      '/assets/b-1.js': true,
      '/assets/a-1.css': true,
      '/a.js': false,
    }).map(([path, fingerprinted]) => [path, { hash: path, size: 1, fingerprinted }] as const);
    const rules = [{ pattern: '/docs/*', headers: [['X-Rule', 'docs']] as [[string, string]] }];
    const digests = await Promise.all(
      [files, [...files].reverse(), [...files.slice(3), ...files.slice(0, 3)]].map(
        async (order) => {
          const assets = Object.fromEntries(order);
          const locations = new Map(
            order.map(([path]) => [path, { key: `segment${path}`, offset: 0, size: 1 }]),
          );
          const policies = resolveAssetFilePolicies(assets, {
            filesFirst: true,
            headerRules: rules,
          });
          const index = buildDeploymentAssetIndex(assets, locations, policies);
          return (await encodeDeploymentAssetIndex(index)).digest;
        },
      ),
    );
    expect(new Set(digests).size).toBe(1);
  });

  it('gives each file the type that Cloudflare gives it, or the one of a rule', () => {
    const typeOf = (path: string, rules?: Parameters<typeof headersOf>[1]) =>
      headersOf({ [path]: { fingerprinted: false } }, rules)?.[path].headers.find(
        ([name]) => name === 'content-type',
      )?.[1];
    expect(typeOf('/a.vtt')).toBe('text/vtt; charset=utf-8');
    expect(typeOf('/a.svg')).toBe('image/svg+xml');
    expect(typeOf('/LICENSE')).toBeUndefined();
    const rule = { pattern: '/*', headers: [['Content-Type', 'text/plain']] as [[string, string]] };
    expect(typeOf('/a.svg', [rule])).toBe('text/plain');
  });

  it('leaves out headers that could reach other apps or describe other bytes', () => {
    const headers = [
      ['Set-Cookie', 'a=1'],
      ['Content-Encoding', 'gzip'],
      ['Content-Length', '0'],
      ['Clear-Site-Data', '"cookies", "cache"'],
      ['X-Rule', 'kept'],
    ] as Array<[string, string]>;
    const policies = headersOf({ '/a.js': { fingerprinted: false } }, [{ pattern: '/*', headers }]);
    expect(policies?.['/a.js'].headers).toEqual([
      ASK_AGAIN,
      ['clear-site-data', '"cache"'],
      ['x-rule', 'kept'],
      SCRIPT,
    ]);
  });

  it('keeps the build folder of another tool for a year, but takes no name for a fingerprint', () => {
    const files = { '/assets/a-1.js': {}, '/assets/page.html': {}, '/robots.js': {} };
    const policies = headersOf(files, [], { filesFirst: true, hashedAssetsPrefix: 'assets' });
    expect(policies?.['/assets/a-1.js']).toEqual({ fingerprinted: false, headers: [YEAR, SCRIPT] });
    expect(policies?.['/assets/page.html'].headers).toContainEqual(ASK_AGAIN);
    expect(policies?.['/robots.js'].headers).toContainEqual(ASK_AGAIN);
  });

  it("stores nothing for a deployment that doesn't say that files come first", () => {
    expect(headersOf({ '/assets/a-1.js': { fingerprinted: true } }, [], {})).toBeUndefined();
  });
});

it('gives each shard of the index the policies of its files', () => {
  const paths = Array.from({ length: 1200 }, (_, index) => `/f/${index}.js`);
  const manifest = Object.fromEntries(
    paths.map((path, index) => [path, { hash: path, size: 1, fingerprinted: index % 2 === 0 }]),
  );
  const locations = new Map(paths.map((path, offset) => [path, { key: 'k', offset, size: 1 }]));
  const index = buildDeploymentAssetIndex(
    manifest,
    locations,
    resolveAssetFilePolicies(manifest, { filesFirst: true }),
  );
  const [, ...shards] = assetIndexKvEntries('dpl', index).map(
    ([, value]) => JSON.parse(value) as Record<string, never>,
  );
  expect(shards.length).toBeGreaterThan(1);
  const stored = shards.flatMap(({ files, policies }) =>
    Object.entries(files as Record<string, [number, number, number, string, number]>).map(
      ([path, file]) => [
        path,
        (policies as Array<{ fingerprinted: boolean }>)[file[4]].fingerprinted,
      ],
    ),
  );
  expect(Object.fromEntries(stored)).toEqual(
    Object.fromEntries(paths.map((path, index) => [path, index % 2 === 0])),
  );
});
