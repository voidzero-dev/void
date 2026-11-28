import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { createServer } from 'pglite-server';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { getLocalD1Target } from '../../src/cli/db.ts';

const cli = fileURLToPath(new URL('../../dist/cli/cli.mjs', import.meta.url));
const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const exec = promisify(execFile);
const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function project(config: Record<string, unknown>): string {
  const root = createPackageFixtureDir(packageRoot, 'db-push-');
  roots.push(root);
  mkdirSync(join(root, 'db'));
  writeFileSync(join(root, 'void.json'), JSON.stringify(config));
  return root;
}

function command(root: string, action: 'generate' | 'migrate' | 'push') {
  return exec(process.execPath, [cli, 'db', action], { cwd: root, timeout: 30_000 });
}

describe('void db push with Better Auth', { timeout: 60_000 }, () => {
  it('preserves migrated auth tables and rows when adding a PGlite column', async () => {
    const root = project({ database: 'pg', auth: { providers: ['email'] } });
    const schema = join(root, 'db/schema.ts');
    const schemaSource = (
      extra = '',
    ) => `import { integer, pgTable, text } from 'drizzle-orm/pg-core';
export const items = pgTable('items', { id: integer('id').primaryKey()${extra} });
`;
    writeFileSync(schema, schemaSource());

    const db = new PGlite();
    const server = createServer(db);
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      writeFileSync(
        join(root, '.env'),
        `DATABASE_URL=postgresql://postgres@127.0.0.1:${port}/postgres\n`,
      );
      await command(root, 'generate');
      await command(root, 'migrate');
      await db.exec(`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
        VALUES ('one', 'Ada', 'ada@example.invalid', false, now(), now());`);
      writeFileSync(schema, schemaSource(", label: text('label')"));

      await command(root, 'push');

      expect(
        (
          await db.query(`SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'items' ORDER BY ordinal_position`)
        ).rows,
      ).toEqual([{ column_name: 'id' }, { column_name: 'label' }]);
      expect((await db.query('SELECT id, email FROM "user"')).rows).toEqual([
        { id: 'one', email: 'ada@example.invalid' },
      ]);
      expect(
        (await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows,
      ).toEqual(
        expect.arrayContaining(
          ['user', 'account', 'session', 'verification'].map((tablename) => ({ tablename })),
        ),
      );
    } finally {
      server.close();
      await once(server, 'close');
      await db.close();
    }
  });

  it('creates auth tables when the app has no database schema', async () => {
    const root = project({ auth: { providers: ['email'] } });

    await command(root, 'push');

    const db = new DatabaseSync(getLocalD1Target(root).databasePath);
    try {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual(
        expect.arrayContaining(
          ['user', 'account', 'session', 'verification'].map((name) => ({ name })),
        ),
      );
    } finally {
      db.close();
    }
  });

  it('exits before Drizzle Kit when auth.ts throws', async () => {
    const root = project({ auth: { providers: ['email'] } });
    writeFileSync(
      join(root, 'db/schema.ts'),
      `import { integer, sqliteTable } from 'drizzle-orm/sqlite-core';
export const items = sqliteTable('items', { id: integer('id').primaryKey() });
`,
    );
    writeFileSync(
      join(root, 'auth.ts'),
      "import { defineAuth } from 'void/auth';\nthrow new Error('auth fixture failed');\n",
    );

    await expect(command(root, 'push')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('auth fixture failed'),
    });
    expect(existsSync(join(root, '.void/drizzle.config.json'))).toBe(false);
  });
});
