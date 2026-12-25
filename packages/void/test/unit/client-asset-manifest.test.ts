import type { ClientManifest, HeaderRule } from '@void/edge';
import type { Rolldown } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { stampClientAssetCachePolicy } from '../../src/client-asset-manifest.ts';

const MANIFEST = '.vite/manifest.json';

function chunk(fileName: string, immutable: boolean): Rolldown.OutputChunk {
  return { type: 'chunk', fileName, immutable } as Rolldown.OutputChunk;
}

function asset(fileName: string, immutable: boolean, source = ''): Rolldown.OutputAsset {
  return { type: 'asset', fileName, immutable, source } as Rolldown.OutputAsset;
}

function fakeBundle(manifestSource?: string): Rolldown.OutputBundle {
  const manifest = {
    'main.js': {
      file: 'assets/main-abcdefgh.js',
      isEntry: true,
      css: ['assets/main-12345678.css'],
      assets: ['assets/local-12345678.woff2'],
    },
    '_shared.js': { file: 'assets/shared-12345678.js' },
    'stable.js': { file: 'assets/stable.js', immutableFiles: ['assets/stable.js'] },
    'covered.js': { file: 'assets/covered-abcdefgh.js' },
    'main.css': { file: 'assets/main-12345678.css' },
    'local.woff2': { file: 'assets/local-12345678.woff2' },
  };
  return {
    'assets/main-abcdefgh.js': chunk('assets/main-abcdefgh.js', true),
    'assets/shared-12345678.js': chunk('assets/shared-12345678.js', false),
    'assets/stable.js': chunk('assets/stable.js', false),
    'assets/covered-abcdefgh.js': chunk('assets/covered-abcdefgh.js', true),
    'assets/main-12345678.css': asset('assets/main-12345678.css', true, 'body{}'),
    'assets/local-12345678.woff2': asset('assets/local-12345678.woff2', true),
    [MANIFEST]: asset(MANIFEST, false, manifestSource ?? JSON.stringify(manifest)),
  };
}

describe('stampClientAssetCachePolicy', () => {
  it('returns one record for each stamped path', () => {
    const bundle = fakeBundle();
    const files = stampClientAssetCachePolicy(bundle, MANIFEST, [
      { pattern: '/assets/covered-*', headers: [['Cache-Control', 'no-cache']] },
    ]);
    const manifest = JSON.parse(
      String((bundle[MANIFEST] as Rolldown.OutputAsset).source),
    ) as ClientManifest;
    expect(files).toEqual([
      { file: 'assets/main-abcdefgh.js', chunk: true },
      { file: 'assets/main-12345678.css', chunk: false },
      { file: 'assets/local-12345678.woff2', chunk: false },
    ]);
    expect(Object.values(manifest).flatMap((entry) => entry.immutableFiles ?? [])).toEqual(
      files.map(({ file }) => file),
    );
  });

  const rule = (pattern: string, value: string | null = 'no-cache'): HeaderRule => ({
    pattern,
    headers: [value === null ? ['! Cache-Control', ''] : ['Cache-Control', value]],
  });
  const DEFAULT = 'immutable,max-age=31536000, Public';
  it.each<[string, Array<HeaderRule>, boolean]>([
    ['the default', [rule('/assets/*', DEFAULT)], true],
    ['another policy', [rule('/*')], false],
    ['another policy, then the default', [rule('/*'), rule('/assets/*', DEFAULT)], true],
    ['the default, then another policy', [rule('/assets/*', DEFAULT), rule('/*')], false],
    ['the default, then none', [rule('/assets/*', DEFAULT), rule('/assets/*', null)], false],
    ['another policy for one host', [rule('https://app.test/assets/*')], false],
    [
      'another policy, then the default for one host',
      [rule('/*'), rule('https://app.test/assets/*', DEFAULT)],
      false,
    ],
    [
      'another policy, then the default for a :name, which the router reads as text',
      [rule('/*'), rule('/assets/:file', DEFAULT)],
      false,
    ],
  ])('lets the last header rule decide: %s', (_name, rules, immutable) => {
    const files = stampClientAssetCachePolicy(fakeBundle(), MANIFEST, rules);
    expect(files.some(({ file }) => file === 'assets/main-abcdefgh.js')).toBe(immutable);
  });

  it('returns no files without a manifest', () => {
    const bundle = fakeBundle();
    delete bundle[MANIFEST];
    expect(stampClientAssetCachePolicy(bundle, MANIFEST)).toEqual([]);
  });

  it('preserves Vite fields when stamping a UTF-8 manifest asset', () => {
    const bundle = fakeBundle();
    const asset = bundle[MANIFEST];
    if (asset.type !== 'asset' || typeof asset.source !== 'string') {
      throw new Error('Expected a manifest asset with text source');
    }
    asset.source = new TextEncoder().encode(asset.source);

    stampClientAssetCachePolicy(bundle, MANIFEST);

    expect(JSON.parse(String(asset.source))['main.js']).toMatchObject({
      file: 'assets/main-abcdefgh.js',
      isEntry: true,
      css: ['assets/main-12345678.css'],
      assets: ['assets/local-12345678.woff2'],
    });
  });

  it('rejects malformed entries before stamping the manifest', () => {
    const source = JSON.stringify({ page: { file: 'page.js', css: [123] } });
    const bundle = fakeBundle(source);

    expect(() => stampClientAssetCachePolicy(bundle, MANIFEST)).toThrow(
      'Invalid Vite client manifest in .vite/manifest.json',
    );
    expect(bundle[MANIFEST]).toHaveProperty('source', source);
  });
});
