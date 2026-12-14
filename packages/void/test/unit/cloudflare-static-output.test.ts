import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { win32 } from 'pathslash';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { findCloudflareStaticOutputProblem } from '../../src/cli/deploy-cloudflare-static.ts';
import { isPathInside } from '../../src/path-inside.ts';

const roots: Array<string> = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'void-static-output-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function isCaseInsensitive(directory: string): boolean {
  const probe = mkdtempSync(join(directory, 'void-case-probe-'));
  try {
    return existsSync(join(directory, basename(probe).toUpperCase()));
  } finally {
    rmSync(probe, { recursive: true });
  }
}

describe('isPathInside', () => {
  it.each([
    ['C:/site', 'C:/site', true],
    ['C:/site', 'C:/site/public', true],
    ['C:/site', 'c:/SITE/public', true],
    ['C:/site/public', 'C:/site', false],
    ['C:/site', 'C:/site-public', false],
    ['C:/proj/.void/deploy', 'D:/site', false],
    ['D:/site', 'C:/proj/.void/deploy', false],
  ])('treats Windows path %s as containing %s: %s', (directory, path, expected) => {
    expect(isPathInside(directory, path, win32)).toBe(expected);
  });
});

describe('findCloudflareStaticOutputProblem', () => {
  it.each([
    '.void/deploy/cloudflare/assets',
    '.void/deploy/cloudflare/assets/public',
    '.void/deploy/cloudflare-preview/assets',
    '.void/deploy/cloudflare/other',
    '.void/deploy',
    '.void',
  ])('refuses output at %s', (outputPath) => {
    const root = makeRoot();
    const outputDir = join(root, outputPath);
    mkdirSync(outputDir, { recursive: true });

    expect(findCloudflareStaticOutputProblem(root, outputDir)).toMatch(
      /overlaps the staging directory/,
    );
  });

  it('refuses output under .void/deploy that the build has not written yet', () => {
    const root = makeRoot();

    expect(
      findCloudflareStaticOutputProblem(root, join(root, '.void/deploy/cloudflare/assets/dist')),
    ).toMatch(/overlaps the staging directory/);
  });

  it('refuses the project root with a hint to move the site into a folder', () => {
    const root = makeRoot();
    writeFileSync(join(root, 'index.html'), '<h1>Home</h1>');

    expect(findCloudflareStaticOutputProblem(root, root)).toMatch(
      /is the project root .*void deploy --dir public/s,
    );
  });

  it('refuses output that contains the project', () => {
    const parent = makeRoot();
    const root = join(parent, 'site');
    mkdirSync(root);

    expect(findCloudflareStaticOutputProblem(root, parent)).toMatch(
      /overlaps the staging directory/,
    );
  });

  it('refuses output that reaches the staging directory through a symlink', () => {
    const root = makeRoot();
    const target = join(root, '.void/deploy/cloudflare/assets/public');
    mkdirSync(target, { recursive: true });
    const outputDir = join(root, 'public');
    symlinkSync(target, outputDir, 'junction');

    expect(findCloudflareStaticOutputProblem(root, outputDir)).toMatch(
      /overlaps the staging directory/,
    );
  });

  it('refuses the project root reached through a symlinked alias', () => {
    const root = makeRoot();
    const alias = join(makeRoot(), 'alias');
    symlinkSync(root, alias, 'junction');

    expect(findCloudflareStaticOutputProblem(root, alias)).toMatch(/is the project root/);
    expect(findCloudflareStaticOutputProblem(alias, root)).toMatch(/is the project root/);
  });

  // macOS and Windows temp folders are usually case-insensitive; Linux CI's aren't, and there
  // `.VOID` and `.void` are different folders that can't overlap.
  it.skipIf(!isCaseInsensitive(tmpdir()))(
    'refuses output inside a differently cased staging directory',
    () => {
      const root = makeRoot();
      const outputDir = join(root, '.void/Deploy/cloudflare/assets/public');
      mkdirSync(outputDir, { recursive: true });

      expect(
        findCloudflareStaticOutputProblem(
          root,
          join(root, '.VOID/deploy/cloudflare/assets/public'),
        ),
      ).toMatch(/overlaps the staging directory/);
    },
  );

  it.each(['dist', 'public', '.void-old', 'site/.void'])('allows output at %s', (outputPath) => {
    const root = makeRoot();
    mkdirSync(join(root, '.void/deploy/cloudflare/assets'), { recursive: true });

    expect(findCloudflareStaticOutputProblem(root, join(root, outputPath))).toBeNull();
  });
});
