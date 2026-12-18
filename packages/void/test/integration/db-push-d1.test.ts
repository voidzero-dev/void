import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { resolveLocalD1Target } from '../../src/local-d1.ts';

const packageRoot = join(import.meta.dirname, '../..');
let root: string;

beforeEach(async () => {
  root = await createPackageFixtureDir(packageRoot, 'db-push-d1-');
  await mkdir(join(root, 'db/schema'), { recursive: true });
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
});

afterEach(async () => await rm(root, { recursive: true, force: true }));

async function push() {
  const result = await spawnAsync(
    process.execPath,
    [join(packageRoot, 'dist/cli/cli.mjs'), 'db', 'push'],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

const posts = (extra = '') => `import { sqliteTable, integer, text } from 'void/schema-d1';
export const posts = sqliteTable('posts', { id: integer('id').primaryKey()${extra} });`;

it('updates an app declaring the default Wrangler journal name across repeated pushes', async () => {
  await writeFile(join(root, 'db/schema.ts'), "export * from './schema/models';");
  const models = join(root, 'db/schema/models.ts');
  const history = `
import { appendFileSync } from 'node:fs';
appendFileSync('schema-loads.txt', 'x');
const prefix = 'd1_';
export const history = sqliteTable(prefix + 'migrations', { id: integer('id').primaryKey() });`;
  await writeFile(models, posts() + history);
  await push();
  await writeFile(models, posts(", note: text('note')") + history);
  await push();
  // Each push loads the schema once in drizzle-kit, which reuses that load for its table
  // filter, and once to read the schema's triggers.
  expect(await readFile(join(root, 'schema-loads.txt'), 'utf8')).toBe('xxxx');

  using db = new DatabaseSync(resolveLocalD1Target(root).databasePath);
  expect(
    db
      .prepare("SELECT name FROM pragma_table_info('posts')")
      .all()
      .map((row) => row.name),
  ).toContain('note');
});

it('protects recovery tables and the selected binding’s literal journal name', async () => {
  await writeFile(
    join(root, 'wrangler.jsonc'),
    JSON.stringify({
      d1_databases: [
        { binding: 'OTHER', database_id: 'unused', migrations_table: 'history1' },
        { binding: 'DB', database_id: 'local-db', migrations_table: 'history[1]' },
      ],
    }),
  );
  await writeFile(join(root, 'db/schema/posts.ts'), posts());
  await push();
  using db = new DatabaseSync(resolveLocalD1Target(root).databasePath);
  const protectedTables = [
    '_void_migrations',
    '_void_migration_lock',
    '_void_migration_attempts',
    '_void_migration_fences',
    'history[1]',
  ];
  for (const table of [...protectedTables, 'history1']) {
    db.exec(`CREATE TABLE "${table}" (id INTEGER PRIMARY KEY)`);
  }
  await push();
  expect(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name),
  ).toEqual([...protectedTables, 'posts'].sort());
});
