import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { generateValidatedSqliteMigrations } from '../../src/drizzle/generate.ts';
import { collectMigrations } from '../../src/migrations/collect.ts';
import { openMigrationValidationDatabase } from '../../src/migrations/sqlite-validation.ts';

// These cases have no triggers; the trigger cases run `void db generate` in db-triggers-d1.test.ts.
const noTriggers = {
  declared: () => [],
  generateCustom: () => {
    throw new Error('unexpected custom migration');
  },
};

const roots: Array<string> = [];
async function fixture(): Promise<string> {
  const root = await mkdtemp(
    await packageFixturePath(import.meta.dirname, 'tmp-drizzle-generate-'),
  );
  roots.push(root);
  return root;
}

async function files(root: string): Promise<Record<string, string>> {
  return Object.fromEntries(
    await Promise.all(
      (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map(async (entry): Promise<[string, string]> => [
          join(entry.parentPath, entry.name),
          (await readFile(join(entry.parentPath, entry.name))).toString('base64'),
        ]),
    ),
  );
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('SQLite migration generation', () => {
  // This exercises three Drizzle Kit CLI runs, which can exceed the default timeout on Windows CI.
  it('rolls back SQL, journal and snapshots when Drizzle copies a newly added column from the old table', async () => {
    const root = await fixture();
    const migrations = join(root, 'migrations');
    const schema = join(root, 'schema.ts');
    const config = join(root, 'drizzle.config.json');
    await writeFile(
      config,
      JSON.stringify({ dialect: 'sqlite', schema: './schema.ts', out: './migrations' }),
    );
    const generate = () => {
      execFileSync(
        process.execPath,
        [
          join(fileURLToPath(import.meta.resolve('drizzle-kit')), '..', 'bin.cjs'),
          'generate',
          '--config',
          config,
        ],
        { cwd: root, stdio: 'pipe' },
      );
    };
    const schemaSource = (columns: string) => `
      import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
      export const session = sqliteTable('session', {
        id: text('id').primaryKey(), ${columns}
      });
    `;
    await writeFile(schema, schemaSource("token: text('token').default('legacy'),"));
    await generateValidatedSqliteMigrations(migrations, generate, noTriggers);
    expect(collectMigrations(migrations)[0]?.sql).toContain('CREATE TABLE `session`');
    const before = await files(migrations);

    // Removing a default forces a table rebuild while Better Auth adds impersonatedBy.
    await writeFile(
      schema,
      schemaSource("token: text('token'), impersonatedBy: text('impersonatedBy'),"),
    );
    await expect(
      generateValidatedSqliteMigrations(migrations, generate, noTriggers),
    ).rejects.toThrow(/impersonatedBy/);
    expect(await files(migrations)).toEqual(before);

    // A subsequent additive change must still generate from the ORIGINAL snapshot.
    await writeFile(
      schema,
      schemaSource(
        "token: text('token').default('legacy'), impersonatedBy: text('impersonatedBy'),",
      ),
    );
    await generateValidatedSqliteMigrations(migrations, generate, noTriggers);
    const db = openMigrationValidationDatabase(collectMigrations(migrations));
    try {
      expect(db.prepare('PRAGMA table_info(session)').all()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'impersonatedBy' }),
          expect.objectContaining({ name: 'token', dflt_value: "'legacy'" }),
        ]),
      );
    } finally {
      db.close();
    }
  }, 20_000);

  it('leaves existing invalid history untouched and explains why regenerating cannot fix it', async () => {
    const root = await fixture();
    await writeFile(join(root, '0000.sql'), 'CREATE TABLE session (id TEXT);');
    await writeFile(join(root, '0001.sql'), 'SELECT "impersonatedBy" FROM session;');
    const before = await files(root);
    const generate = vi.fn();
    await expect(generateValidatedSqliteMigrations(root, generate, noTriggers)).rejects.toThrow(
      /Repair the unapplied migration/,
    );
    expect(generate).not.toHaveBeenCalled();
    expect(await files(root)).toEqual(before);
  });

  it('restores original bytes when the generator fails after changing metadata', async () => {
    const root = await fixture();
    const meta = join(root, 'meta');
    await mkdir(meta);
    const journal = join(meta, '_journal.json');
    await writeFile(journal, '{"entries":[]}\n');
    await writeFile(join(root, 'README.md'), 'Keep custom files.\n');
    const before = await files(root);
    await expect(
      generateValidatedSqliteMigrations(
        root,
        () => {
          writeFileSync(journal, '{}');
          writeFileSync(join(meta, '0000_snapshot.json'), '{}');
          throw new Error('generator failed');
        },
        noTriggers,
      ),
    ).rejects.toThrow(/previous SQL, snapshots and journal were restored/);
    expect(await files(root)).toEqual(before);
  });

  it('stops when the migration would still delete rows of a related table', async () => {
    const root = await fixture();
    await writeFile(
      join(root, '0000.sql'),
      `CREATE TABLE users (id INTEGER PRIMARY KEY);
CREATE TABLE posts (id INTEGER PRIMARY KEY, userId INTEGER REFERENCES users(id) ON DELETE CASCADE);`,
    );
    const before = await files(root);
    await expect(
      generateValidatedSqliteMigrations(
        root,
        // drizzle-kit doesn't name the schema, so Void doesn't recognize this rebuild.
        () =>
          writeFileSync(
            join(root, '0001.sql'),
            `CREATE TABLE new_users (id INTEGER PRIMARY KEY, name TEXT);
--> statement-breakpoint
INSERT INTO new_users (id) SELECT id FROM users;
--> statement-breakpoint
DROP TABLE main.users;
--> statement-breakpoint
ALTER TABLE new_users RENAME TO users;`,
          ),
        noTriggers,
      ),
    ).rejects.toThrow(/0001\.sql drops users: deletes rows in posts/);
    expect(await files(root)).toEqual(before);
  });

  it('removes newly created migration artifacts after a failed initial generation', async () => {
    const root = join(await fixture(), 'migrations');
    await expect(
      generateValidatedSqliteMigrations(
        root,
        () => {
          mkdirSync(root);
          writeFileSync(join(root, '0000.sql'), 'INVALID SQL;');
        },
        noTriggers,
      ),
    ).rejects.toThrow(/0000.sql/);
    expect(await pathExists(root)).toBe(false);
  });
});
