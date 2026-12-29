import { mkdir, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

const readMigrations = () => readFiles(migrationsDir());

async function readFiles(directory: string): Promise<Record<string, string>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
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

  it.each([
    ['the folder', false],
    ...(process.platform === 'win32' ? [] : [['the folder and files in it', true] as const]),
  ] as const)('writes nothing when %s is a symlink', async (_, linkFiles) => {
    await writeSchema('sqlite', ['name']);
    expect((await runVoid('db', 'generate')).status).toBe(0);
    const shared = join(root, 'shared');
    await mkdir(join(shared, 'files'), { recursive: true });
    await rename(migrationsDir(), join(shared, 'migrations'));
    await symlink(join(shared, 'migrations'), migrationsDir(), 'junction');
    if (linkFiles) {
      const [sql] = (await readdir(migrationsDir())).filter((name) => name.endsWith('.sql'));
      for (const file of [sql, 'meta/_journal.json', 'meta']) {
        const target = join(shared, 'files', basename(file));
        await rename(join(shared, 'migrations', file), target);
        await symlink(target, join(shared, 'migrations', file));
      }
    }
    expect((await runVoid('db', 'status')).status).toBe(0);
    const before = await readFiles(shared);

    await writeSchema('sqlite', ['name', 'email']);
    for (const check of ['first', 'second']) {
      const drift = await runVoid('db', 'status');
      expect({ check, status: drift.status }).toEqual({ check, status: 1 });
      expect(drift.output).toContain('Schema drift detected');
    }
    expect(await readFiles(shared)).toEqual(before);
  });

  it('explains how to remove the last auth tables after moving auth to a dev route', async () => {
    await mkdir(join(root, 'routes'));
    const route = join(root, 'routes/account.ts');
    await writeFile(
      route,
      "import { defineHandler } from 'void';\nimport { requireAuth } from 'void/auth';\nexport const GET = defineHandler(async (c) => c.json(requireAuth(c)));\n",
    );
    expect((await runVoid('db', 'generate')).status).toBe(0);
    await rename(route, join(root, 'routes/account.dev.ts'));
    const result = await runVoid('db', 'generate');
    expect(result.status).toBe(1);
    expect(result.output).toContain('export {}');
    await writeFile(join(root, 'db/schema.ts'), 'export {};\n');
    expect((await runVoid('db', 'status')).status).toBe(1);
    await waitForNextMigrationName();
    const generated = await runVoid('db', 'generate');
    expect(generated.status, generated.output).toBe(0);
    const drop = Object.entries(await readMigrations()).find(
      ([file, sql]) => file.endsWith('.sql') && sql.includes('DROP TABLE'),
    );
    if (!drop) {
      throw new Error('Expected a migration that drops the auth tables.');
    }
    expect((await runVoid('db', 'status')).output).toContain('-- void:allow-destructive');
    await writeFile(drop[0], `-- void:allow-destructive\n${drop[1]}`);
    const status = await runVoid('db', 'status');
    expect(status.status, status.output).toBe(0);
  });

  it('leaves out auth that only a development route uses, as a deploy does', async () => {
    await mkdir(join(root, 'routes'));
    await writeFile(
      join(root, 'routes/account.dev.ts'),
      "import { defineHandler } from 'void';\nimport { requireAuth } from 'void/auth';\nexport const GET = defineHandler(async (c) => c.json(requireAuth(c)));\n",
    );

    const status = await runVoid('db', 'status');

    expect(status.output).not.toContain('Schema drift');
    expect(status.status).toBe(0);
    expect(await pathExists(join(root, '.void/better-auth-schema.ts'))).toBe(false);

    // `void db generate` has to agree, or its migration is the next drift.
    await writeSchema('sqlite', ['name']);
    expect((await runVoid('db', 'generate')).status).toBe(0);
    expect(Object.values(await readFiles(migrationsDir())).join()).not.toContain('session');
    expect((await runVoid('db', 'status')).status).toBe(0);
    expect((await runVoid('gen', 'migration', 'custom')).status).toBe(0);
    expect((await runVoid('db', 'status')).status).toBe(0);
  });

  it.each([
    ['BEGIN; CREATE TABLE people(id INTEGER); COMMIT;', '0001_people.sql contains BEGIN'],
    ['--> statement-breakpoint\n--> statement-breakpoint\n', 'but no SQL statements'],
  ])('fails for a D1 migration that a build rejects: %s', async (sql, message) => {
    await mkdir(migrationsDir(), { recursive: true });
    await writeFile(join(migrationsDir(), '0001_people.sql'), sql);

    const status = await runVoid('db', 'status');

    expect(status.output.replaceAll(/\s+/g, ' ')).toContain(message);
    expect(status.status).toBe(1);
  });

  it('reports a renamed column as drift, although drizzle-kit has a question about it', async () => {
    await writeSchema('sqlite', ['name']);
    expect((await runVoid('db', 'generate')).status).toBe(0);
    await writeSchema('sqlite', ['title']);

    const status = await runVoid('db', 'status');

    expect(status.output).toContain('Schema drift detected');
    expect(status.output).not.toContain('TTY');
    expect(status.status).toBe(1);
  });

  it('accepts a last migration that has no snapshot', async () => {
    await writeSchema('sqlite', ['name']);
    expect((await runVoid('db', 'generate')).status).toBe(0);
    // Written by hand, with an entry in the journal, as the guide says.
    const journalPath = join(migrationsDir(), 'meta/_journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    journal.entries.push({ ...journal.entries[0], idx: 1, tag: '20990101000000_admin' });
    await writeFile(journalPath, JSON.stringify(journal));
    await writeFile(
      join(migrationsDir(), '20990101000000_admin.sql'),
      "INSERT INTO users (name) VALUES ('admin');",
    );

    const status = await runVoid('db', 'status');

    expect(status.output).toContain('2 migrations');
    expect(status.status).toBe(0);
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
  '%s: migrations from two branches',
  { timeout: 120_000 },
  (dialect) => {
    const GUIDE = 'https://void.cloud/guide/database#merged-migrations';

    async function commitMigration(...columns: Array<string>): Promise<void> {
      await writeSchema(dialect, columns);
      await waitForNextMigrationName();
      expect((await runVoid('db', 'generate')).status).toBe(0);
      await git('add', '--all');
      await git('commit', '--quiet', '--message', columns.join());
    }

    /** main adds `email` and the branch adds `phone`. The merge stops at a conflict. */
    beforeEach(async () => {
      await git('init', '--quiet', '--initial-branch=main');
      await writeFile(join(root, '.gitignore'), 'node_modules\n.void\n');
      await commitMigration('name');
      await git('branch', 'feature');
      await commitMigration('name', 'email');
      await git('switch', '--quiet', 'feature');
      await commitMigration('name', 'phone');
      await expect(git('merge', 'main')).rejects.toThrow('CONFLICT');
      await writeSchema(dialect, ['name', 'email', 'phone']);
    }, 120_000);

    it('stops at both snapshots, and the steps in the guide fix it', async () => {
      const readJournal = async (branch: string) =>
        JSON.parse(await git('show', `${branch}:db/migrations/meta/_journal.json`)) as {
          entries: Array<object>;
        };
      const journal = await readJournal('feature');
      journal.entries.push((await readJournal('main')).entries[1]);
      await writeFile(join(migrationsDir(), 'meta/_journal.json'), JSON.stringify(journal));
      const before = await readMigrations();

      for (const command of ['db status', 'db generate', 'gen migration custom']) {
        const stopped = await runVoid(...command.split(' '));
        // The CLI breaks lines at 80 columns.
        expect(stopped.output.replaceAll(/\s+/g, ' ')).toContain('is a collision');
        expect(stopped.output).toContain(GUIDE);
        expect(stopped.status).toBe(1);
      }
      expect(await readMigrations()).toEqual(before);

      await rm(migrationsDir(), { recursive: true });
      await git('restore', '--source=MERGE_HEAD', '-SW', '--', 'db/migrations');
      await waitForNextMigrationName();
      expect((await runVoid('db', 'generate')).status).toBe(0);
      const sql = Object.entries(await readMigrations())
        .filter(([file]) => file.endsWith('.sql'))
        .map(([, content]) => content)
        .join('\n');
      expect(sql.match(/(?<=["`])(?:name|email|phone)(?=["`])/g)).toEqual([
        'name',
        'email',
        'phone',
      ]);
      expect((await runVoid('db', 'status')).status).toBe(0);
    });

    it('names the guide for conflict markers in the journal', async () => {
      const status = await runVoid('db', 'status');

      expect(status.output).toContain('Failed to parse db/migrations/meta/_journal.json');
      expect(status.output).toContain(GUIDE);
      expect(status.status).toBe(1);
    });
  },
);
