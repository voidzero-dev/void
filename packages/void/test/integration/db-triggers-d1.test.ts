import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { hasDeploySchemaDrift } from '../../src/cli/deploy-drift.ts';
import { resolveLocalD1Target } from '../../src/local-d1.ts';

const packageRoot = join(import.meta.dirname, '../..');
let root: string;

beforeEach(() => {
  root = createPackageFixtureDir(packageRoot, 'db-triggers-d1-');
  mkdirSync(join(root, 'db'), { recursive: true });
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(packageRoot, join(root, 'node_modules/void'), 'junction');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function voidCli(...args: Array<string>): string {
  const result = spawnSync(process.execPath, [join(packageRoot, 'dist/cli/cli.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout + result.stderr;
}

const migrationsDir = () => join(root, 'db/migrations');
const sqlFiles = () =>
  (existsSync(migrationsDir()) ? readdirSync(migrationsDir()) : [])
    .filter((file) => file.endsWith('.sql'))
    .sort();
const readMigration = (file: string) => readFileSync(join(migrationsDir(), file), 'utf8');

/** Runs `void db generate` and returns the migration it added, or `undefined`. */
function generate(): string | undefined {
  const before = new Set(sqlFiles());
  voidCli('db', 'generate');
  const added = sqlFiles().filter((file) => !before.has(file));
  expect(added.length).toBeLessThanOrEqual(1);
  return added[0] && readMigration(added[0]);
}

/** Adds a hand-written migration through `void gen migration`. */
function handWritten(name: string, sql: string): void {
  const before = new Set(sqlFiles());
  voidCli('gen', 'migration', name);
  const [file] = sqlFiles().filter((entry) => !before.has(entry));
  writeFileSync(join(migrationsDir(), file), sql);
  // `void gen migration` moves its timestamp past existing files, so it can be a second ahead
  // of the clock. Wait out that second: a drizzle-kit migration with the same timestamp could
  // otherwise sort before it by name. People don't generate two migrations in one second.
  const stamp = file.slice(0, 14);
  while (new Date().toISOString().replaceAll(/\D/g, '').slice(0, 14) <= stamp) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

/** Applies every migration, in order, to a fresh SQLite database the way D1 does. */
function replay(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const file of sqlFiles()) {
    for (const statement of readMigration(file).split('--> statement-breakpoint')) {
      if (statement.trim()) {
        db.exec(statement);
      }
    }
  }
  return db;
}

const triggers = (db: DatabaseSync) =>
  db
    .prepare(
      "SELECT name, tbl_name AS tbl, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
    )
    .all() as Array<{ name: string; tbl: string; sql: string }>;

// SQLite runs triggers on the same event newest first, so sort by action instead.
const auditRows = (db: DatabaseSync) =>
  db.prepare('SELECT post_id AS postId, action FROM audit ORDER BY action').all();

function writeSchema({
  title = "text('title')",
  action = 'created',
  trigger = true,
}: { title?: string; action?: string; trigger?: boolean } = {}): void {
  writeFileSync(
    join(root, 'db/schema.ts'),
    `import { sql } from 'void/db';
import { integer, sqliteTable, ${trigger ? 'sqliteTrigger, ' : ''}text } from 'void/schema-d1';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey(),
  title: ${title},
});

export const audit = sqliteTable('audit', {
  postId: integer('post_id').notNull(),
  action: text('action').notNull(),
});
${
  trigger
    ? `
export const postsAudit = sqliteTrigger('posts_audit', {
  on: posts,
  timing: 'after',
  event: 'insert',
  run: ({ NEW }) => sql\`INSERT INTO \${audit} (post_id, action) VALUES (\${NEW.id}, '${action}')\`,
});
`
    : ''
}`,
  );
}

// Hand-written in the style drizzle-kit users write today: double quotes, IF NOT EXISTS
// and FOR EACH ROW, none of which make it differ from the declared trigger.
const HAND_WRITTEN_AUDIT = `CREATE TRIGGER IF NOT EXISTS "posts_audit"
AFTER INSERT ON "posts"
FOR EACH ROW
BEGIN
  INSERT INTO "audit" ("post_id", "action") VALUES (NEW."id", 'created');
END;
`;

const HAND_WRITTEN_STAMP = `CREATE TRIGGER posts_stamp AFTER INSERT ON posts
BEGIN
  INSERT INTO audit (post_id, action) VALUES (NEW.id, 'stamped');
END;
`;

describe('void db generate with SQLite triggers', { timeout: 120_000 }, () => {
  it('keeps a hand-written trigger when drizzle-kit rebuilds its table', () => {
    writeSchema({ trigger: false });
    generate();
    handWritten('stamp_posts', HAND_WRITTEN_STAMP);

    // NOT NULL can only be added by rebuilding the table, which drops its triggers.
    writeSchema({ trigger: false, title: "text('title').notNull()" });
    const rebuild = generate()!;
    expect(rebuild).toContain('DROP TABLE `posts`');

    using db = replay();
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_stamp']);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'stamped' }]);
  });

  it('creates declared triggers with their tables and does nothing when nothing changed', () => {
    writeSchema();
    const first = generate()!;
    expect(first).toContain('CREATE TABLE `posts`');
    expect(first).toContain('CREATE TRIGGER `posts_audit` -- void:managed');
    // Tables come before the triggers that depend on them.
    expect(first.indexOf('CREATE TABLE `audit`')).toBeLessThan(first.indexOf('CREATE TRIGGER'));

    expect(generate()).toBeUndefined();

    using db = replay();
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'created' }]);
  });

  it('replaces a changed trigger and recreates it when its table is rebuilt', () => {
    writeSchema();
    generate();

    writeSchema({ action: 'inserted' });
    const change = generate()!;
    expect(change.match(/DROP TRIGGER/g)).toHaveLength(1);
    expect(change.match(/CREATE TRIGGER/g)).toHaveLength(1);
    expect(change.indexOf('DROP TRIGGER')).toBeLessThan(change.indexOf('CREATE TRIGGER'));

    writeSchema({ action: 'inserted', title: "text('title').notNull()" });
    const rebuild = generate()!;
    const drop = rebuild.indexOf('DROP TRIGGER `posts_audit`');
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(drop).toBeLessThan(rebuild.indexOf('DROP TABLE `posts`'));
    expect(rebuild.indexOf('CREATE TRIGGER')).toBeGreaterThan(rebuild.indexOf('RENAME TO `posts`'));

    using db = replay();
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'inserted' }]);
    expect(generate()).toBeUndefined();
  });

  it('adopts a matching hand-written trigger with one replace', () => {
    writeSchema({ trigger: false });
    generate();
    handWritten('audit_posts', HAND_WRITTEN_AUDIT);

    writeSchema();
    const adoption = generate()!;
    expect(adoption.match(/DROP TRIGGER/g)).toHaveLength(1);
    expect(adoption.match(/CREATE TRIGGER/g)).toHaveLength(1);
    expect(adoption).toContain('-- void:managed');

    using db = replay();
    expect(triggers(db)).toHaveLength(1);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'created' }]);
    expect(generate()).toBeUndefined();
  });

  it('leaves an undeclared trigger alone and puts it back after a rebuild', () => {
    writeSchema();
    generate();
    handWritten('stamp_posts', HAND_WRITTEN_STAMP);
    expect(generate()).toBeUndefined();

    writeSchema({ title: "text('title').notNull()" });
    const rebuild = generate()!;
    // The table rebuild deletes it, so it comes back exactly as it was written.
    expect(rebuild.indexOf(HAND_WRITTEN_STAMP.trim())).toBeGreaterThan(
      rebuild.indexOf('RENAME TO `posts`'),
    );
    expect(rebuild).not.toContain('CREATE TRIGGER `posts_stamp`');

    using db = replay();
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_audit', 'posts_stamp']);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([
      { postId: 1, action: 'created' },
      { postId: 1, action: 'stamped' },
    ]);
  });

  it('removes a trigger the schema no longer declares and warns that it is destructive', () => {
    writeSchema();
    generate();

    writeSchema({ trigger: false });
    const before = new Set(sqlFiles());
    const output = voidCli('db', 'generate');
    expect(output).toContain('Removing a trigger is destructive');
    const [file] = sqlFiles().filter((entry) => !before.has(entry));
    expect(readMigration(file).trim()).toBe('DROP TRIGGER `posts_audit`;');

    using db = replay();
    expect(triggers(db)).toEqual([]);
  });
});

describe('deploy drift with SQLite triggers', { timeout: 120_000 }, () => {
  it('reports a declared trigger the migrations do not create', () => {
    writeSchema({ trigger: false });
    generate();
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);

    writeSchema();
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(true);
    generate();
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
  });
});

describe('void db push with SQLite triggers', { timeout: 120_000 }, () => {
  it('creates declared triggers and keeps hand-written ones across a rebuild', () => {
    writeSchema();
    voidCli('db', 'push');
    const databasePath = resolveLocalD1Target(root).databasePath;
    {
      using db = new DatabaseSync(databasePath);
      db.exec(HAND_WRITTEN_STAMP);
    }

    writeSchema({ action: 'inserted', title: "text('title').notNull()" });
    voidCli('db', 'push');

    using db = new DatabaseSync(databasePath);
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_audit', 'posts_stamp']);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([
      { postId: 1, action: 'inserted' },
      { postId: 1, action: 'stamped' },
    ]);
  });
});
