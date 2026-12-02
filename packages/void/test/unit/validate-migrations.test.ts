import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect } from 'vite-plus/test';
import { classifyMigration } from '../../src/migrations/plan.ts';
import {
  assertMigrationLayout,
  isDestructive,
  validateMigrations,
} from '../../src/migrations/validate.ts';

describe('isDestructive', () => {
  it('detects DROP TABLE', () => {
    expect(isDestructive('DROP TABLE users;')).toBe(true);
  });

  it('detects DROP TABLE case-insensitive', () => {
    expect(isDestructive('drop table users;')).toBe(true);
    expect(isDestructive('Drop Table users;')).toBe(true);
  });

  it('detects DROP COLUMN', () => {
    expect(isDestructive('ALTER TABLE users DROP COLUMN email;')).toBe(true);
  });

  it('detects ALTER TABLE ... RENAME', () => {
    expect(isDestructive('ALTER TABLE users RENAME TO people;')).toBe(true);
  });

  it('returns false for safe SQL', () => {
    expect(isDestructive('CREATE TABLE users (id TEXT PRIMARY KEY);')).toBe(false);
  });

  it.each(['NULL', 'DEFAULT'])('allows foreign-key SET %s actions in table DDL', (action) => {
    const reference = `REFERENCES users(id) ON UPDATE NO ACTION ON DELETE SET ${action}`;
    expect(isDestructive(`CREATE TABLE posts (userId TEXT ${reference});`)).toBe(false);
    expect(isDestructive(`CREATE TEMP TABLE posts (userId TEXT ${reference});`)).toBe(false);
    expect(isDestructive(`ALTER TABLE posts ADD COLUMN userId TEXT ${reference};`)).toBe(false);
    expect(
      isDestructive(`CREATE TABLE posts (userId TEXT ${reference}); UPDATE users SET name = NULL;`),
    ).toBe(true);
  });

  it('still detects writes in trigger bodies', () => {
    expect(
      isDestructive(
        'CREATE TRIGGER clear_names AFTER INSERT ON posts BEGIN UPDATE users SET name = NULL; END;',
      ),
    ).toBe(true);
  });

  it('returns false for bounded INSERT/UPDATE/DELETE', () => {
    expect(isDestructive("INSERT INTO users VALUES ('1', 'test');")).toBe(false);
    expect(isDestructive("UPDATE users SET name = 'test' WHERE id = '1';")).toBe(false);
    expect(isDestructive("DELETE FROM users WHERE id = '1';")).toBe(false);
  });

  it('detects unbounded UPDATE and DELETE', () => {
    expect(isDestructive("UPDATE users SET name = 'test';")).toBe(true);
    expect(isDestructive('DELETE FROM users;')).toBe(true);
  });

  it('detects unbounded writes per statement', () => {
    expect(isDestructive("DELETE FROM users; UPDATE posts SET name = 'test' WHERE id = '1';")).toBe(
      true,
    );
    expect(isDestructive("UPDATE users SET name = (SELECT name FROM posts WHERE id = '1');")).toBe(
      true,
    );
  });

  it('does not treat nested WHERE clauses as the UPDATE or DELETE bound', () => {
    expect(
      isDestructive('DELETE FROM users WHERE id IN (SELECT id FROM posts WHERE ok = 1);'),
    ).toBe(false);
    expect(isDestructive('UPDATE users SET name = name WHERE id IN (SELECT id FROM posts);')).toBe(
      false,
    );
  });

  it('returns false for ADD COLUMN', () => {
    expect(isDestructive('ALTER TABLE users ADD COLUMN age INTEGER;')).toBe(false);
  });

  it('detects TRUNCATE TABLE', () => {
    expect(isDestructive('TRUNCATE TABLE users;')).toBe(true);
    expect(isDestructive('truncate table users;')).toBe(true);
  });

  it('detects TRUNCATE without TABLE keyword (PostgreSQL)', () => {
    expect(isDestructive('TRUNCATE users;')).toBe(true);
    expect(isDestructive('truncate users, posts;')).toBe(true);
  });
});

describe('validateMigrations', () => {
  it('returns validated files for safe migrations', () => {
    const result = validateMigrations([
      { name: '001_create.sql', sql: 'CREATE TABLE users (id TEXT);' },
      { name: '002_add_col.sql', sql: 'ALTER TABLE users ADD COLUMN name TEXT;' },
    ]);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      name: '001_create.sql',
      sql: 'CREATE TABLE users (id TEXT);',
      destructive: false,
    });
  });

  it('allows destructive migration with pragma', () => {
    const sql = '-- void:allow-destructive\nDROP TABLE old_users;';
    const result = validateMigrations([{ name: '003_drop.sql', sql }]);
    expect(result).toHaveLength(1);
    expect(result[0].destructive).toBe(true);
  });

  it('throws for destructive migration without pragma', () => {
    expect(() =>
      validateMigrations([{ name: '003_drop.sql', sql: 'DROP TABLE old_users;' }]),
    ).toThrow('Destructive migrations detected');
  });

  it('includes all failing filenames in error', () => {
    expect(() =>
      validateMigrations([
        { name: '003_drop.sql', sql: 'DROP TABLE a;' },
        { name: '004_rename.sql', sql: 'ALTER TABLE b RENAME TO c;' },
      ]),
    ).toThrow(/003_drop\.sql[\s\S]*004_rename\.sql/);
  });

  it('handles empty list', () => {
    const result = validateMigrations([]);
    expect(result).toEqual([]);
  });
});

describe('classifyMigration', () => {
  it('does not reject CREATE TRIGGER bodies as transaction control', () => {
    const plan = classifyMigration({
      name: '001_trigger.sql',
      sql: [
        'CREATE TRIGGER users_updated',
        'AFTER UPDATE ON users',
        'BEGIN',
        "  INSERT INTO audit_log(message) VALUES('updated');",
        'END;',
      ].join('\n'),
    });

    expect(plan).toEqual(
      expect.objectContaining({
        kind: 'legacy-unsplit-multi-statement',
        stability: 'legacy',
      }),
    );
  });

  it('still rejects explicit transaction-control statements', () => {
    expect(() =>
      classifyMigration({
        name: '001_tx.sql',
        sql: 'BEGIN;\nCREATE TABLE users (id TEXT);\nCOMMIT;',
      }),
    ).toThrow('contains BEGIN');
  });
});

describe('assertMigrationLayout', () => {
  let root: string;
  let migrationsDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'void-layout-'));
    migrationsDir = join(root, 'db', 'migrations');
    mkdirSync(migrationsDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function migration(folder: string, files: { sql?: string; snapshot?: boolean }): void {
    mkdirSync(join(migrationsDir, folder), { recursive: true });
    if (files.sql !== undefined) {
      writeFileSync(join(migrationsDir, folder, 'migration.sql'), files.sql);
    }
    if (files.snapshot) {
      writeFileSync(join(migrationsDir, folder, 'snapshot.json'), '{}');
    }
  }

  it('passes on an empty folder and on hand-written migrations without snapshots', () => {
    expect(() => assertMigrationLayout(migrationsDir)).not.toThrow();
    migration('20260101000000_init', { sql: 'CREATE TABLE a (id integer);' });
    migration('20260102000000_more', { sql: 'CREATE TABLE b (id integer);' });
    expect(() => assertMigrationLayout(migrationsDir)).not.toThrow();
  });

  it('passes when every migration has its drizzle-kit snapshot', () => {
    migration('20260101000000_init', { sql: 'CREATE TABLE a (id integer);', snapshot: true });
    migration('20260102000000_more', { sql: 'CREATE TABLE b (id integer);', snapshot: true });
    expect(() => assertMigrationLayout(migrationsDir)).not.toThrow();
  });

  it('names a migration drizzle-kit does not know about once snapshots are used', () => {
    migration('20260101000000_init', { sql: 'CREATE TABLE a (id integer);', snapshot: true });
    migration('20260102000000_orphan', { sql: 'CREATE TABLE b (id integer);' });
    expect(() => assertMigrationLayout(migrationsDir)).toThrow(
      '  - db/migrations/20260102000000_orphan/migration.sql',
    );
  });

  // A drizzle-kit 0.x project that adopted hand-written SQL had a snapshot for its newest
  // migration only, and `drizzle-kit up` keeps it that way.
  it('passes hand-written migrations before the first snapshot', () => {
    migration('20260101000000_users', { sql: 'CREATE TABLE a (id integer);' });
    migration('20260102000000_posts', { sql: 'CREATE TABLE b (id integer);', snapshot: true });
    expect(() => assertMigrationLayout(migrationsDir)).not.toThrow();
  });

  it('names a migration between snapshots that has none', () => {
    migration('20260101000000_users', { sql: 'CREATE TABLE a (id integer);' });
    migration('20260102000000_posts', { sql: 'CREATE TABLE b (id integer);', snapshot: true });
    migration('20260103000000_orphan', { sql: 'CREATE TABLE c (id integer);' });
    migration('20260104000000_tags', { sql: 'CREATE TABLE d (id integer);', snapshot: true });
    expect(() => assertMigrationLayout(migrationsDir)).toThrow(
      'so drizzle-kit does not know about them:\n  - db/migrations/20260103000000_orphan/migration.sql\n\n',
    );
  });

  it('names a folder with a snapshot but no migration.sql', () => {
    migration('20260101000000_init', { snapshot: true });
    expect(() => assertMigrationLayout(migrationsDir)).toThrow(
      'have a snapshot.json but no migration.sql:\n  - db/migrations/20260101000000_init',
    );
  });

  it('refuses the drizzle-kit 0.x layout and points to void db upgrade', () => {
    writeFileSync(join(migrationsDir, '0000_init.sql'), 'CREATE TABLE a (id integer);');
    expect(() => assertMigrationLayout(migrationsDir)).toThrow('Run `void db upgrade` once');
  });

  it('names files under the source directory', () => {
    migration('20260101000000_init', { sql: 'CREATE TABLE a (id integer);', snapshot: true });
    migration('20260102000000_orphan', { sql: 'CREATE TABLE b (id integer);' });
    expect(() => assertMigrationLayout(migrationsDir, (path) => `src/${path}`)).toThrow(
      '  - src/db/migrations/20260102000000_orphan/migration.sql',
    );
  });
});
