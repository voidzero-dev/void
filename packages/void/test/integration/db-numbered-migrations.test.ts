import { once } from 'node:events';
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { createServer as createPostgresServer } from 'pglite-server';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { createTestPostgres } from '../../../../test/postgres.ts';
import { getLocalD1Target } from '../../src/cli/db.ts';
import { drizzleKitBin } from '../../src/cli/yarn-pnp.ts';
import { openSqliteDatabase } from '../../src/migrations/runner.ts';

const packageRoot = join(import.meta.dirname, '../..');
const DIALECTS = {
  sqlite: { module: 'sqlite-core', table: 'sqliteTable' },
  pg: { module: 'pg-core', table: 'pgTable' },
};
type Dialect = keyof typeof DIALECTS;
type LocalDatabase = {
  /** Points the project at a new, empty database. */
  create(): Promise<void>;
  query(sql: string): Promise<Array<Record<string, unknown>>>;
  stop(): Promise<void>;
};

let root: string;
const migrationsDir = () => join(root, 'db/migrations');

beforeEach(async () => {
  root = await createPackageFixtureDir(packageRoot, 'db-numbered-');
  await mkdir(join(root, 'db'));
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = (args: Array<string>) =>
  spawnAsync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      USERPROFILE: root,
      CI: '1',
      NO_COLOR: '1',
    },
  });

/** The built CLI. */
async function runVoid(...args: Array<string>): Promise<string> {
  const { status, stdout, stderr } = await run([join(packageRoot, 'dist/cli/cli.mjs'), ...args]);
  expect(status, stdout + stderr).toBe(0);
  return stdout + stderr;
}

async function writeSchema(dialect: Dialect, columns: Array<string>): Promise<void> {
  const { module, table } = DIALECTS[dialect];
  const fields = columns.map((name) => `${name}: text('${name}')`).join(', ');
  await writeFile(join(root, 'void.json'), JSON.stringify({ database: { dialect } }));
  await writeFile(
    join(root, 'db/schema.ts'),
    `import { ${table}, text } from 'drizzle-orm/${module}';\n` +
      `export const users = ${table}('users', { ${fields} });\n`,
  );
}

/** Drizzle's default names, which Void used before timestamps: `0000_name.sql`. */
async function generateNumbered(dialect: Dialect, name: string): Promise<void> {
  const config = join(root, 'numbered.config.json');
  await writeFile(
    config,
    JSON.stringify({
      dialect: dialect === 'pg' ? 'postgresql' : dialect,
      schema: './db/schema.ts',
      out: './db/migrations',
      migrations: { prefix: 'index' },
    }),
  );
  const { status, stdout, stderr } = await run([
    drizzleKitBin,
    'generate',
    '--config',
    config,
    '--name',
    name,
  ]);
  expect(status, stdout + stderr).toBe(0);
}

const migrationFiles = async () =>
  (await readdir(migrationsDir())).filter((name) => name.endsWith('.sql')).sort();

async function journalTags(): Promise<Array<string>> {
  const journal = JSON.parse(await readFile(join(migrationsDir(), 'meta/_journal.json'), 'utf8'));
  return (journal as { entries: Array<{ tag: string }> }).entries.map(({ tag }) => `${tag}.sql`);
}

const sqlite: LocalDatabase = {
  create: async () => {
    await rm(join(root, '.void'), { recursive: true, force: true });
  },
  query: async (sql) => {
    const database = await openSqliteDatabase(getLocalD1Target(root).databasePath);
    try {
      return database.prepare<Record<string, unknown>>(sql).all();
    } finally {
      database.close();
    }
  },
  stop: async () => {},
};

function postgres(): LocalDatabase {
  let database: PGlite | undefined;
  let server: ReturnType<typeof createPostgresServer> | undefined;
  const stop = async () => {
    server?.close();
    await database?.close();
  };
  return {
    create: async () => {
      await stop();
      database = await createTestPostgres();
      server = createPostgresServer(database, { logLevel: 0 });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      await writeFile(
        join(root, '.env'),
        `DATABASE_URL="postgresql://postgres@127.0.0.1:${port}/postgres"\n`,
      );
    },
    query: async (sql) => (await database!.query<Record<string, unknown>>(sql)).rows,
    stop,
  };
}

describe('migrations with a number instead of a timestamp', { timeout: 120_000 }, () => {
  it.each([
    ['sqlite', () => sqlite],
    ['pg', postgres],
  ] as const)('%s: run before new ones, once each', async (dialect, start) => {
    const database = start();
    const applied = async () => {
      const rows = await database.query('SELECT name FROM _void_migrations ORDER BY name');
      return rows.map(({ name }) => name);
    };
    const notes = async () => (await database.query('SELECT * FROM users')).length;
    try {
      await writeSchema(dialect, ['name']);
      await generateNumbered(dialect, 'create');
      await writeSchema(dialect, ['name', 'email']);
      await generateNumbered(dialect, 'email');
      const numbered = ['0000_create.sql', '0001_email.sql'];
      expect(await migrationFiles()).toEqual(numbered);
      await writeFile(
        join(migrationsDir(), numbered[1]),
        `${await readFile(join(migrationsDir(), numbered[1]), 'utf8')}\n--> statement-breakpoint\n` +
          "INSERT INTO users (name, email) VALUES ('Ada', 'ada@example.com');\n",
      );
      await database.create();
      await runVoid('db', 'migrate');
      expect(await applied()).toEqual(numbered);

      // The new file depends on both older ones: it adds a column to the table with its row.
      await writeSchema(dialect, ['name', 'email', 'city']);
      await runVoid('db', 'generate');
      const files = await migrationFiles();
      expect(files).toEqual([...numbered, expect.stringMatching(/^20\d{12}_.+\.sql$/)]);
      expect(await journalTags()).toEqual(files);
      await runVoid('db', 'status');

      await runVoid('db', 'migrate');
      expect(await applied()).toEqual(files);
      expect(await database.query('SELECT name, email, city FROM users')).toEqual([
        { name: 'Ada', email: 'ada@example.com', city: null },
      ]);

      await database.create();
      await runVoid('db', 'migrate');
      await runVoid('db', 'migrate');
      expect(await applied()).toEqual(files);
      expect(await notes()).toBe(1);

      // Drizzle continues from the snapshots of the numbered files.
      await runVoid('db', 'generate');
      expect(await migrationFiles()).toEqual(files);
    } finally {
      await database.stop();
    }
  });

  it('run in the order of their names as text, which `void db status` shows', async () => {
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: { dialect: 'sqlite' } }));
    await mkdir(migrationsDir());
    await writeFile(join(migrationsDir(), '1_create.sql'), 'CREATE TABLE users (name TEXT);\n');
    await writeFile(join(migrationsDir(), '3_add.sql'), 'CREATE TABLE notes (body TEXT);\n');
    await runVoid('gen', 'migration', 'insert');
    const added = (await migrationFiles()).find((name) => name.endsWith('_insert.sql'))!;
    await writeFile(join(migrationsDir(), added), "INSERT INTO notes VALUES ('one');\n");
    const listed = async () =>
      [...(await runVoid('db', 'status')).matchAll(/\S+\.sql(?= +local:)/g)].map(([name]) => name);
    expect(await listed()).toEqual(['1_create.sql', added, '3_add.sql']);

    await rename(join(migrationsDir(), added), join(migrationsDir(), '4_insert.sql'));
    const renamed = ['1_create.sql', '3_add.sql', '4_insert.sql'];
    expect(await listed()).toEqual(renamed);
    await runVoid('db', 'migrate');
    expect(await sqlite.query('SELECT body FROM notes')).toEqual([{ body: 'one' }]);
  });
});
