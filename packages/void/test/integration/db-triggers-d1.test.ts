import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cloudflareBearerAuth, createCloudflareApi } from '@void/deploy-cloudflare/api';
import { classifySqlMigration } from '@void/deploy-core';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { applyD1Migrations } from '../../src/cli/cloudflare-d1-migrations.ts';
import { hasDeploySchemaDrift } from '../../src/cli/deploy-drift.ts';
import { resolveLocalD1Target } from '../../src/local-d1.ts';

const packageRoot = join(import.meta.dirname, '../..');
let root: string;

beforeEach(async () => {
  root = await createPackageFixtureDir(packageRoot, 'db-triggers-d1-');
  await mkdir(join(root, 'db'), { recursive: true });
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
});

afterEach(async () => await rm(root, { recursive: true, force: true }));

async function runVoid(...args: Array<string>) {
  const result = await spawnAsync(
    process.execPath,
    [join(packageRoot, 'dist/cli/cli.mjs'), ...args],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, NO_COLOR: '1' },
    },
  );
  expect(result.error).toBeUndefined();
  return { status: result.status, output: result.stdout + result.stderr };
}

async function voidCli(...args: Array<string>): Promise<string> {
  const { status, output } = await runVoid(...args);
  expect(status, output).toBe(0);
  return output;
}

/** What the last `generate()` printed, with runs of spaces and line indents collapsed. */
let printed = '';

const migrationsDir = () => join(root, 'db/migrations');
const sqlFiles = async () =>
  ((await pathExists(migrationsDir())) ? await readdir(migrationsDir()) : [])
    .filter((file) => file.endsWith('.sql'))
    .sort();
const readMigration = async (file: string) => await readFile(join(migrationsDir(), file), 'utf8');

/**
 * Wait until the clock is past the newest migration's timestamp. drizzle-kit and `void gen
 * migration` name files by the second, so two made in the same second would sort by the rest of
 * their names instead. People don't create two migrations in one second; these tests do.
 */
async function waitPastNewestMigration(): Promise<void> {
  const newest = (await sqlFiles()).at(-1)?.slice(0, 14) ?? '';
  while (new Date().toISOString().replaceAll(/\D/g, '').slice(0, 14) <= newest) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

/** Runs `void db generate` and returns the migration it added, or `undefined`. */
async function generate(): Promise<string | undefined> {
  await waitPastNewestMigration();
  const before = new Set(await sqlFiles());
  printed = (await voidCli('db', 'generate'))
    .replaceAll(/[ \t]+/g, ' ')
    .replaceAll(/\n[ │]+/g, '\n');
  const added = (await sqlFiles()).filter((file) => !before.has(file));
  expect(added.length).toBeLessThanOrEqual(1);
  if (added[0]) {
    lastFile = added[0];
    // No generated file needs the unsplit fallback, so D1 gets each trigger body whole.
    expect(classifySqlMigration(await readMigration(added[0])).kind).not.toBe(
      'legacy-unsplit-multi-statement',
    );
  }
  return added[0] && (await readMigration(added[0]));
}
let lastFile = '';

/** Adds a hand-written migration through `void gen migration` and returns its file name. */
async function handWritten(name: string, sql: string): Promise<string> {
  await waitPastNewestMigration();
  const before = new Set(await sqlFiles());
  await voidCli('gen', 'migration', name);
  const [file] = (await sqlFiles()).filter((entry) => !before.has(entry));
  await writeFile(join(migrationsDir(), file), sql);
  return file;
}

/** Applies every migration, in order, to a fresh SQLite database the way D1 does. */
async function replay(): Promise<DatabaseSync> {
  const db = new DatabaseSync(':memory:');
  for (const file of await sqlFiles()) {
    for (const statement of (await readMigration(file)).split('--> statement-breakpoint')) {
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

async function writeSchema({
  title = "text('title')",
  action = 'created',
  trigger = true,
  subtitle = false,
}: { title?: string; action?: string; trigger?: boolean; subtitle?: boolean } = {}): Promise<void> {
  await writeFile(
    join(root, 'db/schema.ts'),
    `import { sql } from 'void/db';
import { integer, sqliteTable, ${trigger ? 'sqliteTrigger, ' : ''}text } from 'void/schema-d1';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey(),
  title: ${title},${subtitle ? "\n  subtitle: text('subtitle')," : ''}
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
  it('keeps a hand-written trigger when drizzle-kit rebuilds its table', async () => {
    await writeSchema({ trigger: false });
    await generate();
    await handWritten('stamp_posts', HAND_WRITTEN_STAMP);

    // NOT NULL can only be added by rebuilding the table, which drops its triggers.
    await writeSchema({ trigger: false, title: "text('title').notNull()" });
    const rebuild = (await generate())!;
    expect(rebuild).toContain('DROP TABLE `posts`');

    using db = await replay();
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_stamp']);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'stamped' }]);
  });

  it('creates declared triggers with their tables and does nothing when nothing changed', async () => {
    await writeSchema();
    const first = (await generate())!;
    expect(first).toContain('CREATE TABLE `posts`');
    expect(first).toContain('CREATE TRIGGER `posts_audit` -- void:managed');
    // Tables come before the triggers that depend on them.
    expect(first.indexOf('CREATE TABLE `audit`')).toBeLessThan(first.indexOf('CREATE TRIGGER'));

    expect(printed).toContain('Tables (drizzle-kit)\n+ audit 2 columns\n+ posts 2 columns');
    expect(printed).toContain('Triggers\n+ posts_audit new');
    expect(printed).toContain(`✓ db/migrations/${lastFile}\n`);
    expect(printed).toContain('✓ Replayed history: 1 trigger matches db/schema.ts');

    expect(await generate()).toBeUndefined();

    using db = await replay();
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'created' }]);
  });

  it('replaces a changed trigger and recreates it when its table is rebuilt', async () => {
    await writeSchema();
    await generate();

    await writeSchema({ action: 'inserted' });
    const change = (await generate())!;
    expect(change.match(/DROP TRIGGER/g)).toHaveLength(1);
    expect(change.match(/CREATE TRIGGER/g)).toHaveLength(1);
    expect(change.indexOf('DROP TRIGGER')).toBeLessThan(change.indexOf('CREATE TRIGGER'));
    expect(printed).toContain('Tables (drizzle-kit) no changes');
    expect(printed).toContain('~ posts_audit changed drop + create');
    expect(printed).toContain(`✓ db/migrations/${lastFile} (custom)`);

    await writeSchema({ action: 'inserted', title: "text('title').notNull()" });
    const rebuild = (await generate())!;
    const drop = rebuild.indexOf('DROP TRIGGER `posts_audit`');
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(drop).toBeLessThan(rebuild.indexOf('DROP TABLE `posts`'));
    expect(rebuild.indexOf('CREATE TRIGGER')).toBeGreaterThan(rebuild.indexOf('RENAME TO `posts`'));
    expect(printed).toContain('~ posts rebuilt: title NOT NULL');
    expect(printed).toContain('↻ posts_audit posts is rebuilt drop + create');

    using db = await replay();
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'inserted' }]);
    expect(await generate()).toBeUndefined();
  });

  it('adopts a matching hand-written trigger with one replace', async () => {
    await writeSchema({ trigger: false });
    await generate();
    const origin = await handWritten('audit_posts', HAND_WRITTEN_AUDIT);

    await writeSchema();
    const adoption = (await generate())!;
    expect(printed).toContain(`≡ posts_audit adopted from ${origin} replace once to mark`);
    expect(printed).toContain('✓ Replayed history: 1 trigger matches db/schema.ts');
    expect(adoption.match(/DROP TRIGGER/g)).toHaveLength(1);
    expect(adoption.match(/CREATE TRIGGER/g)).toHaveLength(1);
    expect(adoption).toContain('-- void:managed');

    using db = await replay();
    expect(triggers(db)).toHaveLength(1);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'created' }]);
    expect(await generate()).toBeUndefined();
  });

  it('leaves an undeclared trigger alone and puts it back after a rebuild', async () => {
    await writeSchema();
    await generate();
    await handWritten('stamp_posts', HAND_WRITTEN_STAMP);
    expect(await generate()).toBeUndefined();

    // A table change that doesn't rebuild `posts` leaves it out of the migration.
    await writeSchema({ subtitle: true });
    expect(await generate()).not.toContain('posts_stamp');
    expect(printed).toContain('~ posts + subtitle');
    expect(printed).toContain('· posts_stamp not in your schema; left as is');
    expect(printed).toContain('✓ Replayed history: 1 declared + 1 hand-written trigger');

    await writeSchema({ subtitle: true, title: "text('title').notNull()" });
    const rebuild = (await generate())!;
    expect(printed).toContain('↻ posts_stamp posts is rebuilt drop + create as written');
    // The table rebuild deletes it, so it comes back exactly as it was written.
    expect(rebuild.indexOf(HAND_WRITTEN_STAMP.trim())).toBeGreaterThan(
      rebuild.indexOf('RENAME TO `posts`'),
    );
    expect(rebuild).not.toContain('CREATE TRIGGER `posts_stamp`');

    using db = await replay();
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_audit', 'posts_stamp']);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([
      { postId: 1, action: 'created' },
      { postId: 1, action: 'stamped' },
    ]);
  });

  it('removes a trigger the schema no longer declares and warns that it is destructive', async () => {
    await writeSchema();
    await generate();

    await writeSchema({ trigger: false });
    // A single statement still ends with a breakpoint, so the file stays breakpoint-framed.
    expect(await generate()).toBe('DROP TRIGGER `posts_audit`;\n--> statement-breakpoint\n');
    expect(classifySqlMigration(await readMigration(lastFile)).kind).toBe('breakpoint-framed');
    expect(printed).toContain('− posts_audit removed drop');
    expect(printed).toContain('Removing a trigger is destructive');

    using db = await replay();
    expect(triggers(db)).toEqual([]);
  });
});

describe('trigger rows by event', { timeout: 120_000 }, () => {
  async function writeTriggers(triggers: string): Promise<void> {
    await writeFile(
      join(root, 'db/schema.ts'),
      `import { sql } from 'void/db';
import { integer, sqliteTable, sqliteTrigger, text } from 'void/schema-d1';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey(),
  title: text('title'),
});

export const audit = sqliteTable('audit', {
  postId: integer('post_id').notNull(),
  action: text('action').notNull(),
});
${triggers}`,
    );
  }

  it('writes through INSERT, UPDATE and DELETE triggers', async () => {
    await writeTriggers(`
export const postsInserted = sqliteTrigger('posts_inserted', {
  on: posts,
  timing: 'after',
  event: 'insert',
  run: ({ NEW }) => sql\`INSERT INTO \${audit} (post_id, action) VALUES (\${NEW.id}, 'inserted ' || \${NEW.title})\`,
});

export const postsUpdated = sqliteTrigger('posts_updated', {
  on: posts,
  timing: 'after',
  event: 'update',
  when: ({ NEW, OLD }) => sql\`\${NEW.title} IS NOT \${OLD.title}\`,
  run: ({ NEW, OLD }) => sql\`INSERT INTO \${audit} (post_id, action) VALUES (\${NEW.id}, 'renamed ' || \${OLD.title} || ' to ' || \${NEW.title})\`,
});

export const postsDeleted = sqliteTrigger('posts_deleted', {
  on: posts,
  timing: 'after',
  event: 'delete',
  run: ({ OLD }) => sql\`INSERT INTO \${audit} (post_id, action) VALUES (\${OLD.id}, 'deleted ' || \${OLD.title})\`,
});
`);
    await generate();

    using db = await replay();
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    db.exec("UPDATE posts SET title = 'b' WHERE id = 1");
    db.exec("UPDATE posts SET title = 'b' WHERE id = 1");
    db.exec('DELETE FROM posts WHERE id = 1');
    expect(auditRows(db)).toEqual([
      { postId: 1, action: 'deleted b' },
      { postId: 1, action: 'inserted a' },
      { postId: 1, action: 'renamed a to b' },
    ]);
  });

  it('writes through triggers built in a loop over events', async () => {
    await writeTriggers(`
export const [postInserted, postUpdated, postDeleted] = (['insert', 'update', 'delete'] as const).map(
  (event) =>
    sqliteTrigger(\`posts_\${event}\`, {
      on: posts,
      timing: 'after',
      event,
      run: (rows) => {
        const row = 'NEW' in rows ? rows.NEW : rows.OLD;
        return sql\`INSERT INTO \${audit} (post_id, action) VALUES (\${row.id}, \${sql.raw(\`'\${event}'\`)})\`;
      },
    }),
);
`);
    await generate();

    using db = await replay();
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    db.exec("UPDATE posts SET title = 'b' WHERE id = 1");
    db.exec('DELETE FROM posts WHERE id = 1');
    expect(auditRows(db)).toEqual([
      { postId: 1, action: 'delete' },
      { postId: 1, action: 'insert' },
      { postId: 1, action: 'update' },
    ]);
  });

  it('rejects a row the event does not have', async () => {
    await writeTriggers(`
export const postsInserted = sqliteTrigger('posts_inserted', {
  on: posts,
  timing: 'after',
  event: 'insert',
  run: ({ OLD }) => sql\`INSERT INTO \${audit} (post_id, action) VALUES (\${OLD.id}, 'inserted')\`,
});
`);
    // Before, generate wrote this trigger and the first insert failed with `no such column: OLD.id`.
    const { status, output } = await runVoid('db', 'generate');
    expect(status).not.toBe(0);
    expect(output).toContain('Trigger posts_inserted runs on INSERT, which has no OLD row.');
    expect(await sqlFiles()).toEqual([]);
  });
});

describe('triggers across schema files', { timeout: 120_000 }, () => {
  const POSTS_MODULE = `import { sql } from 'void/db';
import { integer, sqliteTable, sqliteTrigger, text } from 'void/schema-d1';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey(),
  title: text('title'),
});

export const audit = sqliteTable('audit', {
  postId: integer('post_id').notNull(),
  action: text('action').notNull(),
});

export const postsAudit = sqliteTrigger('posts_audit', {
  on: posts,
  timing: 'after',
  event: 'insert',
  run: ({ NEW }) => sql\`INSERT INTO \${audit} (post_id, action) VALUES (\${NEW.id}, 'created')\`,
});
`;

  it('counts a re-exported trigger once', async () => {
    await mkdir(join(root, 'db/schema'));
    await writeFile(join(root, 'db/schema/posts.ts'), POSTS_MODULE);
    await writeFile(join(root, 'db/schema/index.ts'), "export * from './posts';\n");

    expect(await generate()).toContain('CREATE TRIGGER `posts_audit` -- void:managed');
  });

  it('rejects two different triggers with the same name', async () => {
    await mkdir(join(root, 'db/schema'));
    await writeFile(join(root, 'db/schema/posts.ts'), POSTS_MODULE);
    await writeFile(
      join(root, 'db/schema/again.ts'),
      `import { sql } from 'void/db';
import { sqliteTrigger } from 'void/schema-d1';
import { posts } from './posts';

export const postsAuditAgain = sqliteTrigger('posts_audit', {
  on: posts,
  timing: 'after',
  event: 'delete',
  run: () => sql\`SELECT 1\`,
});
`,
    );

    const { status, output } = await runVoid('db', 'generate');
    expect(status).not.toBe(0);
    expect(output).toContain('Two triggers are named posts_audit. Trigger names must be unique.');
  });
});

describe('deploy drift with SQLite triggers', { timeout: 120_000 }, () => {
  it('reports a declared trigger the migrations do not create', async () => {
    await writeSchema({ trigger: false });
    await generate();
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);

    await writeSchema();
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(true);
    await generate();
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
  });
});

describe('void db push with SQLite triggers', { timeout: 120_000 }, () => {
  it('creates declared triggers and keeps hand-written ones across a rebuild', async () => {
    await writeSchema();
    await voidCli('db', 'push');
    const databasePath = resolveLocalD1Target(root).databasePath;
    {
      using db = new DatabaseSync(databasePath);
      db.exec(HAND_WRITTEN_STAMP);
    }

    await writeSchema({ action: 'inserted', title: "text('title').notNull()" });
    await voidCli('db', 'push');

    using db = new DatabaseSync(databasePath);
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_audit', 'posts_stamp']);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([
      { postId: 1, action: 'inserted' },
      { postId: 1, action: 'stamped' },
    ]);
  });

  it('keeps the triggers when drizzle-kit fails to push', async () => {
    await writeSchema();
    await voidCli('db', 'push');
    const databasePath = resolveLocalD1Target(root).databasePath;
    {
      using db = new DatabaseSync(databasePath);
      db.exec('INSERT INTO posts (id, title) VALUES (1, NULL)');
    }

    // The row with a NULL title can't move into a NOT NULL table, so the push fails.
    await writeSchema({ action: 'inserted', title: "text('title').notNull()" });
    expect((await runVoid('db', 'push')).status).not.toBe(0);

    using db = new DatabaseSync(databasePath);
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_audit']);
    db.exec("INSERT INTO posts (id, title) VALUES (2, 'b')");
    expect(auditRows(db)).toEqual([
      { postId: 1, action: 'created' },
      { postId: 2, action: 'created' },
    ]);
  });
});

describe('void db push with a trigger SQLite rejects', { timeout: 120_000 }, () => {
  it('puts the triggers back as they were', async () => {
    await writeSchema();
    await voidCli('db', 'push');
    const databasePath = resolveLocalD1Target(root).databasePath;

    // The push itself succeeds, then SQLite rejects a declared trigger.
    await writeSchema({ action: 'inserted' });
    await appendFile(
      join(root, 'db/schema.ts'),
      "\nexport const aBroken = sqliteTrigger('a_broken', { on: posts, timing: 'after', event: 'delete', run: () => sql`NOT VALID SQL` });\n",
    );
    const { status, output } = await runVoid('db', 'push');
    expect(status).not.toBe(0);
    expect(output).toContain('syntax error');

    using db = new DatabaseSync(databasePath);
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_audit']);
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([{ postId: 1, action: 'created' }]);
  });
});

describe('native D1 migrations with SQLite triggers', { timeout: 120_000 }, () => {
  it('applies generated trigger migrations through the native D1 migration runner', async () => {
    await writeSchema({ trigger: false });
    await generate();
    // A trigger-only migration holds one statement, the shape that needs the trailing breakpoint.
    await writeSchema();
    expect((await generate())?.split('--> statement-breakpoint')).toEqual([
      expect.stringMatching(/^CREATE TRIGGER `posts_audit`[\s\S]*END;\n$/),
      '\n',
    ]);
    await handWritten('stamp_posts', HAND_WRITTEN_STAMP);
    await writeSchema({ action: 'inserted' });
    await generate();
    await writeSchema({ action: 'inserted', title: "text('title').notNull()" });
    await generate();

    // Native deploys send each migration to D1's query API in one request. D1 runs SQLite, so a
    // local database stands in for it behind a fake API.
    using db = new DatabaseSync(':memory:');
    const api = createCloudflareApi({
      auth: cloudflareBearerAuth('synthetic-token'),
      baseUrl: 'https://api.cloudflare.test/client/v4',
      fetch: async (_input, init) => {
        const { sql } = JSON.parse(String(init?.body)) as { sql: string };
        const results = /^\s*SELECT/i.test(sql) ? db.prepare(sql).all() : (db.exec(sql), []);
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{ success: true, results }],
        });
      },
    });
    const applied = await applyD1Migrations(
      { api, accountId: 'account', databaseId: randomUUID() },
      { root, dir: 'db/migrations', table: 'd1_migrations' },
    );
    expect(applied).toHaveLength(5);
    expect(await sqlFiles()).toHaveLength(5);
    expect(triggers(db).map((trigger) => trigger.name)).toEqual(['posts_audit', 'posts_stamp']);
    expect(triggers(db)[0].sql).toContain('-- void:managed');
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')");
    expect(auditRows(db)).toEqual([
      { postId: 1, action: 'inserted' },
      { postId: 1, action: 'stamped' },
    ]);
  });
});
