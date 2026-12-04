import type { Rolldown } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { stampClientAssetCachePolicy } from '../../src/client-asset-manifest.ts';

const MANIFEST = '.vite/manifest.json';

const HASHED_ASSET_NAMES = 'assets/[name]-[hash][extname]';

function chunk(
  fileName: string,
  preliminaryFileName: string,
  importedCss: Array<string> = [],
): Rolldown.OutputChunk {
  return {
    type: 'chunk',
    fileName,
    preliminaryFileName,
    viteMetadata: { importedCss: new Set(importedCss), importedAssets: new Set() },
  } as unknown as Rolldown.OutputChunk;
}

function fakeBundle(manifestSource?: string): Rolldown.OutputBundle {
  const manifest = {
    'main.js': {
      file: 'assets/main-abcdefgh.js',
      isEntry: true,
      css: ['assets/main-12345678.css'],
    },
    '_shared.js': { file: 'assets/shared-12345678.js' },
    'stable.js': { file: 'assets/stable.js', immutableFiles: ['assets/stable.js'] },
    'covered.js': { file: 'assets/covered-abcdefgh.js' },
    'main.css': { file: 'assets/main-12345678.css' },
  };
  return {
    'assets/main-abcdefgh.js': chunk('assets/main-abcdefgh.js', 'assets/main-!~{001}~.js', [
      'assets/main-12345678.css',
    ]),
    'assets/shared-12345678.js': chunk('assets/shared-12345678.js', 'assets/shared-!~{002}~.js'),
    'assets/stable.js': chunk('assets/stable.js', 'assets/stable.js'),
    'assets/covered-abcdefgh.js': chunk('assets/covered-abcdefgh.js', 'assets/covered-!~{003}~.js'),
    'assets/main-12345678.css': {
      type: 'asset',
      fileName: 'assets/main-12345678.css',
      source: 'body{}',
    },
    [MANIFEST]: {
      type: 'asset',
      fileName: MANIFEST,
      source: manifestSource ?? JSON.stringify(manifest),
    },
  } as unknown as Rolldown.OutputBundle;
}

describe('stampClientAssetCachePolicy', () => {
  it('returns the sorted hashed chunks it marks immutable', () => {
    const bundle = fakeBundle();
    const files = stampClientAssetCachePolicy(bundle, MANIFEST, [
      { pattern: '/assets/covered-*', headers: [['Cache-Control', 'public, max-age=60']] },
    ]);
    expect(files).toEqual({
      files: ['assets/main-abcdefgh.js', 'assets/shared-12345678.js'],
      chunks: ['assets/main-abcdefgh.js', 'assets/shared-12345678.js'],
    });
    const manifest = JSON.parse(String((bundle[MANIFEST] as Rolldown.OutputAsset).source));
    const stamped = Object.values(manifest)
      .flatMap((entry) => (entry as { immutableFiles?: Array<string> }).immutableFiles ?? [])
      .sort();
    expect(stamped).toEqual(files.files);
    expect(manifest['stable.js']).not.toHaveProperty('immutableFiles');
  });

  it('marks the CSS Vite names through a hashed asset template immutable', () => {
    const bundle = fakeBundle();
    const files = stampClientAssetCachePolicy(bundle, MANIFEST, [], HASHED_ASSET_NAMES);
    expect(files).toEqual({
      files: [
        'assets/covered-abcdefgh.js',
        'assets/main-12345678.css',
        'assets/main-abcdefgh.js',
        'assets/shared-12345678.js',
      ],
      chunks: [
        'assets/covered-abcdefgh.js',
        'assets/main-abcdefgh.js',
        'assets/shared-12345678.js',
      ],
    });
    const manifest = JSON.parse(String((bundle[MANIFEST] as Rolldown.OutputAsset).source));
    expect(manifest['main.js'].immutableFiles).toEqual([
      'assets/main-abcdefgh.js',
      'assets/main-12345678.css',
    ]);
    expect(manifest['main.css'].immutableFiles).toEqual(['assets/main-12345678.css']);
  });

  it.each([
    ['a template without a hash', 'assets/[name][extname]', []],
    ['a template function', () => 'assets/[name]-[hash][extname]', []],
    [
      'an authored Cache-Control rule',
      HASHED_ASSET_NAMES,
      [{ pattern: '/assets/*.css', headers: [['Cache-Control', 'no-cache']] }],
    ],
  ] as const)('keeps CSS revalidating with %s', (_name, assetFileNames, headerRules) => {
    const bundle = fakeBundle();
    const files = stampClientAssetCachePolicy(
      bundle,
      MANIFEST,
      headerRules as unknown as Parameters<typeof stampClientAssetCachePolicy>[2],
      assetFileNames,
    );
    expect(files.files).not.toContain('assets/main-12345678.css');
    const manifest = JSON.parse(String((bundle[MANIFEST] as Rolldown.OutputAsset).source));
    expect(manifest).not.toHaveProperty(['main.css', 'immutableFiles']);
  });

  it('returns no files without a manifest', () => {
    const bundle = fakeBundle();
    delete bundle[MANIFEST];
    expect(stampClientAssetCachePolicy(bundle, MANIFEST)).toEqual({ files: [], chunks: [] });
  });

  it('preserves Vite fields when stamping a UTF-8 manifest asset', () => {
    const bundle = fakeBundle();
    const asset = bundle[MANIFEST];
    if (asset.type !== 'asset' || typeof asset.source !== 'string') {
      throw new Error('Expected a manifest asset with text source');
    }
    asset.source = new TextEncoder().encode(asset.source);

    stampClientAssetCachePolicy(bundle, MANIFEST);

    expect(JSON.parse(String(asset.source))['main.js']).toEqual({
      file: 'assets/main-abcdefgh.js',
      isEntry: true,
      css: ['assets/main-12345678.css'],
      immutableFiles: ['assets/main-abcdefgh.js'],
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
