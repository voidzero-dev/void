import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { watchSourceTree } from '../../src/project/source-tree.ts';
import {
  deriveFromSource,
  forgetWatchedSourceAnalyses,
  invalidateSourceAnalysis,
} from '../../src/shared/source-analysis-cache.ts';

describe('deriveFromSource', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'void-source-cache-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  /** Move the clock past the window in which a file's stat is not trusted. */
  function settle(): void {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
  }

  it('reuses a derived value until the file changes', async () => {
    const file = join(dir, 'page.ts');

    await writeFile(file, 'export const loader = 1;');
    settle();

    const derive = vi.fn((source: string) => source.length);

    expect(deriveFromSource(file, 'length', derive)).toBe(24);
    expect(deriveFromSource(file, 'length', derive)).toBe(24);
    expect(derive).toHaveBeenCalledTimes(1);

    await writeFile(file, 'export const action = 2;;');

    expect(deriveFromSource(file, 'length', derive)).toBe(25);
    expect(derive).toHaveBeenCalledTimes(2);
  });

  it('derives again from files that changed too recently to trust their stat', async () => {
    const file = join(dir, 'page.ts');

    await writeFile(file, 'one');

    const derive = vi.fn((source: string) => source);

    expect(deriveFromSource(file, 'source', derive)).toBe('one');
    expect(deriveFromSource(file, 'source', derive)).toBe('one');
    expect(derive).toHaveBeenCalledTimes(2);
  });

  it('keeps analyses of one file separate', async () => {
    const file = join(dir, 'page.ts');

    await writeFile(file, 'abc');
    settle();

    expect(deriveFromSource(file, 'upper', (source) => source.toUpperCase())).toBe('ABC');
    expect(deriveFromSource(file, 'length', (source) => source.length)).toBe(3);
    expect(deriveFromSource(file, 'upper', () => 'unused')).toBe('ABC');
  });

  it('derives again after a watcher invalidates the file', async () => {
    const file = join(dir, 'page.ts');

    await writeFile(file, 'abc');
    settle();

    const derive = vi.fn((source: string) => source);

    deriveFromSource(file, 'source', derive);
    invalidateSourceAnalysis(file);
    deriveFromSource(file, 'source', derive);

    expect(derive).toHaveBeenCalledTimes(2);
  });

  it('trusts a watched file until an event invalidates it, without its stat', async () => {
    const file = join(dir, 'page.ts');
    await writeFile(file, 'one');
    const release = watchSourceTree(dir);
    try {
      const derive = vi.fn((source: string) => source);
      // Written inside the racy window, which only stat-checked values wait out.
      expect(deriveFromSource(file, 'source', derive)).toBe('one');
      await writeFile(file, 'two');
      expect(deriveFromSource(file, 'source', derive)).toBe('one');
      expect(derive).toHaveBeenCalledTimes(1);

      invalidateSourceAnalysis(file);
      expect(deriveFromSource(file, 'source', derive)).toBe('two');
      forgetWatchedSourceAnalyses(dir);
      await writeFile(file, 'three');
      expect(deriveFromSource(file, 'source', derive)).toBe('three');
      expect(derive).toHaveBeenCalledTimes(3);
    } finally {
      release();
    }
  });

  it('keeps a value derived before watching only if the file has not changed since', async () => {
    const unchanged = join(dir, 'unchanged.ts');
    const edited = join(dir, 'edited.ts');
    await writeFile(unchanged, 'same');
    await writeFile(edited, 'before');
    settle();
    const derive = vi.fn((source: string) => source);
    deriveFromSource(unchanged, 'source', derive);
    deriveFromSource(edited, 'source', derive);
    await writeFile(edited, 'after');

    const release = watchSourceTree(dir);
    try {
      expect(deriveFromSource(unchanged, 'source', derive)).toBe('same');
      expect(deriveFromSource(edited, 'source', derive)).toBe('after');
      expect(derive).toHaveBeenCalledTimes(3);
    } finally {
      release();
    }
  });

  it('reports a missing file as a read error', () => {
    expect(() => deriveFromSource(join(dir, 'missing.ts'), 'source', (source) => source)).toThrow(
      /ENOENT/,
    );
  });
});
