import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vite-plus/test';
import type { MockInstance } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';

const mockExecFileSync = vi.hoisted(() =>
  vi.fn<(...args: Array<unknown>) => string | Buffer | undefined>(),
);
const mockPgQuery = vi.hoisted(() =>
  vi.fn(async (_sql: string, _params?: Array<unknown>) => ({
    rows: [] as Array<Record<string, unknown>>,
  })),
);
const mockConfirm = vi.fn<typeof import('@voidzero-dev/vite-plus-prompts').confirm>();
const mockGetMiniflareDatabasePath =
  vi.fn<typeof import('../../src/migrations/runner.ts').getMiniflareDatabasePath>();
const mockOpenSqliteDatabase =
  vi.fn<typeof import('../../src/migrations/runner.ts').openSqliteDatabase>();
const mockGetAppliedMigrations =
  vi.fn<typeof import('../../src/migrations/runner.ts').getAppliedMigrations>();
const mockRunMigrations = vi.fn<typeof import('../../src/migrations/runner.ts').runMigrations>();
const mockWriteJournal = vi.fn<typeof import('../../src/migrations/collect.ts').writeJournal>();

vi.mock('node:child_process', () => ({
  execFileSync: (...args: Parameters<typeof mockExecFileSync>) => mockExecFileSync(...args),
}));

// These cases cover drizzle-kit's arguments; db-triggers-d1.test.ts runs the trigger probe.
vi.mock('../../src/drizzle/schema-triggers.ts', () => ({
  readSchemaSqliteTriggers: () => [],
}));

vi.mock('pg', async (importOriginal) => {
  // Keep pg's own connection-string parsing; stub only the network calls.
  const pg = await importOriginal<typeof import('pg')>();
  class Client extends pg.Client {}
  Object.assign(Client.prototype, {
    async connect() {},
    async end() {},
    query: (...args: Parameters<typeof mockPgQuery>) => mockPgQuery(...args),
  });
  return { Client, types: pg.types };
});

const mysqlQueries = vi.hoisted((): Array<string> => []);
const mysqlUpdates = vi.hoisted((): Array<{ params?: Array<unknown> }> => []);
// How many rows each UPDATE changes, in order. One each if a test sets none.
const mysqlRenamedRows = vi.hoisted((): Array<number> => []);
const mysqlConnectOptions = vi.hoisted((): Array<Record<string, unknown>> => []);
// Runs after each query is recorded, so a test can make one statement fail.
const mockMySqlQuery = vi.hoisted(() => vi.fn<(sql: string) => void>());

vi.mock('mysql2/promise', () => ({
  createConnection: async (options: Record<string, unknown>) => {
    mysqlConnectOptions.push(options);
    return {
      async end() {},
      async query(sql: string, params?: Array<unknown>) {
        mysqlQueries.push(sql);
        if (sql.startsWith('UPDATE')) {
          mysqlUpdates.push({ params });
        }
        mockMySqlQuery(sql);
        // MySQL 8 labels an unaliased information_schema column in upper case.
        const tables =
          /^SELECT table_name(?: AS (\w+))?(, table_type(?: AS (\w+))?)? FROM information_schema\.tables/.exec(
            sql,
          );
        if (tables) {
          const key = tables[1] ?? 'TABLE_NAME';
          // `_drafts` is an app table whose name starts with an underscore.
          const names = ['_drafts', '_void_migration_lock', '_void_migrations', 'users'];
          if (!tables[2]) {
            return [names.map((name) => ({ [key]: name })), []];
          }
          // A query that reads table_type also sees views.
          const typeKey = tables[3] ?? 'TABLE_TYPE';
          return [
            [
              ...names.map((name) => ({ [key]: name, [typeKey]: 'BASE TABLE' })),
              { [key]: 'user_names', [typeKey]: 'VIEW' },
            ],
            [],
          ];
        }
        if (sql === 'SELECT `name` FROM `_void_migrations`') {
          const dropped = mysqlQueries.includes('DROP TABLE IF EXISTS `_void_migrations`');
          return [dropped ? [] : [{ name: '0000_init.sql' }], []];
        }
        if (sql === 'SELECT * FROM `_drafts`') {
          return [[{ id: '1', title: 'draft' }], []];
        }
        if (sql.startsWith('SELECT ROW_COUNT()')) {
          return [[{ renamed: mysqlRenamedRows.shift() ?? 1 }], []];
        }
        if (sql.startsWith('SELECT GET_LOCK')) {
          return [[{ acquired: 1 }], []];
        }
        return [[], []];
      },
    };
  },
}));

vi.mock('../../src/migrations/runner', async () => {
  const actual = await vi.importActual<typeof import('../../src/migrations/runner.ts')>(
    '../../src/migrations/runner',
  );
  return {
    ...actual,
    getMiniflareDatabasePath: (...args: Parameters<typeof mockGetMiniflareDatabasePath>) =>
      mockGetMiniflareDatabasePath.getMockImplementation()
        ? mockGetMiniflareDatabasePath(...args)
        : actual.getMiniflareDatabasePath(...args),
    openSqliteDatabase: (...args: Parameters<typeof mockOpenSqliteDatabase>) =>
      mockOpenSqliteDatabase.getMockImplementation()
        ? mockOpenSqliteDatabase(...args)
        : actual.openSqliteDatabase(...args),
    getAppliedMigrations: (...args: Parameters<typeof mockGetAppliedMigrations>) =>
      mockGetAppliedMigrations.getMockImplementation()
        ? mockGetAppliedMigrations(...args)
        : actual.getAppliedMigrations(...args),
    runMigrations: (...args: Parameters<typeof mockRunMigrations>) =>
      mockRunMigrations.getMockImplementation()
        ? mockRunMigrations(...args)
        : actual.runMigrations(...args),
  };
});

vi.mock('../../src/migrations/collect', async () => {
  const actual = await vi.importActual<typeof import('../../src/migrations/collect.ts')>(
    '../../src/migrations/collect',
  );
  return {
    ...actual,
    writeJournal: (...args: Parameters<typeof mockWriteJournal>) =>
      mockWriteJournal.getMockImplementation()
        ? mockWriteJournal(...args)
        : actual.writeJournal(...args),
  };
});

const mockGetToken = vi.fn<() => string | null>(() => null);
const mockReadProjectConfig = vi.fn<() => { projectId: string; slug: string } | null>(() => null);
const mockReadDeploymentPlatform = vi.fn<() => string | null>(() => 'void');
const mockGetMigrationStatus =
  vi.fn<() => Promise<{ applied: Array<{ name: string; applied_at: string }> }>>();
const mockRenameMigrations =
  vi.fn<
    (
      projectId: string,
      renames: Array<{ from: string; to: string }>,
      options?: { signal?: AbortSignal },
    ) => Promise<{ ok: boolean }>
  >();

vi.mock('../../src/cli/auth', () => ({
  getToken: () => mockGetToken(),
}));

vi.mock('../../src/cli/project', () => ({
  readProjectConfig: () => mockReadProjectConfig(),
  readDeploymentPlatform: () => mockReadDeploymentPlatform(),
}));

vi.mock('../../src/cli/client', async (importOriginal) => ({
  PlatformApiError: (await importOriginal<typeof import('../../src/cli/client.ts')>())
    .PlatformApiError,
  isPlatformBusyError: () => false,
  PlatformClient: class {
    getMigrationStatus(): ReturnType<typeof mockGetMigrationStatus> {
      return mockGetMigrationStatus();
    }
    renameMigrations(
      projectId: string,
      renames: Array<{ from: string; to: string }>,
      options?: { signal?: AbortSignal },
    ): Promise<{ ok: boolean }> {
      return mockRenameMigrations(projectId, renames, options);
    }
  },
}));

const mockLog = {
  error: vi.fn<(...args: Array<unknown>) => void>(),
  info: vi.fn<(...args: Array<unknown>) => void>(),
  step: vi.fn<(...args: Array<unknown>) => void>(),
  success: vi.fn<(...args: Array<unknown>) => void>(),
  warn: vi.fn<(...args: Array<unknown>) => void>(),
};

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  confirm: (...args: Parameters<typeof mockConfirm>) => mockConfirm(...args),
  isCancel: () => false,
  intro: vi.fn(),
  outro: vi.fn(),
  log: {
    error: (...args: Array<unknown>) => mockLog.error(...args),
    info: (...args: Array<unknown>) => mockLog.info(...args),
    step: (...args: Array<unknown>) => mockLog.step(...args),
    success: (...args: Array<unknown>) => mockLog.success(...args),
    warn: (...args: Array<unknown>) => mockLog.warn(...args),
  },
}));

const rootsToClean: Array<string> = [];

async function createRenameProjectRoot(options: {
  files: Record<string, string>;
  journalEntries?: Array<{
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }>;
  withJournal?: boolean;
}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-rename-test-'));
  rootsToClean.push(root);

  const migrationsDir = join(root, 'db', 'migrations');
  await mkdir(migrationsDir, { recursive: true });

  await Promise.all(
    Object.entries(options.files).map(async ([name, sql]) => {
      await writeFile(join(migrationsDir, name), sql);
    }),
  );

  const withJournal = options.withJournal ?? true;
  if (withJournal) {
    await mkdir(join(migrationsDir, 'meta'), { recursive: true });
    const entries =
      options.journalEntries ??
      Object.keys(options.files).map((name, idx) => ({
        idx,
        version: '7',
        when: 1_700_000_000_000 + idx,
        tag: name.replace(/\.sql$/, ''),
        breakpoints: true,
      }));
    await writeFile(
      join(migrationsDir, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'sqlite', entries }, null, 2) + '\n',
    );
  }

  // Minimal void.json so readConfig / getDatabaseDialect default cleanly.
  await writeFile(join(root, 'void.json'), JSON.stringify({}));

  return root;
}

// The input lives alongside the executable config only for the duration of the push.
function captureD1PushConfig() {
  let config: { schema: string | Array<string> };
  mockExecFileSync.mockImplementationOnce((_command, args) => {
    const entry = (args as Array<string>).at(-1)!;
    config = JSON.parse(readFileSync(join(dirname(entry), 'drizzle.config.json'), 'utf8'));
    return undefined;
  });
  return () => config;
}

async function createDrizzleProjectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void db subprocess test-'));
  rootsToClean.push(root);
  await mkdir(join(root, 'db'), { recursive: true });
  await writeFile(join(root, 'db', 'schema.ts'), 'export const users = {};\n');
  await writeFile(join(root, 'void.json'), JSON.stringify({}));
  return root;
}

describe('void db drizzle-kit subprocesses', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockExecFileSync.mockReset();
    mockGetMiniflareDatabasePath.mockReset();
    await Promise.all(
      rootsToClean.splice(0, rootsToClean.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('passes drizzle-kit arguments without shell interpolation', async () => {
    const root = await createDrizzleProjectRoot();

    await runDbCommand(root, { action: 'generate' });

    const kitArgs = (command: string) => [
      expect.stringContaining(toSlash(join('drizzle-kit', 'bin.cjs'))) as string,
      command,
      '--config',
      toSlash(join(root, '.void', 'drizzle.config.json')),
    ];
    expect(mockExecFileSync.mock.calls).toEqual([
      [process.execPath, kitArgs('generate'), { cwd: root, stdio: 'inherit' }],
      [process.execPath, kitArgs('check'), { cwd: root, stdio: 'ignore' }],
    ]);
  });

  it('includes generated Better Auth tables in migration generation', async () => {
    const root = await createDrizzleProjectRoot();
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ auth: { providers: ['email'] } }, null, 2),
    );

    await runDbCommand(root, { action: 'generate' });

    const config = JSON.parse(await readFile(join(root, '.void', 'drizzle.config.json'), 'utf8'));
    expect(config.schema).toEqual(['./db/schema.ts', './.void/better-auth-schema.ts']);
    const authSchema = await readFile(join(root, '.void', 'better-auth-schema.ts'), 'utf8');
    expect(authSchema).toContain('export const userTable = sqliteTable("user"');
    expect(authSchema).toContain('export const sessionTable = sqliteTable("session"');
    expect(authSchema).toContain('export const accountTable = sqliteTable("account"');
    expect(authSchema).toContain('export const verificationTable = sqliteTable("verification"');
  });

  it('stops before Drizzle Kit when the auth config has a syntax error', async () => {
    const root = await createDrizzleProjectRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ auth: { providers: ['email'] } }));
    await writeFile(
      join(root, 'auth.ts'),
      [
        "import { defineAuth } from 'void/auth';",
        'export default defineAuth(({ defaults }) => ({',
        '  ...defaults,',
        '});',
        '',
      ].join('\n'),
    );

    const generate = runDbCommand(root, { action: 'generate' });
    await expect(generate).rejects.toThrow('Expected `,` or `)` but found `;`');
    await expect(generate).rejects.toThrow('auth.ts:4:3');
    expect(await pathExists(join(root, '.void', 'drizzle.config.json'))).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('rejects invalid generated SQLite SQL and restores migration artifacts', async () => {
    const root = await createDrizzleProjectRoot();
    const migrations = join(root, 'db', 'migrations');
    mockExecFileSync.mockImplementation(() => {
      mkdirSync(join(migrations, 'meta'), { recursive: true });
      writeFileSync(join(migrations, '0000.sql'), 'THIS IS NOT SQL;');
      writeFileSync(join(migrations, 'meta', '_journal.json'), '{}');
    });

    await expect(runDbCommand(root, { action: 'generate' })).rejects.toThrow('0000.sql');
    expect(await pathExists(migrations)).toBe(false);
  });

  it('generates Better Auth migrations for an auth-only project', async () => {
    const root = await createDrizzleProjectRoot();
    await rm(join(root, 'db', 'schema.ts'));
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ auth: { providers: ['email'] } }, null, 2),
    );

    await runDbCommand(root, { action: 'generate' });

    const config = JSON.parse(await readFile(join(root, '.void', 'drizzle.config.json'), 'utf8'));
    expect(config.schema).toBe('./.void/better-auth-schema.ts');
    expect(mockExecFileSync.mock.calls).toEqual([
      [process.execPath, expect.arrayContaining(['generate']), expect.anything()],
      [process.execPath, expect.arrayContaining(['check']), expect.anything()],
    ]);
  });

  it('resolves function-based Better Auth schemas with local env values', async () => {
    const root = await createDrizzleProjectRoot();
    const voidStubDir = join(root, 'node_modules', 'void');
    await mkdir(voidStubDir, { recursive: true });
    await writeFile(
      join(voidStubDir, 'package.json'),
      JSON.stringify({ type: 'module', exports: { './auth': './auth.js' } }),
    );
    await writeFile(
      join(voidStubDir, 'auth.js'),
      'export const defineAuth = (config) => config;\n',
    );
    await writeFile(
      join(root, 'auth.js'),
      [
        'import { defineAuth } from "void/auth";',
        'export default defineAuth(({ defaults, env }) => ({',
        '  ...defaults,',
        '  user: { modelName: env.AUTH_USER_TABLE },',
        '}));',
        '',
      ].join('\n'),
    );
    await writeFile(join(root, '.env'), 'AUTH_USER_TABLE=development_users\n');

    await runDbCommand(root, { action: 'generate' });

    const authSchema = await readFile(join(root, '.void', 'better-auth-schema.ts'), 'utf8');
    expect(authSchema).toContain('sqliteTable("development_users"');
  });

  it('uses the framework emulator store for SQLite push in SvelteKit apps', async () => {
    const root = await createDrizzleProjectRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '*' } }),
    );
    mockGetMiniflareDatabasePath.mockReturnValue(join(root, 'local.sqlite'));

    await runDbCommand(root, { action: 'push' });

    expect(mockGetMiniflareDatabasePath).toHaveBeenCalledWith(
      toSlash(join(root, '.wrangler', 'state')),
      'local',
    );
  });

  it('includes generated Better Auth tables in SQLite push', async () => {
    const root = await createDrizzleProjectRoot();
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ auth: { providers: ['email'] } }, null, 2),
    );

    const getConfig = captureD1PushConfig();
    await runDbCommand(root, { action: 'push' });

    const config = getConfig();
    expect(config.schema).toEqual(['./db/schema.ts', './.void/better-auth-schema.ts']);
    expect(mockExecFileSync).toHaveBeenCalledOnce();
    const [, args] = mockExecFileSync.mock.calls[0];
    expect(args).toContain('push');
    expect(await readFile(join(root, '.void', 'better-auth-schema.ts'), 'utf8')).toContain(
      'sqliteTable("user"',
    );
  });

  it.each([false, true])(
    'pushes a SvelteKit schema with a HEAD endpoint (inferred auth: %s)',
    async (auth) => {
      const root = await createDrizzleProjectRoot();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ dependencies: { '@sveltejs/kit': '*' } }),
      );
      await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
      await mkdir(join(root, 'src/db'), { recursive: true });
      await writeFile(join(root, 'src/db/schema.ts'), 'export const users = {};');
      await mkdir(join(root, 'src/routes/health'), { recursive: true });
      await writeFile(
        join(root, 'src/routes/health/+server.ts'),
        [
          ...(auth ? ["import { getUser } from 'void/auth';"] : []),
          auth
            ? 'export const HEAD = () => new Response(null, { status: getUser() ? 200 : 401 });'
            : 'export const HEAD = () => new Response(null);',
        ].join('\n'),
      );
      const getConfig = captureD1PushConfig();
      await runDbCommand(root, { action: 'push' });
      const generated = getConfig();
      expect(generated.schema).toEqual(
        auth ? ['./src/db/schema.ts', './.void/better-auth-schema.ts'] : './src/db/schema.ts',
      );
      expect(mockExecFileSync).toHaveBeenCalledOnce();
    },
  );

  it('includes generated Better Auth tables in PostgreSQL push', async () => {
    const root = await createDrizzleProjectRoot();
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ database: { dialect: 'pg' }, auth: { providers: ['email'] } }, null, 2),
    );
    await writeFile(join(root, '.env'), 'DATABASE_URL=postgres://user:secret@localhost:5432/app\n');

    let seenSchema: unknown;
    mockExecFileSync.mockImplementation((_command, args) => {
      const configIdx = (args as Array<string>).indexOf('--config');
      const configPath = (args as Array<string>)[configIdx + 1];
      seenSchema = JSON.parse(readFileSync(configPath, 'utf8')).schema;
      return undefined;
    });

    await runDbCommand(root, { action: 'push' });

    expect(mockExecFileSync).toHaveBeenCalledOnce();
    expect(seenSchema).toEqual(['./db/schema.ts', './.void/better-auth-schema.ts']);
  });

  it('refreshes database aliases and removes stale auth files on push', async () => {
    const root = await createDrizzleProjectRoot();
    const outDir = join(root, '.void');
    await mkdir(outDir);
    await writeFile(join(outDir, 'routes.d.ts'), 'export {};');
    const staleFiles = ['auth.d.ts', 'better-auth-db.ts', 'better-auth-schema.ts'];
    await Promise.all(
      staleFiles.map(async (file) => {
        await writeFile(join(outDir, file), '');
      }),
    );
    const tsconfig = join(outDir, 'tsconfig.json');
    await writeFile(
      tsconfig,
      JSON.stringify({
        files: ['routes.d.ts', 'auth.d.ts'],
        compilerOptions: {
          paths: { 'void/routes': ['./routes.d.ts'], '@auth-schema': ['./better-auth-schema.ts'] },
        },
      }),
    );
    await rm(join(root, 'db/schema.ts'));
    await mkdir(join(root, 'db/schema'));
    await writeFile(join(root, 'db/schema/index.ts'), 'export const users = {};');

    await runDbCommand(root, { action: 'push' });

    expect(JSON.parse(await readFile(tsconfig, 'utf8'))).toEqual({
      files: ['routes.d.ts'],
      compilerOptions: {
        paths: {
          'void/routes': ['./routes.d.ts'],
          '@schema': ['../db/schema/index.ts'],
          '@schema/*': ['../db/schema/*'],
        },
      },
    });
    await Promise.all(
      staleFiles.map(async (file) => {
        expect(await pathExists(join(outDir, file))).toBe(false);
      }),
    );
  });

  it('stops before running drizzle-kit push when auth.ts fails to load', async () => {
    const root = await createDrizzleProjectRoot();
    await writeFile(
      join(root, 'auth.ts'),
      "import type { VoidAuthConfig } from 'void/auth';\nthrow new Error('broken auth config');\nexport default {} satisfies VoidAuthConfig;\n",
    );

    await expect(runDbCommand(root, { action: 'push' })).rejects.toThrow('broken auth config');
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });
});

describe('void db reset', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockRunMigrations.mockReset();
    mockGetMiniflareDatabasePath.mockReset();
    mockOpenSqliteDatabase.mockReset();
    mockGetAppliedMigrations.mockReset();
    mockWriteJournal.mockReset();
    await Promise.all(
      rootsToClean.splice(0, rootsToClean.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('SQLite: catches genuine drift before rmSync (dbPath file survives)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-reset-sqlite-'));
    rootsToClean.push(root);

    const migrationsDir = join(root, 'db', 'migrations');
    await mkdir(join(migrationsDir, 'meta'), { recursive: true });
    // The journal names a .sql file that is not on disk.
    await writeFile(
      join(migrationsDir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [
          {
            idx: 0,
            version: '7',
            when: 1,
            tag: '0001_missing',
            breakpoints: true,
          },
        ],
      }),
    );

    await writeFile(join(root, 'void.json'), JSON.stringify({}));

    const fakeDbPath = join(root, '.void', 'fake.sqlite');
    await mkdir(join(root, '.void'), { recursive: true });
    await writeFile(fakeDbPath, 'sentinel');
    mockGetMiniflareDatabasePath.mockReturnValue(fakeDbPath);
    mockRunMigrations.mockRejectedValue(new Error('runMigrations should not be called'));

    await expect(runDbCommand(root, { action: 'reset' })).rejects.toThrow();

    expect(await pathExists(fakeDbPath)).toBe(true);
    expect(mockRunMigrations).not.toHaveBeenCalled();
  });

  it('PostgreSQL: asks before dropping every table in a non-local DATABASE_URL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-reset-pg-remote-'));
    rootsToClean.push(root);
    await mkdir(join(root, 'db', 'migrations'), { recursive: true });
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }));
    await writeFile(
      join(root, '.env'),
      'DATABASE_URL="postgresql://user:secret@db.example.com:5432/prod"\n',
    );
    const stdinTty = process.stdin.isTTY;
    try {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
      const failure = runDbCommand(root, { action: 'reset' });
      await expect(failure).rejects.toThrow('"prod" on db.example.com:5432');
      await expect(failure).rejects.toThrow('--yes');
      await expect(failure).rejects.not.toThrow('secret');

      await writeFile(
        join(root, '.env'),
        'DATABASE_URL="postgresql://user:secret@localhost/prod?host=db.example.com"\n',
      );
      await expect(runDbCommand(root, { action: 'reset' })).rejects.toThrow(
        '"prod" on db.example.com:5432',
      );

      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
      mockConfirm.mockResolvedValue(false);
      // Seed checks its file before the prompt.
      await writeFile(join(root, 'db', 'seed.sql'), '');
      await expect(runDbCommand(root, { action: 'seed' })).rejects.toThrow('process.exit:0');
      expect(mockConfirm).toHaveBeenCalledOnce();

      expect(mockPgQuery).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: stdinTty });
    }
  });

  it('MySQL: drops every table and re-applies migrations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-reset-mysql-'));
    rootsToClean.push(root);
    await mkdir(join(root, 'db', 'migrations'), { recursive: true });
    await writeFile(
      join(root, 'db', 'migrations', '0000_init.sql'),
      'CREATE TABLE `users` (id INT);',
    );
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'mysql' }));
    await writeFile(join(root, '.env'), 'DATABASE_URL="mysql://root@127.0.0.1:3306/app"\n');
    mysqlQueries.length = 0;

    await runDbCommand(root, { action: 'reset' });

    expect(mysqlQueries).toContain('DROP TABLE IF EXISTS `_void_migrations`');
    expect(mysqlQueries).toContain('DROP TABLE IF EXISTS `users`');
    // A view stays when its tables are dropped, so reset drops it as a view.
    expect(mysqlQueries).toContain('DROP VIEW IF EXISTS `user_names`');
    expect(mysqlQueries).not.toContain('DROP TABLE IF EXISTS `user_names`');
    expect(mysqlQueries).toContain('CREATE TABLE `users` (id INT);');
    // The migration lock covers the drops and the new run, and deploys keep their lease table.
    const lock = mysqlQueries.findIndex((sql) => sql.startsWith('SELECT GET_LOCK'));
    const firstDrop = mysqlQueries.findIndex((sql) => sql.startsWith('DROP TABLE'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(firstDrop);
    const leaseCheck = mysqlQueries.findIndex((sql) => sql.includes('TIMESTAMPDIFF'));
    expect(leaseCheck).toBeGreaterThan(lock);
    expect(leaseCheck).toBeLessThan(firstDrop);
    expect(mysqlQueries.at(-1)).toBe('SELECT RELEASE_LOCK(?)');
    expect(mysqlQueries).not.toContain('DROP TABLE IF EXISTS `_void_migration_lock`');
  });
});

describe('void db export', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      rootsToClean.splice(0, rootsToClean.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('MySQL: exports every table with foreign key checks off', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-export-mysql-'));
    rootsToClean.push(root);
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'mysql' }));
    await writeFile(join(root, '.env'), 'DATABASE_URL="mysql://root@127.0.0.1:3306/app"\n');
    mysqlQueries.length = 0;
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    });

    await runDbCommand(root, { action: 'export' });

    expect(mysqlQueries).toContain('SHOW CREATE TABLE `users`');
    expect(mysqlQueries).toContain('SELECT * FROM `users`');
    expect(mysqlQueries.join('\n')).not.toContain('`undefined`');
    const lines = stdout.trim().split('\n');
    expect(lines[0]).toBe('SET FOREIGN_KEY_CHECKS = 0;');
    expect(lines.at(-1)).toBe('SET FOREIGN_KEY_CHECKS = 1;');
  });

  it('MySQL: skips only Void bookkeeping tables and reads values as MySQL text', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-export-mysql-'));
    rootsToClean.push(root);
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'mysql' }));
    await writeFile(join(root, '.env'), 'DATABASE_URL="mysql://root@127.0.0.1:3306/app"\n');
    mysqlQueries.length = 0;
    mysqlConnectOptions.length = 0;
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    });

    await runDbCommand(root, { action: 'export' });

    expect(mysqlQueries).toContain('SHOW CREATE TABLE `users`');
    expect(mysqlQueries).toContain('SHOW CREATE TABLE `_drafts`');
    expect(stdout).toContain("INSERT INTO `_drafts` (`id`, `title`) VALUES ('1', 'draft');");
    expect(mysqlQueries).not.toContain('SHOW CREATE TABLE `_void_migrations`');
    expect(mysqlQueries).not.toContain('SHOW CREATE TABLE `_void_migration_lock`');
    expect(mysqlConnectOptions[0]).toMatchObject({
      dateStrings: true,
      jsonStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
    // TIMESTAMP text follows the session time zone, so the dump pins it for the restore.
    expect(mysqlQueries).toContain("SET time_zone = '+00:00'");
    expect(stdout).toContain("SET time_zone = '+00:00';");
  });

  it('PostgreSQL: writes an absolute --output path as given', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-export-pg-'));
    const elsewhere = await mkdtemp(join(tmpdir(), 'void-export-out-'));
    rootsToClean.push(root, elsewhere);
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }));
    await writeFile(join(root, '.env'), 'DATABASE_URL="postgresql://u:p@127.0.0.1:5432/app"\n');
    const output = join(elsewhere, 'dump.sql');

    await runDbCommand(root, { action: 'export', output });

    expect(await pathExists(output)).toBe(true);
  });
});

/** A project whose local D1 database is a real SQLite file, opened by the unmocked runner. */
async function createLocalSqliteProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-execute-sqlite-'));
  rootsToClean.push(root);
  await writeFile(join(root, 'void.json'), JSON.stringify({}));
  const dbPath = join(root, '.void', 'local.sqlite');
  await mkdir(join(root, '.void'), { recursive: true });
  mockGetMiniflareDatabasePath.mockReturnValue(dbPath);
  const { openSqliteDatabase } = await import('../../src/migrations/runner.ts');
  const db = await openSqliteDatabase(dbPath);
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)');
  } finally {
    db.close();
  }
  return root;
}

describe('void db execute', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockGetMiniflareDatabasePath.mockReset();
    mockOpenSqliteDatabase.mockReset();
    await Promise.all(
      rootsToClean.splice(0, rootsToClean.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  // `runDbCommand` opens with a blank line, so only non-empty calls carry a table.
  function tableOutput(): string {
    return vi
      .mocked(console.log)
      .mock.calls.map((call) => String(call[0] ?? ''))
      .filter((line) => line.length > 0)
      .join('\n');
  }

  it('reads an absolute --file path as given', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-execute-abs-'));
    const elsewhere = await mkdtemp(join(tmpdir(), 'void-execute-sql-'));
    rootsToClean.push(root, elsewhere);
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'mysql' }));
    await writeFile(join(root, '.env'), 'DATABASE_URL="mysql://root@127.0.0.1:3306/app"\n');
    await writeFile(join(elsewhere, 'query.sql'), 'UPDATE users SET id = id;');
    mysqlQueries.length = 0;

    await runDbCommand(root, { action: 'execute', file: join(elsewhere, 'query.sql') });

    expect(mysqlQueries).toContain('UPDATE users SET id = id;');
  });

  it('PostgreSQL: reads an absolute --file path as given', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-execute-abs-'));
    const elsewhere = await mkdtemp(join(tmpdir(), 'void-execute-sql-'));
    rootsToClean.push(root, elsewhere);
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }));
    await writeFile(join(root, '.env'), 'DATABASE_URL="postgresql://u:p@127.0.0.1:5432/app"\n');
    await writeFile(join(elsewhere, 'query.sql'), 'UPDATE users SET id = id;');

    await runDbCommand(root, { action: 'execute', file: join(elsewhere, 'query.sql') });

    expect(mockPgQuery).toHaveBeenCalledWith('UPDATE users SET id = id;');
  });

  it('SQLite: prints rows for any single statement that returns them', async () => {
    const root = await createLocalSqliteProject();
    const reads: Array<[string, RegExp]> = [
      ['-- leading comment\nSELECT 1 AS value', /value/],
      ['WITH example AS (SELECT 1 AS value) SELECT value FROM example', /value/],
      ['PRAGMA database_list', /main/],
      ['EXPLAIN QUERY PLAN SELECT 1', /SCAN|CONSTANT ROW/i],
      ["INSERT INTO items (name) VALUES ('first') RETURNING id, name", /first/],
    ];

    for (const [sql, pattern] of reads) {
      vi.mocked(console.log).mockClear();
      await runDbCommand(root, { action: 'execute', command: sql });
      expect(tableOutput(), sql).toMatch(pattern);
    }
  });

  it('SQLite: keeps a single statement whose literal holds a semicolon', async () => {
    const root = await createLocalSqliteProject();

    await runDbCommand(root, { action: 'execute', command: "SELECT 'a;b' AS value" });

    expect(tableOutput()).toMatch(/a;b/);
  });

  it('SQLite: runs a trigger whose body holds semicolons', async () => {
    const root = await createLocalSqliteProject();

    await runDbCommand(root, {
      action: 'execute',
      command:
        'CREATE TRIGGER items_touch AFTER INSERT ON items BEGIN UPDATE items SET name = name WHERE id = new.id; END;',
    });

    expect(tableOutput()).toBe('');
    await runDbCommand(root, {
      action: 'execute',
      command: "SELECT name FROM sqlite_master WHERE type = 'trigger'",
    });
    expect(tableOutput()).toMatch(/items_touch/);
  });

  it('SQLite: runs a script whose literals hold comment markers', async () => {
    const root = await createLocalSqliteProject();

    await runDbCommand(root, {
      action: 'execute',
      command:
        "INSERT INTO items (name) VALUES ('--');\nINSERT INTO items (name) VALUES ('plain--');",
    });
    await runDbCommand(root, {
      action: 'execute',
      command: "INSERT INTO items (name) VALUES ('/*');\nINSERT INTO items (name) VALUES ('*/');",
    });

    expect(tableOutput()).toBe('');
    await runDbCommand(root, { action: 'execute', command: 'SELECT name FROM items ORDER BY id' });
    expect(tableOutput()).toContain('plain--');
    expect(tableOutput()).toContain('/*');
    const { openSqliteDatabase } = await import('../../src/migrations/runner.ts');
    const db = await openSqliteDatabase(join(root, '.void', 'local.sqlite'));
    try {
      const rows = db.prepare('SELECT name FROM items ORDER BY id').all() as Array<{
        name: string;
      }>;
      expect(rows.map((row) => row.name)).toEqual(['--', 'plain--', '/*', '*/']);
    } finally {
      db.close();
    }
  });

  it('SQLite: a failing single statement runs once', async () => {
    const root = await createLocalSqliteProject();
    await runDbCommand(root, {
      action: 'execute',
      command: 'CREATE TABLE counters (id INTEGER PRIMARY KEY, hits INTEGER, label TEXT UNIQUE)',
    });
    await runDbCommand(root, {
      action: 'execute',
      command: "INSERT INTO counters (id, hits, label) VALUES (1, 0, 'one'), (2, 0, 'two')",
    });

    await expect(
      runDbCommand(root, {
        action: 'execute',
        command: "UPDATE OR FAIL counters SET hits = hits + 1, label = 'done;x' WHERE id IN (1, 2)",
      }),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    const { openSqliteDatabase } = await import('../../src/migrations/runner.ts');
    const db = await openSqliteDatabase(join(root, '.void', 'local.sqlite'));
    try {
      const rows = db.prepare('SELECT id, hits, label FROM counters ORDER BY id').all();
      // FAIL keeps the row it already updated, and the failed statement is not replayed.
      expect(rows).toEqual([
        { id: 1, hits: 1, label: 'done;x' },
        { id: 2, hits: 0, label: 'two' },
      ]);
    } finally {
      db.close();
    }
  });

  it('SQLite: incremental vacuum reclaims the requested number of pages', async () => {
    const root = await createLocalSqliteProject();
    const { openSqliteDatabase } = await import('../../src/migrations/runner.ts');
    const db = await openSqliteDatabase(join(root, '.void', 'local.sqlite'));
    try {
      db.exec(`
        PRAGMA page_size = 4096;
        PRAGMA auto_vacuum = INCREMENTAL;
        VACUUM;
        INSERT INTO items (name) VALUES (zeroblob(262144));
        DELETE FROM items;
      `);
      const freelist = db.prepare<{ freelist_count: number }>('PRAGMA freelist_count');
      const before = freelist.get()!.freelist_count;
      expect(before).toBeGreaterThanOrEqual(20);

      await runDbCommand(root, { action: 'execute', command: 'PRAGMA incremental_vacuum(20)' });

      expect(freelist.get()!.freelist_count).toBe(before - 20);
    } finally {
      db.close();
    }
  });

  it('SQLite: SQL without a statement is a no-op', async () => {
    const root = await createLocalSqliteProject();

    await runDbCommand(root, { action: 'execute', command: '-- nothing to run' });

    expect(tableOutput()).toBe('');
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it('SQLite: prints no table for writes, DDL and empty results', async () => {
    const root = await createLocalSqliteProject();

    for (const sql of [
      "INSERT INTO items (name) VALUES ('second')",
      'CREATE TABLE extra (id INTEGER)',
      'SELECT * FROM items WHERE id < 0',
    ]) {
      vi.mocked(console.log).mockClear();
      mockLog.info.mockClear();
      await runDbCommand(root, { action: 'execute', command: sql });
      expect(tableOutput(), sql).toBe('');
      expect(mockLog.info, sql).not.toHaveBeenCalled();
    }
  });

  it('SQLite: runs a multi-statement script without printing results', async () => {
    const root = await createLocalSqliteProject();

    await runDbCommand(root, {
      action: 'execute',
      command: "INSERT INTO items (name) VALUES ('script'); SELECT name FROM items;",
    });

    expect(tableOutput()).toBe('');
    const { openSqliteDatabase } = await import('../../src/migrations/runner.ts');
    const db = await openSqliteDatabase(join(root, '.void', 'local.sqlite'));
    try {
      expect(db.prepare('SELECT name FROM items ORDER BY id').all()).toEqual([{ name: 'script' }]);
    } finally {
      db.close();
    }
  });

  describe('SQLite --json', () => {
    let stdoutWrite: MockInstance<typeof process.stdout.write>;
    beforeEach(() => {
      stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    });

    // With --json, stdout receives the results in one write and nothing else, not even a blank
    // line.
    function jsonOutput(): Array<{
      results: Array<Record<string, unknown>>;
      success: boolean;
      meta: Record<string, unknown>;
    }> {
      const writes = stdoutWrite.mock.calls;
      expect(writes).toHaveLength(1);
      const [[text]] = writes;
      expect(String(text).endsWith(']\n')).toBe(true);
      return JSON.parse(String(text)) as ReturnType<typeof jsonOutput>;
    }

    async function readItems(root: string): Promise<Array<unknown>> {
      const { openSqliteDatabase } = await import('../../src/migrations/runner.ts');
      const db = await openSqliteDatabase(join(root, '.void', 'local.sqlite'));
      try {
        return db.prepare('SELECT name FROM items ORDER BY id').all();
      } finally {
        db.close();
      }
    }

    it('prints each statement of a script with its rows and changes', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command:
          "INSERT INTO items (name) VALUES ('a'), ('b'); SELECT name FROM items ORDER BY id; " +
          'SELECT 2 AS two; CREATE TABLE extra (id INTEGER); -- trailing comment',
        json: true,
      });

      const results = jsonOutput();
      expect(results.map((result) => result.results)).toEqual([
        [],
        [{ name: 'a' }, { name: 'b' }],
        [{ two: 2 }],
        [],
      ]);
      expect(results.map((result) => result.success)).toEqual([true, true, true, true]);
      expect(results.map((result) => result.meta.changes)).toEqual([2, 0, 0, 0]);
      expect(results[0].meta.last_row_id).toBe(2);
      expect(results[0].meta.duration).toEqual(expect.any(Number));
      expect(mockLog.info).not.toHaveBeenCalled();
      const { outro } = await import('@voidzero-dev/vite-plus-prompts');
      expect(outro).not.toHaveBeenCalled();
    });

    it('keeps a column named __proto__', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command: 'SELECT 1 AS [__proto__], 2 AS a, 3 AS a',
        json: true,
      });

      const [{ results }] = jsonOutput();
      expect(Object.hasOwn(results[0], '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(results[0])).toBe(Object.prototype);
      expect(JSON.stringify(results)).toBe('[{"__proto__":1,"a":3}]');
    });

    it('keeps NULL, text, numbers, newlines and blobs apart', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command:
          "SELECT NULL AS a, 'NULL' AS b, 1 AS c, '1' AS d, 'x' || char(10) || 'y' AS e, x'00ff' AS f",
        json: true,
      });

      expect(jsonOutput()[0].results).toEqual([
        { a: null, b: 'NULL', c: 1, d: '1', e: 'x\ny', f: [0, 255] },
      ]);
    });

    it('keeps every digit of integers past 2^53, in rows and in last_row_id', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command:
          "INSERT INTO items (id, name) VALUES (9007199254740993, 'big'); " +
          'SELECT id, 9007199254740991 AS safe, -9223372036854775808 AS low FROM items',
        json: true,
      });

      const [insert, select] = jsonOutput();
      expect(insert.meta.last_row_id).toBe('9007199254740993');
      expect(select.results).toEqual([
        { id: '9007199254740993', safe: 9_007_199_254_740_991, low: '-9223372036854775808' },
      ]);
    });

    it('tells an infinite REAL apart from NULL', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command: 'SELECT 1e999 AS up, -1e999 AS down, NULL AS missing',
        json: true,
      });

      expect(jsonOutput()[0].results).toEqual([
        { up: 'Infinity', down: '-Infinity', missing: null },
      ]);
    });

    it('counts the rows a RETURNING statement wrote', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command: "INSERT INTO items (name) VALUES ('r') RETURNING id, name",
        json: true,
      });

      const [result] = jsonOutput();
      expect(result.results).toEqual([{ id: 1, name: 'r' }]);
      expect(result.meta).toMatchObject({ changes: 1, last_row_id: 1 });
    });

    it("counts the rows a view's INSTEAD OF trigger writes", async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command: [
          'CREATE VIEW item_names AS SELECT name FROM items;',
          'CREATE TRIGGER item_names_insert INSTEAD OF INSERT ON item_names BEGIN',
          '  INSERT INTO items (name) VALUES (new.name);',
          'END;',
          "INSERT INTO item_names VALUES ('v');",
          'SELECT 1;',
        ].join('\n'),
        json: true,
      });

      expect(jsonOutput().map((result) => result.meta.changes)).toEqual([0, 0, 1, 0]);
      expect(await readItems(root)).toEqual([{ name: 'v' }]);
    });

    it('splits only between statements, not inside literals, comments or a trigger body', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command: [
          'CREATE TABLE log (entry TEXT);',
          'CREATE TRIGGER items_log AFTER INSERT ON items BEGIN',
          "  INSERT INTO log VALUES ('a;b');",
          '  INSERT INTO log VALUES (new.name);',
          'END;',
          "/* ; */ INSERT INTO items (name) VALUES ('c;d'); -- ;",
          'SELECT entry AS "x;y" FROM log ORDER BY rowid;',
        ].join('\n'),
        json: true,
      });

      const results = jsonOutput();
      expect(results).toHaveLength(4);
      expect(results[3].results).toEqual([{ 'x;y': 'a;b' }, { 'x;y': 'c;d' }]);
      // A trigger's writes count toward the statement's changes, as D1 counts them.
      expect(results[2].meta.changes).toBe(3);
    });

    it('stops at a failing statement after the ones before it took effect', async () => {
      const root = await createLocalSqliteProject();

      await expect(
        runDbCommand(root, {
          action: 'execute',
          command: "INSERT INTO items (name) VALUES ('kept'); SELECT * FROM missing; SELECT 1",
          json: true,
        }),
      ).rejects.toThrow('no such table: missing');

      expect(stdoutWrite).not.toHaveBeenCalled();
      expect(await readItems(root)).toEqual([{ name: 'kept' }]);
    });

    it('reports SQL that ends inside a statement', async () => {
      const root = await createLocalSqliteProject();

      await expect(
        runDbCommand(root, { action: 'execute', command: 'SELECT 1; SELECT (2', json: true }),
      ).rejects.toThrow('incomplete input');
      expect(stdoutWrite).not.toHaveBeenCalled();
    });

    it('reports trailing input SQLite rejects instead of ignoring it', async () => {
      const root = await createLocalSqliteProject();

      for (const command of ['SELECT 1;/*', 'SELECT 1; ']) {
        await expect(
          runDbCommand(root, { action: 'execute', command, json: true }),
        ).rejects.toThrow('syntax error');
      }
      expect(stdoutWrite).not.toHaveBeenCalled();
    });

    it('prints an empty array for SQL without a statement', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, { action: 'execute', command: '-- nothing to run', json: true });

      expect(jsonOutput()).toEqual([]);
    });

    it('runs a script that opens and commits its own transaction', async () => {
      const root = await createLocalSqliteProject();

      await runDbCommand(root, {
        action: 'execute',
        command: "BEGIN; INSERT INTO items (name) VALUES ('tx'); COMMIT;",
        json: true,
      });

      expect(jsonOutput()).toHaveLength(3);
      expect(await readItems(root)).toEqual([{ name: 'tx' }]);
    });
  });
});

describe('void db status', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockRunMigrations.mockReset();
    mockGetMiniflareDatabasePath.mockReset();
    mockOpenSqliteDatabase.mockReset();
    mockGetAppliedMigrations.mockReset();
    mockWriteJournal.mockReset();
    await Promise.all(
      rootsToClean.splice(0, rootsToClean.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('SQLite: corrupted _journal.json fails with a readable error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-status-corrupt-journal-'));
    rootsToClean.push(root);

    const migrationsDir = join(root, 'db', 'migrations');
    await mkdir(join(migrationsDir, 'meta'), { recursive: true });
    await writeFile(join(migrationsDir, '0001_a.sql'), '-- a\n');
    await writeFile(join(migrationsDir, 'meta', '_journal.json'), '{invalid');
    await writeFile(join(root, 'void.json'), JSON.stringify({}));

    await expect(runDbCommand(root, { action: 'status' })).rejects.toThrow('_journal.json');
  });

  it('PostgreSQL: reports an unreachable local database instead of pending migrations', async () => {
    const root = await createRenameProjectRoot({ files: { '0000_init.sql': 'SELECT 1;' } });
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }));
    await writeFile(join(root, '.env'), 'DATABASE_URL="postgresql://u:p@127.0.0.1:5432/app"\n');
    mockPgQuery.mockRejectedValueOnce(
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }),
    );

    await runDbCommand(root, { action: 'status' });

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
    expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining('unknown'));
    expect(mockLog.info).not.toHaveBeenCalledWith(expect.stringContaining('pending'));
  });

  it('PostgreSQL: reports a missing DATABASE_URL instead of pending migrations', async () => {
    const root = await createRenameProjectRoot({ files: { '0000_init.sql': 'SELECT 1;' } });
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }));

    await runDbCommand(root, { action: 'status' });

    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('DATABASE_URL not found in .env'),
    );
    expect(mockLog.info).not.toHaveBeenCalledWith(expect.stringContaining('pending'));
  });

  it('SQLite: shows the rest when the local database cannot be read', async () => {
    const root = await createRenameProjectRoot({ files: { '0000_init.sql': 'SELECT 1;' } });
    mockGetAppliedMigrations.mockRejectedValueOnce(new Error('file is not a database'));

    await runDbCommand(root, { action: 'status' });

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('file is not a database'));
    expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining('unknown'));
  });

  it('says when the deployed migrations cannot be read', async () => {
    const root = await createRenameProjectRoot({ files: { '0000_init.sql': 'SELECT 1;' } });
    mockGetToken.mockReturnValueOnce('token');
    mockReadProjectConfig.mockReturnValueOnce({ projectId: 'prj_1', slug: 'app' });
    mockGetMigrationStatus.mockRejectedValueOnce(new Error('HTTP 401'));

    await runDbCommand(root, { action: 'status' });

    expect(mockLog.warn).toHaveBeenCalledWith('Deployed migration status is unavailable: HTTP 401');
  });

  describe('a migration that deletes rows of another table', () => {
    const LOSSY = '0001_rebuild_users.sql';
    const createLossyProject = () =>
      createRenameProjectRoot({
        files: {
          '0000_init.sql':
            'CREATE TABLE users (id INTEGER PRIMARY KEY); CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE);',
          [LOSSY]:
            '-- void:allow-destructive\nCREATE TABLE new_users (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO new_users (id) SELECT id FROM users; DROP TABLE users; ALTER TABLE new_users RENAME TO users;',
        },
      });
    const linkWithApplied = (...names: Array<string>) => {
      mockGetToken.mockReturnValueOnce('token');
      mockReadProjectConfig.mockReturnValueOnce({ projectId: 'prj_1', slug: 'app' });
      mockGetMigrationStatus.mockResolvedValueOnce({
        applied: names.map((name) => ({ name, applied_at: '' })),
      });
    };

    it('fails while it is pending on the deployed database', async () => {
      const root = await createLossyProject();
      linkWithApplied('0000_init.sql');

      await expect(runDbCommand(root, { action: 'status' })).rejects.toThrow(
        `${LOSSY} drops users: deletes rows in posts`,
      );
    });

    it('passes once the deployed database has applied it', async () => {
      const root = await createLossyProject();
      linkWithApplied('0000_init.sql', LOSSY);

      await runDbCommand(root, { action: 'status' });

      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    it('warns when the deployed migrations are unknown', async () => {
      const root = await createLossyProject();

      await runDbCommand(root, { action: 'status' });

      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining(`${LOSSY} drops users: deletes rows in posts`),
      );
    });
  });

  it('counts remote pending files, not tracked names, in the status summary', async () => {
    // Another branch applied 0001 and 0002 remotely, which are not on disk here.
    const root = await createRenameProjectRoot({
      files: { '0000_a.sql': 'SELECT 1;', '0003_d.sql': 'SELECT 1;' },
    });
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }));
    mockReadDeploymentPlatform.mockReturnValueOnce('cloudflare');
    mockPgQuery.mockResolvedValueOnce({
      rows: [{ name: '0000_a.sql' }, { name: '0001_b.sql' }, { name: '0002_c.sql' }],
    });
    const databaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://u:p@db.example.com:5432/prod';
    try {
      await runDbCommand(root, { action: 'status' });
    } finally {
      if (databaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = databaseUrl;
      }
    }

    const { outro } = await import('@voidzero-dev/vite-plus-prompts');
    expect(outro).toHaveBeenCalledWith('2 migrations, 1 pending remotely');
  });
});

describe('void db rename-migrations', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Return a path that does NOT exist so the SQLite tracking branch no-ops.
    mockGetMiniflareDatabasePath.mockReturnValue(join(tmpdir(), 'nonexistent-void-rename.sqlite'));
    // afterEach resets these mocks, so reinstall the defaults.
    mockGetToken.mockImplementation(() => null);
    mockReadProjectConfig.mockImplementation(() => null);
    // A project that was never deployed has no saved deployment platform.
    mockReadDeploymentPlatform.mockImplementation(() => null);
    mockRenameMigrations.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockOpenSqliteDatabase.mockReset();
    mockGetAppliedMigrations.mockReset();
    mockRunMigrations.mockReset();
    mockWriteJournal.mockReset();
    mockGetToken.mockReset();
    mockReadProjectConfig.mockReset();
    mockRenameMigrations.mockReset();
    mockReadDeploymentPlatform.mockReset();
    mockMySqlQuery.mockReset();
    await Promise.all(
      rootsToClean.splice(0, rootsToClean.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('renames .sql files, journal tags and snapshots together (sqlite)', async () => {
    const root = await createRenameProjectRoot({
      files: {
        '0001_a.sql': '-- a\n',
        '0002_b.sql': '-- b\n',
      },
    });
    const migrationsDir = join(root, 'db', 'migrations');
    const metaDir = join(migrationsDir, 'meta');
    const snapshotContentsA = '{"id":"snap-a","prevId":null}';
    const snapshotContentsB = '{"id":"snap-b","prevId":"snap-a"}';
    await writeFile(join(metaDir, '0001_snapshot.json'), snapshotContentsA);
    await writeFile(join(metaDir, '0002_snapshot.json'), snapshotContentsB);

    await runDbCommand(root, { action: 'rename-migrations' });

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^\d{14}_a\.sql$/);
    expect(files[1]).toMatch(/^\d{14}_b\.sql$/);

    const journal = JSON.parse(await readFile(join(metaDir, '_journal.json'), 'utf8')) as {
      entries: Array<{ tag: string; idx: number; when: number }>;
      version: string;
      dialect: string;
    };
    expect(journal.version).toBe('7');
    expect(journal.dialect).toBe('sqlite');
    expect(journal.entries).toHaveLength(2);
    const tagsOnDisk = files.map((f) => f.replace(/\.sql$/, ''));
    expect(journal.entries.map((e: { tag: string }) => e.tag).sort()).toEqual(tagsOnDisk.sort());
    expect(journal.entries[0].idx).toBe(0);
    expect(journal.entries[1].idx).toBe(1);
    expect(journal.entries[0].when).toBe(1_700_000_000_000);
    expect(journal.entries[1].when).toBe(1_700_000_000_001);

    // Drizzle-kit names a snapshot after the tag's part before the first underscore.
    const [prefixA, prefixB] = tagsOnDisk.map((tag) => tag.split('_')[0]);
    const snapshots = (await readdir(metaDir)).filter((f) => f.endsWith('_snapshot.json'));
    expect(snapshots.sort()).toEqual([`${prefixA}_snapshot.json`, `${prefixB}_snapshot.json`]);
    expect(await readFile(join(metaDir, `${prefixA}_snapshot.json`), 'utf8')).toBe(
      snapshotContentsA,
    );
    expect(await readFile(join(metaDir, `${prefixB}_snapshot.json`), 'utf8')).toBe(
      snapshotContentsB,
    );

    const { collectMigrations } = await import('../../src/migrations/collect.ts');
    const { assertJournalCoherence } = await import('../../src/migrations/validate.ts');
    expect(() =>
      assertJournalCoherence(migrationsDir, collectMigrations(migrationsDir)),
    ).not.toThrow();
  });

  it('renames legacy bare projects without a journal (no _journal.json, no snapshots)', async () => {
    const root = await createRenameProjectRoot({
      files: {
        '0001_a.sql': '-- a\n',
        '0002_b.sql': '-- b\n',
      },
      withJournal: false,
    });

    const migrationsDir = join(root, 'db', 'migrations');
    const journalPathOnDisk = join(migrationsDir, 'meta', '_journal.json');
    expect(await pathExists(journalPathOnDisk)).toBe(false);

    const Database = (await import('better-sqlite3')).default;
    const dbPath = join(root, '.void', 'legacy.sqlite');
    await mkdir(join(root, '.void'), { recursive: true });
    const db = new Database(dbPath);
    db.exec(
      'CREATE TABLE _void_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);' +
        "INSERT INTO _void_migrations (name, applied_at) VALUES ('0001_a.sql', '2025-01-01T00:00:00Z');" +
        "INSERT INTO _void_migrations (name, applied_at) VALUES ('0002_b.sql', '2025-01-02T00:00:00Z');",
    );
    db.close();
    mockGetMiniflareDatabasePath.mockReturnValue(dbPath);

    await runDbCommand(root, { action: 'rename-migrations' });

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^\d{14}_a\.sql$/);
    expect(files[1]).toMatch(/^\d{14}_b\.sql$/);

    expect(await pathExists(journalPathOnDisk)).toBe(false);
    const metaDir = join(migrationsDir, 'meta');
    if (await pathExists(metaDir)) {
      expect(await readdir(metaDir)).toEqual([]);
    }

    const verify = new Database(dbPath);
    const names = verify.prepare('SELECT name FROM _void_migrations ORDER BY name').all() as Array<{
      name: string;
    }>;
    verify.close();
    expect(names).toHaveLength(2);
    expect(names[0].name).toMatch(/^\d{14}_a\.sql$/);
    expect(names[1].name).toMatch(/^\d{14}_b\.sql$/);
  }, 15_000);

  it('restores journal on rollback when sqlite tracking update fails', async () => {
    const root = await createRenameProjectRoot({
      files: {
        '0001_a.sql': '-- a\n',
        '0002_b.sql': '-- b\n',
      },
    });

    const migrationsDir = join(root, 'db', 'migrations');
    await writeFile(join(migrationsDir, 'meta', '0001_snapshot.json'), '{"id":"snap-a"}');
    await writeFile(join(migrationsDir, 'meta', '0002_snapshot.json'), '{"id":"snap-b"}');
    const journalPathOnDisk = join(migrationsDir, 'meta', '_journal.json');
    const originalJournalBytes = await readFile(journalPathOnDisk);

    // The SQLite tracking branch runs only when the database file exists.
    const fakeDbPath = join(root, '.void', 'fake.sqlite');
    await mkdir(join(root, '.void'), { recursive: true });
    await writeFile(fakeDbPath, '');
    mockGetMiniflareDatabasePath.mockReturnValue(fakeDbPath);

    mockOpenSqliteDatabase.mockImplementation(() => {
      throw new Error('boom');
    });

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      'db: Failed to update SQLite tracking table. File renames have been reverted.',
    );

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(files).toEqual(['0001_a.sql', '0002_b.sql']);

    const afterBytes = await readFile(journalPathOnDisk);
    expect(afterBytes.equals(originalJournalBytes)).toBe(true);
  });

  it('renames bare-legacy placeholder journal projects (empty entries, no snapshots)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-rename-placeholder-'));
    rootsToClean.push(root);

    const migrationsDir = join(root, 'db', 'migrations');
    await mkdir(join(migrationsDir, 'meta'), { recursive: true });
    await writeFile(join(migrationsDir, '0000_foo.sql'), '-- foo\n');
    await writeFile(join(migrationsDir, '0001_bar.sql'), '-- bar\n');
    // An empty placeholder journal counts as bare legacy, so the snapshot check is skipped.
    await writeFile(
      join(migrationsDir, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'sqlite', entries: [] }, null, 2) + '\n',
    );
    await writeFile(join(root, 'void.json'), JSON.stringify({}));

    expect(await readdir(join(migrationsDir, 'meta'))).toEqual(['_journal.json']);
    expect(await pathExists(join(migrationsDir, 'migrations.js'))).toBe(false);

    await runDbCommand(root, { action: 'rename-migrations' });

    const sqlFiles = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(sqlFiles).toHaveLength(2);
    expect(sqlFiles[0]).toMatch(/^\d{14}_foo\.sql$/);
    expect(sqlFiles[1]).toMatch(/^\d{14}_bar\.sql$/);

    const errorMessages = mockLog.error.mock.calls.map((call) => String(call[0])).join('\n');
    expect(errorMessages).not.toContain('snapshot files are missing');
    expect(errorMessages).not.toContain('drizzle-managed project');
  });

  it('refuses to rename when db/migrations has journal/file drift (missing .sql)', async () => {
    // The journal lists 0002_second, which is not on disk.
    const root = await createRenameProjectRoot({
      files: {
        '0001_first.sql': '-- first\n',
      },
      journalEntries: [
        {
          idx: 0,
          version: '7',
          when: 1_700_000_000_000,
          tag: '0001_first',
          breakpoints: true,
        },
        {
          idx: 1,
          version: '7',
          when: 1_700_000_000_001,
          tag: '0002_second',
          breakpoints: true,
        },
      ],
    });
    const migrationsDir = join(root, 'db', 'migrations');
    const journalPathOnDisk = join(migrationsDir, 'meta', '_journal.json');
    const originalJournalBytes = await readFile(journalPathOnDisk);

    const failure = runDbCommand(root, { action: 'rename-migrations' });
    await expect(failure).rejects.toThrow('Migration drift detected');
    await expect(failure).rejects.toThrow('db/migrations/0002_second.sql');

    const filesAfter = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(filesAfter).toEqual(['0001_first.sql']);
    expect((await readFile(journalPathOnDisk)).equals(originalJournalBytes)).toBe(true);
  });

  it('refuses to rename when db/migrations/migrations.js is present (bundled mode)', async () => {
    // The journal is coherent, so only the bundled-mode guard can stop this rename.
    const root = await createRenameProjectRoot({
      files: {
        '0001_a.sql': '-- a\n',
        '0002_b.sql': '-- b\n',
      },
    });
    const migrationsDir = join(root, 'db', 'migrations');
    const journalPathOnDisk = join(migrationsDir, 'meta', '_journal.json');
    const originalJournalBytes = await readFile(journalPathOnDisk);
    const bundledPath = join(migrationsDir, 'migrations.js');
    await writeFile(
      bundledPath,
      "import m0000 from './0001_a.sql?raw';\n" +
        "import m0001 from './0002_b.sql?raw';\n" +
        'export default { migrations: { m0000, m0001 } };\n',
    );
    const originalBundleBytes = await readFile(bundledPath);

    const failure = runDbCommand(root, { action: 'rename-migrations' });
    await expect(failure).rejects.toThrow(/bundled migration format/);
    await expect(failure).rejects.toThrow('db/migrations/migrations.js');

    const sqlFiles = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(sqlFiles).toEqual(['0001_a.sql', '0002_b.sql']);

    expect((await readFile(journalPathOnDisk)).equals(originalJournalBytes)).toBe(true);
    expect(await pathExists(bundledPath)).toBe(true);
    expect((await readFile(bundledPath)).equals(originalBundleBytes)).toBe(true);
  });

  it('rollback restores .sql names, snapshots and journal bytes when the journal rewrite fails', async () => {
    const root = await createRenameProjectRoot({
      files: {
        '0001_a.sql': '-- a\n',
        '0002_b.sql': '-- b\n',
      },
    });

    const migrationsDir = join(root, 'db', 'migrations');
    const snapshotContentsA = '{"id":"snap-a"}';
    const snapshotContentsB = '{"id":"snap-b"}';
    await writeFile(join(migrationsDir, 'meta', '0001_snapshot.json'), snapshotContentsA);
    await writeFile(join(migrationsDir, 'meta', '0002_snapshot.json'), snapshotContentsB);

    const journalPathOnDisk = join(migrationsDir, 'meta', '_journal.json');
    const originalJournalBytes = await readFile(journalPathOnDisk);

    mockWriteJournal.mockImplementation(() => {
      throw new Error('simulated writeJournal failure');
    });

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      'db: Failed to update db/migrations/meta/_journal.json. File renames have been reverted.',
    );

    const sqlFiles = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(sqlFiles).toEqual(['0001_a.sql', '0002_b.sql']);

    const metaDir = join(migrationsDir, 'meta');
    expect(await readFile(join(metaDir, '0001_snapshot.json'), 'utf8')).toBe(snapshotContentsA);
    expect(await readFile(join(metaDir, '0002_snapshot.json'), 'utf8')).toBe(snapshotContentsB);
    const allSnapshots = (await readdir(metaDir)).filter((f) => f.endsWith('_snapshot.json'));
    expect(allSnapshots.sort()).toEqual(['0001_snapshot.json', '0002_snapshot.json']);

    expect((await readFile(journalPathOnDisk)).equals(originalJournalBytes)).toBe(true);
  });

  it('refuses a missing snapshot before renaming remote records (linked project)', async () => {
    mockGetToken.mockReturnValue('test-token');
    mockReadProjectConfig.mockReturnValue({ projectId: 'proj-under-test', slug: 'under-test' });
    mockRenameMigrations.mockImplementation(() => {
      throw new Error('client.renameMigrations must not run before preflight');
    });

    const root = await createRenameProjectRoot({
      files: {
        '0000_foo.sql': '-- foo\n',
        '0001_bar.sql': '-- bar\n',
      },
    });

    const migrationsDir = join(root, 'db', 'migrations');
    const metaDir = join(migrationsDir, 'meta');
    // 0001_snapshot.json is missing.
    await writeFile(join(metaDir, '0000_snapshot.json'), '{"id":"snap-0000","prevId":null}');

    const journalPathOnDisk = join(metaDir, '_journal.json');
    const originalJournalBytes = await readFile(journalPathOnDisk);

    const failure = runDbCommand(root, { action: 'rename-migrations' });
    await expect(failure).rejects.toThrow('snapshot files are missing');
    await expect(failure).rejects.toThrow('db/migrations/meta/0001_snapshot.json');

    expect(mockRenameMigrations).not.toHaveBeenCalled();

    const filesAfter = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(filesAfter).toEqual(['0000_foo.sql', '0001_bar.sql']);
    expect((await readFile(journalPathOnDisk)).equals(originalJournalBytes)).toBe(true);
    expect(await pathExists(join(metaDir, '0000_snapshot.json'))).toBe(true);
  });

  it('refuses direct Cloudflare deploys before renaming anything', async () => {
    mockReadDeploymentPlatform.mockReturnValue('cloudflare');
    // A project that moved from Void keeps its old link, so the hosted rename must not run either.
    mockGetToken.mockReturnValue('test-token');
    mockReadProjectConfig.mockReturnValue({ projectId: 'proj-under-test', slug: 'under-test' });
    const root = await createRenameProjectRoot({
      files: { '0001_a.sql': '-- a\n', '0002_b.sql': '-- b\n' },
      withJournal: false,
    });
    const migrationsDir = join(root, 'db', 'migrations');

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      'direct Cloudflare',
    );

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql'));
    expect(files.sort()).toEqual(['0001_a.sql', '0002_b.sql']);
    expect(mockRenameMigrations).not.toHaveBeenCalled();
  });

  // `.void/project.json` is not checked in, so a fresh checkout of a deployed app has no saved platform.
  it.each([
    {
      name: 'a root Wrangler config with a D1 database id',
      async write(root: string): Promise<void> {
        await writeFile(
          join(root, 'wrangler.jsonc'),
          JSON.stringify({
            d1_databases: [
              {
                binding: 'DB',
                database_name: 'app',
                database_id: '11111111-2222-3333-4444-555555555555',
              },
            ],
          }),
        );
      },
    },
    {
      name: 'void.lock.json with a Hyperdrive id',
      async write(root: string): Promise<void> {
        await rm(join(root, 'void.json'));
        await writeFile(join(root, 'void.config.ts'), "export default { database: 'pg' };\n");
        await writeFile(
          join(root, '.env'),
          'DATABASE_URL="postgresql://postgres@127.0.0.1:5432/app"\n',
        );
        const resolved = { hyperdrive: [{ binding: 'HYPERDRIVE', id: 'a'.repeat(32) }] };
        await writeFile(
          join(root, 'void.lock.json'),
          JSON.stringify({ version: 1, source: {}, resolved, text: JSON.stringify(resolved) }),
        );
      },
    },
  ])('refuses a fresh checkout of a direct Cloudflare app ($name)', async ({ write }) => {
    const root = await createRenameProjectRoot({
      files: { '0001_a.sql': '-- a\n', '0002_b.sql': '-- b\n' },
      withJournal: false,
    });
    await write(root);

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      'direct Cloudflare',
    );

    const files = (await readdir(join(root, 'db', 'migrations'))).filter((f) => f.endsWith('.sql'));
    expect(files.sort()).toEqual(['0001_a.sql', '0002_b.sql']);
  });

  // Deploy creates the Hyperdrive and replaces any id that is not a real one.
  it('renames a fresh checkout whose Hyperdrive id is a placeholder', async () => {
    const root = await createRenameProjectRoot({
      files: { '0001_a.sql': '-- a\n', '0002_b.sql': '-- b\n' },
      withJournal: false,
    });
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }));
    await writeFile(
      join(root, '.env'),
      'DATABASE_URL="postgresql://postgres@127.0.0.1:5432/app"\n',
    );
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({ hyperdrive: [{ binding: 'HYPERDRIVE', id: 'local' }] }),
    );

    await runDbCommand(root, { action: 'rename-migrations' });

    const files = (await readdir(join(root, 'db', 'migrations'))).filter((f) => f.endsWith('.sql'));
    expect(files.sort()).toEqual([
      expect.stringMatching(/^\d{14}_a\.sql$/),
      expect.stringMatching(/^\d{14}_b\.sql$/),
    ]);
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  async function migrationFiles(root: string): Promise<Array<string>> {
    const entries = await readdir(join(root, 'db', 'migrations'));
    return entries.filter((entry) => entry.endsWith('.sql')).sort();
  }

  async function createLinkedCheckout(): Promise<string> {
    const root = await createRenameProjectRoot({
      files: { '0001_a.sql': '-- a\n', '0002_b.sql': '-- b\n' },
    });
    const metaDir = join(root, 'db', 'migrations', 'meta');
    await writeFile(join(metaDir, '0001_snapshot.json'), '{"id":"snap-a"}');
    await writeFile(join(metaDir, '0002_snapshot.json'), '{"id":"snap-b"}');
    return root;
  }

  /** Like the platform: a repeated rename succeeds, and one of an unknown migration fails. */
  function linkProjectWithRecords(names: Array<string>): Set<string> {
    mockGetToken.mockImplementation(() => 'token');
    mockReadProjectConfig.mockImplementation(() => ({ projectId: 'p1', slug: 'app' }));
    const applied = new Set(names);
    mockRenameMigrations.mockImplementation(async (_projectId, renames) => {
      for (const { from, to } of renames) {
        if (!applied.delete(from) && !applied.has(to)) {
          throw new Error(`No applied migration matches: ${from}.`);
        }
        applied.add(to);
      }
      return { ok: true };
    });
    return applied;
  }

  /** Every local file and record that a rename changes. */
  async function localState(root: string, databasePath: string) {
    const metaDir = join(root, 'db', 'migrations', 'meta');
    const { DatabaseSync } = await import('node:sqlite');
    using database = new DatabaseSync(databasePath, { readOnly: true });
    return {
      files: await migrationFiles(root),
      meta: (await readdir(metaDir)).sort(),
      journal: await readFile(join(metaDir, '_journal.json'), 'utf8'),
      records: database.prepare('SELECT name FROM _void_migrations ORDER BY name').all(),
    };
  }

  async function createLocalDatabase(root: string, names: Array<string>): Promise<string> {
    const { DatabaseSync } = await import('node:sqlite');
    await mkdir(join(root, '.void'), { recursive: true });
    const databasePath = join(root, '.void', 'local.sqlite');
    using database = new DatabaseSync(databasePath);
    database.exec('CREATE TABLE _void_migrations (name TEXT PRIMARY KEY, applied_at TEXT)');
    for (const name of names) {
      database.prepare('INSERT INTO _void_migrations VALUES (?, 1)').run(name);
    }
    mockGetMiniflareDatabasePath.mockReturnValue(databasePath);
    return databasePath;
  }

  it('undoes the local rename, and only its own records, when the platform fails', async () => {
    const applied = linkProjectWithRecords(['0001_a.sql', '0002_b.sql']);
    const root = await createLinkedCheckout();
    // Another checkout renamed the first record.
    const databasePath = await createLocalDatabase(root, ['20000101000000_a.sql', '0002_b.sql']);
    const before = await localState(root, databasePath);
    const { PlatformApiError } = await import('../../src/cli/client.ts');
    mockRenameMigrations.mockRejectedValue(new PlatformApiError('Failed to rename', 403, ''));

    const failure = runDbCommand(root, { action: 'rename-migrations' });
    await expect(failure).rejects.toThrow('Local changes have been reverted');
    await expect(failure).rejects.not.toThrow('Do not deploy');

    expect(await localState(root, databasePath)).toEqual(before);
    expect([...applied]).toEqual(['0001_a.sql', '0002_b.sql']);
  });

  it('PostgreSQL: undoes only the records that this checkout renamed', async () => {
    linkProjectWithRecords(['0001_a.sql', '0002_b.sql']);
    mockRenameMigrations.mockRejectedValue(new Error('fetch failed'));
    const root = await createLinkedCheckout();
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }));
    await writeFile(
      join(root, '.env'),
      'DATABASE_URL="postgresql://postgres@127.0.0.1:5432/app"\n',
    );
    const { PGlite } = await import('@electric-sql/pglite');
    await using database = new PGlite();
    await database.exec(
      'CREATE TABLE _void_migrations (name TEXT PRIMARY KEY);' +
        "INSERT INTO _void_migrations VALUES ('20000101000000_a.sql'), ('0002_b.sql');",
    );
    mockPgQuery.mockImplementation((sql, params) => database.query(sql, params));

    await expect(
      runDbCommand(root, { action: 'rename-migrations' }).finally(() => mockPgQuery.mockReset()),
    ).rejects.toThrow('Local changes have been reverted');

    const { rows } = await database.query('SELECT name FROM _void_migrations ORDER BY name');
    expect(rows).toEqual([{ name: '0002_b.sql' }, { name: '20000101000000_a.sql' }]);
    expect(await migrationFiles(root)).toEqual(['0001_a.sql', '0002_b.sql']);
  }, 30_000);

  it('undoes the local rename on Ctrl+C while it waits for the platform', async () => {
    linkProjectWithRecords(['0001_a.sql', '0002_b.sql']);
    const root = await createLinkedCheckout();
    const databasePath = await createLocalDatabase(root, ['0001_a.sql', '0002_b.sql']);
    const before = await localState(root, databasePath);
    mockRenameMigrations.mockImplementation(async (_projectId, _renames, options) => {
      process.emit('SIGINT');
      options?.signal?.throwIfAborted();
      return { ok: true };
    });

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      'Do not deploy or migrate from this checkout before that',
    );

    expect(await localState(root, databasePath)).toEqual(before);
  });

  it.each([
    {
      step: 'a snapshot',
      async fail(root: string): Promise<void> {
        // The second snapshot can't replace a folder.
        const target = join(root, 'db/migrations/meta/20000101000001_snapshot.json');
        await mkdir(join(target, 'folder'), { recursive: true });
      },
    },
    {
      step: 'the journal',
      async fail(): Promise<void> {
        mockWriteJournal.mockImplementation(() => {
          throw new Error('EROFS: read-only file system');
        });
      },
    },
    {
      step: 'the local database',
      async fail(): Promise<void> {
        mockOpenSqliteDatabase.mockImplementation(() => {
          throw new Error('database is locked');
        });
      },
    },
  ])('never calls the platform when renaming $step fails', async ({ fail }) => {
    linkProjectWithRecords(['0001_a.sql', '0002_b.sql']);
    const root = await createLinkedCheckout();
    const databasePath = await createLocalDatabase(root, ['0001_a.sql', '0002_b.sql']);
    await fail(root);
    const before = await localState(root, databasePath);

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow('reverted');

    expect(await localState(root, databasePath)).toEqual(before);
    expect(mockRenameMigrations).not.toHaveBeenCalled();
  });

  it('refuses a linked project without a login before renaming anything', async () => {
    linkProjectWithRecords(['0001_a.sql', '0002_b.sql']);
    mockGetToken.mockImplementation(() => null);
    const root = await createLinkedCheckout();

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      'void account login',
    );

    expect(await migrationFiles(root)).toEqual(['0001_a.sql', '0002_b.sql']);
  });

  it('finishes a rename when the answer of the platform to the first try was lost', async () => {
    const root = await createRenameProjectRoot({
      files: { '0001_a.sql': '-- a\n', '0002_b.sql': '-- b\n' },
      withJournal: false,
    });
    const migrationsDir = join(root, 'db', 'migrations');
    const applied = linkProjectWithRecords(['0001_a.sql', '0002_b.sql']);
    const rename = mockRenameMigrations.getMockImplementation()!;
    mockRenameMigrations.mockImplementationOnce(async (...args) => {
      await rename(...args);
      throw new Error('fetch failed');
    });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-10T16:15:00Z') });
    try {
      const failure = runDbCommand(root, { action: 'rename-migrations' });
      await expect(failure).rejects.toThrow('fetch failed');
      await expect(failure).rejects.toThrow('Do not deploy or migrate from this checkout');
      expect(await migrationFiles(root)).toEqual(['0001_a.sql', '0002_b.sql']);
      vi.setSystemTime(new Date('2026-04-10T16:20:00Z'));
      // As `void db generate` does between the two tries.
      await writeFile(join(migrationsDir, '20260410161800_c.sql'), '-- c\n');
      await runDbCommand(root, { action: 'rename-migrations' });
    } finally {
      vi.useRealTimers();
    }

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.map((file) => file.slice(15))).toEqual(['a.sql', 'b.sql', 'c.sql']);
    expect([...applied].sort()).toEqual(files.slice(0, 2));
  });

  it('keeps the rename of another checkout when this one fails locally', async () => {
    const applied = linkProjectWithRecords(['0001_a.sql', '0002_b.sql']);
    const [first, second] = [await createLinkedCheckout(), await createLinkedCheckout()];

    await runDbCommand(first, { action: 'rename-migrations' });
    mockWriteJournal.mockImplementation(() => {
      throw new Error('EROFS: read-only file system');
    });
    await expect(runDbCommand(second, { action: 'rename-migrations' })).rejects.toThrow('EROFS');

    // The next apply runs each file that the platform doesn't list.
    const files = await migrationFiles(first);
    expect(files.filter((file) => !applied.has(file))).toEqual([]);
    expect(await migrationFiles(second)).toEqual(['0001_a.sql', '0002_b.sql']);
  });

  it('renames to timestamps before the earliest one in the folder', async () => {
    const root = await createRenameProjectRoot({
      files: {
        '0001_a.sql': '-- a\n',
        '0002_b.sql': '-- b\n',
        '20000101000000_c.sql': '-- c\n',
      },
      withJournal: false,
    });

    await runDbCommand(root, { action: 'rename-migrations' });

    const files = (await readdir(join(root, 'db', 'migrations'))).filter((f) => f.endsWith('.sql'));
    expect(files.sort()).toEqual([
      '19991231235958_a.sql',
      '19991231235959_b.sql',
      '20000101000000_c.sql',
    ]);
  });

  it('refuses a Void project that is not linked', async () => {
    mockReadDeploymentPlatform.mockReturnValue('void');
    const root = await createRenameProjectRoot({
      files: { '0001_a.sql': '-- a\n', '0002_b.sql': '-- b\n' },
      withJournal: false,
    });

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      '`void project link`',
    );

    const files = (await readdir(join(root, 'db', 'migrations'))).filter((f) => f.endsWith('.sql'));
    expect(files.sort()).toEqual(['0001_a.sql', '0002_b.sql']);
  });

  async function createMySqlRenameRoot(): Promise<string> {
    const root = await createRenameProjectRoot({
      files: { '0001_a.sql': '-- a\n', '0002_b.sql': '-- b\n' },
      withJournal: false,
    });
    await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'mysql' }));
    await writeFile(join(root, '.env'), 'DATABASE_URL="mysql://root@127.0.0.1:3306/app"\n');
    mysqlQueries.length = 0;
    mysqlUpdates.length = 0;
    mysqlRenamedRows.length = 0;
    return root;
  }

  it('MySQL: commits the tracking renames in one transaction', async () => {
    const root = await createMySqlRenameRoot();

    await runDbCommand(root, { action: 'rename-migrations' });

    const begin = mysqlQueries.indexOf('START TRANSACTION');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(mysqlQueries.slice(begin).map((sql) => sql.split(' ')[0])).toEqual([
      'START',
      'UPDATE',
      'SELECT',
      'UPDATE',
      'SELECT',
      'COMMIT',
    ]);
  });

  it('MySQL: undoes only the records that this checkout renamed', async () => {
    linkProjectWithRecords(['0001_a.sql', '0002_b.sql']);
    mockRenameMigrations.mockRejectedValue(new Error('fetch failed'));
    const root = await createMySqlRenameRoot();
    mysqlRenamedRows.push(0, 1);

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      'Local changes have been reverted',
    );

    expect(mysqlUpdates.map(({ params }) => params)).toEqual([
      ['20000101000000_a.sql', '0001_a.sql'],
      ['20000101000001_b.sql', '0002_b.sql'],
      ['0002_b.sql', '20000101000001_b.sql'],
    ]);
  });

  it('MySQL: rolls back every tracking rename when one fails', async () => {
    const root = await createMySqlRenameRoot();
    let updates = 0;
    mockMySqlQuery.mockImplementation((sql) => {
      if (sql.startsWith('UPDATE') && ++updates === 2) {
        throw new Error('Lock wait timeout exceeded');
      }
    });

    await expect(runDbCommand(root, { action: 'rename-migrations' })).rejects.toThrow(
      'db: Failed to update MySQL tracking table. File renames have been reverted.',
    );

    const begin = mysqlQueries.indexOf('START TRANSACTION');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(mysqlQueries.slice(begin).map((sql) => sql.split(' ')[0])).toEqual([
      'START',
      'UPDATE',
      'SELECT',
      'UPDATE',
      'ROLLBACK',
    ]);
    const files = (await readdir(join(root, 'db', 'migrations'))).filter((f) => f.endsWith('.sql'));
    expect(files.sort()).toEqual(['0001_a.sql', '0002_b.sql']);
  });
});
