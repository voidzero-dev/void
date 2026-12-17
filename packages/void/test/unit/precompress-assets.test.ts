import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
  it('writes separate Brotli and gzip variants that decode to each compressible file', async () => {
    const dir = tempDir();
    const output = tempDir();
    mkdirSync(join(dir, 'nested'));
    const script = `export const rows = ${JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ i })))};`;
    const style = '.card { color: red; }\n'.repeat(100);
    writeFileSync(join(dir, 'entry.js'), script);
    writeFileSync(join(dir, 'nested', 'style.css'), style);

    await precompressAssets(dir, output);

    for (const [file, source] of [
      ['entry.js', script],
      [join('nested', 'style.css'), style],
    ] as const) {
      expect(brotliDecompressSync(readFileSync(join(output, 'br/assets', file))).toString()).toBe(
        source,
      );
      expect(gunzipSync(readFileSync(join(output, 'gzip/assets', file))).toString()).toBe(source);
      expect(existsSync(join(dir, `${file}.gz`))).toBe(false);
    }
  });

  it('skips small, incompressible, and already encoded files', async () => {
    const dir = tempDir();
    const output = tempDir();
    writeFileSync(join(dir, 'small.js'), 'export {};');
    writeFileSync(join(dir, 'image.png'), new Uint8Array(4096));
    writeFileSync(join(dir, 'data.json.gz'), new Uint8Array(4096));

    await precompressAssets(dir, output);

    expect(existsSync(output)).toBe(false);
    expect(readFileSync(join(dir, 'data.json.gz')).byteLength).toBe(4096);
  });

  it('clears obsolete generated variants and keeps authored copies', async () => {
    const dir = tempDir();
    const output = tempDir();
    writeFileSync(join(dir, 'small.js'), 'export {};');
    // Random bytes do not compress, so neither encoding is smaller than the file.
    writeFileSync(join(dir, 'random.js'), randomBytes(4096));
    writeFileSync(join(dir, 'small.js.gz'), 'authored');
    mkdirSync(join(output, 'gzip/assets'), { recursive: true });
    writeFileSync(join(output, 'gzip/assets/removed.js'), 'stale');

    await precompressAssets(dir, output);

    expect(existsSync(output)).toBe(false);
    expect(readFileSync(join(dir, 'small.js.gz'), 'utf8')).toBe('authored');
  });

  // chmod cannot make a file unreadable on Windows or to root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stops compressing once a file fails, before it rejects',
    async () => {
      const dir = tempDir();
      const output = tempDir();
      // Root entries are listed before nested ones, so the unreadable file fails early.
      writeFileSync(join(dir, 'broken.js'), 'x'.repeat(4096));
      chmodSync(join(dir, 'broken.js'), 0o000);
      mkdirSync(join(dir, 'nested'));
      for (let i = 0; i < 100; i++) {
        writeFileSync(
          join(dir, 'nested', `${i}.js`),
          Array.from({ length: 1000 }, (_, row) => `export const v${row} = ${row * i};`).join('\n'),
        );
      }
      const written = () =>
        existsSync(output) ? readdirSync(output, { recursive: true }).length : 0;

      await expect(precompressAssets(dir, output)).rejects.toMatchObject({ code: 'EACCES' });
      const atRejection = written();
      await delay(1000);

      // Nothing keeps writing into the output after the build has moved on.
      expect(written()).toBe(atRejection);
    },
  );

  it('accepts a missing directory', async () => {
    await expect(precompressAssets(join(tempDir(), 'assets'), tempDir())).resolves.toBeUndefined();
  });
});
