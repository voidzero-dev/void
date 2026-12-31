import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createPlatformInstallationManifest } from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { resolvePlatformRuntime } from '@void/platform/installer';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { waitForRunningDeployments } from '../../src/cli/platform-install-preparation.ts';
import type { PlatformOpenDeployment } from '../../src/cli/platform-installer-types.ts';
import {
  installPlatform,
  createPlatformInstallationSecrets,
} from '../../src/cli/platform-installer.ts';
import { createPlatformInstallPlan } from '../../src/cli/platform-plan.ts';
import { writeInstallationManifest } from '../../src/cli/platform-registry.ts';

const directories: Array<string> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map(async (directory) => {
      await rm(directory, { recursive: true, force: true });
    }),
  );
});

const RUNNING: PlatformOpenDeployment = { slug: 'search', state: 'running' };
const QUEUED: PlatformOpenDeployment = { slug: 'docs', state: 'queued' };
const ABANDONED: PlatformOpenDeployment = { slug: 'shop', state: 'abandoned' };

it('leaves abandoned deployments to a target that can end them', async () => {
  const reads = [[RUNNING, RUNNING, ABANDONED], [RUNNING, ABANDONED], [ABANDONED]];
  const onProgress = vi.fn();
  await waitForRunningDeployments(async () => reads.shift()!, {
    targetEndsDeployments: true,
    pollMs: 1,
    onProgress,
  });
  expect(reads).toEqual([]);
  expect(onProgress.mock.calls.flat()).toEqual([
    "Waiting for 2 deployments to end. New ones can't start until then",
    "Waiting for 1 deployment to end. New ones can't start until then",
  ]);
});

it('waits for every deployment before a target that cannot end them', async () => {
  const reads = [[QUEUED, ABANDONED], [ABANDONED], []];
  await waitForRunningDeployments(async () => reads.shift()!, {
    targetEndsDeployments: false,
    queuedStartMs: 0,
    pollMs: 1,
  });
  expect(reads).toEqual([]);
});

it.each([
  {
    targetEndsDeployments: true,
    projects: '  search',
    advice: 'Nothing changed. Try again when they have ended.',
  },
  {
    targetEndsDeployments: false,
    projects: '  search\n  shop',
    advice:
      "Nothing changed. The chosen runtime can't end them, so the installed version has to. Run `void platform repair` in case it's broken, and try again when they have ended. Or choose a later runtime.",
  },
])('names the projects when the wait runs out: $projects', async (expected) => {
  await expect(
    waitForRunningDeployments(async () => [RUNNING, RUNNING, ABANDONED], {
      targetEndsDeployments: expected.targetEndsDeployments,
      waitMs: 20,
      pollMs: 5,
    }),
  ).rejects.toThrow(
    `platform: Deployments of these projects didn't end in time:\n${expected.projects}\n${expected.advice}`,
  );
});

/** Runs the wait of a rollback in its own process, where a deployment never ends. */
const WAIT_IN_PROCESS = `
  import { appendFileSync } from 'node:fs';
  import { createPlatformDeploymentManifest, createPlatformInstallationManifest } from '@void/platform';
  import { runnerImport } from 'vite';
  // Node.js can't load every TypeScript file of the CLI, and 26.15 has no flag for it any more.
  const { module: { drainDeployments } } = await runnerImport(${JSON.stringify(
    fileURLToPath(new URL('../../src/cli/platform-install-preparation.ts', import.meta.url)),
  )}, { configFile: false, logLevel: 'error' });
  const record = (line) => appendFileSync(process.env.RECORD, line + '\\n');
  const manifest = {
    ...createPlatformInstallationManifest({
      account: { id: 'account', name: 'Account' },
      createdAt: '2026-10-05T00:00:00.000Z',
      deployment: createPlatformDeploymentManifest({
        application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
        displayName: 'Example',
        installationSlug: 'example',
      }),
      id: 'team-12345678',
      ownershipNonce: '0123456789abcdef0123456789abcdef',
      platformVersion: '2.0.0',
    }),
    status: 'installed',
  };
  try {
    await drainDeployments({
      state: { manifest },
      dependencies: { onProgress: (message) => console.log(message) },
      // Slower than the signals of a closed terminal arrive.
      lock: {
        checkpoint: async ({ status }) => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          record(status);
        },
        readOpenDeployments: async () => [{ slug: 'search', state: 'running' }],
      },
      targetEndsDeployments: true,
      check: async () => {},
      now: () => new Date().toISOString(),
    });
  } catch (error) {
    record(error.message);
  }
`;

it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM', 'SIGHUP', 'EPIPE'] as const)(
  'opens admission again when %s stops a rollback that waits',
  async (signal) => {
    const registry = await mkdtemp(join(tmpdir(), 'void-deployment-drain-'));
    directories.push(registry);
    const record = join(registry, 'record.txt');
    const child = spawn(
      process.execPath,
      ['--no-warnings', '--input-type=module', '--eval', WAIT_IN_PROCESS],
      {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env: { ...process.env, RECORD: record, VOID_PLATFORM_REGISTRY_DIR: registry },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    const exited = once(child, 'exit');
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.startsWith('Waiting for 1 deployment')) {
        return;
      }
      if (signal === 'EPIPE') {
        // The next line of progress can't be written.
        child.stdout.destroy();
        return;
      }
      child.kill(signal);
      // A shell sends the signal of a closed terminal on to its jobs.
      if (signal === 'SIGHUP') {
        setTimeout(() => child.kill(signal), 50);
      }
    });
    try {
      await exited;
    } finally {
      child.kill('SIGKILL');
    }
    expect((await readFile(record, 'utf8')).trim().split('\n')).toEqual([
      'provisioning',
      'installed',
      'platform: Stopped. Nothing changed.',
    ]);
  },
  30_000,
);

it('closes admission and waits for running deployments before any provisioning', async () => {
  const openDeployments = [[ABANDONED], []];
  const directory = await mkdtemp(join(tmpdir(), 'void-deployment-drain-'));
  directories.push(directory);
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
  vi.stubEnv('VOID_PLATFORM_RECOVERY_KEY', Buffer.alloc(32, 7).toString('base64'));
  const plan = await createPlatformInstallPlan(
    {
      listAccounts: async () => [{ id: 'account', name: 'Account' }],
      getWorkersSubdomain: async () => 'team',
      hasActiveCertificateForHostname: async () => true,
      getKvValue: async () => null,
      listAiGateways: async () => [],
      findZone: async () => null,
      findZoneForHostname: async () => null,
      listDnsRecords: async () => [],
      getR2Object: async () => null,
      getWorkerPlainTextBindings: async () => ({}),
      listKvNamespaces: async () => [],
      listR2Buckets: async () => [],
      listQueues: async () => [],
      listDispatchNamespaces: async () => [],
      listHyperdriveConfigs: async () => [],
      listWorkerNames: async () => [],
      listWorkerDomains: async () => [],
      listWorkerRoutes: async () => [],
    },
    {
      accountId: 'account',
      displayName: 'Team',
      installationSlug: 'team',
      dedicatedZone: false,
      applicationDomain: 'team.workers.dev',
      controlPlaneDomain: '',
      zoneName: '',
      workersDev: true,
    },
    null,
  );
  const installed = {
    ...createPlatformInstallationManifest({
      account: plan.account,
      deployment: plan.deployment,
      deploymentExecution: 1,
      id: plan.installationId,
      ownershipNonce: '0123456789abcdef0123456789abcdef',
      createdAt: '2026-10-01T00:00:00.000Z',
      platformVersion: '1.0.0',
    }),
    status: 'installed' as const,
  };
  const runtime = resolvePlatformRuntime();
  writeInstallationManifest(installed);
  const secrets = createPlatformInstallationSecrets({
    bootstrapGitHubId: '1',
    bootstrapGitHubLogin: 'test',
    cloudflareApiToken: 'fixture',
    databaseUrl: 'postgres://user:password@db.example.com/void',
    githubClientId: 'fixture',
    githubClientSecret: 'fixture',
    jwtSecret: 'test-only-platform-jwt-secret-material',
    projectSecretKey: Buffer.alloc(32, 5).toString('base64'),
    r2AccessKeyId: 'fixture',
    r2SecretAccessKey: 'fixture',
  });
  let checkpointStatus = '';
  const provision = vi.fn(async () => {
    throw new Error('provisioning reached');
  });
  const readOpenDeployments = vi.fn(async () => {
    expect(checkpointStatus).toBe('provisioning');
    expect(provision).not.toHaveBeenCalled();
    return openDeployments.shift()!;
  });
  await expect(
    installPlatform(plan, secrets, installed, {
      runtime: { ...runtime, manifest: { ...runtime.manifest, deploymentExecution: undefined } },
      claimDatabase: async () => {},
      acquireDatabaseLifecycleLock: async () =>
        Object.assign(async () => {}, {
          checkpoint: async (manifest: PlatformInstallationManifest) => {
            checkpointStatus = manifest.status;
          },
          readOpenDeployments,
        }),
      revalidateBeforeWorkerDeploy: async () => {},
      client: {
        hasWorkerDurableObjectBinding: vi.fn(async () => true),
        apiBaseUrl: 'https://api.cloudflare.com/client/v4',
        createZone: provision,
        createAiGateway: provision,
        createDnsRecord: provision,
        createHyperdrive: provision,
        getHyperdriveConfig: provision,
        disableHyperdriveCaching: provision,
        setHyperdriveOriginConnectionLimit: provision,
        createKvNamespace: provision,
        createQueue: provision,
        createR2Bucket: provision,
        createDispatchNamespace: provision,
        deleteKvBulk: provision,
        deleteKvValue: provision,
        getKvValue: provision,
        getWorkerPlainTextBindings: provision,
        listKvKeys: provision,
        listWorkerDomains: provision,
        listWorkerNames: provision,
        listWorkerRoutes: provision,
        listWorkerServiceRoutes: provision,
        publishWorkerCustomDomainsSafely: provision,
        publishWorkerRoutesSafely: provision,
        putKvBulk: provision,
        putKvValue: async () => {},
        putR2Object: async () => {},
        request: provision,
      },
    }),
  ).rejects.toThrow('provisioning reached');
  expect(readOpenDeployments).toHaveBeenCalledTimes(2);
  expect(checkpointStatus).toBe('failed');
  expect(provision).toHaveBeenCalledOnce();
});
