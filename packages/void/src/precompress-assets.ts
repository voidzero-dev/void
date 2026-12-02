import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { extname, join } from 'pathslash';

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

const ENCODINGS: Array<{ suffix: string; encode: (source: Buffer) => Promise<Buffer> }> = [
  {
    suffix: '.br',
    encode: (source) =>
      brotli(source, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 10,
          [constants.BROTLI_PARAM_SIZE_HINT]: source.byteLength,
        },
      }),
  },
  { suffix: '.gz', encode: (source) => gzipAsync(source, { level: constants.Z_BEST_COMPRESSION }) },
];

/**
 * Writes Brotli (`.br`) and gzip (`.gz`) siblings for the compressible files under `dir`,
 * for `serveStatic({ precompressed: true })` to send to clients that accept them.
 * Brotli quality 10 is within about 2% of quality 11's size in roughly a third of the time.
 */
export async function precompressAssets(dir: string): Promise<void> {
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
        await precompressFile(file);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(files.length, availableParallelism()) }, work));
}

/**
 * Whether `path` (`/assets/…`, relative to the client directory) is a sibling that
 * `precompressAssets` writes for another of `paths`. A host that compresses responses
 * itself never serves these.
 */
export function isPrecompressedSibling(path: string, paths: ReadonlySet<string>): boolean {
  const encoding = ENCODINGS.find(({ suffix }) => path.endsWith(suffix));
  if (!encoding) {
    return false;
  }
  const source = path.slice(0, -encoding.suffix.length);
  return (
    source.startsWith('/assets/') &&
    COMPRESSIBLE_EXTENSIONS.has(extname(source)) &&
    paths.has(source)
  );
}

async function precompressFile(file: string): Promise<void> {
  const source = await readFile(file);
  await Promise.all(
    ENCODINGS.map(async ({ suffix, encode }) => {
      const encoded = source.byteLength >= MIN_SIZE ? await encode(source) : undefined;
      // A sibling left by an earlier build would be served in place of this file.
      await (encoded && encoded.byteLength < source.byteLength
        ? writeFile(file + suffix, encoded)
        : rm(file + suffix, { force: true }));
    }),
  );
}
