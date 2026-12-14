import type { ClientManifest } from '@void/edge';
import type { Rolldown } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { stampClientAssetCachePolicy } from '../../src/client-asset-manifest.ts';

const MANIFEST = '.vite/manifest.json';

function bundle(manifest: ClientManifest): Rolldown.OutputBundle {
  const items: Record<string, unknown> = {
    [MANIFEST]: { type: 'asset', fileName: MANIFEST, source: JSON.stringify(manifest) },
    'assets/main-abc123.js': {
      type: 'chunk',
      fileName: 'assets/main-abc123.js',
      immutable: true,
    },
    'assets/hero-abc123.png': {
      type: 'asset',
      fileName: 'assets/hero-abc123.png',
      immutable: true,
      source: '',
    },
    'assets/plain-abc123.png': { type: 'asset', fileName: 'assets/plain-abc123.png', source: '' },
    'assets/private-abc123.png': {
      type: 'asset',
      fileName: 'assets/private-abc123.png',
      immutable: true,
      source: '',
    },
  };
  return items as unknown as Rolldown.OutputBundle;
}

const manifest: ClientManifest = {
  'src/main.ts': { file: 'assets/main-abc123.js', imports: [] },
  'src/hero.png': { file: 'assets/hero-abc123.png' },
  'src/plain.png': { file: 'assets/plain-abc123.png' },
  'src/private.png': { file: 'assets/private-abc123.png' },
  'src/inlined.png': { file: 'assets/inlined-abc123.png' },
};

const stamped = (output: Rolldown.OutputBundle): Record<string, Array<string> | undefined> =>
  Object.fromEntries(
    Object.entries(
      JSON.parse(String((output[MANIFEST] as Rolldown.OutputAsset).source)) as ClientManifest,
    ).map(([key, entry]) => [key, entry.immutableFiles]),
  );

describe('stampClientAssetCachePolicy with ?image sources', () => {
  it('stamps immutable images without adding them to the Worker bypass', () => {
    const output = bundle(manifest);
    const returned = stampClientAssetCachePolicy(
      output,
      MANIFEST,
      ['/assets/private-*'],
      new Set(['src/hero.png', 'src/private.png', 'src/inlined.png', 'src/missing.png']),
    );
    expect(stamped(output)).toEqual({
      'src/main.ts': ['assets/main-abc123.js'],
      // Imported with `?image`, emitted, and not covered by an authored policy.
      'src/hero.png': ['assets/hero-abc123.png'],
      // Imported without `?image`: unproven, as before.
      'src/plain.png': undefined,
      // An authored Cache-Control rule keeps its policy.
      'src/private.png': undefined,
      // Inlined or otherwise not emitted under that name.
      'src/inlined.png': undefined,
    });
    expect(returned).toEqual([{ file: 'assets/main-abc123.js', chunk: true }]);
  });
});
