import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { toSlash } from 'pathslash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { getToken } from '../../src/cli/auth.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as output from '../../src/cli/output.ts';
import { writeDeploymentPlatform } from '../../src/cli/project.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

const mockIntro = vi.fn<(...args: Array<unknown>) => void>();
const mockConfirm = vi.fn<(...args: Array<unknown>) => Promise<boolean | symbol>>();
const mockNote = vi.fn<(...args: Array<unknown>) => void>();
const mockOutro = vi.fn<(...args: Array<unknown>) => void>();
const mockLog = {
  error: vi.fn<(...args: Array<unknown>) => void>(),
  info: vi.fn<(...args: Array<unknown>) => void>(),
  message: vi.fn<(...args: Array<unknown>) => void>(),
  step: vi.fn<(...args: Array<unknown>) => void>(),
  success: vi.fn<(...args: Array<unknown>) => void>(),
  warn: vi.fn<(...args: Array<unknown>) => void>(),
};
const mockGetMiniflareDatabasePath =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<typeof import('../../src/migrations/runner.ts').getMiniflareDatabasePath>
  >();
const mockGetAppliedMigrations =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<typeof import('../../src/migrations/runner.ts').getAppliedMigrations>
  >();
const mockRunMigrations =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<typeof import('../../src/migrations/runner.ts').runMigrations>
  >();
const mockGetPgAppliedMigrations =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<typeof import('../../src/migrations/runner-pg.ts').getPgAppliedMigrations>
  >();
const mockRunPgMigrations =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<typeof import('../../src/migrations/runner-pg.ts').runPgMigrations>
  >();
const mockGetMySqlAppliedMigrations =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<typeof import('../../src/migrations/runner-mysql.ts').getMySqlAppliedMigrations>
  >();
const mockRunMySqlMigrations =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<typeof import('../../src/migrations/runner-mysql.ts').runMySqlMigrations>
  >();

vi.mock('../../src/cli/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/auth.ts')>()),
  getToken: vi.fn(() => null),
}));

const PLATFORM_URL = 'https://api.example.test';

// The real client, pointed at a test platform, so its error messages are the ones users see.
vi.mock('../../src/cli/client.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/client.ts')>();
  class TestPlatformClient extends actual.PlatformClient {
    constructor(token: string) {
      super(token, { apiUrl: PLATFORM_URL });
    }
  }
  return { ...actual, PlatformClient: TestPlatformClient };
});

vi.mock('../../src/cli/cf-access.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/cf-access.ts')>()),
  ensurePlatformAccessToken: vi.fn(),
}));

vi.mock('../../src/cli/interactive-prompts.ts', () => import('@voidzero-dev/vite-plus-prompts'));
vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  intro: (...args: Array<unknown>) => mockIntro(...args),
  note: (...args: Array<unknown>) => mockNote(...args),
  outro: (...args: Array<unknown>) => mockOutro(...args),
  confirm: (...args: Array<unknown>) => mockConfirm(...args),
  isCancel: (value: unknown) => typeof value === 'symbol',
  log: {
    error: (...args: Array<unknown>) => mockLog.error(...args),
    info: (...args: Array<unknown>) => mockLog.info(...args),
    message: (...args: Array<unknown>) => mockLog.message(...args),
    step: (...args: Array<unknown>) => mockLog.step(...args),
    success: (...args: Array<unknown>) => mockLog.success(...args),
    warn: (...args: Array<unknown>) => mockLog.warn(...args),
  },
}));

vi.mock('../../src/migrations/runner', () => ({
  getMiniflareDatabasePath: (...args: Array<unknown>) => mockGetMiniflareDatabasePath(...args),
  getAppliedMigrations: (...args: Array<unknown>) => mockGetAppliedMigrations(...args),
  runMigrations: (...args: Array<unknown>) => mockRunMigrations(...args),
}));

vi.mock('../../src/migrations/runner-pg', () => ({
  getPgAppliedMigrations: (...args: Array<unknown>) => mockGetPgAppliedMigrations(...args),
  readPgAppliedMigrations: vi.fn(),
  runPgMigrations: (...args: Array<unknown>) => mockRunPgMigrations(...args),
}));

vi.mock('../../src/migrations/runner-mysql', () => ({
  getMySqlAppliedMigrations: (...args: Array<unknown>) => mockGetMySqlAppliedMigrations(...args),
  readMySqlAppliedMigrations: vi.fn(),
  toMySqlClient: vi.fn(),
  runMySqlMigrations: (...args: Array<unknown>) => mockRunMySqlMigrations(...args),
}));

const roots: Array<string> = [];

function infoMessagesWithoutColor(): Array<string> {
  return mockLog.info.mock.calls.map(([message]) => stripVTControlCharacters(String(message)));
}

async function createProjectRoot(migrations: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-db-migrate-'));
  const migrationsDir = join(root, 'db', 'migrations');
  await mkdir(join(migrationsDir, 'meta'), { recursive: true });

  const entries: Array<{
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }> = [];
  let idx = 0;
  await Promise.all(
    Object.entries(migrations).map(async ([name, sql]) => {
      entries.push({
        idx: idx++,
        version: '7',
        when: Date.now(),
        tag: name.replace(/\.sql$/, ''),
        breakpoints: true,
      });
      await writeFile(join(migrationsDir, name), sql);
    }),
  );
  await writeFile(
    join(migrationsDir, 'meta', '_journal.json'),
    JSON.stringify({ version: '7', dialect: 'sqlite', entries }),
  );

  roots.push(root);
  return root;
}

async function createPgProjectRoot(migrations: Record<string, string>): Promise<string> {
  const root = await createProjectRoot(migrations);
  await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }, null, 2) + '\n');
  await writeFile(
    join(root, 'db', 'migrations', 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: Object.keys(migrations).map((name, idx) => ({
        idx,
        version: '7',
        when: Date.now(),
        tag: name.replace(/\.sql$/, ''),
        breakpoints: true,
      })),
    }),
  );
  return root;
}

async function createMySqlProjectRoot(migrations: Record<string, string>): Promise<string> {
  const root = await createProjectRoot(migrations);
  await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'mysql' }, null, 2) + '\n');
  await writeFile(
    join(root, 'db', 'migrations', 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'mysql',
      entries: Object.keys(migrations).map((name, idx) => ({
        idx,
        version: '7',
        when: Date.now(),
        tag: name.replace(/\.sql$/, ''),
        breakpoints: true,
      })),
    }),
  );
  return root;
}

/** Links the project to the test Void platform. */
async function linkVoidProject(root: string): Promise<void> {
  await mkdir(join(root, '.void'), { recursive: true });
  await writeFile(
    join(root, '.void', 'project.json'),
    JSON.stringify({ projectId: 'project_1', slug: 'app', platformUrl: PLATFORM_URL }, null, 2) +
      '\n',
  );
}

/** Every platform request answers `503 platform busy`. Returns the request URLs. */
function stubBusyPlatform(retryAfterSeconds: number): Array<string> {
  const urls: Array<string> = [];
  vi.stubGlobal(
    'fetch',
    withPlatformDiscovery(async (input: RequestInfo | URL) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return Response.json(
        {
          error: 'platform busy',
          message: 'The platform is busy right now. Try again in about 5 minutes.',
          retryAfterSeconds,
        },
        { status: 503, headers: { 'Retry-After': String(retryAfterSeconds) } },
      );
    }),
  );
  return urls;
}

async function selectCloudflare(root: string): Promise<void> {
  await mkdir(join(root, '.void'), { recursive: true });
  await writeFile(
    join(root, '.void', 'project.json'),
    JSON.stringify({ platform: 'cloudflare' }, null, 2) + '\n',
  );
}

const mockReadCloudflareD1Migrations =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<
      typeof import('../../src/cli/cloudflare-operations.ts').readCloudflareD1Migrations
    >
  >();
const mockApplyCloudflareD1Migrations = vi.fn<(...args: Array<unknown>) => Promise<void>>();
const mockReadCloudflareD1Bookmark = vi.fn<() => Promise<string>>(async () => '0085-024c');
const mockRestoreCloudflareD1Database =
  vi.fn<
    (
      ...args: Array<unknown>
    ) => ReturnType<
      typeof import('../../src/cli/cloudflare-operations.ts').restoreCloudflareD1Database
    >
  >();

// The D1 context still comes from the real config reader; only the Cloudflare calls are fake.
vi.mock('../../src/cli/cloudflare-operations.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/cloudflare-operations.ts')>()),
  readCloudflareD1Migrations: (...args: Array<unknown>) => mockReadCloudflareD1Migrations(...args),
  readCloudflareD1Bookmark: () => mockReadCloudflareD1Bookmark(),
  applyCloudflareD1Migrations: (...args: Array<unknown>) =>
    mockApplyCloudflareD1Migrations(...args),
  restoreCloudflareD1Database: (...args: Array<unknown>) =>
    mockRestoreCloudflareD1Database(...args),
}));

describe('void db migrate', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.spyOn(output, 'printSuccess').mockImplementation(() => {});
    vi.clearAllMocks();
    mockGetMiniflareDatabasePath.mockReturnValue(join(tmpdir(), 'void-db-migrate.sqlite'));
    mockGetAppliedMigrations.mockResolvedValue([]);
    mockRunMigrations.mockResolvedValue([]);
    mockGetPgAppliedMigrations.mockResolvedValue([]);
    mockRunPgMigrations.mockResolvedValue([]);
    mockGetMySqlAppliedMigrations.mockResolvedValue([]);
    mockRunMySqlMigrations.mockResolvedValue([]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      roots.splice(0, roots.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete process.env.DATABASE_URL;
  });

  it('asks the user to retry when the platform is busy before a remote migrate', async () => {
    const root = await createProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id integer primary key);',
    });
    await linkVoidProject(root);
    vi.mocked(getToken).mockReturnValueOnce('test-token');
    const urls = stubBusyPlatform(250);

    await expect(runDbCommand(root, { action: 'migrate', remote: true })).rejects.toThrow(
      'db: The platform is busy right now. Try again in about 5 minutes.',
    );
    // Only the status read was sent; nothing was applied.
    expect(urls).toEqual([`${PLATFORM_URL}/projects/project_1/migrations?dialect=sqlite`]);
  });

  it('says which state a remote batch was made for, and names the project in the undo command', async () => {
    const root = await createProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id integer primary key);',
      '002_create_posts.sql': 'CREATE TABLE posts (id integer primary key);',
    });
    await linkVoidProject(root);
    vi.mocked(getToken).mockReturnValueOnce('test-token');
    const batches: Array<unknown> = [];
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.endsWith('/apply')) {
          return Response.json({ applied: [{ name: '001_create_users.sql', applied_at: '' }] });
        }
        batches.push(JSON.parse(String(init?.body)));
        return Response.json({
          ok: true,
          applied: ['002_create_posts.sql'],
          skipped: [],
          restorePoint: '0085-024c',
        });
      }),
    );

    await runDbCommand(root, { action: 'migrate', remote: true });

    expect(batches).toEqual([
      {
        migrations: [
          {
            name: '002_create_posts.sql',
            sql: 'CREATE TABLE posts (id integer primary key);',
          },
        ],
        expectedApplied: ['001_create_users.sql'],
      },
    ]);
    expect(mockLog.message).toHaveBeenCalledWith(
      expect.stringContaining('  void db restore --project=app --bookmark=0085-024c'),
      expect.anything(),
    );
  });

  it.each([
    [
      'does not answer',
      () => {
        throw new TypeError('fetch failed');
      },
      { mayHaveApplied: true, databaseRestore: true },
    ],
    [
      'does not answer and is too old to restore a database',
      () => {
        throw new TypeError('fetch failed');
      },
      { mayHaveApplied: true, databaseRestore: false },
    ],
    [
      'fails after it applied them',
      () =>
        Response.json(
          { error: 'migration_apply_failed', message: 'Connection terminated unexpectedly.' },
          { status: 500 },
        ),
      { mayHaveApplied: true, databaseRestore: true },
    ],
    [
      'saves no restore point',
      () =>
        Response.json(
          { error: 'restore_point_failed', message: 'No migration was applied.' },
          { status: 502 },
        ),
      { mayHaveApplied: false, databaseRestore: true },
    ],
  ])(
    'says how to undo remote migrations when the platform %s',
    async (_, answer, { mayHaveApplied, databaseRestore }) => {
      const root = await createProjectRoot({ '001_users.sql': 'CREATE TABLE users (id INTEGER);' });
      await linkVoidProject(root);
      vi.mocked(getToken).mockReturnValueOnce('test-token');
      vi.stubGlobal(
        'fetch',
        withPlatformDiscovery(async (input: RequestInfo | URL) => {
          const url = input instanceof Request ? input.url : String(input);
          return url.endsWith('/apply')
            ? answer()
            : // The platform's clock, from before the request. This computer's is years off.
              Response.json(url.endsWith('/capabilities') ? { databaseRestore } : { applied: [] }, {
                headers: { date: 'Mon, 03 Feb 2020 04:05:06 GMT' },
              });
        }),
      );

      const failure = await runDbCommand(root, { action: 'migrate', remote: true }).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      );

      const undo = 'void db restore --project=app --timestamp=2020-02-03T04:05:0';
      expect(infoMessagesWithoutColor().some((line) => line.includes(undo))).toBe(
        mayHaveApplied && databaseRestore,
      );
      expect(failure?.includes('may have applied them')).toBe(mayHaveApplied);
    },
  );

  it('sends the binding of the database whose migrations it read', async () => {
    const root = await createProjectRoot({ '001_users.sql': 'CREATE TABLE users (id INTEGER);' });
    await linkVoidProject(root);
    vi.mocked(getToken).mockReturnValueOnce('test-token');
    const batches: Array<unknown> = [];
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith('/apply')) {
          batches.push(JSON.parse(String(init?.body)));
          return Response.json({ ok: true, applied: ['001_users.sql'], skipped: [] });
        }
        return Response.json(
          url.endsWith('/capabilities') ? {} : { applied: [], database: 'OTHER_DB' },
        );
      }),
    );

    await runDbCommand(root, { action: 'migrate', remote: true });

    expect(batches).toEqual([
      expect.objectContaining({ expectedApplied: [], database: 'OTHER_DB' }),
    ]);
  });

  it('shows local status and says the platform is busy when remote status is refused', async () => {
    const root = await createProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id integer primary key);',
    });
    await linkVoidProject(root);
    vi.mocked(getToken).mockReturnValueOnce('test-token');
    mockGetAppliedMigrations.mockResolvedValue([{ name: '001_create_users.sql', applied_at: '' }]);
    stubBusyPlatform(30);

    await runDbCommand(root, { action: 'status' });

    expect(mockLog.warn).toHaveBeenCalledWith(
      'db: The platform is busy right now. Try again in about a minute.',
    );
    expect(infoMessagesWithoutColor()).toContain('  001_create_users.sql  local: applied');
  });

  // Without a journal, the files are the list of migrations, so one that can't be read must stop
  // the run before a later one applies.
  it('fails before applying anything when a handwritten migration cannot be read', async () => {
    const root = await createProjectRoot({
      '0002_create_posts.sql': 'CREATE TABLE posts (id integer primary key);',
    });
    const migrationsDir = join(root, 'db', 'migrations');
    await rm(join(migrationsDir, 'meta'), { recursive: true });
    await symlink(join(root, 'missing.sql'), join(migrationsDir, '0001_create_users.sql'));

    await expect(runDbCommand(root, { action: 'migrate' })).rejects.toThrow(
      /ENOENT.*0001_create_users\.sql/,
    );
    expect(mockRunMigrations).not.toHaveBeenCalled();
  });

  it('fails before applying a pending destructive migration without pragma', async () => {
    const root = await createProjectRoot({
      '001_drop_users.sql': 'DROP TABLE users;',
    });

    const failure = runDbCommand(root, { action: 'migrate' });
    await expect(failure).rejects.toThrow('Destructive migrations detected without pragma');
    await expect(failure).rejects.toThrow('001_drop_users.sql');
    expect(mockRunMigrations).not.toHaveBeenCalled();
  });

  it("allows a pragma'd destructive migration to apply locally", async () => {
    const root = await createProjectRoot({
      '001_drop_users.sql': '-- void:allow-destructive\nDROP TABLE users;',
    });
    mockRunMigrations.mockResolvedValue(['001_drop_users.sql']);

    await runDbCommand(root, { action: 'migrate' });

    expect(mockRunMigrations).toHaveBeenCalledWith(
      toSlash(join(root, 'db', 'migrations')),
      join(tmpdir(), 'void-db-migrate.sqlite'),
      expect.any(Function),
    );
    expect(output.printSuccess).toHaveBeenCalledWith('Applied 1 migration.');
  });

  it('does not block reruns because of already applied destructive history', async () => {
    const root = await createProjectRoot({
      '001_drop_users.sql': 'DROP TABLE users;',
    });
    mockGetAppliedMigrations.mockResolvedValue([
      { name: '001_drop_users.sql', applied_at: '2026-03-10T00:00:00.000Z' },
    ]);

    await runDbCommand(root, { action: 'migrate' });

    expect(mockRunMigrations).toHaveBeenCalled();
    expect(mockLog.info).toHaveBeenCalledWith('All migrations are up to date.');
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it('rejects Drizzle Kit 1.0 folders for D1', async () => {
    const root = await createProjectRoot({});
    const folder = join(root, 'db', 'migrations', '20261127010000_create_users');
    await mkdir(folder);
    await writeFile(join(folder, 'migration.sql'), 'CREATE TABLE users (id integer PRIMARY KEY);');
    await writeFile(join(folder, 'snapshot.json'), '{}');

    await expect(runDbCommand(root, { action: 'migrate' })).rejects.toThrow(
      "db: Unsupported nested migration folder '" +
        toSlash(folder) +
        "'. Void migrations use flat .sql files from drizzle-kit 0.x.",
    );
    expect(mockGetAppliedMigrations).not.toHaveBeenCalled();
    expect(mockRunMigrations).not.toHaveBeenCalled();
  });

  it('rejects remote migrate for PostgreSQL before falling through to the D1 endpoint', async () => {
    const root = await createPgProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id text primary key);',
    });

    await expect(runDbCommand(root, { action: 'migrate', remote: true })).rejects.toThrow(
      'db: `void db migrate --remote` is only supported for D1 projects. PostgreSQL remote migrations run during `void deploy` through the project Hyperdrive binding.',
    );
    expect(mockGetAppliedMigrations).not.toHaveBeenCalled();
    expect(mockRunMigrations).not.toHaveBeenCalled();
  });

  it('refuses remote D1 migrate when the binding has no migrations_dir', async () => {
    const root = await createProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id integer primary key);',
    });
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'linked-worker',
        account_id: 'acc1',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'app-db',
            database_id: '3f2a9c1e-0000-4000-8000-000000000000',
          },
        ],
      }),
    );
    // Cloudflare's default folder holds SQL that Void never checked.
    await mkdir(join(root, 'migrations'));
    await writeFile(join(root, 'migrations', '0001_legacy.sql'), 'DROP TABLE users;');
    await selectCloudflare(root);
    mockReadCloudflareD1Migrations.mockResolvedValue([]);

    await expect(runDbCommand(root, { action: 'migrate', remote: true })).rejects.toThrow(
      '"migrations_dir"',
    );
    expect(mockApplyCloudflareD1Migrations).not.toHaveBeenCalled();
  });

  it.each(['cloudflare', 'void'])(
    'refuses a remote D1 migration that would delete rows of a related table on %s',
    async (target) => {
      const root = await createProjectRoot({
        '001_init.sql': `CREATE TABLE users (id INTEGER PRIMARY KEY);
CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE);`,
        '002_rebuild.sql': `-- void:allow-destructive
CREATE TABLE new_users (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO new_users (id) SELECT id FROM users;
DROP TABLE users;
ALTER TABLE new_users RENAME TO users;`,
      });
      const requests: Array<string> = [];
      if (target === 'cloudflare') {
        await writeFile(
          join(root, 'wrangler.jsonc'),
          JSON.stringify({
            name: 'linked-worker',
            account_id: 'acc1',
            d1_databases: [
              {
                binding: 'DB',
                database_name: 'app-db',
                database_id: '3f2a9c1e-0000-4000-8000-000000000000',
                migrations_dir: './db/migrations',
              },
            ],
          }),
        );
        await selectCloudflare(root);
        mockReadCloudflareD1Migrations.mockResolvedValue(['001_init.sql']);
      } else {
        await linkVoidProject(root);
        vi.mocked(getToken).mockReturnValue('token');
        vi.stubGlobal(
          'fetch',
          withPlatformDiscovery(async (input: RequestInfo | URL) => {
            requests.push(input instanceof Request ? input.url : String(input));
            return Response.json({ applied: [{ name: '001_init.sql', applied_at: '' }] });
          }),
        );
      }

      await expect(runDbCommand(root, { action: 'migrate', remote: true })).rejects.toThrow(
        '002_rebuild.sql drops users',
      );
      expect(mockApplyCloudflareD1Migrations).not.toHaveBeenCalled();
      expect(requests.filter((url) => url.endsWith('/apply'))).toEqual([]);
    },
  );

  it('applies a remote D1 rebuild of tables the same run creates', async () => {
    const migrations = {
      '001_init.sql': 'CREATE TABLE tags (id INTEGER PRIMARY KEY);',
      '002_orgs.sql': `CREATE TABLE orgs (id INTEGER PRIMARY KEY);
CREATE TABLE members (id INTEGER PRIMARY KEY, org_id INTEGER REFERENCES orgs(id) ON DELETE CASCADE);`,
      '003_rebuild.sql': `-- void:allow-destructive
CREATE TABLE new_orgs (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO new_orgs (id) SELECT id FROM orgs;
DROP TABLE orgs;
ALTER TABLE new_orgs RENAME TO orgs;`,
    };
    const root = await createProjectRoot(migrations);
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'linked-worker',
        account_id: 'acc1',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'app-db',
            database_id: '3f2a9c1e-0000-4000-8000-000000000000',
            migrations_dir: './db/migrations',
          },
        ],
      }),
    );
    await selectCloudflare(root);
    mockReadCloudflareD1Migrations
      .mockResolvedValueOnce(['001_init.sql'])
      .mockResolvedValueOnce(Object.keys(migrations));

    await runDbCommand(root, { action: 'migrate', remote: true });

    expect(mockApplyCloudflareD1Migrations).toHaveBeenCalledOnce();
    expect(mockLog.message).toHaveBeenCalledWith(
      expect.stringContaining('  void db restore --bookmark=0085-024c'),
      expect.anything(),
    );

    mockApplyCloudflareD1Migrations.mockClear();
    mockReadCloudflareD1Migrations.mockResolvedValueOnce(['001_init.sql']);
    mockReadCloudflareD1Bookmark.mockRejectedValueOnce(new Error('time travel unavailable'));
    await expect(runDbCommand(root, { action: 'migrate', remote: true })).rejects.toThrow(
      'no migration was applied',
    );
    expect(mockApplyCloudflareD1Migrations).not.toHaveBeenCalled();
  });

  it('applies pending PostgreSQL migrations directly for a Cloudflare target', async () => {
    const root = await createPgProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id text primary key);',
    });
    await selectCloudflare(root);
    process.env.DATABASE_URL = 'postgresql://example.test/app';
    mockRunPgMigrations.mockResolvedValue(['001_create_users.sql']);

    await runDbCommand(root, { action: 'migrate', remote: true });

    expect(mockGetPgAppliedMigrations).toHaveBeenCalledWith(process.env.DATABASE_URL);
    expect(mockRunPgMigrations).toHaveBeenCalledWith(
      toSlash(join(root, 'db', 'migrations')),
      process.env.DATABASE_URL,
    );
    expect(output.printSuccess).toHaveBeenCalledWith('Applied 1 migration to remote database.');
  });

  it('applies pending MySQL migrations directly for a Cloudflare target', async () => {
    const root = await createMySqlProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id varchar(255) primary key);',
    });
    await selectCloudflare(root);
    process.env.DATABASE_URL = 'mysql://example.test/app';
    mockRunMySqlMigrations.mockResolvedValue(['001_create_users.sql']);

    await runDbCommand(root, { action: 'migrate', remote: true });

    expect(mockGetMySqlAppliedMigrations).toHaveBeenCalledWith(process.env.DATABASE_URL);
    expect(mockRunMySqlMigrations).toHaveBeenCalledWith(
      toSlash(join(root, 'db', 'migrations')),
      process.env.DATABASE_URL,
    );
    expect(output.printSuccess).toHaveBeenCalledWith('Applied 1 migration to remote database.');
  });

  it('reads direct Cloudflare PostgreSQL migration status from DATABASE_URL', async () => {
    const root = await createPgProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id text primary key);',
    });
    await selectCloudflare(root);
    process.env.DATABASE_URL = 'postgresql://example.test/app';
    mockGetPgAppliedMigrations.mockResolvedValue(['001_create_users.sql']);

    await runDbCommand(root, { action: 'status' });

    expect(mockGetPgAppliedMigrations).toHaveBeenCalledWith(process.env.DATABASE_URL);
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('DATABASE_URL not found in .env'),
    );
    expect(infoMessagesWithoutColor()).toContain(
      '  001_create_users.sql  local: unknown  remote: applied',
    );
  });

  it('reads direct Cloudflare MySQL migration status from DATABASE_URL', async () => {
    const root = await createMySqlProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id varchar(255) primary key);',
    });
    await selectCloudflare(root);
    process.env.DATABASE_URL = 'mysql://example.test/app';
    mockGetMySqlAppliedMigrations.mockResolvedValue(['001_create_users.sql']);

    await runDbCommand(root, { action: 'status' });

    expect(mockGetMySqlAppliedMigrations).toHaveBeenCalledWith(process.env.DATABASE_URL);
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('DATABASE_URL not found in .env'),
    );
    expect(infoMessagesWithoutColor()).toContain(
      '  001_create_users.sql  local: unknown  remote: applied',
    );
  });

  it('counts pending files, not tracked names, in the status summary', async () => {
    // Another branch applied 002 and 003, which are not on disk here.
    const root = await createProjectRoot({
      '001_a.sql': 'CREATE TABLE a (id integer);',
      '004_d.sql': 'CREATE TABLE d (id integer);',
    });
    mockGetAppliedMigrations.mockResolvedValue(
      ['001_a.sql', '002_b.sql', '003_c.sql'].map((name) => ({ name, applied_at: '' })),
    );

    await runDbCommand(root, { action: 'status' });

    expect(mockOutro).toHaveBeenCalledWith('2 migrations, 1 pending locally');
  });

  it('names journal drift under sourceDir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-db-migrate-'));
    roots.push(root);
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }, null, 2) + '\n');
    const migrationsDir = join(root, 'src', 'db', 'migrations');
    await mkdir(join(migrationsDir, 'meta'), { recursive: true });
    await writeFile(join(migrationsDir, '0000_init.sql'), 'CREATE TABLE a (id integer);');
    await writeFile(join(migrationsDir, '0001_orphan.sql'), 'CREATE TABLE b (id integer);');
    await writeFile(
      join(migrationsDir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [{ idx: 0, version: '7', when: 0, tag: '0000_init', breakpoints: true }],
      }),
    );

    await expect(runDbCommand(root, { action: 'migrate' })).rejects.toThrow(
      '  - src/db/migrations/0001_orphan.sql',
    );
    expect(mockRunMigrations).not.toHaveBeenCalled();
  });
});

describe('void db restore', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;
  const bookmark = '00000085-0000024c-00004ef2-0a83ea2fceebc654de0640c422be4653';
  const previous = '00000085-0000024c-00004ef1-1b94fb3fdffcd765ef1751d533cf5764';

  async function d1Project(select = true): Promise<string> {
    const root = await createProjectRoot({
      '001_create_users.sql': 'CREATE TABLE users (id integer primary key);',
      '002_add_email.sql': 'ALTER TABLE users ADD email text;',
    });
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'linked-worker',
        account_id: 'acc1',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'app-db',
            database_id: '3f2a9c1e-0000-4000-8000-000000000000',
            migrations_dir: './db/migrations',
          },
        ],
      }),
    );
    if (select) {
      await selectCloudflare(root);
    }
    return root;
  }

  beforeEach(async () => {
    vi.spyOn(output, 'printSuccess').mockImplementation(() => {});
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      roots.splice(0, roots.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
    vi.unstubAllEnvs();
  });

  it('restores the configured D1 database and names the migrations the next deploy reapplies', async () => {
    const root = await d1Project();
    mockRestoreCloudflareD1Database.mockResolvedValue(previous);
    mockReadCloudflareD1Migrations.mockResolvedValue(['001_create_users.sql']);

    await runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true });

    expect(mockRestoreCloudflareD1Database).toHaveBeenCalledWith(
      expect.objectContaining({ binding: 'DB', migrateToken: 'app-db' }),
      { bookmark },
    );
    expect(mockLog.message).toHaveBeenCalledWith(
      `To undo this restore, run \`void db restore --bookmark=${previous}\`.`,
      expect.anything(),
    );
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'The remote database does not have these migrations applied: 002_add_email.sql. ' +
          'The next `void deploy` applies them.',
      ),
    );
    expect(output.printSuccess).toHaveBeenCalledWith(
      `Restored D1 database app-db (DB) to bookmark ${bookmark}.`,
    );
  });

  it('still reports the restore when the applied migrations cannot be read afterwards', async () => {
    const root = await d1Project();
    mockRestoreCloudflareD1Database.mockResolvedValue(undefined);
    mockReadCloudflareD1Migrations.mockRejectedValue(new Error('network down'));

    await runDbCommand(root, {
      action: 'restore',
      target: { timestamp: '2026-10-16T09:30:00Z' },
      yes: true,
    });

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('network down'));
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('Run `void db status`'));
    expect(mockLog.info).not.toHaveBeenCalledWith(expect.stringContaining('To undo'));
    expect(output.printSuccess).toHaveBeenCalledWith(
      'Restored D1 database app-db (DB) to 2026-10-16T09:30:00Z.',
    );
  });

  it('refuses to restore without --yes when there is no terminal', async () => {
    const root = await d1Project();
    const stdinTty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
    try {
      await expect(runDbCommand(root, { action: 'restore', target: { bookmark } })).rejects.toThrow(
        'Re-run with --yes',
      );
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: stdinTty });
    }

    expect(mockRestoreCloudflareD1Database).not.toHaveBeenCalled();
  });

  it('explains that restore points expire when Cloudflare rejects the restore', async () => {
    const root = await d1Project();
    mockRestoreCloudflareD1Database.mockRejectedValue(
      new Error('Cloudflare command failed (d1.time-travel.restore, exit 1): bookmark expired'),
    );

    const failure = runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true });
    await expect(failure).rejects.toThrow('bookmark expired');
    await expect(failure).rejects.toThrow('Restore points expire after 7 days on Workers Free');
    expect(mockReadCloudflareD1Migrations).not.toHaveBeenCalled();
    expect(output.printSuccess).not.toHaveBeenCalled();
  });

  it('asks before restoring in a terminal, and changes nothing when declined', async () => {
    const root = await d1Project();
    mockConfirm.mockResolvedValue(false);
    const stdinTty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
    try {
      await expect(runDbCommand(root, { action: 'restore', target: { bookmark } })).rejects.toThrow(
        'process.exit:0',
      );
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: stdinTty });
    }

    expect(mockConfirm).toHaveBeenCalledWith({
      message: `This restores D1 database app-db (DB) to bookmark ${bookmark} and discards every write made after it. Continue?`,
      initialValue: false,
    });
    expect(mockLog.info).toHaveBeenCalledWith('Cancelled.');
    expect(mockRestoreCloudflareD1Database).not.toHaveBeenCalled();
  });

  it('restores from a fresh checkout whose Cloudflare config names the D1 database', async () => {
    const root = await d1Project(false);
    mockRestoreCloudflareD1Database.mockResolvedValue(undefined);
    mockReadCloudflareD1Migrations.mockResolvedValue(['001_create_users.sql', '002_add_email.sql']);

    await runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true });

    expect(mockRestoreCloudflareD1Database).toHaveBeenCalled();
    expect(mockLog.warn).not.toHaveBeenCalled();
    expect(output.printSuccess).toHaveBeenCalled();
  });

  async function savedOnVoid(): Promise<string> {
    const root = await d1Project(false);
    await mkdir(join(root, '.void'), { recursive: true });
    await writeFile(join(root, '.void', 'project.json'), JSON.stringify({ platform: 'void' }));
    return root;
  }

  it('restores after a one-off Cloudflare deploy when --platform cloudflare is passed', async () => {
    const root = await savedOnVoid();
    mockRestoreCloudflareD1Database.mockResolvedValue(previous);
    mockReadCloudflareD1Migrations.mockResolvedValue(['001_create_users.sql']);

    await runDbCommand(root, {
      action: 'restore',
      target: { bookmark },
      platform: 'cloudflare',
      yes: true,
    });

    expect(mockRestoreCloudflareD1Database).toHaveBeenCalledWith(
      expect.objectContaining({ migrateToken: 'app-db' }),
      { bookmark },
    );
    // The saved platform is Void, so the bare follow-up commands would not reach Cloudflare.
    expect(mockLog.message).toHaveBeenCalledWith(
      `To undo this restore, run \`void db restore --platform cloudflare --bookmark=${previous}\`.`,
      expect.anything(),
    );
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('The next `void deploy --platform cloudflare` applies them.'),
    );
  });

  it('names the platform when the migrations cannot be read after a one-off restore', async () => {
    const root = await savedOnVoid();
    mockRestoreCloudflareD1Database.mockResolvedValue(undefined);
    mockReadCloudflareD1Migrations.mockRejectedValue(new Error('network down'));

    await runDbCommand(root, {
      action: 'restore',
      target: { bookmark },
      platform: 'cloudflare',
      yes: true,
    });

    const warning = String(mockLog.warn.mock.calls[0]?.[0]);
    expect(warning).toContain('network down');
    expect(warning).toContain('`void deploy --platform cloudflare`');
    expect(warning).not.toContain('void db status');
  });

  describe('of a Void platform project', () => {
    /** Answers `/capabilities` and the restore. Returns the restore requests. */
    // Years behind this computer's clock.
    const platformTime = new Date('2020-02-03T04:05:06Z');

    function stubRestorePlatform(
      capabilities: object,
      restored: () => Response,
      restoredId = 'project_1',
      migrations: () => Response = () => Response.json({ applied: [], database: 'DB' }),
    ): Array<unknown> {
      const requests: Array<unknown> = [];
      vi.stubGlobal(
        'fetch',
        withPlatformDiscovery(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url === `${PLATFORM_URL}/capabilities`) {
            return Response.json(capabilities, { headers: { date: platformTime.toUTCString() } });
          }
          if (url === `${PLATFORM_URL}/projects`) {
            return Response.json([
              { id: 'project_1', slug: 'app' },
              { id: 'project_2', slug: 'staging' },
            ]);
          }
          if (url === `${PLATFORM_URL}/projects/${restoredId}/migrations?dialect=sqlite`) {
            return migrations();
          }
          expect(url).toBe(`${PLATFORM_URL}/projects/${restoredId}/database/restore`);
          requests.push(JSON.parse(String(init?.body)));
          return restored();
        }),
      );
      return requests;
    }

    async function linkedProject(): Promise<string> {
      const root = await createProjectRoot({
        '001_create_users.sql': 'CREATE TABLE users (id integer primary key);',
        '002_add_email.sql': 'ALTER TABLE users ADD email text;',
      });
      await linkVoidProject(root);
      vi.mocked(getToken).mockReturnValueOnce('test-token');
      return root;
    }

    it('restores it, and names the undo command and the migrations to reapply', async () => {
      const root = await linkedProject();
      const requests = stubRestorePlatform({ databaseRestore: true }, () =>
        Response.json({ ok: true, previousBookmark: previous, applied: ['001_create_users.sql'] }),
      );

      await runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true });

      expect(requests).toEqual([{ bookmark, database: 'DB' }]);
      expect(mockLog.message).toHaveBeenCalledWith(
        `To undo this restore, run \`void db restore --project=app --bookmark=${previous}\`.`,
        expect.anything(),
      );
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('does not have these migrations applied: 002_add_email.sql.'),
      );
      expect(mockRestoreCloudflareD1Database).not.toHaveBeenCalled();
    });

    it.each([
      ['--project', { project: 'staging' }, undefined],
      ['VOID_PROJECT', {}, 'staging'],
    ])('restores the project that %s names instead of the linked one', async (_, args, env) => {
      const root = await linkedProject();
      const requests = stubRestorePlatform(
        { databaseRestore: true },
        () => Response.json({ ok: true, previousBookmark: previous, applied: [] }),
        'project_2',
      );
      vi.stubEnv('VOID_PROJECT', env);

      await runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true, ...args });

      expect(requests).toEqual([{ bookmark, database: 'DB' }]);
      expect(mockLog.message).toHaveBeenCalledWith(
        `To undo this restore, run \`void db restore --project=staging --bookmark=${previous}\`.`,
        expect.anything(),
      );
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'The next `void deploy --platform void --project=staging` applies them.',
        ),
      );
    });

    it('prints commands for the platform in a checkout that is saved on Cloudflare', async () => {
      const root = await linkedProject();
      // Keeps the link.
      writeDeploymentPlatform(root, 'cloudflare');
      stubRestorePlatform({ databaseRestore: true }, () =>
        Response.json({ ok: true, previousBookmark: previous, migrationsError: 'Not readable.' }),
      );

      await runDbCommand(root, {
        action: 'restore',
        target: { bookmark },
        yes: true,
        project: 'app',
      });

      // `void db status` reads the Cloudflare database here.
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Could not read the applied migrations after the restore: Not readable. The next `void deploy --platform void --project=app` applies any migration the restore rewound.',
      );
    });

    it('names the database before it asks and afterwards, and restores no other one', async () => {
      const root = await linkedProject();
      const requests = stubRestorePlatform({ databaseRestore: true }, () =>
        Response.json({ ok: true, previousBookmark: previous, applied: [], database: 'DB' }),
      );
      mockConfirm.mockResolvedValue(true);
      const stdinTty = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
      try {
        await runDbCommand(root, { action: 'restore', target: { bookmark } });
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: stdinTty });
      }

      expect(mockConfirm).toHaveBeenCalledWith({
        message: `This restores D1 database DB of project app to bookmark ${bookmark} and discards every write made after it. Continue?`,
        initialValue: false,
      });
      expect(requests).toEqual([{ bookmark, database: 'DB' }]);
      expect(output.printSuccess).toHaveBeenCalledWith(
        `Restored D1 database DB of project app to bookmark ${bookmark}.`,
      );
    });

    it.each([
      ['cannot be read', 'migration_status_failed', 500],
      ['may not be read now', 'platform_busy', 503],
    ])('restores a database whose migrations %s', async (_, error, status) => {
      const root = await linkedProject();
      const requests = stubRestorePlatform(
        { databaseRestore: true },
        () => Response.json({ ok: true, previousBookmark: previous, applied: [] }),
        'project_1',
        () => Response.json({ error, message: 'x', database: 'DB' }, { status }),
      );

      await runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true });

      expect(requests).toEqual([{ bookmark, database: 'DB' }]);
      expect(output.printSuccess).toHaveBeenCalledWith(
        `Restored D1 database DB of project app to bookmark ${bookmark}.`,
      );
    });

    it.each([
      [
        'does not answer',
        () => {
          throw new TypeError('fetch failed');
        },
        'Nothing was restored',
      ],
      [
        'fails',
        () => Response.json({ error: 'internal_error', message: 'x' }, { status: 500 }),
        'Nothing was restored',
      ],
      [
        'cannot tell which database is live',
        () =>
          Response.json(
            { error: 'd1_database_ambiguous', message: 'Deploy the project again.' },
            { status: 409 },
          ),
        'Deploy the project again.',
      ],
      ['finds no D1 database', () => Response.json({ applied: [] }), 'has no D1 database'],
    ])(
      'restores nothing when the platform %s, because the user would not know which database it is',
      async (_, migrations, message) => {
        for (const target of [{ bookmark }, { timestamp: '2020-02-03T04:00:00.000Z' }]) {
          const root = await linkedProject();
          const requests = stubRestorePlatform(
            { databaseRestore: true },
            () => Response.json({ ok: true, previousBookmark: previous, applied: [] }),
            'project_1',
            migrations,
          );

          await expect(
            runDbCommand(root, { action: 'restore', target, yes: true }),
          ).rejects.toThrow(message);
          expect(requests).toEqual([]);
        }
        expect(mockConfirm).not.toHaveBeenCalled();
      },
    );

    it('names the upgrade before it asks or changes anything on an older platform', async () => {
      const root = await linkedProject();
      const requests = stubRestorePlatform({ skipMigrations: true }, () => Response.json({}));

      await expect(
        runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true }),
      ).rejects.toThrow('void platform upgrade');
      expect(requests).toEqual([]);
    });

    it.each([
      [
        'does not answer',
        () => {
          throw new TypeError('fetch failed');
        },
      ],
      [
        'fails after it started the restore',
        () =>
          Response.json(
            { error: 'internal_error', message: 'The platform could not complete the request.' },
            { status: 500 },
          ),
      ],
    ])(
      'says how to undo a restore that may have finished when the platform %s',
      async (_, answer) => {
        const root = await linkedProject();
        stubRestorePlatform({ databaseRestore: true }, answer);

        const failure = runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true });
        await expect(failure).rejects.toThrow('it may have finished');
        expect(infoMessagesWithoutColor()).toEqual([
          expect.stringMatching(
            /^To undo it in D1 database DB: void db restore --project=app --timestamp=2020-02-03T04:0\S+$/,
          ),
        ]);
        await expect(failure).rejects.not.toThrow('..');
        await expect(failure).rejects.not.toThrow('Restore points expire');
      },
    );

    it('says why it cannot list the migrations after the restore', async () => {
      const root = await linkedProject();
      stubRestorePlatform({ databaseRestore: true }, () =>
        Response.json({
          ok: true,
          previousBookmark: previous,
          migrationsError: 'Connection terminated unexpectedly. Deploys wait up to 10 minutes.',
        }),
      );

      await runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true });

      expect(mockLog.warn).toHaveBeenCalledWith(
        'Could not read the applied migrations after the restore: Connection terminated unexpectedly. Deploys wait up to 10 minutes. Run `void db status` to check them.',
      );
    });

    it('still names the undo command when Cloudflare did not confirm the restore', async () => {
      const root = await linkedProject();
      stubRestorePlatform({ databaseRestore: true }, () =>
        Response.json(
          {
            error: 'restore_unconfirmed',
            message: 'Cloudflare did not confirm the restore, so it may have finished.',
            previousBookmark: previous,
          },
          { status: 502 },
        ),
      );

      await expect(
        runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true }),
      ).rejects.toThrow('may have finished');
      expect(mockLog.message).toHaveBeenCalledWith(
        expect.stringContaining(previous),
        expect.anything(),
      );
      expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining('Keep that command.'));
    });
  });

  it.each([
    [
      'has no Cloudflare deploy',
      () => createProjectRoot({}),
      'run it with `--platform cloudflare`',
    ],
    ['is saved on a Void platform', savedOnVoid, 'run it with `--platform cloudflare`'],
    [
      'uses PostgreSQL',
      async () => {
        const root = await createPgProjectRoot({});
        await selectCloudflare(root);
        return root;
      },
      'restores D1 databases only',
    ],
  ])('refuses a project that %s', async (_name, makeRoot, message) => {
    const root = await makeRoot();

    await expect(
      runDbCommand(root, { action: 'restore', target: { bookmark }, yes: true }),
    ).rejects.toThrow(message);
    expect(mockRestoreCloudflareD1Database).not.toHaveBeenCalled();
  });
});
