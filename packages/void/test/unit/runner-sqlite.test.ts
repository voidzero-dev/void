import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { runLocalVoidAuthMigrations } from '../../src/auth/node.ts';
import { runDbCommand } from '../../src/cli/db.ts';
import { collectMigrations } from '../../src/migrations/collect.ts';
import {
  getAppliedMigrations,
  getMiniflareDatabasePath,
  openSqliteDatabase,
  runMigrations,
  toBetterSqlite3Error,
} from '../../src/migrations/runner.ts';
import { openMigrationValidationDatabase } from '../../src/migrations/sqlite-validation.ts';

const roots: Array<string> = [];

async function createDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-runner-sqlite-'));
  roots.push(root);
  return root;
}

async function writeMigration(dir: string, name: string, sql: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), sql, 'utf8');
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0, roots.length).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('toBetterSqlite3Error', () => {
  it('suggests vp rebuild for Vite+ projects when the native binding is missing', async () => {
    const root = await createDir();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { 'vite-plus': '^0.1.0' } }),
      'utf8',
    );

    const error = toBetterSqlite3Error(
      new Error('Could not locate the bindings file. Tried:'),
      root,
    );

    expect(error.message).toContain('run `vp rebuild`');
    expect(error.message).toContain('vp exec void <command>');
    expect(error.message).not.toContain('run `pnpm rebuild better-sqlite3`');
  });

  it('suggests vp rebuild for Vite+ projects when the native binding has a Node ABI mismatch', async () => {
    const root = await createDir();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { 'vite-plus': '^0.1.0' } }),
      'utf8',
    );

    const error = toBetterSqlite3Error(
      new Error(
        'The module was compiled against a different Node.js version using NODE_MODULE_VERSION 137.',
      ),
      root,
    );

    expect(error.message).toContain('run `vp rebuild`');
  });

  it('keeps pnpm rebuild guidance for plain Vite projects', async () => {
    const root = await createDir();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { vite: '^7.0.0' } }),
      'utf8',
    );

    const error = toBetterSqlite3Error(
      new Error('Could not locate the bindings file. Tried:'),
      root,
    );

    expect(error.message).toContain('run `pnpm rebuild better-sqlite3`');
    expect(error.message).not.toContain('run `vp rebuild`');
  });
});

describe('runMigrations (local SQLite)', () => {
  it('applies a single-statement migration and writes the tracking row', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');
    await writeMigration(migDir, '001_init.sql', 'CREATE TABLE users (id TEXT PRIMARY KEY)');

    const applied = await runMigrations(migDir, dbPath);
    expect(applied).toEqual(['001_init.sql']);

    const tracked = await getAppliedMigrations(dbPath);
    expect(tracked.map((t) => t.name)).toEqual(['001_init.sql']);
  });

  it('is idempotent on re-run (pending filter removes already-applied)', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');
    await writeMigration(migDir, '001_init.sql', 'CREATE TABLE users (id TEXT PRIMARY KEY)');

    await runMigrations(migDir, dbPath);
    const second = await runMigrations(migDir, dbPath);
    expect(second).toEqual([]);
  });

  it('fails before replaying migrations when a pushed schema has no tracking rows', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');

    const db = await openSqliteDatabase(dbPath);
    try {
      db.exec('CREATE TABLE users (id TEXT PRIMARY KEY)');
    } finally {
      db.close();
    }

    await writeMigration(migDir, '001_init.sql', 'CREATE TABLE users (id TEXT PRIMARY KEY)');

    await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
      'Local database already has application tables but no Void migration history.',
    );
  });

  it('fails before replaying migrations when applied rows refer to missing files', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');

    const db = await openSqliteDatabase(dbPath);
    try {
      db.exec(`
        CREATE TABLE users (id TEXT PRIMARY KEY);
        CREATE TABLE _void_migrations (
          name TEXT PRIMARY KEY,
          applied_at TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO _void_migrations (name) VALUES ('001_old_init.sql');
      `);
    } finally {
      db.close();
    }

    await writeMigration(migDir, '001_init.sql', 'CREATE TABLE users (id TEXT PRIMARY KEY)');

    const error = await runMigrations(migDir, dbPath, (path) => `src/${path}`).catch(
      (caught: unknown) => caught,
    );
    const message = (error as Error).message;
    expect(message).toContain(
      'Local database migration history does not match src/db/migrations/.',
    );
    // Renaming files back is the fix; rename-migrations cannot help once the files are renamed.
    expect(message).toContain('restore their old names');
    expect(message).not.toContain('rename-migrations');
  });

  it('applies multi-statement migrations in order', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');
    await writeMigration(
      migDir,
      '001_multi.sql',
      'CREATE TABLE users (id TEXT PRIMARY KEY);\nCREATE TABLE posts (id TEXT PRIMARY KEY);',
    );

    const applied = await runMigrations(migDir, dbPath);
    expect(applied).toEqual(['001_multi.sql']);

    const db = await openSqliteDatabase(dbPath, { readonly: true });
    try {
      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as Array<{ name: string }>;
      const names = rows.map((r) => r.name);
      expect(names).toContain('users');
      expect(names).toContain('posts');
    } finally {
      db.close();
    }
  });

  it('rolls back the whole migration when a later statement fails', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');
    await writeMigration(
      migDir,
      '001_bad.sql',
      'CREATE TABLE temp_t (id TEXT PRIMARY KEY);\nINVALID SQL HERE;',
    );

    await expect(runMigrations(migDir, dbPath)).rejects.toThrow();

    // The partial table should NOT exist — the transaction rolled back.
    const db = await openSqliteDatabase(dbPath, { readonly: true });
    try {
      const tempExists = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='temp_t'")
        .get();
      expect(tempExists).toBeUndefined();

      // No tracking row
      const trackedTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='_void_migrations'")
        .get();
      if (trackedTable) {
        const rows = db.prepare('SELECT name FROM _void_migrations').all();
        expect(rows).toEqual([]);
      }
    } finally {
      db.close();
    }
  });

  it('rolls back only the failing migration and keeps prior successes', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');
    await writeMigration(migDir, '001_ok.sql', 'CREATE TABLE a (id TEXT PRIMARY KEY)');
    await writeMigration(migDir, '002_bad.sql', 'CREATE TABLE b (id TEXT); NOT SQL AT ALL;');

    await expect(runMigrations(migDir, dbPath)).rejects.toThrow();

    // 001 should have committed; 002 should have rolled back.
    const tracked = await getAppliedMigrations(dbPath);
    expect(tracked.map((t) => t.name)).toEqual(['001_ok.sql']);

    const db = await openSqliteDatabase(dbPath, { readonly: true });
    try {
      const aExists = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='a'")
        .get();
      const bExists = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='b'")
        .get();
      expect(aExists).toBeDefined();
      expect(bExists).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('names the failed file and keeps the SQLite error as the cause', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');
    await writeMigration(migDir, '001_ok.sql', 'CREATE TABLE a (id TEXT PRIMARY KEY)');
    await writeMigration(migDir, '002_bad.sql', 'INSERT INTO nope VALUES (1);');

    const error = await runMigrations(migDir, dbPath).catch((caught: unknown) => caught);

    expect((error as Error).message).toBe('migration 002_bad.sql failed: no such table: nope');
    expect((error as Error).cause).toMatchObject({ code: 'SQLITE_ERROR' });
  });

  it('upgrades a legacy _migrations table into _void_migrations on first run', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');

    // Pre-seed a legacy tracking table with one row, no `_void_migrations` table.
    const db = await openSqliteDatabase(dbPath);
    try {
      db.exec(`CREATE TABLE _migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT DEFAULT (datetime('now'))
      )`);
      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '001_init.sql',
        '2023-01-01T00:00:00Z',
      );
    } finally {
      db.close();
    }

    // Provide both 001 (should be detected as already applied via upgrade) and 002.
    await writeMigration(migDir, '001_init.sql', 'CREATE TABLE users (id TEXT PRIMARY KEY)');
    await writeMigration(migDir, '002_posts.sql', 'CREATE TABLE posts (id TEXT PRIMARY KEY)');

    const applied = await runMigrations(migDir, dbPath);
    expect(applied).toEqual(['002_posts.sql']);

    const db2 = await openSqliteDatabase(dbPath, { readonly: true });
    try {
      // _migrations was dropped
      const legacy = db2
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='_migrations'")
        .get();
      expect(legacy).toBeUndefined();
      // _void_migrations has the expected rows
      const rows = db2.prepare('SELECT name FROM _void_migrations ORDER BY name').all() as Array<{
        name: string;
      }>;
      expect(rows.map((r) => r.name)).toEqual(['001_init.sql', '002_posts.sql']);
    } finally {
      db2.close();
    }
  });

  it('getAppliedMigrations returns [] when the db file does not exist', async () => {
    const root = await createDir();
    const dbPath = join(root, 'never-created.sqlite');
    const rows = await getAppliedMigrations(dbPath);
    expect(rows).toEqual([]);
  });

  it('getAppliedMigrations returns [] when neither tracking table exists', async () => {
    const root = await createDir();
    const dbPath = join(root, 'empty.sqlite');
    const db = await openSqliteDatabase(dbPath);
    db.close();

    const rows = await getAppliedMigrations(dbPath);
    expect(rows).toEqual([]);
  });

  it('getAppliedMigrations returns applied migrations sorted by name', async () => {
    const root = await createDir();
    const dbPath = join(root, 'migrations.sqlite');
    const db = await openSqliteDatabase(dbPath);
    try {
      db.exec(`
        CREATE TABLE _void_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
        INSERT INTO _void_migrations (name, applied_at) VALUES ('002_second.sql', '2025-01-02T00:00:00Z');
        INSERT INTO _void_migrations (name, applied_at) VALUES ('001_first.sql', '2025-01-01T00:00:00Z');
      `);
    } finally {
      db.close();
    }

    const rows = await getAppliedMigrations(dbPath);
    expect(rows).toEqual([
      { name: '001_first.sql', applied_at: '2025-01-01T00:00:00Z' },
      { name: '002_second.sql', applied_at: '2025-01-02T00:00:00Z' },
    ]);
  });

  it('getAppliedMigrations reads from legacy _migrations if _void_migrations is absent', async () => {
    const root = await createDir();
    const dbPath = join(root, 'legacy-only.sqlite');
    const db = await openSqliteDatabase(dbPath);
    try {
      db.exec(
        "CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))",
      );
      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '001_legacy.sql',
        '2023-02-02T00:00:00Z',
      );
    } finally {
      db.close();
    }

    const rows = await getAppliedMigrations(dbPath);
    expect(rows).toEqual([{ name: '001_legacy.sql', applied_at: '2023-02-02T00:00:00Z' }]);
  });

  it('returns [] when no migrations are present on disk', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    await mkdir(migDir, { recursive: true });
    const dbPath = join(root, 'test.sqlite');
    const applied = await runMigrations(migDir, dbPath);
    expect(applied).toEqual([]);
  });

  it('writes the tracking row AFTER the migration SQL, not before (mutation-sensitive ordering)', async () => {
    // The migration counts its own tracking row: 0 means the row is written after the SQL.
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');
    await writeMigration(
      migDir,
      '001_peek.sql',
      [
        'CREATE TABLE peek (saw INTEGER);',
        "INSERT INTO peek (saw) SELECT COUNT(*) FROM _void_migrations WHERE name = '001_peek.sql';",
      ].join('\n'),
    );

    const applied = await runMigrations(migDir, dbPath);
    expect(applied).toEqual(['001_peek.sql']);

    const db = await openSqliteDatabase(dbPath, { readonly: true });
    try {
      const rows = db.prepare('SELECT saw FROM peek').all() as Array<{ saw: number }>;
      expect(rows).toEqual([{ saw: 0 }]);
    } finally {
      db.close();
    }
  });

  it('handles semicolons inside string literals as a single statement', async () => {
    const root = await createDir();
    const migDir = join(root, 'migrations');
    const dbPath = join(root, 'test.sqlite');
    await writeMigration(
      migDir,
      '001_literal.sql',
      `CREATE TABLE t (msg TEXT DEFAULT 'a;b');\nINSERT INTO t DEFAULT VALUES;`,
    );

    const applied = await runMigrations(migDir, dbPath);
    expect(applied).toEqual(['001_literal.sql']);

    const db = await openSqliteDatabase(dbPath, { readonly: true });
    try {
      const rows = db.prepare('SELECT msg FROM t').all() as Array<{ msg: string }>;
      expect(rows).toEqual([{ msg: 'a;b' }]);
      const tracked = db.prepare('SELECT name FROM _void_migrations').all();
      expect(tracked).toEqual([{ name: '001_literal.sql' }]);
    } finally {
      db.close();
    }
  });
});

describe('runMigrations with dev-created Better Auth objects', () => {
  const MESSAGES_SQL = 'CREATE TABLE `messages` (`id` integer PRIMARY KEY, `text` text NOT NULL);';
  const NOTES_SQL = 'CREATE TABLE `notes` (`id` integer PRIMARY KEY, `body` text NOT NULL);';
  const USER_TABLE_SQL =
    'CREATE TABLE `user` (`id` text PRIMARY KEY NOT NULL, `name` text NOT NULL, `email` text NOT NULL, `emailVerified` integer NOT NULL, `image` text, `createdAt` integer NOT NULL, `updatedAt` integer NOT NULL);';
  const DRIZZLE_AUTH_SQL = [
    'CREATE TABLE `account` (`id` text PRIMARY KEY NOT NULL, `accountId` text NOT NULL, `providerId` text NOT NULL, `userId` text NOT NULL, `accessToken` text, `refreshToken` text, `idToken` text, `accessTokenExpiresAt` integer, `refreshTokenExpiresAt` integer, `scope` text, `password` text, `createdAt` integer NOT NULL, `updatedAt` integer NOT NULL, FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade);',
    '--> statement-breakpoint',
    'CREATE INDEX `account_userId_idx` ON `account` (`userId`);--> statement-breakpoint',
    'CREATE TABLE `session` (`id` text PRIMARY KEY NOT NULL, `expiresAt` integer NOT NULL, `token` text NOT NULL, `createdAt` integer NOT NULL, `updatedAt` integer NOT NULL, `ipAddress` text, `userAgent` text, `userId` text NOT NULL, FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade);',
    '--> statement-breakpoint',
    'CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`);--> statement-breakpoint',
    'CREATE INDEX `session_userId_idx` ON `session` (`userId`);--> statement-breakpoint',
    USER_TABLE_SQL,
    '--> statement-breakpoint',
    'CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`);--> statement-breakpoint',
    'CREATE TABLE `verification` (`id` text PRIMARY KEY NOT NULL, `identifier` text NOT NULL, `value` text NOT NULL, `expiresAt` integer NOT NULL, `createdAt` integer NOT NULL, `updatedAt` integer NOT NULL);',
    '--> statement-breakpoint',
    'CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);',
  ].join('\n');

  async function createDevAuthCase() {
    const root = await createDir();
    const persistRoot = join(root, '.void');
    await writeFile(join(root, 'void.json'), JSON.stringify({ auth: {} }) + '\n', 'utf8');
    return {
      root,
      migDir: join(root, 'db', 'migrations'),
      dbPath: getMiniflareDatabasePath(persistRoot, 'local'),
      seedDevAuth: (config?: unknown) =>
        runLocalVoidAuthMigrations(
          root,
          'sqlite',
          persistRoot,
          'local',
          config ? 'auth.ts' : null,
          undefined,
          config ? async () => ({ default: config }) : undefined,
        ),
    };
  }

  function hasTable(dbPath: string, name: string): boolean {
    using db = new DatabaseSync(dbPath, { readOnly: true });
    return (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
      undefined
    );
  }

  const ROLE = { type: 'string', required: false };
  const withUserFields =
    (additionalFields: Record<string, unknown>) =>
    ({ defaults }: { defaults: Record<string, unknown> }) => ({
      ...defaults,
      user: { additionalFields },
    });
  const authWithUser = (from: string, to: string) =>
    DRIZZLE_AUTH_SQL.replace(USER_TABLE_SQL, USER_TABLE_SQL.replace(from, to));

  function addUsers(dbPath: string, ...ids: Array<string>): void {
    using db = new DatabaseSync(dbPath);
    for (const id of ids) {
      db.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Alice', ?, 0, 1, 1)",
      ).run(id, `${id}@example.com`);
      db.prepare(
        'INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, 1, ?, 1, 1, ?)',
      ).run(`s-${id}`, `t-${id}`, id);
    }
  }

  function readRows(dbPath: string) {
    using db = new DatabaseSync(dbPath, { readOnly: true });
    return {
      users: db.prepare('SELECT id, email, emailVerified, createdAt FROM user ORDER BY id').all(),
      sessions: db.prepare('SELECT id, userId FROM session ORDER BY id').all(),
    };
  }

  /** What `sqlite_master` holds for `user`, here and in a database that only the migrations made. */
  function readUserSchemas(migDir: string, dbPath: string, type = '%') {
    using local = new DatabaseSync(dbPath, { readOnly: true });
    using clean = openMigrationValidationDatabase(collectMigrations(migDir));
    const read = (db: DatabaseSync) =>
      db
        .prepare(
          "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'user' AND type LIKE ? ORDER BY name",
        )
        .all(type);
    return { local: read(local), clean: read(clean) };
  }

  it('applies a generated Auth migration after dev created the tables, and keeps their rows', async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    addUsers(dbPath, 'u1');
    const rows = readRows(dbPath);
    await writeMigration(
      migDir,
      '002_auth_and_notes.sql',
      `${DRIZZLE_AUTH_SQL}\n--> statement-breakpoint\n${NOTES_SQL}`,
    );

    expect(await runMigrations(migDir, dbPath)).toEqual(['002_auth_and_notes.sql']);
    expect((await getAppliedMigrations(dbPath)).map((row) => row.name)).toEqual([
      '001_messages.sql',
      '002_auth_and_notes.sql',
    ]);
    expect(hasTable(dbPath, 'notes')).toBe(true);
    expect(readRows(dbPath)).toEqual(rows);
  });

  it('keeps the empty-history reset error when dev created Auth tables with no earlier migrations', async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await seedDevAuth();
    await writeMigration(
      migDir,
      '001_init.sql',
      `${MESSAGES_SQL}\n--> statement-breakpoint\n${DRIZZLE_AUTH_SQL}`,
    );

    await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
      /Local database already has application tables but no Void migration history\.[\s\S]*Existing tables: account, session, user, verification[\s\S]*Run `void db reset`/,
    );
    expect(hasTable(dbPath, 'messages')).toBe(false);
  });

  it("fails with SQLite's error on non-Auth collisions and rolls back the whole migration file", async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    await writeMigration(
      migDir,
      '002_collision.sql',
      `${DRIZZLE_AUTH_SQL}\n--> statement-breakpoint\n${NOTES_SQL}\n--> statement-breakpoint\n${MESSAGES_SQL}`,
    );

    await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
      'migration 002_collision.sql failed: table `messages` already exists',
    );
    expect((await getAppliedMigrations(dbPath)).map((row) => row.name)).toEqual([
      '001_messages.sql',
    ]);
    expect(hasTable(dbPath, 'notes')).toBe(false);
    // The rollback kept dev's records, so the corrected file applies.
    await writeMigration(
      migDir,
      '002_collision.sql',
      `${DRIZZLE_AUTH_SQL}\n--> statement-breakpoint\n${NOTES_SQL}`,
    );
    expect(await runMigrations(migDir, dbPath)).toEqual(['002_collision.sql']);
  });

  it('applies app DDL written alongside a colliding Auth statement without a breakpoint between them', async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    await writeMigration(
      migDir,
      '002_mixed_statements.sql',
      DRIZZLE_AUTH_SQL.replace(
        '--> statement-breakpoint',
        `${NOTES_SQL}\n--> statement-breakpoint`,
      ),
    );

    expect(await runMigrations(migDir, dbPath)).toEqual(['002_mixed_statements.sql']);
    expect(hasTable(dbPath, 'notes')).toBe(true);
  });

  it('fails on a second migration creating an Auth object already covered by an earlier file', async () => {
    const { root, migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    await writeMigration(migDir, '002_auth.sql', DRIZZLE_AUTH_SQL);
    await runDbCommand(root, { action: 'migrate' });
    expect((await getAppliedMigrations(dbPath)).map((row) => row.name)).toEqual([
      '001_messages.sql',
      '002_auth.sql',
    ]);

    await writeMigration(migDir, '003_dup_user.sql', USER_TABLE_SQL);
    await expect(runDbCommand(root, { action: 'migrate' })).rejects.toThrow(
      'migration 003_dup_user.sql failed: table `user` already exists',
    );
  });

  it('replaces a plain index that dev created with the unique one in the migration', async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    await writeMigration(
      migDir,
      '002_unique_idx.sql',
      'CREATE UNIQUE INDEX `account_userId_idx` ON `account` (`userId`);',
    );

    await runMigrations(migDir, dbPath);
    using db = new DatabaseSync(dbPath, { readOnly: true });
    expect(
      db
        .prepare('SELECT "unique" FROM pragma_index_list(\'account\') WHERE name = ?')
        .get('account_userId_idx'),
    ).toEqual({ unique: 1 });
  });

  it.each([
    ['an inline UNIQUE', authWithUser(');', ', UNIQUE(`name`));')],
    [
      'a generated column',
      authWithUser(');', ', `lowerName` text GENERATED ALWAYS AS (lower(`name`)) STORED);'),
    ],
    [
      'another column order',
      authWithUser(
        '`name` text NOT NULL, `email` text NOT NULL',
        '`email` text NOT NULL, `name` text NOT NULL',
      ),
    ],
  ])('creates an Auth table as the migration defines it: %s', async (_, sql) => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    addUsers(dbPath, 'u1');
    const rows = readRows(dbPath);
    await writeMigration(migDir, '002_auth.sql', sql);

    expect(await runMigrations(migDir, dbPath)).toEqual(['002_auth.sql']);
    const { local, clean } = readUserSchemas(migDir, dbPath);
    expect(local).toEqual(clean);
    expect(readRows(dbPath)).toEqual(rows);
  });

  it.each([
    ['a CHECK', { role: ROLE }, ["ALTER TABLE `user` ADD `role` text CHECK(`role` <> '');"]],
    [
      'two columns in the other order',
      { role: ROLE, team: ROLE },
      ['ALTER TABLE `user` ADD `team` text;', 'ALTER TABLE `user` ADD `role` text;'],
    ],
    [
      'a column that dev did not add, then one it did',
      { role: ROLE },
      ['ALTER TABLE `user` ADD `team` text;', 'ALTER TABLE `user` ADD `role` text;'],
    ],
    [
      "no default, where dev's column has one",
      { role: { type: 'string', required: true, defaultValue: 'member' } },
      ['ALTER TABLE `user` ADD `role` text NOT NULL;'],
    ],
    [
      'a foreign key',
      { role: { type: 'string', required: false, references: { model: 'user', field: 'id' } } },
      ['ALTER TABLE `user` ADD `role` text REFERENCES user(id);'],
    ],
  ])('adds an Auth column as the migration defines it: %s', async (_, fields, statements) => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_auth.sql', DRIZZLE_AUTH_SQL);
    await writeMigration(
      migDir,
      '002_audit.sql',
      'CREATE TABLE `audit` (`userId` text);\n--> statement-breakpoint\nCREATE TRIGGER `user_audit` AFTER INSERT ON `user` BEGIN INSERT INTO `audit` VALUES (new.`id`); END;',
    );
    await runMigrations(migDir, dbPath);
    addUsers(dbPath, 'u1');
    await seedDevAuth(withUserFields(fields));
    using db = new DatabaseSync(dbPath);
    db.exec("UPDATE user SET role = 'u1'");
    const rows = readRows(dbPath);
    for (const [index, sql] of statements.entries()) {
      await writeMigration(migDir, `00${index + 3}_field.sql`, sql);
    }

    expect(await runMigrations(migDir, dbPath)).toHaveLength(statements.length);
    const { local, clean } = readUserSchemas(migDir, dbPath, 'table');
    expect(local).toEqual(clean);
    expect(readRows(dbPath)).toEqual(rows);
    expect(db.prepare('SELECT role FROM user').all()).toEqual([{ role: 'u1' }]);
    // Putting the row back does not fire the app's trigger, which is still there.
    expect(db.prepare('SELECT count(*) AS count FROM audit').get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()).toEqual([
      { name: 'user_audit' },
    ]);
  });

  it.each([
    [
      'has no place for a column',
      'CREATE TABLE `user` (`id` text PRIMARY KEY NOT NULL, `username` text);',
    ],
    ['rejects a row', authWithUser(');', ', UNIQUE(`name`));')],
    ['drops a row', authWithUser(');', ', UNIQUE(`name`) ON CONFLICT IGNORE);')],
    ['changes a value', authWithUser('`emailVerified` integer', '`emailVerified` text')],
  ])(
    "fails with SQLite's error and keeps dev's rows when the new Auth table %s",
    async (_, sql) => {
      const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
      await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
      await runMigrations(migDir, dbPath);
      await seedDevAuth();
      addUsers(dbPath, 'u1', 'u2');
      const rows = readRows(dbPath);
      await writeMigration(migDir, '002_auth.sql', sql);

      await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
        'migration 002_auth.sql failed: table `user` already exists',
      );
      expect(readRows(dbPath)).toEqual(rows);
    },
  );

  it.each([
    ['uses IF NOT EXISTS', 'CREATE INDEX IF NOT EXISTS `user_name_idx` ON `user` (`name`);'],
    [
      'replaces a row',
      "DELETE FROM `user`; INSERT INTO `user` VALUES ('u1', 'Bob', 'b@example.com', 0, NULL, 1, 1);",
    ],
    [
      'rebuilds a table',
      [
        USER_TABLE_SQL.replace('`user`', '`__new_user`'),
        'INSERT INTO `__new_user` SELECT * FROM `user`;',
        'DROP TABLE `user`;',
        'ALTER TABLE `__new_user` RENAME TO `user`;',
      ].join('\n--> statement-breakpoint\n'),
    ],
  ])("fails with SQLite's error when the file also %s", async (_, sql) => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    addUsers(dbPath, 'u1');
    const rows = readRows(dbPath);
    await writeMigration(
      migDir,
      '002_auth.sql',
      `${DRIZZLE_AUTH_SQL}\n--> statement-breakpoint\n${sql}`,
    );
    await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
      'migration 002_auth.sql failed: table `account` already exists',
    );
    expect(readRows(dbPath)).toEqual(rows);

    // In a file of its own it applies, with foreign keys on again.
    await writeMigration(migDir, '002_auth.sql', DRIZZLE_AUTH_SQL);
    await writeMigration(migDir, '003_delete.sql', 'DELETE FROM `user`;');
    await runMigrations(migDir, dbPath);
    expect(readRows(dbPath)).toEqual({ users: [], sessions: [] });
  });

  it("fails with SQLite's error when dev's rows break a foreign key of the migration", async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_auth.sql', DRIZZLE_AUTH_SQL);
    await runMigrations(migDir, dbPath);
    addUsers(dbPath, 'u1');
    const references = { model: 'user', field: 'id' };
    await seedDevAuth(withUserFields({ boss: { ...ROLE, references }, role: ROLE }));
    using db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
    db.exec("UPDATE user SET boss = 'ghost', role = 'nobody'");
    await writeMigration(
      migDir,
      '002_fields.sql',
      // The violation in `boss` goes away and one in `role` takes its place.
      'ALTER TABLE `user` ADD `boss` text;\nALTER TABLE `user` ADD `role` text REFERENCES user(id);',
    );

    await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
      'migration 002_fields.sql failed: duplicate column name: boss',
    );
    expect(db.prepare('SELECT boss, role FROM user').all()).toEqual([
      { boss: 'ghost', role: 'nobody' },
    ]);
  });

  it('fails on a second CREATE TABLE of a table that a migration created before dev ran', async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(
      migDir,
      '001_verification.sql',
      'CREATE TABLE `Verification` (`id` text PRIMARY KEY NOT NULL, `identifier` text, `value` text);',
    );
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    await writeMigration(
      migDir,
      '002_verification.sql',
      'CREATE TABLE `verification` (`id` text PRIMARY KEY NOT NULL, `identifier` text, `value` text);',
    );

    await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
      'migration 002_verification.sql failed: table `verification` already exists',
    );
  });

  it('ignores a foreign key violation that was there before', async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(
      migDir,
      '001_posts.sql',
      'CREATE TABLE `authors` (`id` integer PRIMARY KEY); CREATE TABLE `posts` (`authorId` integer REFERENCES `authors`(`id`));',
    );
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    using db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
    db.exec('INSERT INTO posts VALUES (7)');
    await writeMigration(migDir, '002_auth.sql', DRIZZLE_AUTH_SQL);

    expect(await runMigrations(migDir, dbPath)).toEqual(['002_auth.sql']);
  });

  it('fails when ALTER TABLE ADD of a recorded Auth column has a syntax error', async () => {
    const { root, migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_auth.sql', DRIZZLE_AUTH_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth(withUserFields({ role: ROLE }));
    await writeMigration(
      migDir,
      '002_role.sql',
      `ALTER TABLE \`user\` ADD \`role\` text NOT NULL BROKEN SYNTAX (((;\n--> statement-breakpoint\n${NOTES_SQL}`,
    );

    await expect(runDbCommand(root, { action: 'migrate' })).rejects.toThrow(
      'migration 002_role.sql failed: duplicate column name: role',
    );
    expect(hasTable(dbPath, 'notes')).toBe(false);
  });

  it('fails on a later ADD of a column that the replaced Auth table already has', async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    await seedDevAuth(withUserFields({ role: ROLE }));
    await writeMigration(migDir, '002_auth.sql', authWithUser(');', ', `role` text);'));
    expect(await runMigrations(migDir, dbPath)).toEqual(['002_auth.sql']);

    await writeMigration(migDir, '003_dup_role.sql', 'ALTER TABLE `user` ADD `role` text;');
    await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
      'migration 003_dup_role.sql failed: duplicate column name: role',
    );
  });

  it("fails with SQLite's error on existing Auth tables that have no dev records", async () => {
    const { migDir, dbPath, seedDevAuth } = await createDevAuthCase();
    await writeMigration(migDir, '001_messages.sql', MESSAGES_SQL);
    await runMigrations(migDir, dbPath);
    await seedDevAuth();
    // Auth tables that an older Void created have no records.
    using db = new DatabaseSync(dbPath);
    db.exec('DROP TABLE IF EXISTS _void_auth_dev_objects');
    await writeMigration(migDir, '002_auth.sql', DRIZZLE_AUTH_SQL);

    await expect(runMigrations(migDir, dbPath)).rejects.toThrow(
      /^migration 002_auth\.sql failed: table `\w+` already exists$/,
    );
  });
});
