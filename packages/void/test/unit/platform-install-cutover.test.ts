import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudflareOperation } from '@void/deploy-cloudflare';
import {
  createPlatformDeploymentManifest,
  PLATFORM_DISABLED_KEY,
  PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY,
} from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { resolvePlatformRuntime } from '@void/platform/installer';
import type { PlatformRuntimeManifest } from '@void/platform/installer';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { hyperdriveOriginFromConnectionString } from '../../src/cli/platform-cloudflare.ts';
import {
  readWorkerLiveVersion,
  recordWorkerLiveVersion,
  verifyPlatformWorkerCutoverVersions,
} from '../../src/cli/platform-installer-cutover.ts';
import type {
  PlatformInstallerDependencies,
  PlatformInstallationSecrets,
  PlatformWorkerKey,
} from '../../src/cli/platform-installer-types.ts';
import {
  createPlatformInstallationSecrets,
  installPlatform,
} from '../../src/cli/platform-installer.ts';
import { runInstalledPlatformCommand } from '../../src/cli/platform-management.ts';
import {
  createPlatformInstallPlan,
  revalidatePlatformInstallActions,
} from '../../src/cli/platform-plan.ts';
import {
  listInstallationManifests,
  readInstallationRecoverySecrets,
  readPendingInstallationSecrets,
  writeInstallationManifest,
} from '../../src/cli/platform-registry.ts';
import type { RunWrangler } from '../../src/cli/provision.ts';

// Runs the real Worker deploy, cutover checkpoint, and pre-traffic verification
// against a stateful in-memory Cloudflare account. Only the provider process is
// replaced; the guarded create still goes through the conditional-create proxy.
const wrangler = vi.hoisted(() => ({ run: null as RunWrangler | null }));
vi.mock('../../src/cli/provision.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/provision.ts')>()),
  createDefaultRunWrangler: () => (args: CloudflareOperation, opts: Parameters<RunWrangler>[1]) =>
    wrangler.run!(args, opts),
}));

// `void platform` commands create their own Cloudflare client and database lock.
const command = vi.hoisted(() => ({ client: {}, databaseLock: {} }));
vi.mock('../../src/cli/platform-cloudflare.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/platform-cloudflare.ts')>()),
  PlatformCloudflareClient: class {
    constructor() {
      return command.client;
    }
  },
}));
vi.mock('../../src/cli/platform-installer-database.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/platform-installer-database.ts')>()),
  acquirePlatformDatabaseLifecycleLock: async () => command.databaseLock,
  claimPlatformDatabase: async () => {},
}));
vi.mock('../../src/cli/output.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/output.ts')>()),
  note: () => {},
}));

const TEST_PLATFORM_JWT_SECRET = 'test-only-platform-jwt-secret-material';
const TEST_PLATFORM_PROJECT_SECRET_KEY = Buffer.alloc(32, 5).toString('base64');
const directories: Array<string> = [];
const servers: Array<Server> = [];

beforeEach(async () => {
  process.env.VOID_PLATFORM_RECOVERY_KEY = Buffer.alloc(32, 7).toString('base64');
  const directory = await mkdtemp(join(tmpdir(), 'void-platform-install-cutover-'));
  directories.push(directory);
  process.env.VOID_PLATFORM_REGISTRY_DIR = directory;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  wrangler.run = null;
  delete process.env.VOID_PLATFORM_RECOVERY_KEY;
  delete process.env.VOID_PLATFORM_REGISTRY_DIR;
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  await Promise.all(
    directories.splice(0).map(async (directory) => {
      await rm(directory, { force: true, recursive: true });
    }),
  );
});

type FakeVersion = {
  annotations: Record<string, string>;
  id: string;
  bindsScheduler: boolean;
  declaresScheduler: boolean;
  resources: {
    bindings: Array<
      { name: string; text: string; type: 'plain_text' } | { name: string; type: 'secret_text' }
    >;
    script_runtime?: { migration_tag: string };
  };
};
type FakeDeployment = {
  created_on: string;
  id: string;
  versions: Array<{ percentage: number; version_id: string }>;
};

async function createFakeCloudflare() {
  const upstream = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"success":true,"errors":[],"result":{}}');
    });
  });
  servers.push(upstream);
  await new Promise<void>((resolve) => {
    upstream.listen(0, '127.0.0.1', resolve);
  });
  const apiBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/client/v4`;
  const workers = new Map<
    string,
    { deployments: Array<FakeDeployment>; versions: Map<string, FakeVersion> }
  >();
  const kv = new Map<string, string>();
  const r2 = new Map<string, string>();
  const named = new Map<string, Map<string, string>>();
  const commands: Array<{ args: CloudflareOperation; worker: string | null }> = [];
  const secretUploads: Array<{ secrets: Record<string, string>; worker: string | null }> = [];
  let clock = Date.parse('2026-10-01T00:00:00.000Z');
  let failBlockedCreate: string | null = null;
  let failUpload: string | null = null;
  let failActivation: string | null = null;
  let failCreate: string | null = null;
  let failCommand: ((args: CloudflareOperation, worker: string | null) => boolean) | null = null;
  // Each version's uploaded config, and every upload in order.
  const versionConfigs = new Map<string, Record<string, unknown>>();
  const uploads: Array<{ worker: string; versionId: string }> = [];
  let loseSchedulerActivationResponse = false;
  const schedulerNamespaces = new Set<string>();

  const configOf = async (
    operation: CloudflareOperation,
  ): Promise<Record<string, unknown> | null> => {
    return operation.configPath
      ? (JSON.parse(await readFile(operation.configPath, 'utf8')) as Record<string, unknown>)
      : null;
  };
  const workerOf = async (operation: CloudflareOperation) =>
    ('workerName' in operation ? operation.workerName : undefined) ??
    ((await configOf(operation))?.name as string | undefined) ??
    null;
  const ok = (data?: unknown) => ({ status: 0, stderr: '', stdout: '', data });
  const failed = (stderr: string) => ({ status: 1, stderr, stdout: '' });
  // The secret names a new version carries, as cf uploads them: it keeps the active
  // version's secrets by type unless the config clears `keep_bindings`, in which case only
  // the `secrets.required` names are inherited, and adds the names in the secrets file.
  const versionSecretNames = async (
    name: string,
    operation: CloudflareOperation,
    config: Record<string, unknown>,
  ): Promise<Array<string>> => {
    const entry = workers.get(name);
    const activeId = entry?.deployments[0]?.versions[0]?.version_id;
    const active = (activeId ? entry.versions.get(activeId) : undefined)?.resources.bindings
      .filter((binding) => binding.type === 'secret_text')
      .map((binding) => binding.name);
    const keepBindings = (config.unsafe as { metadata?: { keep_bindings?: Array<string> } })
      ?.metadata?.keep_bindings;
    const inherited =
      keepBindings?.length === 0
        ? ((config.secrets as { required?: Array<string> } | undefined)?.required ?? [])
        : (active ?? []);
    const uploaded =
      'secretsFilePath' in operation && operation.secretsFilePath
        ? Object.keys(JSON.parse(await readFile(operation.secretsFilePath, 'utf8')))
        : [];
    return [...new Set([...inherited, ...uploaded])];
  };
  const storeVersion = async (
    name: string,
    operation: CloudflareOperation,
  ): Promise<FakeVersion> => {
    const config = (await configOf(operation))!;
    const secretNames = await versionSecretNames(name, operation, config);
    const vars = (config.vars ?? {}) as Record<string, string>;
    const migrations = Array.isArray(config.migrations)
      ? (config.migrations as Array<{ tag: string; new_sqlite_classes?: Array<string> }>)
      : [];
    const tag = (migrations.at(-1) as { tag?: string } | undefined)?.tag;
    const version: FakeVersion = {
      bindsScheduler:
        (
          config.durable_objects as { bindings: Array<{ class_name: string }> } | undefined
        )?.bindings.some((b) => b.class_name === 'SecurityScanScheduler') ?? false,
      declaresScheduler:
        migrations.some((migration) =>
          migration.new_sqlite_classes?.includes('SecurityScanScheduler'),
        ) ||
        (tag === undefined && schedulerNamespaces.has(name)),
      annotations: { 'workers/message': 'message' in operation ? (operation.message ?? '') : '' },
      id: randomUUID(),
      resources: {
        bindings: [
          {
            name: 'PLATFORM_OWNERSHIP_MARKER',
            text: vars.PLATFORM_OWNERSHIP_MARKER ?? '',
            type: 'plain_text',
          },
          ...secretNames.map((secret) => ({ name: secret, type: 'secret_text' as const })),
        ],
        ...(tag ? { script_runtime: { migration_tag: tag } } : {}),
      },
    };
    const worker = workers.get(name) ?? { deployments: [], versions: new Map() };
    worker.versions.set(version.id, version);
    workers.set(name, worker);
    versionConfigs.set(version.id, config);
    uploads.push({ worker: name, versionId: version.id });
    return version;
  };
  // What `triggers deploy` sets on a Worker, which a guarded create also sets.
  type FakeQueueConsumer = {
    queue: string;
    max_batch_size?: number;
    max_batch_timeout?: number;
    max_retries?: number;
    retry_delay?: number;
  };
  const triggers = new Map<
    string,
    {
      crons: Array<string>;
      workersDev: boolean;
      previewUrls: boolean;
      consumers: Array<FakeQueueConsumer>;
    }
  >();
  const publishTriggers = async (name: string, operation: CloudflareOperation) => {
    const config = (await configOf(operation))!;
    triggers.set(name, {
      crons: ((config.triggers ?? {}) as { crons?: Array<string> }).crons ?? [],
      workersDev: config.workers_dev === true,
      previewUrls: config.preview_urls === true,
      consumers:
        ((config.queues ?? {}) as { consumers?: Array<FakeQueueConsumer> }).consumers ?? [],
    });
  };
  const activate = (name: string, versionId: string) => {
    const version = workers.get(name)!.versions.get(versionId)!;
    if (version.declaresScheduler) {
      if (!schedulerNamespaces.has(name) && workers.get(name)!.deployments.length > 0) {
        expect([...kv.keys()].some((key) => key.endsWith('/' + PLATFORM_DISABLED_KEY))).toBe(true);
      }
      schedulerNamespaces.add(name);
    } else if (schedulerNamespaces.has(name)) {
      throw new Error('Cannot orphan the scheduler namespace');
    }
    workers.get(name)!.deployments.unshift({
      created_on: new Date((clock += 1000)).toISOString(),
      id: randomUUID(),
      versions: [{ percentage: 100, version_id: versionId }],
    });
  };

  // Cloudflare refuses an upload that binds a Worker that does not exist yet.
  const missingBoundWorker = async (operation: CloudflareOperation) => {
    const config = (await configOf(operation))!;
    const services = (config.services ?? []) as Array<{ service: string }>;
    const tails = (config.tail_consumers ?? []) as Array<{ service: string }>;
    const namespaces = (config.dispatch_namespaces ?? []) as Array<{
      outbound?: { service: string };
    }>;
    return [
      ...services.map((binding) => binding.service),
      ...tails.map((binding) => binding.service),
      ...namespaces.flatMap((binding) => (binding.outbound ? [binding.outbound.service] : [])),
    ].find((name) => !workers.has(name));
  };
  let checkpointWrites = 0;
  let uploadsInFlight = 0;
  let othersInFlight = 0;
  let peakUploads = 0;
  // Like the real process gate: up to two uploads run together, and any other
  // command runs alone. An overlap fails instead of waiting.
  wrangler.run = async (args, opts) => {
    const upload = args.type === 'worker.deploy' || args.type === 'versions.upload';
    if (
      upload ? othersInFlight > 0 || uploadsInFlight >= 2 : uploadsInFlight + othersInFlight > 0
    ) {
      throw new Error(
        `refusing to spawn ${args.type} (${await workerOf(args)}) while ${uploadsInFlight} upload(s) and ${othersInFlight} other command(s) are in flight`,
      );
    }
    if (upload) {
      uploadsInFlight++;
      peakUploads = Math.max(peakUploads, uploadsInFlight);
    } else {
      othersInFlight++;
    }
    try {
      // Long enough for overlapping commands to be observed.
      await new Promise((resolve) => {
        setTimeout(resolve, upload ? 5 : 2);
      });
      return await runProvider(args, opts);
    } finally {
      if (upload) {
        uploadsInFlight--;
      } else {
        othersInFlight--;
      }
    }
  };
  const runProvider: RunWrangler = async (args, opts) => {
    const worker = await workerOf(args);
    commands.push({ args, worker });
    if (failCommand?.(args, worker)) {
      return failed('Cloudflare stopped responding');
    }
    if (args.type === 'worker.deploy' || args.type === 'versions.upload') {
      const missing = await missingBoundWorker(args);
      if (missing) {
        return failed(`binding references missing Worker ${missing}`);
      }
    }
    if ('secretsFilePath' in args && args.secretsFilePath) {
      secretUploads.push({
        secrets: JSON.parse(await readFile(args.secretsFilePath, 'utf8')),
        worker,
      });
    }
    if (args.type === 'worker.deploy') {
      // The installer deploys only Workers it creates, and never touches one that exists.
      if (args.createOnly !== true) {
        return failed(`worker.deploy of ${worker} may change an existing Worker`);
      }
      if (failBlockedCreate === worker) {
        failBlockedCreate = null;
        return {
          ...failed(
            `Worker ${worker} was created concurrently (HTTP 409); no existing Worker was changed. Re-run to inspect the collision.`,
          ),
          failure: 'worker-exists' as const,
        };
      }
      const version = await storeVersion(worker!, args);
      activate(worker!, version.id);
      await publishTriggers(worker!, args);
      return ok({ versionId: version.id });
    }
    if (args.type === 'versions.upload') {
      if (failUpload === worker) {
        failUpload = null;
        return failed('upload failed');
      }
      const version = await storeVersion(worker!, args);
      if (version.bindsScheduler && !schedulerNamespaces.has(worker!)) {
        return failed(
          'Durable Object binding SECURITY_SCAN_SCHEDULER references an unprovisioned class',
        );
      }
      return ok({ versionId: version.id });
    }
    if (args.type === 'versions.deploy') {
      if (failActivation === worker) {
        failActivation = null;
        return failed('activation failed');
      }
      expect(args.versions).toHaveLength(1);
      expect(args.versions[0].percentage).toBe(100);
      activate(worker!, args.versions[0].versionId);
      if (loseSchedulerActivationResponse && schedulerNamespaces.has(worker!)) {
        loseSchedulerActivationResponse = false;
        return failed('lost activation response');
      }
      return ok();
    }
    if (args.type === 'deployments.list') {
      const entry = workers.get(worker!);
      return entry ? ok(entry.deployments) : failed('Worker not found');
    }
    if (args.type === 'deployments.status') {
      const latest = workers.get(worker!)?.deployments[0];
      return latest ? ok({ versions: latest.versions }) : failed('not found');
    }
    if (args.type === 'versions.view') {
      const version = workers.get(worker!)?.versions.get(args.versionId);
      return version ? ok(version) : failed('version not found');
    }
    if (args.type === 'triggers.deploy') {
      await publishTriggers(worker!, args);
      return ok();
    }
    throw new Error(`Unexpected Cloudflare operation: ${args.type}`);
  };

  // The reads that prove a Worker's live triggers already match.
  const triggerRead = (path: string): unknown => {
    if (/^\/accounts\/account\/workflows\?page=\d+&per_page=100$/.test(path)) {
      return [];
    }
    const worker = /^\/accounts\/account\/workers\/workers\/([^/]+)$/.exec(path);
    const schedules = /^\/accounts\/account\/workers\/scripts\/([^/]+)\/schedules$/.exec(path);
    const consumer = /^\/accounts\/account\/queues\/q-([^/]+)\/consumers\/c-([^/]+)$/.exec(path);
    if (worker) {
      const name = decodeURIComponent(worker[1]);
      const state = triggers.get(name);
      return state
        ? {
            name,
            subdomain: { enabled: state.workersDev, previews_enabled: state.previewUrls },
            references: {
              queues: state.consumers.map((entry) => ({
                queue_id: `q-${entry.queue}`,
                queue_consumer_id: `c-${name}`,
                queue_name: entry.queue,
              })),
            },
          }
        : undefined;
    }
    if (schedules) {
      const state = triggers.get(decodeURIComponent(schedules[1]));
      return state ? { schedules: state.crons.map((cron) => ({ cron })) } : undefined;
    }
    if (consumer) {
      const name = decodeURIComponent(consumer[2]);
      const entry = triggers
        .get(name)
        ?.consumers.find((candidate) => candidate.queue === decodeURIComponent(consumer[1]));
      return entry
        ? {
            type: 'worker',
            script_name: name,
            queue_name: entry.queue,
            settings: {
              batch_size: entry.max_batch_size ?? 10,
              max_wait_time_ms: (entry.max_batch_timeout ?? 5) * 1000,
              max_retries: entry.max_retries ?? 3,
              retry_delay: entry.retry_delay ?? 0,
            },
          }
        : undefined;
    }
    return undefined;
  };

  const create =
    (kind: string) =>
    async (_account: string, name: string, ..._rest: Array<unknown>) => {
      if (failCreate === kind) {
        failCreate = null;
        throw new Error(`${kind} create failed`);
      }
      const resources = named.get(kind) ?? new Map<string, string>();
      named.set(kind, resources);
      // AI Gateways are addressed by name.
      const id =
        resources.get(name) ?? (kind === 'ai-gateway' ? name : `${kind}-${resources.size}`);
      resources.set(name, id);
      return {
        id,
        name,
        ...(kind === 'r2' ? { fingerprint: '2026-10-01T00:00:00.000Z' } : {}),
      };
    };
  const list = (kind: string, name?: string) =>
    [...(named.get(kind) ?? new Map<string, string>())].flatMap(([entry, id]) =>
      name === undefined || entry === name
        ? [
            {
              id,
              name: entry,
              ...(kind === 'r2' ? { fingerprint: '2026-10-01T00:00:00.000Z' } : {}),
            },
          ]
        : [],
    );
  const plainTextBindings = async (_account: string, name: string) => {
    const entry = workers.get(name);
    const active = entry?.deployments[0]?.versions[0]?.version_id;
    const version = active ? entry.versions.get(active) : undefined;
    return Object.fromEntries(
      (version?.resources.bindings ?? [])
        .flatMap((binding) => (binding.type === 'plain_text' ? [binding] : []))
        .map((binding) => [binding.name, binding.text]),
    );
  };

  const client = {
    apiBaseUrl,
    getKvValue: async (_account: string, namespace: string, key: string) =>
      kv.get(`${namespace}/${key}`) ?? null,
    createAiGateway: create('ai-gateway'),
    createDispatchNamespace: create('dispatch'),
    createDnsRecord: async (): Promise<never> => {
      throw new Error('No DNS expected');
    },
    createHyperdrive: create('hyperdrive'),
    createKvNamespace: create('kv'),
    createQueue: create('queue'),
    createR2Bucket: create('r2'),
    createZone: async (): Promise<never> => {
      throw new Error('No zone expected');
    },
    deleteKvBulk: async (_account: string, namespace: string, keys: ReadonlyArray<string>) => {
      for (const key of keys) {
        kv.delete(`${namespace}/${key}`);
      }
    },
    deleteKvValue: async (_account: string, namespace: string, key: string) => {
      kv.delete(`${namespace}/${key}`);
    },
    disableHyperdriveCaching: async () => {},
    setHyperdriveOriginConnectionLimit: async () => {},
    getHyperdriveConfig: async (_account: string, id: string) => ({
      cachingDisabled: true,
      id,
      name: list('hyperdrive').find((entry) => entry.id === id)!.name,
      origin: hyperdriveOriginFromConnectionString(DATABASE_URL),
    }),
    hasWorkerDurableObjectBinding: async (_account: string, name: string, _className: string) => {
      const worker = workers.get(name)!;
      return worker.versions.get(worker.deployments[0].versions[0].version_id)!.bindsScheduler;
    },
    getWorkerPlainTextBindings: plainTextBindings,
    listKvKeys: async (_account: string, namespace: string, prefix: string) =>
      [...kv.keys()].flatMap((key) =>
        key.startsWith(`${namespace}/${prefix}`) ? [{ name: key.slice(namespace.length + 1) }] : [],
      ),
    listWorkerDomains: async () => [],
    listWorkerNames: async () => [...workers.keys()],
    listWorkerRoutes: async () => [],
    listWorkerServiceRoutes: async () => [],
    publishWorkerCustomDomainsSafely: async () => {},
    publishWorkerRoutesSafely: async () => {},
    putKvBulk: async (
      _account: string,
      namespace: string,
      entries: ReadonlyArray<{ key: string; value: string }>,
    ) => {
      for (const entry of entries) {
        kv.set(`${namespace}/${entry.key}`, entry.value);
      }
    },
    putKvValue: async (_account: string, namespace: string, key: string, value: string) => {
      if (key === PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY) {
        checkpointWrites++;
      }
      kv.set(`${namespace}/${key}`, value);
    },
    putR2Object: async (_account: string, bucket: string, key: string, value: string) => {
      r2.set(`${bucket}/${key}`, value);
    },
    // The Workers API reads the installer sends through its own client.
    request: async <T>(path: string): Promise<T> => {
      const live = triggerRead(path);
      if (live !== undefined) {
        return live as T;
      }
      const match =
        /^\/accounts\/account\/workers\/scripts\/([^/]+)\/(deployments|versions\/(.+))$/.exec(path);
      const entry = match ? workers.get(decodeURIComponent(match[1])) : undefined;
      if (entry && match![2] === 'deployments') {
        return { deployments: entry.deployments } as T;
      }
      const version = entry && match![3] ? entry.versions.get(decodeURIComponent(match![3])) : null;
      if (version) {
        return version as T;
      }
      throw new Error(`No Cloudflare API read expected: ${path}`);
    },
  };
  const planningClient = {
    findZone: async (): Promise<never> => {
      throw new Error('No zone expected');
    },
    findZoneForHostname: async () => null,
    getKvValue: async (_account: string, namespace: string, key: string) =>
      kv.get(`${namespace}/${key}`) ?? null,
    getR2Object: async (_account: string, bucket: string, key: string) =>
      r2.get(`${bucket}/${key}`) ?? null,
    getWorkerPlainTextBindings: plainTextBindings,
    getWorkersSubdomain: async () => 'workers-subdomain',
    hasActiveCertificateForHostname: async () => true,
    listAccounts: async () => [{ id: 'account', name: 'Account' }],
    listAiGateways: async () => list('ai-gateway'),
    listDispatchNamespaces: async () => list('dispatch'),
    listDnsRecords: async () => [],
    listHyperdriveConfigs: async () => list('hyperdrive'),
    listKvNamespaces: async (_account: string, title?: string) => list('kv', title),
    listQueues: async (_account: string, name: string) => list('queue', name),
    listR2Buckets: async () => list('r2'),
    listWorkerDomains: async () => [],
    listWorkerNames: async () => [...workers.keys()],
    listWorkerRoutes: async () => [],
  };
  // Count every API call the installer makes, including its plan checks.
  const apiCalls = new Map<string, number>();
  for (const counted of [client, planningClient] as Array<Record<string, unknown>>) {
    for (const [name, value] of Object.entries(counted)) {
      if (typeof value === 'function') {
        counted[name] = (...args: Array<unknown>) => {
          apiCalls.set(name, (apiCalls.get(name) ?? 0) + 1);
          return (value as (...values: Array<unknown>) => unknown)(...args);
        };
      }
    }
  }
  return {
    apiCalls,
    client,
    commands,
    peakUploads: () => peakUploads,
    checkpointWrites: () => checkpointWrites,
    loseSchedulerActivationResponse: () => {
      loseSchedulerActivationResponse = true;
    },
    failBlockedCreate: (worker: string) => {
      failBlockedCreate = worker;
    },
    failUpload: (worker: string) => {
      failUpload = worker;
    },
    failCreate: (kind: string) => {
      failCreate = kind;
    },
    failActivation: (worker: string) => {
      failActivation = worker;
    },
    /** Fails every command that matches, until it is replaced. */
    failCommands: (matches: typeof failCommand) => {
      failCommand = matches;
    },
    deleteWorker: (name: string) => {
      workers.delete(name);
      triggers.delete(name);
    },
    forgetVersion: (name: string, versionId: string) => {
      workers.get(name)!.versions.delete(versionId);
    },
    uploads,
    versionConfig: (versionId: string) => versionConfigs.get(versionId)!,
    activeVersion: (name: string) => workers.get(name)!.deployments[0].versions[0].version_id,
    created: (kind: string) => [...(named.get(kind)?.keys() ?? [])],
    liveCrons: (name: string) => triggers.get(name)?.crons,
    clearLiveCrons: (name: string) => {
      triggers.get(name)!.crons = [];
    },
    kv,
    planningClient,
    secretUploads,
    replaceActiveVersion: (name: string) => {
      const worker = workers.get(name)!;
      const active = worker.versions.get(worker.deployments[0].versions[0].version_id)!;
      const replacement = { ...structuredClone(active), id: randomUUID() };
      worker.versions.set(replacement.id, replacement);
      activate(name, replacement.id);
    },
    restorePreviousVersion: (name: string) => {
      activate(name, workers.get(name)!.deployments[1].versions[0].version_id);
    },
  };
}

const DATABASE_URL = 'postgres://user:password@db.example.com/testing';

function installationSecrets(sharedEmail = false) {
  return createPlatformInstallationSecrets({
    bootstrapGitHubId: '583231',
    bootstrapGitHubLogin: 'octocat',
    cloudflareApiToken: 'test-token',
    databaseUrl: DATABASE_URL,
    emailEnabled: sharedEmail,
    githubClientId: 'id',
    githubClientSecret: 'secret',
    jwtSecret: TEST_PLATFORM_JWT_SECRET,
    projectSecretKey: TEST_PLATFORM_PROJECT_SECRET_KEY,
    r2AccessKeyId: 'id',
    r2SecretAccessKey: 'secret',
  });
}

function planInstallation(
  cloud: Awaited<ReturnType<typeof createFakeCloudflare>>,
  existing: PlatformInstallationManifest | null,
  sharedEmail = false,
  options?: Parameters<typeof createPlatformInstallPlan>[3],
) {
  return createPlatformInstallPlan(
    cloud.planningClient,
    {
      accountId: 'account',
      applicationDomain: '',
      controlPlaneDomain: '',
      dedicatedZone: false,
      displayName: 'Testing',
      ...(sharedEmail
        ? { emailSenderDomain: 'mail.example.com', emailSharedZoneId: 'email-zone' }
        : {}),
      installationSlug: 'testing',
      workersDev: true,
      zoneName: '',
    },
    existing,
    options,
  );
}

async function runInstall(
  cloud: Awaited<ReturnType<typeof createFakeCloudflare>>,
  existing: PlatformInstallationManifest | null,
  options: {
    runtime?: PlatformInstallerDependencies['runtime'];
    sharedEmail?: boolean;
    bootstrapEmail?: PlatformInstallerDependencies['bootstrapEmail'];
    secrets?: PlatformInstallationSecrets;
    verifyHealth?: PlatformInstallerDependencies['verifyHealth'];
    repairMissing?: boolean;
    operation?: PlatformInstallerDependencies['operation'];
  } = {},
) {
  const plan = await planInstallation(
    cloud,
    existing,
    options.sharedEmail,
    options.repairMissing ? { repairMissing: true } : undefined,
  );
  return installPlatform(
    plan,
    options.secrets ?? installationSecrets(options.sharedEmail),
    existing,
    {
      acquireDatabaseLifecycleLock: async () =>
        Object.assign(async () => {}, {
          prepareSandboxDrain: async () => ({
            admissionProtocol: 3 as const,
            generation: 'generation-1',
            state: 'complete' as const,
          }),
        }),
      claimDatabase: async () => {},
      client: cloud.client,
      runtime: options.runtime,
      prepareDatabase: async () => ({
        appliedMigrations: 0,
        previousSchemaDigest: '',
        schemaDigest: '',
      }),
      // What the CLI passes to recover Workers a failed run left behind.
      replanWorkers: async (manifest) =>
        (
          await planInstallation(cloud, manifest, options.sharedEmail, {
            authoritativeProvisionIntents: true,
            repairMissing: true,
          })
        ).actions.filter((action) => action.kind === 'worker'),
      // What `void platform repair` passes.
      revalidateBeforeWorkerDeploy: (manifest, actions) =>
        revalidatePlatformInstallActions(
          cloud.planningClient,
          plan,
          manifest,
          actions,
          options.repairMissing ? { repairMissing: true } : undefined,
        ),
      verifyHealth: options.verifyHealth ?? (async () => {}),
      operation: options.operation,
      ...(options.bootstrapEmail ? { bootstrapEmail: options.bootstrapEmail } : {}),
    },
  );
}

function currentManifest(): PlatformInstallationManifest {
  return listInstallationManifests(process.env.VOID_PLATFORM_REGISTRY_DIR)[0];
}

function workerStepKeys(manifest: PlatformInstallationManifest) {
  return manifest.steps.map((step) => step.key).filter((key) => key.startsWith('worker-'));
}

const WORKER_KEYS = ['api', 'proxy', 'emailGateway', 'tail', 'dispatch'];

function rotateSecrets(manifest: PlatformInstallationManifest) {
  return createPlatformInstallationSecrets({
    ...installationSecrets(),
    checkpoint: readInstallationRecoverySecrets(manifest),
    cloudflareApiToken: 'rotated-runtime-token',
    existingInstallation: true,
    updateExistingWorkers: true,
  });
}

function resumeSecrets(manifest: PlatformInstallationManifest) {
  return createPlatformInstallationSecrets({
    ...installationSecrets(),
    checkpoint: readInstallationRecoverySecrets(manifest),
    cloudflareApiToken: '',
    githubClientId: '',
    githubClientSecret: '',
    r2AccessKeyId: '',
    r2SecretAccessKey: '',
    existingInstallation: true,
    updateExistingWorkers: true,
  });
}

async function installBeforeSecurityAudits(
  cloud: Awaited<ReturnType<typeof createFakeCloudflare>>,
) {
  const runtime = resolvePlatformRuntime();
  return runInstall(cloud, null, {
    runtime: {
      ...runtime,
      manifestSha256: '0'.repeat(64),
      manifest: { ...runtime.manifest, platformVersion: '1.10.0', securityAudits: undefined },
    },
  });
}

it.each(['activation', 'next worker'] as const)(
  'resumes a 1.10.0 scheduler migration interrupted at %s',
  async (interruption) => {
    const cloud = await createFakeCloudflare();
    const { manifest } = await installBeforeSecurityAudits(cloud);
    const { apiWorker, proxyWorker } = manifest.deployment.resources;
    if (interruption === 'activation') {
      cloud.loseSchedulerActivationResponse();
    } else {
      cloud.failUpload(proxyWorker);
    }
    await expect(
      runInstall(
        cloud,
        manifest,
        interruption === 'activation' ? { secrets: rotateSecrets(manifest) } : {},
      ),
    ).rejects.toThrow(interruption === 'activation' ? 'lost activation response' : 'upload failed');
    const failed = currentManifest();
    const gate =
      failed.resources.find((resource) => resource.key === 'routing-kv')!.id +
      '/' +
      PLATFORM_DISABLED_KEY;
    expect(cloud.kv.has(gate)).toBe(true);
    if (interruption === 'activation') {
      expect(
        cloud.commands.some(
          ({ args }) =>
            args.type === 'versions.deploy' &&
            args.message?.startsWith('Void platform restoration'),
        ),
      ).toBe(false);
      cloud.secretUploads.length = 0;
    }
    const completed = await runInstall(
      cloud,
      failed,
      interruption === 'activation' ? { secrets: resumeSecrets(failed) } : {},
    );
    expect(completed.manifest.status).toBe('installed');
    expect(cloud.kv.has(gate)).toBe(false);
    expect(
      await cloud.client.hasWorkerDurableObjectBinding(
        'account',
        apiWorker,
        'SecurityScanScheduler',
      ),
    ).toBe(true);
    if (interruption === 'activation') {
      expect(cloud.secretUploads).toContainEqual(
        expect.objectContaining({
          worker: proxyWorker,
          secrets: expect.objectContaining({ CF_API_TOKEN: 'rotated-runtime-token' }),
        }),
      );
    }
    const migrations = (m: PlatformInstallationManifest) =>
      m.steps.filter((step) => step.key.startsWith('worker-scheduler-migration:'));
    expect(migrations(completed.manifest).length).toBeGreaterThan(0);
    const repeated = await runInstall(cloud, completed.manifest);
    expect(migrations(repeated.manifest)).toEqual(migrations(completed.manifest));
  },
);

it('finishes binding the scheduler while a disabled platform stays disabled', async () => {
  const cloud = await createFakeCloudflare();
  const { manifest } = await installBeforeSecurityAudits(cloud);
  const { manifest: upgraded } = await runInstall(cloud, {
    ...manifest,
    desiredState: 'disabled',
    status: 'disabled',
  });
  expect(upgraded.status).toBe('disabled');
  expect(
    cloud.kv.has(
      upgraded.resources.find((resource) => resource.key === 'routing-kv')!.id +
        '/' +
        PLATFORM_DISABLED_KEY,
    ),
  ).toBe(true);
  expect(
    await cloud.client.hasWorkerDurableObjectBinding(
      'account',
      upgraded.deployment.resources.apiWorker,
      'SecurityScanScheduler',
    ),
  ).toBe(true);
});

it('rolls forward a partially restored credential update without restoring old secret versions', async () => {
  const cloud = await createFakeCloudflare();
  const installed = await runInstall(cloud, null);
  const existing = {
    ...installed.manifest,
    deployment: createPlatformDeploymentManifest({
      ...installed.manifest.deployment,
      authentication: { ...installed.manifest.deployment.authentication, configurable: true },
    }),
  };
  const start = cloud.commands.length;
  await expect(
    runInstall(cloud, existing, {
      secrets: rotateSecrets(existing),
      verifyHealth: async () => {
        throw new Error('network unavailable');
      },
    }),
  ).rejects.toThrow('network unavailable');
  const failed = currentManifest();
  const routing = failed.resources.find((resource) => resource.key === 'routing-kv')!;
  expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(true);
  expect(
    cloud.commands
      .slice(start)
      .filter(
        ({ args }) =>
          args.type === 'versions.deploy' && args.message?.startsWith('Void platform restoration'),
      ),
  ).toEqual([]);

  // Older installers restored these Workers before Cloudflare rejected the
  // API/proxy rollback because CF_API_TOKEN and R2 credentials had changed.
  for (const name of [
    failed.deployment.resources.emailGatewayWorker,
    failed.deployment.resources.tailWorker,
    failed.deployment.resources.dispatchWorker,
  ]) {
    cloud.restorePreviousVersion(name);
  }
  const resumeStart = cloud.commands.length;
  let healthChecks = 0;
  const result = await runInstall(cloud, failed, {
    secrets: rotateSecrets(failed),
    verifyHealth: async () => {
      if (healthChecks++ === 0) {
        expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(true);
      }
    },
  });
  expect(result.manifest.status).toBe('installed');
  expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(false);
  expect(
    cloud.commands
      .slice(resumeStart)
      .filter(
        ({ args }) =>
          args.type === 'versions.deploy' && args.message?.startsWith('Void platform restoration'),
      ),
  ).toEqual([]);
  expect(readInstallationRecoverySecrets(result.manifest)?.workerSecretUpdatesJson).toBeUndefined();
});

it('refuses a concurrent version replacement while recovering a credential update', async () => {
  const cloud = await createFakeCloudflare();
  const installed = await runInstall(cloud, null);
  const existing = {
    ...installed.manifest,
    deployment: createPlatformDeploymentManifest({
      ...installed.manifest.deployment,
      authentication: { ...installed.manifest.deployment.authentication, configurable: true },
    }),
  };
  await expect(
    runInstall(cloud, existing, {
      secrets: rotateSecrets(existing),
      verifyHealth: async () => {
        throw new Error('network unavailable');
      },
    }),
  ).rejects.toThrow('network unavailable');
  const failed = currentManifest();
  cloud.replaceActiveVersion(failed.deployment.resources.apiWorker);
  const start = cloud.commands.length;
  await expect(runInstall(cloud, failed, { secrets: rotateSecrets(failed) })).rejects.toThrow(
    'changed concurrently during the retained cutover',
  );
  expect(
    cloud.commands
      .slice(start)
      .filter(({ args }) =>
        ['versions.deploy', 'versions.upload', 'worker.deploy'].includes(args.type),
      ),
  ).toEqual([]);
});

it('resumes from encrypted credentials after the prior generation commits but before staging', async () => {
  const cloud = await createFakeCloudflare();
  const installed = await runInstall(cloud, null);
  const existing = {
    ...installed.manifest,
    deployment: createPlatformDeploymentManifest({
      ...installed.manifest.deployment,
      authentication: { ...installed.manifest.deployment.authentication, configurable: true },
    }),
  };
  await expect(
    runInstall(cloud, existing, {
      secrets: rotateSecrets(existing),
      verifyHealth: async () => {
        throw new Error('network unavailable');
      },
    }),
  ).rejects.toThrow('network unavailable');
  const failed = currentManifest();
  const put = cloud.client.putKvValue;
  let stopped = false;
  cloud.client.putKvValue = async (...args) => {
    await put(...args);
    if (
      !stopped &&
      args[2] === PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY &&
      workerStepKeys(JSON.parse(args[3])).includes('worker-cutover:3:committed')
    ) {
      stopped = true;
      throw new Error('interrupted after recovery checkpoint');
    }
  };
  await expect(runInstall(cloud, failed, { secrets: rotateSecrets(failed) })).rejects.toThrow(
    'interrupted after recovery checkpoint',
  );
  const checkpoint = currentManifest();
  expect(stagedKeys(checkpoint, 4)).toEqual([]);
  const routing = checkpoint.resources.find((resource) => resource.key === 'routing-kv')!;
  expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(true);
  const recovered = resumeSecrets(checkpoint);
  expect(recovered.pendingWorkerSecretUpdateIntent?.updates.CF_API_TOKEN).toBe(
    'rotated-runtime-token',
  );
  const resumed = await runInstall(cloud, checkpoint, { secrets: recovered });
  expect(resumed.manifest.status).toBe('installed');
  expect(stagedKeys(resumed.manifest, 5)).toEqual([...WORKER_KEYS].sort());
});

it('resumes a credential update that stopped before activating any Worker', async () => {
  const cloud = await createFakeCloudflare();
  const installed = await runInstall(cloud, null);
  cloud.failUpload(installed.manifest.deployment.resources.apiWorker);
  await expect(
    runInstall(cloud, installed.manifest, { secrets: rotateSecrets(installed.manifest) }),
  ).rejects.toThrow('upload failed');
  const failed = currentManifest();
  expect(stagedKeys(failed, 3)).toEqual([]);
  const resumed = await runInstall(cloud, failed, { secrets: resumeSecrets(failed) });
  expect(resumed.manifest.status).toBe('installed');
  expect(stagedKeys(resumed.manifest, 5)).toEqual([...WORKER_KEYS].sort());
});

it('resumes when the next pending generation is saved before its encrypted checkpoint', async () => {
  const cloud = await createFakeCloudflare();
  const installed = await runInstall(cloud, null);
  const existing = {
    ...installed.manifest,
    deployment: createPlatformDeploymentManifest({
      ...installed.manifest.deployment,
      authentication: { ...installed.manifest.deployment.authentication, configurable: true },
    }),
  };
  await expect(
    runInstall(cloud, existing, {
      secrets: rotateSecrets(existing),
      verifyHealth: async () => {
        throw new Error('network unavailable');
      },
    }),
  ).rejects.toThrow('network unavailable');
  const failed = currentManifest();
  const intentId = resumeSecrets(failed).pendingWorkerSecretUpdateIntent!.id;
  const put = cloud.client.putKvValue;
  let stopped = false;
  cloud.client.putKvValue = async (...args) => {
    await put(...args);
    if (
      !stopped &&
      args[2] === PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY &&
      workerStepKeys(JSON.parse(args[3])).includes('worker-secret-updates:4:pending')
    ) {
      stopped = true;
      throw new Error('interrupted after next pending marker');
    }
  };
  await expect(runInstall(cloud, failed, { secrets: resumeSecrets(failed) })).rejects.toThrow(
    'interrupted after next pending marker',
  );
  const checkpoint = currentManifest();
  expect(workerStepKeys(checkpoint)).toContain('worker-secret-updates:4:pending');
  expect(stagedKeys(checkpoint, 4)).toEqual([]);
  const recovered = resumeSecrets(checkpoint);
  expect(recovered.pendingWorkerSecretUpdateIntent).toMatchObject({
    id: intentId,
    updates: { CF_API_TOKEN: 'rotated-runtime-token' },
  });
  const routing = checkpoint.resources.find((resource) => resource.key === 'routing-kv')!;
  expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(true);
  const resumed = await runInstall(cloud, checkpoint, { secrets: recovered });
  expect(resumed.manifest.status).toBe('installed');
  expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(false);
});

it('still restores a failed cutover without credential updates', async () => {
  const cloud = await createFakeCloudflare();
  const installed = await runInstall(cloud, null);
  const existing = {
    ...installed.manifest,
    usageProtocolVersion: 1 as const,
    deployment: createPlatformDeploymentManifest({
      ...installed.manifest.deployment,
      authentication: { ...installed.manifest.deployment.authentication, configurable: true },
    }),
  };
  const start = cloud.commands.length;
  await expect(
    runInstall(cloud, existing, {
      secrets: resumeSecrets(existing),
      verifyHealth: async () => {
        throw new Error('health unavailable');
      },
    }),
  ).rejects.toThrow('health unavailable');
  expect(workerStepKeys(currentManifest())).toContain('worker-cutover:3:restored');
  expect(
    cloud.commands
      .slice(start)
      .some(
        ({ args }) =>
          args.type === 'versions.deploy' && args.message?.startsWith('Void platform restoration'),
      ),
  ).toBe(true);
  // Neither the activations nor the restorations skip Cloudflare's checks.
  expect(
    cloud.commands.filter(
      ({ args }) => args.type === 'versions.deploy' && args.bypassDeploymentChecks !== undefined,
    ),
  ).toEqual([]);
});

function stagedKeys(manifest: PlatformInstallationManifest, generation: number) {
  const prefix = `worker-cutover:${generation}:staged:`;
  return workerStepKeys(manifest)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
    .sort();
}

it('stages a fresh immutable version of every Worker before enabling a fresh install', async () => {
  const cloud = await createFakeCloudflare();

  const result = await runInstall(cloud, null);

  expect(result.manifest.status).toBe('installed');
  expect(stagedKeys(result.manifest, 1)).toEqual([...WORKER_KEYS].sort());
  expect(stagedKeys(result.manifest, 2)).toEqual([...WORKER_KEYS].sort());
  expect(workerStepKeys(result.manifest)).toContain('worker-cutover:2:committed');
  // The tail Worker config is identical in both generations. It is still
  // restaged, by deploying its staged version again rather than uploading a copy.
  const tail = result.manifest.deployment.resources.tailWorker;
  expect(
    cloud.commands
      .filter((command) => command.worker === tail)
      .map((command) => command.args.type)
      .filter((type) => ['worker.deploy', 'versions.upload', 'versions.deploy'].includes(type)),
  ).toEqual(['worker.deploy', 'versions.deploy']);
  expect(stagedVersionIds(result.manifest, 2).tail).toBe(stagedVersionIds(result.manifest, 1).tail);
});

it('enables traffic when resuming after the first Worker create was refused', async () => {
  const cloud = await createFakeCloudflare();
  const plan = await planInstallation(cloud, null);
  cloud.failBlockedCreate(plan.deployment.resources.apiWorker);

  await expect(runInstall(cloud, null)).rejects.toThrow(
    `platform: Worker ${plan.deployment.resources.apiWorker} was created concurrently (HTTP 409); no existing Worker was changed. Re-run to inspect the collision.`,
  );
  const failed = currentManifest();
  expect(failed.status).toBe('failed');
  // The tail Worker binds nothing, so its create ran beside the refused one.
  expect(workerStepKeys(failed)).toEqual(['worker-cutover:1:staged:tail']);

  const resumed = await runInstall(cloud, failed);

  expect(resumed.manifest.status).toBe('installed');
  expect(workerStepKeys(resumed.manifest)).toContain('worker-cutover:1:restored');
  // The resume stages the Workers the failed run never created and reuses the tail Worker.
  expect(stagedKeys(resumed.manifest, 2)).toEqual(
    WORKER_KEYS.filter((key) => key !== 'tail').sort(),
  );
  expect(stagedKeys(resumed.manifest, 3)).toEqual([...WORKER_KEYS].sort());
  expect(workerStepKeys(resumed.manifest)).toContain('worker-cutover:3:committed');
});

it('sends a replaced runtime token to Workers an interrupted install already deployed', async () => {
  const cloud = await createFakeCloudflare();
  await expect(
    runInstall(cloud, null, {
      verifyHealth: async () => {
        throw new Error('network unavailable');
      },
    }),
  ).rejects.toThrow('network unavailable');
  const interrupted = currentManifest();
  expect(interrupted.status).toBe('failed');
  const { apiWorker, proxyWorker } = interrupted.deployment.resources;
  // What `install --resume` builds: only an explicit runtime token is an update.
  const resumeSecrets = (manifest: PlatformInstallationManifest, cloudflareApiToken: string) =>
    createPlatformInstallationSecrets({
      ...installationSecrets(),
      checkpoint: readPendingInstallationSecrets(manifest),
      cloudflareApiToken,
      githubClientId: '',
      githubClientSecret: '',
      r2AccessKeyId: '',
      r2SecretAccessKey: '',
      existingInstallation: true,
      updateExistingWorkers: true,
    });

  // The first resume stops after the API Worker received the replacement.
  cloud.failUpload(proxyWorker);
  const firstResume = cloud.secretUploads.length;
  await expect(
    runInstall(cloud, interrupted, { secrets: resumeSecrets(interrupted, 'replacement-token') }),
  ).rejects.toThrow('upload failed');
  expect(
    cloud.secretUploads.slice(firstResume).find((upload) => upload.worker === apiWorker)?.secrets,
  ).toMatchObject({ CF_API_TOKEN: 'replacement-token' });
  const stopped = currentManifest();
  expect(readPendingInstallationSecrets(stopped)?.cloudflareApiToken).toBe('replacement-token');

  // The next resume has no new token, yet still finishes the proxy update.
  const secondResume = cloud.secretUploads.length;
  const result = await runInstall(cloud, stopped, { secrets: resumeSecrets(stopped, '') });
  expect(result.manifest.status).toBe('installed');
  expect(
    cloud.secretUploads.slice(secondResume).find((upload) => upload.worker === proxyWorker)
      ?.secrets,
  ).toEqual({ CF_API_TOKEN: 'replacement-token' });
  expect(readInstallationRecoverySecrets(result.manifest)).toMatchObject({
    cloudflareApiToken: 'replacement-token',
  });
  expect(readInstallationRecoverySecrets(result.manifest)?.workerSecretUpdatesJson).toBeUndefined();
});

it('retries a restored enabling generation with every Worker restaged', async () => {
  const cloud = await createFakeCloudflare();
  const plan = await planInstallation(cloud, null);
  // The tail Worker is created with a guarded deploy, so its first activation
  // is the enabling generation. Failing it leaves that generation restored.
  cloud.failActivation(plan.deployment.resources.tailWorker);

  await expect(runInstall(cloud, null)).rejects.toThrow('activation failed');
  const failed = currentManifest();
  expect(failed.status).toBe('failed');
  expect(workerStepKeys(failed)).toEqual(
    expect.arrayContaining(['worker-cutover:1:committed', 'worker-cutover:2:restored']),
  );
  expect(stagedKeys(failed, 2)).toContain('tail');

  const retried = await runInstall(cloud, failed);

  expect(retried.manifest.status).toBe('installed');
  // The staging generation still reuses an unchanged Worker version.
  expect(stagedKeys(retried.manifest, 3)).not.toContain('tail');
  expect(stagedKeys(retried.manifest, 4)).toEqual([...WORKER_KEYS].sort());
  expect(workerStepKeys(retried.manifest)).toContain('worker-cutover:4:committed');
});

function stagedVersionIds(
  manifest: PlatformInstallationManifest,
  generation: number,
): Record<string, string> {
  const staged: Record<string, string> = {};
  const prefix = `worker-cutover:${generation}:staged:`;
  for (const step of manifest.steps) {
    if (step.key.startsWith(prefix)) {
      staged[step.key.slice(prefix.length)] = (
        JSON.parse(Buffer.from(step.resultHash, 'base64url').toString('utf8')) as {
          stagedVersionId: string;
        }
      ).stagedVersionId;
    }
  }
  return staged;
}

/** The version each Worker's latest cutover staged, which is the one it serves. */
function promotedVersionIds(manifest: PlatformInstallationManifest): Record<string, string> {
  const promoted: Record<string, string> = {};
  for (const step of manifest.steps) {
    const match = /^worker-cutover:\d+:staged:(.+)$/.exec(step.key);
    if (match) {
      promoted[match[1]] = (
        JSON.parse(Buffer.from(step.resultHash, 'base64url').toString('utf8')) as {
          stagedVersionId: string;
        }
      ).stagedVersionId;
    }
  }
  return promoted;
}

function workerNames(manifest: PlatformInstallationManifest): Record<string, string> {
  const resources = manifest.deployment.resources;
  return {
    api: resources.apiWorker,
    proxy: resources.proxyWorker,
    emailGateway: resources.emailGatewayWorker,
    tail: resources.tailWorker,
    dispatch: resources.dispatchWorker,
  };
}

it('promotes the live versions uploaded while deploying Workers, with no upload at activation', async () => {
  const cloud = await createFakeCloudflare();
  let uploadsBeforeEnabling: Array<{ worker: string; versionId: string }> | undefined;

  const result = await runInstall(cloud, null, {
    runtime: (() => {
      const runtime = resolvePlatformRuntime();
      return { ...runtime, manifest: { ...runtime.manifest, privatePreviews: 1 as const } };
    })(),
    // The first health check runs after deploying Workers, before enabling.
    verifyHealth: async () => {
      uploadsBeforeEnabling ??= [...cloud.uploads];
    },
  });

  expect(result.manifest.status).toBe('installed');
  expect(cloud.uploads).toEqual(uploadsBeforeEnabling);
  const names = workerNames(result.manifest);
  const promoted = promotedVersionIds(result.manifest);
  expect(Object.keys(promoted).sort()).toEqual([...WORKER_KEYS].sort());
  for (const key of WORKER_KEYS) {
    const lastUpload = [...uploadsBeforeEnabling!]
      .reverse()
      .find((upload) => upload.worker === names[key]);
    expect(promoted[key]).toBe(lastUpload!.versionId);
    expect(cloud.activeVersion(names[key])).toBe(promoted[key]);
    expect(readWorkerLiveVersion(result.manifest, key as PlatformWorkerKey)?.versionId).toBe(
      promoted[key],
    );
  }
  const api = cloud.versionConfig(promoted.api);
  expect(api.vars).toMatchObject({ PLATFORM_TRAFFIC_STATE: 'enabled' });
  expect((api.services as Array<{ binding: string }>).map((service) => service.binding)).toEqual(
    expect.arrayContaining(['PLATFORM_PROXY', 'PREVIEW_DISPATCH']),
  );
  for (const key of ['proxy', 'emailGateway', 'dispatch']) {
    expect(cloud.versionConfig(promoted[key]).vars).toMatchObject({
      PLATFORM_TRAFFIC_STATE: 'enabled',
    });
  }
});

it('falls back to one command at a time when parallel cutover reads fail', async () => {
  const cloud = await createFakeCloudflare();
  let healthChecks = 0;
  const result = await runInstall(cloud, null, {
    verifyHealth: async () => {
      // The second health check immediately precedes final Worker verification.
      if (++healthChecks === 2) {
        vi.spyOn(cloud.client, 'request')
          .mockRejectedValueOnce(new Error('deployment read failed'))
          .mockRejectedValueOnce(new Error('deployment read failed'));
      }
    },
  });

  expect(result.manifest.status).toBe('installed');
  const statuses = cloud.commands.filter(({ args }) => args.type === 'deployments.status');
  expect(new Set(statuses.map(({ worker }) => worker)).size).toBe(2);
});

it('resumes enabling with the live versions it recorded', async () => {
  const cloud = await createFakeCloudflare();
  const verifyHealth = vi
    .fn()
    .mockRejectedValueOnce(new Error('health unavailable'))
    .mockResolvedValue(undefined);
  await expect(runInstall(cloud, null, { verifyHealth })).rejects.toThrow('health unavailable');
  const failed = currentManifest();
  const recorded = Object.fromEntries(
    WORKER_KEYS.map((key) => [
      key,
      readWorkerLiveVersion(failed, key as PlatformWorkerKey)?.versionId,
    ]),
  );
  const uploadsBeforeResume = cloud.uploads.length;

  const resumed = await runInstall(cloud, failed, { verifyHealth });

  expect(resumed.manifest.status).toBe('installed');
  // The API and proxy versions carry secrets, so they have no content hash to
  // reuse and are staged again. Their recorded live versions were built on the
  // replaced versions, so they upload again too.
  const names = workerNames(failed);
  const resumedUploads = cloud.uploads.slice(uploadsBeforeResume);
  expect(resumedUploads.map((upload) => upload.worker).sort()).toEqual(
    [names.api, names.api, names.proxy, names.proxy].sort(),
  );
  const promoted = promotedVersionIds(resumed.manifest);
  for (const key of ['emailGateway', 'tail', 'dispatch']) {
    expect(promoted[key]).toBe(recorded[key]);
  }
  for (const key of ['api', 'proxy']) {
    expect(promoted[key]).not.toBe(recorded[key]);
    expect(resumedUploads.map((upload) => upload.versionId)).toContain(promoted[key]);
  }
});

it.each([
  ['Cloudflare no longer has it', 'missing'],
  ['it holds other content', 'content'],
  ['the active version changed since it was uploaded', 'base'],
] as const)('uploads a recorded live version again when %s', async (_case, tampering) => {
  const cloud = await createFakeCloudflare();
  const verifyHealth = vi
    .fn()
    .mockRejectedValueOnce(new Error('health unavailable'))
    .mockResolvedValue(undefined);
  await expect(runInstall(cloud, null, { verifyHealth })).rejects.toThrow('health unavailable');
  let failed = currentManifest();
  const dispatchWorker = failed.deployment.resources.dispatchWorker;
  const recorded = readWorkerLiveVersion(failed, 'dispatch')!;
  const stale =
    tampering === 'missing'
      ? recorded
      : tampering === 'content'
        ? // The staged version is built on the same version but serves no traffic.
          { ...recorded, versionId: cloud.activeVersion(dispatchWorker) }
        : { ...recorded, baseVersionId: randomUUID() };
  if (tampering === 'missing') {
    cloud.forgetVersion(dispatchWorker, recorded.versionId);
  } else {
    failed = recordWorkerLiveVersion(
      failed,
      99,
      'dispatch',
      stale,
      dispatchWorker,
      failed.updatedAt,
    );
  }
  const uploadsBeforeResume = cloud.uploads.length;

  const resumed = await runInstall(cloud, failed, { verifyHealth });

  expect(resumed.manifest.status).toBe('installed');
  const reuploaded = cloud.uploads
    .slice(uploadsBeforeResume)
    .filter((upload) => upload.worker === dispatchWorker);
  expect(reuploaded).toHaveLength(1);
  const promoted = promotedVersionIds(resumed.manifest);
  expect(promoted.dispatch).toBe(reuploaded[0].versionId);
  expect(promoted.dispatch).not.toBe(stale.versionId);
  expect(cloud.activeVersion(dispatchWorker)).toBe(promoted.dispatch);
});

it.each(['api', 'tail'])(
  'recreates a missing %s Worker before the Workers that bind it',
  async (key) => {
    const cloud = await createFakeCloudflare();
    const installed = await runInstall(cloud, null);
    const name = workerNames(installed.manifest)[key];
    cloud.deleteWorker(name);

    const repaired = await runInstall(cloud, installed.manifest, { repairMissing: true });

    expect(repaired.manifest.status).toBe('installed');
    expect(cloud.activeVersion(name)).toBe(promotedVersionIds(repaired.manifest)[key]);
  },
);

it('rechecks the committed immutable versions after shared email routing is prepared', async () => {
  const cloud = await createFakeCloudflare();
  const bootstrapEmail = vi.fn(async () => {
    expect(workerStepKeys(currentManifest())).toContain('worker-cutover:2:committed');
    return 'email-operation';
  });

  const result = await runInstall(cloud, null, { sharedEmail: true, bootstrapEmail });

  expect(result.manifest.status).toBe('installed');
  expect(bootstrapEmail).toHaveBeenCalledOnce();
  expect(stagedKeys(result.manifest, 2)).toEqual([...WORKER_KEYS].sort());
  const routing = result.manifest.resources.find((resource) => resource.key === 'routing-kv')!;
  expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(false);
});

it('rejects a concurrent version replacement after shared email commits the Worker generation', async () => {
  const cloud = await createFakeCloudflare();
  const plan = await planInstallation(cloud, null, true);
  const bootstrapEmail = async () => {
    cloud.replaceActiveVersion(plan.deployment.resources.apiWorker);
    return 'email-operation';
  };

  await expect(runInstall(cloud, null, { sharedEmail: true, bootstrapEmail })).rejects.toThrow(
    'changed concurrently from staged version',
  );

  const failed = currentManifest();
  expect(failed.status).toBe('failed');
  expect(workerStepKeys(failed)).toContain('worker-cutover:2:committed');
  expect(workerStepKeys(failed)).not.toContain('worker-cutover:2:restored');
  const routing = failed.resources.find((resource) => resource.key === 'routing-kv')!;
  expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(true);
});

it('resumes a shared email failure with a fresh verified immutable generation', async () => {
  const cloud = await createFakeCloudflare();
  const bootstrapEmail = vi
    .fn()
    .mockRejectedValueOnce(new Error('mail unavailable'))
    .mockResolvedValue('email-operation');
  await expect(runInstall(cloud, null, { sharedEmail: true, bootstrapEmail })).rejects.toThrow(
    'mail unavailable',
  );
  const failed = currentManifest();
  expect(workerStepKeys(failed)).toContain('worker-cutover:2:committed');

  const result = await runInstall(cloud, failed, { sharedEmail: true, bootstrapEmail });

  expect(result.manifest.status).toBe('installed');
  expect(bootstrapEmail).toHaveBeenCalledTimes(2);
  expect(stagedKeys(result.manifest, 4)).toEqual([...WORKER_KEYS].sort());
  expect(workerStepKeys(result.manifest)).toContain('worker-cutover:4:committed');
});

it('does not use a restored generation as authority to enable traffic', async () => {
  const cloud = await createFakeCloudflare();
  const result = await runInstall(cloud, null);
  const restored = {
    ...result.manifest,
    steps: result.manifest.steps.map((step) =>
      step.key === 'worker-cutover:2:committed'
        ? { ...step, key: 'worker-cutover:2:restored', resultHash: 'restored' }
        : step,
    ),
  };
  const runner = vi.fn();
  await expect(
    verifyPlatformWorkerCutoverVersions(
      restored,
      2,
      {} as Parameters<typeof verifyPlatformWorkerCutoverVersions>[2],
      'account',
      runner,
    ),
  ).rejects.toThrow('missing a complete immutable-version checkpoint');
  expect(runner).not.toHaveBeenCalled();
});

it('records every resource created before another create fails, and resumes', async () => {
  const cloud = await createFakeCloudflare();
  const plannedQueues = (await planInstallation(cloud, null)).actions.filter(
    (action) => action.kind === 'queue',
  );
  cloud.failCreate('queue');

  await expect(runInstall(cloud, null)).rejects.toThrow('queue create failed');
  const failed = currentManifest();
  expect(failed.status).toBe('failed');
  const recorded = (manifest: PlatformInstallationManifest, kind: string) =>
    manifest.resources.flatMap((resource) => (resource.kind === kind ? [resource.name] : []));
  // Every create that finished, including the one beside the failed one, is
  // checkpointed as created, and none starts after the failure.
  for (const [fakeKind, kind] of [
    ['kv', 'kv-namespace'],
    ['hyperdrive', 'hyperdrive'],
    ['dispatch', 'dispatch-namespace'],
    ['queue', 'queue'],
    ['r2', 'r2-bucket'],
    ['ai-gateway', 'ai-gateway'],
  ]) {
    expect(recorded(failed, kind).sort()).toEqual(cloud.created(fakeKind).sort());
  }
  expect(cloud.created('kv').length).toBeGreaterThan(1);
  expect(cloud.created('queue').length).toBeLessThan(plannedQueues.length);

  const resumed = await runInstall(cloud, failed);

  expect(resumed.manifest.status).toBe('installed');
  expect(recorded(resumed.manifest, 'queue').sort()).toEqual(cloud.created('queue').sort());
  expect(recorded(resumed.manifest, 'kv-namespace').sort()).toEqual(cloud.created('kv').sort());
});

it('publishes triggers only for a Worker whose live triggers differ', async () => {
  const cloud = await createFakeCloudflare();
  const runtime = resolvePlatformRuntime();
  const installed = await runInstall(cloud, null, {
    runtime: {
      ...runtime,
      manifestSha256: '0'.repeat(64),
      manifest: { ...runtime.manifest, platformVersion: '1.15.0' },
    },
  });
  const { apiWorker } = installed.manifest.deployment.resources;
  const crons = cloud.liveCrons(apiWorker);
  expect(crons?.length).toBeGreaterThan(0);
  cloud.clearLiveCrons(apiWorker);
  const mark = cloud.commands.length;

  await runInstall(cloud, installed.manifest);

  const published = cloud.commands
    .slice(mark)
    .filter((command) => command.args.type === 'triggers.deploy')
    .map((command) => command.worker);
  // The first activation restores the API Worker's crons; nothing else differs.
  expect(published).toEqual([apiWorker]);
  expect(cloud.liveCrons(apiWorker)).toEqual(crons);
});

// What a run costs on Cloudflare: Worker uploads, provider commands and API calls.
function cloudflareWork(
  cloud: Awaited<ReturnType<typeof createFakeCloudflare>>,
  since: { commands: number; apiCalls: Map<string, number>; checkpointWrites: number },
) {
  const commands = cloud.commands.slice(since.commands);
  const count = (types: ReadonlyArray<string>) =>
    commands.filter((command) => types.includes(command.args.type)).length;
  let apiCalls = 0;
  for (const [name, calls] of cloud.apiCalls) {
    apiCalls += calls - (since.apiCalls.get(name) ?? 0);
  }
  return {
    uploads: count(['worker.deploy', 'versions.upload']),
    activations: count(['versions.deploy']),
    providerReads: count(['deployments.list', 'deployments.status', 'versions.view']),
    processLaunches: commands.length * 2,
    peakParallelUploads: cloud.peakUploads(),
    apiCalls,
    checkpointWrites: cloud.checkpointWrites() - since.checkpointWrites,
  };
}

function cloudflareWorkMark(cloud: Awaited<ReturnType<typeof createFakeCloudflare>>) {
  return {
    commands: cloud.commands.length,
    apiCalls: new Map(cloud.apiCalls),
    checkpointWrites: cloud.checkpointWrites(),
  };
}

it('counts the Cloudflare work of a fresh install and an upgrade', async () => {
  const cloud = await createFakeCloudflare();
  const runtime = resolvePlatformRuntime();

  const installed = await runInstall(cloud, null, {
    runtime: {
      ...runtime,
      manifestSha256: '0'.repeat(64),
      manifest: { ...runtime.manifest, platformVersion: '1.15.0' },
    },
  });
  expect(installed.manifest.status).toBe('installed');
  const install = cloudflareWork(cloud, { commands: 0, apiCalls: new Map(), checkpointWrites: 0 });

  const mark = cloudflareWorkMark(cloud);
  const upgraded = await runInstall(cloud, installed.manifest);
  expect(upgraded.manifest.status).toBe('installed');
  const upgrade = cloudflareWork(cloud, mark);

  expect(install).toEqual({
    uploads: 9,
    activations: 5,
    providerReads: 0,
    processLaunches: 28,
    peakParallelUploads: 2,
    apiCalls: 232,
    checkpointWrites: 40,
  });
  expect(upgrade).toEqual({
    uploads: 8,
    activations: 9,
    providerReads: 0,
    processLaunches: 34,
    peakParallelUploads: 2,
    // Includes the signup allowlist read that converts any GitHub username grants, and the read
    // that finds out if traffic is already paused.
    apiCalls: 264,
    checkpointWrites: 28,
  });
});

const INSTALLED_VERSION = '1.10.0';

/** A database whose connection holds the lifecycle lock while `connected` returns true. */
function fakeDatabaseLock(manifest: PlatformInstallationManifest, sessionsRequired: boolean) {
  const database = {
    connected: () => true,
    sandboxDrain: 'complete' as 'complete' | 'pending',
    manifest,
    onPublishAiLogging: () => {},
    /** Commands after the first one read the manifest that the last one saved. */
    lock: () =>
      Object.assign(async () => {}, {
        authoritativeManifest: database.manifest,
        checkpoint: async (next: PlatformInstallationManifest) => {
          if (!database.connected()) {
            throw new Error('Connection terminated unexpectedly');
          }
          database.manifest = next;
        },
        prepareDatabase: async () => ({
          appliedMigrations: 0,
          previousSchemaDigest: '',
          schemaDigest: '',
        }),
        verifyDatabase: async () => {},
        assertRollbackSafe: async () => {},
        prepareSandboxDrain: async () => ({
          admissionProtocol: 3 as const,
          generation: 'generation-1',
          state: database.sandboxDrain,
        }),
        publishAiLogging: async () => {
          database.onPublishAiLogging();
          return { projects: 0, published: 0, removed: 0 };
        },
        readAuthenticationState: async () => ({
          enabledProviders: ['github'],
          sessionsRequired,
          protectedByAccess: false,
        }),
      }),
  };
  return database;
}

/**
 * An installed platform on an earlier version. Commands on it run as `void platform` does:
 * against the fake account, its Workers' health endpoints and a database lock.
 */
async function installedPlatform(
  options: {
    /** How the installed runtime differs from the packaged one. */
    runtime?: Partial<PlatformRuntimeManifest>;
    manifestSha256?: string;
    configurable?: boolean;
    change?: (manifest: PlatformInstallationManifest) => PlatformInstallationManifest;
  } = {},
) {
  const cloud = await createFakeCloudflare();
  const runtime = resolvePlatformRuntime();
  const { manifest: created } = await runInstall(cloud, null, {
    runtime: {
      ...runtime,
      manifestSha256: options.manifestSha256 ?? '0'.repeat(64),
      manifest: {
        ...runtime.manifest,
        platformVersion: INSTALLED_VERSION,
        // An upgrade that raises the header level pauses traffic.
        safetyProtocols: { sandboxDrain: 3, headerStrip: 0 },
        ...options.runtime,
      },
    },
  });
  const configurable = options.configurable ?? true;
  const base: PlatformInstallationManifest = {
    ...created,
    deployment: createPlatformDeploymentManifest({
      ...created.deployment,
      authentication: {
        ...created.deployment.authentication,
        ...(configurable ? { configurable: true } : {}),
      },
    }),
  };
  const manifest = options.change?.(base) ?? base;
  const routing = manifest.resources.find((resource) => resource.key === 'routing-kv')!.id;
  const flag = `${routing}/${PLATFORM_DISABLED_KEY}`;
  writeInstallationManifest(manifest);
  cloud.kv.set(`${routing}/${PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY}`, JSON.stringify(manifest));
  const database = fakeDatabaseLock(manifest, configurable);
  database.connected = () => !connection.lost;
  const names = manifest.deployment.resources;
  const varsOf = (worker: string) =>
    cloud.versionConfig(cloud.activeVersion(worker)).vars as Record<string, string>;
  const health = { fails: (_version: string): boolean => false };
  const connection = { lost: false };
  const realFetch = fetch;
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'management-token');
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === '127.0.0.1') {
      return realFetch(input, init);
    }
    const vars = varsOf(url.hostname.split('.')[0]);
    if (health.fails(varsOf(names.apiWorker).PLATFORM_VERSION)) {
      return new Response('unavailable', { status: 500 });
    }
    return url.pathname === '/.well-known/void-platform'
      ? Response.json({
          installationId: vars.PLATFORM_INSTALLATION_ID,
          platformVersion: vars.PLATFORM_VERSION,
          usageProtocolVersion: 2,
        })
      : Response.json({ ok: true });
  });
  const commandOnlyReads: Record<string, unknown> = {
    getWorkerLastDeployedFrom: async () => 'cf_cli',
  };
  command.client = new Proxy(
    {},
    {
      get: (_target, name: string) =>
        name === 'request'
          ? async (path: string) => {
              if (connection.lost) {
                throw new Error('Connection lost');
              }
              return path.includes('/r2/buckets/') ? {} : cloud.client.request(path);
            }
          : connection.lost
            ? async () => {
                throw new Error('Connection lost');
              }
            : (commandOnlyReads[name] ??
              (cloud.client as Record<string, unknown>)[name] ??
              (cloud.planningClient as Record<string, unknown>)[name]),
    },
  );
  const run = async (
    lifecycle:
      | { subcommand: 'upgrade' | 'repair' }
      | { subcommand: 'rollback'; runtime: string; fromRuntime: string },
  ) => {
    command.databaseLock = database.lock();
    await runInstalledPlatformCommand({
      runtime: '',
      ...lifecycle,
      selector: manifest.id,
      plan: false,
      yes: true,
    });
  };
  return {
    cloud,
    connection,
    database,
    flag,
    health,
    manifest,
    names,
    /** What a visitor of an app gets: dispatch reads the flag and its own state. */
    traffic: () =>
      cloud.kv.has(flag) || varsOf(names.dispatchWorker).PLATFORM_TRAFFIC_STATE !== 'enabled'
        ? 'offline'
        : `online on ${varsOf(names.apiWorker).PLATFORM_VERSION}`,
    inMaintenance: (worker: string) => varsOf(worker).PLATFORM_TRAFFIC_STATE === 'staging',
    run,
    /** The message of the error that the command fails with. */
    failure: (lifecycle: Parameters<typeof run>[0]) =>
      run(lifecycle).then(
        () => 'no error',
        (thrown: unknown) => (thrown as Error).message,
      ),
  };
}

type InstalledPlatform = Awaited<ReturnType<typeof installedPlatform>>;

/** Returns true the first time that the condition holds. */
function once(condition: () => boolean = () => true) {
  let done = false;
  return () => {
    if (done || !condition()) {
      return false;
    }
    done = true;
    return true;
  };
}

function failSavingManifest(
  { cloud }: InstalledPlatform,
  matches: (manifest: PlatformInstallationManifest) => boolean,
) {
  const put = cloud.client.putKvValue;
  let failed = false;
  cloud.client.putKvValue = async (account, namespace, key, value) => {
    if (
      !failed &&
      key === PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY &&
      matches(JSON.parse(value) as PlatformInstallationManifest)
    ) {
      failed = true;
      throw new Error('Cloudflare stopped responding');
    }
    await put(account, namespace, key, value);
  };
}

function failActivating(platform: InstalledPlatform, worker: string, enabling: boolean) {
  const fails = once(() => platform.inMaintenance(worker) === enabling);
  platform.cloud.failCommands(
    (args, name) => args.type === 'versions.deploy' && name === worker && fails(),
  );
}

const newVersionFails = (version: string) => version !== INSTALLED_VERSION;

const FAILING_STEPS: ReadonlyArray<{
  step: string;
  fail: (platform: InstalledPlatform) => void;
  error: string;
  stillOffline?: string;
}> = [
  {
    step: 'the response to the pause is lost',
    fail: ({ cloud }) => {
      const put = cloud.client.putKvValue;
      const lost = once();
      cloud.client.putKvValue = async (account, namespace, key, value) => {
        await put(account, namespace, key, value);
        if (key === PLATFORM_DISABLED_KEY && lost()) {
          throw new Error('Cloudflare stopped responding');
        }
      };
    },
    error: 'Cloudflare stopped responding',
  },
  {
    step: 'saving that traffic is paused',
    fail: (platform) => failSavingManifest(platform, () => platform.cloud.kv.has(platform.flag)),
    error: 'Cloudflare stopped responding',
  },
  {
    step: 'uploading the first Worker',
    fail: ({ cloud, names }) => cloud.failUpload(names.apiWorker),
    error: 'upload failed',
  },
  {
    step: 'uploading the last Worker',
    fail: ({ cloud, names }) => cloud.failUpload(names.dispatchWorker),
    error: 'upload failed',
  },
  {
    step: 'activating the first Worker',
    fail: (platform) => failActivating(platform, platform.names.apiWorker, false),
    error: 'Cloudflare stopped responding',
  },
  {
    step: 'activating the last Worker',
    fail: (platform) => failActivating(platform, platform.names.dispatchWorker, false),
    error: 'Cloudflare stopped responding',
  },
  {
    step: 'uploading the version that serves traffic later',
    fail: (platform) => {
      const { dispatchWorker } = platform.names;
      const fails = once(() => platform.inMaintenance(dispatchWorker));
      platform.cloud.failCommands(
        (args, name) => args.type === 'versions.upload' && name === dispatchWorker && fails(),
      );
    },
    error: 'Cloudflare stopped responding',
  },
  {
    step: 'publishing the AI logging settings',
    fail: (platform) => {
      const fails = once(() => platform.cloud.kv.has(platform.flag));
      platform.database.onPublishAiLogging = () => {
        if (fails()) {
          throw new Error('AI logging settings were not published');
        }
      };
    },
    error: 'AI logging settings were not published',
  },
  {
    step: 'checking the health of the new version',
    fail: ({ health }) => {
      health.fails = newVersionFails;
    },
    error: 'HTTP 500',
  },
  {
    step: 'activating the first Worker for traffic',
    fail: (platform) => failActivating(platform, platform.names.apiWorker, true),
    error: 'Cloudflare stopped responding',
    stillOffline: 'the new version is deployed',
  },
  {
    step: 'activating the last Worker for traffic',
    fail: (platform) => failActivating(platform, platform.names.dispatchWorker, true),
    error: 'Cloudflare stopped responding',
    stillOffline: 'the new version is deployed',
  },
  {
    step: 'removing the pause',
    fail: ({ cloud }) => {
      const remove = cloud.client.deleteKvValue;
      const fails = once();
      cloud.client.deleteKvValue = async (account, namespace, key) => {
        if (key === PLATFORM_DISABLED_KEY && fails()) {
          throw new Error('Cloudflare stopped responding');
        }
        await remove(account, namespace, key);
      };
    },
    error: 'Cloudflare stopped responding',
    stillOffline: 'the new version is deployed',
  },
  {
    step: 'checking the health after the pause is removed',
    fail: ({ cloud, flag, health }) => {
      health.fails = (version) => newVersionFails(version) && !cloud.kv.has(flag);
    },
    error: 'HTTP 500',
    stillOffline: 'the new version is deployed',
  },
  {
    step: 'saving the finished upgrade',
    fail: (platform) => failSavingManifest(platform, ({ status }) => status === 'installed'),
    error: 'Cloudflare stopped responding',
    stillOffline: 'the new version is deployed',
  },
];

it.each(FAILING_STEPS)(
  'void platform upgrade that fails while $step',
  async ({ fail, error, stillOffline }) => {
    const platform = await installedPlatform();
    expect(platform.traffic()).toBe(`online on ${INSTALLED_VERSION}`);
    const workers = [
      platform.names.apiWorker,
      platform.names.proxyWorker,
      platform.names.emailGatewayWorker,
      platform.names.tailWorker,
      platform.names.dispatchWorker,
    ];
    const before = workers.map((worker) => platform.cloud.activeVersion(worker));
    fail(platform);

    const failure = await platform.failure({ subcommand: 'upgrade' });

    expect(failure).toContain(error);
    expect(currentManifest().status).toBe('failed');
    if (stillOffline) {
      expect(platform.traffic()).toBe('offline');
      expect(failure).toContain('Apps are offline');
      expect(failure).toContain(stillOffline);
      expect(failure).toContain(`void platform upgrade ${platform.manifest.id} --yes`);
    } else {
      expect(platform.traffic()).toBe(`online on ${INSTALLED_VERSION}`);
      expect(workers.map((worker) => platform.cloud.activeVersion(worker))).toEqual(before);
      expect(failure).toContain(`Apps are online on version ${INSTALLED_VERSION}`);
    }

    // The next run finishes the upgrade from either state.
    platform.health.fails = () => false;
    await platform.run({ subcommand: 'upgrade' });
    expect(platform.traffic()).toBe(
      `online on ${resolvePlatformRuntime().manifest.platformVersion}`,
    );
  },
);

const PAUSED_FAILURES: ReadonlyArray<{
  reason: string;
  setup?: Parameters<typeof installedPlatform>[0];
  fail: (platform: InstalledPlatform) => void;
  error: string;
  /** Defaults to upgrade. */
  subcommand?: 'repair';
}> = [
  {
    reason: 'a Worker is not restored',
    fail: ({ cloud, health, names }) => {
      health.fails = newVersionFails;
      const fails = once();
      cloud.failCommands(
        (args, worker) =>
          args.type === 'versions.deploy' &&
          args.message?.startsWith('Void platform restoration') === true &&
          worker === names.apiWorker &&
          fails(),
      );
    },
    error: `Void did not restore every Worker of version ${INSTALLED_VERSION}`,
  },
  {
    reason: 'a Worker was changed by someone else during the upgrade',
    fail: ({ cloud, names }) => {
      const changes = once();
      cloud.failCommands((args, worker) => {
        if (args.type === 'versions.deploy' && worker === names.apiWorker && changes()) {
          cloud.replaceActiveVersion(names.dispatchWorker);
        }
        return false;
      });
    },
    error: 'does not run its previous version',
  },
  {
    reason: 'the previous version is not healthy',
    fail: ({ cloud, flag, health }) => {
      health.fails = () => cloud.kv.has(flag);
    },
    error: `Void could not confirm that version ${INSTALLED_VERSION} works again`,
  },
  {
    reason: 'the run lost the database lock',
    fail: ({ database, health }) => {
      health.fails = (version) => {
        database.connected = () => false;
        return newVersionFails(version);
      };
    },
    error: 'Connection terminated unexpectedly',
  },
  {
    reason: 'credentials are replaced',
    fail: ({ health }) => {
      vi.stubEnv('VOID_PLATFORM_GITHUB_CLIENT_ID', 'new-id');
      vi.stubEnv('VOID_PLATFORM_GITHUB_CLIENT_SECRET', 'new-secret');
      health.fails = newVersionFails;
    },
    error: 'this command replaces credentials',
  },
  {
    reason: 'the sign-in protocol changes',
    setup: { configurable: false },
    fail: ({ cloud, names }) => cloud.failUpload(names.dispatchWorker),
    error: 'a change to the sign-in or app access settings had started',
  },
  {
    reason: 'the database needs newer Sandbox protection',
    setup: { runtime: { safetyProtocols: { sandboxDrain: 2, headerStrip: 0 } } },
    fail: ({ health }) => {
      health.fails = newVersionFails;
    },
    error: 'the database now requires protection for Sandboxes',
  },
  {
    reason: 'Sandboxes have to stop first',
    fail: ({ database }) => {
      database.sandboxDrain = 'pending';
    },
    error: 'the database now requires protection for Sandboxes',
  },
  {
    reason: 'the scheduler migration ran',
    setup: { runtime: { securityAudits: undefined } },
    fail: ({ health }) => {
      health.fails = newVersionFails;
    },
    error: 'the new version is deployed, but this command did not finish',
  },
  {
    reason: 'apps were offline before the run',
    fail: ({ cloud, flag, health }) => {
      cloud.kv.set(flag, 'disabled');
      health.fails = newVersionFails;
    },
    error: 'they were already offline when this command started',
  },
  {
    reason: 'an administrator disabled the platform',
    setup: {
      change: (manifest) => ({ ...manifest, desiredState: 'disabled', status: 'disabled' }),
    },
    fail: ({ cloud, flag, names }) => {
      cloud.kv.set(flag, 'disabled');
      cloud.failUpload(names.apiWorker);
    },
    error: 'the platform is disabled',
  },
  {
    reason: 'the run creates a Worker',
    fail: ({ cloud, health, names }) => {
      cloud.deleteWorker(names.tailWorker);
      health.fails = newVersionFails;
    },
    subcommand: 'repair',
    error: 'is new and has no previous version',
  },
];

it.each(PAUSED_FAILURES)(
  'apps stay offline after a failed run when $reason',
  async ({ setup, fail, error, subcommand }) => {
    const platform = await installedPlatform(setup);
    fail(platform);

    const failure = await platform.failure({ subcommand: subcommand ?? 'upgrade' });

    expect(platform.traffic()).toBe('offline');
    expect(failure).toContain('Apps are offline because');
    expect(failure).toContain(error);
    expect(failure).toContain(
      `void platform ${subcommand ?? 'upgrade'} ${platform.manifest.id} --yes`,
    );
  },
);

it('puts apps back online after a failed repair', async () => {
  const platform = await installedPlatform();
  platform.health.fails = newVersionFails;

  const failure = await platform.failure({ subcommand: 'repair' });

  expect(platform.traffic()).toBe(`online on ${INSTALLED_VERSION}`);
  expect(failure).toContain(`Apps are online on version ${INSTALLED_VERSION}`);
});

/** A copy of the packaged runtime with another version. */
async function customRuntime(platformVersion: string, rollbackSafeFrom: ReadonlyArray<string>) {
  const directory = await mkdtemp(join(tmpdir(), 'void-platform-runtime-'));
  directories.push(directory);
  await cp(resolvePlatformRuntime().directory, directory, { recursive: true });
  const path = join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')) as PlatformRuntimeManifest;
  const { schemaDigest } = manifest.database;
  await writeFile(
    path,
    JSON.stringify({
      ...manifest,
      platformVersion,
      database: {
        ...manifest.database,
        rollbackSafeFrom: rollbackSafeFrom.map((version) => ({
          platformVersion: version,
          schemaDigest,
        })),
      },
    }),
  );
  return resolvePlatformRuntime(directory);
}

it('puts apps back online after a failed rollback', async () => {
  const earlier = await customRuntime('1.9.0', []);
  const installed = await customRuntime(INSTALLED_VERSION, ['1.9.0']);
  const platform = await installedPlatform({
    runtime: installed.manifest,
    manifestSha256: installed.manifestSha256,
    // The first run that adds private previews pauses traffic.
    change: (manifest) => ({
      ...manifest,
      databaseSchemaDigest: installed.manifest.database.schemaDigest,
      steps: manifest.steps.filter((step) => step.key !== 'private-previews-initialized:v1'),
    }),
  });
  platform.health.fails = newVersionFails;

  const failure = await platform.failure({
    subcommand: 'rollback',
    runtime: earlier.directory,
    fromRuntime: installed.directory,
  });

  expect(failure).toContain('HTTP 500');
  expect(platform.traffic()).toBe(`online on ${INSTALLED_VERSION}`);
  expect(failure).toContain(`Apps are online on version ${INSTALLED_VERSION}`);
  expect(failure).toContain(`void platform rollback ${platform.manifest.id}`);
});

it('puts apps back online after each failed upgrade in a row', async () => {
  const platform = await installedPlatform();
  for (let run = 0; run < 2; run++) {
    platform.health.fails = newVersionFails;
    expect(await platform.failure({ subcommand: 'upgrade' })).toContain('Apps are online');
    expect(platform.traffic()).toBe(`online on ${INSTALLED_VERSION}`);
  }
});

it('keeps apps offline when a run stops without recovery, until a later run finishes', async () => {
  const platform = await installedPlatform();
  const { cloud, connection, health, names } = platform;
  // After this activation the run reaches neither Cloudflare nor the database, as if it was killed.
  cloud.failCommands((args, worker) => {
    connection.lost ||= args.type === 'versions.deploy' && worker === names.proxyWorker;
    return connection.lost;
  });
  await platform.failure({ subcommand: 'upgrade' });
  connection.lost = false;
  cloud.failCommands(null);
  expect(platform.traffic()).toBe('offline');
  expect(platform.inMaintenance(names.apiWorker)).toBe(true);

  health.fails = newVersionFails;
  const failure = await platform.failure({ subcommand: 'upgrade' });
  expect(platform.traffic()).toBe('offline');
  expect(failure).toContain('they were already offline when this command started');

  health.fails = () => false;
  await platform.run({ subcommand: 'upgrade' });
  expect(platform.traffic()).toBe(`online on ${resolvePlatformRuntime().manifest.platformVersion}`);
});

// With email on a shared zone, every upgrade pauses traffic.
it.each([
  { step: 'the health check', status: `Apps are online on version ${INSTALLED_VERSION}` },
  { step: 'the email setup', status: 'Apps are offline because the new version is deployed' },
])('an upgrade with shared email that fails at $step', async ({ step, status }) => {
  const cloud = await createFakeCloudflare();
  const runtime = resolvePlatformRuntime();
  const { manifest } = await runInstall(cloud, null, {
    sharedEmail: true,
    bootstrapEmail: async () => 'email-operation',
    runtime: {
      ...runtime,
      manifestSha256: '0'.repeat(64),
      manifest: { ...runtime.manifest, platformVersion: INSTALLED_VERSION },
    },
  });
  const existing = {
    ...manifest,
    deployment: createPlatformDeploymentManifest({
      ...manifest.deployment,
      authentication: { ...manifest.deployment.authentication, configurable: true },
    }),
  };
  const routing = manifest.resources.find((resource) => resource.key === 'routing-kv')!;
  const recovery = readInstallationRecoverySecrets(existing)!;
  // What `void platform upgrade` passes when no credential is set in the environment.
  const secrets = createPlatformInstallationSecrets({
    bootstrapGitHubId: recovery.bootstrapGitHubId,
    bootstrapGitHubLogin: recovery.bootstrapGitHubLogin,
    checkpoint: recovery,
    cloudflareApiToken: '',
    databaseUrl: DATABASE_URL,
    emailEnabled: true,
    emailSigningSecret: '',
    existingEmailEnabled: true,
    existingInstallation: true,
    githubClientId: '',
    githubClientSecret: '',
    jwtSecret: '',
    projectSecretKey: '',
    r2AccessKeyId: '',
    r2SecretAccessKey: '',
    updateExistingWorkers: true,
  });
  expect(secrets.workerSecretUpdates).toEqual({});

  await expect(
    runInstall(cloud, existing, {
      sharedEmail: true,
      operation: 'upgrade',
      secrets,
      verifyHealth: async (_apiUrl, _id, _proxyUrl, _baseDomain, version) => {
        if (step === 'the health check' && newVersionFails(version)) {
          throw new Error('health unavailable');
        }
      },
      bootstrapEmail: async () => {
        throw new Error('mail unavailable');
      },
    }),
  ).rejects.toThrow(status);

  expect(cloud.kv.has(`${routing.id}/${PLATFORM_DISABLED_KEY}`)).toBe(step === 'the email setup');
});
