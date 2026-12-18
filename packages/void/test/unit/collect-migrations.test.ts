import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { describe, it, expect } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { assertFlatMigrationLayout, collectMigrations } from '../../src/migrations/collect.ts';

const TMP_DIR = await packageFixturePath(import.meta.dirname, '.tmp-collect-test');

async function setup(files: Record<string, string>) {
  await rm(TMP_DIR, { recursive: true, force: true });
  await mkdir(TMP_DIR, { recursive: true });
  await Promise.all(
    Object.entries(files).map(async ([name, content]) => {
      await writeFile(join(TMP_DIR, name), content);
    }),
  );
}

async function cleanup() {
  await rm(TMP_DIR, { recursive: true, force: true });
}

describe('collectMigrations', () => {
  it('returns empty array for missing directory', () => {
    const result = collectMigrations('/nonexistent/path');
    expect(result).toEqual([]);
  });

  it('collects and sorts .sql files', async () => {
    await setup({
      '002_second.sql': 'CREATE TABLE b;',
      '001_first.sql': 'CREATE TABLE a;',
      '003_third.sql': 'CREATE TABLE c;',
    });

    const result = collectMigrations(TMP_DIR);
    expect(result).toHaveLength(3);
    expect(result[0].name).toBe('001_first.sql');
    expect(result[1].name).toBe('002_second.sql');
    expect(result[2].name).toBe('003_third.sql');
    expect(result[0].sql).toBe('CREATE TABLE a;');

    await cleanup();
  });

  it('ignores non-.sql files and unrelated subdirectories', async () => {
    await setup({
      '001_create.sql': 'CREATE TABLE a;',
      'README.md': '# Migrations',
      'notes.txt': 'some notes',
    });
    await mkdir(join(TMP_DIR, 'meta'));
    await writeFile(join(TMP_DIR, 'meta', '_journal.json'), '{}');

    const result = collectMigrations(TMP_DIR);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('001_create.sql');

    await cleanup();
  });

  it('checks for nested folders separately from collecting flat migrations', async () => {
    await setup({ '001_create.sql': 'CREATE TABLE a;' });
    try {
      const folder = join(TMP_DIR, '20261127010000_nested');
      await mkdir(folder);
      await writeFile(join(folder, 'migration.sql'), 'CREATE TABLE b;');

      expect(collectMigrations(TMP_DIR).map(({ name }) => name)).toEqual(['001_create.sql']);
      expect(() => assertFlatMigrationLayout(TMP_DIR)).toThrow(
        "Unsupported nested migration folder '" + toSlash(folder) + "'",
      );
    } finally {
      await cleanup();
    }
  });

  it('handles empty directory', async () => {
    await setup({});
    const result = collectMigrations(TMP_DIR);
    expect(result).toEqual([]);
    await cleanup();
  });

  it('excludes seed.sql', async () => {
    await setup({
      '001_create.sql': 'CREATE TABLE a;',
      'seed.sql': 'INSERT INTO a VALUES (1);',
    });

    const result = collectMigrations(TMP_DIR);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('001_create.sql');

    await cleanup();
  });
});
