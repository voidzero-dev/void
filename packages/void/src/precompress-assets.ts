import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { dirname, extname, join, relative } from 'pathslash';

export const PRECOMPRESSED_ASSET_DIR = '.void-precompressed';

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const COMPRESSIBLE_EXTENSIONS = new Set([
  '.css',
  '.html',
  '.js',
  '.json',
  '.mjs',
  '.svg',
  '.txt',
  '.wasm',
  '.xml',
]);

// Below this size the encoded body saves less than the extra response headers cost.
const MIN_SIZE = 1024;

const ENCODINGS: Array<{ name: string; encode: (source: Buffer) => Promise<Buffer> }> = [
  {
    name: 'br',
    encode: (source) =>
      brotli(source, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 10,
          [constants.BROTLI_PARAM_SIZE_HINT]: source.byteLength,
        },
      }),
  },
  { name: 'gzip', encode: (source) => gzipAsync(source, { level: constants.Z_BEST_COMPRESSION }) },
];

/**
 * Keeps generated variants in the server output. The originals and the platform's
 * deployable client assets stay untouched, including any authored .br and .gz files.
 */
export async function precompressAssets(dir: string, output: string): Promise<void> {
  await rm(output, { recursive: true, force: true });
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  const files = entries
    .filter((entry) => entry.isFile() && COMPRESSIBLE_EXTENSIONS.has(extname(entry.name)))
    .map((entry) => join(entry.parentPath, entry.name));
  let next = 0;
  const work = async () => {
    while (next < files.length) {
      const file = files[next++];
      if (file !== undefined) {
        await precompressFile(file, output, relative(dir, file));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(files.length, availableParallelism()) }, work));
}

async function precompressFile(file: string, output: string, assetPath: string): Promise<void> {
  const source = await readFile(file);
  if (source.byteLength < MIN_SIZE) {
    return;
  }
  await Promise.all(
    ENCODINGS.map(async ({ name, encode }) => {
      const encoded = await encode(source);
      if (encoded.byteLength < source.byteLength) {
        const target = join(output, name, 'assets', assetPath);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, encoded);
      }
    }),
  );
}
