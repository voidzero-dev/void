import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { parsePlatformInstallationManifest, platformDeploymentSchemaVersion } from '@void/platform';
import type { PlatformCapabilityName } from '@void/platform';
import { getPlatformRuntimeDirectory, readPlatformRuntimeManifest } from '@void/platform/installer';
import type { PlatformRuntimeManifest } from '@void/platform/installer';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createTestPostgres, pgQueryConnection } from '../../../../test/postgres.ts';
import { log } from '../../src/cli/interactive-prompts.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import { runPlatformLifecycleCommand } from '../../src/cli/platform-lifecycle.ts';
import { createFakeCloudflareAccount } from './fake-cloudflare-account.ts';

const postgres = vi.hoisted(() => ({
  database: undefined as PGlite | undefined,
  /** Accepts connections and answers no query. */
  silent: false,
}));

// The installer's one connection to PostgreSQL. Everything else runs as in the released CLI.
vi.mock('pg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('pg')>()),
  Pool: class {
    readonly #timeout: number | undefined;
    constructor(options: { query_timeout?: number }) {
      this.#timeout = options.query_timeout;
    }
    on() {}
    async connect() {
      return { ...pgQueryConnection(postgres.database!), on() {}, release() {} };
    }
    query(...args: Parameters<ReturnType<typeof pgQueryConnection>['query']>) {
      if (postgres.silent) {
        return this.#timeout === undefined
          ? new Promise<never>(() => {})
          : Promise.reject(new Error('Query read timeout'));
      }
      return pgQueryConnection(postgres.database!).query(...args);
    }
    async end() {}
  },
}));

type Json = Record<string, unknown>;

const directories: Array<string> = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'void-platform-commands-'));
  directories.push(directory);
  return directory;
}

/** The built runtime with another manifest. */
function runtimeCopy(manifest: PlatformRuntimeManifest): string {
  const directory = temporaryDirectory();
  cpSync(getPlatformRuntimeDirectory(), directory, { recursive: true });
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest));
  return directory;
}

/**
 * Two releases, as far as a rollback can tell: the older one has no Vectorize and doesn't create
 * Workers routes for custom domains, and the newer one lists it as safe to roll back to.
 */
function twoRuntimes() {
  const manifest = readPlatformRuntimeManifest();
  const { customDomainRoutes, vectorize, ...earlier } = manifest;
  expect([customDomainRoutes, vectorize]).toEqual([1, 1]);
  const { schemaDigest } = manifest.database;
  return {
    older: runtimeCopy({ ...earlier, platformVersion: '1.0.0' }),
    newer: runtimeCopy({
      ...manifest,
      platformVersion: '2.0.0',
      database: {
        ...manifest.database,
        rollbackSafeFrom: [{ platformVersion: '1.0.0', schemaDigest }],
      },
    }),
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await postgres.database?.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('installs, upgrades, repairs, rolls back and uninstalls a platform with custom domains', async () => {
  postgres.database = await createTestPostgres();
  const recordedStatus = async () => {
    const { rows } = await postgres.database!.query<{ status: string }>(
      "SELECT lifecycle_manifest->>'status' AS status FROM public.__void_platform_installation",
    );
    return rows[0].status;
  };
  /** The deployments that still run when the CLI asks. */
  const runningDeployments = vi.fn(async () => 0);
  const cloudflare = createFakeCloudflareAccount({
    readDeployments: async () => ({
      // As the API does: only an installed platform admits a deployment.
      admissionClosed: (await recordedStatus()) !== 'installed',
      pendingDeployments: await runningDeployments(),
    }),
  });
  vi.stubGlobal('fetch', cloudflare.fetch);
  const secret = randomBytes(32).toString('base64');
  const environment: Record<string, string> = {
    VOID_PLATFORM_REGISTRY_DIR: temporaryDirectory(),
    VOID_PLATFORM_RECOVERY_KEY: secret,
    CLOUDFLARE_API_TOKEN: 'operator-token',
    VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN: 'runtime-token',
    VOID_PLATFORM_DATABASE_URL: 'postgresql://void:password@db.example.test:5432/void',
    VOID_PLATFORM_ADMIN_GITHUB_LOGIN: 'octocat',
    VOID_PLATFORM_ADMIN_GITHUB_ID: '1',
    VOID_PLATFORM_GITHUB_CLIENT_ID: 'client-id',
    VOID_PLATFORM_GITHUB_CLIENT_SECRET: 'client-secret',
    VOID_PLATFORM_R2_ACCESS_KEY_ID: 'r2-key',
    VOID_PLATFORM_R2_SECRET_ACCESS_KEY: 'r2-secret',
    VOID_PLATFORM_JWT_SECRET: secret,
    VOID_PLATFORM_PROJECT_SECRET_KEY: secret,
  };
  for (const [name, value] of Object.entries(environment)) {
    vi.stubEnv(name, value);
  }
  const run = (...args: Array<string>) =>
    runPlatformLifecycleCommand(parsePlatformArgs([...args, '--yes']));

  const { older, newer } = twoRuntimes();
  await run(
    'install',
    '--name=team',
    '--account=account',
    '--application-domain=apps.example.com',
    '--zone=example.com',
    '--display-name=Team',
    '--control-plane-domain=void.example.com',
    '--runtime',
    newer,
  );
  const router = cloudflare.workerNames().find((name) => name.endsWith('-dispatch'))!;
  const api = cloudflare.workerNames().find((name) => name.endsWith('-api'))!;
  const platformRoutes = cloudflare.routes();
  const capability = (name: string) =>
    (JSON.parse(String(cloudflare.variable(api, 'PLATFORM_CAPABILITIES'))) as Json)[name];
  const customDomains = () => capability('customDomains');
  /** What `void platform feature <name> <on|off>` saves. */
  const saveFeature = async (name: PlatformCapabilityName, on: boolean) => {
    const table = 'public.__void_platform_installation';
    const { rows } = await postgres.database!.query<{ lifecycle_manifest: unknown }>(
      `SELECT lifecycle_manifest FROM ${table}`,
    );
    const record = parsePlatformInstallationManifest(rows[0].lifecycle_manifest);
    const capabilities = { ...record.deployment.capabilities, [name]: on };
    const deployment = { ...record.deployment, capabilities };
    const schemaVersion = platformDeploymentSchemaVersion(deployment);
    await postgres.database!.query(`UPDATE ${table} SET lifecycle_manifest = $1::jsonb`, [
      JSON.stringify({ ...record, deployment: { ...deployment, schemaVersion } }),
    ]);
  };
  expect(customDomains()).toBe(false);
  expect(capability('sandbox')).toBe(true);
  await saveFeature('sandbox', false);

  await run('upgrade', 'team', '--custom-domains', '--runtime', newer);
  expect(customDomains()).toBe(true);
  expect(capability('sandbox')).toBe(false);
  expect(cloudflare.routes()).toEqual(platformRoutes);

  // The API creates this route when a project's domain is verified.
  cloudflare.addRoute('shop.example.test/*', router);
  const withProjectRoute = cloudflare.routes();

  await run('repair', 'team', '--runtime', newer);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  // Turned on by another administrator, so this computer's copy doesn't have it.
  await saveFeature('vectorize', true);
  const rollback = ['rollback', 'team', '--runtime', older, '--from-runtime', newer];
  await expect(run(...rollback, '--plan')).rejects.toThrow('Vectorize');
  await saveFeature('vectorize', false);

  // A project made an index while Vectorize was on. Its Worker is as it was after each refusal.
  await postgres.database.exec(`
    INSERT INTO users (id, email, provider, provider_id) VALUES ('user', 'a@example.test', 'github', '1');
    INSERT INTO projects (id, user_id, slug) VALUES ('project', 'user', 'search');
  `);
  const createIndex = () =>
    postgres.database!.exec(`
      INSERT INTO resources (id, project_id, type, cf_id, binding_name)
        VALUES ('index', 'project', 'vectorize', 'void-index', 'VECTORS');
    `);
  await createIndex();
  const deployed = cloudflare.variable(api, 'PLATFORM_VERSION');
  for (const flags of [['--plan'], []]) {
    await expect(run(...rollback, ...flags)).rejects.toThrow(
      "The chosen runtime can't delete Vectorize indexes, and these projects have some:\n  search\n",
    );
  }
  // What `void project delete search` leaves until the platform has deleted the index.
  await postgres.database.exec(`
    DELETE FROM resources;
    DELETE FROM projects;
    INSERT INTO project_cleanup_jobs (target, project_id, kind, payload, last_error)
      VALUES ('index', 'project', 'cf-resource', '{"type":"vectorize","cfId":"void-index"}', 'HTTP 500');
  `);
  for (const flags of [['--plan'], []]) {
    await expect(run(...rollback, ...flags)).rejects.toThrow(
      /still deleting Vectorize indexes that projects no longer use.* Last error: HTTP 500/,
    );
  }
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  await postgres.database.exec('DELETE FROM project_cleanup_jobs');
  await run(...rollback, '--plan');

  // A deployment that started before the rollback, and creates its index while the rollback waits.
  await postgres.database.exec(
    "INSERT INTO projects (id, user_id, slug) VALUES ('project', 'user', 'search')",
  );
  const cannotDelete = "The chosen runtime can't delete Vectorize indexes";
  let recordWhileWaiting: unknown;
  runningDeployments.mockImplementationOnce(async () => {
    const { rows } = await postgres.database!.query<{ lifecycle_manifest: unknown }>(
      'SELECT lifecycle_manifest FROM public.__void_platform_installation',
    );
    recordWhileWaiting = rows[0].lifecycle_manifest;
    await createIndex();
    return 1;
  });
  await expect(run(...rollback)).rejects.toThrow(cannotDelete);
  expect(runningDeployments).toHaveBeenCalledTimes(2);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  expect(await recordedStatus()).toBe('installed');

  // A command that was killed while it waited leaves this record. The next one admits deployments
  // again, also when it fails.
  await postgres.database.query(
    'UPDATE public.__void_platform_installation SET lifecycle_manifest = $1::jsonb',
    [JSON.stringify(recordWhileWaiting)],
  );
  expect(await recordedStatus()).toBe('provisioning');
  await expect(run(...rollback)).rejects.toThrow(cannotDelete);
  expect(await recordedStatus()).toBe('installed');

  // An administrator repairs it on a computer that never ran the rollback.
  await postgres.database.query(
    'UPDATE public.__void_platform_installation SET lifecycle_manifest = $1::jsonb',
    [JSON.stringify(recordWhileWaiting)],
  );
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', temporaryDirectory());
  await runPlatformLifecycleCommand(parsePlatformArgs(['discover', '--account=account']));
  await run('repair', 'team', '--runtime', newer);
  expect(await recordedStatus()).toBe('installed');
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', environment.VOID_PLATFORM_REGISTRY_DIR);
  await postgres.database.exec('DELETE FROM resources; DELETE FROM projects;');

  // Ctrl+C while it waits.
  runningDeployments.mockImplementationOnce(async () => {
    process.emit('SIGINT');
    return 1;
  });
  await expect(run(...rollback)).rejects.toThrow('Stopped. Nothing changed.');
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  expect(await recordedStatus()).toBe('installed');

  postgres.silent = true;
  const warn = vi.spyOn(log, 'warn');
  for (const command of [
    ['upgrade', 'team', '--runtime', newer],
    ['repair', 'team', '--runtime', newer],
    ['disable', 'team'],
    rollback,
  ]) {
    warn.mockClear();
    await run(...command, '--plan');
    expect(warn).toHaveBeenCalledWith(
      'platform: Could not read the PostgreSQL lifecycle checkpoint: Query read timeout\nThis plan uses the installation record on this computer. It can be out of date if someone else changed the platform.',
    );
  }
  postgres.silent = false;

  const routeWarnings = () =>
    warn.mock.calls.map(([text]) => text).filter((text) => text.includes('Workers routes'));
  warn.mockClear();
  await run(...rollback, '--plan');
  expect(routeWarnings()).toEqual([]);

  // Someone removed a domain, or the hourly job removed one that was never verified.
  const removeDomain = (hostname: string) =>
    postgres.database!.query(
      `INSERT INTO project_cleanup_jobs (target, project_id, kind, payload, next_attempt_at)
       VALUES ($1, 'project', 'custom-domain-route', $2, now())`,
      [`custom-domain-route:${hostname}`, JSON.stringify({ hostname })],
    );
  await removeDomain('old.example.test');
  await removeDomain('older.example.test');
  await run(...rollback, '--plan');
  expect(routeWarnings()).toEqual([
    expect.stringMatching(/The older version doesn't delete them\..*--purge-resources/),
  ]);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  warn.mockClear();
  await run(...rollback);
  expect(routeWarnings()).toHaveLength(1);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('1.0.0');
  expect(customDomains()).toBe(true);
  expect(capability('sandbox')).toBe(false);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  await expect(run('repair', 'team', '--runtime', older)).rejects.toThrow(
    'this runtime does not create Workers routes for them. Choose a newer runtime. If the platform was rolled back, this ends the rollback.',
  );
  await run('upgrade', 'team', '--runtime', newer);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('2.0.0');
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  // The older version left the route of a domain that was deleted on it. The other routes go to a
  // Worker of the user and to a second Void platform.
  cloudflare.addRoute('blog.example.com/*', 'blog');
  cloudflare.addRoute('shop.example.org/*', 'void-second-dispatch');
  await run('uninstall', 'team', '--purge-resources');
  expect(cloudflare.workerNames()).toEqual([]);
  expect(cloudflare.routes()).toEqual([
    'blog.example.com/* blog',
    'shop.example.org/* void-second-dispatch',
  ]);
}, 120_000);
