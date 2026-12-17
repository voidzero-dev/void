import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { resolveLocalD1Target } from '../../src/local-d1.ts';

const packageRoot = join(import.meta.dirname, '../..');
let root: string;

beforeEach(() => {
  root = createPackageFixtureDir(packageRoot, 'db-push-d1-');
  mkdirSync(join(root, 'db/schema'), { recursive: true });
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(packageRoot, join(root, 'node_modules/void'), 'junction');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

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
  writeFileSync(join(root, 'db/schema.ts'), "export * from './schema/models';");
  const models = join(root, 'db/schema/models.ts');
  const history = `
import { appendFileSync } from 'node:fs';
appendFileSync('schema-loads.txt', 'x');
const prefix = 'd1_';
export const history = sqliteTable(prefix + 'migrations', { id: integer('id').primaryKey() });`;
  writeFileSync(models, posts() + history);
  await push();
  writeFileSync(models, posts(", note: text('note')") + history);
  await push();
  // Each push loads the schema once in drizzle-kit, which reuses that load for its table
  // filter, and once to read the schema's triggers.
  expect(readFileSync(join(root, 'schema-loads.txt'), 'utf8')).toBe('xxxx');

  using db = new DatabaseSync(resolveLocalD1Target(root).databasePath);
  expect(
    db
      .prepare("SELECT name FROM pragma_table_info('posts')")
      .all()
      .map((row) => row.name),
  ).toContain('note');
});

it('protects recovery tables and the selected binding’s literal journal name', async () => {
  writeFileSync(
    join(root, 'wrangler.jsonc'),
    JSON.stringify({
      d1_databases: [
        { binding: 'OTHER', database_id: 'unused', migrations_table: 'history1' },
        { binding: 'DB', database_id: 'local-db', migrations_table: 'history[1]' },
      ],
    }),
  );
  writeFileSync(join(root, 'db/schema/posts.ts'), posts());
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
