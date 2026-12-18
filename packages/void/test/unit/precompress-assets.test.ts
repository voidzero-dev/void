import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { precompressAssets } from '../../src/precompress-assets.ts';

const tempDirs: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'void-precompress-'));
  tempDirs.push(dir);
  return dir;
}

describe('precompressAssets', () => {
  it('writes separate Brotli and gzip variants that decode to each compressible file', async () => {
    const dir = await tempDir();
    const output = await tempDir();
    await mkdir(join(dir, 'nested'));
    const script = `export const rows = ${JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ i })))};`;
    const style = '.card { color: red; }\n'.repeat(100);
    await writeFile(join(dir, 'entry.js'), script);
    await writeFile(join(dir, 'nested', 'style.css'), style);

    await precompressAssets(dir, output);

    await Promise.all(
      (
        [
          ['entry.js', script],
          [join('nested', 'style.css'), style],
        ] as const
      ).map(async ([file, source]) => {
        expect(
          brotliDecompressSync(await readFile(join(output, 'br/assets', file))).toString(),
        ).toBe(source);
        expect(gunzipSync(await readFile(join(output, 'gzip/assets', file))).toString()).toBe(
          source,
        );
        expect(await pathExists(join(dir, `${file}.gz`))).toBe(false);
      }),
    );
  });

  it('skips small, incompressible, and already encoded files', async () => {
    const dir = await tempDir();
    const output = await tempDir();
    await writeFile(join(dir, 'small.js'), 'export {};');
    await writeFile(join(dir, 'image.png'), new Uint8Array(4096));
    await writeFile(join(dir, 'data.json.gz'), new Uint8Array(4096));

    await precompressAssets(dir, output);

    expect(await pathExists(output)).toBe(false);
    expect((await readFile(join(dir, 'data.json.gz'))).byteLength).toBe(4096);
  });

  it('clears obsolete generated variants and keeps authored copies', async () => {
    const dir = await tempDir();
    const output = await tempDir();
    await writeFile(join(dir, 'small.js'), 'export {};');
    // Random bytes do not compress, so neither encoding is smaller than the file.
    await writeFile(join(dir, 'random.js'), randomBytes(4096));
    await writeFile(join(dir, 'small.js.gz'), 'authored');
    await mkdir(join(output, 'gzip/assets'), { recursive: true });
    await writeFile(join(output, 'gzip/assets/removed.js'), 'stale');

    await precompressAssets(dir, output);

    expect(await pathExists(output)).toBe(false);
    expect(await readFile(join(dir, 'small.js.gz'), 'utf8')).toBe('authored');
  });

  // chmod cannot make a file unreadable on Windows or to root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stops compressing once a file fails, before it rejects',
    async () => {
      const dir = await tempDir();
      const output = await tempDir();
      // Root entries are listed before nested ones, so the unreadable file fails early.
      await writeFile(join(dir, 'broken.js'), 'x'.repeat(4096));
      await chmod(join(dir, 'broken.js'), 0o000);
      await mkdir(join(dir, 'nested'));
      for (let i = 0; i < 100; i++) {
        await writeFile(
          join(dir, 'nested', `${i}.js`),
          Array.from({ length: 1000 }, (_, row) => `export const v${row} = ${row * i};`).join('\n'),
        );
      }
      const written = async () =>
        (await pathExists(output)) ? (await readdir(output, { recursive: true })).length : 0;

      await expect(precompressAssets(dir, output)).rejects.toMatchObject({ code: 'EACCES' });
      const atRejection = await written();
      await delay(1000);

      // Nothing keeps writing into the output after the build has moved on.
      expect(await written()).toBe(atRejection);
    },
  );

  it('accepts a missing directory', async () => {
    await expect(
      precompressAssets(join(await tempDir(), 'assets'), await tempDir()),
    ).resolves.toBeUndefined();
  });
});
