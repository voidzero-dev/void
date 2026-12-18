import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cloudflareBearerAuth, createCloudflareApi } from '@void/deploy-cloudflare/api';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  applyD1Migrations,
  listD1MigrationFiles,
  listPendingD1Migrations,
} from '../../src/cli/cloudflare-d1-migrations.ts';

const roots: Array<string> = [];

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-d1-migrations-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

/** A D1 database behind the query API that only understands the migrations table. */
function fakeD1(applied: Array<string>, fail?: string) {
  const statements: Array<string> = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acc/d1/database/db-1/query',
    );
    const { sql } = JSON.parse(String(init?.body)) as { sql: string };
    statements.push(sql);
    if (fail && sql.includes(fail)) {
      return Response.json(
        { success: false, errors: [{ code: 7500, message: 'near "BROKEN": syntax error' }] },
        { status: 400 },
      );
    }
    const inserted = /values \('(.*)'\);$/.exec(sql);
    if (inserted?.[1]) {
      applied.push(inserted[1].replaceAll("''", "'"));
    }
    const results = sql.startsWith('SELECT')
      ? applied.map((name, id) => ({ id: id + 1, name }))
      : [];
    return Response.json({ success: true, errors: [], result: [{ success: true, results }] });
  };
  return {
    statements,
    target: {
      api: createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch }),
      accountId: 'acc',
      databaseId: 'db-1',
    },
  };
}

describe('D1 migrations', () => {
  it('orders files by numeric prefix like cf and Wrangler', async () => {
    const root = await project({
      'migrations/10_c.sql': '',
      'migrations/2_b.sql': '',
      'migrations/0001_a.sql': '',
      'migrations/notes.sql': '',
      'migrations/readme.md': '',
    });
    expect(listD1MigrationFiles({ root })).toEqual([
      '0001_a.sql',
      '2_b.sql',
      '10_c.sql',
      'notes.sql',
    ]);
  });

  it('finds nested Drizzle migrations with a pattern', async () => {
    const root = await project({
      'drizzle/0001_init/migration.sql': '',
      'drizzle/0000_first/migration.sql': '',
      'drizzle/0000_first/snapshot.json': '',
    });
    expect(
      listD1MigrationFiles({ root, dir: 'drizzle', pattern: 'drizzle/*/migration.sql' }),
    ).toEqual(['0000_first/migration.sql', '0001_init/migration.sql']);
  });

  it('creates the table cf and Wrangler use and lists only unapplied files', async () => {
    const root = await project({ 'migrations/0001_a.sql': '', 'migrations/0002_b.sql': '' });
    const d1 = fakeD1(['0001_a.sql']);
    await expect(listPendingD1Migrations(d1.target, { root })).resolves.toEqual(['0002_b.sql']);
    expect(d1.statements[0]).toBe(`CREATE TABLE IF NOT EXISTS "d1_migrations"(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`);
  });

  it('applies each migration with its record in one query, normalizing CRLF', async () => {
    const root = await project({
      'migrations/0001_a.sql': 'CREATE TABLE a (x);\r\n',
      "migrations/0002_o'b.sql": 'CREATE TABLE b (x);',
    });
    const d1 = fakeD1([]);
    await expect(
      applyD1Migrations(d1.target, { root, table: 'migrations "log"' }),
    ).resolves.toEqual(['0001_a.sql', "0002_o'b.sql"]);
    expect(d1.statements.slice(2)).toEqual([
      'CREATE TABLE a (x);\n\nINSERT INTO "migrations ""log""" (name)\nvalues (\'0001_a.sql\');',
      'CREATE TABLE b (x);\nINSERT INTO "migrations ""log""" (name)\nvalues (\'0002_o\'\'b.sql\');',
    ]);
  });

  it('stops at the first failing migration', async () => {
    const root = await project({
      'migrations/0001_a.sql': 'BROKEN;',
      'migrations/0002_b.sql': 'CREATE TABLE b (x);',
    });
    const d1 = fakeD1([], 'BROKEN');
    await expect(applyD1Migrations(d1.target, { root })).rejects.toThrow(
      'D1 migration 0001_a.sql failed: Cloudflare API error: near "BROKEN": syntax error',
    );
    expect(d1.statements.some((sql) => sql.includes('0002_b.sql'))).toBe(false);
  });
});
