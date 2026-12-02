import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createServer } from 'pglite-server';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { generateVoidAuthDrizzleSchema } from '../../src/auth/drizzle.ts';
import { drizzlePlugin, voidDbBundlerPlugin } from '../../src/plugin-drizzle.ts';
import { envContext } from '../../src/runtime/env/raw.ts';
import { withRuntimeEnv } from '../../src/runtime/env/runtime.ts';
import { startFakeMySqlServer } from '../helpers/fake-mysql-server.ts';
import { loadVirtualModule } from '../helpers/vite-hooks.ts';

type Dialect = 'sqlite' | 'postgresql' | 'mysql';
type Query = PromiseLike<Array<Record<string, unknown>>>;
type Db = {
  select(): { from(table: unknown): Query };
  insert(table: unknown): { values(row: Record<string, unknown>): PromiseLike<unknown> };
  $client: { end(): Promise<void> };
};
type DbModule = {
  db: Db & { query: Record<string, { findMany(): Query }> };
  createDb(client: unknown, options?: { session?: D1SessionConstraint }): Db;
};

const roots: Array<string> = [];
// The generated module imports the built runtime env; tests share the source one.
const builtEnv = JSON.stringify(fileURLToPath(import.meta.resolve('#self/_env')));
const sourceEnv = JSON.stringify(new URL('../../src/runtime/env/runtime.ts', import.meta.url).href);

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// drizzle-orm 1.0 moved casing into the schema: `snakeCase.table` names the columns that a
// table declares without a name. It replaces Void's removed `database.casing`.
const SCHEMAS: Record<Dialect, (core: string) => string> = {
  sqlite: (core) => `import { integer, snakeCase, text } from ${core};
export const users = snakeCase.table('users', {
  id: integer().primaryKey(),
  firstName: text().notNull(),
  createdAt: integer().notNull(),
});
`,
  postgresql: (core) => `import { integer, snakeCase, text } from ${core};
export const users = snakeCase.table('users', {
  id: integer().primaryKey(),
  firstName: text().notNull(),
  createdAt: integer().notNull(),
});
`,
  mysql: (core) => `import { int, snakeCase, varchar } from ${core};
export const users = snakeCase.table('users', {
  id: int().primaryKey(),
  firstName: varchar({ length: 255 }).notNull(),
  createdAt: int().notNull(),
});
`,
};

const CORES: Record<Dialect, string> = {
  sqlite: 'drizzle-orm/sqlite-core',
  postgresql: 'drizzle-orm/pg-core',
  mysql: 'drizzle-orm/mysql-core',
};

/** A project whose schema declares its columns without names, for `snakeCase.table` to name. */
function createRoot(dialect: Dialect): string {
  const root = mkdtempSync(join(tmpdir(), 'void-db-casing-'));
  roots.push(root);
  mkdirSync(join(root, 'db'));
  writeFileSync(
    join(root, 'db', 'schema.ts'),
    SCHEMAS[dialect](JSON.stringify(import.meta.resolve(CORES[dialect]))),
  );
  return root;
}

function loadSource(root: string, dialect: Dialect): string {
  const plugin = drizzlePlugin(root, false, dialect);
  return loadVirtualModule(plugin.load, '\0virtual:void-db');
}

/** Load the app's generated `void/db` with drizzle's real drivers. */
async function loadDb(root: string, dialect: Dialect) {
  const code = loadSource(root, dialect);
  expect(code).toContain(builtEnv);
  writeFileSync(join(root, 'virtual-db.mjs'), code.replace(builtEnv, sourceEnv));
  const module = (await import(
    `${pathToFileURL(join(root, 'virtual-db.mjs')).href}?test=${crypto.randomUUID()}`
  )) as DbModule;
  const { users } = (await import(pathToFileURL(join(root, 'db', 'schema.ts')).href)) as {
    users: unknown;
  };
  return { ...module, users };
}

const ADA = { id: 1, firstName: 'Ada', createdAt: 1815 };

describe('void/db with snakeCase.table schemas', () => {
  it('queries snake_case columns on D1', async () => {
    const root = createRoot('sqlite');
    const { db, createDb, users } = await loadDb(root, 'sqlite');
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: 'export default { fetch() { return new Response("ok") } }',
        d1Databases: ['DB'],
      }),
    );
    try {
      const binding = (await miniflare.getBindings()).DB as D1Database;
      await binding
        .prepare(
          'CREATE TABLE users (id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, created_at INTEGER NOT NULL)',
        )
        .run();

      const rows = await withRuntimeEnv({ DB: binding }, async () => {
        await db.insert(users).values(ADA);
        return db.select().from(users);
      });

      expect(rows).toEqual([ADA]);
      // `db.query` lists every table of the schema, built with `defineRelations`.
      expect(
        await withRuntimeEnv({ DB: binding }, async () => await db.query.users.findMany()),
      ).toEqual([ADA]);
      // Outside a request, such as in a cron job or at startup, `db` reads from the primary.
      expect(await envContext.run({ DB: binding }, () => db.select().from(users))).toEqual([ADA]);
      expect(await createDb(binding).select().from(users)).toEqual([ADA]);
      expect(await createDb(binding, { session: 'first-primary' }).select().from(users)).toEqual([
        ADA,
      ]);
      expect(
        (await binding.prepare('SELECT first_name, created_at FROM users').all()).results,
      ).toEqual([{ first_name: 'Ada', created_at: 1815 }]);
    } finally {
      await miniflare.dispose();
    }
  }, 30_000);

  it('queries snake_case columns on PostgreSQL', async () => {
    const root = createRoot('postgresql');
    const { db, createDb, users } = await loadDb(root, 'postgresql');
    const pglite = new PGlite();
    await pglite.waitReady;
    await pglite.exec(
      'CREATE TABLE users (id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, created_at INTEGER NOT NULL);',
    );
    const server = createServer(pglite);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `postgresql://postgres@127.0.0.1:${(server.address() as AddressInfo).port}/postgres`;
    try {
      const rows = await withRuntimeEnv({ DATABASE_URL: url }, async () => {
        try {
          await db.insert(users).values(ADA);
          return await db.select().from(users);
        } finally {
          await db.$client.end();
        }
      });
      expect(rows).toEqual([ADA]);

      const direct = createDb(url);
      try {
        expect(await direct.select().from(users)).toEqual([ADA]);
      } finally {
        await direct.$client.end();
      }
      const stored = await pglite.query('SELECT first_name, created_at FROM users');
      expect(stored.rows).toEqual([{ first_name: 'Ada', created_at: 1815 }]);
    } finally {
      server.close();
      await once(server, 'close');
      await pglite.close();
    }
  }, 30_000);

  it('queries snake_case columns on MySQL', async () => {
    const root = createRoot('mysql');
    const { db, createDb, users } = await loadDb(root, 'mysql');
    const queries: Array<string> = [];
    const mysql = await startFakeMySqlServer((sql) => {
      queries.push(sql);
      return [{ id: 1, first_name: 'Ada', created_at: 1815 }];
    });
    const url = `mysql://void@127.0.0.1:${mysql.port}/app`;
    try {
      const rows = await withRuntimeEnv(
        { DATABASE_URL: url },
        async () => await db.select().from(users),
      );
      expect(rows).toEqual([ADA]);
      expect(await createDb(url).select().from(users)).toEqual([ADA]);
      expect(queries).toEqual([
        'select `id`, `first_name`, `created_at` from `users`',
        'select `id`, `first_name`, `created_at` from `users`',
      ]);
    } finally {
      await mysql.close();
    }
  });

  // Better Auth's adapter queries through the app's `db`: its tables keep their own names.
  it('keeps the column names that the Better Auth tables declare', async () => {
    const root = createRoot('sqlite');
    const { createDb, users } = await loadDb(root, 'sqlite');
    writeFileSync(
      join(root, 'db', 'auth.ts'),
      generateVoidAuthDrizzleSchema({ dialect: 'sqlite', providers: ['email'] }).replace(
        '"void/schema-d1"',
        JSON.stringify(import.meta.resolve(CORES.sqlite)),
      ),
    );
    const { userTable } = (await import(pathToFileURL(join(root, 'db', 'auth.ts')).href)) as {
      userTable: unknown;
    };
    const db = createDb({ withSession: () => ({}) });
    const sql = (table: unknown) =>
      (db.select().from(table) as unknown as { toSQL(): { sql: string } }).toSQL().sql;

    expect(sql(users)).toBe('select "id", "first_name", "created_at" from "users"');
    expect(sql(userTable)).toContain('"emailVerified", "image", "createdAt", "updatedAt"');
  });

  it.each(['sqlite', 'postgresql', 'mysql'] as const)(
    'passes the schema relations and no casing to the %s client',
    (dialect) => {
      const code = loadSource(createRoot(dialect), dialect);
      expect(code).not.toContain('casing:');
      expect(code).not.toContain('schema,');
      expect(code).toContain('(__voidRelations ??= __voidSchemaRelations(schema))');
      expect(code).toContain('relations');
    },
  );

  it('passes the relations in bundles outside the Vite plugins', () => {
    const root = createRoot('postgresql');
    const plugin = voidDbBundlerPlugin(root, { config: { database: { dialect: 'pg' } } });
    const load = plugin.load as (id: string) => string;
    const code = load('\0virtual:void-db');
    expect(code).toContain(
      `import { drizzle } from ${JSON.stringify(fileURLToPath(import.meta.resolve('drizzle-orm/node-postgres')))};`,
    );
    expect(code).toContain(
      'drizzle({ client: requestPool(getPool), relations: __voidGetRelations() })',
    );
    expect(code).toContain('drizzle(connectionString, { relations: __voidGetRelations() })');
  });

  it('uses the relations that the schema exports', async () => {
    const root = createRoot('sqlite');
    const core = JSON.stringify(import.meta.resolve(CORES.sqlite));
    const orm = JSON.stringify(import.meta.resolve('drizzle-orm'));
    writeFileSync(
      join(root, 'db', 'schema.ts'),
      `import { defineRelations } from ${orm};
import { integer, snakeCase, text } from ${core};
export const users = snakeCase.table('users', { id: integer().primaryKey(), firstName: text().notNull() });
export const posts = snakeCase.table('posts', { id: integer().primaryKey(), authorId: integer().notNull() });
export const relations = defineRelations({ users, posts }, (r) => ({
  users: { posts: r.many.posts({ from: r.users.id, to: r.posts.authorId }) },
}));
`,
    );
    const { createDb } = await loadDb(root, 'sqlite');
    const db = createDb({ withSession: () => ({}) }) as unknown as {
      query: { users: { findMany(config: unknown): { toSQL(): { sql: string } } } };
    };
    expect(db.query.users.findMany({ with: { posts: true } }).toSQL().sql).toContain('"posts"');
  });
});
