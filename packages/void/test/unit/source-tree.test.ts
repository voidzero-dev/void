import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

  function write(path: string, source = ''): string {
    const file = join(root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, source);
    return file;
  }

  function watch(): void {
    releases.push(watchSourceTree(root));
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'void-source-tree-'));
    releases = [];
  });

  afterEach(() => {
    for (const release of releases) {
      release();
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('lists files recursively, sorted, without node_modules or .git', () => {
    write('pages/index.tsx');
    write('pages/blog/[slug].tsx');
    write('pages/node_modules/dep/index.js');
    write('pages/.git/HEAD');
    write('pages/.hidden.tsx');

    expect(listSourceFiles(join(root, 'pages'))).toEqual([
      '.hidden.tsx',
      'blog/[slug].tsx',
      'index.tsx',
    ]);
    expect(listDirectoryFiles(join(root, 'pages'))).toEqual(['.hidden.tsx', 'index.tsx']);
    expect(listSourceFiles(join(root, 'missing'))).toEqual([]);
  });

  it('reads the file system on every call while nothing watches it', () => {
    write('pages/index.tsx');
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
    write('pages/about.tsx');
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['about.tsx', 'index.tsx']);
  });

  it('serves a watched tree from memory and keeps it current from events', () => {
    write('pages/index.tsx');
    watch();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);

    // Only an event changes what a watched tree lists.
    const about = write('pages/about.tsx');
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
    expect(isSourceFile(about)).toBe(false);
    applySourceTreeEvent('add', about);
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['about.tsx', 'index.tsx']);
    expect(isSourceFile(about)).toBe(true);

    rmSync(about);
    applySourceTreeEvent('unlink', about);
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
  });

  it('adds and removes whole directories', () => {
    write('pages/index.tsx');
    watch();
    expect(isSourceDirectory(join(root, 'routes'))).toBe(false);
    expect(listSourceFiles(root)).toEqual(['pages/index.tsx']);

    const post = write('pages/blog/post.tsx');
    applySourceTreeEvent('addDir', join(root, 'pages/blog'));
    applySourceTreeEvent('add', post);
    const health = write('routes/api/health.ts');
    applySourceTreeEvent('addDir', join(root, 'routes'));
    applySourceTreeEvent('addDir', join(root, 'routes/api'));
    applySourceTreeEvent('add', health);
    expect(isSourceDirectory(join(root, 'routes'))).toBe(true);
    expect(listSourceFiles(root)).toEqual([
      'pages/blog/post.tsx',
      'pages/index.tsx',
      'routes/api/health.ts',
    ]);

    rmSync(join(root, 'pages/blog'), { recursive: true });
    applySourceTreeEvent('unlinkDir', join(root, 'pages/blog'));
    expect(listSourceFiles(root)).toEqual(['pages/index.tsx', 'routes/api/health.ts']);
    expect(listSourceFiles(join(root, 'pages/blog'))).toEqual([]);
  });

  it('follows directory links once, including a link added while watched', () => {
    write('pages/shared/card.tsx');
    symlinkSync(join(root, 'pages'), join(root, 'pages/shared/loop'), 'dir');
    const expected = ['shared/card.tsx', 'shared/loop/shared/card.tsx'];
    expect(listSourceFiles(join(root, 'pages'))).toEqual(expected);

    watch();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(expected);
    const again = join(root, 'pages/shared/again');
    symlinkSync(join(root, 'pages'), again, 'dir');
    applySourceTreeEvent('addDir', again);
    // Like a fresh read, the walk enters the linked directory once, through the first link by name.
    const relinked = ['shared/again/shared/card.tsx', 'shared/card.tsx'];
    expect(listSourceFiles(join(root, 'pages'))).toEqual(relinked);
    releases.pop()!();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(relinked);
  });

  it('skips a directory link whose target was deleted while watched', () => {
    write('pages/index.tsx');
    write('content/post.tsx');
    symlinkSync(join(root, 'content'), join(root, 'pages/docs'), 'dir');
    watch();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['docs/post.tsx', 'index.tsx']);

    // The watcher reports the target's removal, but nothing for the link.
    rmSync(join(root, 'content'), { recursive: true });
    applySourceTreeEvent('unlink', join(root, 'content/post.tsx'));
    applySourceTreeEvent('unlinkDir', join(root, 'content'));
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);

    write('content/post.tsx');
    applySourceTreeEvent('addDir', join(root, 'content'));
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['docs/post.tsx', 'index.tsx']);
  });

  it('reads the file system again once the last watcher releases the tree', () => {
    write('pages/index.tsx');
    const first = watchSourceTree(root);
    const second = watchSourceTree(root);
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
    write('pages/about.tsx');

    first();
    first();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['index.tsx']);
    second();
    expect(listSourceFiles(join(root, 'pages'))).toEqual(['about.tsx', 'index.tsx']);
  });
});
