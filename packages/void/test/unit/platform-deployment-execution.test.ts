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
import { verifyPlatformDeploymentExecutionDrain } from '../../src/cli/platform-installer-health.ts';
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

function probe(pendingDeployments = 0, admissionClosed = true) {
  return {
    protocolVersion: 1,
    installationId: 'team-12345678',
    pendingDeployments,
    admissionClosed,
  };
}

it('authenticates a closed, fully drained deployment executor before allowing downgrade', async () => {
  const fetcher = vi.fn(async () => Response.json(probe()));
  await verifyPlatformDeploymentExecutionDrain(
    'https://api.example.com',
    'probe',
    'team-12345678',
    fetcher,
  );
  expect(fetcher).toHaveBeenCalledWith(
    'https://api.example.com/__void/platform/deployment-execution',
    expect.objectContaining({
      headers: expect.objectContaining({ 'X-Void-Platform-Probe': 'probe' }),
      redirect: 'manual',
    }),
  );
});

it.each([
  probe(1),
  probe(0, false),
  { ...probe(), installationId: 'other-12345678' },
  { ...probe(), pendingDeployments: -1 },
  { ...probe(), pendingDeployments: '0' },
  null,
])('rejects an unfinished, unfenced, or invalid executor drain document: %j', async (status) => {
  await expect(
    verifyPlatformDeploymentExecutionDrain(
      'https://api.example.com',
      'probe',
      'team-12345678',
      async () => Response.json(status),
      { waitMs: 0 },
    ),
  ).rejects.toThrow('platform:');
});

it('waits until the running deployments have ended', async () => {
  const pending = [2, 1, 0];
  const onProgress = vi.fn();
  await verifyPlatformDeploymentExecutionDrain(
    'https://api.example.com',
    'probe',
    'team-12345678',
    async () => Response.json(probe(pending.shift())),
    { pollMs: 1, onProgress },
  );
  expect(pending).toEqual([]);
  expect(onProgress.mock.calls.flat()).toEqual([
    "Waiting for 2 deployments to end. New ones can't start until then",
    "Waiting for 1 deployment to end. New ones can't start until then",
  ]);
});

it('keeps waiting after failed requests, and says why it asks again', async () => {
  const answers = [
    () => Response.json(probe(1)),
    () => new Response('', { status: 502 }),
    () => {
      throw new Error('connection reset');
    },
    () => Response.json(probe(0)),
  ];
  const onProgress = vi.fn();
  await verifyPlatformDeploymentExecutionDrain(
    'https://api.example.com',
    'probe',
    'team-12345678',
    async () => answers.shift()!(),
    { pollMs: 1, onProgress },
  );
  expect(answers).toEqual([]);
  expect(onProgress.mock.calls.flat()).toEqual([
    "Waiting for 1 deployment to end. New ones can't start until then",
    "Couldn't check the running deployments (HTTP 502). Trying again",
    "Couldn't check the running deployments (connection reset). Trying again",
  ]);
});

it('shows the last failed request when the time is over', async () => {
  let requests = 0;
  await expect(
    verifyPlatformDeploymentExecutionDrain(
      'https://api.example.com',
      'probe',
      'team-12345678',
      async () => new Response('', { status: requests++ === 0 ? 500 : 502 }),
      { waitMs: 50, pollMs: 10 },
    ),
  ).rejects.toThrow('HTTP 502');
  expect(requests).toBeGreaterThan(1);
});

/** Runs the wait of a rollback in its own process, against an API where a deployment never ends. */
const WAIT_IN_PROCESS = `
  import { appendFileSync } from 'node:fs';
  import { createServer } from 'node:http';
  import { createPlatformDeploymentManifest, createPlatformInstallationManifest } from '@void/platform';
  const { drainDeployments } = await import(${JSON.stringify(
    new URL('../../src/cli/platform-install-preparation.ts', import.meta.url).href,
  )});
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
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ protocolVersion: 1, installationId: manifest.id, pendingDeployments: 1, admissionClosed: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  try {
    await drainDeployments({
      state: { manifest, plan: { apiUrl, proxyUrl: apiUrl, deployment: manifest.deployment }, secrets: {} },
      runtime: {},
      authenticationProtocolTransition: false,
      dependencies: { onProgress: (message) => console.log(message) },
      // Slower than the signals of a closed terminal arrive.
      lock: { checkpoint: async ({ status }) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        record(status);
      } },
      check: async () => {},
      now: () => new Date().toISOString(),
    });
  } catch (error) {
    record(error.message);
  }
  server.close();
  server.closeAllConnections();
`;

it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM', 'SIGHUP', 'EPIPE'] as const)(
  'opens admission again when %s stops a rollback that waits',
  async (signal) => {
    const registry = await mkdtemp(join(tmpdir(), 'void-deployment-drain-'));
    directories.push(registry);
    const record = join(registry, 'record.txt');
    const child = spawn(
      process.execPath,
      [
        '--no-warnings',
        '--experimental-transform-types',
        '--input-type=module',
        '--eval',
        WAIT_IN_PROCESS,
      ],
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

it.each([404, 503])(
  'fails closed when the current runtime drain probe is unavailable (%s)',
  async (status) => {
    await expect(
      verifyPlatformDeploymentExecutionDrain(
        'https://api.example.com',
        'probe',
        'team-12345678',
        async () => new Response('', { status }),
        { waitMs: 0 },
      ),
    ).rejects.toThrow('drain probe failed');
  },
);

it.each([1, 0])(
  'fences admission and checks %s pending operations before any provisioning',
  async (pendingDeployments) => {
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
    const checkDrain = vi.fn(async (_url: string, _token: string, id: string) => {
      expect(checkpointStatus).toBe('provisioning');
      expect(provision).not.toHaveBeenCalled();
      await verifyPlatformDeploymentExecutionDrain(
        'https://api.example.com',
        'probe',
        id,
        async () => Response.json({ ...probe(pendingDeployments), installationId: id }),
        { waitMs: 0 },
      );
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
          }),
        verifyDeploymentExecutionDrain: checkDrain,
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
    ).rejects.toThrow(pendingDeployments ? "didn't end in time" : 'provisioning reached');
    expect(checkDrain).toHaveBeenCalledOnce();
    expect(checkpointStatus).toBe(pendingDeployments ? 'installed' : 'failed');
    expect(provision).toHaveBeenCalledTimes(pendingDeployments ? 0 : 1);
  },
);
