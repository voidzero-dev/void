import { cp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const packageRoot = join(import.meta.dirname, '../..');
let root: string;

async function createApp(): Promise<void> {
  root = await createPackageFixtureDir(packageRoot, 'db-status-cli-');
  await mkdir(join(root, 'db'), { recursive: true });
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
}

beforeEach(createApp);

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

async function git(...args: Array<string>): Promise<string> {
  const identity = ['user.name=Test', 'user.email=test@example.com', 'commit.gpgsign=false'];
  const config = [...identity, 'core.autocrlf=false'].flatMap((setting) => ['-c', setting]);
  const result = await spawnAsync('git', [...config, ...args], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stdout}${result.stderr}`);
  }
  return result.stdout;
}

const migrationsDir = () => join(root, 'db/migrations');

/** drizzle-kit names files by the second, and names have to differ and sort in order. */
async function waitForNextMigrationName(): Promise<void> {
  await delay(1000 - (Date.now() % 1000) + 5);
}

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

  it('reports a renamed column as drift, although drizzle-kit has a question about it', async () => {
    await writeSchema('sqlite', ['name']);
    expect((await runVoid('db', 'generate')).status).toBe(0);
    await writeSchema('sqlite', ['title']);

    const status = await runVoid('db', 'status');

    expect(status.output).toContain('Schema drift detected');
    expect(status.output).not.toContain('TTY');
    expect(status.status).toBe(1);
  });

  it('names auth.ts when it needs a variable', async () => {
    await writeFile(
      join(root, 'auth.ts'),
      "import { defineAuth } from 'void/auth';\nif (!process.env.STRIPE_KEY) throw new Error('STRIPE_KEY is required');\nexport default defineAuth({});\n",
    );

    const status = await runVoid('db', 'status');

    expect(status.output).toContain('auth.ts failed to load: STRIPE_KEY is required');
    expect(status.status).toBe(1);
  });

  it('removes what a killed check left, but not a check that may still run', async () => {
    await writeSchema('sqlite', ['name']);
    expect((await runVoid('db', 'generate')).status).toBe(0);
    const [old, recent] = ['drift-check-old', 'drift-check-recent'];
    await mkdir(join(root, '.void', old, 'migrations'), { recursive: true });
    await mkdir(join(root, '.void', recent));
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(join(root, '.void', old), twoHoursAgo, twoHoursAgo);

    expect((await runVoid('db', 'status')).status).toBe(0);

    const left = (await readdir(join(root, '.void'))).filter((name) => name.includes('drift'));
    expect(left).toEqual([recent]);
  });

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

describe.each(['sqlite', 'pg'] as const)(
  '%s: migrations after a git merge',
  { timeout: 120_000 },
  (dialect) => {
    /** main adds `email`. The branch `feature` adds `phone`, then `zip`. */
    let repository: string;

    beforeAll(async () => {
      await createApp();
      repository = root;
      await git('init', '--quiet', '--initial-branch=main');
      await writeFile(join(root, '.gitignore'), 'node_modules\n.void\n');
      const commitMigration = async (...columns: Array<string>) => {
        await writeSchema(dialect, columns);
        await waitForNextMigrationName();
        expect((await runVoid('db', 'generate')).status).toBe(0);
        await git('add', '--all');
        await git('commit', '--quiet', '--message', columns.join());
      };
      await commitMigration('name');
      await git('branch', 'feature');
      await commitMigration('name', 'email');
      await git('switch', '--quiet', 'feature');
      await commitMigration('name', 'phone');
      await commitMigration('name', 'phone', 'zip');
    }, 120_000);

    afterAll(async () => {
      await rm(repository, { recursive: true, force: true });
    });

    beforeEach(async () => {
      await cp(join(repository, '.git'), join(root, '.git'), { recursive: true });
      await git('reset', '--quiet', '--hard');
    });

    /** Each column once, so no change is written twice, and no change is lost. */
    async function expectRepaired(...columns: Array<string>) {
      const sql = Object.entries(await readMigrations())
        .filter(([file]) => file.endsWith('.sql'))
        .map(([, content]) => content)
        .join('\n');
      expect(sql.match(/["`](?:name|email|phone|zip)["`]/g)?.sort()).toEqual(
        columns.map((column) => (dialect === 'pg' ? `"${column}"` : `\`${column}\``)).sort(),
      );
      const status = await runVoid('db', 'status');
      expect(status.output).not.toContain("don't match");
      expect(status.status).toBe(0);
    }

    it.each(['both sides', 'our side', 'their side', 'conflict markers'] as const)(
      'the printed steps work when the journal has %s',
      async (resolution) => {
        const merge = await git('merge', 'main').catch((error: unknown) => error);
        expect(merge).toBeInstanceOf(Error);
        await writeSchema(dialect, ['name', 'email', 'phone', 'zip']);
        if (resolution === 'both sides') {
          const readEntries = async (branch: string) =>
            JSON.parse(await git('show', `${branch}:db/migrations/meta/_journal.json`)) as {
              entries: Array<object>;
            };
          const ours = await readEntries('feature');
          const theirs = await readEntries('main');
          ours.entries.push(theirs.entries[1]);
          await writeFile(join(migrationsDir(), 'meta/_journal.json'), JSON.stringify(ours));
        } else if (resolution !== 'conflict markers') {
          const side = resolution === 'our side' ? '--ours' : '--theirs';
          await git('checkout', side, '--', 'db/migrations/meta/_journal.json');
        }
        if (resolution === 'our side') {
          await git('add', '--all');
          await git('commit', '--quiet', '--message', 'merge');
        }
        if (resolution === 'their side') {
          // From a `void db generate` that was never committed.
          await writeFile(join(migrationsDir(), '20990101000000_left.sql'), 'SELECT 1;');
        }

        const before = await readMigrations();
        const status = await runVoid('db', 'status');
        expect(status.output).toContain('If you merged branches');
        expect(status.status).toBe(1);
        const generate = await runVoid('db', 'generate');
        expect(generate.output).toContain('If you merged branches');
        expect(generate.status).toBe(1);
        const custom = await runVoid('gen', 'migration', 'custom');
        expect(custom.output).toContain('If you merged branches');
        expect(custom.status).toBe(1);
        expect(await readMigrations()).toEqual(before);

        await rm(migrationsDir(), { recursive: true });
        const [, printed] = /`git (restore [^`]+)`/.exec(status.output)!;
        await git(...printed.replace('<main branch>', 'main').split(' '));
        await waitForNextMigrationName();
        expect((await runVoid('db', 'generate')).status).toBe(0);
        await expectRepaired('name', 'email', 'phone', 'zip');
      },
    );

    it.each([
      ['the journal and the snapshot', true],
      ['the snapshot', false],
    ])('names a new migration committed without %s', async (_, journalForgotten) => {
      const newest = (await readdir(migrationsDir()))
        .filter((file) => file.endsWith('.sql'))
        .at(-1)!;
      await rm(join(migrationsDir(), `meta/${newest.split('_')[0]}_snapshot.json`));
      if (journalForgotten) {
        await git('restore', '--source=HEAD~1', '--', 'db/migrations/meta/_journal.json');
      }

      const status = await runVoid('db', 'status');
      expect(status.output).toContain(newest);
      expect(status.output).toContain('commit everything in db/migrations/');
      expect(status.output).not.toContain('Schema drift');
      expect(status.status).toBe(1);
      const before = await readMigrations();
      expect((await runVoid('db', 'generate')).status).toBe(1);
      expect(await readMigrations()).toEqual(before);

      await git('restore', '--', 'db/migrations');
      await expectRepaired('name', 'phone', 'zip');
    });
  },
);
