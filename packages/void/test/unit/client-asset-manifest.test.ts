import type { ClientManifest } from '@void/edge';
import type { Rolldown } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { listFingerprintedFiles, markFingerprintedFiles } from '../../src/client-asset-manifest.ts';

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
    'my file.png': { file: 'assets/my file-abcdefgh.png' },
    'main.css': { file: 'assets/main-12345678.css' },
    'local.woff2': { file: 'assets/local-12345678.woff2' },
  };
  return {
    'assets/main-abcdefgh.js': chunk('assets/main-abcdefgh.js', true),
    'assets/shared-12345678.js': chunk('assets/shared-12345678.js', false),
    'assets/stable.js': chunk('assets/stable.js', false),
    'assets/covered-abcdefgh.js': chunk('assets/covered-abcdefgh.js', true),
    'assets/my file-abcdefgh.png': asset('assets/my file-abcdefgh.png', true),
    'assets/main-12345678.css': asset('assets/main-12345678.css', true, 'body{}'),
    'assets/local-12345678.woff2': asset('assets/local-12345678.woff2', true),
    [MANIFEST]: asset(MANIFEST, false, manifestSource ?? JSON.stringify(manifest)),
  };
}

describe('markFingerprintedFiles', () => {
  it('returns one record for each stamped path', () => {
    const bundle = fakeBundle();
    const files = markFingerprintedFiles(bundle, MANIFEST);
    const manifest = JSON.parse(
      String((bundle[MANIFEST] as Rolldown.OutputAsset).source),
    ) as ClientManifest;
    expect(files).toEqual([
      { file: 'assets/main-abcdefgh.js', chunk: true },
      { file: 'assets/main-12345678.css', chunk: false },
      { file: 'assets/local-12345678.woff2', chunk: false },
      { file: 'assets/covered-abcdefgh.js', chunk: true },
      { file: 'assets/my file-abcdefgh.png', chunk: false },
    ]);
    expect(Object.values(manifest).flatMap((entry) => entry.immutableFiles ?? [])).toEqual(
      files.map(({ file }) => file),
    );
  });

  it('returns no files without a manifest', () => {
    const bundle = fakeBundle();
    delete bundle[MANIFEST];
    expect(markFingerprintedFiles(bundle, MANIFEST)).toEqual([]);
  });

  it('lists the fingerprinted files of a build that writes no manifest', () => {
    expect(listFingerprintedFiles(fakeBundle())).toEqual([
      'assets/main-abcdefgh.js',
      'assets/covered-abcdefgh.js',
      'assets/my file-abcdefgh.png',
      'assets/main-12345678.css',
      'assets/local-12345678.woff2',
    ]);
  });

  it('preserves Vite fields when stamping a UTF-8 manifest asset', () => {
    const bundle = fakeBundle();
    const asset = bundle[MANIFEST];
    if (asset.type !== 'asset' || typeof asset.source !== 'string') {
      throw new Error('Expected a manifest asset with text source');
    }
    asset.source = new TextEncoder().encode(asset.source);

    markFingerprintedFiles(bundle, MANIFEST);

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

    expect(() => markFingerprintedFiles(bundle, MANIFEST)).toThrow(
      'Invalid Vite client manifest in .vite/manifest.json',
    );
    expect(bundle[MANIFEST]).toHaveProperty('source', source);
  });
});
