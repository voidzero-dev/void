import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { drizzleKitArgs } from '../../src/cli/yarn-pnp.ts';
import { generateValidatedSqliteMigrations } from '../../src/drizzle/generate.ts';
import { collectMigrations } from '../../src/migrations/collect.ts';
import { openMigrationValidationDatabase } from '../../src/migrations/sqlite-validation.ts';

const roots: Array<string> = [];
function fixture(): string {
  const root = mkdtempSync(packageFixturePath(import.meta.dirname, 'tmp-drizzle-generate-'));
  roots.push(root);
  return root;
}

function files(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [
        join(entry.parentPath, entry.name),
        readFileSync(join(entry.parentPath, entry.name)).toString('base64'),
      ]),
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('SQLite migration generation', () => {
  // This exercises three Drizzle Kit CLI runs, which can exceed the default timeout on Windows CI.
  // drizzle-kit 0.x copied a newly added column from the old table in such a rebuild, which the
  // validation refused; drizzle-kit 1.0 copies only the old columns.
  it('accepts the table rebuild drizzle-kit 1.0 generates when a column is added with it', async () => {
    const root = fixture();
    const migrations = join(root, 'migrations');
    const schema = join(root, 'schema.ts');
    const config = join(root, 'drizzle.config.mjs');
    writeFileSync(
      config,
      `export default ${JSON.stringify({ dialect: 'sqlite', schema: './schema.ts', out: './migrations' })};\n`,
    );
    const generate = () => {
      execFileSync(process.execPath, drizzleKitArgs(root, ['generate', '--config', config]), {
        cwd: root,
        stdio: 'pipe',
      });
    };
    const schemaSource = (columns: string) => `
      import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
      export const session = sqliteTable('session', {
        id: text('id').primaryKey(), ${columns}
      });
    `;
    writeFileSync(schema, schemaSource("token: text('token').default('legacy'),"));
    await generateValidatedSqliteMigrations(migrations, generate);
    expect(collectMigrations(migrations)[0]?.sql).toContain('CREATE TABLE `session`');

    // Removing a default forces a table rebuild while Better Auth adds impersonatedBy.
    writeFileSync(
      schema,
      schemaSource("token: text('token'), impersonatedBy: text('impersonatedBy'),"),
    );
    await generateValidatedSqliteMigrations(migrations, generate);
    const rebuild = collectMigrations(migrations)[1]?.sql;
    expect(rebuild).toContain('INSERT INTO `__new_session`(`id`, `token`) SELECT `id`, `token`');
    const db = await openMigrationValidationDatabase(collectMigrations(migrations));
    try {
      expect(db.prepare('PRAGMA table_info(session)').all()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'impersonatedBy' }),
          expect.objectContaining({ name: 'token', dflt_value: null }),
        ]),
      );
    } finally {
      db.close();
    }
  }, 20_000);

  it('leaves existing invalid history untouched and explains why regenerating cannot fix it', async () => {
    const root = fixture();
    mkdirSync(join(root, '0000'));
    writeFileSync(join(root, '0000', 'migration.sql'), 'CREATE TABLE session (id TEXT);');
    mkdirSync(join(root, '0001'));
    writeFileSync(join(root, '0001', 'migration.sql'), 'SELECT "impersonatedBy" FROM session;');
    const before = files(root);
    const generate = vi.fn();
    await expect(generateValidatedSqliteMigrations(root, generate)).rejects.toThrow(
      /Repair the unapplied migration/,
    );
    expect(generate).not.toHaveBeenCalled();
    expect(files(root)).toEqual(before);
  });

  it('restores original bytes when the generator fails after changing metadata', async () => {
    const root = fixture();
    const existing = join(root, '20260101000000_init');
    mkdirSync(existing);
    writeFileSync(join(existing, 'migration.sql'), 'CREATE TABLE a (id integer);');
    writeFileSync(join(existing, 'snapshot.json'), '{"id":"a"}\n');
    writeFileSync(join(root, 'README.md'), 'Keep custom files.\n');
    const before = files(root);
    await expect(
      generateValidatedSqliteMigrations(root, () => {
        writeFileSync(join(existing, 'snapshot.json'), '{}');
        mkdirSync(join(root, '20260102000000_next'));
        writeFileSync(join(root, '20260102000000_next', 'snapshot.json'), '{}');
        throw new Error('generator failed');
      }),
    ).rejects.toThrow(/previous migrations and snapshots were restored/);
    expect(existsSync(join(root, '20260102000000_next'))).toBe(false);
    expect(files(root)).toEqual(before);
  });

  it('removes newly created migration artifacts after a failed initial generation', async () => {
    const root = join(fixture(), 'migrations');
    await expect(
      generateValidatedSqliteMigrations(root, () => {
        mkdirSync(join(root, '0000'), { recursive: true });
        writeFileSync(join(root, '0000', 'migration.sql'), 'INVALID SQL;');
      }),
    ).rejects.toThrow(/0000\/migration\.sql/);
    expect(existsSync(root)).toBe(false);
  });
});
