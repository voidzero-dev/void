import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'pathslash';
import { isClientManifest } from './shared/client-manifest.ts';

/**
 * Worker module holding facts about the client output the Worker deploys
 * with. The Worker build emits it empty beside the entry, since it runs
 * before the client build, and `writeAssetsModule` fills it in once the
 * client output is complete.
 */
export const ASSETS_MODULE_FILE = '__void_assets.mjs';
export const ASSETS_MODULE_PLACEHOLDER = 'export default {};\n';

/** What the image optimizer needs to know about the files it serves from the client output. */
export type ImageAssetFacts = {
  /** Fingerprinted image files (no leading `/`), served with the immutable policy. */
  immutableFiles: Array<string>;
  /**
   * Content digests of the other image files, keyed by URL path (`/logo.png`).
   * The optimizer keys its cache by them, so a cached image outlives
   * deployments until its file changes.
   */
  digests: Record<string, string>;
};

/** The default export of the assets module. Empty until the build fills it in. */
export type ClientAssetFacts = {
  images?: ImageAssetFacts;
};

/** Extensions of the image types the optimizer serves. */
const IMAGE_FILE = /\.(?:apng|avif|bmp|gif|heic|icns|ico|jp2|jpe?g|jxl|png|svg|tiff?|webp)$/i;

const byName = ([a]: [string, string], [b]: [string, string]): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** Reads the image facts from a complete client output directory. */
export function collectImageFacts(clientDir: string): ImageAssetFacts {
  const immutable = new Set<string>();
  const manifestPath = join(clientDir, '.vite/manifest.json');
  if (existsSync(manifestPath)) {
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (isClientManifest(manifest)) {
      for (const entry of Object.values(manifest)) {
        for (const file of entry.immutableFiles ?? []) {
          if (IMAGE_FILE.test(file)) {
            immutable.add(file);
          }
        }
      }
    }
  }
  const digests: Array<[string, string]> = [];
  if (existsSync(clientDir)) {
    for (const entry of readdirSync(clientDir, { recursive: true, withFileTypes: true })) {
      if (!IMAGE_FILE.test(entry.name) || entry.isDirectory()) {
        continue;
      }
      const file = join(entry.parentPath, entry.name);
      const path = relative(clientDir, file);
      // A fingerprinted file's URL already names its content.
      if (immutable.has(path)) {
        continue;
      }
      try {
        const digest = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 32);
        digests.push(['/' + path, digest]);
      } catch {
        // Unreadable here (a dangling link): the optimizer keys it by URL.
      }
    }
  }
  return {
    immutableFiles: [...immutable].sort(),
    digests: Object.fromEntries(digests.sort(byName)),
  };
}

/**
 * Fills in the assets module of a built Worker from its client output. Does
 * nothing for a Worker that did not emit the module.
 */
export function writeAssetsModule(bundleDir: string, clientDir: string | undefined): void {
  const file = join(bundleDir, ASSETS_MODULE_FILE);
  if (!existsSync(file)) {
    return;
  }
  const facts: ClientAssetFacts = {
    images: clientDir ? collectImageFacts(clientDir) : { immutableFiles: [], digests: {} },
  };
  writeFileSync(file, `export default ${JSON.stringify(facts)};\n`);
}
