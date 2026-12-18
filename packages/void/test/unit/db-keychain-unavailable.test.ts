import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';

const apiUrl = 'https://platform.example.test';
const state = vi.hoisted(() => ({ home: '', locked: true, reads: 0 }));
const neon = vi.hoisted(() => ({ provision: vi.fn() }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => state.home,
}));

// A locked keychain fails every read; an unlocked one holds only a saved Void login.
vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly service: string;

    constructor(service: string) {
      this.service = service;
    }

    getPassword() {
      state.reads++;
      if (state.locked) {
        throw new Error('User interaction is not allowed.');
      }
      return this.service === 'dev.void.cli' ? 'saved-token' : null;
    }
  },
}));

vi.mock('../../src/database-providers/neon.ts', () => ({
  createNeonDatabaseProvider: () => ({
    dialects: ['postgresql'],
    label: 'Neon',
    provision: neon.provision,
  }),
}));

const directories: Array<string> = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

async function linked(root: string): Promise<string> {
  const { writeProjectConfig } = await import('../../src/cli/project.ts');
  writeProjectConfig(root, { platformUrl: apiUrl, projectId: 'prj_1', slug: 'notes' });
  return root;
}

function printed(): string {
  const calls = [
    ...vi.mocked(console.log).mock.calls,
    ...vi.mocked(process.stdout.write).mock.calls,
  ];
  // CI forces color output.
  return stripVTControlCharacters(calls.map(([chunk]) => String(chunk)).join('\n'));
}

async function project(database: 'pg' | 'sqlite'): Promise<string> {
  const root = await temporaryDirectory('void-db-keychain-');
  // SQLite is the default database.
  await writeFile(
    join(root, 'void.config.ts'),
    database === 'pg' ? "export default { database: 'pg' };\n" : 'export default {};\n',
  );
  await mkdir(join(root, 'db', 'migrations'), { recursive: true });
  await writeFile(
    join(root, 'db', 'migrations', '0001_init.sql'),
    'CREATE TABLE notes (id TEXT);\n',
  );
  return root;
}

async function runDb(root: string, args: import('../../src/cli/db-args.ts').DbArgs) {
  const { runDbCommand } = await import('../../src/cli/db.ts');
  return runDbCommand(root, args);
}

beforeEach(async () => {
  state.home = await temporaryDirectory('void-db-keychain-home-');
  state.locked = true;
  state.reads = 0;
  neon.provision.mockReset();
  neon.provision.mockResolvedValue({
    connectionString: 'postgresql://user:pass@neon.example.test:5432/notes',
  });
  process.env.VOID_PLATFORM_REGISTRY_DIR = join(state.home, 'registry');
  process.env.VOID_API_URL = apiUrl;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit:${code}`);
  });
  vi.resetModules();
  // A saved platform connection, so a saved-login read reaches the keychain.
  const { savePlatformConnection } = await import('../../src/cli/platform-registry.ts');
  savePlatformConnection({
    accountId: null,
    apiUrl,
    applicationDomain: 'apps.example.test',
    displayName: 'Example',
    installationId: null,
    kind: 'connected',
    proxyUrl: null,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.VOID_API_URL;
  delete process.env.VOID_PLATFORM_REGISTRY_DIR;
  await Promise.all(
    directories.splice(0).map(async (directory) => {
      await rm(directory, { force: true, recursive: true });
    }),
  );
});

describe('local database commands with a locked keychain', () => {
  it('show status for an unlinked project', async () => {
    const root = await project('sqlite');

    await runDb(root, { action: 'status' });

    expect(state.reads).toBe(0);
  });

  it('rename migrations in an unlinked project', async () => {
    const root = await project('sqlite');

    await runDb(root, { action: 'rename-migrations' });

    expect(state.reads).toBe(0);
    expect(await readdir(join(root, 'db', 'migrations'))).toEqual([
      expect.stringMatching(/^\d{14}_init\.sql$/),
    ]);
  });

  it('connect an unlinked project to a database', async () => {
    const root = await project('pg');

    await runDb(root, { action: 'connect', url: 'postgresql://user:pass@localhost:5432/notes' });

    expect(state.reads).toBe(0);
    expect(await readFile(join(root, '.env'), 'utf8')).toContain(
      'DATABASE_URL="postgresql://user:pass@localhost:5432/notes"',
    );
  });

  it('fail to connect a linked project before writing .env', async () => {
    const root = await project('pg');
    const { writeProjectConfig } = await import('../../src/cli/project.ts');
    writeProjectConfig(root, { platformUrl: apiUrl, projectId: 'prj_1', slug: 'notes' });

    await expect(
      runDb(root, { action: 'connect', url: 'postgresql://user:pass@localhost:5432/notes' }),
    ).rejects.toThrow(
      "auth: The system keychain is locked or unavailable, so your saved login can't be read.",
    );

    expect(await pathExists(join(root, '.env'))).toBe(false);
  });
});

describe('database commands for a linked project', () => {
  it('show local migration status when the keychain is locked', async () => {
    const root = await linked(await project('sqlite'));

    await runDb(root, { action: 'status' });

    expect(state.reads).toBeGreaterThan(0);
    // The warning wraps to the terminal width.
    expect(printed().replaceAll(/\s+/g, ' ')).toContain('Showing local migration status only.');
    expect(printed()).toContain('0001_init.sql  local: pending');
  });

  it('provision nothing when the keychain is locked', async () => {
    const root = await linked(await project('pg'));

    await expect(runDb(root, { action: 'connect', provider: 'neon' })).rejects.toThrow(
      "auth: The system keychain is locked or unavailable, so your saved login can't be read.",
    );

    expect(neon.provision).not.toHaveBeenCalled();
    expect(await pathExists(join(root, '.env'))).toBe(false);
  });

  it('keep a newly provisioned database URL when the platform update fails', async () => {
    state.locked = false;
    const root = await linked(await project('pg'));
    // Discovery is briefly unavailable, which the client tolerates; the URL update itself fails.
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_input, init) =>
        init?.method === 'PUT'
          ? new Response('store unavailable', { status: 500 })
          : new Response('unavailable', { status: 503 }),
      );

    await expect(runDb(root, { action: 'connect', provider: 'neon' })).rejects.toThrow(
      "db: DATABASE_URL is saved in .env, but the linked Void project wasn't updated (Failed to update database URL: 500 store unavailable). To update it without provisioning another database, run `void db set-url` and paste the URL from .env.",
    );

    expect(fetch).toHaveBeenCalledWith(
      `${apiUrl}/projects/prj_1/database-url`,
      expect.objectContaining({ method: 'PUT' }),
    );
    expect(neon.provision).toHaveBeenCalledTimes(1);
    expect(await readFile(join(root, '.env'), 'utf8')).toContain(
      'DATABASE_URL="postgresql://user:pass@neon.example.test:5432/notes"',
    );
  });
});
