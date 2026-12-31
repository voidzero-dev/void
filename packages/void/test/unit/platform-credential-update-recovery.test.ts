import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import type { PlatformInstallationManifest } from '@void/platform';
import { getPlatformRuntimeDirectory } from '@void/platform/installer';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createTestPostgres, pgQueryConnection } from '../../../../test/postgres.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import { runPlatformLifecycleCommand } from '../../src/cli/platform-lifecycle.ts';
import {
  listInstallationManifests,
  readPendingInstallationSecrets,
  writePendingInstallationSecrets,
} from '../../src/cli/platform-registry.ts';
import { createFakeCloudflareAccount } from './fake-cloudflare-account.ts';

const postgres = vi.hoisted(() => ({
  database: undefined as PGlite | undefined,
  /** Runs a query, or fails instead. */
  intercept: undefined as
    | ((values: Array<unknown> | undefined, run: () => Promise<unknown>) => Promise<unknown>)
    | undefined,
}));

// The installer's one connection to PostgreSQL. Everything else runs as in the released CLI.
vi.mock('pg', async (importOriginal) => {
  const query = (text: string, values?: Array<unknown>) => {
    const run = () => pgQueryConnection(postgres.database!).query(text, values);
    return postgres.intercept ? postgres.intercept(values, run) : run();
  };
  return {
    ...(await importOriginal<typeof import('pg')>()),
    Pool: class {
      query = query;
      on() {}
      async connect() {
        return { query, on() {}, release() {} };
      }
      async end() {}
    },
  };
});

const directories: Array<string> = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'void-platform-credentials-'));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  postgres.intercept = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await postgres.database?.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

type StopMoment = 'before it deploys the Workers' | 'at its last deploy';

/**
 * Stops the command when it saves the installation record at that moment. The last deploy of new
 * credentials is the one that lets traffic in. Returns whether the command got there.
 */
function stopCommand(
  how: 'fails' | 'is killed',
  moment: StopMoment,
  { fetch }: ReturnType<typeof createFakeCloudflareAccount>,
) {
  const registry = process.env.VOID_PLATFORM_REGISTRY_DIR!;
  const atStop = temporaryDirectory();
  let deploy = 0;
  let stopped = false;
  let dead = false;
  postgres.intercept = async (values, run) => {
    if (dead) {
      throw new Error('The process is gone.');
    }
    const [saved] = values ?? [];
    if (stopped || typeof saved !== 'string' || !saved.includes('"operation"')) {
      return run();
    }
    const { operation, steps } = JSON.parse(saved) as PlatformInstallationManifest;
    const latest = Math.max(
      0,
      ...steps
        .flatMap(({ key }) => /^worker-secret-updates:(\d+):/.exec(key)?.slice(1) ?? [])
        .map(Number),
    );
    const startsAnother = deploy > 0 && latest > deploy;
    deploy = latest;
    if (
      moment === 'at its last deploy'
        ? operation?.phase !== 'enabling' || !startsAnother
        : operation?.phase !== 'preparing'
    ) {
      return run();
    }
    stopped = true;
    if (how === 'is killed') {
      await run();
      dead = true;
      cpSync(registry, atStop, { recursive: true });
      vi.stubGlobal('fetch', async () => {
        throw new Error('The process is gone.');
      });
    }
    throw new Error('The connection was lost.');
  };
  return () => {
    postgres.intercept = undefined;
    if (dead) {
      vi.stubGlobal('fetch', fetch);
      // What the command wrote after this moment to clean up never happened. Its lock file names this
      // process, which still runs.
      rmSync(registry, { recursive: true, force: true });
      cpSync(atStop, registry, {
        recursive: true,
        filter: (path) => !path.slice(atStop.length).includes('lock'),
      });
    }
    return stopped;
  };
}

const EVERY_CREDENTIAL = {
  VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN: 'runtime-token',
  VOID_PLATFORM_GITHUB_CLIENT_ID: 'client-id',
  VOID_PLATFORM_GITHUB_CLIENT_SECRET: 'client-secret',
  VOID_PLATFORM_R2_ACCESS_KEY_ID: 'r2-key',
  VOID_PLATFORM_R2_SECRET_ACCESS_KEY: 'r2-secret',
};

function setEnvironment(values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) {
    vi.stubEnv(name, value);
  }
}

/** Installs a platform whose later commands only get the credentials that a test gives them. */
async function installTestPlatform() {
  postgres.database = await createTestPostgres();
  const cloudflare = createFakeCloudflareAccount();
  vi.stubGlobal('fetch', cloudflare.fetch);
  const secret = randomBytes(32).toString('base64');
  const registry = temporaryDirectory();
  const installEnvironment = {
    ...EVERY_CREDENTIAL,
    VOID_PLATFORM_DATABASE_URL: 'postgresql://void:password@db.example.test:5432/void',
    VOID_PLATFORM_ADMIN_GITHUB_LOGIN: 'octocat',
    VOID_PLATFORM_ADMIN_GITHUB_ID: '1',
    VOID_PLATFORM_JWT_SECRET: secret,
    VOID_PLATFORM_PROJECT_SECRET_KEY: secret,
  };
  setEnvironment({
    ...installEnvironment,
    VOID_PLATFORM_REGISTRY_DIR: registry,
    VOID_PLATFORM_RECOVERY_KEY: secret,
    CLOUDFLARE_API_TOKEN: 'operator-token',
  });
  /** Later commands read what they aren't given from the encrypted file on this computer. */
  const run = async (command: string, credentials: Record<string, string> = {}) => {
    setEnvironment({
      ...Object.fromEntries(Object.keys(installEnvironment).map((name) => [name, ''])),
      ...credentials,
    });
    await runPlatformLifecycleCommand(
      parsePlatformArgs([command, 'team', '--runtime', getPlatformRuntimeDirectory(), '--yes']),
    );
  };
  await runPlatformLifecycleCommand(
    parsePlatformArgs([
      'install',
      '--name=team',
      '--account=account',
      '--application-domain=apps.example.com',
      '--zone=example.com',
      '--display-name=Team',
      '--control-plane-domain=void.example.com',
      '--runtime',
      getPlatformRuntimeDirectory(),
      '--yes',
    ]),
  );
  const api = cloudflare.workerNames().find((name) => name.endsWith('-api'))!;
  return {
    registry,
    run,
    clientId: () => cloudflare.variable(api, 'GITHUB_CLIENT_ID'),
    status: async () => {
      const { rows } = await postgres.database!.query<{ status: string }>(
        "SELECT lifecycle_manifest ->> 'status' AS status FROM __void_platform_installation",
      );
      return rows[0].status;
    },
    /** Runs the command and stops it at that moment. */
    async stop(
      how: 'fails' | 'is killed',
      moment: StopMoment,
      command: string,
      credentials: Record<string, string>,
    ) {
      const resume = stopCommand(how, moment, cloudflare);
      await expect(run(command, credentials)).rejects.toThrow();
      expect(resume()).toBe(true);
    },
  };
}

function githubApp(name: string): Record<string, string> {
  return {
    VOID_PLATFORM_GITHUB_CLIENT_ID: `${name}-client-id`,
    VOID_PLATFORM_GITHUB_CLIENT_SECRET: `${name}-client-secret`,
  };
}

it.each([
  { how: 'fails', next: 'repair' },
  { how: 'fails', next: 'the same command' },
  { how: 'is killed', next: 'repair' },
  { how: 'is killed', next: 'the same command' },
] as const)(
  'deploys new credentials with $next when a command $how while it saves their last deploy',
  async ({ how, next }) => {
    const { run, stop, clientId, status } = await installTestPlatform();
    expect(clientId()).toBe('client-id');

    await stop(how, 'at its last deploy', 'upgrade', githubApp('new'));

    await (next === 'repair' ? run('repair') : run('upgrade', githubApp('new')));
    expect(clientId()).toBe('new-client-id');
    expect(await status()).toBe('installed');
  },
  120_000,
);

it.each([
  { how: 'fails', command: 'upgrade' },
  { how: 'fails', command: 'repair' },
  { how: 'is killed', command: 'upgrade' },
  { how: 'is killed', command: 'repair' },
] as const)(
  'deploys the second new credentials with repair when their $command $how before it deploys the Workers',
  async ({ how, command }) => {
    const { run, stop, clientId, status } = await installTestPlatform();
    await run('repair', githubApp('first'));
    expect(clientId()).toBe('first-client-id');

    await stop(how, 'before it deploys the Workers', command, githubApp('second'));
    expect(clientId()).toBe('first-client-id');

    await run('repair');
    expect(clientId()).toBe('second-client-id');
    expect(await status()).toBe('installed');
  },
  120_000,
);

it.each(['repair', 'upgrade'])(
  'deploys new credentials with %s when an older CLI saved the number of their last deploy only in the record',
  async (next) => {
    const { registry, run, stop, clientId, status } = await installTestPlatform();
    await stop('is killed', 'at its last deploy', 'upgrade', githubApp('new'));
    // The older CLI kept the number of the first deploy in the encrypted file until the record had
    // the next one.
    const [installation] = listInstallationManifests(registry);
    const pending = readPendingInstallationSecrets(installation, registry)!;
    const update = JSON.parse(pending.workerSecretUpdatesJson);
    writePendingInstallationSecrets(
      installation,
      {
        ...pending,
        workerSecretUpdatesJson: JSON.stringify({
          ...update,
          generation: update.baselineGeneration + 1,
        }),
      },
      registry,
    );

    await run(next);
    expect(clientId()).toBe('new-client-id');
    expect(await status()).toBe('installed');
  },
  120_000,
);

it.each(['deployed', 'started to deploy'])(
  'keeps the credentials that another computer %s after a command stopped here',
  async (progress) => {
    const { registry, run, stop, clientId } = await installTestPlatform();
    await run('repair', githubApp('first'));
    const otherRegistry = temporaryDirectory();
    cpSync(registry, otherRegistry, { recursive: true });
    await stop('is killed', 'before it deploys the Workers', 'upgrade', githubApp('second'));

    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', otherRegistry);
    const everyCredential = { ...EVERY_CREDENTIAL, ...githubApp('third') };
    if (progress === 'deployed') {
      await run('repair', everyCredential);
    } else {
      await stop('is killed', 'at its last deploy', 'repair', everyCredential);
    }

    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', registry);
    if (progress === 'deployed') {
      await run('repair');
    } else {
      await expect(run('repair')).rejects.toThrow('owned by another encrypted recovery checkpoint');
    }
    expect(clientId()).toBe('third-client-id');
  },
  120_000,
);
