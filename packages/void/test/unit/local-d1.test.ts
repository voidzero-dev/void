import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { toSlash } from 'pathslash';
import { resolveConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { getLocalD1Target } from '../../src/cli/db.ts';
import { materializeCloudflareConfig } from '../../src/cloudflare-config.ts';
import { voidPlugin } from '../../src/index.ts';
import { resolveLocalD1Target, writeLocalD1PersistState } from '../../src/local-d1.ts';
import { getApplicationTables } from '../../src/migrations/runner.ts';
import { restoreLocalD1Binding } from '../../src/plugin-cloudflare-config.ts';
import { cloudflare } from '../../src/plugin-cloudflare.ts';

const roots: Array<string> = [];

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-local-d1-'));
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  return root;
}

async function writeMigration(root: string): Promise<void> {
  const migrationsDir = join(root, 'db', 'migrations');
  await mkdir(migrationsDir, { recursive: true });
  await writeFile(
    join(migrationsDir, '0001_users.sql'),
    'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
  );
}

function hookHandler<T>(hook: T | { handler: T } | undefined): T {
  if (typeof hook === 'function') {
    return hook;
  }
  if (hook && typeof hook === 'object' && 'handler' in hook) {
    return hook.handler;
  }
  throw new Error('Expected Vite hook handler.');
}

async function runGeneratedMigrationPlugin(plugins: ReturnType<typeof voidPlugin>): Promise<void> {
  const plugin = plugins.find(({ name }) => name === 'void:migrations');
  expect(plugin).toBeTruthy();
  const configureServer = hookHandler(plugin?.configureServer);
  await (configureServer as (server: unknown) => Promise<void>).call({}, { environments: {} });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0, roots.length).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('local D1 identity', () => {
  it('keeps the unconfigured Void default on local/.void', async () => {
    const root = await createRoot();

    expect(resolveLocalD1Target(root)).toMatchObject({
      bindingName: 'DB',
      databaseId: 'local',
      persistRoot: toSlash(join(root, '.void')),
    });
  });

  it('selects the configured binding exactly and gives its preview ID precedence', async () => {
    const root = await createRoot();
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        d1_databases: [
          { binding: 'DB', database_id: 'wrong-database' },
          {
            binding: 'APP_DATABASE',
            database_id: 'production-database',
            preview_database_id: 'preview-database',
          },
        ],
      }),
    );

    expect(resolveLocalD1Target(root, { bindingName: 'APP_DATABASE' })).toMatchObject({
      bindingName: 'APP_DATABASE',
      databaseId: 'preview-database',
    });
  });

  it('selects the named environment without inheriting top-level D1 bindings', async () => {
    const root = await createRoot();
    vi.stubEnv('CLOUDFLARE_ENV', 'staging');
    for (const [stagingD1, expected] of [
      [[{ binding: 'DB', database_id: 'staging', preview_database_id: 'preview' }], 'preview'],
      [[{ binding: 'DB', database_id: 'staging' }], 'staging'],
      [[{ binding: 'OTHER', database_id: 'secondary' }], 'local'],
      [undefined, 'local'],
    ] as const) {
      await writeFile(
        join(root, 'wrangler.jsonc'),
        JSON.stringify({
          d1_databases: [
            { binding: 'DB', database_id: 'production', preview_database_id: 'top-preview' },
          ],
          env: { staging: { d1_databases: stagingD1 } },
        }),
      );
      expect(getLocalD1Target(root).databaseId).toBe(expected);
    }
  });

  it('fails instead of choosing among duplicate configured bindings', async () => {
    const root = await createRoot();
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        d1_databases: [
          { binding: 'DB', database_id: 'first' },
          { binding: 'DB', database_id: 'second' },
        ],
      }),
    );

    expect(() => resolveLocalD1Target(root)).toThrow('binding "DB" is declared 2 times');
  });

  it('rereads the configured ID while retaining the plugin persistence directory', async () => {
    const root = await createRoot();
    const customPersistRoot = join(root, 'custom-state');
    const configPath = join(root, 'wrangler.jsonc');
    writeLocalD1PersistState(root, customPersistRoot);
    await writeFile(
      configPath,
      JSON.stringify({ d1_databases: [{ binding: 'DB', database_id: 'old-id' }] }),
    );
    const oldTarget = getLocalD1Target(root);

    await writeFile(
      configPath,
      JSON.stringify({ d1_databases: [{ binding: 'DB', database_id: 'new-id' }] }),
    );
    const newTarget = getLocalD1Target(root);

    expect(newTarget.persistRoot).toBe(customPersistRoot);
    expect(newTarget.databaseId).toBe('new-id');
    expect(newTarget.databasePath).not.toBe(oldTarget.databasePath);
  });

  it('runs generated migrations and CLI reads against the configured local database', async () => {
    const root = await createRoot();
    await writeMigration(root);
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ inference: { bindings: { db: 'APP_DATABASE' } } }),
    );
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        compatibility_date: '2026-02-24',
        name: 'local-d1-regression',
        d1_databases: [
          { binding: 'OTHER_DATABASE', database_name: 'other', database_id: 'other-id' },
          {
            binding: 'APP_DATABASE',
            database_name: 'app',
            database_id: 'real-app-id',
            preview_database_id: 'preview-app-id',
          },
        ],
      }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    await runGeneratedMigrationPlugin(voidPlugin());

    const cliTarget = getLocalD1Target(root);
    expect(cliTarget).toMatchObject({
      bindingName: 'APP_DATABASE',
      databaseId: 'preview-app-id',
      persistRoot: toSlash(join(root, '.void')),
    });
    expect(await pathExists(cliTarget.databasePath)).toBe(true);
    expect(await getApplicationTables(cliTarget.databasePath)).toContain('users');

    // Read the migrated database through the local runtime's D1 binding.
    const proxy = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: 'export default { fetch() { return new Response("ok") } }',
        d1Databases: { APP_DATABASE: 'preview-app-id' },
        resourcePersistencePath: join(cliTarget.persistRoot, 'v3'),
      }),
    );
    try {
      const binding = (await proxy.getBindings()).APP_DATABASE as D1Database;
      await binding.prepare('INSERT INTO users (name) VALUES (?)').bind('Ada').run();
      expect(await binding.prepare('SELECT name FROM users').first('name')).toBe('Ada');
    } finally {
      await proxy.dispose();
    }
    const { openSqliteDatabase } = await import('../../src/migrations/runner.ts');
    const db = await openSqliteDatabase(cliTarget.databasePath);
    try {
      expect(db.prepare('SELECT name FROM users').get()).toEqual({ name: 'Ada' });
    } finally {
      db.close();
    }
  }, 30_000);

  it('creates the local auth schema in the configured database', async () => {
    const root = await createRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ auth: { providers: ['google'] } }));
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        compatibility_date: '2026-02-24',
        d1_databases: [{ binding: 'DB', database_id: 'auth-database-id' }],
      }),
    );
    await mkdir(dirname(resolveLocalD1Target(root).databasePath), { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    await runGeneratedMigrationPlugin(voidPlugin());

    const cliTarget = getLocalD1Target(root);
    expect(cliTarget.databaseId).toBe('auth-database-id');
    expect(await getApplicationTables(cliTarget.databasePath)).toEqual(
      expect.arrayContaining(['user', 'session', 'account', 'verification']),
    );
  });

  it('shares a canonical custom persistence path and rejects stale plugin state', async () => {
    const root = await createRoot();
    const customPersistRoot = join(root, 'state', 'miniflare');
    const viteConfigPath = join(root, 'vite.config.ts');
    await writeFile(viteConfigPath, 'export default {}');
    await writeMigration(root);
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        compatibility_date: '2026-02-24',
        d1_databases: [{ binding: 'DB', database_id: 'configured-id' }],
      }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    await runGeneratedMigrationPlugin(voidPlugin({ persistTo: 'state/miniflare' }));

    const cliTarget = getLocalD1Target(root);
    expect(cliTarget.persistRoot).toBe(toSlash(customPersistRoot));
    expect(await pathExists(cliTarget.databasePath)).toBe(true);
    expect(await getApplicationTables(cliTarget.databasePath)).toContain('users');

    await writeFile(viteConfigPath, 'export default { changed: true }');
    expect(() => getLocalD1Target(root)).toThrow('persistence configuration changed');
    expect(() => getLocalD1Target(root)).toThrow('Start the dev server to refresh it');

    // A fresh plugin evaluation replaces stale state with the current setting.
    writeLocalD1PersistState(root, customPersistRoot);
    expect(getLocalD1Target(root).persistRoot).toBe(customPersistRoot);
  });

  it('fills only the migration target’s missing D1 ID and preserves secondary binding isolation', () => {
    const worker = {
      env: {
        APP_DATABASE: { type: 'd1' as const, name: 'repro' },
        DB: { type: 'd1' as const, name: 'secondary' },
        EXPLICIT: { type: 'd1' as const, name: 'explicit', id: 'custom-id' },
        KV: { type: 'kv' as const, id: 'kv-id' },
      },
    };

    restoreLocalD1Binding(worker, 'APP_DATABASE');
    restoreLocalD1Binding(worker, 'EXPLICIT');

    expect(worker.env.APP_DATABASE).toEqual({ type: 'd1', name: 'repro', id: 'APP_DATABASE' });
    expect(worker.env.DB).toEqual({ type: 'd1', name: 'secondary' });
    expect(worker.env.EXPLICIT).toEqual({ type: 'd1', name: 'explicit', id: 'custom-id' });
    expect(worker.env.KV).toEqual({ type: 'kv', id: 'kv-id' });
  });

  it('uses the same binding-name D1 ID in dev server config as resolveLocalD1Target when database_id is omitted', async () => {
    const root = await createRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', name: 'd1-repro' }),
    );
    await writeFile(
      join(root, 'void.config.ts'),
      "export default { cloudflare: { d1_databases: [{ binding: 'DB', database_name: 'repro' },{ binding: 'OTHER', database_name:'other', database_id:'other-prod', preview_database_id:'other-preview' }] } };\n",
    );
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(
      join(root, 'src/entry.ts'),
      'export default { fetch() { return new Response("ok"); } };\n',
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    const cliTarget = getLocalD1Target(root);
    expect(cliTarget.databaseId).toBe('DB');

    const configPath = materializeCloudflareConfig(root);
    const resolveEntryD1 = async (command: 'serve' | 'build') => {
      let seenD1: Array<{ binding: string; database_id?: string }> | undefined;
      const plugins = cloudflare({
        root: process.cwd(),
        configPath,
        config: () => ({
          name: 'd1-repro',
          main: './src/entry.ts',
          compatibility_date: '2026-02-24',
        }),
        auxiliaryWorkers: [
          {
            config(_config, { entryWorkerConfig }) {
              seenD1 = entryWorkerConfig.d1_databases;
              return {
                name: 'helper',
                main: './src/entry.ts',
                compatibility_date: '2026-02-24',
              };
            },
          },
        ],
        viteEnvironment: { name: 'ssr' },
      });
      await resolveConfig({ root, configFile: false, plugins }, command);
      return seenD1;
    };

    const other = expect.objectContaining({
      binding: 'OTHER',
      database_id: 'other-prod',
      preview_database_id: 'other-preview',
    });
    expect(await resolveEntryD1('serve')).toEqual([
      expect.objectContaining({ binding: 'DB', database_name: 'repro', database_id: 'DB' }),
      other,
    ]);
    const buildD1 = await resolveEntryD1('build');
    expect(buildD1).toEqual([
      expect.objectContaining({ binding: 'DB', database_name: 'repro' }),
      other,
    ]);
    expect(buildD1?.[0]?.database_id).toBeUndefined();
  });
});
