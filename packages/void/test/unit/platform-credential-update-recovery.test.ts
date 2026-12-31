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

/**
 * Stops the command when it saves the record that starts the last deploy of its new credentials, the
 * one that lets traffic in. Returns whether that happened.
 */
function stopAtLastDeploy(
  how: 'fails' | 'is killed',
  registry: string,
  { fetch }: ReturnType<typeof createFakeCloudflareAccount>,
) {
  const atStop = temporaryDirectory();
  let deploy = 0;
  let stopped = false;
  let dead = false;
  postgres.intercept = async (values, run) => {
    if (dead) {
      throw new Error('The process is gone.');
    }
    const [saved] = values ?? [];
    if (stopped || typeof saved !== 'string' || !saved.includes('worker-secret-updates:')) {
      return run();
    }
    const { operation, steps } = JSON.parse(saved) as PlatformInstallationManifest;
    const latest = Math.max(
      ...steps
        .flatMap(({ key }) => /^worker-secret-updates:(\d+):/.exec(key)?.slice(1) ?? [])
        .map(Number),
    );
    const startsAnother = deploy > 0 && latest > deploy;
    deploy = latest;
    if (operation?.phase !== 'enabling' || !startsAnother) {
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

it.each([
  { how: 'fails', next: 'repair' },
  { how: 'fails', next: 'the same command' },
  { how: 'is killed', next: 'repair' },
  { how: 'is killed', next: 'the same command' },
] as const)(
  'deploys new credentials with $next when a command $how while it saves their last deploy',
  async ({ how, next }) => {
    postgres.database = await createTestPostgres();
    const cloudflare = createFakeCloudflareAccount();
    vi.stubGlobal('fetch', cloudflare.fetch);
    const secret = randomBytes(32).toString('base64');
    const registry = temporaryDirectory();
    const setCredentials = (credentials: Record<string, string>) => {
      for (const [name, value] of Object.entries(credentials)) {
        vi.stubEnv(name, value);
      }
    };
    setCredentials({
      VOID_PLATFORM_REGISTRY_DIR: registry,
      VOID_PLATFORM_RECOVERY_KEY: secret,
      CLOUDFLARE_API_TOKEN: 'operator-token',
    });
    const installCredentials = {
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
    // Later commands read what they aren't given from the encrypted file on this computer.
    const noCredentials = Object.fromEntries(
      Object.keys(installCredentials).map((name) => [name, '']),
    );
    setCredentials(installCredentials);
    const run = (...args: Array<string>) =>
      runPlatformLifecycleCommand(
        parsePlatformArgs([...args, '--runtime', getPlatformRuntimeDirectory(), '--yes']),
      );
    await run(
      'install',
      '--name=team',
      '--account=account',
      '--application-domain=apps.example.com',
      '--zone=example.com',
      '--display-name=Team',
      '--control-plane-domain=void.example.com',
    );
    const api = cloudflare.workerNames().find((name) => name.endsWith('-api'))!;
    expect(cloudflare.variable(api, 'GITHUB_CLIENT_ID')).toBe('client-id');

    setCredentials({
      ...noCredentials,
      VOID_PLATFORM_GITHUB_CLIENT_ID: 'new-client-id',
      VOID_PLATFORM_GITHUB_CLIENT_SECRET: 'new-client-secret',
    });
    const resume = stopAtLastDeploy(how, registry, cloudflare);
    await expect(run('upgrade', 'team')).rejects.toThrow();
    expect(resume()).toBe(true);

    if (next === 'repair') {
      setCredentials(noCredentials);
      await run('repair', 'team');
    } else {
      await run('upgrade', 'team');
    }
    expect(cloudflare.variable(api, 'GITHUB_CLIENT_ID')).toBe('new-client-id');
    expect(
      (
        await postgres.database.query<{ status: string }>(
          "SELECT lifecycle_manifest ->> 'status' AS status FROM __void_platform_installation",
        )
      ).rows,
    ).toEqual([{ status: 'installed' }]);
  },
  120_000,
);
