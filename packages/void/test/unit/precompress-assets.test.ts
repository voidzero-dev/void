import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { precompressAssets } from '../../src/precompress-assets.ts';

const tempDirs: Array<string> = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'void-precompress-'));
  tempDirs.push(dir);
  return dir;
}

describe('precompressAssets', () => {
  it('writes Brotli and gzip siblings that decode to each compressible file', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'nested'));
    const script = `export const rows = ${JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ i })))};`;
    const style = '.card { color: red; }\n'.repeat(100);
    writeFileSync(join(dir, 'entry.js'), script);
    writeFileSync(join(dir, 'nested', 'style.css'), style);

    await precompressAssets(dir);

    for (const [file, source] of [
      ['entry.js', script],
      [join('nested', 'style.css'), style],
    ] as const) {
      expect(brotliDecompressSync(readFileSync(join(dir, `${file}.br`))).toString()).toBe(source);
      expect(gunzipSync(readFileSync(join(dir, `${file}.gz`))).toString()).toBe(source);
    }
  });

  it('skips small, incompressible, and already encoded files', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'small.js'), 'export {};');
    writeFileSync(join(dir, 'image.png'), new Uint8Array(4096));
    writeFileSync(join(dir, 'data.json.gz'), new Uint8Array(4096));

    await precompressAssets(dir);

    for (const file of ['small.js', 'image.png', 'data.json.gz']) {
      expect(existsSync(join(dir, `${file}.br`)), file).toBe(false);
      expect(existsSync(join(dir, `${file}.gz`)), file).toBe(false);
    }
  });

  it('removes siblings left by an earlier build when a file no longer gets them', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'small.js'), 'export {};');
    // Random bytes do not compress, so neither encoding is smaller than the file.
    writeFileSync(join(dir, 'random.js'), randomBytes(4096));
    for (const file of ['small.js', 'random.js']) {
      writeFileSync(join(dir, `${file}.br`), 'stale');
      writeFileSync(join(dir, `${file}.gz`), 'stale');
    }

    await precompressAssets(dir);

    for (const file of ['small.js', 'random.js']) {
      expect(existsSync(join(dir, `${file}.br`)), file).toBe(false);
      expect(existsSync(join(dir, `${file}.gz`)), file).toBe(false);
    }
  });

  it('accepts a missing directory', async () => {
    await expect(precompressAssets(join(tempDir(), 'assets'))).resolves.toBeUndefined();
  });
});
