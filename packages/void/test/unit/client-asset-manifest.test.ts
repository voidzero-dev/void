import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientManifest } from '@void/edge';
import type { Rolldown } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { mergeRoutingRules } from '../../src/cli/headers.ts';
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

describe('stampClientAssetCachePolicy', () => {
  it('returns one record for each stamped path', () => {
    const bundle = fakeBundle();
    const files = stampClientAssetCachePolicy(bundle, MANIFEST, ['/assets/covered-*']);
    const manifest = JSON.parse(
      String((bundle[MANIFEST] as Rolldown.OutputAsset).source),
    ) as ClientManifest;
    expect(files).toEqual([
      { file: 'assets/main-abcdefgh.js', chunk: true },
      { file: 'assets/main-12345678.css', chunk: false },
      { file: 'assets/local-12345678.woff2', chunk: false },
      { file: 'assets/my file-abcdefgh.png', chunk: false },
    ]);
    expect(Object.values(manifest).flatMap((entry) => entry.immutableFiles ?? [])).toEqual(
      files.map(({ file }) => file),
    );
  });

  const DEFAULT = '  Cache-Control: immutable,max-age=31536000, Public';
  const OTHER = '  Cache-Control: no-cache';
  it.each<[string, Array<string>, boolean]>([
    ['the default', ['/assets/*', DEFAULT], true],
    ['the default for one host', ['https://app.test/assets/*', DEFAULT], true],
    ['another file type', ['/*.html', OTHER], true],
    ['another policy', ['/*', OTHER], false],
    ['another policy, then the default', ['/*', OTHER, '/assets/*', DEFAULT], false],
    ['the default, then another policy', ['/*', DEFAULT, '/assets/*', OTHER], false],
    ['another policy for one host', ['https://app.test/assets/*', OTHER], false],
    ['another policy for a :name, as a Worker reads it', ['/assets/:file', OTHER], false],
    ['an encoded name', ['/assets/my%20file-*', OTHER], false],
    ['a decoded name, as a Worker reads it', ['/assets/my file-*', OTHER], false],
    ['part of the encoded name, as the router reads it', ['/*my%2*', OTHER], false],
    ['no policy', ['/assets/*', '  ! Cache-Control'], false],
    ['no policy, after a tab', ['/assets/*', '\t!\tCache-Control'], false],
  ])('keeps a file immutable only if every rule says so: %s', async (_name, lines, immutable) => {
    const dir = await mkdtemp(join(tmpdir(), 'void-header-rules-'));
    try {
      await writeFile(join(dir, '_headers'), lines.join('\n'));
      const { cacheControlPatterns } = mergeRoutingRules({ dir, routing: undefined });
      const files = stampClientAssetCachePolicy(fakeBundle(), MANIFEST, cacheControlPatterns);
      expect(files.some(({ file }) => file.startsWith('assets/my file-'))).toBe(immutable);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
