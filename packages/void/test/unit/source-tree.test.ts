import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import {
  applySourceTreeEvent,
  isSourceDirectory,
  isSourceFile,
  listDirectoryFiles,
  listSourceFiles,
  watchSourceTree,
} from '../../src/project/source-tree.ts';

describe('source tree', () => {
  let root: string;
  let releases: Array<() => void>;

  async function write(path: string, source = ''): Promise<string> {
    const file = join(root, path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, source);
    return file;
  }

  function watch(): void {
    releases.push(watchSourceTree(root));
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'void-source-tree-'));
    releases = [];
  });

  afterEach(async () => {
    for (const release of releases) {
      release();
    }
    await rm(root, { recursive: true, force: true });
  });

  it('lists files recursively, sorted, without node_modules or .git', async () => {
    await write('pages/index.tsx');
    await write('pages/blog/[slug].tsx');
    await write('pages/node_modules/dep/index.js');
    await write('pages/.git/HEAD');
    await write('pages/.hidden.tsx');

    expect(listSourceFiles(join(root, 'pages'))).toEqual([
      '.hidden.tsx',
      'blog/[slug].tsx',
      'index.tsx',
    ]);
    expect(listDirectoryFiles(join(root, 'pages'))).toEqual(['.hidden.tsx', 'index.tsx']);
    expect(listSourceFiles(join(root, 'missing'))).toEqual([]);
  });

  it('reads the file system on every call while nothing watches it', async () => {
    await write('pages/index.tsx');
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
    await write('pages/about.tsx');
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['about.tsx', 'index.tsx']);
  });

  it('serves a watched tree from memory and keeps it current from events', async () => {
    await write('pages/index.tsx');
    watch();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);

    // Only an event changes what a watched tree lists.
    const about = await write('pages/about.tsx');
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
    expect(isSourceFile(about)).toBe(false);
    applySourceTreeEvent('add', about);
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['about.tsx', 'index.tsx']);
    expect(isSourceFile(about)).toBe(true);

    await rm(about);
    applySourceTreeEvent('unlink', about);
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
  });

  it('adds and removes whole directories', async () => {
    await write('pages/index.tsx');
    watch();
    expect(isSourceDirectory(join(root, 'routes'))).toBe(false);
    expect(listSourceFiles(root)).toEqual(['pages/index.tsx']);

    const post = await write('pages/blog/post.tsx');
    applySourceTreeEvent('addDir', join(root, 'pages/blog'));
    applySourceTreeEvent('add', post);
    const health = await write('routes/api/health.ts');
    applySourceTreeEvent('addDir', join(root, 'routes'));
    applySourceTreeEvent('addDir', join(root, 'routes/api'));
    applySourceTreeEvent('add', health);
    expect(isSourceDirectory(join(root, 'routes'))).toBe(true);
    expect(listSourceFiles(root)).toEqual([
      'pages/blog/post.tsx',
      'pages/index.tsx',
      'routes/api/health.ts',
    ]);

    await rm(join(root, 'pages/blog'), { recursive: true });
    applySourceTreeEvent('unlinkDir', join(root, 'pages/blog'));
    expect(listSourceFiles(root)).toEqual(['pages/index.tsx', 'routes/api/health.ts']);
    expect(listSourceFiles(join(root, 'pages/blog'))).toEqual([]);
  });

  it('follows directory links once, including a link added while watched', async () => {
    await write('pages/shared/card.tsx');
    await symlink(join(root, 'pages'), join(root, 'pages/shared/loop'), 'dir');
    const expected = ['shared/card.tsx', 'shared/loop/shared/card.tsx'];
    expect(listSourceFiles(join(root, 'pages'))).toEqual(expected);

    watch();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(expected);
    const again = join(root, 'pages/shared/again');
    await symlink(join(root, 'pages'), again, 'dir');
    applySourceTreeEvent('addDir', again);
    // Like a fresh read, the walk enters the linked directory once, through the first link by name.
    const relinked = ['shared/again/shared/card.tsx', 'shared/card.tsx'];
    expect(listSourceFiles(join(root, 'pages'))).toEqual(relinked);
    releases.pop()!();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(relinked);
  });

  it('skips a directory link whose target was deleted while watched', async () => {
    await write('pages/index.tsx');
    await write('content/post.tsx');
    await symlink(join(root, 'content'), join(root, 'pages/docs'), 'dir');
    watch();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['docs/post.tsx', 'index.tsx']);

    // The watcher reports the target's removal, but nothing for the link.
    await rm(join(root, 'content'), { recursive: true });
    applySourceTreeEvent('unlink', join(root, 'content/post.tsx'));
    applySourceTreeEvent('unlinkDir', join(root, 'content'));
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);

    await write('content/post.tsx');
    applySourceTreeEvent('addDir', join(root, 'content'));
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['docs/post.tsx', 'index.tsx']);
  });

  it('lists an entry it cannot read only for a caller that asks for it', async () => {
    await write('migrations/0002.sql');
    await symlink(join(root, 'missing.sql'), join(root, 'migrations/0001.sql'));

    expect(listDirectoryFiles(join(root, 'migrations'))).toEqual(['0002.sql']);
    expect(listSourceFiles(root)).toEqual(['migrations/0002.sql']);
    expect(listDirectoryFiles(join(root, 'migrations'), { includeUnreadable: true })).toEqual([
      '0001.sql',
      '0002.sql',
    ]);
  });

  it('reads the file system again once the last watcher releases the tree', async () => {
    await write('pages/index.tsx');
    const first = watchSourceTree(root);
    const second = watchSourceTree(root);
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
    await write('pages/about.tsx');

    first();
    first();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
    second();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['about.tsx', 'index.tsx']);
  });
});
