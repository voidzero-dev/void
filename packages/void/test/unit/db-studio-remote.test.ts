import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outro } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { drizzleKitBin } from '../../src/cli/yarn-pnp.ts';

const mockGetToken = vi.fn<() => string | null>(() => null);
const mockReadProjectConfig = vi.fn<() => { projectId: string; slug: string } | null>(() => null);

const mockGetDatabaseUrl = vi.fn<() => Promise<{ url: string }>>();

vi.mock('../../src/cli/auth', () => ({
  getToken: () => mockGetToken(),
}));

vi.mock('../../src/cli/project', () => ({
  readProjectConfig: () => mockReadProjectConfig(),
  readDeploymentPlatform: () => 'void',
}));

vi.mock('../../src/cli/client', () => ({
  PlatformClient: class {
    getDatabaseUrl() {
      return mockGetDatabaseUrl();
    }
    getResources() {
      return Promise.resolve([]);
    }
  },
  PlatformApiError: class extends Error {
    status: number;
    body: string;
    constructor(action: string, status: number, body: string) {
      super(`${action}: ${status} ${body}`);
      this.status = status;
      this.body = body;
    }
  },
}));

const PRIVATE_CONFIG_PATH = join(tmpdir(), 'void-drizzle-test', 'drizzle.config.json');

// Mock the drizzle config writers to avoid needing a real schema on disk.
const mockWriteDrizzleConfig = vi.fn<(root: string, dbPath: string, dialect?: string) => string>(
  (root, _dbPath, _dialect) => join(root, '.void', 'drizzle.config.json'),
);
const mockWithPrivateDrizzleConfig = vi.fn(
  (_root: string, _dbUrl: string, _dialect: string, run: (configPath: string) => unknown) =>
    run(PRIVATE_CONFIG_PATH),
);

vi.mock('../../src/drizzle/config.ts', () => ({
  writeDrizzleConfig: (...args: Array<unknown>) =>
    mockWriteDrizzleConfig(...(args as Parameters<typeof mockWriteDrizzleConfig>)),
  withPrivateDrizzleConfig: (...args: Array<unknown>) =>
    mockWithPrivateDrizzleConfig(...(args as Parameters<typeof mockWithPrivateDrizzleConfig>)),
}));

// Mock execFileSync (used by runDrizzleKit) so no child process is spawned.
const mockExecFileSync =
  vi.fn<(file: string, args: Array<string>, options: { cwd: string; stdio: string }) => void>();

vi.mock('node:child_process', () => ({
  execFileSync: (...args: Array<unknown>) =>
    mockExecFileSync(...(args as Parameters<typeof mockExecFileSync>)),
}));

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  confirm: vi.fn(),
  isCancel: vi.fn((v: unknown) => typeof v === 'symbol'),
  log: {
    error: vi.fn(),
    info: vi.fn(),
    step: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
  },
}));

const roots: Array<string> = [];

function expectDrizzleKitRunWithPrivateConfig(command: 'push' | 'studio'): void {
  expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  const [, cliArgs] = mockExecFileSync.mock.calls[0];
  if (command === 'push') {
    expect(cliArgs.slice(0, 2)).toEqual(['--input-type=commonjs', '--eval']);
    expect(cliArgs.slice(-3)).toEqual([command, '--config', PRIVATE_CONFIG_PATH]);
    return;
  }
  expect(cliArgs.slice(1)).toEqual([command, '--config', PRIVATE_CONFIG_PATH]);
}

async function createProjectRoot(options: { database?: 'pg' | 'mysql' } = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-db-studio-remote-'));
  roots.push(root);

  const voidConfig = options.database ? { database: options.database } : {};
  await writeFile(join(root, 'void.json'), JSON.stringify(voidConfig));

  return root;
}

describe('void db studio --remote (PostgreSQL)', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();

    mockGetToken.mockReturnValue('test-token');
    mockReadProjectConfig.mockReturnValue({ projectId: 'proj-abc', slug: 'test-proj' });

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
  });

  it('runs drizzle-kit studio with a private config holding the fetched database URL', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    const dbUrl = 'postgres://user:pass@host:5432/mydb';
    mockGetDatabaseUrl.mockResolvedValue({ url: dbUrl });

    await runDbCommand(root, { action: 'studio', remote: true });

    expect(mockGetDatabaseUrl).toHaveBeenCalledTimes(1);
    expect(mockWithPrivateDrizzleConfig).toHaveBeenCalledWith(
      root,
      dbUrl,
      'postgresql',
      expect.any(Function),
      undefined,
    );
    expect(mockWriteDrizzleConfig).not.toHaveBeenCalled();
    expectDrizzleKitRunWithPrivateConfig('studio');
  });

  it('exits with code 1 when drizzle-kit studio fails', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    mockGetDatabaseUrl.mockResolvedValue({ url: 'postgres://user:pass@host:5432/mydb' });
    mockExecFileSync.mockImplementationOnce(() => {
      throw new Error('Command failed');
    });

    await expect(runDbCommand(root, { action: 'studio', remote: true })).rejects.toThrow(
      'process.exit:1',
    );
    expect(mockWithPrivateDrizzleConfig).toHaveBeenCalledTimes(1);
  });

  it('errors when not logged in', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    mockGetToken.mockReturnValue(null);

    await expect(runDbCommand(root, { action: 'studio', remote: true })).rejects.toThrow(
      'process.exit:1',
    );
    expect(mockGetDatabaseUrl).not.toHaveBeenCalled();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('errors when no project is linked', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    mockReadProjectConfig.mockReturnValue(null);

    await expect(runDbCommand(root, { action: 'studio', remote: true })).rejects.toThrow(
      'process.exit:1',
    );
    expect(mockGetDatabaseUrl).not.toHaveBeenCalled();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });
});

describe('void db studio --remote (D1)', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();

    mockGetToken.mockReturnValue('test-token');
    mockReadProjectConfig.mockReturnValue({ projectId: 'proj-abc', slug: 'test-proj' });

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
  });

  it('errors with a PostgreSQL/MySQL-only message for D1 and does not call writeDrizzleConfig or execFileSync', async () => {
    const root = await createProjectRoot();

    const { log: clackLog } = await import('@voidzero-dev/vite-plus-prompts');

    await expect(runDbCommand(root, { action: 'studio', remote: true })).rejects.toThrow(
      'process.exit:1',
    );

    const errorCalls = (clackLog.error as ReturnType<typeof vi.fn>).mock.calls
      .map((c: Array<unknown>) => String(c[0]))
      .join('\n');
    expect(errorCalls).toContain('PostgreSQL and MySQL');
    expect(errorCalls).toContain('void db execute --remote');

    expect(mockWriteDrizzleConfig).not.toHaveBeenCalled();
    expect(mockWithPrivateDrizzleConfig).not.toHaveBeenCalled();
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(mockGetDatabaseUrl).not.toHaveBeenCalled();
  });
});

describe('void db studio and push (local)', () => {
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
      roots.splice(0, roots.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('local D1 studio exits when no local database exists', async () => {
    const root = await createProjectRoot();

    const { log: clackLog } = await import('@voidzero-dev/vite-plus-prompts');

    await expect(runDbCommand(root, { action: 'studio' })).rejects.toThrow('process.exit:1');

    expect(clackLog.error).toHaveBeenCalledWith(
      'No local database found. Start the dev server first.',
      { output: process.stderr },
    );
    expect(mockGetDatabaseUrl).not.toHaveBeenCalled();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('local PG studio errors when .env has no DATABASE_URL', async () => {
    const root = await createProjectRoot({ database: 'pg' });

    await expect(runDbCommand(root, { action: 'studio' })).rejects.toThrow(
      'DATABASE_URL not found in .env',
    );

    expect(mockGetDatabaseUrl).not.toHaveBeenCalled();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('local PG studio passes the .env database URL through a private config', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    const dbUrl = 'postgres://local:pass@localhost:5432/dev';
    await writeFile(join(root, '.env'), `DATABASE_URL=${dbUrl}\n`);

    await runDbCommand(root, { action: 'studio' });

    expect(mockGetDatabaseUrl).not.toHaveBeenCalled();
    expect(mockWithPrivateDrizzleConfig).toHaveBeenCalledWith(
      root,
      dbUrl,
      'postgresql',
      expect.any(Function),
      undefined,
    );
    expect(mockWriteDrizzleConfig).not.toHaveBeenCalled();
    expectDrizzleKitRunWithPrivateConfig('studio');
  });

  it.each([
    { database: 'pg', dialect: 'postgresql', dbUrl: 'postgres://local:pass@localhost:5432/dev' },
    { database: 'mysql', dialect: 'mysql', dbUrl: 'mysql://local:pass@localhost:3306/dev' },
  ] as const)(
    '$database push passes the .env database URL without D1 filters through a private config',
    async ({ database, dialect, dbUrl }) => {
      const root = await createProjectRoot({ database });
      await writeFile(join(root, '.env'), `DATABASE_URL=${dbUrl}\n`);

      await runDbCommand(root, { action: 'push' });

      expect(mockWithPrivateDrizzleConfig).toHaveBeenCalledWith(
        root,
        dbUrl,
        dialect,
        expect.any(Function),
        { additionalSchemas: undefined },
      );
      expect(mockWriteDrizzleConfig).not.toHaveBeenCalled();
      expectDrizzleKitRunWithPrivateConfig('push');
      expect(outro).not.toHaveBeenCalled();
    },
  );

  it('local D1 push protects the migration journals and recovery tables', async () => {
    const root = await createProjectRoot();

    await runDbCommand(root, { action: 'push' });

    expect(mockWithPrivateDrizzleConfig).toHaveBeenCalledWith(
      root,
      expect.any(String),
      'sqlite',
      expect.any(Function),
      {
        additionalSchemas: undefined,
        tablesFilter: [
          '!_void_migrations',
          '!_void_migration_attempts',
          '!_void_migration_lock',
          '!_void_migration_fences',
          '!__drizzle_migrations',
          '!_migrations',
          '!_cf_KV',
          '!d1_migrations',
        ],
      },
    );
  });

  it('wraps both terminal and piped pushes', async () => {
    const root = await createProjectRoot();
    const stdin = { isTTY: false };
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as typeof process.stdin);
    const args = [drizzleKitBin, 'push', '--config', PRIVATE_CONFIG_PATH];
    const options = { cwd: root, stdio: 'inherit' };

    for (const isTTY of [false, true]) {
      stdin.isTTY = isTTY;
      await runDbCommand(root, { action: 'push' });
      expect(mockExecFileSync).toHaveBeenLastCalledWith(
        process.execPath,
        ['--input-type=commonjs', '--eval', expect.any(String), '--', ...args],
        options,
      );
    }
    expect(outro).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'declined prompt',
      output: '[\u001b[31mx\u001b[39m] All changes were aborted\n',
      stream: 'stdout',
      expectedStatus: 1,
    },
    {
      label: 'non-TTY prompt error',
      output:
        'Error: Interactive prompts require a TTY terminal (process.stdin.isTTY or process.stdout.isTTY is false). This can happen when running in CI, piped input, or non-interactive shells.\n',
      stream: 'stderr',
      expectedStatus: 1,
    },
    {
      label: 'an application log containing the abort phrase',
      output: 'App message: [x] All changes were aborted last week\n',
      stream: 'stdout',
      expectedStatus: 0,
    },
  ])('returns the right status for $label', async ({ output, stream, expectedStatus }) => {
    const root = await createProjectRoot();
    const kit = join(root, 'fake-kit-abort.cjs');
    await writeFile(kit, `process.${stream}.write(${JSON.stringify(output)});\nprocess.exit(0);\n`);
    vi.spyOn(process, 'stdin', 'get').mockReturnValue({ isTTY: false } as typeof process.stdin);
    await runDbCommand(root, { action: 'push' });

    const [executable, args] = mockExecFileSync.mock.calls[0];
    const childArgs = args.map((arg) => (arg === drizzleKitBin ? kit : arg));
    const { spawnSync } =
      await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const result = spawnSync(executable, childArgs, { cwd: root, encoding: 'utf8', timeout: 5000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(expectedStatus);
  });

  it.each([
    { label: 'Escape', key: { name: 'escape', sequence: '\u001b' }, cancels: true },
    {
      label: 'Escape then Enter',
      key: { name: 'return', sequence: '\u001b\r', meta: true },
      cancels: true,
    },
    {
      label: 'Escape then Down',
      key: { name: 'down', sequence: '\u001b\u001b[B', code: '[B' },
      cancels: true,
    },
    { label: 'Down', key: { name: 'down', sequence: '\u001b[B', code: '[B' }, cancels: false },
  ])('handles $label during a terminal prompt', async ({ key, cancels }) => {
    const root = await createProjectRoot();
    const kit = join(root, 'fake-kit.cjs');
    await writeFile(
      kit,
      [
        'const [key, raw] = process.argv.slice(-2);',
        'const { stdin } = process;',
        'stdin.setRawMode = (value) => {',
        '  stdin.isRaw = value;',
        '  if (!value) console.log("raw mode off");',
        '};',
        'if (raw === "true") stdin.setRawMode(true);',
        'stdin.on("keypress", () => console.log("applied"));',
        'stdin.emit("keypress", undefined, JSON.parse(key));',
      ].join('\n'),
    );
    vi.spyOn(process, 'stdin', 'get').mockReturnValue({ isTTY: true } as typeof process.stdin);
    await runDbCommand(root, { action: 'push' });

    const [executable, args] = mockExecFileSync.mock.calls[0];
    const childArgs = args.map((arg) => (arg === drizzleKitBin ? kit : arg));
    const { spawnSync } =
      await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const options = { cwd: root, encoding: 'utf8' as const, timeout: 5000 };
    const keyData = JSON.stringify(key);
    const inactive = spawnSync(executable, [...childArgs, keyData, 'false'], options);
    expect(inactive.error).toBeUndefined();
    expect(inactive.status, inactive.stderr).toBe(0);
    expect(inactive.stdout).toMatch(/^applied\r?\n$/);

    const active = spawnSync(executable, [...childArgs, keyData, 'true'], options);
    expect(active.error).toBeUndefined();
    expect(active.stdout.replaceAll('\r\n', '\n')).toBe(
      cancels ? 'raw mode off\n\u001b[?25h\nDatabase schema push cancelled.\n' : 'applied\n',
    );
    expect(active.status, active.stderr).toBe(cancels ? 1 : 0);
  });
});
