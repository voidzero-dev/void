import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Blake3 } from '@lukeed/blake3';
import { ASSET_SEGMENT_MAX_ASSETS, ASSET_SEGMENT_TARGET_BYTES } from '@void/deploy-core';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { planAssetSegments, readAssetFile } from '../../src/cli/asset-upload.ts';
import type { NeededAsset } from '../../src/cli/asset-upload.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { hashAssetFile } from '../../src/cli/package.ts';

const MiB = 1024 * 1024;
const blake3 = await Blake3.init();

function asset(path: string, size: number): NeededAsset {
  return { path, filePath: `/build${path}`, blake3: `hash-${path}`, md5: '', size };
}

function paths(segments: ReturnType<typeof planAssetSegments>): Array<Array<string>> {
  return segments.map((segment) => segment.assets.map((entry) => entry.path));
}

describe('planAssetSegments', () => {
  it('packs the same assets into the same segments whatever order they come in', () => {
    const assets = Array.from({ length: 40 }, (_, index) => asset(`/a/${index}.js`, MiB));

    const forward = planAssetSegments(assets);
    const backward = planAssetSegments([...assets].reverse());

    expect(paths(backward)).toEqual(paths(forward));
    // Code-unit order, so `/a/10.js` sorts before `/a/2.js`.
    expect(forward[0].assets[2].path).toBe('/a/10.js');
  });

  it('fills each segment up to the target size, in path order', () => {
    const assets = Array.from({ length: 20 }, (_, index) =>
      asset(`/f${String(index).padStart(2, '0')}.bin`, 3 * MiB),
    );

    const segments = planAssetSegments(assets);

    // Two 3 MiB assets fit in 8 MiB; a third would not.
    expect(segments).toHaveLength(10);
    for (const segment of segments) {
      expect(segment.size).toBeLessThanOrEqual(ASSET_SEGMENT_TARGET_BYTES);
      expect(segment.size).toBe(segment.assets.reduce((total, entry) => total + entry.size, 0));
    }
    expect(paths(segments)[0]).toEqual(['/f00.bin', '/f01.bin']);
  });

  it('closes a segment of many small files at the asset limit', () => {
    // 8 MiB of 64-byte files would be one segment listing 131,072 assets, a
    // request body over the platform's upload URL limit.
    const count = 2 * ASSET_SEGMENT_MAX_ASSETS + 1;
    const assets = Array.from({ length: count }, (_, index) => asset(`/t/${index}.txt`, 64));

    const segments = planAssetSegments(assets);

    expect(segments.map((segment) => segment.assets.length)).toEqual([
      ASSET_SEGMENT_MAX_ASSETS,
      ASSET_SEGMENT_MAX_ASSETS,
      1,
    ]);
  });

  it('puts an asset larger than the target in a segment of its own', () => {
    const segments = planAssetSegments([
      asset('/a.js', MiB),
      asset('/b.mp4', ASSET_SEGMENT_TARGET_BYTES + 1),
      asset('/c.js', MiB),
      asset('/d.js', ASSET_SEGMENT_TARGET_BYTES),
    ]);

    // The large asset does not cut short the segment being filled, and one of exactly the
    // target size still fills a segment of its own.
    expect(paths(segments)).toEqual([['/a.js', '/c.js'], ['/b.mp4'], ['/d.js']]);
  });

  it('keeps empty files in a segment', () => {
    expect(paths(planAssetSegments([asset('/empty.txt', 0), asset('/a.js', 10)]))).toEqual([
      ['/a.js', '/empty.txt'],
    ]);
  });
});

describe('readAssetFile', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'void-asset-read-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function hashed(name: string, contents: string): NeededAsset {
    const filePath = join(dir, name);
    writeFileSync(filePath, contents);
    return { path: `/${name}`, filePath, ...hashAssetFile(filePath, blake3) };
  }

  it('reads the bytes that were hashed', async () => {
    const entry = hashed('app.js', 'console.log(1);\n');

    await expect(readAssetFile(entry)).resolves.toEqual(Buffer.from('console.log(1);\n'));
  });

  it.each([
    ['same size, other bytes', 'console.log(2);\n'],
    ['another size', 'console.log(10);\n'],
  ])('fails clearly when the file changed since it was hashed (%s)', async (_case, contents) => {
    const entry = hashed('app.js', 'console.log(1);\n');
    writeFileSync(entry.filePath, contents);

    await expect(readAssetFile(entry)).rejects.toThrow(
      'deploy: The asset /app.js changed on disk during the deploy',
    );
  });

  it('fails clearly when the file was removed since it was hashed', async () => {
    const entry = hashed('app.js', 'console.log(1);\n');
    rmSync(entry.filePath);

    await expect(readAssetFile(entry)).rejects.toThrow('The asset /app.js changed on disk');
  });
});
