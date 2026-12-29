import { createHash } from 'node:crypto';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '@void/platform';
import { eq, sql } from 'drizzle-orm';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { computeAssetHash } from '../../src/assets.ts';
import { importLegacyAuthentication } from '../../src/auth/configuration.ts';
import { R2_CALLS_AWAITING_HEADERS } from '../../src/concurrency.ts';
import {
  cancelDeployment,
  countUserDeploymentsToday,
  deleteProjectCascade,
  failStaleDeployments,
  getDeployment,
  getProject,
} from '../../src/db.ts';
import { DatabaseConnectionLostError } from '../../src/db/client.ts';
import { MIGRATION_OUT_OF_TIME } from '../../src/deploy/migrations.ts';
import { CLOUDFLARE_WORKER_SIZE_LIMIT_BYTES } from '../../src/deploy/shared.ts';
import {
  DEPLOYMENT_COMPENSATION_RESERVE_MS,
  DEPLOYMENT_INVOCATION_MS,
  dispatchPendingDeployments,
  getDeploymentOperation,
  processDeploymentBatch,
} from '../../src/deployment-execution.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as execution from '../../src/deployment-execution.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as recovery from '../../src/deployment-recovery.ts';
import type { ApiEnv } from '../../src/env.ts';
import { armFastMaintenance } from '../../src/fast-maintenance.ts';
import app, { FAST_CRON } from '../../src/index.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as cleanup from '../../src/provisioning/cleanup.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as reconcile from '../../src/provisioning/reconcile.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as deploy from '../../src/routes/deploy.ts';
import {
  builds,
  deploymentOperations,
  deployments,
  projects,
  projectCredentials,
  projectMembers,
  users,
  platformAuthSettings,
  securityScans,
} from '../../src/schema.ts';
import { prepareSecurityScanInputFiles } from '../../src/security/input/prepare.ts';
import type { DeployEvent } from '../../src/types.ts';
import {
  WORKER_MODULE_PROTECTION_MS,
  collectWorkerModules,
  writeWorkerModuleIndex,
} from '../../src/worker-modules.ts';
import { WORKER_UPLOAD_OUT_OF_TIME } from '../../src/worker-upload.ts';
import { ZeroTrustUnavailableError } from '../../src/zero-trust/errors.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as zeroTrustRouting from '../../src/zero-trust/routing.ts';
import {
  cfSuccess,
  clearTables,
  createTestBuild,
  createTestBuildCredential,
  createTestCiCredential,
  createTestDeployment,
  createTestProject,
  createTestUser,
  MemoryKVNamespace,
  mockCfApi,
  setupEnv,
  stageUploadedAsset,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { insertRunningScan, saveSecurityPolicy, securityBindings } from './security-fixtures.ts';
import { appModules, withoutSourcesContent } from './security-input-fixtures.ts';

let env: TestEnv;
let send: ReturnType<typeof vi.fn>;
let queuedEnv: ApiEnv['Bindings'];
let user: Awaited<ReturnType<typeof createTestUser>>;
let project: Awaited<ReturnType<typeof createTestProject>>;
const bytes = new TextEncoder().encode('<h1>durable</h1>');
const hash = computeAssetHash(bytes.slice().buffer, '/index.html');

beforeAll(async () => {
  env = await setupEnv();
  await env.db.execute(sql`CREATE TABLE IF NOT EXISTS __void_platform_installation (
    singleton boolean PRIMARY KEY, installation_id text NOT NULL,
    ownership_nonce text NOT NULL DEFAULT 'durable-ownership-fixture',
    lifecycle_manifest jsonb NOT NULL
  )`);
});
afterAll(async () => {
  await env.db.execute(sql`DROP TABLE IF EXISTS __void_platform_installation`);
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  await env.db.execute(sql`DELETE FROM __void_platform_installation`);
  // The API keeps its read of the disabled flag per routing binding for a few seconds.
  env.ROUTING = new MemoryKVNamespace() as unknown as KVNamespace;
  send = vi.fn(async () => {});
  queuedEnv = { ...env, DEPLOYMENTS_QUEUE: { send } } as unknown as ApiEnv['Bindings'];
  user = await createTestUser(env.db);
  project = await createTestProject(env.db, user.id);
  await stageUploadedAsset(env, project.id, hash, bytes);
  mockCfApi();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function payload() {
  return {
    manifest: {
      version: 3,
      assetManifestVersion: 2,
      bindings: {},
      type: 'spa',
      assetConfig: { not_found_handling: 'single-page-application' },
    },
    assetManifest: { '/index.html': { blake3: hash, md5: 'b'.repeat(32), size: bytes.byteLength } },
    source: 'manual',
    commit: null,
    preflight: null,
  };
}

async function requestDeploy(
  key: string = crypto.randomUUID(),
  body: unknown = payload(),
  jwt = user.jwt,
) {
  return app.fetch(
    new Request(`https://api.test/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        'content-type': 'application/json',
        'x-void-deploy-idempotency-key': key,
      },
      body: JSON.stringify(body),
    }),
    queuedEnv,
  );
}

async function post(...request: Parameters<typeof requestDeploy>) {
  const response = await requestDeploy(...request);
  // Disconnect every observer immediately. Durable execution must not rely on
  // consuming this response, and no polling timers should escape the test.
  await response.body?.cancel();
  return response;
}

async function admit(key = crypto.randomUUID(), jwt = user.jwt) {
  const response = await post(key, payload(), jwt);
  expect(response.status).toBe(200);
  const id = response.headers.get('x-void-deployment-id');
  expect(id).toMatch(/^dpl_/);
  return id!;
}

function delivery(id: string) {
  const ack = vi.fn();
  const retry = vi.fn();
  const batch = {
    queue: 'void-deployments',
    messages: [{ body: { deploymentId: id }, ack, retry }],
  } as unknown as MessageBatch<unknown>;
  return { batch, ack, retry };
}

async function run(id: string) {
  const message = delivery(id);
  await processDeploymentBatch(message.batch, queuedEnv);
  return message;
}

async function getEvents(
  id: string,
  since: string | number = 0,
  jwt = user.jwt,
  targetProject = project.id,
) {
  return app.fetch(
    new Request(
      `https://api.test/projects/${targetProject}/deployments/${id}/events?since=${since}`,
      {
        headers: { Authorization: `Bearer ${jwt}` },
      },
    ),
    queuedEnv,
  );
}

const installationId = 'durable-installation-fixture';
const probeToken = 'durable-probe-fixture';

async function checkpoint(status = 'installed', desiredState = 'enabled') {
  queuedEnv.PLATFORM_INSTALLATION_ID = installationId;
  queuedEnv.PLATFORM_HEALTH_PROBE_TOKEN = probeToken;
  await env.db.execute(sql`INSERT INTO __void_platform_installation
    (singleton, installation_id, lifecycle_manifest)
    VALUES (true, ${installationId}, ${JSON.stringify({ status, desiredState })}::jsonb)
    ON CONFLICT (singleton) DO UPDATE SET lifecycle_manifest = excluded.lifecycle_manifest`);
}

function probe(headers: Record<string, string> = {}, bindings = queuedEnv) {
  return app.fetch(
    new Request('https://api.test/__void/platform/deployment-execution', { headers }),
    bindings,
  );
}

describe('durable deployment admission and observation', () => {
  it.each([
    ['static', 'static'],
    ['spa', 'spa'],
    ['void', 'static'],
    ['framework', 'static'],
    ['void', 'worker'],
    ['framework', 'worker'],
  ] as const)(
    'stages one attributed receipt for a %s app before queue delivery',
    async (type, kind) => {
      const body = payload();
      const response = await post(crypto.randomUUID(), {
        ...body,
        manifest: { ...body.manifest, type },
        ...(kind === 'worker' && { workerFiles: { 'index.js': btoa('export default {};') } }),
      });
      expect(response.status).toBe(200);
      const operation = await getDeploymentOperation(
        env.db,
        response.headers.get('x-void-deployment-id')!,
      );
      const staged = await env.STATIC_ASSETS_R2.list({ prefix: operation.input_prefix });
      expect(
        staged.objects.filter(({ key }) => key.includes('/receipt')).map(({ key }) => key),
      ).toEqual([`${operation.input_prefix}receipt-void-platform-${kind}`]);
    },
  );

  it('acknowledges queued work without running it, then publishes the original placeholder after observer disconnect', async () => {
    const id = await admit();
    expect(send).toHaveBeenCalledExactlyOnceWith({ deploymentId: id });
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({
      status: 'queued',
      actor_id: user.id,
      project_id: project.id,
    });
    expect(await env.db.select().from(deployments)).toMatchObject([
      { id, status: 'pending', manifest: null },
    ]);
    expect(await env.ROUTING.get(`slug:${project.slug}`)).toBeNull();
    expect(await countUserDeploymentsToday(env.db, user.id)).toBe(0);

    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    expect(await countUserDeploymentsToday(env.db, user.id)).toBe(1);
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({
      status: 'terminal',
      inputs_deleted: true,
    });
    const page = await (
      await getEvents(id)
    ).json<{
      deploymentId: string;
      terminal: boolean;
      events: Array<{ seq: number; event: DeployEvent }>;
    }>();
    expect(page.deploymentId).toBe(id);
    expect(page.terminal).toBe(true);
    expect(page.events.at(-1)?.event).toMatchObject({ event: 'done', deployment: id });
    expect(await env.db.select().from(projects).where(eq(projects.id, project.id))).toMatchObject([
      { active_deployment_id: id },
    ]);
  });

  it('returns one receipt for replayed input before and after execution', async () => {
    const key = crypto.randomUUID();
    const id = await admit(key);
    expect(await admit(key)).toBe(id);
    expect(send).toHaveBeenCalledOnce();
    await run(id);
    expect(await admit(key)).toBe(id);
    expect(await env.db.select().from(deployments)).toHaveLength(1);
    expect(await env.db.select().from(deploymentOperations)).toHaveLength(1);
    expect(await countUserDeploymentsToday(env.db, user.id)).toBe(1);
  });

  it('rejects an idempotency key reused for different content', async () => {
    const key = crypto.randomUUID();
    const id = await admit(key);
    const response = await post(key, { ...payload(), commit: 'different-commit' });
    expect(response.status).toBe(409);
    expect(send).toHaveBeenCalledOnce();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id }]);
  });

  it('rejects a different request while accepted execution remains queued', async () => {
    const id = await admit();
    const response = await post();
    expect(response.status).toBe(409);
    expect(send).toHaveBeenCalledOnce();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id }]);
  });

  it.each([
    ['provisioning', 'enabled'],
    ['failed', 'enabled'],
    ['installed', 'disabled'],
  ])(
    'closes admission at the authoritative %s/%s checkpoint and drains accepted work while disabled',
    async (status, desiredState) => {
      await checkpoint();
      const id = await admit();
      await checkpoint(status, desiredState);
      const response = await post();
      expect(response.status).toBe(409);
      expect(response.headers.get('x-void-deployment-id')).toBeNull();
      expect(send).toHaveBeenCalledOnce();
      expect(await env.db.select().from(deploymentOperations)).toHaveLength(1);
      expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'pending' }]);

      await env.ROUTING.put(PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE);
      const message = delivery(id);
      await app.queue(message.batch, { ...queuedEnv, PLATFORM_TRAFFIC_STATE: 'staging' });
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
      expect(await getDeploymentOperation(env.db, id)).toMatchObject({ status: 'terminal' });
      expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    },
  );

  it.each([
    [false, 'Deployments are paused for platform maintenance. Retry the deploy later.'],
    [
      true,
      'A rollback of the platform stopped while it waited for deployments, so new deployments fail. Ask an administrator to run `void platform repair`.',
    ],
  ])('says who can open admission again after a killed rollback: %s', async (killed, message) => {
    await checkpoint();
    // Only that wait leaves `provisioning` with a complete operation. An upgrade saves its own first.
    const operation = { phase: killed ? 'complete' : 'preparing' };
    await env.db.execute(sql`UPDATE __void_platform_installation SET lifecycle_manifest =
      ${JSON.stringify({ status: 'provisioning', desiredState: 'enabled', operation })}::jsonb`);
    const response = await requestDeploy();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'deployment_admission_closed', message });
  });

  it('keeps the execution probe private and reports persisted pending work across disablement', async () => {
    await checkpoint();
    const id = await admit();
    expect((await probe()).status).toBe(404);
    expect((await probe({ 'X-Void-Platform-Probe': 'wrong' })).status).toBe(404);
    const headers = { 'X-Void-Platform-Probe': probeToken };
    const enabled = await probe(headers);
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toEqual({
      protocolVersion: 1,
      installationId,
      pendingDeployments: 1,
      admissionClosed: false,
    });
    await checkpoint('installed', 'disabled');
    await env.ROUTING.put(PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE);
    const disabledEnv = { ...queuedEnv, PLATFORM_TRAFFIC_STATE: 'staging' };
    const disabled = await probe(headers, disabledEnv);
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toMatchObject({ pendingDeployments: 1, admissionClosed: true });
    const message = delivery(id);
    await app.queue(message.batch, disabledEnv);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(await (await probe(headers, disabledEnv)).json()).toMatchObject({
      pendingDeployments: 0,
      admissionClosed: true,
    });
  });

  it('requires both installation proof and a signed Access service assertion for the disabled probe', async () => {
    await checkpoint();
    await admit();
    await checkpoint('installed', 'disabled');
    await env.ROUTING.put(PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE);
    await importLegacyAuthentication(env.db, env);
    const issuer = 'https://durable.cloudflareaccess.com';
    await env.db.update(platformAuthSettings).set({
      protection: {
        teamDomain: issuer,
        applications: [{ origin: 'https://api.test', audience: 'durable-api' }],
      },
      admission: { mode: 'company', access: true, connections: [] },
    });
    const pair = await generateKeyPair('RS256', { extractable: true });
    const jwk = {
      ...(await exportJWK(pair.publicKey)),
      alg: 'RS256',
      kid: 'durable-key',
      use: 'sig',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        if (input.toString() === `${issuer}/cdn-cgi/access/certs`) {
          return Response.json({ keys: [jwk] });
        }
        throw new Error('Unexpected outbound request');
      }),
    );
    const assertion = await new SignJWT({ type: 'app', common_name: 'durable.access' })
      .setIssuer(issuer)
      .setAudience('durable-api')
      .setSubject('')
      .setIssuedAt()
      .setExpirationTime('5m')
      .setProtectedHeader({ alg: 'RS256', kid: 'durable-key' })
      .sign(pair.privateKey);
    const bindings = { ...queuedEnv, PLATFORM_TRAFFIC_STATE: 'staging' };
    expect((await probe({ 'X-Void-Platform-Probe': probeToken }, bindings)).status).toBe(403);
    const response = await probe(
      {
        'X-Void-Platform-Probe': probeToken,
        'Cf-Access-Jwt-Assertion': assertion,
      },
      bindings,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ pendingDeployments: 1, admissionClosed: true });
    expect((await probe({ 'Cf-Access-Jwt-Assertion': assertion }, bindings)).status).toBe(503);
  });

  it.each(['terminal', 'deleted'] as const)(
    'fences new deploy, rollback, and deletion when the receipt is unfinished but its candidate is %s',
    async (candidate) => {
      const target = await createTestDeployment(env.db, project.id);
      await env.db.update(deployments).set({ retained: true }).where(eq(deployments.id, target.id));
      const id = await admit();
      if (candidate === 'terminal') {
        await env.db.update(deployments).set({ status: 'failed' }).where(eq(deployments.id, id));
      } else {
        await env.db.delete(deployments).where(eq(deployments.id, id));
      }
      const previousProject = await env.db
        .select()
        .from(projects)
        .where(eq(projects.id, project.id));
      const previousDeployments = await env.db.select().from(deployments);
      const routing = JSON.stringify({ workerName: 'retained-worker-fixture' });
      await env.ROUTING.put(project.slug, routing);
      const provider = mockCfApi();
      const fresh = await post();
      expect(fresh.status).toBe(409);
      expect(fresh.headers.get('x-void-deployment-id')).toBeNull();
      const rollback = await app.fetch(
        new Request(`https://api.test/projects/${project.id}/rollback`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ deploymentId: target.id }),
        }),
        queuedEnv,
      );
      expect(rollback.status).toBe(409);
      expect(await rollback.json()).toMatchObject({
        error: 'deployment_in_progress',
        deployment: id,
      });
      const deleted = await app.fetch(
        new Request(`https://api.test/projects/${project.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${user.jwt}` },
        }),
        queuedEnv,
      );
      expect(deleted.status).toBe(409);
      expect(await deleted.json()).toMatchObject({
        error: 'project_operation_in_progress',
        message: expect.stringMatching(/deploy/i),
      });
      expect(await env.db.select().from(projects).where(eq(projects.id, project.id))).toEqual(
        previousProject,
      );
      expect(await env.db.select().from(deployments)).toEqual(previousDeployments);
      expect(await getDeploymentOperation(env.db, id)).toMatchObject({ status: 'queued' });
      expect(await env.ROUTING.get(project.slug)).toBe(routing);
      expect(send).toHaveBeenCalledOnce();
      expect(provider).not.toHaveBeenCalled();
    },
  );

  it('excludes durable work from the legacy stale reaper while failing an old legacy deployment', async () => {
    const id = await admit();
    const legacyProject = await createTestProject(env.db, user.id);
    const legacy = await createTestDeployment(env.db, legacyProject.id, 'pending');
    await env.db.update(deployments).set({ updated_at: sql`now() - interval '2 hours'` });
    expect(await failStaleDeployments(env.db)).toBe(1);
    expect(await env.db.select().from(deployments).where(eq(deployments.id, id))).toMatchObject([
      { id, status: 'pending' },
    ]);
    expect(
      await env.db.select().from(deployments).where(eq(deployments.id, legacy.id)),
    ).toMatchObject([{ id: legacy.id, status: 'failed', error_message: 'timed out' }]);
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({ status: 'queued' });
  });

  it('survives a missing Queue send acknowledgement through the committed outbox', async () => {
    send.mockRejectedValueOnce(new Error('Queue acknowledgement lost'));
    const id = await admit();
    await env.db
      .update(deploymentOperations)
      .set({ next_dispatch_at: new Date(Date.now() - 1000).toISOString() })
      .where(eq(deploymentOperations.id, id));
    await dispatchPendingDeployments(queuedEnv, env.db);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({ status: 'queued' });
    expect((await run(id)).ack).toHaveBeenCalledOnce();
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({ status: 'terminal' });
  });

  it('redispatches the durable outbox on a disabled installation fast tick while skipping application maintenance', async () => {
    await checkpoint();
    send.mockRejectedValueOnce(new Error('Queue acknowledgement lost'));
    const id = await admit();
    await env.db
      .update(deploymentOperations)
      .set({
        next_dispatch_at: sql`now() - interval '1 second'`,
      })
      .where(eq(deploymentOperations.id, id));
    await checkpoint('installed', 'disabled');
    await env.ROUTING.put(PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE);
    // The same store under another binding: the API keeps its read of the flag per binding for
    // a few seconds, and the admission above read it while the platform was enabled.
    const routing: KVNamespace = Object.create(env.ROUTING);
    const cleanupSpy = vi.spyOn(cleanup, 'reconcileProjectCleanupJobs');
    const provider = mockCfApi();
    await app.scheduled(
      {
        cron: FAST_CRON,
        scheduledTime: Date.now(),
        noRetry() {},
      },
      { ...queuedEnv, ROUTING: routing },
      {} as ExecutionContext,
    );
    expect(send).toHaveBeenNthCalledWith(2, { deploymentId: id });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({ status: 'queued' });
    expect(await env.ROUTING.get(PLATFORM_DISABLED_KEY)).toBe(PLATFORM_DISABLED_VALUE);
    expect(await env.ROUTING.get(project.slug)).toBeNull();
    expect(cleanupSpy).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it('marks only the final cursor page terminal, and keeps a completed receipt readable', async () => {
    const id = await admit();
    const events = Array.from({ length: 100 }, (_, index) => ({
      seq: index + 1,
      event: { event: 'worker_readiness' } as DeployEvent,
    }));
    const done: DeployEvent = {
      event: 'done',
      deployment: id,
      url: 'https://app.test',
      urls: [],
      assets: 1,
      workers: 0,
    };
    events.push({ seq: 101, event: done });
    await env.db
      .update(deploymentOperations)
      .set({ events, last_seq: 101, status: 'terminal' })
      .where(eq(deploymentOperations.id, id));
    const first = await (
      await getEvents(id)
    ).json<{
      events: Array<unknown>;
      lastSeq: number;
      terminal: boolean;
    }>();
    expect(first.events).toHaveLength(100);
    expect(first).toMatchObject({ lastSeq: 100, terminal: false });
    expect(await (await getEvents(id, 100)).json()).toMatchObject({
      events: [{ seq: 101, event: done }],
      lastSeq: 101,
      terminal: true,
    });
    expect(await (await getEvents(id, 101)).json()).toMatchObject({
      events: [],
      lastSeq: 101,
      terminal: true,
    });
  });

  it.each(['queued', 'running', 'recovering'] as const)(
    'reports %s execution and recovery timing to deployment observers',
    async (status) => {
      const id = await admit();
      const recoveryAt = new Date(Date.now() + 18 * 60_000).toISOString();
      const started = status !== 'queued';
      await env.db
        .update(deploymentOperations)
        .set({
          status,
          lease_expires_at: started
            ? sql`${recoveryAt}::timestamptz AT TIME ZONE current_setting('TimeZone')`
            : null,
          events: started
            ? [{ seq: 1, event: { event: 'queue_setup', queues: ['demo-queue'] } }]
            : [],
          last_seq: started ? 1 : 0,
        })
        .where(eq(deploymentOperations.id, id));
      const page = await (await getEvents(id, started ? 1 : 0)).json();
      expect(page).toMatchObject({
        events: [],
        terminal: false,
        heartbeat: {
          event: 'heartbeat',
          deploymentId: id,
          status,
          step: status === 'recovering' ? 'recovery' : started ? 'queue_setup' : 'queued',
          ...(started && { recoveryAt }),
        },
      });
    },
  );

  it('reports execution state in a streamed receipt heartbeat', async () => {
    const id = await admit();
    const response = execution.deploymentReceiptResponse(env.db, id);
    const reader = response.body!.getReader();
    try {
      const first = await reader.read();
      expect(JSON.parse(new TextDecoder().decode(first.value))).toEqual({
        event: 'heartbeat',
        deploymentId: id,
        step: 'queued',
        status: 'queued',
      });
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  });

  it.each(['running', 'terminal'] as const)('reads a month-old %s receipt', async (status) => {
    const id = await admit();
    await env.db
      .update(deploymentOperations)
      .set({ status, progress_at: sql`LOCALTIMESTAMP - interval '30 days'` })
      .where(eq(deploymentOperations.id, id));
    const response = await getEvents(id, 0);
    expect(response.status).toBe(200);
    const page = await response.json<{ terminal: boolean; heartbeat?: { quietMs: number } }>();
    expect(page.terminal).toBe(status === 'terminal');
    if (status === 'running') {
      expect(page.heartbeat?.quietMs).toBeGreaterThanOrEqual(30 * 86_400_000);
    }
  });

  it('reports the executor step and how long it has been quiet without storing heartbeats', async () => {
    const id = await admit();
    const ownerId = crypto.randomUUID();
    await env.db
      .update(deploymentOperations)
      .set({ owner_id: ownerId, status: 'running' })
      .where(eq(deploymentOperations.id, id));
    const heartbeat = async () =>
      execution.deploymentEventPage(await getDeploymentOperation(env.db, id), 0);

    await execution.appendDeploymentEvent(env.db, id, ownerId, {
      event: 'heartbeat',
      step: 'worker_upload',
    });
    const fresh = await heartbeat();
    expect(fresh.events).toEqual([]);
    expect(fresh.heartbeat).toMatchObject({ step: 'worker_upload', status: 'running' });
    expect(fresh.heartbeat?.quietMs).toBeGreaterThanOrEqual(0);
    expect(fresh.heartbeat?.quietMs).toBeLessThan(5000);

    await env.db
      .update(deploymentOperations)
      .set({ progress_at: sql`LOCALTIMESTAMP - interval '2 minutes'` })
      .where(eq(deploymentOperations.id, id));
    // An executor that lost the lease cannot claim the run is alive.
    await execution.appendDeploymentEvent(env.db, id, crypto.randomUUID(), {
      event: 'heartbeat',
      step: 'prerender',
    });
    const quiet = await heartbeat();
    expect(quiet.heartbeat?.step).toBe('worker_upload');
    expect(quiet.heartbeat?.quietMs).toBeGreaterThanOrEqual(120_000);
    expect(quiet.heartbeat?.quietMs).toBeLessThan(130_000);
  });

  it('protects observation with project authorization and rejects a receipt under another owned project', async () => {
    const id = await admit();
    const other = await createTestUser(env.db, 'other-observer');
    const ownedProject = await createTestProject(env.db, user.id);
    const unauthenticated = await app.fetch(
      new Request(`https://api.test/projects/${project.id}/deployments/${id}/events`),
      queuedEnv,
    );
    expect(unauthenticated.status).toBe(401);
    expect((await getEvents(id, 0, other.jwt)).status).toBe(403);
    expect((await getEvents(id, 0, user.jwt, ownedProject.id)).status).toBe(404);
    expect((await getEvents('dpl_missing')).status).toBe(404);
  });

  it.each(['-1', '1.5', 'NaN', '9007199254740992'])(
    'rejects invalid event cursor %s',
    async (cursor) => {
      const id = await admit();
      expect((await getEvents(id, cursor)).status).toBe(400);
    },
  );

  it('keeps the no-op operation receipt after deleting its placeholder, returning the existing active result', async () => {
    const put = vi.spyOn(env.STATIC_ASSETS_R2, 'put');
    const activeId = await admit();
    await run(activeId);
    const noOpId = await admit();
    expect(noOpId).not.toBe(activeId);
    const message = await run(noOpId);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await env.db.select().from(deployments)).toMatchObject([
      { id: activeId, status: 'live' },
    ]);
    expect(await getDeploymentOperation(env.db, noOpId)).toMatchObject({ status: 'terminal' });
    const page = await (
      await getEvents(noOpId)
    ).json<{
      deploymentId: string;
      events: Array<{ event: DeployEvent }>;
    }>();
    expect(page.deploymentId).toBe(noOpId);
    expect(page.events.at(-1)?.event).toMatchObject({ event: 'done', deployment: activeId });
    expect(await countUserDeploymentsToday(env.db, user.id)).toBe(1);
    const receiptKeys = put.mock.calls
      .map(([key]) => key)
      .filter((key) => key.endsWith('/receipt-void-platform-spa'));
    expect(receiptKeys).toHaveLength(2);
    expect(new Set(receiptKeys).size).toBe(2);
    for (const key of receiptKeys) {
      expect(await env.STATIC_ASSETS_R2.get(key)).toBeNull();
    }
  });
});

describe('durable execution claim and revocation', () => {
  it('retries a returned recovery cleanup failure after one minute without reexecuting the deployment', async () => {
    const id = await admit();
    await env.db
      .update(deployments)
      .set({
        status: 'uploading',
        manifest: JSON.stringify({ version: 3, type: 'worker', bindings: {} }),
      })
      .where(eq(deployments.id, id));
    await env.db
      .update(deploymentOperations)
      .set({ status: 'running', lease_expires_at: sql`now() - interval '1 second'` })
      .where(eq(deploymentOperations.id, id));
    const execute = vi.spyOn(deploy, 'executeQueuedDeployment');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', provider);
    const first = await run(id);
    expect(first.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(first.ack).not.toHaveBeenCalled();
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation).toMatchObject({ status: 'recovering', inputs_deleted: false });
    expect(Date.parse(operation.lease_expires_at!)).toBeGreaterThan(Date.now());
    expect(Date.parse(operation.lease_expires_at!)).toBeLessThan(Date.now() + 2 * 60_000);
    expect((await env.db.select().from(deployments))[0]?.status).toBe('canceling');
    expect(log).toHaveBeenCalledWith(
      '[deployment-execution] execution/reconciliation interrupted',
      expect.objectContaining({
        deploymentId: id,
        error: expect.objectContaining({ message: expect.stringContaining('cleanup failed') }),
      }),
    );
    await env.db
      .update(deploymentOperations)
      .set({ lease_expires_at: sql`now() - interval '1 second'` })
      .where(eq(deploymentOperations.id, id));
    provider.mockImplementation(async () => new Response(null, { status: 404 }));
    const second = await run(id);
    expect(second.ack).toHaveBeenCalledOnce();
    expect(second.retry).not.toHaveBeenCalled();
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({
      status: 'terminal',
      inputs_deleted: true,
    });
    expect((await env.db.select().from(deployments))[0]?.status).toBe('failed');
    expect(execute).not.toHaveBeenCalled();
    expect(provider.mock.calls).toHaveLength(2);
  });

  it('does not shorten a replacement recovery owner lease after losing its claim', async () => {
    const id = await admit();
    await env.db
      .update(deploymentOperations)
      .set({ status: 'running', lease_expires_at: sql`now() - interval '1 second'` })
      .where(eq(deploymentOperations.id, id));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(recovery, 'settleExpiredDeployment').mockImplementationOnce(async () => {
      await env.db
        .update(deploymentOperations)
        .set({ owner_id: 'replacement-owner', lease_expires_at: sql`now() + interval '5 minutes'` })
        .where(eq(deploymentOperations.id, id));
      throw new Error('Recovery ownership changed');
    });
    expect((await run(id)).retry).toHaveBeenCalledOnce();
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation?.owner_id).toBe('replacement-owner');
    expect(Date.parse(operation.lease_expires_at!)).toBeGreaterThan(Date.now() + 4 * 60_000);
  });

  it('verifies many approved assets concurrently and still rejects a tampered one', async () => {
    const assetManifest: Record<string, { blake3: string; md5: string; size: number }> = {};
    const tampered = 41;
    for (let index = 0; index < 60; index++) {
      const path = `/page-${index}.html`;
      const content = new TextEncoder().encode(`<h1>page ${String(index).padStart(3, '0')}</h1>`);
      const blake3 = computeAssetHash(content.buffer, path);
      assetManifest[path] = { blake3, md5: 'b'.repeat(32), size: content.byteLength };
      const stored = index === tampered ? new TextEncoder().encode('<h1>page xxx</h1>') : content;
      await stageUploadedAsset(env, project.id, blake3, stored, 'approval_test');
    }
    const response = await post(crypto.randomUUID(), { ...payload(), assetManifest });
    expect(response.status).toBe(200);
    const id = response.headers.get('x-void-deployment-id')!;
    const operation = await getDeploymentOperation(env.db, id);
    await env.db
      .update(deploymentOperations)
      .set({ payload: { ...operation.payload, oauthApproval: 'approval_test' } })
      .where(eq(deploymentOperations.id, id));
    // Approval authority has its own coverage; this test is about asset verification.
    vi.spyOn(execution, 'assertDeploymentExecutionAuthority').mockResolvedValue();
    const get = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
    let reading = 0;
    let mostReading = 0;
    vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(
      async (key: string, options?: R2GetOptions) => {
        reading++;
        mostReading = Math.max(mostReading, reading);
        try {
          await new Promise((resolve) => {
            setTimeout(resolve, 1);
          });
          return await get(key, options);
        } finally {
          reading--;
        }
      },
    );

    await run(id);

    expect(mostReading).toBeGreaterThan(1);
    expect((await getDeploymentOperation(env.db, id))?.events.at(-1)?.event).toEqual({
      event: 'error',
      message: 'Uploaded asset differs from the artifact approved on Void.',
      step: 'asset_verify',
    });
  });

  it('rejects admitted work from a collaborator suspended before queued execution', async () => {
    const collaborator = await createTestUser(env.db, 'queued-collaborator');
    await env.db.insert(projectMembers).values({
      project_id: project.id,
      user_id: collaborator.id,
      role: 'collaborator',
      added_by_user_id: user.id,
    });
    const id = await admit(crypto.randomUUID(), collaborator.jwt);
    const stagedOperation = await getDeploymentOperation(env.db, id);
    const receiptKey = `${stagedOperation.input_prefix}receipt-void-platform-spa`;
    expect(await env.STATIC_ASSETS_R2.get(receiptKey)).not.toBeNull();
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({ actor_id: collaborator.id });
    await env.db
      .update(users)
      .set({ suspended_reason: 'admin_suspended' })
      .where(eq(users.id, collaborator.id));
    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'failed' }]);
    expect(await env.ROUTING.get(`slug:${project.slug}`)).toBeNull();
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation).toMatchObject({ status: 'terminal' });
    expect(operation?.events.at(-1)?.event).toMatchObject({
      event: 'error',
      step: 'authorization',
    });
    expect(await env.STATIC_ASSETS_R2.get(receiptKey)).toBeNull();
  });

  it('reconciles a live deployment after terminal journal persistence fails without rerunning execution', async () => {
    const id = await admit();
    const execute = vi.spyOn(deploy, 'executeQueuedDeployment');
    const originalAppend = execution.appendDeploymentEvent;
    const append = vi
      .spyOn(execution, 'appendDeploymentEvent')
      .mockImplementation(async (...args) => {
        if (args[3].event === 'done') {
          throw new Error('Terminal journal acknowledgement lost');
        }
        return originalAppend(...args);
      });
    const first = await run(id);
    expect(first.ack).not.toHaveBeenCalled();
    expect(first.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    const interrupted = await getDeploymentOperation(env.db, id);
    expect(interrupted).toMatchObject({ status: 'running', inputs_deleted: false });
    expect(Date.parse(interrupted.lease_expires_at!)).toBeGreaterThan(Date.now() + 17 * 60_000);
    expect(
      interrupted?.events.some(({ event }) => event.event === 'done' || event.event === 'error'),
    ).toBe(false);
    append.mockImplementation(originalAppend);
    await env.db
      .update(deploymentOperations)
      .set({ lease_expires_at: sql`now() - interval '1 second'` })
      .where(eq(deploymentOperations.id, id));
    const second = await run(id);
    expect(second.ack).toHaveBeenCalledOnce();
    expect(second.retry).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({
      status: 'terminal',
      inputs_deleted: true,
    });
    expect((await getDeploymentOperation(env.db, id))?.events.at(-1)?.event).toMatchObject({
      event: 'done',
      deployment: id,
    });
    expect(await countUserDeploymentsToday(env.db, user.id)).toBe(1);
  });

  it.each(['transient', 'persistent', 'lost acknowledgement'])(
    'settles a queued Worker deployment after a %s intermediate progress failure',
    async (failure) => {
      const migrations = {
        dialect: 'sqlite',
        pending: 1,
        protocolVersion: 2,
        classifierVersion: 1,
        migrationListHash: `sha256:${'1'.repeat(64)}`,
        stability: 'stable',
      };
      const migrate = vi.fn(() =>
        Response.json({
          ok: true,
          migrations: [{ name: '001_create_table.sql', applied: true, durationMs: 1 }],
        }),
      );
      queuedEnv.DISPATCH = {
        get: () => ({
          fetch: async (request: Request) => {
            const pathname = new URL(request.url).pathname;
            if (pathname === '/__void/migrate/capabilities') {
              return Response.json({
                ...migrations,
                destructiveValidation: 'passed',
                endpoints: {
                  app: '/__void/migrate/app',
                  reconcile: '/__void/migrate/app/attempt/:attemptId',
                },
              });
            }
            if (pathname === '/__void/migrate/app') {
              return migrate();
            }
            if (pathname === '/__void/ready') {
              return Response.json({ ready: true });
            }
            return new Response('<h1>durable</h1>', {
              headers: { 'content-type': 'text/html' },
            });
          },
        }),
      } as unknown as DispatchNamespace;
      const response = await post(crypto.randomUUID(), {
        ...payload(),
        manifest: {
          version: 3,
          assetManifestVersion: 2,
          bindings: { d1: ['DB'] },
          type: 'void',
          queues: [{ name: 'demo-queue', bindingName: 'QUEUE_DEMO_QUEUE' }],
          revalidate: 60,
          prerender: ['/'],
          migrations,
        },
        workerFiles: { 'index.js': btoa('export default {};') },
      });
      expect(response.status).toBe(200);
      const id = response.headers.get('x-void-deployment-id')!;
      const execute = vi.spyOn(deploy, 'executeQueuedDeployment');
      const originalAppend = execution.appendDeploymentEvent;
      let failures = 0;
      vi.spyOn(execution, 'appendDeploymentEvent').mockImplementation(async (...args) => {
        if (args[3].event === 'prerender' && (failure === 'persistent' || failures === 0)) {
          failures++;
          if (failure === 'lost acknowledgement') {
            await originalAppend(...args);
          }
          throw new Error('Intermediate progress write interrupted');
        }
        return originalAppend(...args);
      });

      const first = await run(id);
      expect(first.ack).toHaveBeenCalledOnce();
      expect(first.retry).not.toHaveBeenCalled();
      const operation = await getDeploymentOperation(env.db, id);
      expect(operation).toMatchObject({ status: 'terminal', inputs_deleted: true });
      expect(operation?.events.at(-1)?.event).toMatchObject({ event: 'done', deployment: id });
      expect(operation?.events.some(({ event }) => event.event === 'prerender_done')).toBe(true);
      if (failure === 'transient') {
        expect(operation?.events.some(({ event }) => event.event === 'prerender')).toBe(true);
      }
      expect(failures).toBeGreaterThan(0);
      const duplicate = await run(id);
      expect(duplicate.ack).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      expect(migrate).toHaveBeenCalledOnce();
      expect(await countUserDeploymentsToday(env.db, user.id)).toBe(1);
    },
  );

  it.each([
    { leftMs: 120_000, outcome: 'live' },
    { leftMs: 20_000, outcome: 'failed' },
  ])('limits a migration to the $leftMs ms left in the run', async ({ leftMs, outcome }) => {
    const migrations = {
      dialect: 'sqlite',
      pending: 1,
      protocolVersion: 2,
      classifierVersion: 1,
      migrationListHash: `sha256:${'1'.repeat(64)}`,
      stability: 'stable',
    };
    const now = Date.now.bind(Date);
    let offset = 0;
    const timers = vi.spyOn(globalThis, 'setTimeout');
    let appTimeoutMs: number | undefined;
    queuedEnv.DISPATCH = {
      get: () => ({
        fetch: async (request: Request) => {
          const pathname = new URL(request.url).pathname;
          if (pathname === '/__void/ready') {
            // A long Worker upload left this much of the run.
            offset = DEPLOYMENT_INVOCATION_MS - DEPLOYMENT_COMPENSATION_RESERVE_MS - leftMs;
            return Response.json({ ready: true });
          }
          if (pathname === '/__void/migrate/capabilities') {
            return Response.json({
              ...migrations,
              destructiveValidation: 'passed',
              endpoints: {
                app: '/__void/migrate/app',
                reconcile: '/__void/migrate/app/attempt/:attemptId',
              },
            });
          }
          if (pathname === '/__void/migrate/app') {
            // The app request's deadline was the last timer created.
            appTimeoutMs = timers.mock.calls.at(-1)?.[1];
            return Response.json({
              ok: true,
              migrations: [{ name: '001_create_table.sql', applied: true, durationMs: 1 }],
            });
          }
          return new Response('<h1>durable</h1>', { headers: { 'content-type': 'text/html' } });
        },
      }),
    } as unknown as DispatchNamespace;
    const response = await post(crypto.randomUUID(), {
      ...payload(),
      manifest: {
        version: 3,
        assetManifestVersion: 2,
        bindings: { d1: ['DB'] },
        type: 'void',
        migrations,
      },
      workerFiles: { 'index.js': btoa('export default {};') },
    });
    const id = response.headers.get('x-void-deployment-id')!;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);

    await run(id);

    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: outcome }]);
    if (outcome === 'live') {
      expect(appTimeoutMs).toBeLessThanOrEqual(leftMs);
      expect(appTimeoutMs).toBeGreaterThan(leftMs - 10_000);
    } else {
      expect(appTimeoutMs).toBeUndefined();
      expect((await getDeploymentOperation(env.db, id))?.events.at(-1)?.event).toEqual({
        event: 'error',
        message: MIGRATION_OUT_OF_TIME,
        step: 'migration',
      });
    }
  });

  it.each(['snapshot', 'update'])(
    'bounds a stalled queue consumer %s and preserves the live deployment',
    async (stalledAt) => {
      queuedEnv.DISPATCH = {
        get: () => ({ fetch: async () => Response.json({ ready: true }) }),
      } as unknown as DispatchNamespace;
      const workerPayload = (maxBatchSize: number) => ({
        ...payload(),
        manifest: {
          version: 3,
          assetManifestVersion: 2,
          bindings: {},
          type: 'void',
          queues: [{ name: 'demo-queue', bindingName: 'QUEUE_DEMO_QUEUE', maxBatchSize }],
        },
        workerFiles: { 'index.js': btoa('export default {};') },
      });
      const first = await post(crypto.randomUUID(), workerPayload(7));
      const liveId = first.headers.get('x-void-deployment-id')!;
      expect((await run(liveId)).ack).toHaveBeenCalledOnce();
      const queueKey = `queue:${project.id.toLowerCase().replaceAll('_', '-')}-demo-queue`;
      const liveRoute = await env.ROUTING.get(queueKey);
      const consumer = {
        consumer_id: 'consumer',
        script: 'void-dispatch',
        type: 'worker',
        settings: { batch_size: 7 },
      };
      mockCfApi({
        listQueueConsumers: () => cfSuccess([consumer]),
        addQueueConsumer: () =>
          Response.json(
            { success: false, errors: [{ code: 100, message: 'queue already has a consumer' }] },
            { status: 400 },
          ),
        updateQueueConsumer: (_url, init) => {
          consumer.settings = JSON.parse(String(init!.body)).settings;
          return cfSuccess(consumer);
        },
      });
      const second = await post(crypto.randomUUID(), workerPayload(1));
      const id = second.headers.get('x-void-deployment-id')!;
      const provider = globalThis.fetch;
      let release: (() => void) | undefined;
      let notify!: () => void;
      const reached = new Promise<void>((resolve) => {
        notify = resolve;
      });
      let stalled = false;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (...args: Parameters<typeof fetch>) => {
          const response = await provider(...args);
          const method = args[1]?.method ?? 'GET';
          if (
            !stalled &&
            String(args[0]).includes('/consumers') &&
            method === (stalledAt === 'snapshot' ? 'GET' : 'PUT')
          ) {
            stalled = true;
            return new Promise<Response>((resolve, reject) => {
              release = () => resolve(response);
              args[1]?.signal?.addEventListener('abort', () => reject(args[1]!.signal!.reason), {
                once: true,
              });
              notify();
            });
          }
          return response;
        }),
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let settled = false;
      const processing = run(id).then((result) => {
        settled = true;
        return result;
      });
      try {
        await reached;
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(settled).toBe(true));
        const result = await processing;
        expect(result.ack).toHaveBeenCalledOnce();
        expect(result.retry).not.toHaveBeenCalled();
        expect(await getProject(env.db, project.id)).toMatchObject({
          active_deployment_id: liveId,
        });
        expect(await env.ROUTING.get(queueKey)).toBe(liveRoute);
        expect(consumer.settings).toEqual({ batch_size: 7 });
        const operation = await getDeploymentOperation(env.db, id);
        expect(operation?.status).toBe('terminal');
        expect(operation?.events.at(-1)?.event).toMatchObject({
          event: 'error',
          step: 'queue_setup',
        });
        expect((await post(crypto.randomUUID(), workerPayload(1))).status).toBe(200);
      } finally {
        vi.useRealTimers();
        release?.();
        await processing;
      }
    },
  );

  it('stages Worker bytes before acknowledgement and executes the verified modules after disconnect', async () => {
    queuedEnv.DISPATCH = {
      get: () => ({ fetch: async () => Response.json({ ready: true }) }),
    } as unknown as DispatchNamespace;
    const worker = 'export default { fetch() { return new Response("durable"); } }';
    const uploadedModules: Array<string> = [];
    mockCfApi({
      uploadWorker: async (_url, init) => {
        const module = (init!.body as FormData).get('index.js') as File;
        uploadedModules.push(await module.text());
        return cfSuccess({});
      },
    });
    const response = await post(crypto.randomUUID(), {
      ...payload(),
      manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'void' },
      workerFiles: { 'index.js': btoa(worker) },
    });
    expect(response.status).toBe(200);
    const id = response.headers.get('x-void-deployment-id')!;
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation?.payload.body).not.toHaveProperty('workerFiles');
    expect(operation?.payload.modules).toMatchObject([{ name: 'index.js' }]);
    const moduleKey = operation.payload.modules[0].key;
    const staged = await env.STATIC_ASSETS_R2.get(moduleKey);
    expect(new TextDecoder().decode(await staged!.arrayBuffer())).toBe(worker);
    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    expect(uploadedModules).toEqual([worker]);
    expect((await getDeploymentOperation(env.db, id))?.events.at(-1)?.event).toMatchObject({
      event: 'done',
      deployment: id,
      workers: 1,
    });
    expect(await env.STATIC_ASSETS_R2.get(moduleKey)).toBeNull();
  });

  describe('with apps and callers', () => {
    type AppCallUpload = { bindings: Array<{ name: string; props?: unknown }> };
    const uploads: Array<AppCallUpload> = [];

    async function admitAppCalls(key: string = crypto.randomUUID()): Promise<string> {
      uploads.length = 0;
      queuedEnv.DISPATCH = {
        get: () => ({ fetch: async () => Response.json({ ready: true }) }),
      } as unknown as DispatchNamespace;
      mockCfApi({
        uploadWorker: async (_url, init) => {
          const metadata = (init!.body as FormData).get('metadata') as Blob;
          uploads.push(JSON.parse(await metadata.text()) as AppCallUpload);
          return cfSuccess({});
        },
      });
      const response = await post(key, {
        ...payload(),
        manifest: {
          version: 16,
          assetManifestVersion: 2,
          bindings: {},
          type: 'void',
          apps: { inbox: { project: 'inbox-prod' } },
          callers: { inbox: { project: 'inbox-prod' } },
          appCallRoutes: [{ pattern: '/api/items', apps: ['inbox'] }],
        },
        workerFiles: { 'index.js': btoa('export default { fetch() { return new Response(); } }') },
      });
      expect(response.status).toBe(200);
      return response.headers.get('x-void-deployment-id')!;
    }

    const routing = () => env.ROUTING.get<Record<string, unknown>>(`slug:${project.slug}`, 'json');

    it('binds and allows the projects it was accepted with', async () => {
      const inbox = await createTestProject(env.db, user.id, 'inbox-prod');
      await run(await admitAppCalls());
      expect(uploads[0]?.bindings.find(({ name }) => name === '__VOID_APP_INBOX')?.props).toEqual({
        caller: project.id,
        target: { projectId: inbox.id, slug: 'inbox-prod' },
      });
    });

    it('fails when a project it names was replaced before the queue ran it', async () => {
      const inbox = await createTestProject(env.db, user.id, 'inbox-prod');
      const id = await admitAppCalls();
      await deleteProjectCascade(env.db, inbox.id);
      const replacement = await createTestProject(env.db, user.id, 'inbox-prod');
      expect(replacement.id).not.toBe(inbox.id);
      const message = await run(id);
      expect(message.ack).toHaveBeenCalledOnce();
      expect(uploads).toEqual([]);
      expect(await routing()).toBeNull();
      expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'failed' }]);
      const events = (await getDeploymentOperation(env.db, id))?.events.map(({ event }) => event);
      expect(JSON.stringify(events)).toContain('was deleted or replaced after this deploy');
    });

    it.each(['before', 'after'])(
      'returns the receipt of the same request once a project it names is gone, %s it ran',
      async (when) => {
        const inbox = await createTestProject(env.db, user.id, 'inbox-prod');
        const key = crypto.randomUUID();
        const id = await admitAppCalls(key);
        if (when === 'after') {
          await run(id);
          expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
        }
        await deleteProjectCascade(env.db, inbox.id);
        expect(await admitAppCalls(key)).toBe(id);
      },
    );

    it('fails when a project it names was deleted before the queue ran it', async () => {
      const inbox = await createTestProject(env.db, user.id, 'inbox-prod');
      const id = await admitAppCalls();
      await deleteProjectCascade(env.db, inbox.id);
      await run(id);
      expect(uploads).toEqual([]);
      expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'failed' }]);
      const events = (await getDeploymentOperation(env.db, id))?.events.map(({ event }) => event);
      expect(JSON.stringify(events)).toContain('was deleted or replaced after this deploy');
    });
  });

  it('does not upload corrupt staged modules or acknowledge an unknown execution outcome', async () => {
    const response = await post(crypto.randomUUID(), {
      ...payload(),
      manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'void' },
      workerFiles: { 'index.js': btoa('export default {};') },
    });
    const id = response.headers.get('x-void-deployment-id')!;
    const operation = await getDeploymentOperation(env.db, id);
    await env.STATIC_ASSETS_R2.put(operation.payload.modules[0].key, 'corrupted module');
    const message = await run(id);
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'pending' }]);
    expect(await env.ROUTING.get(`slug:${project.slug}`)).toBeNull();
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({
      status: 'running',
      events: [],
    });
  });

  it.each([
    { elapsedMs: 500_000, uploads: 1 },
    { elapsedMs: 560_000, uploads: 0 },
  ])(
    'ends the Worker upload at the run deadline after $elapsedMs ms of the run',
    async ({ elapsedMs, uploads }) => {
      queuedEnv.DISPATCH = {
        get: () => ({ fetch: async () => Response.json({ ready: true }) }),
      } as unknown as DispatchNamespace;
      const now = Date.now.bind(Date);
      let offset = 0;
      let uploadCalls = 0;
      mockCfApi({
        uploadWorker: () => {
          uploadCalls++;
          // The attempt fails after 45 seconds, leaving less than one more
          // attempt before the run deadline.
          offset += 45_000;
          throw new TypeError('fetch failed');
        },
      });
      const response = await post(crypto.randomUUID(), {
        ...payload(),
        manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'void' },
        workerFiles: { 'index.js': btoa('export default {};') },
      });
      const id = response.headers.get('x-void-deployment-id')!;
      const list = env.STATIC_ASSETS_R2.list.bind(env.STATIC_ASSETS_R2);
      vi.spyOn(env.STATIC_ASSETS_R2, 'list').mockImplementation(async (options) => {
        // The run spent this long before it read its staged modules.
        offset ||= elapsedMs;
        return list(options);
      });
      vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);

      await run(id);

      expect(uploadCalls).toBe(uploads);
      expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'failed' }]);
      expect((await getDeploymentOperation(env.db, id))?.events.at(-1)?.event).toMatchObject({
        event: 'error',
        step: 'worker_upload',
        ...(uploads === 0 ? { message: WORKER_UPLOAD_OUT_OF_TIME } : {}),
      });
    },
  );

  it('claims concurrent duplicate Queue messages once and acknowledges later duplicates', async () => {
    const id = await admit();
    const execute = vi.spyOn(deploy, 'executeQueuedDeployment');
    const first = delivery(id);
    const second = delivery(id);
    await Promise.all([
      processDeploymentBatch(first.batch, queuedEnv),
      processDeploymentBatch(second.batch, queuedEnv),
    ]);
    expect(execute).toHaveBeenCalledOnce();
    expect(first.ack).toHaveBeenCalledOnce();
    expect(second.ack).toHaveBeenCalledOnce();
    expect(first.retry).not.toHaveBeenCalled();
    expect(second.retry).not.toHaveBeenCalled();
    expect((await run(id)).ack).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
  });

  it('settles a canceled queued deployment without publishing it', async () => {
    const id = await admit();
    expect(await cancelDeployment(env.db, id)).toMatchObject({ status: 'canceling' });
    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'canceled' }]);
    expect(await env.ROUTING.get(`slug:${project.slug}`)).toBeNull();
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation).toMatchObject({ status: 'terminal' });
    expect(operation?.events.at(-1)?.event).toMatchObject({
      event: 'error',
      step: expect.any(String),
    });
  });

  it('rejects a queued deployment after its durable project credential is revoked', async () => {
    const credentialId = 'credential_queued';
    const { token: jwt } = await createTestCiCredential(env.db, {
      projectId: project.id,
      userId: user.id,
      name: 'queued test',
      expiresAt: new Date(Date.now() + 60 * 60_000),
      id: credentialId,
    });
    const id = await admit(crypto.randomUUID(), jwt);
    expect((await getEvents(id, 0, jwt)).status).toBe(200);
    const otherOwnedProject = await createTestProject(env.db, user.id);
    expect((await getEvents(id, 0, jwt, otherOwnedProject.id)).status).toBe(403);
    await env.db
      .update(projectCredentials)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(projectCredentials.id, credentialId));
    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'failed' }]);
    expect(await env.ROUTING.get(`slug:${project.slug}`)).toBeNull();
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation).toMatchObject({ status: 'terminal' });
    expect(operation?.events.at(-1)?.event).toMatchObject({
      event: 'error',
      step: expect.any(String),
    });
  });

  it('rejects a queued deployment whose bound build was revoked before execution', async () => {
    const build = await createTestBuild(env.db, {
      projectId: project.id,
      userId: user.id,
      status: 'deploying',
    });
    const jwt = await createTestBuildCredential(env.db, {
      projectId: project.id,
      userId: user.id,
      buildId: build.id,
    });
    const id = await admit(crypto.randomUUID(), jwt);
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({ build_id: build.id });
    expect((await getEvents(id, 0, jwt)).status).toBe(200);
    await env.db.update(builds).set({ status: 'cancelled' }).where(eq(builds.id, build.id));
    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'failed' }]);
    expect(await env.ROUTING.get(`slug:${project.slug}`)).toBeNull();
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation).toMatchObject({ status: 'terminal' });
    const reason =
      'This build is no longer active. Start a new build to deploy the current version.';
    expect(await env.db.select().from(deployments)).toMatchObject([{ error_message: reason }]);
    expect(operation?.events.at(-1)?.event).toMatchObject({
      event: 'error',
      message: reason,
      step: 'authorization',
    });
  });

  it('reports the Zero Trust reason when protection changes while a deploy waits', async () => {
    const id = await admit();
    // A Zero Trust flip that lands after admission makes the deploy handler
    // answer 409 when the queued work runs.
    vi.spyOn(zeroTrustRouting, 'resolveProjectZeroTrustRouting').mockRejectedValue(
      new ZeroTrustUnavailableError('The project public exception is still reconciling.'),
    );
    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    const [deployment] = await env.db.select().from(deployments);
    expect(deployment).toMatchObject({ id, status: 'failed' });
    expect(deployment.error_message).toContain(
      'Zero Trust protection for this project is not ready: The project public exception is still reconciling.',
    );
    expect(deployment.error_message).toContain('then retry.');
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation?.events.at(-1)?.event).toMatchObject({
      event: 'error',
      message: deployment.error_message,
      step: 'authorization',
    });
  });

  it('reports why the database connection closed during the cutover', async () => {
    const id = await admit();
    // createDb turns a transaction whose connection closed into this error
    // instead of Drizzle's `Failed query: rollback`.
    vi.spyOn(reconcile, 'reconcileManagedResources').mockRejectedValueOnce(
      new DatabaseConnectionLostError(
        new Error('Connection terminated unexpectedly'),
        new Error('Failed query: select 1\nparams: secret'),
      ),
    );
    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation).toMatchObject({ status: 'terminal' });
    expect(operation?.events.at(-1)?.event).toEqual({
      event: 'error',
      message: 'The database connection closed during a transaction, so it was rolled back',
      causes: ['Connection terminated unexpectedly'],
      step: expect.any(String),
    });
  });
});

describe('durable execution of directly uploaded Worker modules', () => {
  beforeEach(() => {
    queuedEnv.DISPATCH = {
      get: () => ({ fetch: async () => Response.json({ ready: true }) }),
    } as unknown as DispatchNamespace;
  });

  /** What the CLI does: request upload URLs, then PUT each module to its key. */
  async function uploadWorker(files: Record<string, string>) {
    const modules = await Promise.all(
      Object.entries(files).map(async ([name, text]) => {
        const bytes = new TextEncoder().encode(text);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        return {
          name,
          size: bytes.byteLength,
          sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''),
        };
      }),
    );
    const response = await app.fetch(
      new Request(`https://api.test/projects/${project.id}/deploy/worker-upload-urls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ modules }),
      }),
      queuedEnv,
    );
    expect(response.status).toBe(200);
    const { id } = await response.json<{ id: string }>();
    const prefix = `deployment-inputs/${project.id}/${id}/`;
    for (const [index, text] of Object.values(files).entries()) {
      await env.STATIC_ASSETS_R2.put(`${prefix}${index}`, text);
    }
    return { workerInput: { id, modules }, prefix };
  }

  function workerPayload(workerInput: unknown) {
    return {
      ...payload(),
      manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'void' },
      workerInput,
    };
  }

  async function keys(prefix: string) {
    return (await env.STATIC_ASSETS_R2.list({ prefix })).objects.map(({ key }) => key).sort();
  }

  it('records the upload in place as durable input and executes it after disconnect', async () => {
    const worker = 'export default { fetch() { return new Response("uploaded"); } }';
    const uploadedModules: Array<string> = [];
    mockCfApi({
      uploadWorker: async (_url, init) => {
        const module = (init!.body as FormData).get('index.js') as File;
        uploadedModules.push(await module.text());
        return cfSuccess({});
      },
    });
    const { workerInput, prefix } = await uploadWorker({ 'index.js': worker });
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    expect(response.status).toBe(200);
    const id = response.headers.get('x-void-deployment-id')!;
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation?.input_prefix).toBe(prefix);
    expect(operation?.payload.body).not.toHaveProperty('workerInput');
    expect(operation?.payload.modules).toEqual([
      {
        name: 'index.js',
        key: `${prefix}0`,
        digest: workerInput.modules[0].sha256,
        type: 'application/javascript+module',
        size: workerInput.modules[0].size,
      },
    ]);
    // Nothing was copied: the prefix holds the upload and the receipt marker.
    expect(await keys(prefix)).toEqual([`${prefix}0`, `${prefix}receipt-void-platform-worker`]);

    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    expect(uploadedModules).toEqual([worker]);
    expect(await keys(prefix)).toEqual([]);
  });

  it('keeps a retried upload for the operation that owns it', async () => {
    const { workerInput, prefix } = await uploadWorker({ 'index.js': 'export default {};' });
    const key = crypto.randomUUID();
    const first = await post(key, workerPayload(workerInput));
    const id = first.headers.get('x-void-deployment-id')!;
    // A transport retry repeats the request: the same key and the same upload.
    const retry = await post(key, workerPayload(workerInput));
    expect(retry.status).toBe(200);
    expect(retry.headers.get('x-void-deployment-id')).toBe(id);
    expect(await keys(prefix)).toContain(`${prefix}0`);

    // A different deploy cannot claim an upload another operation owns.
    const other = await app.fetch(
      new Request(`https://api.test/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'content-type': 'application/json',
          'x-void-deploy-idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify(workerPayload(workerInput)),
      }),
      queuedEnv,
    );
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({
      error: 'worker_upload_claimed',
      message: 'This Worker upload belongs to another deployment. Run the deploy again.',
    });
    expect(await keys(prefix)).toContain(`${prefix}0`);
    expect(await env.db.select().from(deploymentOperations)).toHaveLength(1);

    expect((await run(id)).ack).toHaveBeenCalledOnce();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    expect(await keys(prefix)).toEqual([]);
  });

  it('returns the receipt for a retry after the operation deleted its upload', async () => {
    const { workerInput, prefix } = await uploadWorker({ 'index.js': 'export default {};' });
    const key = crypto.randomUUID();
    const first = await post(key, workerPayload(workerInput));
    const id = first.headers.get('x-void-deployment-id')!;
    expect((await run(id)).ack).toHaveBeenCalledOnce();
    expect(await getDeploymentOperation(env.db, id)).toMatchObject({
      status: 'terminal',
      inputs_deleted: true,
    });
    expect(await keys(prefix)).toEqual([]);

    // A transport retry can arrive after execution. It gets the original
    // receipt and writes nothing under the deleted upload.
    const retry = await post(key, workerPayload(workerInput));
    expect(retry.status).toBe(200);
    expect(retry.headers.get('x-void-deployment-id')).toBe(id);
    expect(await keys(prefix)).toEqual([]);
    expect(await env.db.select().from(deploymentOperations)).toHaveLength(1);

    // Different input under the same key still needs its own upload.
    const changed = await post(key, { ...workerPayload(workerInput), commit: 'different-commit' });
    expect(changed.status).toBe(400);
    expect(await env.db.select().from(deploymentOperations)).toHaveLength(1);
  });

  it('fails a queued Worker whose stored module changes after admission', async () => {
    const uploaded = vi.fn(async () => cfSuccess({}));
    mockCfApi({ uploadWorker: uploaded });
    const { workerInput, prefix } = await uploadWorker({ 'index.js': 'export default {};' });
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    const id = response.headers.get('x-void-deployment-id')!;
    await env.STATIC_ASSETS_R2.put(`${prefix}0`, 'export default [];');

    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(uploaded).not.toHaveBeenCalled();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'failed' }]);
    expect((await getDeploymentOperation(env.db, id))?.events.at(-1)?.event).toMatchObject({
      event: 'error',
      message: 'Durable deployment input digest mismatch',
    });
  });

  it('sweeps abandoned uploads on installations without the deployment Queue', async () => {
    const stale = `deployment-inputs/${project.id}/${crypto.randomUUID()}/0`;
    const fresh = `deployment-inputs/${project.id}/${crypto.randomUUID()}/0`;
    await env.STATIC_ASSETS_R2.put(stale, 'export default {};');
    await env.STATIC_ASSETS_R2.put(fresh, 'export default {};');
    (
      env.STATIC_ASSETS_R2 as unknown as { setUploadedAt(key: string, uploaded: Date): void }
    ).setUploadedAt(stale, new Date(Date.now() - 25 * 60 * 60 * 1000));
    // An idle fast tick does nothing; a mutating request would have armed it.
    await armFastMaintenance(env);
    await app.scheduled(
      { cron: FAST_CRON, scheduledTime: Date.now(), noRetry() {} },
      env as unknown as ApiEnv['Bindings'],
      {} as ExecutionContext,
    );
    expect(await env.STATIC_ASSETS_R2.head(stale)).toBeNull();
    expect(await env.STATIC_ASSETS_R2.head(fresh)).not.toBeNull();
  });

  it('executes inline input staged before module sizes were recorded', async () => {
    const worker = 'export default { fetch() { return new Response("legacy"); } }';
    const uploadedModules: Array<string> = [];
    mockCfApi({
      uploadWorker: async (_url, init) => {
        const module = (init!.body as FormData).get('index.js') as File;
        uploadedModules.push(await module.text());
        return cfSuccess({});
      },
    });
    const response = await post(crypto.randomUUID(), {
      ...payload(),
      manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'void' },
      workerFiles: { 'index.js': btoa(worker) },
    });
    const id = response.headers.get('x-void-deployment-id')!;
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation?.payload.modules[0]?.size).toBe(worker.length);
    await env.db
      .update(deploymentOperations)
      .set({
        payload: {
          ...operation.payload,
          modules: operation.payload.modules.map(({ size: _size, ...module }) => module),
        },
      })
      .where(eq(deploymentOperations.id, id));

    expect((await run(id)).ack).toHaveBeenCalledOnce();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    expect(uploadedModules).toEqual([worker]);
  });
});

describe('durable execution of modules in the content-addressed store', () => {
  beforeEach(() => {
    queuedEnv.DISPATCH = {
      get: () => ({ fetch: async () => Response.json({ ready: true }) }),
    } as unknown as DispatchNamespace;
  });

  function describeModules(files: Record<string, string>) {
    return Object.entries(files).map(([name, text]) => {
      const bytes = new TextEncoder().encode(text);
      return {
        name,
        size: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        md5: createHash('md5').update(bytes).digest('hex'),
      };
    });
  }

  async function requestStoreUrls(modules: Array<Record<string, unknown>>) {
    return app.fetch(
      new Request(`https://api.test/projects/${project.id}/deploy/worker-upload-urls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ modules, store: true }),
      }),
      queuedEnv,
    );
  }

  /** What a store-aware CLI does: request URLs, then PUT only what is missing. */
  async function uploadToStore(files: Record<string, string>) {
    const modules = describeModules(files);
    const response = await requestStoreUrls(modules);
    expect(response.status).toBe(200);
    const { id, uploads } = await response.json<{
      id: string;
      uploads: Record<string, { url: string; headers: Record<string, string> }>;
    }>();
    for (const [index, text] of Object.values(files).entries()) {
      if (uploads[modules[index].sha256]) {
        await env.STATIC_ASSETS_R2.put(storeKey(modules[index].sha256), text);
      }
    }
    return {
      uploads,
      workerInput: {
        id,
        modules: modules.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
        store: true as const,
      },
    };
  }

  function storeKey(sha256: string) {
    return `worker-modules/${project.id}/${sha256}`;
  }

  function workerPayload(workerInput: unknown) {
    return {
      ...payload(),
      manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'void' },
      workerInput,
    };
  }

  it('presigns only missing hashes, once each, with headers that keep stored modules immutable', async () => {
    const files = { 'index.js': 'export default {};', 'a.js': 'same', 'b.js': 'same' };
    const first = await uploadToStore(files);
    const [index, shared] = describeModules(files);
    expect(Object.keys(first.uploads).sort()).toEqual([index.sha256, shared.sha256].sort());
    const url = first.uploads[index.sha256];
    expect(url.url).toContain(`/worker-modules/${project.id}/${index.sha256}?`);
    expect(url.headers).toEqual({
      'Content-Type': 'application/octet-stream',
      'Content-Md5': createHash('md5').update(files['index.js']).digest('base64'),
      'If-None-Match': '*',
      'Content-Length': String(index.size),
    });

    const next = await uploadToStore({ ...files, 'index.js': 'export default { changed: 1 };' });
    expect(Object.keys(next.uploads)).toEqual([
      describeModules({ 'index.js': 'export default { changed: 1 };' })[0].sha256,
    ]);
  });

  it('rejects store requests without an md5 or with a different store value', async () => {
    const [module] = describeModules({ 'index.js': 'export default {};' });
    const { md5: _md5, ...withoutMd5 } = module;
    expect((await requestStoreUrls([withoutMd5])).status).toBe(400);
    const response = await app.fetch(
      new Request(`https://api.test/projects/${project.id}/deploy/worker-upload-urls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ modules: [module], store: false }),
      }),
      queuedEnv,
    );
    expect(response.status).toBe(400);
  });

  it('runs a deploy from the store and keeps the modules for the next one', async () => {
    const worker = 'export default { fetch() { return new Response("stored"); } }';
    const uploadedModules: Array<string> = [];
    mockCfApi({
      uploadWorker: async (_url, init) => {
        const module = (init!.body as FormData).get('index.js') as File;
        uploadedModules.push(await module.text());
        return cfSuccess({});
      },
    });
    const { workerInput } = await uploadToStore({ 'index.js': worker });
    const sha256 = workerInput.modules[0].sha256;
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    expect(response.status).toBe(200);
    const id = response.headers.get('x-void-deployment-id')!;
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation?.payload.modules).toEqual([
      {
        name: 'index.js',
        key: storeKey(sha256),
        digest: sha256,
        type: 'application/javascript+module',
        size: workerInput.modules[0].size,
      },
    ]);
    // Admission recorded the reference before anything else could collect it.
    expect(
      await (
        await env.STATIC_ASSETS_R2.get(`worker-bundles/${project.id}/${id}/modules.json`)
      )?.json(),
    ).toEqual({ version: 1, modules: [sha256] });
    // An admitted operation protects its modules even without the index.
    await env.STATIC_ASSETS_R2.delete(`worker-bundles/${project.id}/${id}/modules.json`);
    const later = Date.now() + WORKER_MODULE_PROTECTION_MS + 1;
    expect(await collectWorkerModules(env.db, env.STATIC_ASSETS_R2, project.id, later)).toBe(0);
    await writeWorkerModuleIndex(env.STATIC_ASSETS_R2, project.id, id, [sha256]);

    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    expect(uploadedModules).toEqual([worker]);
    expect(await env.STATIC_ASSETS_R2.head(storeKey(sha256))).not.toBeNull();
    // The live deployment's index keeps the module once the operation ends.
    expect(await collectWorkerModules(env.db, env.STATIC_ASSETS_R2, project.id, later)).toBe(0);
    const again = await requestStoreUrls(describeModules({ 'index.js': worker }));
    expect((await again.json<{ uploads: object }>()).uploads).toEqual({});
  });

  it('stores the original sources outside the Worker and keeps them referenced for scans', async () => {
    const worker = 'export default { fetch() { return new Response("scanned"); } }';
    const uploadedNames: Array<string> = [];
    mockCfApi({
      uploadWorker: async (_url, init) => {
        uploadedNames.push(
          ...[...(init!.body as FormData).keys()].filter((key) => key !== 'metadata'),
        );
        return cfSuccess({});
      },
    });
    const [module] = describeModules({ 'index.js': worker });
    const text = JSON.stringify({ version: 1, maps: {} });
    const [scan] = describeModules({ scan: text });
    const originalSources = { size: scan.size, sha256: scan.sha256, md5: scan.md5 };
    const urls = async (body: Record<string, unknown>) =>
      app.fetch(
        new Request(`https://api.test/projects/${project.id}/deploy/worker-upload-urls`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        queuedEnv,
      );
    // Original sources do not count toward Cloudflare's Worker size limit.
    const large = { ...originalSources, size: CLOUDFLARE_WORKER_SIZE_LIMIT_BYTES + 1 };
    expect((await urls({ modules: [module], store: true, originalSources: large })).status).toBe(
      200,
    );
    expect(
      (await urls({ modules: [module], store: true, originalSources: { size: 1 } })).status,
    ).toBe(400);
    const response = await urls({ modules: [module], store: true, originalSources });
    const { id: uploadId, uploads } = await response.json<{
      id: string;
      uploads: Record<string, { headers: Record<string, string> }>;
    }>();
    expect(Object.keys(uploads).sort()).toEqual([module.sha256, scan.sha256].sort());
    expect(uploads[scan.sha256].headers['If-None-Match']).toBe('*');
    await env.STATIC_ASSETS_R2.put(storeKey(module.sha256), worker);
    const workerInput = {
      id: uploadId,
      modules: [{ name: 'index.js', size: module.size, sha256: module.sha256 }],
      store: true as const,
      originalSources: { size: scan.size, sha256: scan.sha256 },
    };

    const unstored = await post(crypto.randomUUID(), {
      ...workerPayload({ ...workerInput, store: undefined }),
    });
    expect(unstored.status).toBe(400);
    // Original sources not stored by admission are asked for like a module.
    const missing = await app.fetch(
      new Request(`https://api.test/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'content-type': 'application/json',
          'x-void-deploy-idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify(workerPayload(workerInput)),
      }),
      queuedEnv,
    );
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({
      error: 'worker_modules_missing',
      missing: [scan.sha256],
    });
    await env.STATIC_ASSETS_R2.put(storeKey(scan.sha256), text);

    const admitted = await post(crypto.randomUUID(), workerPayload(workerInput));
    expect(admitted.status).toBe(200);
    const id = admitted.headers.get('x-void-deployment-id')!;
    const operation = await getDeploymentOperation(env.db, id);
    expect(operation?.payload.originalSources).toEqual({
      key: storeKey(scan.sha256),
      digest: scan.sha256,
      size: scan.size,
    });
    expect(operation?.payload.modules.map((entry) => entry.name)).toEqual(['index.js']);
    expect(
      await (
        await env.STATIC_ASSETS_R2.get(`worker-bundles/${project.id}/${id}/modules.json`)
      )?.json(),
    ).toEqual({
      version: 1,
      modules: [module.sha256, scan.sha256].sort(),
      originalSources: scan.sha256,
    });

    expect((await run(id)).ack).toHaveBeenCalledOnce();
    expect(uploadedNames).toEqual(['index.js']);
    const later = Date.now() + WORKER_MODULE_PROTECTION_MS + 1;
    expect(await collectWorkerModules(env.db, env.STATIC_ASSETS_R2, project.id, later)).toBe(0);
    expect(await env.STATIC_ASSETS_R2.head(storeKey(scan.sha256))).not.toBeNull();
  });

  it("keeps the original sources with a skipped scan's copy, so a later scan reads the files", async () => {
    await saveSecurityPolicy(env, { mode: 'selected' });
    const unscanned = queuedEnv;
    const scanEnv = securityBindings(queuedEnv as unknown as TestEnv);
    queuedEnv = scanEnv as unknown as ApiEnv['Bindings'];
    try {
      const { modules, originalSources } = withoutSourcesContent(appModules('export {}'));
      const { workerInput } = await uploadToStore(modules);
      const [kept] = describeModules({ 'original-sources.json': originalSources });
      await env.STATIC_ASSETS_R2.put(storeKey(kept.sha256), originalSources);
      const admitted = await post(
        crypto.randomUUID(),
        workerPayload({
          ...workerInput,
          originalSources: { size: kept.size, sha256: kept.sha256 },
        }),
      );
      expect(admitted.status).toBe(200);
      const id = admitted.headers.get('x-void-deployment-id')!;
      expect((await run(id)).ack).toHaveBeenCalledOnce();
      // The project is not selected: its scan is skipped and keeps a copy for a later scan.
      const snapshot = `security-scans/${project.id}/${id}/`;
      expect(
        await env.db.select().from(securityScans).where(eq(securityScans.deployment_id, id)),
      ).toMatchObject([{ status: 'skipped', input_r2_key: snapshot }]);

      // A later gate or rescan reads that copy, after the store object is gone.
      await env.STATIC_ASSETS_R2.delete(storeKey(kept.sha256));
      await insertRunningScan(env, 'ss_later', project.id, id, { input_r2_key: snapshot });
      const later = await prepareSecurityScanInputFiles(scanEnv, env.db, 'ss_later', 1);
      expect(
        [...later!.built.sourceIndex.keys()].filter((path) => !path.startsWith('_deploy/')).sort(),
      ).toEqual(['src/routes/users.ts', 'src/server.ts']);
      expect(later!.built.notes).not.toContain('no-source-maps');
    } finally {
      queuedEnv = unscanned;
    }
  });

  it('asks for missing modules again when they disappear before admission', async () => {
    const { workerInput } = await uploadToStore({ 'index.js': 'export default {};' });
    await env.STATIC_ASSETS_R2.delete(storeKey(workerInput.modules[0].sha256));
    const response = await app.fetch(
      new Request(`https://api.test/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'content-type': 'application/json',
          'x-void-deploy-idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify(workerPayload(workerInput)),
      }),
      queuedEnv,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      event: 'error',
      error: 'worker_modules_missing',
      message: '1 Worker module is no longer stored. Upload it again.',
      missing: [workerInput.modules[0].sha256],
    });
    expect(await env.db.select().from(deploymentOperations)).toEqual([]);
  });

  /** Calls `onList` for each listing of this project's store, around the real call. */
  function watchStoreListings(
    onList: (list: () => Promise<R2Objects>) => Promise<R2Objects>,
  ): R2Bucket {
    const r2 = env.STATIC_ASSETS_R2;
    const watched = Object.create(r2) as R2Bucket;
    watched.list = (options) =>
      options?.prefix === `worker-modules/${project.id}/`
        ? onList(() => r2.list(options))
        : r2.list(options);
    return watched;
  }

  it('checks only the deployed modules, so a large store does not slow admission', async () => {
    // An app with a large module store: more objects than one listing page holds.
    const unrelated = Array.from({ length: 1500 }, (_, index) =>
      createHash('sha256').update(`unrelated ${index}`).digest('hex'),
    );
    for (let index = 0; index < unrelated.length; index += 100) {
      await Promise.all(
        unrelated
          .slice(index, index + 100)
          .map((sha256) => env.STATIC_ASSETS_R2.put(storeKey(sha256), 'old')),
      );
    }
    const { workerInput } = await uploadToStore({ 'index.js': 'export default {};' });
    let listings = 0;
    queuedEnv = {
      ...queuedEnv,
      STATIC_ASSETS_R2: watchStoreListings((list) => {
        listings++;
        return list();
      }),
    };
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    expect(response.status).toBe(200);
    // One listing that starts at the module's hash, not one per page of the store.
    expect(listings).toBe(1);
  });

  it('deletes nothing once the collector has lost its project lock', async () => {
    const { workerInput } = await uploadToStore({ 'index.js': 'export default {};' });
    const later = Date.now() + WORKER_MODULE_PROTECTION_MS + 1;
    // The connection drops after the references are read, which releases the lock.
    const dropped = Object.create(env.db) as typeof env.db;
    dropped.transaction = (async (run: (tx: unknown) => Promise<unknown>) =>
      await env.db.transaction(async (tx) => {
        const lost = Object.create(tx) as typeof tx;
        let locks = 0;
        lost.execute = (query: Parameters<typeof tx.execute>[0]) => {
          if (++locks > 1) {
            throw new DatabaseConnectionLostError('connection closed', new Error('closed'));
          }
          return tx.execute(query);
        };
        return await run(lost);
      })) as typeof env.db.transaction;
    await expect(
      collectWorkerModules(dropped, env.STATIC_ASSETS_R2, project.id, later),
    ).rejects.toThrow(DatabaseConnectionLostError);
    expect(await env.STATIC_ASSETS_R2.head(storeKey(workerInput.modules[0].sha256))).not.toBeNull();
    expect(await collectWorkerModules(env.db, env.STATIC_ASSETS_R2, project.id, later)).toBe(1);
  });

  it('collects Worker modules before asset segments after a deploy', async () => {
    mockCfApi({ uploadWorker: async () => cfSuccess({}) });
    const { workerInput } = await uploadToStore({ 'index.js': 'export default {};' });
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    expect(response.status).toBe(200);
    const id = response.headers.get('x-void-deployment-id')!;
    // An abandoned upload whose protection has expired, for segment GC to delete.
    const abandoned = `assets/${project.id}/${'e'.repeat(32)}`;
    await stageUploadedAsset(env, project.id, 'e'.repeat(32), 'abandoned');
    await env.db.execute(
      sql`UPDATE asset_segments SET expires_at = now() - interval '1 second' WHERE key = ${abandoned}`,
    );
    const r2 = env.STATIC_ASSETS_R2;
    const sweeps: Array<'modules' | 'assets'> = [];
    const watched = Object.create(r2) as R2Bucket;
    watched.list = (options) => {
      if (options?.prefix === `worker-modules/${project.id}/` && !options.startAfter) {
        sweeps.push('modules');
      }
      return r2.list(options);
    };
    watched.delete = (keys) => {
      if ((Array.isArray(keys) ? keys : [keys]).includes(abandoned)) {
        sweeps.push('assets');
      }
      return r2.delete(keys);
    };
    queuedEnv = { ...queuedEnv, STATIC_ASSETS_R2: watched };
    expect((await run(id)).ack).toHaveBeenCalledOnce();
    expect(await env.db.select().from(deployments)).toMatchObject([{ id, status: 'live' }]);
    // A run that ends during segment collection has still collected modules.
    expect(sweeps).toEqual(['modules', 'assets']);
    expect(await r2.head(abandoned)).toBeNull();
  });

  /**
   * A presigned PUT as R2 answers it: 412 when a signed condition fails, 400
   * for a body whose MD5 differs, 403 for another length.
   */
  async function presignedPut(
    sha256: string,
    upload: { headers: Record<string, string> },
    text: string,
  ) {
    const r2 = env.STATIC_ASSETS_R2;
    const key = storeKey(sha256);
    const existing = await r2.head(key);
    const ifMatch = upload.headers['If-Match'];
    if (upload.headers['If-None-Match'] === '*' && existing) {
      return 412;
    }
    if (ifMatch !== undefined) {
      const etag =
        ifMatch.startsWith('"') && ifMatch.endsWith('"') ? ifMatch.slice(1, -1) : ifMatch;
      if (existing?.etag !== etag) {
        return 412;
      }
    }
    if (upload.headers['Content-Md5'] !== createHash('md5').update(text).digest('base64')) {
      return 400;
    }
    if (upload.headers['Content-Length'] !== String(new TextEncoder().encode(text).byteLength)) {
      return 403;
    }
    await r2.put(key, text);
    return 200;
  }

  it.each([
    ['another size', 'export default { old: 1 };'],
    ['the same size', 'export default [];'],
  ])('replaces a stored module with wrong bytes of %s and deploys it', async (_label, wrong) => {
    const worker = 'export default {};';
    const uploadedModules: Array<string> = [];
    mockCfApi({
      uploadWorker: async (_url, init) => {
        const module = (init!.body as FormData).get('index.js') as File;
        uploadedModules.push(await module.text());
        return cfSuccess({});
      },
    });
    const [module] = describeModules({ 'index.js': worker });
    await env.STATIC_ASSETS_R2.put(storeKey(module.sha256), wrong);
    const response = await requestStoreUrls([module]);
    const { id, uploads } = await response.json<{
      id: string;
      uploads: Record<string, { headers: Record<string, string> }>;
    }>();
    // A PUT may replace only the object that was checked, never by deleting it.
    expect(uploads[module.sha256]?.headers['If-Match']).toBe(
      `"${createHash('md5').update(wrong).digest('hex')}"`,
    );
    expect(uploads[module.sha256].headers['If-None-Match']).toBeUndefined();
    expect(await presignedPut(module.sha256, uploads[module.sha256], worker)).toBe(200);
    const workerInput = {
      id,
      modules: [{ name: module.name, size: module.size, sha256: module.sha256 }],
      store: true as const,
    };
    const admitted = await post(crypto.randomUUID(), workerPayload(workerInput));
    expect(admitted.status).toBe(200);
    const deploymentId = admitted.headers.get('x-void-deployment-id')!;
    await run(deploymentId);
    expect((await getDeployment(env.db, deploymentId))?.status).toBe('live');
    expect(uploadedModules).toEqual([worker]);
  });

  it('keeps a stored module whose bytes are right when a request claims another md5', async () => {
    const worker = 'export default {};';
    const { workerInput } = await uploadToStore({ 'index.js': worker });
    const [module] = describeModules({ 'index.js': worker });
    const response = await requestStoreUrls([{ ...module, md5: '0'.repeat(32) }]);
    expect((await response.json<{ uploads: object }>()).uploads).toEqual({});
    expect(
      await (await env.STATIC_ASSETS_R2.get(storeKey(workerInput.modules[0].sha256)))!.text(),
    ).toBe(worker);
  });

  it('replaces a stored module larger than any Worker module without reading it', async () => {
    const worker = 'export default {};';
    const [module] = describeModules({ 'index.js': worker });
    const key = storeKey(module.sha256);
    await env.STATIC_ASSETS_R2.put(key, 'export default { old: 1 };');
    const r2 = env.STATIC_ASSETS_R2;
    const list = r2.list.bind(r2);
    vi.spyOn(r2, 'list').mockImplementation(async (options) => {
      const page = await list(options);
      return {
        ...page,
        objects: page.objects.map((object) =>
          object.key === key
            ? ({
                key,
                size: CLOUDFLARE_WORKER_SIZE_LIMIT_BYTES + 1,
                etag: object.etag,
                uploaded: object.uploaded,
              } as R2Object)
            : object,
        ),
      };
    });
    const get = r2.get.bind(r2);
    let reads = 0;
    vi.spyOn(r2, 'get').mockImplementation((name, options) => {
      if (name === key) {
        reads++;
      }
      return get(name, options);
    });
    const response = await requestStoreUrls([module]);
    expect(response.status).toBe(200);
    const { uploads } = await response.json<{
      uploads: Record<string, { headers: Record<string, string> }>;
    }>();
    expect(uploads[module.sha256]?.headers['If-Match']).toBe(
      `"${createHash('md5').update('export default { old: 1 };').digest('hex')}"`,
    );
    expect(reads).toBe(0);
  });

  it('issues no URL for a stored module whose read outlasts the check', async () => {
    const worker = 'export default {};';
    const [module] = describeModules({ 'index.js': worker });
    const key = storeKey(module.sha256);
    await env.STATIC_ASSETS_R2.put(key, 'export default { old: 1 };');
    const r2 = env.STATIC_ASSETS_R2;
    const get = r2.get.bind(r2);
    let canceled = false;
    let reading = false;
    vi.spyOn(r2, 'get').mockImplementation(async (name, options) => {
      const object = await get(name, options);
      if (name !== key || !object) {
        return object;
      }
      reading = true;
      // The first bytes arrive, then nothing more.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('export'));
        },
        cancel() {
          canceled = true;
        },
      });
      return Object.assign(object, { body });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let response: Response;
    try {
      const pending = requestStoreUrls([module]);
      await vi.waitFor(() => expect(reading).toBe(true));
      await vi.advanceTimersByTimeAsync(deploy.STORED_MODULE_CHECK_MS);
      vi.useRealTimers();
      response = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(response.status).toBe(200);
    // Nothing proves these bytes wrong, so nothing may replace them.
    expect((await response.json<{ uploads: object }>()).uploads).toEqual({});
    expect(canceled).toBe(true);
    expect(await (await r2.get(key))!.text()).toBe('export default { old: 1 };');
  });

  it('stops the other store reads once one fails', async () => {
    const modules = await wrongStoredModules(2);
    const [failing, hanging] = modules.map((module) => storeKey(module.sha256));
    const r2 = env.STATIC_ASSETS_R2;
    const get = r2.get.bind(r2);
    let reading = false;
    let canceled = false;
    vi.spyOn(r2, 'get').mockImplementation(async (name, options) => {
      if (name === failing) {
        await vi.waitFor(() => expect(reading).toBe(true));
        throw new Error('R2 read failed');
      }
      const object = await get(name, options);
      if (name !== hanging || !object) {
        return object;
      }
      reading = true;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          canceled = true;
        },
      });
      return Object.assign(object, { body });
    });
    const response = requestStoreUrls(modules);
    // Well before STORED_MODULE_CHECK_MS: the failure stops the hung read.
    await vi.waitFor(() => expect(canceled).toBe(true));
    expect((await response).status).toBe(500);
  });

  /** `count` modules whose stored objects hold other bytes of another size. */
  async function wrongStoredModules(count: number) {
    const files = Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`m${index}.js`, `export default ${index};`]),
    );
    const modules = describeModules(files);
    for (const module of modules) {
      await env.STATIC_ASSETS_R2.put(storeKey(module.sha256), `wrong ${module.name}`);
    }
    return modules;
  }

  /** Counts reads of store objects, and lets `hold` keep a read from answering. */
  function countStoreReads(hold?: () => Promise<void>) {
    const r2 = env.STATIC_ASSETS_R2;
    const get = r2.get.bind(r2);
    const reads = { started: 0 };
    vi.spyOn(r2, 'get').mockImplementation(async (name, options) => {
      if (name.startsWith(`worker-modules/${project.id}/`)) {
        reads.started++;
        await hold?.();
      }
      return get(name, options);
    });
    return reads;
  }

  it('reads at most 32 suspect store objects per request', async () => {
    const modules = await wrongStoredModules(40);
    const reads = countStoreReads();
    const response = await requestStoreUrls(modules);
    expect(response.status).toBe(200);
    const { uploads } = await response.json<{ uploads: Record<string, unknown> }>();
    expect(reads.started).toBe(32);
    // The objects not read get no URL this time; the next request reads them.
    expect(Object.keys(uploads)).toHaveLength(32);
    vi.mocked(env.STATIC_ASSETS_R2.get).mockRestore();
    for (const module of modules) {
      if (!uploads[module.sha256]) {
        continue;
      }
      await env.STATIC_ASSETS_R2.put(
        storeKey(module.sha256),
        `export default ${module.name.slice(1, -3)};`,
      );
    }
    const next = await requestStoreUrls(modules);
    expect(Object.keys((await next.json<{ uploads: object }>()).uploads)).toHaveLength(8);
  });

  it('starts no store read once the check deadline has passed', async () => {
    const modules = await wrongStoredModules(20);
    let expired = false;
    let afterDeadline = 0;
    // Each read answers only once the deadline has passed.
    const reads = countStoreReads(async () => {
      if (expired) {
        afterDeadline++;
        return;
      }
      await new Promise<void>((resolve) => {
        const wait = () => (expired ? resolve() : setTimeout(wait, 1000));
        wait();
      });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let response: Response;
    try {
      const pending = requestStoreUrls(modules);
      await vi.waitFor(() => expect(reads.started).toBe(R2_CALLS_AWAITING_HEADERS));
      await vi.advanceTimersByTimeAsync(deploy.STORED_MODULE_CHECK_MS);
      expired = true;
      await vi.advanceTimersByTimeAsync(1000);
      vi.useRealTimers();
      response = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(response.status).toBe(200);
    expect((await response.json<{ uploads: object }>()).uploads).toEqual({});
    expect(reads.started).toBe(R2_CALLS_AWAITING_HEADERS);
    expect(afterDeadline).toBe(0);
  });

  it('admits a module another deploy repaired before its conditional PUT', async () => {
    mockCfApi();
    const worker = 'export default {};';
    const [module] = describeModules({ 'index.js': worker });
    await env.STATIC_ASSETS_R2.put(storeKey(module.sha256), 'export default { old: 1 };');
    const response = await requestStoreUrls([module]);
    const { id, uploads } = await response.json<{
      id: string;
      uploads: Record<string, { headers: Record<string, string> }>;
    }>();
    // Another deploy replaces the object first, so this PUT's condition fails.
    await env.STATIC_ASSETS_R2.put(storeKey(module.sha256), worker);
    expect(await presignedPut(module.sha256, uploads[module.sha256], worker)).toBe(412);
    const admitted = await post(
      crypto.randomUUID(),
      workerPayload({
        id,
        modules: [{ name: module.name, size: module.size, sha256: module.sha256 }],
        store: true,
      }),
    );
    expect(admitted.status).toBe(200);
    const deploymentId = admitted.headers.get('x-void-deployment-id')!;
    await run(deploymentId);
    expect((await getDeployment(env.db, deploymentId))?.status).toBe('live');
  });

  /** Store-key deletes the run issues, recorded while `body` runs. */
  async function storeDeletes(body: () => Promise<void>): Promise<Array<string>> {
    const r2 = env.STATIC_ASSETS_R2;
    const remove = r2.delete.bind(r2);
    const deleted: Array<string> = [];
    const spy = vi.spyOn(r2, 'delete').mockImplementation(async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        if (key.startsWith('worker-modules/')) {
          deleted.push(key);
        }
      }
      return remove(keys);
    });
    try {
      await body();
    } finally {
      spy.mockRestore();
    }
    return deleted;
  }

  /** A deploy through worker-upload-urls, its PUTs as R2 answers them, and a run. */
  async function deployThroughStore(worker: string) {
    const [module] = describeModules({ 'index.js': worker });
    const response = await requestStoreUrls([module]);
    const { id, uploads } = await response.json<{
      id: string;
      uploads: Record<string, { headers: Record<string, string> }>;
    }>();
    const upload = uploads[module.sha256];
    const put = upload && (await presignedPut(module.sha256, upload, worker));
    const admitted = await post(
      crypto.randomUUID(),
      workerPayload({
        id,
        modules: [{ name: module.name, size: module.size, sha256: module.sha256 }],
        store: true,
      }),
    );
    expect(admitted.status).toBe(200);
    const deploymentId = admitted.headers.get('x-void-deployment-id')!;
    await run(deploymentId);
    return { upload, put, status: (await getDeployment(env.db, deploymentId))?.status };
  }

  it('fails a deploy whose stored module changed, keeps it, and repairs it on the next deploy', async () => {
    const worker = 'export default {};';
    const wrong = 'export default [];';
    const uploadedModules: Array<string> = [];
    mockCfApi({
      uploadWorker: async (_url, init) => {
        const module = (init!.body as FormData).get('index.js') as File;
        uploadedModules.push(await module.text());
        return cfSuccess({});
      },
    });
    const { workerInput } = await uploadToStore({ 'index.js': worker });
    const key = storeKey(workerInput.modules[0].sha256);
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    const id = response.headers.get('x-void-deployment-id')!;
    // Same size, different bytes: only the streamed digest check can tell.
    await env.STATIC_ASSETS_R2.put(key, wrong);
    // R2 deletes take no condition: one could remove a repair that just landed.
    const deleted = await storeDeletes(async () => {
      await run(id);
    });
    expect((await getDeployment(env.db, id))?.status).toBe('failed');
    expect(deleted).toEqual([]);
    expect(await (await env.STATIC_ASSETS_R2.get(key))?.text()).toBe(wrong);

    // The next deploy sees the ETag differ and replaces exactly that object.
    const next = await deployThroughStore(worker);
    expect(next.upload?.headers['If-Match']).toBe(
      `"${createHash('md5').update(wrong).digest('hex')}"`,
    );
    expect(next.put).toBe(200);
    expect(next.status).toBe('live');
    expect(uploadedModules).toEqual([worker]);
    expect(await (await env.STATIC_ASSETS_R2.get(key))?.text()).toBe(worker);
  });

  it('fails a deploy whose stored module has another size and keeps it for the next deploy to replace', async () => {
    mockCfApi();
    const worker = 'export default {};';
    const wrong = 'export default { old: 1 };';
    const { workerInput } = await uploadToStore({ 'index.js': worker });
    const key = storeKey(workerInput.modules[0].sha256);
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    const id = response.headers.get('x-void-deployment-id')!;
    await env.STATIC_ASSETS_R2.put(key, wrong);
    let message: Awaited<ReturnType<typeof run>> | undefined;
    const deleted = await storeDeletes(async () => {
      message = await run(id);
    });
    // The streamed size check fails the upload; the object stays as it is.
    expect(message!.ack).toHaveBeenCalledOnce();
    expect((await getDeployment(env.db, id))?.status).toBe('failed');
    expect(deleted).toEqual([]);
    expect(await (await env.STATIC_ASSETS_R2.get(key))?.text()).toBe(wrong);
    const [module] = describeModules({ 'index.js': worker });
    const urls = await requestStoreUrls([module]);
    const { uploads } = await urls.json<{
      uploads: Record<string, { headers: Record<string, string> }>;
    }>();
    expect(uploads[module.sha256]?.headers['If-Match']).toBe(
      `"${createHash('md5').update(wrong).digest('hex')}"`,
    );
    expect(await presignedPut(module.sha256, uploads[module.sha256], worker)).toBe(200);
    expect(await (await env.STATIC_ASSETS_R2.get(key))?.text()).toBe(worker);
  });

  it('keeps a stored module whose read ended before its size', async () => {
    mockCfApi();
    const worker = 'export default { fetch() { return new Response("kept"); } };';
    const { workerInput } = await uploadToStore({ 'index.js': worker });
    const key = storeKey(workerInput.modules[0].sha256);
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    const id = response.headers.get('x-void-deployment-id')!;
    // The connection ends cleanly after part of the right bytes.
    const r2 = env.STATIC_ASSETS_R2;
    const get = r2.get.bind(r2);
    vi.spyOn(r2, 'get').mockImplementation(async (name: string, options?: R2GetOptions) => {
      const object = await get(name, options);
      if (name !== key || !object) {
        return object;
      }
      const bytes = new Uint8Array(await object.arrayBuffer()).slice(0, 10);
      return {
        ...object,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      } as R2ObjectBody;
    });
    await run(id);
    expect((await getDeployment(env.db, id))?.status).toBe('failed');
    vi.mocked(r2.get).mockRestore();
    expect(await (await r2.get(key))?.text()).toBe(worker);
  });

  it('runs a store deploy without listing the store again', async () => {
    const events: Array<string> = [];
    mockCfApi({
      uploadWorker: async () => {
        events.push('upload');
        return cfSuccess({});
      },
    });
    const { workerInput } = await uploadToStore({ 'index.js': 'export default {};' });
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    const id = response.headers.get('x-void-deployment-id')!;
    const r2 = env.STATIC_ASSETS_R2;
    const list = r2.list.bind(r2);
    vi.spyOn(r2, 'list').mockImplementation(async (options?: R2ListOptions) => {
      if (options?.prefix === `worker-modules/${project.id}/`) {
        events.push('store list');
      }
      return list(options);
    });
    const message = await run(id);
    expect(message.ack).toHaveBeenCalledOnce();
    expect((await getDeployment(env.db, id))?.status).toBe('live');
    // Only the collector lists the store, once the deploy is done.
    expect(events).toEqual(['upload', 'store list']);
  });

  it('fails a deploy whose stored module disappears after admission', async () => {
    mockCfApi();
    const { workerInput } = await uploadToStore({ 'index.js': 'export default {};' });
    const response = await post(crypto.randomUUID(), workerPayload(workerInput));
    const id = response.headers.get('x-void-deployment-id')!;
    await env.STATIC_ASSETS_R2.delete(storeKey(workerInput.modules[0].sha256));
    const message = await run(id);
    // The upload reads the module and fails before cutover.
    expect(message.ack).toHaveBeenCalledOnce();
    expect(await getDeployment(env.db, id)).toMatchObject({
      status: 'failed',
      error_message: expect.stringContaining('Durable deployment input is missing'),
    });
    expect(await env.db.select().from(deployments)).not.toContainEqual(
      expect.objectContaining({ status: 'live' }),
    );
  });
});
