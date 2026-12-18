import { readdirSync } from 'node:fs';
import { join, relative, toSlash } from 'pathslash';
import { cloudflareAssetIgnore } from './cloudflare-asset-ignore.ts';

/** The files that the native Cloudflare asset upload will read. */
export function* workerAssetFiles(directory: string): Generator<string> {
  const ignored = cloudflareAssetIgnore(directory);
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) {
      continue;
    }
    if (!entry.isFile()) {
      throw new Error('The Cloudflare asset output contains an unsupported entry.');
    }
    const path = join(entry.parentPath, entry.name);
    if (!ignored.ignores(toSlash(relative(directory, path)))) {
      yield path;
    }
  }
}
