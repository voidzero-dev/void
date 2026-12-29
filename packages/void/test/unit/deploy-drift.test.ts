import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { generateVoidAuthDrizzleSchema } from '../../src/auth/drizzle.ts';
import { getDeploySchemaDriftMessage, hasDeploySchemaDrift } from '../../src/cli/deploy-drift.ts';
import { validateAuthMigrationSchema } from '../../src/cli/deploy-migrations.ts';
import { ensureProjectTsconfig } from '../../src/codegen/project-tsconfig.ts';
import { writeDrizzleConfig } from '../../src/drizzle/config.ts';
import { collectMigrations } from '../../src/migrations/collect.ts';
import { WRANGLER_AUTH_CREDENTIAL_ENV_VARS } from '../../src/shared/untrusted-env.ts';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const drizzleKitBin = join(fileURLToPath(import.meta.resolve('drizzle-kit')), '..', 'bin.cjs');
const tempDirs: Array<string> = [];

// These cases run real Drizzle processes (up to three per test). Windows CI can take
// over five seconds even when every operation succeeds; keep that budget local to this suite.
const driftTestTimeout = process.platform === 'win32' ? 30_000 : 10_000;
describe('hasDeploySchemaDrift', { timeout: driftTestTimeout }, () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('returns false when schema and migrations are already in sync', async () => {
    const root = await createTempApp();
    await writeSqliteSchema(root);
    await generateMigrations(root);

    const before = await snapshotDir(join(root, 'db', 'migrations'));

    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
    expect(await snapshotDir(join(root, 'db', 'migrations'))).toEqual(before);
    expect(await driftCheckDirs(root)).toEqual([]);
  });

  it('returns true for schema drift without mutating db/migrations', async () => {
    const root = await createTempApp();
    await writeSqliteSchema(root);
    await generateMigrations(root);

    const migrationsDir = join(root, 'db', 'migrations');
    const before = await snapshotDir(migrationsDir);

    await writeSqliteSchema(root, { includeEmail: true });

    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(true);
    expect(await snapshotDir(migrationsDir)).toEqual(before);
    expect(await driftCheckDirs(root)).toEqual([]);
    expect(getDeploySchemaDriftMessage(root)).toContain(
      'Run `void db generate`, review the generated migration',
    );
  });

  it('keeps generated Better Auth tables in the deploy drift check', async () => {
    const root = await createTempApp();
    await writeSqliteSchema(root);
    await writeAuthSchema(root);
    await generateMigrations(root, { includeAuth: true });

    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
    expect(await driftCheckDirs(root)).toEqual([]);
  });

  it.each([
    ['extends the generated tsconfig', { extends: './.void/tsconfig.json' }],
    [
      'also maps @auth-schema itself',
      {
        extends: './.void/tsconfig.json',
        compilerOptions: { paths: { '@auth-schema': ['./.void/better-auth-schema.ts'] } },
      },
    ],
  ])('resolves @auth-schema when the app tsconfig %s', async (_, tsconfig) => {
    const root = await createTempApp();
    await writeAuthSchema(root);
    await writeFile(
      join(root, 'db', 'schema.ts'),
      [
        'import { sqliteTable, text } from "drizzle-orm/sqlite-core";',
        'import { user } from "@auth-schema";',
        '',
        'export const posts = sqliteTable("posts", {',
        '  id: text("id").primaryKey(),',
        '  userId: text("user_id").references(() => user.id),',
        '});',
        '',
      ].join('\n'),
    );
    await writeFile(join(root, 'tsconfig.json'), JSON.stringify(tsconfig));
    ensureProjectTsconfig(root);
    await generateMigrations(root, { includeAuth: true });

    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
  });

  it('checks auth-only migration history without requiring an application schema', async () => {
    const root = await createTempApp();
    await writeAuthSchema(root);
    await generateMigrations(root, { includeAuth: true });

    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);

    await writeAuthSchema(root, { includeDisplayName: true });
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(true);
  });

  it('generates SQL that satisfies the production Better Auth deploy gate', async () => {
    const root = await createTempApp();
    const outDir = join(root, '.void');
    await mkdir(outDir, { recursive: true });
    await writeFile(join(root, 'void.json'), JSON.stringify({ auth: {} }));
    const generated = generateVoidAuthDrizzleSchema({
      dialect: 'sqlite',
      providers: ['email'],
    }).replace('"void/schema-d1"', '"drizzle-orm/sqlite-core"');
    await writeFile(join(outDir, 'better-auth-schema.ts'), generated);

    await generateMigrations(root, { includeAuth: true });

    const migrations = collectMigrations(join(root, 'db', 'migrations'));
    expect(migrations).toHaveLength(1);
    expect(migrations[0].sql).toContain('CREATE TABLE `user`');
    expect(migrations[0].sql).toContain('CREATE TABLE `session`');
    await expect(validateAuthMigrationSchema(root, migrations)).resolves.toBeUndefined();
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
  });

  it('loads the schema for drizzle-kit and for triggers without any wrangler auth credential', async () => {
    const root = await createTempApp();
    const leakFile = join(root, 'leaked-env.json');
    // drizzle-kit and the trigger probe each import the user's schema module, so this side
    // effect runs inside each child and records exactly what it can read. Generating
    // migrations authenticates against nothing, so none of these may be visible.
    await writeFile(
      join(root, 'db', 'schema.ts'),
      [
        'import { appendFileSync } from "node:fs";',
        'import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";',
        '',
        `appendFileSync(${JSON.stringify(leakFile)}, JSON.stringify({`,
        ...WRANGLER_AUTH_CREDENTIAL_ENV_VARS.map(
          (name) => `  ${name}: process.env[${JSON.stringify(name)}] ?? null,`,
        ),
        String.raw`}) + "\n");`,
        '',
        'export const users = sqliteTable("users", {',
        '  id: integer("id").primaryKey({ autoIncrement: true }),',
        '  name: text("name").notNull(),',
        '});',
        '',
      ].join('\n'),
    );

    // With the tables in sync, the check goes on to load the schema's triggers too.
    await generateMigrations(root);
    await rm(leakFile);

    const saved: Record<string, string | undefined> = {};
    for (const name of WRANGLER_AUTH_CREDENTIAL_ENV_VARS) {
      saved[name] = process.env[name];
      process.env[name] = `secret-${name}`;
    }
    try {
      expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
      const loads = (await readFile(leakFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, string | null>);
      expect(loads).toHaveLength(2);
      for (const leaked of loads) {
        for (const name of WRANGLER_AUTH_CREDENTIAL_ENV_VARS) {
          expect(leaked[name]).toBeNull();
        }
      }
    } finally {
      for (const name of WRANGLER_AUTH_CREDENTIAL_ENV_VARS) {
        if (saved[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = saved[name];
        }
      }
    }
  });

  it('copies the migrations and nothing else from the app', async () => {
    const root = await createTempApp();
    await mkdir(join(root, 'native', 'target'), { recursive: true });
    await writeFile(join(root, 'native', 'target', 'build-output.bin'), 'large and git-ignored');
    const listingFile = join(root, 'drift-check-files.json');
    // The schema is loaded while the check runs, so it can record what was copied.
    await writeFile(
      join(root, 'db', 'schema.ts'),
      [
        'import { readdirSync, writeFileSync } from "node:fs";',
        'import { sqliteTable, text } from "drizzle-orm/sqlite-core";',
        '',
        `const outDir = ${JSON.stringify(join(root, '.void'))};`,
        'const dir = readdirSync(outDir).find((name) => name.startsWith("drift-check-"));',
        'if (dir) {',
        '  const files = readdirSync(`${outDir}/${dir}`, { recursive: true, withFileTypes: true })',
        '    .filter((entry) => entry.isFile())',
        '    .map((entry) => entry.name);',
        `  writeFileSync(${JSON.stringify(listingFile)}, JSON.stringify(files));`,
        '}',
        '',
        'export const users = sqliteTable("users", { id: text("id").primaryKey() });',
        '',
      ].join('\n'),
    );
    await generateMigrations(root);

    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);

    const migrations = Object.keys(await snapshotDir(join(root, 'db', 'migrations')));
    const copied = JSON.parse(await readFile(listingFile, 'utf8')) as Array<string>;
    expect(copied.sort()).toEqual(
      ['drizzle.config.json', ...migrations.map((file) => basename(file))].sort(),
    );
  });

  it('checks a schema whose tsconfig extends one outside the app', async () => {
    const workspace = await createTempApp();
    const root = join(workspace, 'app');
    await mkdir(join(root, 'db'), { recursive: true });
    await writeSqliteSchema(root);
    await writeFile(
      join(workspace, 'tsconfig.base.json'),
      JSON.stringify({ compilerOptions: { paths: { '@tables': ['./app/db/tables.ts'] } } }),
    );
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({ extends: '../tsconfig.base.json' }),
    );
    await rename(join(root, 'db', 'schema.ts'), join(root, 'db', 'tables.ts'));
    await writeFile(join(root, 'db', 'schema.ts'), 'export * from "@tables";\n');
    await generateMigrations(root);

    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
  });

  it('links to the repair guide when SQL migrations have no Drizzle metadata', async () => {
    const root = await createTempApp();
    await writeSqliteSchema(root);
    await mkdir(join(root, 'db', 'migrations'), { recursive: true });
    await writeFile(
      join(root, 'db', 'migrations', '001_create_users.sql'),
      'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);\n',
    );

    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(true);

    const message = getDeploySchemaDriftMessage(root);
    expect(message).toBe(
      'Missing Drizzle metadata in db/migrations/.\nSee https://void.cloud/guide/database#hand-written-migrations\n' +
        "If you merged or rebased a branch, or didn't commit everything in db/migrations/, follow https://void.cloud/guide/database#merged-migrations first.",
    );
  });

  it('names the migrations folder under sourceDir in the drift message', async () => {
    const root = await createTempApp();
    expect(getDeploySchemaDriftMessage(root)).toContain(
      'Schema drift detected between your Drizzle schema and db/migrations/.',
    );

    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
    expect(getDeploySchemaDriftMessage(root)).toContain(
      'Schema drift detected between your Drizzle schema and src/db/migrations/.',
    );
  });

  // Windows has no permission bits, and root can read every file.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'cleans up when the migrations cannot be copied',
    async () => {
      const root = await createTempApp();
      await writeSqliteSchema(root);
      await generateMigrations(root);
      const unreadable = join(root, 'db', 'migrations', 'unreadable.sql');
      await writeFile(unreadable, 'select 1;');
      await chmod(unreadable, 0o000);

      expect(() => hasDeploySchemaDrift(root, 'sqlite')).toThrow(
        'Failed to check Drizzle schema drift.',
      );
      expect(await driftCheckDirs(root)).toEqual([]);
    },
  );

  it('throws when drizzle-kit cannot evaluate the schema', async () => {
    const root = await createTempApp();
    await writeFile(
      join(root, 'db', 'schema.ts'),
      [
        'import { missingTable } from "missing-drizzle-schema-package";',
        '',
        'export const users = missingTable("users");',
        '',
      ].join('\n'),
    );

    expect(() => hasDeploySchemaDrift(root, 'sqlite')).toThrow(
      'Failed to check Drizzle schema drift.',
    );
    expect(await driftCheckDirs(root)).toEqual([]);
  });
});

async function driftCheckDirs(root: string): Promise<Array<string>> {
  const names = await readdir(join(root, '.void'));
  return names.filter((name) => name.startsWith('drift-check-'));
}

async function createTempApp(): Promise<string> {
  const root = await mkdtemp(
    await packageFixturePath(join(packageRoot, 'test/unit'), '.tmp-deploy-drift-'),
  );
  tempDirs.push(root);
  await mkdir(join(root, 'db'), { recursive: true });
  return root;
}

async function writeSqliteSchema(
  root: string,
  options?: { includeEmail?: boolean },
): Promise<void> {
  const extraColumn = options?.includeEmail ? '  email: text("email"),\n' : '';
  await writeFile(
    join(root, 'db', 'schema.ts'),
    [
      'import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";',
      '',
      'export const users = sqliteTable("users", {',
      '  id: integer("id").primaryKey({ autoIncrement: true }),',
      '  name: text("name").notNull(),',
      extraColumn.trimEnd(),
      '});',
      '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

async function writeAuthSchema(
  root: string,
  options?: { includeDisplayName?: boolean },
): Promise<void> {
  const outDir = join(root, '.void');
  await mkdir(outDir, { recursive: true });
  await writeFile(join(root, 'void.json'), JSON.stringify({ auth: {} }));
  const extraColumn = options?.includeDisplayName ? '  displayName: text("display_name"),\n' : '';
  await writeFile(
    join(outDir, 'better-auth-schema.ts'),
    [
      'import { sqliteTable, text } from "drizzle-orm/sqlite-core";',
      '',
      'export const user = sqliteTable("user", {',
      '  id: text("id").primaryKey().notNull(),',
      extraColumn.trimEnd(),
      '});',
      '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

async function generateMigrations(
  root: string,
  options?: { includeAuth?: boolean },
): Promise<void> {
  const authSchemaPath = join(root, '.void', 'better-auth-schema.ts');
  const configPath = writeDrizzleConfig(root, ':memory:', 'sqlite', {
    additionalSchemas: options?.includeAuth ? [authSchemaPath] : undefined,
  });
  await execFileAsync(process.execPath, [drizzleKitBin, 'generate', '--config', configPath], {
    cwd: root,
    stdio: 'pipe',
  });
}

async function snapshotDir(root: string): Promise<Record<string, string>> {
  if (!(await pathExists(root))) {
    return {};
  }

  const snapshot: Record<string, string> = {};
  await collectFiles(root, root, snapshot);
  return snapshot;
}

async function collectFiles(
  current: string,
  root: string,
  snapshot: Record<string, string>,
): Promise<void> {
  await Promise.all(
    (await readdir(current, { withFileTypes: true })).map(async (entry) => {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        await collectFiles(fullPath, root, snapshot);
        return;
      }
      snapshot[relative(root, fullPath)] = await readFile(fullPath, 'utf8');
    }),
  );
}
