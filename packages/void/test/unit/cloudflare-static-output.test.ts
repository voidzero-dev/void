import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { win32 } from 'pathslash';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { findCloudflareStaticOutputProblem } from '../../src/cli/deploy-cloudflare-static.ts';
import { isPathInside } from '../../src/path-inside.ts';

const roots: Array<string> = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-static-output-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

async function isCaseInsensitive(directory: string): Promise<boolean> {
  const probe = await mkdtemp(join(directory, 'void-case-probe-'));
  try {
    return await pathExists(join(directory, basename(probe).toUpperCase()));
  } finally {
    await rm(probe, { recursive: true });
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

describe('findCloudflareStaticOutputProblem', async () => {
  it.each([
    '.void/deploy/cloudflare/assets',
    '.void/deploy/cloudflare/assets/public',
    '.void/deploy/cloudflare-preview/assets',
    '.void/deploy/cloudflare/other',
    '.void/deploy',
    '.void',
  ])('refuses output at %s', async (outputPath) => {
    const root = await makeRoot();
    const outputDir = join(root, outputPath);
    await mkdir(outputDir, { recursive: true });

    expect(findCloudflareStaticOutputProblem(root, outputDir)).toMatch(
      /overlaps the staging directory/,
    );
  });

  it('refuses output under .void/deploy that the build has not written yet', async () => {
    const root = await makeRoot();

    expect(
      findCloudflareStaticOutputProblem(root, join(root, '.void/deploy/cloudflare/assets/dist')),
    ).toMatch(/overlaps the staging directory/);
  });

  it('refuses the project root with a hint to move the site into a folder', async () => {
    const root = await makeRoot();
    await writeFile(join(root, 'index.html'), '<h1>Home</h1>');

    expect(findCloudflareStaticOutputProblem(root, root)).toMatch(
      /is the project root .*void deploy --dir public/s,
    );
  });

  it('refuses output that contains the project', async () => {
    const parent = await makeRoot();
    const root = join(parent, 'site');
    await mkdir(root);

    expect(findCloudflareStaticOutputProblem(root, parent)).toMatch(
      /overlaps the staging directory/,
    );
  });

  it('refuses output that reaches the staging directory through a symlink', async () => {
    const root = await makeRoot();
    const target = join(root, '.void/deploy/cloudflare/assets/public');
    await mkdir(target, { recursive: true });
    const outputDir = join(root, 'public');
    await symlink(target, outputDir, 'junction');

    expect(findCloudflareStaticOutputProblem(root, outputDir)).toMatch(
      /overlaps the staging directory/,
    );
  });

  it('refuses the project root reached through a symlinked alias', async () => {
    const root = await makeRoot();
    const alias = join(await makeRoot(), 'alias');
    await symlink(root, alias, 'junction');

    expect(findCloudflareStaticOutputProblem(root, alias)).toMatch(/is the project root/);
    expect(findCloudflareStaticOutputProblem(alias, root)).toMatch(/is the project root/);
  });

  // macOS and Windows temp folders are usually case-insensitive; Linux CI's aren't, and there
  // `.VOID` and `.void` are different folders that can't overlap.
  it.skipIf(!(await isCaseInsensitive(tmpdir())))(
    'refuses output inside a differently cased staging directory',
    async () => {
      const root = await makeRoot();
      const outputDir = join(root, '.void/Deploy/cloudflare/assets/public');
      await mkdir(outputDir, { recursive: true });

      expect(
        findCloudflareStaticOutputProblem(
          root,
          join(root, '.VOID/deploy/cloudflare/assets/public'),
        ),
      ).toMatch(/overlaps the staging directory/);
    },
  );

  it.each(['dist', 'public', '.void-old', 'site/.void'])(
    'allows output at %s',
    async (outputPath) => {
      const root = await makeRoot();
      await mkdir(join(root, '.void/deploy/cloudflare/assets'), { recursive: true });

      expect(findCloudflareStaticOutputProblem(root, join(root, outputPath))).toBeNull();
    },
  );
});
