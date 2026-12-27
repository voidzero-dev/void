import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const packageRoot = join(import.meta.dirname, '../..');
let root: string;

beforeEach(async () => {
  root = await createPackageFixtureDir(packageRoot, 'db-status-cli-');
  await mkdir(join(root, 'db'), { recursive: true });
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The built CLI as in CI: no login, no database, no terminal. */
async function runVoid(...args: Array<string>) {
  const result = await spawnAsync(
    process.execPath,
    [join(packageRoot, 'dist/cli/cli.mjs'), ...args],
    {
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
    },
  );
  expect(result.error).toBeUndefined();
  return { status: result.status, output: result.stdout + result.stderr };
}

const migrationsDir = () => join(root, 'db/migrations');

async function readMigrations(): Promise<Record<string, string>> {
  const entries = await readdir(migrationsDir(), { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries<string>(
    await Promise.all(files.map(async (file) => [file, await readFile(file, 'utf8')] as const)),
  );
}

const TABLES = {
  sqlite: { module: 'sqlite-core', table: 'sqliteTable' },
  pg: { module: 'pg-core', table: 'pgTable' },
  mysql: { module: 'mysql-core', table: 'mysqlTable' },
};

async function writeSchema(dialect: keyof typeof TABLES, columns: Array<string>): Promise<void> {
  const { module, table } = TABLES[dialect];
  const fields = columns.map((name) => `${name}: text('${name}')`).join(', ');
  await writeFile(join(root, 'void.json'), JSON.stringify({ database: { dialect } }));
  await writeFile(
    join(root, 'db/schema.ts'),
    `import { ${table}, text } from 'drizzle-orm/${module}';\n` +
      `export const users = ${table}('users', { ${fields} });\n`,
  );
}

describe('void db status', { timeout: 90_000 }, () => {
  it.each(['sqlite', 'pg', 'mysql'] as const)(
    '%s: fails for a schema change without a migration, and changes no migration',
    async (dialect) => {
      await writeSchema(dialect, ['name']);
      const none = await runVoid('db', 'status');
      expect(none.output).toContain('No migration files found');
      expect(none.output).toContain('Run `void db generate`');
      expect(none.status).toBe(1);

      expect((await runVoid('db', 'generate')).status).toBe(0);
      const pending = await runVoid('db', 'status');
      expect(pending.output).toContain('1 migration');
      expect(pending.output).not.toContain('void db generate');
      expect(pending.status).toBe(0);

      await writeSchema(dialect, ['name', 'email']);
      const before = await readMigrations();
      const drift = await runVoid('db', 'status');
      expect(drift.output).toContain('Run `void db generate`');
      expect(drift.status).toBe(1);
      expect(await readMigrations()).toEqual(before);
    },
  );

  it('fails for a destructive migration that is not allowed', async () => {
    await mkdir(migrationsDir(), { recursive: true });
    await writeFile(join(migrationsDir(), '0001_users.sql'), 'CREATE TABLE users (id INTEGER);');
    await writeFile(join(migrationsDir(), '0002_drop.sql'), 'DROP TABLE users;');

    const refused = await runVoid('db', 'status');
    expect(refused.output).toContain('0002_drop.sql');
    expect(refused.output).toContain('-- void:allow-destructive');
    expect(refused.status).toBe(1);

    await writeFile(
      join(migrationsDir(), '0002_drop.sql'),
      '-- void:allow-destructive\nDROP TABLE users;',
    );
    expect((await runVoid('db', 'status')).status).toBe(0);
  });

  it('compares the auth tables in a fresh checkout', async () => {
    await writeFile(join(root, 'void.json'), JSON.stringify({ auth: {} }));
    const missing = await runVoid('db', 'status');
    expect(missing.output).toContain('Run `void db generate`');
    expect(missing.status).toBe(1);

    expect((await runVoid('db', 'generate')).status).toBe(0);
    await rm(join(root, '.void'), { recursive: true, force: true });
    const generated = await runVoid('db', 'status');
    expect(generated.output).not.toContain('void db generate');
    expect(generated.status).toBe(0);
  });

  it('does not disturb another check that is still running', async () => {
    await writeSchema('sqlite', ['name']);
    expect((await runVoid('db', 'generate')).status).toBe(0);
    // The first check to load the schema waits there until the second one is done.
    const schema = join(root, 'db/schema.ts');
    await writeFile(
      schema,
      `import { existsSync, writeFileSync } from 'node:fs';
if (!existsSync('first-started')) {
  writeFileSync('first-started', '');
  while (!existsSync('second-done')) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}
${await readFile(schema, 'utf8')}`,
    );

    const first = runVoid('db', 'status');
    await expect
      .poll(() => pathExists(join(root, 'first-started')), { timeout: 30_000 })
      .toBe(true);
    const second = await runVoid('db', 'status');
    await writeFile(join(root, 'second-done'), '');

    expect(second.status).toBe(0);
    expect((await first).output).not.toContain('Schema drift');
    expect((await first).status).toBe(0);
    expect((await readdir(join(root, '.void'))).filter((name) => name.includes('drift'))).toEqual(
      [],
    );
  });
});
