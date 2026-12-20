import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { resolveLocalD1Target } from '../../src/local-d1.ts';
import { buildMigrationPlanBundle } from '../../src/migrations/plan.ts';
import { createMigrationHandler } from '../../src/runtime/db/migrations/d1-handler.ts';
import type { MigrationResponse } from '../../src/runtime/db/migrations/d1-handler.ts';
import { createTestEnv } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
let root: string;
let miniflare: Miniflare;
let d1: D1Database;

beforeEach(async () => {
  root = await createPackageFixtureDir(packageRoot, 'db-rebuild-d1-');
  await mkdir(join(root, 'db'), { recursive: true });
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  miniflare = new Miniflare(
    convertV4MiniflareOptions({
      script: 'export default {}',
      modules: true,
      compatibilityDate: '2026-07-01',
      d1Databases: ['DB'],
    }),
  );
  d1 = await miniflare.getD1Database('DB');
});

afterEach(async () => {
  await miniflare.dispose();
  await rm(root, { recursive: true, force: true });
});

async function runVoid(...args: Array<string>) {
  const result = await spawnAsync(
    process.execPath,
    [join(packageRoot, 'dist/cli/cli.mjs'), ...args],
    { cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, NO_COLOR: '1' } },
  );
  expect(result.error).toBeUndefined();
  return { status: result.status, output: result.stdout + result.stderr };
}

const migrationsDir = () => join(root, 'db/migrations');
const sqlFiles = async () =>
  (await readdir(migrationsDir()).catch(() => [])).filter((file) => file.endsWith('.sql')).sort();

/** drizzle-kit names files by the second, so wait until the next file sorts after the newest. */
async function waitPastNewestMigration(): Promise<void> {
  const newest = (await sqlFiles()).at(-1)?.slice(0, 14) ?? '';
  while (new Date().toISOString().replaceAll(/\D/g, '').slice(0, 14) <= newest) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

const table = (name: string, columns: string) =>
  `export const ${name} = sqliteTable('${name}', { ${columns} });\n`;
const id = "id: integer('id').primaryKey()";
const reference = (column: string, parent: string, onDelete: string) =>
  `${column}: integer('${column}').references((): AnySQLiteColumn => ${parent}.id${onDelete && `, { onDelete: '${onDelete}' }`})`;

async function writeSchema(...declarations: Array<string>): Promise<void> {
  await writeFile(
    join(root, 'db/schema.ts'),
    `import { sql } from 'void/db';
import { blob, foreignKey, integer, sqliteTable, sqliteTrigger, text, uniqueIndex } from 'void/schema-d1';
import type { AnySQLiteColumn } from 'void/schema-d1';
void [sql, blob, foreignKey, sqliteTrigger, text, uniqueIndex];
${declarations.join('')}`,
  );
}

/** Runs `void db generate` and returns the file it added and what it printed. */
async function generate(): Promise<{ file: string; output: string }> {
  await waitPastNewestMigration();
  const before = new Set(await sqlFiles());
  const { status, output } = await runVoid('db', 'generate');
  expect(status, output).toBe(0);
  const [file] = (await sqlFiles()).filter((entry) => !before.has(entry));
  expect(file, output).toBeDefined();
  return { file, output: output.replaceAll(/[ \t]+/g, ' ') };
}

async function handWritten(name: string, sql: string): Promise<void> {
  await waitPastNewestMigration();
  const before = new Set(await sqlFiles());
  const { status, output } = await runVoid('gen', 'migration', name);
  expect(status, output).toBe(0);
  const [file] = (await sqlFiles()).filter((entry) => !before.has(entry));
  await writeFile(join(migrationsDir(), file), sql);
}

/**
 * Applies pending files with `void db migrate`, and the same files to D1 in workerd through the
 * handler a deployed Worker runs. Returns the errors.
 */
async function migrate(): Promise<{ local: string | undefined; d1: string | undefined }> {
  const files: Array<{ name: string; sql: string }> = [];
  for (const name of await sqlFiles()) {
    const path = join(migrationsDir(), name);
    let sql = await readFile(path, 'utf8');
    if (!sql.startsWith('-- void:allow-destructive\n')) {
      sql = `-- void:allow-destructive\n${sql}`;
      await writeFile(path, sql);
    }
    files.push({ name, sql });
  }
  const local = await runVoid('db', 'migrate');
  const handler = createMigrationHandler(
    { DB: d1 },
    files,
    undefined,
    buildMigrationPlanBundle(files),
  );
  const response = await handler(
    new Request('https://internal/__void/migrate/app', {
      method: 'POST',
      body: JSON.stringify({ attemptId: randomUUID() }),
    }),
    true,
  );
  const remote = await response.json<MigrationResponse>();
  return {
    local: local.status === 0 ? undefined : local.output.replaceAll(/\s+/g, ' '),
    d1: remote.ok
      ? undefined
      : (remote.migrations.find((migration) => migration.error)?.error ?? remote.error),
  };
}

const applied = { local: undefined, d1: undefined };

const openLocal = () => new DatabaseSync(resolveLocalD1Target(root).databasePath);

async function insertRows(...statements: Array<string>): Promise<void> {
  using db = openLocal();
  for (const statement of statements) {
    db.exec(statement);
  }
  await d1.batch(statements.map((statement) => d1.prepare(statement)));
}

type DatabaseRows = Record<string, Array<Record<string, unknown>>>;

/** Runs the same queries on both databases, which must agree, and returns the rows. */
async function query(queries: Record<string, string>): Promise<DatabaseRows> {
  using db = openLocal();
  const local: DatabaseRows = {};
  const remote: DatabaseRows = {};
  for (const [name, sql] of Object.entries(queries)) {
    local[name] = db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
    remote[name] = (await d1.prepare(sql).all<Record<string, unknown>>()).results;
  }
  expect(remote).toEqual(local);
  return local;
}

const leftovers = String.raw`SELECT name FROM sqlite_master WHERE name LIKE '\_\_keep%' ESCAPE '\' OR name LIKE '\_\_new%' ESCAPE '\'`;

describe(
  'void db generate when it rebuilds a table other tables reference',
  {
    timeout: 120_000,
  },
  () => {
    const name = "name: text('name')";
    const nameWithDefault = "name: text('name').notNull().default('anon')";
    const comments = table('comments', `${id}, ${reference('postId', 'posts', 'cascade')}`);

    it('keeps the rows of every table below it', async () => {
      const rest = [
        table('posts', `${id}, ${reference('userId', 'users', 'cascade')}`),
        comments,
        table('notes', `${id}, ${reference('userId', 'users', 'set null')}`),
      ];
      await writeSchema(table('users', `${id}, ${name}`), ...rest);
      await generate();
      expect(await migrate()).toEqual(applied);
      await insertRows(
        "INSERT INTO users VALUES (1, 'a'), (2, 'b')",
        'INSERT INTO posts VALUES (10, 1), (20, 2)',
        'INSERT INTO comments VALUES (100, 10), (200, 20)',
        'INSERT INTO notes VALUES (5, 1), (6, NULL)',
      );
      const queries = {
        users: 'SELECT * FROM users',
        posts: 'SELECT * FROM posts',
        comments: 'SELECT * FROM comments',
        notes: 'SELECT * FROM notes',
      };
      const before = await query(queries);

      await writeSchema(table('users', `${id}, ${nameWithDefault}`), ...rest);
      const { file, output } = await generate();
      expect(await migrate()).toEqual(applied);
      expect(await query(queries)).toEqual(before);
      expect(output).toContain("~ users rebuilt: name NOT NULL DEFAULT 'anon'");
      for (const kept of ['posts', 'comments', 'notes']) {
        expect(output).toContain(`↻ ${kept} rows set aside while users is rebuilt`);
      }
      expect(await readFile(join(migrationsDir(), file), 'utf8')).not.toContain(
        'PRAGMA foreign_keys',
      );
      expect(await query({ leftovers })).toEqual({ leftovers: [] });
      // The rebuilt table took the new default, and the references still work.
      await insertRows('INSERT INTO users (id) VALUES (3)', 'DELETE FROM users WHERE id = 1');
      expect(await query(queries)).toEqual({
        users: [
          { id: 2, name: 'b' },
          { id: 3, name: 'anon' },
        ],
        posts: [{ id: 20, userId: 2 }],
        comments: [{ id: 200, postId: 20 }],
        notes: [
          { id: 5, userId: null },
          { id: 6, userId: null },
        ],
      });
    });

    it('keeps the rows of a table that references itself', async () => {
      const manager = reference('managerId', 'users', 'cascade');
      await writeSchema(table('users', `${id}, ${name}, ${manager}`));
      await generate();
      expect(await migrate()).toEqual(applied);
      await insertRows("INSERT INTO users VALUES (1, 'a', NULL), (2, 'b', 1), (3, 'c', 2)");
      const before = await query({ users: 'SELECT * FROM users' });

      await writeSchema(table('users', `${id}, ${nameWithDefault}, ${manager}`));
      await generate();
      expect(await migrate()).toEqual(applied);
      expect(await query({ users: 'SELECT * FROM users' })).toEqual(before);
    });

    it('keeps the rows when one migration rebuilds several related tables', async () => {
      const posts = (title: string) =>
        table('posts', `${id}, ${reference('userId', 'users', 'cascade')}, title: ${title}`);
      await writeSchema(table('users', `${id}, ${name}`), posts("text('title')"), comments);
      await generate();
      expect(await migrate()).toEqual(applied);
      await insertRows(
        "INSERT INTO users VALUES (1, 'a')",
        "INSERT INTO posts VALUES (10, 1, 'x')",
        'INSERT INTO comments VALUES (100, 10)',
      );
      const queries = { posts: 'SELECT * FROM posts', comments: 'SELECT * FROM comments' };
      const before = await query(queries);

      await writeSchema(
        table('users', `${id}, ${nameWithDefault}`),
        posts("text('title').notNull()"),
        comments,
      );
      await generate();
      expect(await migrate()).toEqual(applied);
      expect(await query(queries)).toEqual(before);
    });

    it.each([
      {
        key: 'a unique column',
        schema: (column: string) => [
          table('users', `${id}, email: text('email').unique(), ${column}`),
          table(
            'posts',
            `${id}, email: text('email').references(() => users.email, { onDelete: 'cascade' })`,
          ),
        ],
        rows: [
          "INSERT INTO users (id, email, name) VALUES (1, 'a@x.test', 'a')",
          "INSERT INTO posts VALUES (10, 'a@x.test')",
        ],
        tables: ['users', 'posts'],
      },
      {
        key: 'the columns of a unique index',
        schema: (column: string) => [
          `export const users = sqliteTable('users', { ${id}, region: text('region'), code: text('code'), ${column} },
  (t) => [uniqueIndex('users_region_code').on(t.region, t.code)]);
export const posts = sqliteTable('posts', { ${id}, region: text('region'), code: text('code') },
  (t) => [foreignKey({ columns: [t.region, t.code], foreignColumns: [users.region, users.code] }).onDelete('cascade')]);
`,
        ],
        rows: [
          "INSERT INTO users (id, region, code, name) VALUES (1, 'eu', 'x', 'a')",
          "INSERT INTO posts VALUES (10, 'eu', 'x')",
        ],
        tables: ['users', 'posts'],
      },
      {
        key: 'a unique column of a table that is rebuilt too',
        schema: (column: string) => [
          table('users', `${id}, ${column}`),
          table(
            'posts',
            `${id}, slug: text('slug').unique(), ${reference('userId', 'users', 'cascade')}, ${column}`,
          ),
          table(
            'comments',
            `${id}, slug: text('slug').references(() => posts.slug, { onDelete: 'cascade' })`,
          ),
        ],
        rows: [
          "INSERT INTO users (id, name) VALUES (1, 'a')",
          "INSERT INTO posts (id, slug, userId, name) VALUES (10, 's', 1, 'p')",
          "INSERT INTO comments VALUES (100, 's')",
        ],
        tables: ['users', 'posts', 'comments'],
      },
    ])('keeps the rows that reference $key', async ({ schema, rows, tables }) => {
      await writeSchema(...schema(name));
      await generate();
      expect(await migrate()).toEqual(applied);
      await insertRows(...rows);
      const queries = Object.fromEntries(tables.map((entry) => [entry, `SELECT * FROM ${entry}`]));
      const before = await query(queries);

      await writeSchema(...schema(nameWithDefault));
      await generate();
      expect(await migrate()).toEqual(applied);
      expect(await query(queries)).toEqual(before);
    });

    it.each([
      {
        tables: 'a table that references itself',
        schema: (column: string) => [
          table('users', `${id}, ${reference('parentId', 'users', '')}, ${column}`),
          table('posts', `${id}, ${reference('userId', 'users', '')}`),
        ],
        rows: `INSERT INTO users (id, parentId, name) VALUES (1, NULL, 'a'), (2, 1, 'b');
--> statement-breakpoint
INSERT INTO posts VALUES (10, 2);
`,
      },
      {
        tables: 'tables that reference each other',
        schema: (column: string) => [
          table('users', `${id}, ${reference('postId', 'posts', '')}, ${column}`),
          table('posts', `${id}, ${reference('userId', 'users', '')}`),
        ],
        rows: `INSERT INTO users (id, name) VALUES (2, 'b');
--> statement-breakpoint
INSERT INTO posts VALUES (10, 2);
--> statement-breakpoint
UPDATE users SET postId = 10 WHERE id = 2;
`,
      },
    ])('keeps rows an earlier migration inserted into $tables', async ({ schema, rows }) => {
      await writeSchema(...schema(name));
      await generate();
      await handWritten('rows', rows);
      expect(await migrate()).toEqual(applied);
      const queries = { users: 'SELECT * FROM users', posts: 'SELECT * FROM posts' };
      const before = await query(queries);

      await writeSchema(...schema(nameWithDefault));
      await generate();
      expect(await migrate()).toEqual(applied);
      expect(await query(queries)).toEqual(before);

      await using testing = await createTestEnv({ root });
      const database = testing.env.DB as D1Database;
      expect((await database.prepare(queries.users).all()).results).toEqual(before.users);
      expect((await database.prepare(queries.posts).all()).results).toEqual(before.posts);
    });

    it('keeps the rows of a table that outlives the table it referenced', async () => {
      await writeSchema(
        table('users', `${id}, ${name}`),
        table('posts', `${id}, ${reference('userId', 'users', 'cascade')}`),
        comments,
      );
      await generate();
      expect(await migrate()).toEqual(applied);
      await insertRows(
        "INSERT INTO users VALUES (1, 'a')",
        'INSERT INTO posts VALUES (10, 1)',
        'INSERT INTO comments VALUES (100, 10)',
      );
      const queries = { posts: 'SELECT * FROM posts', comments: 'SELECT * FROM comments' };
      const before = await query(queries);

      await writeSchema(table('posts', `${id}, userId: integer('userId')`), comments);
      await generate();
      expect(await migrate()).toEqual(applied);
      expect(await query(queries)).toEqual(before);
      expect(await query({ users: "SELECT name FROM sqlite_master WHERE name = 'users'" })).toEqual(
        { users: [] },
      );
    });

    it('keeps values, rowids and counters exactly, whatever the tables look like', async () => {
      // `accounts` and `teams` reference each other, with and without RESTRICT. `teams` has a text key, so
      // its rowids are its own, and columns named like the ones the migration adds.
      const schema = (plan: string) => [
        table(
          'accounts',
          `id: text('id').primaryKey(), teamId: text('teamId').references((): AnySQLiteColumn => teams.id, { onDelete: 'restrict' }), plan: ${plan}`,
        ),
        table(
          'teams',
          `id: text('id').primaryKey(), accountId: text('accountId').notNull().references((): AnySQLiteColumn => accounts.id),
         rowid: text('rowid'), setAside: text('__rowid'), size: integer('size'), raw: blob('raw'),
         double: integer('double').generatedAlwaysAs(sql\`size * 2\`)`,
        ),
        table(
          'events',
          `id: integer('id').primaryKey({ autoIncrement: true }), accountId: text('accountId').references(() => accounts.id, { onDelete: 'cascade' })`,
        ),
        table('__keep_events', id),
      ];
      await writeSchema(...schema("text('plan')"));
      await generate();
      await handWritten(
        'settings',
        `CREATE TABLE settings (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  value TEXT
) WITHOUT ROWID;
`,
      );
      expect(await migrate()).toEqual(applied);
      await insertRows(
        "INSERT INTO accounts VALUES ('a1', NULL, 'free'), ('a2', NULL, 'pro')",
        `INSERT INTO teams (_rowid_, id, accountId, rowid, __rowid, size, raw)
       VALUES (70, 't1', 'a1', 'r1', 'k1', 9007199254740993, x'00ff'), (30, 't2', 'a2', 'r2', NULL, 1.5, 'text')`,
        "UPDATE accounts SET teamId = 't1' WHERE id = 'a1'",
        "INSERT INTO events VALUES (7, 'a1'), (9, 'a2'), (12, 'a2')",
        'DELETE FROM events WHERE id = 12',
        'INSERT INTO __keep_events VALUES (1)',
        "INSERT INTO settings VALUES ('a1', 'dark'), ('a2', 'light')",
      );
      const queries = {
        accounts: 'SELECT * FROM accounts ORDER BY id',
        teams: `SELECT _rowid_ AS r, id, accountId, rowid AS named, __rowid, quote(size) AS size,
        typeof(size) AS sizeType, quote(raw) AS raw, typeof(raw) AS rawType, quote(double) AS double
        FROM teams ORDER BY id`,
        events: 'SELECT * FROM events',
        counter: "SELECT seq FROM sqlite_sequence WHERE name = 'events'",
        keep: 'SELECT * FROM __keep_events',
        settings: 'SELECT * FROM settings',
      };
      const before = await query(queries);
      expect(before.teams[0]).toMatchObject({ r: 70, size: '9007199254740993', raw: "X'00FF'" });

      await writeSchema(...schema("text('plan').notNull().default('free')"));
      await generate();
      expect(await migrate()).toEqual(applied);
      expect(await query(queries)).toEqual(before);
    });

    it('does not run triggers on the tables it sets aside, and keeps the triggers', async () => {
      const schema = (column: string) => [
        table('users', `${id}, ${column}`),
        table('posts', `${id}, ${reference('userId', 'users', 'cascade')}`),
        comments,
        table('audit', "entry: text('entry')"),
        `export const postsDeleted = sqliteTrigger('posts_deleted', {
  on: posts, timing: 'after', event: 'delete',
  run: ({ OLD }) => sql\`INSERT INTO \${audit} (entry) VALUES ('post deleted ' || \${OLD.id})\`,
});
`,
      ];
      await writeSchema(...schema(name));
      await generate();
      await handWritten(
        'comments_inserted',
        `CREATE VIRTUAL TABLE comments_search USING fts5(postId, content='comments', content_rowid='id');
--> statement-breakpoint
CREATE TRIGGER comments_inserted AFTER INSERT ON comments
BEGIN
  INSERT INTO audit (entry) VALUES ('comment added ' || NEW.id);
  INSERT INTO comments_search (rowid, postId) VALUES (NEW.id, NEW.postId);
END;
--> statement-breakpoint
`,
      );
      expect(await migrate()).toEqual(applied);
      await insertRows(
        "INSERT INTO users VALUES (1, 'a')",
        'INSERT INTO posts VALUES (10, 1)',
        'INSERT INTO comments VALUES (100, 10)',
      );
      const queries = {
        comments: 'SELECT * FROM comments',
        audit: 'SELECT * FROM audit',
        search: "SELECT rowid, postId FROM comments_search WHERE comments_search MATCH '10'",
        triggers: "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
      };
      const before = await query(queries);
      expect(before.audit).toEqual([{ entry: 'comment added 100' }]);
      expect(before.search).toHaveLength(1);

      await writeSchema(...schema(nameWithDefault));
      const { output } = await generate();
      expect(output).toContain('↻ posts_deleted posts is set aside drop + create');
      expect(output).toContain(
        '↻ comments_inserted comments is set aside drop + create as written',
      );
      expect(await migrate()).toEqual(applied);
      expect(await query(queries)).toEqual(before);

      await insertRows('DELETE FROM posts');
      expect((await query({ audit: queries.audit })).audit).toEqual([
        { entry: 'comment added 100' },
        { entry: 'post deleted 10' },
      ]);
    });

    it('changes nothing when the migration fails after setting rows aside', async () => {
      const posts = table('posts', `${id}, ${reference('userId', 'users', 'cascade')}`);
      await writeSchema(table('users', `${id}, ${name}`), posts, comments);
      await generate();
      expect(await migrate()).toEqual(applied);
      await insertRows(
        "INSERT INTO users VALUES (1, 'a')",
        'INSERT INTO posts VALUES (10, 1)',
        'INSERT INTO comments VALUES (100, 10)',
      );
      const queries = {
        schema: String.raw`SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '%\_void\_%' ESCAPE '\' ORDER BY name`,
        users: 'SELECT * FROM users',
        posts: 'SELECT * FROM posts',
        comments: 'SELECT * FROM comments',
        history: 'SELECT name FROM _void_migrations ORDER BY name',
        leftovers,
      };
      const before = await query(queries);

      await writeSchema(table('users', `${id}, ${nameWithDefault}`), posts, comments);
      const { file } = await generate();
      const path = join(migrationsDir(), file);
      // Fail while every dependent row is set aside: right after the table is dropped.
      const sql = await readFile(path, 'utf8');
      const drop = 'DROP TABLE `users`;\n--> statement-breakpoint\n';
      expect(sql).toContain(drop);
      await writeFile(
        path,
        sql.replace(
          drop,
          `${drop}INSERT INTO __new_users (id) VALUES (1);\n--> statement-breakpoint\n`,
        ),
      );
      expect(await migrate()).toEqual({
        local: expect.stringContaining('UNIQUE constraint failed'),
        d1: expect.stringContaining('UNIQUE constraint failed'),
      });
      expect(await query(queries)).toEqual(before);
    });

    it('refuses to drop a table that a table outside the schema still references', async () => {
      await writeSchema(table('users', `${id}, ${name}`), table('tags', id));
      await generate();
      await handWritten(
        'sessions',
        'CREATE TABLE sessions (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE);\n',
      );
      const files = await sqlFiles();
      const journal = await readFile(join(migrationsDir(), 'meta/_journal.json'), 'utf8');

      await writeSchema(table('tags', id));
      await waitPastNewestMigration();
      const { status, output } = await runVoid('db', 'generate');
      expect(status, output).toBe(1);
      const text = output.replaceAll(/\s+/g, ' ');
      expect(text).toContain('Dropping users would delete or break rows in sessions');
      expect(await sqlFiles()).toEqual(files);
      expect(await readFile(join(migrationsDir(), 'meta/_journal.json'), 'utf8')).toBe(journal);
    });

    it('refuses a rebuild whose rows it cannot keep', async () => {
      // Moving the primary key leaves `posts` referencing a column that is no longer unique.
      const posts = table('posts', `${id}, ${reference('userId', 'users', 'cascade')}`);
      await writeSchema(table('users', `${id}, ${name}`), posts);
      await generate();
      const files = await sqlFiles();

      await writeSchema(
        table('users', "id: integer('id'), name: text('name').primaryKey()"),
        posts,
      );
      await waitPastNewestMigration();
      const { status, output } = await runVoid('db', 'generate');
      expect(status, output).toBe(1);
      expect(output.replaceAll(/\s+/g, ' ')).toContain(
        'foreign key mismatch - "posts" referencing "users"',
      );
      expect(await sqlFiles()).toEqual(files);
    });
  },
);

/** The SQL drizzle-kit writes to rebuild `users`, as earlier versions of Void left it. */
const UNPROTECTED_REBUILD = `PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE \`__new_users\` (
	\`id\` integer PRIMARY KEY NOT NULL,
	\`name\` text DEFAULT 'anon' NOT NULL
);
--> statement-breakpoint
INSERT INTO \`__new_users\`("id", "name") SELECT "id", "name" FROM \`users\`;--> statement-breakpoint
DROP TABLE \`users\`;--> statement-breakpoint
ALTER TABLE \`__new_users\` RENAME TO \`users\`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
`;

describe('a pending D1 migration that drops a table others reference', { timeout: 120_000 }, () => {
  const users = (column: string) => table('users', `${id}, ${column}`);
  const related = [
    table('posts', `${id}, ${reference('userId', 'users', 'cascade')}`),
    table('comments', `${id}, ${reference('postId', 'posts', 'cascade')}`),
    table('notes', `${id}, ${reference('userId', 'users', 'set null')}`),
  ];
  const queries = {
    users: 'SELECT * FROM users',
    posts: 'SELECT * FROM posts',
    comments: 'SELECT * FROM comments',
    notes: 'SELECT * FROM notes',
  };

  async function startWithRows(): Promise<void> {
    await writeSchema(users("name: text('name')"), ...related);
    await generate();
    expect(await migrate()).toEqual(applied);
    await insertRows(
      "INSERT INTO users VALUES (1, 'a'), (2, 'b')",
      'INSERT INTO posts VALUES (10, 1), (20, 2)',
      'INSERT INTO comments VALUES (100, 10), (200, 20)',
      'INSERT INTO notes VALUES (5, 1), (6, 2)',
    );
  }

  it('is refused until the files the error names are removed and generated again', async () => {
    await startWithRows();
    const before = await query(queries);
    await writeSchema(users("name: text('name').notNull().default('anon')"), ...related);
    const { file } = await generate();
    await writeFile(join(migrationsDir(), file), UNPROTECTED_REBUILD);

    const refused = await migrate();
    for (const error of [refused.local, refused.d1]) {
      expect(error).toContain(
        `${file} drops users: deletes rows in comments, posts; clears userId in notes`,
      );
      expect(error).toContain('No migration was applied');
      expect(error).toContain('If a teammate or another environment has already applied');
    }
    expect(await query(queries)).toEqual(before);

    // The Worker doesn't know where the files are, or whether drizzle-kit tracks them.
    expect(refused.d1).not.toContain('db/migrations');

    // Do what the error says.
    const tag = file.replace(/\.sql$/, '');
    const snapshot = `${tag.split('_')[0]}_snapshot.json`;
    expect(refused.local).toContain(`- db/migrations/${file}`);
    expect(refused.local).toContain(`- db/migrations/meta/${snapshot}`);
    expect(refused.local).toContain(`- the "${tag}" entry in db/migrations/meta/_journal.json`);
    await rm(join(migrationsDir(), file));
    await rm(join(migrationsDir(), 'meta', snapshot));
    const journalPath = join(migrationsDir(), 'meta/_journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: Array<{ tag: string }>;
    };
    journal.entries = journal.entries.filter((entry) => entry.tag !== tag);
    await writeFile(journalPath, JSON.stringify(journal));
    await generate();
    expect(await migrate()).toEqual(applied);
    expect(await query(queries)).toEqual(before);
  });

  it('warns that generating again does not bring back a later hand-written file', async () => {
    await startWithRows();
    await writeSchema(users("name: text('name').notNull().default('anon')"), ...related);
    const { file } = await generate();
    await writeFile(join(migrationsDir(), file), UNPROTECTED_REBUILD);
    await handWritten('backfill', "UPDATE users SET name = 'x' WHERE name = 'a';\n");

    const { local } = await migrate();
    const later = (await sqlFiles()).at(-1)!;
    const copyFirst = local?.indexOf('copy any SQL you wrote yourself') ?? -1;
    expect(copyFirst).toBeGreaterThan(-1);
    expect(local?.indexOf(`- db/migrations/${later}`)).toBeGreaterThan(copyFirst);
  });

  it('is applied when the related tables are created by the same run', async () => {
    await writeSchema(table('tags', id));
    await generate();
    expect(await migrate()).toEqual(applied);
    const create = `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
--> statement-breakpoint
CREATE TABLE posts (id INTEGER PRIMARY KEY, userId INTEGER REFERENCES users(id) ON DELETE CASCADE);
`;
    await handWritten('create_posts', create);
    await handWritten('rebuild_users', UNPROTECTED_REBUILD);
    expect(await migrate()).toEqual(applied);
  });

  it('is refused when the same run creates the related tables with rows', async () => {
    await writeSchema(table('tags', id));
    await generate();
    expect(await migrate()).toEqual(applied);
    await handWritten(
      'create_posts',
      `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
--> statement-breakpoint
CREATE TABLE posts (id INTEGER PRIMARY KEY, userId INTEGER REFERENCES users(id) ON DELETE CASCADE);
--> statement-breakpoint
INSERT INTO users VALUES (1, 'a');
--> statement-breakpoint
INSERT INTO posts VALUES (10, 1);
`,
    );
    await handWritten('rebuild_users', UNPROTECTED_REBUILD);
    const refused = await migrate();
    expect(refused.local).toContain('drops users: deletes rows in posts');
    expect(refused.d1).toContain('drops users: deletes rows in posts');
  });

  it('is refused when the file also renames the related table', async () => {
    await writeSchema(users("name: text('name')"), related[0]);
    await generate();
    expect(await migrate()).toEqual(applied);
    await insertRows("INSERT INTO users VALUES (1, 'a')", 'INSERT INTO posts VALUES (10, 1)');
    const posts = { posts: queries.posts };
    const before = await query(posts);
    await handWritten(
      'rename_posts',
      `ALTER TABLE posts RENAME TO articles;
--> statement-breakpoint
${UNPROTECTED_REBUILD}`,
    );
    const refused = await migrate();
    expect(refused.local).toContain('drops users: deletes rows in articles');
    expect(refused.d1).toContain('drops users: deletes rows in articles');
    expect(await query(posts)).toEqual(before);
  });

  it('is applied to a new database, and never checked once applied', async () => {
    await startWithRows();
    await writeSchema(users("name: text('name').notNull().default('anon')"), ...related);
    const { file } = await generate();
    await writeFile(
      join(migrationsDir(), file),
      `-- void:allow-destructive\n${UNPROTECTED_REBUILD}`,
    );
    expect((await runVoid('db', 'migrate')).status).toBe(1);

    const reset = await runVoid('db', 'reset', '--yes');
    expect(reset.status, reset.output).toBe(0);
    await writeSchema(
      users("name: text('name').notNull().default('anon'), email: text('email')"),
      ...related,
    );
    await generate();
    const next = await runVoid('db', 'migrate');
    expect(next.status, next.output).toBe(0);
  });

  it('is applied locally when the related tables are empty', async () => {
    await writeSchema(users("name: text('name')"), ...related);
    await generate();
    expect(await migrate()).toEqual(applied);
    await writeSchema(users("name: text('name').notNull().default('anon')"), ...related);
    const { file } = await generate();
    await writeFile(join(migrationsDir(), file), UNPROTECTED_REBUILD);

    expect(await migrate()).toEqual({
      local: undefined,
      d1: expect.stringContaining(`${file} drops users`),
    });
  });

  it('suggests no statement that would delete rows without a reference', async () => {
    await startWithRows();
    // These reference no user, so dropping `users` leaves them alone.
    await insertRows(
      'INSERT INTO posts VALUES (30, NULL)',
      'INSERT INTO comments VALUES (300, 30)',
    );
    await writeSchema(users("name: text('name').notNull().default('anon')"), ...related);
    const { file } = await generate();
    const path = join(migrationsDir(), file);
    await writeFile(path, UNPROTECTED_REBUILD);

    const refused = await migrate();
    for (const error of [refused.local, refused.d1]) {
      expect(error).toContain('deletes rows in comments, posts; clears userId in notes');
      expect(error).not.toMatch(/DELETE FROM|UPDATE/);
    }

    // The statements the docs show, for the rows that do reference a user.
    await writeFile(
      path,
      `DELETE FROM posts WHERE userId IS NOT NULL;
--> statement-breakpoint
UPDATE notes SET userId = NULL;
--> statement-breakpoint
${UNPROTECTED_REBUILD}`,
    );
    expect(await migrate()).toEqual(applied);
    expect(await query(queries)).toEqual({
      users: [
        { id: 1, name: 'a' },
        { id: 2, name: 'b' },
      ],
      posts: [{ id: 30, userId: null }],
      comments: [{ id: 300, postId: 30 }],
      notes: [
        { id: 5, userId: null },
        { id: 6, userId: null },
      ],
    });
  });

  it('is applied locally when no row references the dropped table', async () => {
    await writeSchema(users("name: text('name')"), ...related);
    await generate();
    expect(await migrate()).toEqual(applied);
    await insertRows(
      "INSERT INTO users VALUES (1, 'a')",
      'INSERT INTO posts VALUES (30, NULL)',
      'INSERT INTO comments VALUES (300, 30)',
      'INSERT INTO notes VALUES (5, NULL)',
    );
    const before = await query(queries);
    await handWritten('rebuild_users', UNPROTECTED_REBUILD);

    // The Worker can't read the rows when its plan is built, so it still refuses.
    const { local, d1: remote } = await migrate();
    expect(local).toBeUndefined();
    expect(remote).toContain(
      'drops users: deletes rows in comments, posts; clears userId in notes',
    );
    expect(await query(queries)).toEqual(before);
  });

  it('is refused when an unrelated table holds only empty rows', async () => {
    await writeSchema(
      users("name: text('name')"),
      related[0],
      table('drafts', "body: text('body')"),
    );
    await generate();
    expect(await migrate()).toEqual(applied);
    await insertRows(
      "INSERT INTO users VALUES (1, 'a')",
      'INSERT INTO posts VALUES (10, 1)',
      'INSERT INTO drafts VALUES (NULL)',
    );
    const posts = { posts: queries.posts };
    const before = await query(posts);
    await handWritten('rebuild_users', UNPROTECTED_REBUILD);

    expect((await migrate()).local).toContain('drops users: deletes rows in posts');
    expect(await query(posts)).toEqual(before);
  });

  it('is applied when a DELETE cascades, or the file deletes or restores the rows itself', async () => {
    await startWithRows();
    await handWritten('remove_user', 'DELETE FROM users WHERE id = 1;\n');
    expect(await migrate()).toEqual(applied);
    expect(await query(queries)).toEqual({
      users: [{ id: 2, name: 'b' }],
      posts: [{ id: 20, userId: 2 }],
      comments: [{ id: 200, postId: 20 }],
      notes: [
        { id: 5, userId: null },
        { id: 6, userId: 2 },
      ],
    });

    // Fails on the made-up row the check uses, which has neither kind.
    await handWritten(
      'tags',
      "CREATE TABLE tags (id INTEGER PRIMARY KEY, kind TEXT);\n--> statement-breakpoint\nINSERT INTO tags VALUES (1, 'red'), (2, 'blue');\n",
    );
    expect(await migrate()).toEqual(applied);
    await handWritten(
      'number_tags',
      `CREATE TABLE new_tags (id INTEGER PRIMARY KEY, kind INTEGER NOT NULL);
--> statement-breakpoint
INSERT INTO new_tags SELECT id, CASE kind WHEN 'red' THEN 1 WHEN 'blue' THEN 2 END FROM tags;
--> statement-breakpoint
DROP TABLE tags;
--> statement-breakpoint
ALTER TABLE new_tags RENAME TO tags;
`,
    );
    expect(await migrate()).toEqual(applied);
    expect(await query({ tags: 'SELECT kind FROM tags' })).toEqual({
      tags: [{ kind: 1 }, { kind: 2 }],
    });

    await handWritten(
      'restore_rows',
      `CREATE TABLE posts_backup AS SELECT * FROM posts;
--> statement-breakpoint
CREATE TABLE comments_backup AS SELECT * FROM comments;
--> statement-breakpoint
CREATE TABLE notes_backup AS SELECT * FROM notes;
--> statement-breakpoint
${UNPROTECTED_REBUILD}--> statement-breakpoint
INSERT INTO posts SELECT * FROM posts_backup;
--> statement-breakpoint
INSERT INTO comments SELECT * FROM comments_backup;
--> statement-breakpoint
UPDATE notes SET userId = (SELECT userId FROM notes_backup WHERE notes_backup.id = notes.id) WHERE true;
`,
    );
    const before = await query(queries);
    expect(await migrate()).toEqual(applied);
    expect(await query(queries)).toEqual(before);

    await handWritten(
      'delete_rows',
      `DELETE FROM notes;
--> statement-breakpoint
DELETE FROM posts;
--> statement-breakpoint
${UNPROTECTED_REBUILD}`,
    );
    expect(await migrate()).toEqual(applied);
    expect(await query(queries)).toEqual({
      users: [{ id: 2, name: 'b' }],
      posts: [],
      comments: [],
      notes: [],
    });
  });
});
