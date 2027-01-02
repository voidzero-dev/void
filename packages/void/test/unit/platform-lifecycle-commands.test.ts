import { randomBytes, randomUUID } from 'node:crypto';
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
  /** Runs right before the CLI reads the deployments that haven't ended. */
  onDeploymentRead: undefined as (() => Promise<void>) | undefined,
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
      const { query } = pgQueryConnection(postgres.database!);
      return {
        query: async (...args: Parameters<typeof query>) => {
          if (args[0].includes('FROM deployment_operations')) {
            await postgres.onDeploymentRead?.();
          }
          return query(...args);
        },
        on() {},
        release() {},
      };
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
 * Three releases, as far as a rollback can tell. The previous one has no feature settings and doesn't
 * create Workers routes for custom domains, and the older one has no Vectorize either. The newer one
 * lists both as safe to roll back to.
 */
function threeRuntimes() {
  const manifest = readPlatformRuntimeManifest();
  const { customDomainRoutes, featureSettings, ...previous } = manifest;
  const { vectorize, ...older } = previous;
  expect([customDomainRoutes, featureSettings, vectorize]).toEqual([1, 1, 1]);
  const { schemaDigest } = manifest.database;
  return {
    older: runtimeCopy({ ...older, platformVersion: '1.0.0' }),
    previous: runtimeCopy({ ...previous, platformVersion: '1.1.0' }),
    newer: runtimeCopy({
      ...manifest,
      platformVersion: '2.0.0',
      database: {
        ...manifest.database,
        rollbackSafeFrom: [
          { platformVersion: '1.0.0', schemaDigest },
          { platformVersion: '1.1.0', schemaDigest },
        ],
      },
    }),
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await postgres.database?.close();
  postgres.onDeploymentRead = undefined;
  vi.useRealTimers();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Installs a platform, and returns what a test runs and reads after that. */
async function installPlatformWithCli() {
  postgres.database = await createTestPostgres();
  const readRecord = async () => {
    const { rows } = await postgres.database!.query<{ lifecycle_manifest: unknown }>(
      'SELECT lifecycle_manifest FROM public.__void_platform_installation',
    );
    return parsePlatformInstallationManifest(rows[0].lifecycle_manifest);
  };
  const writeRecord = (record: unknown) =>
    postgres.database!.query(
      'UPDATE public.__void_platform_installation SET lifecycle_manifest = $1::jsonb',
      [JSON.stringify(record)],
    );
  const recordedStatus = async () => (await readRecord()).status;
  const cloudflare = createFakeCloudflareAccount();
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

  const runtimes = threeRuntimes();
  await run(
    'install',
    '--name=team',
    '--account=account',
    '--application-domain=apps.example.com',
    '--zone=example.com',
    '--display-name=Team',
    '--control-plane-domain=void.example.com',
    '--runtime',
    runtimes.newer,
  );
  const router = cloudflare.workerNames().find((name) => name.endsWith('-dispatch'))!;
  const api = cloudflare.workerNames().find((name) => name.endsWith('-api'))!;
  const capability = (name: string) =>
    (JSON.parse(String(cloudflare.variable(api, 'PLATFORM_CAPABILITIES'))) as Json)[name];
  /** What `void platform feature <name> <on|off>` saves. */
  const saveFeature = async (name: PlatformCapabilityName, on: boolean) => {
    const record = await readRecord();
    const capabilities = { ...record.deployment.capabilities, [name]: on };
    const deployment = { ...record.deployment, capabilities };
    const schemaVersion = platformDeploymentSchemaVersion(deployment);
    await writeRecord({ ...record, deployment: { ...deployment, schemaVersion } });
  };
  // Every test starts with a project.
  await postgres.database.exec(`
    INSERT INTO users (id, email, provider, provider_id) VALUES ('user', 'a@example.test', 'github', '1');
    INSERT INTO projects (id, user_id, slug) VALUES ('project', 'user', 'search');
  `);
  /** A deployment that a Worker runs until `end`, or one in another state. */
  const startDeployment = async (status = 'running', leaseMinutes: number | null = 18) => {
    await postgres.database!.query(
      `INSERT INTO deployment_operations
         (id, project_id, actor_id, idempotency_key, input_digest, input_prefix, payload, status,
          lease_expires_at)
         VALUES ($1, 'project', 'user', $1, 'digest', 'prefix', '{}', $2,
           now() + make_interval(mins => $3))`,
      [randomUUID(), status, leaseMinutes],
    );
    return {
      end: () => postgres.database!.exec("UPDATE deployment_operations SET status = 'terminal'"),
    };
  };
  return {
    api,
    capability,
    cloudflare,
    environment,
    readRecord,
    recordedStatus,
    router,
    run,
    runtimes,
    saveFeature,
    startDeployment,
    writeRecord,
  };
}

it('installs, upgrades, repairs, rolls back and uninstalls a platform with custom domains', async () => {
  const {
    api,
    capability,
    cloudflare,
    environment,
    readRecord,
    recordedStatus,
    router,
    run,
    runtimes: { older, newer },
    saveFeature,
    startDeployment,
    writeRecord,
  } = await installPlatformWithCli();
  const database = postgres.database!;
  const platformRoutes = cloudflare.routes();
  const customDomains = () => capability('customDomains');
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
  const createIndex = () =>
    database.exec(`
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
  await database.exec(`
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
  await database.exec('DELETE FROM project_cleanup_jobs');
  await run(...rollback, '--plan');

  // A deployment that started before the rollback, and creates its index while the rollback waits.
  await database.exec(
    "INSERT INTO projects (id, user_id, slug) VALUES ('project', 'user', 'search')",
  );
  const cannotDelete = "The chosen runtime can't delete Vectorize indexes";
  let recordWhileWaiting: unknown;
  const deployment = await startDeployment();
  let reads = 0;
  postgres.onDeploymentRead = async () => {
    reads++;
    if (reads === 1) {
      recordWhileWaiting = await readRecord();
      await createIndex();
    } else {
      await deployment.end();
    }
  };
  await expect(run(...rollback)).rejects.toThrow(cannotDelete);
  expect(reads).toBe(2);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  expect(await recordedStatus()).toBe('installed');

  // A command that was killed while it waited leaves this record. The next one admits deployments
  // again, also when it fails.
  await writeRecord(recordWhileWaiting);
  expect(await recordedStatus()).toBe('provisioning');
  await expect(run(...rollback)).rejects.toThrow(cannotDelete);
  expect(await recordedStatus()).toBe('installed');

  // An administrator repairs it on a computer that never ran the rollback.
  await writeRecord(recordWhileWaiting);
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', temporaryDirectory());
  await runPlatformLifecycleCommand(parsePlatformArgs(['discover', '--account=account']));
  await run('repair', 'team', '--runtime', newer);
  expect(await recordedStatus()).toBe('installed');
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', environment.VOID_PLATFORM_REGISTRY_DIR);
  await database.exec('DELETE FROM resources; DELETE FROM projects;');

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

it('changes nothing when a rollback stops while it waits for a deployment', async () => {
  const { api, cloudflare, readRecord, run, runtimes, startDeployment } =
    await installPlatformWithCli();
  const rollback = ['rollback', 'team', '--runtime', runtimes.older];
  const record = await readRecord();
  const deployment = await startDeployment();

  // Ctrl+C while it waits, with a new GitHub OAuth App for the platform.
  vi.stubEnv('VOID_PLATFORM_GITHUB_CLIENT_ID', 'canceled-id');
  vi.stubEnv('VOID_PLATFORM_GITHUB_CLIENT_SECRET', 'canceled-secret');
  postgres.onDeploymentRead = async () => {
    process.emit('SIGINT');
  };
  await expect(run(...rollback, '--from-runtime', runtimes.newer)).rejects.toThrow(
    'Stopped. Nothing changed.',
  );
  expect({ ...(await readRecord()), updatedAt: record.updatedAt }).toEqual(record);

  vi.stubEnv('VOID_PLATFORM_GITHUB_CLIENT_ID', '');
  vi.stubEnv('VOID_PLATFORM_GITHUB_CLIENT_SECRET', '');
  await run('repair', 'team', '--runtime', runtimes.newer);
  expect(cloudflare.variable(api, 'GITHUB_CLIENT_ID')).toBe('client-id');
  await deployment.end();
}, 120_000);

/** Moves the clock of the CLI ahead by `minutes` before each read of the open deployments. */
function passMinutesPerRead(minutes: number, onRead: (read: number) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  let reads = 0;
  postgres.onDeploymentRead = async () => {
    reads++;
    if (reads > 1) {
      vi.setSystemTime(Date.now() + minutes * 60_000);
    }
    await onRead(reads);
  };
  return () => reads;
}

it.each([
  { title: 'was never started', deployments: [['queued', null]], reads: 3 },
  {
    title: 'lost its Worker, or whose cleanup keeps failing',
    deployments: [
      ['running', -1],
      ['recovering', 1],
      ['cleaning', 1],
    ],
    reads: 1,
  },
] as const)(
  'leaves a deployment to the older version when it $title',
  async ({ deployments, reads }) => {
    const { api, cloudflare, run, runtimes, startDeployment } = await installPlatformWithCli();
    for (const [status, leaseMinutes] of deployments) {
      await startDeployment(status, leaseMinutes);
    }
    const readCount = passMinutesPerRead(3, async () => {});
    await run('rollback', 'team', '--runtime', runtimes.older, '--from-runtime', runtimes.newer);
    expect(readCount()).toBe(reads);
    expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('1.0.0');
  },
  120_000,
);

it('waits for a queued deployment that starts during the wait', async () => {
  const { api, cloudflare, recordedStatus, run, runtimes, startDeployment } =
    await installPlatformWithCli();
  const deployed = cloudflare.variable(api, 'PLATFORM_VERSION');
  const deployment = await startDeployment('queued', null);
  const readCount = passMinutesPerRead(4, async (read) => {
    if (read === 2) {
      await postgres.database!.exec(`
        UPDATE deployment_operations
          SET status = 'running', lease_expires_at = now() + interval '18 minutes';
        INSERT INTO resources (id, project_id, type, cf_id, binding_name)
          VALUES ('index', 'project', 'vectorize', 'void-index', 'VECTORS');
      `);
    } else if (read === 4) {
      await deployment.end();
    }
  });
  await expect(
    run('rollback', 'team', '--runtime', runtimes.older, '--from-runtime', runtimes.newer),
  ).rejects.toThrow("The chosen runtime can't delete Vectorize indexes");
  expect(readCount()).toBe(4);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  expect(await recordedStatus()).toBe('installed');
}, 120_000);

it('waits for deployments only for what a platform loses, also while it is disabled', async () => {
  const { api, cloudflare, readRecord, run, runtimes } = await installPlatformWithCli();
  const readDeployments = vi.fn(async () => {});
  postgres.onDeploymentRead = readDeployments;

  // A disabled platform on workers.dev has no public address left that responds.
  await run('disable', 'team');
  await run('repair', 'team', '--runtime', runtimes.newer);
  expect(readDeployments).not.toHaveBeenCalled();
  await run('rollback', 'team', '--runtime', runtimes.older, '--from-runtime', runtimes.newer);
  expect(readDeployments).toHaveBeenCalledOnce();
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('1.0.0');
  expect((await readRecord()).desiredState).toBe('disabled');

  // The older version lacks protocols that every command checks, but it doesn't lose them again.
  await run('repair', 'team', '--runtime', runtimes.older);
  await run('enable', 'team', '--runtime', runtimes.older);
  expect(readDeployments).toHaveBeenCalledOnce();
  expect((await readRecord()).status).toBe('installed');
}, 120_000);

it('rolls back only when no feature that is off has something that the older version leaves alone', async () => {
  const { api, cloudflare, readRecord, run, runtimes, saveFeature, writeRecord } =
    await installPlatformWithCli();
  const database = postgres.database!;
  const { id } = await readRecord();
  const rollback = ['rollback', 'team', '--from-runtime', runtimes.newer, '--runtime'];
  // Projects never used a feature that is off.
  await run(...rollback, runtimes.previous, '--plan');

  await database.exec(`
    INSERT INTO projects (id, user_id, slug) VALUES ('other', 'user', 'docs');
    INSERT INTO domains (id, project_id, hostname, cf_hostname_id, status)
      VALUES ('domain', 'project', 'shop.example.test', 'hostname', 'active');
    INSERT INTO security_scans (id, project_id, status, trigger, input_r2_key)
      VALUES ('scan', 'project', 'queued', 'local', 'security-scans/project/scan.tar');
    INSERT INTO deployments (id, project_id, status, retained, admission_protocol, manifest)
      VALUES ('kept', 'other', 'live', true, 4, '{"bindings":{"vectorize":[]}}'),
        ('gone', 'project', 'live', false, 4, '{"bindings":{"vectorize":[]}}');
    INSERT INTO sandbox_snapshots (id, project_id, deployment_id, user_id, image, state)
      VALUES ('snapshot', 'other', 'kept', 'user', 'image', 'ready');
  `);
  await saveFeature('sandbox', false);
  const deployed = cloudflare.variable(api, 'PLATFORM_VERSION');
  for (const flags of [['--plan'], []]) {
    const error: unknown = await run(...rollback, runtimes.previous, ...flags).catch(
      (error: unknown) => error,
    );
    const [heading, ...reasons] = (error as Error).message.split('\n\n');
    expect(heading).toBe('platform: 4 things prevent this rollback:');
    expect(reasons.map((reason) => reason.split('\n').slice(0, 2))).toEqual([
      ['1. Custom domains are off, and these projects have some:', '  search'],
      ['2. Sandboxes are off, and these projects have sandbox containers or snapshots:', '  docs'],
      [
        "3. Security audits are off, and these projects have scans that haven't ended, or files of earlier ones:",
        '  search',
      ],
      ['4. Vectorize is off, and these projects have a deployed version that uses it:', '  docs'],
    ]);
    expect(reasons[3]).toContain(
      `Turn Vectorize on with \`void platform feature vectorize on --connection ${id}\`, or delete`,
    );
  }
  // Every command that installs a runtime checks it, and so does its plan.
  const installPrevious = async () => {
    const record = await readRecord();
    for (const command of ['upgrade', 'repair', 'enable']) {
      if (command === 'enable') {
        await writeRecord({ ...record, desiredState: 'disabled' });
      }
      for (const flags of [['--plan'], []]) {
        await expect(
          run(command, 'team', '--runtime', runtimes.previous, ...flags),
          [command, ...flags].join(' '),
        ).rejects.toThrow('4 things prevent this rollback');
      }
    }
    await writeRecord(record);
  };
  await installPrevious();
  // A CLI from before feature settings drops their marker when it saves the record.
  const { featureSettings, ...olderRecord } = await readRecord();
  expect(featureSettings).toBe(1);
  await writeRecord(olderRecord);
  await installPrevious();
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(deployed);
  // A disabled platform rejects what the messages say to do.
  await writeRecord({ ...olderRecord, desiredState: 'disabled' });
  await expect(run(...rollback, runtimes.previous, '--plan')).rejects.toThrow(
    `The platform is disabled, so run \`void platform enable ${id}\` first.`,
  );
  await writeRecord(olderRecord);

  // What the messages say to do: turn the feature on, or delete what is left.
  await saveFeature('sandbox', true);
  await saveFeature('vectorize', true);
  await database.exec(
    "DELETE FROM domains; UPDATE security_scans SET status = 'skipped', input_r2_key = NULL;",
  );
  await run(...rollback, runtimes.previous);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('1.1.0');
}, 120_000);
