import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import {
  collectMigrations,
  findLegacyMigrationLayout,
  listStrayMigrationFiles,
} from '../../src/migrations/collect.ts';

const TMP_DIR = packageFixturePath(import.meta.dirname, '.tmp-collect-test');

function setup(files: Record<string, string>) {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(TMP_DIR, name)), { recursive: true });
    writeFileSync(join(TMP_DIR, name), content);
  }
}

function cleanup() {
  rmSync(TMP_DIR, { recursive: true, force: true });
}

describe('collectMigrations', () => {
  it('returns empty array for missing directory', () => {
    const result = collectMigrations('/nonexistent/path');
    expect(result).toEqual([]);
  });

  it('collects the migration folders sorted by name, each named <folder>/migration.sql', () => {
    setup({
      '20260102000000_second/migration.sql': 'CREATE TABLE b;',
      '20260101000000_first/migration.sql': 'CREATE TABLE a;',
      '20260101000000_first/snapshot.json': '{}',
      '20260103000000_third/migration.sql': 'CREATE TABLE c;',
    });

    const result = collectMigrations(TMP_DIR);
    expect(result.map(({ name }) => name)).toEqual([
      '20260101000000_first/migration.sql',
      '20260102000000_second/migration.sql',
      '20260103000000_third/migration.sql',
    ]);
    expect(result[0].sql).toBe('CREATE TABLE a;');

    cleanup();
  });

  it('ignores other files, seed.sql and folders without migration.sql', () => {
    setup({
      '20260101000000_create/migration.sql': 'CREATE TABLE a;',
      'README.md': '# Migrations',
      'seed.sql': 'INSERT INTO a VALUES (1);',
      'notes/readme.txt': 'some notes',
    });

    const result = collectMigrations(TMP_DIR);
    expect(result.map(({ name }) => name)).toEqual(['20260101000000_create/migration.sql']);
    expect(listStrayMigrationFiles(TMP_DIR)).toEqual([]);

    cleanup();
  });

  it('refuses the drizzle-kit 0.x layout and points to void db upgrade', () => {
    setup({
      '001_create.sql': 'CREATE TABLE a;',
      'meta/_journal.json': '{}',
      'meta/0000_snapshot.json': '{}',
    });
    try {
      expect(findLegacyMigrationLayout(TMP_DIR)).toEqual({
        sqlFiles: ['001_create.sql'],
        journal: true,
        snapshots: ['0000_snapshot.json'],
      });
      expect(() => collectMigrations(TMP_DIR)).toThrow(
        'db: db/migrations/ uses the drizzle-kit 0.x migration layout (a flat file such as db/migrations/001_create.sql, db/migrations/meta/_journal.json). Run `void db upgrade` once',
      );
    } finally {
      cleanup();
    }
  });

  it('handles empty directory', () => {
    setup({});
    const result = collectMigrations(TMP_DIR);
    expect(result).toEqual([]);
    cleanup();
  });

  it('treats seed.sql alone as no legacy layout', () => {
    setup({ 'seed.sql': 'INSERT INTO a VALUES (1);' });
    expect(findLegacyMigrationLayout(TMP_DIR)).toBeUndefined();
    expect(collectMigrations(TMP_DIR)).toEqual([]);
    cleanup();
  });
});
