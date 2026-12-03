import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  ASSETS_MODULE_FILE,
  ASSETS_MODULE_PLACEHOLDER,
  collectImageFacts,
  writeAssetsModule,
} from '../../src/assets-module.ts';

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function output(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'void-assets-module-'));
  directories.push(directory);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), content);
  }
  return directory;
}

const digest = (content: string): string =>
  createHash('sha256').update(content).digest('hex').slice(0, 32);

const manifest = JSON.stringify({
  'src/hero.png': { file: 'assets/hero-abc.png', immutableFiles: ['assets/hero-abc.png'] },
  'src/main.ts': { file: 'assets/main-abc.js', immutableFiles: ['assets/main-abc.js'] },
  'src/plain.png': { file: 'assets/plain.png' },
});

describe('collectImageFacts', () => {
  it('lists fingerprinted images and digests every other image of the client output', () => {
    const client = output({
      '.vite/manifest.json': manifest,
      'assets/hero-abc.png': 'hero',
      'assets/main-abc.js': 'js',
      'assets/plain.png': 'plain',
      'logo.png': 'logo',
      'icons/Star.SVG': 'star',
      'og/post.png': 'prerendered',
      'robots.txt': 'robots',
      'index.html': '<!doctype html>',
    });
    expect(collectImageFacts(client)).toEqual({
      immutableFiles: ['assets/hero-abc.png'],
      digests: {
        '/assets/plain.png': digest('plain'),
        '/icons/Star.SVG': digest('star'),
        '/logo.png': digest('logo'),
        '/og/post.png': digest('prerendered'),
      },
    });
    writeFileSync(join(client, 'logo.png'), 'replaced');
    expect(collectImageFacts(client).digests['/logo.png']).toBe(digest('replaced'));
  });

  it('proves nothing immutable without a manifest', () => {
    expect(collectImageFacts(output({ 'assets/hero-abc.png': 'hero' }))).toEqual({
      immutableFiles: [],
      digests: { '/assets/hero-abc.png': digest('hero') },
    });
    expect(collectImageFacts(join(tmpdir(), 'void-assets-module-missing'))).toEqual({
      immutableFiles: [],
      digests: {},
    });
  });
});

describe('writeAssetsModule', () => {
  it('fills in the module a Worker emitted and leaves other Workers alone', async () => {
    const client = output({ '.vite/manifest.json': manifest, 'logo.png': 'logo' });
    const bundle = output({ [ASSETS_MODULE_FILE]: ASSETS_MODULE_PLACEHOLDER });
    writeAssetsModule(bundle, client);
    const module = (await import(join(bundle, ASSETS_MODULE_FILE))) as { default: unknown };
    expect(module.default).toEqual({
      images: {
        immutableFiles: ['assets/hero-abc.png'],
        digests: { '/logo.png': digest('logo') },
      },
    });

    // A Worker without assets still gets an explicit, empty answer.
    const assetless = output({ [ASSETS_MODULE_FILE]: ASSETS_MODULE_PLACEHOLDER });
    writeAssetsModule(assetless, undefined);
    expect(readFileSync(join(assetless, ASSETS_MODULE_FILE), 'utf8')).toBe(
      'export default {"images":{"immutableFiles":[],"digests":{}}};\n',
    );

    const plain = output({ 'index.js': '' });
    writeAssetsModule(plain, client);
    expect(() => readFileSync(join(plain, ASSETS_MODULE_FILE))).toThrow();
  });
});
