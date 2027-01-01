import { createDefaultPlanCatalog } from '@void/platform/plans';
import { eq, and, sql } from 'drizzle-orm';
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
import tailWorker from '../../../tail/src/index.ts';
import { settleExpiredDeployment } from '../../src/deployment-recovery.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { writePlanCatalog } from '../../src/plans.ts';
import {
  retrySandboxControllerCleanup,
  sandboxControllerWorkerName,
} from '../../src/provisioning/sandbox-controller.ts';
import { SandboxControl } from '../../src/sandbox-control.ts';
import { deployments, projects, resources, sandboxDrainCheckpoints } from '../../src/schema.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createOperatorToken,
  createTestUser,
  createTestProject,
  mockCfApi,
  skipOrphanSweepDelay,
  readAllEvents,
  stageUploadedAsset,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

// ---------------------------------------------------------------------------
// Managed Sandbox deploys isolate the trusted controller in an account Worker.
// Tenant Workers receive only its service binding. One controller serves the
// project, like native's one namespace per Worker: deploys and rollbacks update
// it in place, and only project deletion removes it.

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const SANDBOX_IMAGE_V1 =
  'registry.cloudflare.com/account/code-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function buildSandboxManifest(overrides?: {
  image?: string;
  images?: Record<string, string>;
  containerName?: string;
  instanceType?: unknown;
}): Record<string, unknown> {
  return {
    version: overrides?.images ? 20 : 3,
    bindings: {},
    sandbox: {
      controllerProtocol: 2,
      bindingName: 'SANDBOX',
      className: 'Sandbox',
      containerName: overrides?.containerName ?? 'void-sandbox',
      image: overrides?.image ?? SANDBOX_IMAGE_V1,
      ...(overrides?.images && { images: overrides.images }),
      instanceType: overrides?.instanceType ?? 'lite',
      maxInstances: 20,
      migrations: [{ tag: 'sandbox-v1', newSqliteClasses: ['Sandbox'] }],
    },
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function deploy(
  projectId: string,
  jwt: string,
  manifest?: Record<string, unknown>,
  workers?: Record<string, string>,
  idempotencyKey?: string,
): Promise<Response> {
  const baseManifest = manifest ?? buildSandboxManifest();
  const workerSources = workers ?? {
    'index.js': "export default { fetch() { return new Response('ok'); } }",
  };
  const workerFiles: Record<string, string> = {};
  for (const [name, content] of Object.entries(workerSources)) {
    workerFiles[name] = bytesToBase64(new TextEncoder().encode(content));
  }

  return app.fetch(
    new Request(`http://localhost/projects/${projectId}/deploy`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey && { 'x-void-deploy-idempotency-key': idempotencyKey }),
      },
      body: JSON.stringify({
        manifest: { assetManifestVersion: 2, ...baseManifest },
        assetManifest: {},
        source: null,
        commit: null,
        repositoryUrl: null,
        commitUrl: null,
        gitRef: null,
        preflight: null,
        workerFiles,
      }),
    }),
    idempotencyKey ? { ...env, DEPLOYMENTS_QUEUE: { send: async () => {} } } : env,
  );
}

function getDoneEvent(events: Array<unknown>): { event: string; deployment: string } | undefined {
  return events.find(
    (e): e is { event: string; deployment: string } =>
      typeof e === 'object' && e !== null && (e as { event?: unknown }).event === 'done',
  );
}

async function listR2Keys(prefix: string): Promise<Array<string>> {
  const list = await env.STATIC_ASSETS_R2.list({ prefix });
  return list.objects.map((o) => o.key);
}

describe('per-deploy sandbox integration', () => {
  // ----------------------------------------------------------------------
  // First sandbox deploy
  // ----------------------------------------------------------------------
  it('fails before controller upload when custom image preparation fails', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'sb-image-error');
    const cf = mockCfApi({
      prepareContainerImage: () =>
        Response.json({
          success: true,
          result: { image: SANDBOX_IMAGE_V1, status: 'error' },
        }),
    });
    const events = await readAllEvents(await deploy(project.id, user.jwt));
    expect(getDoneEvent(events)).toBeUndefined();
    expect(cf.state.hostScripts.size).toBe(0);
    expect(cf.state.containerApps.size).toBe(0);
    expect(await env.ROUTING.get(project.slug)).toBeNull();
  });

  it('provisions a trusted controller and gives the tenant only its restricted service', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'sb-first');
    const cf = mockCfApi();

    const res = await deploy(project.id, user.jwt);
    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    const done = getDoneEvent(events);
    expect(done).toBeDefined();
    const deployId = done!.deployment;

    // No host script `do-host-{slug}` should exist.
    expect(cf.state.hostScripts.has(`do-host-${project.slug}`)).toBe(false);

    // The dispatch namespace contains exactly the per-deploy user worker.
    const userWorkerName = `user-${project.slug}-${deployId}`;
    const userWorker = cf.state.hostScripts.get(userWorkerName);
    expect(userWorker).toBeDefined();

    const controllerName = sandboxControllerWorkerName(project.id, deployId);
    const controller = cf.state.hostScripts.get(controllerName)!;
    const namespaceId = controller.classes.get('SandboxController');
    expect(namespaceId).toBeTruthy();
    expect(userWorker!.classes.size).toBe(0);
    expect(userWorker!.metadata.containers).toBeUndefined();
    expect(userWorker!.bindings).toContainEqual({
      type: 'service',
      name: '__VOID_SANDBOX',
      service: controllerName,
      entrypoint: 'SandboxService',
    });
    expect(
      userWorker!.bindings.some((binding) => binding.type === 'durable_object_namespace'),
    ).toBe(false);
    expect(userWorker!.bindings.some((binding) => binding.name === '__VOID_SANDBOX_CONTROL')).toBe(
      false,
    );
    expect(controller.bindings).toContainEqual({
      type: 'service',
      name: '__VOID_SANDBOX_CONTROL',
      service: 'void-api',
      entrypoint: 'SandboxControl',
      props: { projectId: project.id, deploymentId: deployId, userId: user.id, slug: project.slug },
    });
    const [stored] = await env.db.select().from(deployments).where(eq(deployments.id, deployId));
    expect(JSON.parse(stored.manifest!).sandbox.runtime).toEqual({
      protocol: 2,
      controller: deployId,
    });
    cf.expectCallOrder(
      { method: 'POST', url: '/containers/image-preparations' },
      { method: 'PUT', url: '/workers/scripts/' + controllerName },
      { method: 'POST', url: '/containers/applications' },
      { method: 'PUT', url: '/scripts/' + userWorkerName },
    );

    // Per-deploy container app exists: `${projectId}-${deployId}-void-sandbox`
    // (lowercased, `_`→`-`), bound to the user worker's namespace_id.
    const containerAppName = `${project.id}-${deployId}-void-sandbox`
      .toLowerCase()
      .replaceAll('_', '-');
    const containerApp = Array.from(cf.state.containerApps.values()).find(
      (a) => a.name === containerAppName,
    );
    expect(containerApp).toBeDefined();
    expect(containerApp!.durable_objects.namespace_id).toBe(namespaceId);
    expect(containerApp!.scheduling_policy).toBe('durable_object');
    expect(controller.metadata.containers).toEqual([
      expect.objectContaining({ images: { default: SANDBOX_IMAGE_V1 } }),
    ]);

    // Per-deploy containers do NOT write a `resources` row (no DB pointer —
    // teardown finds them via orphan-recovery enumeration).
    const resRows = await env.db
      .select()
      .from(resources)
      .where(and(eq(resources.project_id, project.id), eq(resources.type, 'container')));
    expect(resRows).toHaveLength(0);
  });

  // One controller serves the project, like native's one namespace per Worker:
  // a redeploy keeps its running sandboxes, and only a change updates it.
  it('binds every deployment to the project controller and updates it in place only when it changes', async () => {
    const user = await createTestUser(env.db, 'sb-rd-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-redeploy');
    const cf = mockCfApi();
    const controllerPuts = () =>
      cf.mock.calls.filter(
        ([url, init]) =>
          String(url).includes('/workers/scripts/void-sb-') &&
          (init as RequestInit | undefined)?.method === 'PUT',
      ) as Array<[string, RequestInit]>;

    const deployed = async (manifest?: Record<string, unknown>) => {
      const res = await deploy(project.id, user.jwt, manifest);
      expect(res.status).toBe(200);
      const done = getDoneEvent(await readAllEvents(res));
      expect(done).toBeDefined();
      return done!.deployment;
    };
    const v1Id = await deployed();
    const controllerName = sandboxControllerWorkerName(project.id, v1Id);
    const namespace = cf.state.hostScripts.get(controllerName)!.classes.get('SandboxController');
    const containerAppName = `${project.id}-${v1Id}-void-sandbox`
      .toLowerCase()
      .replaceAll('_', '-');
    expect(controllerPuts()).toHaveLength(1);
    const [row] = await env.db
      .select({ controller: projects.sandbox_controller_deployment_id })
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(row.controller).toBe(v1Id);

    // Unchanged: the next deployment binds the same controller, which is not uploaded again.
    const v2Id = await deployed();
    expect(v2Id).not.toBe(v1Id);
    expect(controllerPuts()).toHaveLength(1);
    expect(cf.state.hostScripts.get(`user-${project.slug}-${v2Id}`)!.bindings).toContainEqual({
      type: 'service',
      name: '__VOID_SANDBOX',
      service: controllerName,
      entrypoint: 'SandboxService',
    });
    expect(cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, v2Id))).toBe(false);
    const [v2] = await env.db.select().from(deployments).where(eq(deployments.id, v2Id));
    expect(JSON.parse(v2.manifest!).sandbox.runtime).toEqual({ protocol: 2, controller: v1Id });

    // A new image and a renamed container prerender with a candidate
    // controller. Cutover then updates the project's controller in place
    // (same namespace, same container application, no new migration), points
    // the deployment at it and deletes the candidate.
    const image = SANDBOX_IMAGE_V1.replace(/a{64}$/, 'b'.repeat(64));
    const v3Id = await deployed(buildSandboxManifest({ image, containerName: 'renamed' }));
    const candidateName = sandboxControllerWorkerName(project.id, v3Id);
    expect(controllerPuts().map(([url]) => new URL(url).pathname.split('/').at(-1))).toEqual([
      controllerName,
      candidateName,
      controllerName,
    ]);
    const update = controllerPuts()[2];
    expect(new Headers(update[1].headers).has('If-None-Match')).toBe(false);
    const controller = cf.state.hostScripts.get(controllerName)!;
    expect(controller.metadata.migrations).toBeUndefined();
    expect(controller.metadata.containers).toEqual([
      expect.objectContaining({ name: containerAppName, images: { default: image } }),
    ]);
    expect(controller.classes.get('SandboxController')).toBe(namespace);
    const apps = Array.from(cf.state.containerApps.values());
    expect(apps.map((app) => app.name)).toEqual([containerAppName]);
    expect(apps[0].durable_objects.namespace_id).toBe(namespace);
    expect(cf.state.hostScripts.has(candidateName)).toBe(false);
    expect(cf.state.hostScripts.get(`user-${project.slug}-${v3Id}`)!.bindings).toContainEqual({
      type: 'service',
      name: '__VOID_SANDBOX',
      service: controllerName,
      entrypoint: 'SandboxService',
    });
    const [v3] = await env.db.select().from(deployments).where(eq(deployments.id, v3Id));
    expect(JSON.parse(v3.manifest!).sandbox.runtime).toMatchObject({ controller: v1Id });
  });

  // ----------------------------------------------------------------------
  // Static-only deploy doesn't write bundle
  // ----------------------------------------------------------------------
  it('static-only deploy does NOT write a worker bundle (bundle_stored stays false, no R2 objects)', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'sb-static');
    mockCfApi();

    // Upload the asset as the CLI does — direct-to-R2 deploys admit only
    // uploads the platform registered.
    const indexBytes = new TextEncoder().encode('<html>hello</html>');
    const indexHash = (await import('../../src/assets.ts')).computeAssetHash(
      indexBytes.buffer.slice(indexBytes.byteOffset, indexBytes.byteOffset + indexBytes.byteLength),
      '/index.html',
    );
    await stageUploadedAsset(env, project.id, indexHash, indexBytes);

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: {
            version: 3,
            assetManifestVersion: 2,
            bindings: {},
            type: 'static',
            assetConfig: { not_found_handling: 'none' },
          },
          assetManifest: {
            '/index.html': { blake3: indexHash, md5: indexHash, size: indexBytes.byteLength },
          },
          source: null,
          commit: null,
          repositoryUrl: null,
          commitUrl: null,
          gitRef: null,
          preflight: null,
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const done = getDoneEvent(await readAllEvents(res));
    expect(done).toBeDefined();
    const deployId = done!.deployment;

    // No bundle objects under `worker-bundles/{projectId}/{deploymentId}/`.
    const bundleKeys = await listR2Keys(`worker-bundles/${project.id}/${deployId}/`);
    expect(bundleKeys).toHaveLength(0);

    const [row] = await env.db.select().from(deployments).where(eq(deployments.id, deployId));
    expect(row.bundle_stored).toBe(false);
  });

  // ----------------------------------------------------------------------
  // Retention eviction
  // ----------------------------------------------------------------------
  it('retention eviction deletes the oldest deployment and its bundle but keeps the project Sandbox controller', async () => {
    // Free plan: retainedDeployments=1. The second deploy keeps the first while
    // routing propagates; the third evicts it.
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'sb-evict');
    const cf = mockCfApi();

    // Deploy v1.
    const res1 = await deploy(project.id, user.jwt);
    expect(res1.status).toBe(200);
    const done1 = getDoneEvent(await readAllEvents(res1));
    expect(done1).toBeDefined();
    const v1Id = done1!.deployment;
    const v1WorkerName = `user-${project.slug}-${v1Id}`;
    const v1ContainerName = `${project.id}-${v1Id}-void-sandbox`.toLowerCase().replaceAll('_', '-');

    // Model a retained deployment created before Worker bundle storage stopped.
    await env.STATIC_ASSETS_R2.put(
      `worker-bundles/${project.id}/${v1Id}/index.js`,
      'legacy Worker bundle',
    );
    await env.db.update(deployments).set({ bundle_stored: true }).where(eq(deployments.id, v1Id));

    // Sanity: v1 state is in place.
    expect(cf.state.hostScripts.has(v1WorkerName)).toBe(true);
    expect(
      Array.from(cf.state.containerApps.values()).some((a) => a.name === v1ContainerName),
    ).toBe(true);
    expect((await listR2Keys(`worker-bundles/${project.id}/${v1Id}/`)).length).toBeGreaterThan(0);

    const res2 = await deploy(project.id, user.jwt);
    expect(res2.status).toBe(200);
    expect(getDoneEvent(await readAllEvents(res2))).toBeDefined();
    expect(cf.state.hostScripts.has(v1WorkerName)).toBe(true);

    // Deploy v3 — retention sweep should evict v1.
    const res3 = await deploy(project.id, user.jwt);
    expect(res3.status).toBe(200);
    expect(getDoneEvent(await readAllEvents(res3))).toBeDefined();

    // v1's user worker is gone. Its controller serves the project, so it and
    // its container application stay.
    expect(cf.state.hostScripts.has(v1WorkerName)).toBe(false);
    expect(cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, v1Id))).toBe(true);
    expect(
      Array.from(cf.state.containerApps.values()).some((a) => a.name === v1ContainerName),
    ).toBe(true);

    // v1's bundle objects are gone from R2.
    expect(await listR2Keys(`worker-bundles/${project.id}/${v1Id}/`)).toHaveLength(0);

    // v1's retained flag flipped false in DB.
    const [v1Row] = await env.db.select().from(deployments).where(eq(deployments.id, v1Id));
    expect(v1Row.retained).toBe(false);
  });

  it('retries controller and container cleanup after an interrupted deployment cleanup', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'sb-cleanup-retry');
    const cf = mockCfApi();
    const response = await deploy(project.id, user.jwt);
    const deploymentId = getDoneEvent(await readAllEvents(response))!.deployment;
    const controllerName = sandboxControllerWorkerName(project.id, deploymentId);
    expect(cf.state.hostScripts.has(controllerName)).toBe(true);

    await env.db
      .update(projects)
      .set({ active_deployment_id: null })
      .where(eq(projects.id, project.id));
    await env.db
      .update(deployments)
      .set({ retained: false, status: 'failed' })
      .where(eq(deployments.id, deploymentId));
    // Eviction's delete of the deployment's Worker failed, so the Worker
    // still binds the controller.
    const workerName = `user-${project.slug}-${deploymentId}`;
    expect(cf.state.hostScripts.has(workerName)).toBe(true);

    // The project's controller outlives the deployment that created it.
    await retrySandboxControllerCleanup(env.db, env);
    expect(cf.state.hostScripts.has(controllerName)).toBe(true);

    // A controller from before per-project controllers is the deployment's own.
    await env.db
      .update(projects)
      .set({ sandbox_controller_deployment_id: null })
      .where(eq(projects.id, project.id));
    // A run counter that doesn't answer leaves the controller to the next hour.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const revokeDeployment = vi.fn(() => {
      queueMicrotask(() => vi.advanceTimersByTime(10_000));
      return new Promise(() => {});
    });
    await retrySandboxControllerCleanup(env.db, {
      ...env,
      SANDBOX_CONCURRENCY_COUNTER: {
        idFromName: (id: string) => id,
        get: () => ({ revokeDeployment }),
      },
    } as unknown as TestEnv);
    vi.useRealTimers();
    expect(revokeDeployment).toHaveBeenCalledOnce();
    expect(cf.state.hostScripts.has(controllerName)).toBe(true);
    await retrySandboxControllerCleanup(env.db, env);
    expect(cf.state.hostScripts.has(workerName)).toBe(false);
    expect(cf.state.hostScripts.has(controllerName)).toBe(false);
    expect(
      Array.from(cf.state.containerApps.values()).some((application) =>
        application.name.includes(deploymentId),
      ),
    ).toBe(false);
    const [cleaned] = await env.db
      .select({ manifest: deployments.manifest })
      .from(deployments)
      .where(eq(deployments.id, deploymentId));
    expect(JSON.parse(cleaned.manifest!).sandbox.runtime.cleanupComplete).toBe(true);
  });

  // ----------------------------------------------------------------------
  // Pre-routing failure: catch deletes user worker AND container
  // ----------------------------------------------------------------------
  it('pre-routing failure: outer catch deletes the user worker and keeps the project Sandbox controller', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'sb-prefail');

    // Fail BETWEEN the user worker PUT (and container POST) AND the routing
    // flip to force the `routingSwitched=false` cleanup branch: reject the
    // slug ROUTING.put, which is exactly the routing flip step
    // (`routingSwitched` is set true RIGHT AFTER that put).
    const originalPut = env.ROUTING.put.bind(env.ROUTING);
    const putSpy = vi.spyOn(env.ROUTING, 'put').mockImplementation((async (
      key: string,
      value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
      options?: KVNamespacePutOptions,
    ) => {
      if (key === project.slug) {
        throw new Error('forced ROUTING.put failure for test');
      }
      return originalPut(key, value as never, options);
    }) as typeof env.ROUTING.put);

    const cf = mockCfApi();

    const res = await deploy(project.id, user.jwt);
    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    const done = getDoneEvent(events);
    expect(done).toBeUndefined();

    const errorEvent = events.find(
      (e): e is { event: string; message: string } =>
        typeof e === 'object' && e !== null && (e as { event?: unknown }).event === 'error',
    );
    expect(errorEvent).toBeDefined();

    putSpy.mockRestore();

    // The user worker PUT is recorded in cf.state.hostScripts (mock state),
    // and the catch path issues a DELETE — so the script should NOT be present
    // anymore.
    const userWorkerKey = Array.from(cf.state.hostScripts.keys()).find((k) =>
      k.startsWith(`user-${project.slug}-`),
    );
    expect(userWorkerKey).toBeUndefined();

    const workerDeletes = cf.state.recordedCalls.filter(
      (c) =>
        c.method === 'DELETE' &&
        c.url.includes('/workers/dispatch/') &&
        c.url.includes(`/scripts/user-${project.slug}-`),
    );
    expect(workerDeletes.length).toBeGreaterThanOrEqual(1);

    // The project's controller and its container application stay for the
    // next deploy, and project deletion removes them.
    const [failed] = await env.db
      .select()
      .from(deployments)
      .where(eq(deployments.project_id, project.id));
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.sandbox_controller_deployment_id).toBe(failed.id);
    expect(cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, failed.id))).toBe(true);
    expect(
      cf.state.recordedCalls.filter(
        (c) => c.method === 'DELETE' && c.url.includes('/containers/applications/'),
      ),
    ).toHaveLength(0);
  });

  it('keeps the project Sandbox controller when a failed cutover is compensated, for the next deploy', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'sb-compensate-order');
    const originalPut = env.ROUTING.put.bind(env.ROUTING);
    const failing = vi.spyOn(env.ROUTING, 'put').mockImplementation((async (
      key: string,
      value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
      options?: KVNamespacePutOptions,
    ) => {
      if (key === project.slug) {
        throw new Error('forced ROUTING.put failure for test');
      }
      return originalPut(key, value as never, options);
    }) as typeof env.ROUTING.put);
    // Cloudflare refuses to delete a Worker that another script's service
    // binding still references, as the tenant's __VOID_SANDBOX does.
    const cf = mockCfApi({
      deleteWorker: (url) => {
        const name = new URL(url).pathname.split('/').at(-1)!;
        const referenced = Array.from(cf.state.hostScripts.values()).some((script) =>
          script.bindings?.some(
            (binding) => binding.type === 'service' && binding.service === name,
          ),
        );
        if (referenced) {
          return Response.json(
            { errors: [{ message: 'Worker is still referenced by a service binding' }] },
            { status: 400 },
          );
        }
        cf.state.hostScripts.delete(name);
        return new Response(null, { status: 200 });
      },
    });

    const events = await readAllEvents(await deploy(project.id, user.jwt));
    expect(getDoneEvent(events)).toBeUndefined();

    const [failed] = await env.db
      .select()
      .from(deployments)
      .where(eq(deployments.project_id, project.id));
    expect(failed.status).toBe('failed');
    expect(cf.state.hostScripts.has(`user-${project.slug}-${failed.id}`)).toBe(false);
    const controllerName = sandboxControllerWorkerName(project.id, failed.id);
    expect(cf.state.hostScripts.has(controllerName)).toBe(true);
    expect(JSON.parse(failed.manifest!).sandbox.runtime.cleanupComplete).toBeUndefined();

    failing.mockRestore();
    const next = getDoneEvent(await readAllEvents(await deploy(project.id, user.jwt)));
    expect(next).toBeDefined();
    expect(
      cf.state.hostScripts.get(`user-${project.slug}-${next!.deployment}`)!.bindings,
    ).toContainEqual(expect.objectContaining({ name: '__VOID_SANDBOX', service: controllerName }));
  });

  // ----------------------------------------------------------------------
  // Post-routing teardown race: rollback branch deletes the container app
  // ----------------------------------------------------------------------
  it('post-routing teardown race: when status flips to deleting after the slug routing PUT, the rollback branch deletes the user worker AND the per-deploy container app', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'sb-teardown-race');
    const cf = mockCfApi();

    const previousRouting = JSON.stringify({ type: 'static', deploymentId: 'previous' });
    await env.ROUTING.put(project.slug, previousRouting);

    // Hook: AFTER the slug ROUTING.put commits (routingSwitched=true), model
    // teardown taking authority: flip projects.status='deleting' and perform
    // teardown's routing deletion before the deploy reaches its final
    // FOR UPDATE check. The deploy compensation must not restore the previous
    // value after teardown's one deletion pass.
    const originalPut = env.ROUTING.put.bind(env.ROUTING);
    const originalDelete = env.ROUTING.delete.bind(env.ROUTING);
    let teardownTriggered = false;
    const putSpy = vi.spyOn(env.ROUTING, 'put').mockImplementation((async (
      key: string,
      value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
      options?: KVNamespacePutOptions,
    ) => {
      const result = await originalPut(key, value as never, options);
      // The `cutover-ready:` key is written after the routing-switch transaction
      // commits and before the deploy's finalize transaction opens, so the
      // teardown writes can be awaited here: no transaction is open, nothing
      // deadlocks, and the flip is guaranteed to land before the finalize read.
      // Queuing them instead only orders them in PGlite's favour — on a pooled
      // Postgres the flip opens a new session and loses the race against the
      // deploy's warm connection, which commits live.
      if (key.startsWith('cutover-ready:') && !teardownTriggered) {
        teardownTriggered = true;
        await env.db
          .update(projects)
          .set({ status: 'deleting' })
          .where(eq(projects.id, project.id));
        await originalDelete(project.slug);
      }
      return result;
    }) as typeof env.ROUTING.put);

    const res = await deploy(project.id, user.jwt);
    expect(res.status).toBe(200);
    const events = await readAllEvents(res);

    // No `done` event — deploy hit the teardown-race branch and emitted error.
    const done = getDoneEvent(events);
    expect(done).toBeUndefined();
    const errorEvent = events.find(
      (e): e is { event: string; message: string } =>
        typeof e === 'object' && e !== null && (e as { event?: unknown }).event === 'error',
    );
    expect(errorEvent).toBeDefined();

    // Teardown's deletion remains authoritative: the compensation must not put
    // `previousRouting` back, or a deleted project (or a later tenant reusing
    // the slug) could be served by dispatch without consulting PostgreSQL.
    expect(await env.ROUTING.get(project.slug)).toBeNull();

    putSpy.mockRestore();

    // Both the user worker and the container app are deleted by the
    // teardown-race rollback branch.
    const userWorkerKey = Array.from(cf.state.hostScripts.keys()).find((k) =>
      k.startsWith(`user-${project.slug}-`),
    );
    expect(userWorkerKey).toBeUndefined();

    const sandboxApps = Array.from(cf.state.containerApps.values()).filter((a) =>
      a.name.endsWith('-void-sandbox'),
    );
    expect(sandboxApps).toHaveLength(0);

    // The recorded calls include a DELETE on the user worker AND a DELETE
    // on the per-deploy container app from the teardownRaceLost branch.
    const workerDeletes = cf.state.recordedCalls.filter(
      (c) =>
        c.method === 'DELETE' &&
        c.url.includes('/workers/dispatch/') &&
        c.url.includes(`/scripts/user-${project.slug}-`),
    );
    expect(workerDeletes.length).toBeGreaterThanOrEqual(1);
    const containerDeletes = cf.state.recordedCalls.filter(
      (c) => c.method === 'DELETE' && c.url.includes('/containers/applications/'),
    );
    expect(containerDeletes.length).toBeGreaterThanOrEqual(1);
  });

  // ----------------------------------------------------------------------
  // Mock CF: cross-script DO binding to non-existent script
  // ----------------------------------------------------------------------
  it('mock regression: cross-script DO binding referencing a non-existent dispatch-namespace script returns CF error (validates the architectural constraint)', async () => {
    mockCfApi();

    // Hand-craft a user-worker PUT with a cross-script DO binding to a
    // dispatch script that does NOT exist. The mock's uploadWorker validator
    // rejects this — same rejection the real CF API issues, which is the
    // architectural reason per-deploy avoids cross-script bindings.
    const metadata = {
      main_module: 'index.js',
      compatibility_date: '2024-01-01',
      bindings: [
        {
          type: 'durable_object_namespace',
          name: 'SANDBOX',
          class_name: 'Sandbox',
          script_name: 'no-such-host', // not seeded
        },
      ],
    };

    const formData = new FormData();
    formData.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    formData.append(
      'index.js',
      new Blob(['export default {}'], { type: 'application/javascript+module' }),
    );

    const res = await fetch(
      'https://api.cloudflare.com/client/v4/accounts/test-account-id/workers/dispatch/namespaces/void-users/scripts/user-some-test-dpl_test',
      { method: 'PUT', headers: { Authorization: 'Bearer test' }, body: formData },
    );

    expect(res.status).toBe(400);
    const body = await res.json<{
      success: boolean;
      errors: Array<{ code: number; message: string }>;
    }>();
    expect(body.success).toBe(false);
    expect(body.errors[0].code).toBe(10_061);
    expect(body.errors[0].message).toMatch(/Cannot create binding for class in script/);
  });

  // ----------------------------------------------------------------------
  // Mock CF: cross-script DO binding to an EXISTING dispatch script is also
  // rejected. CF rejects ALL cross-script DO bindings between dispatch
  // namespace scripts, even when the target exists and is container-enabled.
  // ----------------------------------------------------------------------
  it('mock regression: cross-script DO binding to an EXISTING dispatch-namespace script is also rejected with 10061', async () => {
    const cf = mockCfApi();

    cf.seedHostScript({
      scriptName: 'do-host-existing',
      classes: { Sandbox: 'ns_seeded' },
      migrationTag: 'sandbox-v1',
      metadata: {
        containers: [{ class_name: 'Sandbox' }],
      },
    });

    const metadata = {
      main_module: 'index.js',
      compatibility_date: '2024-01-01',
      bindings: [
        {
          type: 'durable_object_namespace',
          name: 'SANDBOX',
          class_name: 'Sandbox',
          script_name: 'do-host-existing',
        },
      ],
    };

    const formData = new FormData();
    formData.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    formData.append(
      'index.js',
      new Blob(['export default {}'], { type: 'application/javascript+module' }),
    );

    const res = await fetch(
      'https://api.cloudflare.com/client/v4/accounts/test-account-id/workers/dispatch/namespaces/void-users/scripts/user-x-dpl_test',
      { method: 'PUT', headers: { Authorization: 'Bearer test' }, body: formData },
    );

    expect(res.status).toBe(400);
    const body = await res.json<{
      success: boolean;
      errors: Array<{ code: number; message: string }>;
    }>();
    expect(body.success).toBe(false);
    expect(body.errors[0].code).toBe(10_061);
    expect(body.errors[0].message).toMatch(/do-host-existing/);
  });

  // ----------------------------------------------------------------------
  // Mock CF: 2nd container POST for same namespace_id returns 1608
  // ----------------------------------------------------------------------
  it('mock regression: 2nd container POST for the same namespace_id returns CF code 1608 DURABLE_OBJECT_ALREADY_HAS_APPLICATION', async () => {
    const cf = mockCfApi();

    cf.seedContainerApp({
      name: 'first-app',
      namespaceId: 'ns_shared',
      image: SANDBOX_IMAGE_V1,
      maxInstances: 20,
    });

    const res = await fetch(
      'https://api.cloudflare.com/client/v4/test-account-id/containers/applications',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'second-app',
          scheduling_policy: 'default',
          configuration: { image: SANDBOX_IMAGE_V1, instance_type: 'lite' },
          max_instances: 20,
          durable_objects: { namespace_id: 'ns_shared' },
        }),
      },
    );

    expect(res.status).toBe(400);
    const body = await res.json<{ success: boolean; errors: Array<{ code: number }> }>();
    expect(body.success).toBe(false);
    expect(body.errors[0].code).toBe(1608);
  });

  // ----------------------------------------------------------------------
  // Project teardown deletes all retained deployments' container apps
  // ----------------------------------------------------------------------
  it('project teardown deletes the project Sandbox controller and its container application', async () => {
    skipOrphanSweepDelay();
    // Solo plan: retainedDeployments=5 — both v1 and v2 stay retained.
    const user = await createTestUser(env.db, 'sb-td-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-teardown');
    const cf = mockCfApi();
    await env.ROUTING.put(
      `project:${project.id}`,
      JSON.stringify({ userId: user.id, plan: 'solo' }),
    );

    // Deploy v1.
    const res1 = await deploy(project.id, user.jwt);
    expect(res1.status).toBe(200);
    const done1 = getDoneEvent(await readAllEvents(res1));
    expect(done1).toBeDefined();
    const v1Id = done1!.deployment;
    const v1ContainerName = `${project.id}-${v1Id}-void-sandbox`.toLowerCase().replaceAll('_', '-');

    // Deploy v2.
    const res2 = await deploy(project.id, user.jwt);
    expect(res2.status).toBe(200);
    const done2 = getDoneEvent(await readAllEvents(res2));
    expect(done2).toBeDefined();
    expect(done2!.deployment).not.toBe(v1Id);

    // Both deployments share v1's controller and container application.
    expect(Array.from(cf.state.containerApps.values()).map((a) => a.name)).toEqual([
      v1ContainerName,
    ]);
    // The tenant Worker still binds the controller when teardown deletes it.
    expect(
      cf.state.hostScripts
        .get(`user-${project.slug}-${done2!.deployment}`)
        ?.bindings.find((binding) => binding.name === '__VOID_SANDBOX')?.service,
    ).toBe(sandboxControllerWorkerName(project.id, v1Id));

    // Tear down the project.
    const delRes = await app.fetch(
      new Request(`http://localhost/projects/${project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    expect(await env.ROUTING.get(`project:${project.id}`)).toBeNull();

    expect(cf.state.containerApps.size).toBe(0);
    expect(cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, v1Id))).toBe(false);

    // DB cascaded.
    const remainingResources = await env.db
      .select()
      .from(resources)
      .where(eq(resources.project_id, project.id));
    expect(remainingResources).toHaveLength(0);
    const [proj] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(proj).toBeUndefined();
  });

  it('project teardown deletes a controller recreated after an older platform cleaned it up', async () => {
    skipOrphanSweepDelay();
    const user = await createTestUser(env.db, 'sb-again-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-again');
    const cf = mockCfApi();
    const deployed = async () => {
      const done = getDoneEvent(await readAllEvents(await deploy(project.id, user.jwt)));
      expect(done).toBeDefined();
      return done!.deployment;
    };
    const origin = await deployed();
    const controller = sandboxControllerWorkerName(project.id, origin);

    // A platform rolled back to a release without per-project controllers
    // deletes the origin deployment's controller and marks its cleanup done.
    cf.state.hostScripts.delete(controller);
    cf.state.containerApps.clear();
    await env.db
      .update(deployments)
      .set({
        manifest: sql`jsonb_set(${deployments.manifest}::jsonb, '{sandbox,runtime,cleanupComplete}', 'true'::jsonb)::text`,
      })
      .where(eq(deployments.id, origin));

    // Back on this release, the next deploy recreates the project's controller.
    await deployed();
    expect(cf.state.hostScripts.has(controller)).toBe(true);

    const deleted = await app.fetch(
      new Request(`http://localhost/projects/${project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );
    expect(deleted.status).toBe(200);
    expect(cf.state.hostScripts.has(controller)).toBe(false);
    expect(cf.state.containerApps.size).toBe(0);
  });

  it('logs the message of a teardown error it returns as a 500', async () => {
    skipOrphanSweepDelay();
    const user = await createTestUser(env.db, 'sb-td-error-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-td-error');
    mockCfApi({
      deleteWorker: (url) =>
        url.includes('/workers/scripts/void-sb-')
          ? Response.json(
              { success: false, errors: [{ code: 10_013, message: 'upstream unavailable' }] },
              { status: 503 },
            )
          : new Response('ok'),
    });
    expect(getDoneEvent(await readAllEvents(await deploy(project.id, user.jwt)))).toBeDefined();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const deleted = await app.fetch(
      new Request(`http://localhost/projects/${project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );

    expect(deleted.status).toBe(500);
    expect(logged).toHaveBeenCalledWith(
      '[api] unhandled error:',
      'Error',
      'Sandbox controller deletion failed (HTTP 503). upstream unavailable',
      expect.any(Error),
    );
  });

  // ----------------------------------------------------------------------
  // Sandbox tenant uploads exclude platform usage and account authority.
  // ----------------------------------------------------------------------
  it('sandbox deploy keeps the usage queue and account identity out of the tenant while injecting one __VOID_PROXY', async () => {
    const user = await createTestUser(env.db, 'sb-p6-user', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-p6');
    const cf = mockCfApi();

    const res = await deploy(project.id, user.jwt);
    expect(res.status).toBe(200);
    const done = getDoneEvent(await readAllEvents(res));
    expect(done).toBeDefined();
    const deployId = done!.deployment;

    const userWorker = cf.state.hostScripts.get(`user-${project.slug}-${deployId}`);
    expect(userWorker).toBeDefined();
    const bindings = userWorker!.bindings;

    // Metering is produced by the trusted API lease counter. Tenant Workers
    // never receive producer authority, including sandbox-enabled apps.
    const queueBindings = bindings.filter(
      (b) => b.type === 'queue' && b.name === 'USAGE_EVENTS_QUEUE',
    );
    expect(queueBindings).toHaveLength(0);

    // AI, revalidation, and email share one `__VOID_PROXY` service binding.
    const proxyBindings = bindings.filter((b) => b.type === 'service' && b.name === '__VOID_PROXY');
    expect(proxyBindings).toHaveLength(1);

    // Account identity stays in platform-owned routing state.
    const userIdBinding = bindings.find((b) => b.name === '__VOID_USER_ID');
    expect(userIdBinding).toBeUndefined();

    const projectIdBinding = bindings.find((b) => b.name === '__PROJECT_ID');
    expect(projectIdBinding).toBeDefined();
    expect(projectIdBinding!.type).toBe('plain_text');
    expect((projectIdBinding as { text?: string }).text).toBe(project.id);

    // Email uses the slug identity on every application Worker.
    const slugBindings = bindings.filter((b) => b.name === '__VOID_PROJECT_SLUG');
    expect(slugBindings).toEqual([
      { type: 'plain_text', name: '__VOID_PROJECT_SLUG', text: project.slug },
    ]);
  });

  it('managed Sandbox deploy does not publish the retired proxy account mirror', async () => {
    const user = await createTestUser(env.db, 'sb-p6-kv-user', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-p6-kv');
    mockCfApi();

    const res = await deploy(project.id, user.jwt);
    expect(res.status).toBe(200);
    const done = getDoneEvent(await readAllEvents(res));
    expect(done).toBeDefined();

    const raw = await env.ROUTING.get(`project:${project.id}`);
    expect(raw).toBeNull();
  });

  it('ordinary Worker deploy does not publish the retired proxy account mirror', async () => {
    const user = await createTestUser(env.db, 'sb-p6-nosb-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-p6-nosb');
    const cf = mockCfApi();

    const workerSource = "export default { fetch() { return new Response('ok'); } }";
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: { version: 3, assetManifestVersion: 2, bindings: {} },
          assetManifest: {},
          source: null,
          commit: null,
          repositoryUrl: null,
          commitUrl: null,
          gitRef: null,
          preflight: null,
          workerFiles: {
            'index.js': bytesToBase64(new TextEncoder().encode(workerSource)),
          },
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    // Drain the NDJSON stream so the deploy pipeline runs to completion
    // (routing-switch + DB finalize). Without this the assertion below races
    // the pipeline and reads KV before `ROUTING.put` ever fires.
    const done = getDoneEvent(await readAllEvents(res));
    expect(done).toBeDefined();
    expect(cf.mock.calls.some(([url]) => String(url).includes('/containers/'))).toBe(false);

    const raw = await env.ROUTING.get(`project:${project.id}`);
    expect(raw).toBeNull();
  });

  it('accepts basic sandbox instanceType at deploy validation', async () => {
    const user = await createTestUser(env.db, 'sb-basic-user', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-basic-size');
    mockCfApi();

    const res = await deploy(project.id, user.jwt, buildSandboxManifest({ instanceType: 'basic' }));
    expect(res.status).toBe(200);
    expect(getDoneEvent(await readAllEvents(res))).toBeDefined();
  });

  it('uploads a size in numbers to the controller, whatever order they are in', async () => {
    const user = await createTestUser(env.db, 'sb-own-size', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-own-size');
    const cf = mockCfApi();
    const uploads = () =>
      cf.mock.calls.filter(
        ([url, init]) =>
          init?.method === 'PUT' &&
          /\/workers\/scripts\/[^/]+$/.test(String(url)) &&
          init.body instanceof FormData,
      );
    for (const instanceType of [
      { vcpu: 1, memoryMib: 8192, diskMb: 10_000 },
      { diskMb: 10_000, memoryMib: 8192, vcpu: 1 },
    ]) {
      const res = await deploy(project.id, user.jwt, buildSandboxManifest({ instanceType }));
      expect(res.status).toBe(200);
      expect(getDoneEvent(await readAllEvents(res))).toBeDefined();
    }
    const metadata = await Promise.all(
      uploads().map(async ([, init]) => {
        const part = (init!.body as FormData).get('metadata');
        return JSON.parse(await (part as Blob).text()) as {
          bindings: Array<{ name: string; text?: string }>;
        };
      }),
    );
    const sizes = new Set(
      metadata.flatMap(({ bindings }) =>
        bindings.filter(({ name }) => name === '__VOID_SANDBOX_INSTANCE').map(({ text }) => text),
      ),
    );
    expect(sizes).toEqual(new Set(['{"vcpu":1,"memoryMib":8192,"diskMb":10000}']));
  });

  it('returns the original deployment receipt after the plan lowers the Sandbox size limit', async () => {
    const user = await createTestUser(env.db, 'sb-retry', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-retry');
    mockCfApi();
    const manifest = buildSandboxManifest({ instanceType: 'standard-2' });
    const submit = (key: string) => deploy(project.id, user.jwt, manifest, undefined, key);
    const first = await submit('original');
    await first.body?.cancel();
    const id = first.headers.get('x-void-deployment-id');
    expect(id).toMatch(/^dpl_/);
    const catalog = createDefaultPlanCatalog();
    await writePlanCatalog(
      env.db,
      {
        ...catalog,
        plans: catalog.plans.map((plan) =>
          plan.id === 'pro' ? { ...plan, sandboxMaxInstanceType: 'basic' } : plan,
        ),
      },
      {},
    );
    const retry = await submit('original');
    await retry.body?.cancel();
    expect(retry.status).toBe(200);
    expect(retry.headers.get('x-void-deployment-id')).toBe(id);
    const fresh = await submit('fresh');
    expect(fresh.status).toBe(400);
    expect(await fresh.json()).toMatchObject({ error: 'sandbox_size_limit_exceeded' });
  });

  it('refuses a size over the plan before provisioning anything', async () => {
    const user = await createTestUser(env.db, 'sb-over-size', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-over-size');
    const catalog = createDefaultPlanCatalog();
    const limit = async (sandboxMaxInstanceType: 'standard-2' | 'basic') =>
      writePlanCatalog(
        env.db,
        {
          ...catalog,
          plans: catalog.plans.map((plan) =>
            plan.id === 'pro' ? { ...plan, sandboxMaxInstanceType } : plan,
          ),
        },
        {},
      );
    await limit('standard-2');
    const cf = mockCfApi();
    const refused = await deploy(
      project.id,
      user.jwt,
      buildSandboxManifest({ instanceType: 'standard-4' }),
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: 'sandbox_size_limit_exceeded',
      message:
        'This Sandbox asks for standard-4, and the plan allows up to standard-2. Set a smaller sandbox.instanceType in void.config.ts.',
    });
    expect(cf.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
    const allowed = await deploy(
      project.id,
      user.jwt,
      buildSandboxManifest({ instanceType: 'standard-2' }),
    );
    const { deployment } = getDoneEvent(await readAllEvents(allowed))!;

    // A lowered limit reaches a running Sandbox, also one that started before sizes, whose
    // lease has none: it runs at the size its deployment saved.
    await env.db.insert(sandboxDrainCheckpoints).values({
      singleton: true,
      admission_protocol: 3,
      generation: 'test',
      state: 'complete',
      phase: 'resources',
      cursor: { pass: '2' },
    });
    const counter = { heartbeat: vi.fn(async () => ({ ok: true })) };
    const ctx = {
      props: {
        projectId: project.id,
        deploymentId: deployment,
        userId: user.id,
        slug: project.slug,
      },
    };
    const control = new SandboxControl(ctx as never, env as never);
    Object.assign(control, {
      ctx,
      env: {
        ...env,
        PLATFORM_TRAFFIC_STATE: 'active',
        SANDBOX_CONCURRENCY_COUNTER: { idFromName: (id: string) => id, get: () => counter },
      },
    });
    expect(await control.heartbeat({ instance: 'instance', generation: 'run' })).toMatchObject({
      ok: true,
    });
    await limit('basic');
    expect(await control.heartbeat({ instance: 'instance', generation: 'run' })).toEqual({
      ok: false,
      reason: 'instance_type',
      message: 'This Sandbox asks for standard-2, and the plan allows up to basic.',
    });
  });

  it.each(['huge', { vcpu: 1, memoryMib: 1024 }, { vcpu: 0, memoryMib: 1024, diskMb: 4000 }])(
    'refuses the size %j',
    async (instanceType) => {
      const user = await createTestUser(env.db, 'sb-bad-size', 'github', undefined, 'pro');
      const project = await createTestProject(env.db, user.id, 'sb-bad-size');
      mockCfApi();
      const res = await deploy(project.id, user.jwt, buildSandboxManifest({ instanceType }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        message: expect.stringContaining('sandbox.instanceType must be lite, basic'),
      });
    },
  );

  it('rejects manifest.sandbox for static/spa deployments at validation time', async () => {
    const user = await createTestUser(env.db, 'sb-p6-static-user', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-p6-static');
    mockCfApi();

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: {
            version: 3,
            assetManifestVersion: 2,
            bindings: {},
            type: 'static',
            sandbox: {
              bindingName: 'SANDBOX',
              className: 'Sandbox',
              containerName: 'void-sandbox',
              image: SANDBOX_IMAGE_V1,
            },
          },
          assetManifest: {},
          source: null,
          commit: null,
          repositoryUrl: null,
          commitUrl: null,
          gitRef: null,
          preflight: null,
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json<{ event: string; error: string; message: string }>();
    expect(body).toMatchObject({ event: 'error', error: 'invalid_manifest' });
    expect(body.message).toBe('Sandbox is not supported for static/spa deployments.');
  });
});

// Existing projects keep their sandboxes: the first deploy after the upgrade
// makes the live deployment's controller the project's. Older retained
// deployments keep their own controllers until eviction, and rollback to them
// still works.
describe('project Sandbox controller', () => {
  const rollback = (projectId: string, jwt: string, deploymentId: string) =>
    app.fetch(
      new Request(`http://localhost/projects/${projectId}/rollback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deploymentId }),
      }),
      env,
    );
  const setRuntime = (deploymentId: string, runtime: Record<string, unknown>) =>
    env.db
      .update(deployments)
      .set({
        manifest: sql`jsonb_set(${deployments.manifest}::jsonb, '{sandbox,runtime}', ${JSON.stringify(runtime)}::jsonb)::text`,
      })
      .where(eq(deployments.id, deploymentId));
  const forgetController = (projectId: string) =>
    env.db
      .update(projects)
      .set({ sandbox_controller_deployment_id: null })
      .where(eq(projects.id, projectId));

  /** Asks for a run as the controller that this deployment names. */
  const reserve = async (
    project: Readonly<{ id: string; slug: string }>,
    userId: string,
    deploymentId: string,
  ) => {
    await env.db
      .insert(sandboxDrainCheckpoints)
      .values({
        singleton: true,
        admission_protocol: 3,
        generation: 'test',
        state: 'complete',
        phase: 'resources',
        cursor: { pass: '2' },
      })
      .onConflictDoNothing();
    const counter = { reserve: vi.fn(async () => ({ ok: true })) };
    const ctx = { props: { projectId: project.id, deploymentId, userId, slug: project.slug } };
    const control = new SandboxControl(ctx as never, env as never);
    Object.assign(control, {
      ctx,
      env: {
        ...env,
        PLATFORM_TRAFFIC_STATE: 'active',
        SANDBOX_CONCURRENCY_COUNTER: { idFromName: (id: string) => id, get: () => counter },
      },
    });
    return control.reserve({ instance: 'instance', generation: 'run' });
  };

  it('promotes the live controller, keeps older ones for rollback, and authorizes only what the live deployment uses', async () => {
    const user = await createTestUser(env.db, 'sb-promote-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-promote');
    const cf = mockCfApi();
    const deployed = async (manifest?: Record<string, unknown>) => {
      const done = getDoneEvent(await readAllEvents(await deploy(project.id, user.jwt, manifest)));
      expect(done).toBeDefined();
      return done!.deployment;
    };
    const starts = (deploymentId: string) => reserve(project, user.id, deploymentId);

    // Two deployments from before per-project controllers, each with its own.
    const older = await deployed();
    await setRuntime(older, { protocol: 2, cleanupComplete: true });
    await forgetController(project.id);
    const live = await deployed();
    await setRuntime(older, { protocol: 2 });
    await setRuntime(live, { protocol: 2 });
    await forgetController(project.id);
    const liveController = sandboxControllerWorkerName(project.id, live);
    const olderController = sandboxControllerWorkerName(project.id, older);
    const namespace = cf.state.hostScripts.get(liveController)!.classes.get('SandboxController');
    expect(cf.state.hostScripts.has(olderController)).toBe(true);
    expect(await starts(live)).toEqual({ ok: true });

    // The next deploy binds the live controller, with its Durable Objects.
    const next = await deployed();
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.sandbox_controller_deployment_id).toBe(live);
    expect(cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, next))).toBe(false);
    expect(cf.state.hostScripts.get(liveController)!.classes.get('SandboxController')).toBe(
      namespace,
    );
    expect(await starts(live)).toEqual({ ok: true });
    expect(await starts(older)).toEqual({ ok: false, reason: 'unavailable' });

    // Rollback to the older deployment uses its own controller.
    expect((await rollback(project.id, user.jwt, older)).status).toBe(200);
    expect(await starts(older)).toEqual({ ok: true });
    expect(await starts(live)).toEqual({ ok: false, reason: 'unavailable' });

    // A new image updates the project's controller, and rollback restores it.
    const image = SANDBOX_IMAGE_V1.replace(/a{64}$/, 'c'.repeat(64));
    await deployed(buildSandboxManifest({ image }));
    expect(cf.state.hostScripts.get(liveController)!.metadata.containers).toEqual([
      expect.objectContaining({ images: { default: image } }),
    ]);
    expect((await rollback(project.id, user.jwt, next)).status).toBe(200);
    expect(cf.state.hostScripts.get(liveController)!.metadata.containers).toEqual([
      expect.objectContaining({ images: { default: SANDBOX_IMAGE_V1 } }),
    ]);
    expect(await starts(live)).toEqual({ ok: true });
    expect(await starts(older)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('gives the controller the listed images, and takes them away with a deploy or rollback', async () => {
    const user = await createTestUser(env.db, 'sb-images', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-images');
    const named = (name: string, digit = 'b') =>
      `registry.cloudflare.com/account/${name}@sha256:${digit.repeat(64)}`;
    let failing = '';
    const prepared: Array<string> = [];
    const cf = mockCfApi({
      prepareContainerImage: (_url, init) => {
        const { image } = JSON.parse(String(init?.body)) as { image: string };
        prepared.push(image);
        const status = image === failing ? 'error' : 'ready';
        return Response.json({ success: true, result: { image, status } });
      },
    });
    const deployed = async (manifest?: Record<string, unknown>) =>
      getDoneEvent(await readAllEvents(await deploy(project.id, user.jwt, manifest)))?.deployment;
    const uploads = () =>
      cf.mock.calls.filter(
        ([url, init]) =>
          String(url).includes('/workers/scripts/void-sb-') &&
          (init as RequestInit | undefined)?.method === 'PUT',
      ).length;
    const plain = await deployed();
    const controller = sandboxControllerWorkerName(project.id, plain!);
    const live = () => {
      const { metadata, bindings } = cf.state.hostScripts.get(controller)!;
      const list = (bindings as Array<{ name: string; text?: string }>).find(
        ({ name }) => name === '__VOID_SANDBOX_IMAGES',
      )?.text;
      return { containers: metadata.containers, list };
    };
    expect(live()).toEqual({
      containers: [expect.objectContaining({ images: { default: SANDBOX_IMAGE_V1 } })],
      list: undefined,
    });

    // Cloudflare's own Node image has no reference, so only the list has it.
    const images = { python: named('python'), node: 'cloudflare/debian-trixie' };
    const several = await deployed(buildSandboxManifest({ images }));
    expect(live()).toEqual({
      containers: [
        expect.objectContaining({
          images: { default: SANDBOX_IMAGE_V1, python: named('python') },
        }),
      ],
      list: JSON.stringify({ node: images.node, python: images.python }),
    });
    expect(prepared).toContain(named('python'));
    // Releases up to 1.21 support only the default image, and reject values below 3.
    const [stored] = await env.db.select().from(deployments).where(eq(deployments.id, several!));
    expect(stored.admission_protocol).toBeLessThan(3);
    expect(await reserve(project, user.id, plain!)).toEqual({ ok: true });
    expect(prepared).not.toContain('cloudflare/debian-trixie');

    // Another order is the same list, so it restarts nothing.
    const before = uploads();
    const reordered = { node: images.node, python: images.python };
    expect(await deployed(buildSandboxManifest({ images: reordered }))).toBeDefined();
    expect(uploads()).toBe(before);

    // Without a list, the names must be gone although the default is the same.
    expect(await deployed()).toBeDefined();
    expect(live()).toEqual({
      containers: [expect.objectContaining({ images: { default: SANDBOX_IMAGE_V1 } })],
      list: undefined,
    });

    // A rollback whose image is gone changes nothing, and works once it's back.
    failing = named('python');
    const settled = uploads();
    expect((await rollback(project.id, user.jwt, several!)).status).not.toBe(200);
    expect(live().list).toBeUndefined();
    expect(uploads()).toBe(settled);
    failing = '';
    expect((await rollback(project.id, user.jwt, several!)).status).toBe(200);
    expect(live().list).toBe(JSON.stringify({ node: images.node, python: images.python }));
  });

  it.each([
    [{ default: SANDBOX_IMAGE_V1 }, "can't list an image named default"],
    [{ python: 'docker.io/python:3' }, 'sandbox.images.python must be a digest-pinned'],
  ])('refuses the images %j', async (images, message) => {
    const user = await createTestUser(env.db, 'sb-bad-images', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'sb-bad-images');
    mockCfApi();
    const res = await deploy(project.id, user.jwt, buildSandboxManifest({ images }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ message: expect.stringContaining(message) });
  });

  // A running container restarts whenever its controller's image changes, so
  // only cutover and rollback may give the project's controller a new image.
  const IMAGE_B = SANDBOX_IMAGE_V1.replace(/a{64}$/, 'b'.repeat(64));
  type FetchArgs = Parameters<typeof fetch>;
  const requestUrl = (input: FetchArgs[0]) =>
    input instanceof Request ? input.url : String(input);
  const controllerImage = (cf: ReturnType<typeof mockCfApi>, name: string) =>
    (
      cf.state.hostScripts.get(name)?.metadata.containers as
        | Array<{ images: { default: string } }>
        | undefined
    )?.[0]?.images.default;
  const controllerOwner = (cf: ReturnType<typeof mockCfApi>, name: string) =>
    cf.state.hostScripts.get(name)?.bindings.find((binding) => binding.name === '__VOID_USER_ID')
      ?.text;
  /**
   * Records every image the named controller runs, in order, around each
   * provider call. `intercept` may answer a call itself.
   */
  const watchControllerImages = (
    cf: ReturnType<typeof mockCfApi>,
    name: string,
    intercept?: (
      url: string,
      init: RequestInit | undefined,
      upstream: typeof fetch,
    ) => Promise<Response | undefined>,
  ) => {
    const images = [controllerImage(cf, name)];
    const record = () => {
      const image = controllerImage(cf, name);
      if (image !== images.at(-1)) {
        images.push(image);
      }
    };
    const upstream = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: FetchArgs[0], init?: FetchArgs[1]) => {
      record();
      const response =
        (await intercept?.(requestUrl(input), init, upstream)) ?? (await upstream(input, init));
      record();
      return response;
    });
    return images;
  };
  const isWorkerUpload = (slug: string, url: string, init: RequestInit | undefined) =>
    init?.method === 'PUT' &&
    url.includes('/workers/dispatch/namespaces/') &&
    new URL(url).pathname.split('/').at(-1)!.startsWith(`user-${slug}-`);
  const deployedBy = async (projectId: string, jwt: string, manifest?: Record<string, unknown>) => {
    const done = getDoneEvent(await readAllEvents(await deploy(projectId, jwt, manifest)));
    expect(done).toBeDefined();
    return done!.deployment;
  };

  /** Sends an idle save's warning and a quiet heartbeat through what Cloudflare has for the controller. */
  const controllerLogRows = async (cf: ReturnType<typeof mockCfApi>, controller: string) => {
    const { tags, tail_consumers: consumers } = cf.state.hostScripts.get(controller)!.metadata as {
      tags?: Array<string>;
      tail_consumers?: Array<{ service: string }>;
    };
    const rows: Array<AnalyticsEngineDataPoint> = [];
    if (consumers?.some(({ service }) => service === env.TAIL_SERVICE_NAME)) {
      const warning = { level: 'warn', timestamp: 1, message: ['idle snapshot failed'] };
      await tailWorker.tail(
        [[warning], []].map((logs) => ({
          scriptName: controller,
          scriptTags: tags,
          event: { scheduledTime: new Date(1) },
          eventTimestamp: 1,
          outcome: 'ok',
          logs,
          exceptions: [],
        })) as unknown as Array<TraceItem>,
        { ANALYTICS: { writeDataPoint: (row) => rows.push(row!) } },
      );
    }
    return rows.map(({ indexes, blobs }) => ({
      project: indexes![0],
      deployment: blobs![6],
      logs: blobs![1],
    }));
  };
  // Without a deployment: the controller outlives the one that uploaded it.
  const warningOf = (slug: string) => [
    {
      project: `user-${slug}`,
      deployment: '',
      logs: '[{"level":"warn","timestamp":1,"message":["idle snapshot failed"]}]',
    },
  ];
  /** What was sent to change the controller, as `METHOD /path` under its script. */
  const controllerWrites = (calls: ReadonlyArray<ReadonlyArray<unknown>>, controller: string) =>
    calls.flatMap(([url, init]) => {
      const [, path] = String(url).split(`/workers/scripts/${controller}`);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      return path === undefined || method === 'GET' ? [] : [`${method} ${path}`];
    });

  // Cloudflare restarts a Worker's running Durable Objects when its tags or
  // tail consumers change, even without an upload.
  it('changes no setting of a controller that a deploy or rollback keeps', async () => {
    const user = await createTestUser(env.db, 'sb-keep-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-keep');
    const cf = mockCfApi();
    const first = await deployedBy(project.id, user.jwt);
    const kept = cf.mock.calls.length;
    await deployedBy(project.id, user.jwt);
    expect((await rollback(project.id, user.jwt, first)).status).toBe(200);
    expect(
      new Set(
        controllerWrites(cf.mock.calls.slice(kept), sandboxControllerWorkerName(project.id, first)),
      ),
    ).toEqual(new Set(['POST /subdomain']));
  }, 30_000);

  it('sends what a controller logs to the project from its next upload on', async () => {
    const user = await createTestUser(env.db, 'sb-log-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-log');
    const cf = mockCfApi();
    const controller = sandboxControllerWorkerName(
      project.id,
      await deployedBy(project.id, user.jwt),
    );
    expect(await controllerLogRows(cf, controller)).toEqual(warningOf(project.slug));

    // As an older platform uploaded it.
    const script = cf.state.hostScripts.get(controller)!;
    const { tags: _tags, tail_consumers: _consumers, ...older } = script.metadata;
    script.metadata = older;
    await deployedBy(project.id, user.jwt);
    expect(await controllerLogRows(cf, controller)).toEqual([]);
    // A new image uploads it, which restarts its Sandboxes anyway.
    await deployedBy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B }));
    expect(await controllerLogRows(cf, controller)).toEqual(warningOf(project.slug));
  }, 30_000);

  it('keeps live Sandboxes on their image while a deploy with a new one prerenders', async () => {
    const user = await createTestUser(env.db, 'sb-candidate-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-candidate');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);
    let atUpload: { image?: string; candidates: Array<string> } | undefined;
    const images = watchControllerImages(cf, controller, async (url, init) => {
      if (!atUpload && isWorkerUpload(project.slug, url, init)) {
        atUpload = {
          image: controllerImage(cf, controller),
          candidates: Array.from(cf.state.hostScripts.keys()).filter(
            (name) => name.startsWith('void-sb-') && name !== controller,
          ),
        };
      }
      return undefined;
    });

    const next = await deployedBy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B }));
    const candidate = sandboxControllerWorkerName(project.id, next);
    // At upload the live controller still runs the live image, and the new
    // deployment prerenders with a candidate controller of its own.
    expect(atUpload).toEqual({ image: SANDBOX_IMAGE_V1, candidates: [candidate] });
    // Cutover moves the project's controller once, binds the deployment to it
    // and deletes the candidate.
    expect(images).toEqual([SANDBOX_IMAGE_V1, IMAGE_B]);
    expect(cf.state.hostScripts.has(candidate)).toBe(false);
    expect(cf.state.hostScripts.get(`user-${project.slug}-${next}`)!.bindings).toContainEqual(
      expect.objectContaining({ name: '__VOID_SANDBOX', service: controller }),
    );
    expect(Array.from(cf.state.containerApps.values()).map((app) => app.name)).toEqual([
      `${project.id}-${live}-void-sandbox`.toLowerCase().replaceAll('_', '-'),
    ]);
  });

  it('never changes the live image for a deploy that fails before cutover', async () => {
    const user = await createTestUser(env.db, 'sb-failed-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-failed-image');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);
    const images = watchControllerImages(cf, controller, async (url, init) =>
      isWorkerUpload(project.slug, url, init)
        ? Response.json(
            { success: false, errors: [{ code: 10_021, message: 'forced upload failure' }] },
            { status: 400 },
          )
        : undefined,
    );

    const events = await readAllEvents(
      await deploy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B })),
    );
    expect(getDoneEvent(events)).toBeUndefined();
    const [failed] = await env.db
      .select()
      .from(deployments)
      .where(and(eq(deployments.project_id, project.id), eq(deployments.status, 'failed')));
    expect(images).toEqual([SANDBOX_IMAGE_V1]);
    expect(cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, failed.id))).toBe(
      false,
    );
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.active_deployment_id).toBe(live);
  });

  it('leaves the live image alone when the next deploy reaps a stale one', async () => {
    const user = await createTestUser(env.db, 'sb-reaped-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-reaped');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);
    // The stale deploy's isolate stops after its Sandbox controller step,
    // without failing or cleaning up.
    let reachedUpload!: () => void;
    const uploading = new Promise<void>((resolve) => {
      reachedUpload = resolve;
    });
    let releaseUpload!: (response: Response) => void;
    const released = new Promise<Response>((resolve) => {
      releaseUpload = resolve;
    });
    let hung = false;
    const images = watchControllerImages(cf, controller, async (url, init) => {
      if (hung || !isWorkerUpload(project.slug, url, init)) {
        return undefined;
      }
      hung = true;
      reachedUpload();
      return released;
    });
    const stale = readAllEvents(
      await deploy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B })),
    );
    await uploading;
    const [staleRow] = await env.db
      .select({ id: deployments.id })
      .from(deployments)
      .where(and(eq(deployments.project_id, project.id), eq(deployments.status, 'uploading')));
    const age = () =>
      env.db
        .update(deployments)
        .set({ updated_at: sql`now() - interval '11 minutes'` })
        .where(eq(deployments.id, staleRow.id));

    // The next deploy's precheck cancels the stale one in two steps, then runs.
    await age();
    const first = await deploy(project.id, user.jwt);
    expect(await first.json()).toMatchObject({ error: 'deployment_canceling' });
    await age();
    await deployedBy(project.id, user.jwt);
    const [canceled] = await env.db
      .select({ status: deployments.status })
      .from(deployments)
      .where(eq(deployments.id, staleRow.id));
    expect(canceled.status).toBe('canceled');
    expect(images).toEqual([SANDBOX_IMAGE_V1]);

    // The scheduled cleanup deletes the candidate it left behind.
    const candidate = sandboxControllerWorkerName(project.id, staleRow.id);
    expect(cf.state.hostScripts.has(candidate)).toBe(true);
    await retrySandboxControllerCleanup(env.db, env);
    expect(cf.state.hostScripts.has(candidate)).toBe(false);
    expect(controllerImage(cf, controller)).toBe(SANDBOX_IMAGE_V1);

    releaseUpload(new Response(null, { status: 503 }));
    await stale;
  });

  it('goes live with the deploy’s image and the new owner when a transfer races the deploy', async () => {
    const owner = await createTestUser(env.db, 'sb-race-owner', 'github', undefined, 'solo');
    const target = await createTestUser(env.db, 'sb-race-target', 'github', undefined, 'solo');
    const admin = await createTestUser(
      env.db,
      'sb-race-admin',
      'github',
      undefined,
      'free',
      'admin',
    );
    const operatorToken = await createOperatorToken(env.db, admin);
    const project = await createTestProject(env.db, owner.id, 'sb-race');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, owner.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);

    // The transfer's rebind reads the controller, and a deploy starts before
    // it writes. With the project lock held, the deploy waits for the rebind;
    // without it, the deploy uploads its image in between.
    const projectLocked = () =>
      Promise.race([
        env.db
          .transaction(async (tx) => {
            await tx.execute(
              sql`SELECT id FROM projects WHERE id = ${project.id} FOR UPDATE NOWAIT`,
            );
            return false;
          })
          .catch(() => true),
        // PGlite runs one transaction at a time, so the probe waits for the
        // rebind's instead of failing; Postgres answers NOWAIT at once.
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(true), 1000);
        }),
      ]);
    let next: Promise<Array<unknown>> | undefined;
    let reachedUpload!: () => void;
    const uploading = new Promise<void>((resolve) => {
      reachedUpload = resolve;
    });
    watchControllerImages(cf, controller, async (url, init, upstream) => {
      if (isWorkerUpload(project.slug, url, init)) {
        reachedUpload();
        return undefined;
      }
      if (
        next ||
        (init?.method ?? 'GET') !== 'GET' ||
        !url.endsWith(`/scripts/${controller}/settings`)
      ) {
        return undefined;
      }
      const settings = await upstream(url, init);
      next = deploy(project.id, owner.jwt, buildSandboxManifest({ image: IMAGE_B })).then(
        readAllEvents,
      );
      if (!(await projectLocked())) {
        await uploading;
      }
      return settings;
    });
    const transfer = await app.fetch(
      new Request(`http://localhost/operator/v1/projects/${project.id}/owner`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: target.id }),
      }),
      {
        ...env,
        USAGE_COUNTER: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: async () => Response.json({ ok: true }) }),
        } as unknown as DurableObjectNamespace,
      },
    );
    expect(transfer.status).toBe(200);
    expect(next).toBeDefined();
    const deployed = getDoneEvent(await next!);
    expect(deployed).toBeDefined();

    expect(controllerImage(cf, controller)).toBe(IMAGE_B);
    expect(controllerOwner(cf, controller)).toBe(target.id);
    expect(
      cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, deployed!.deployment)),
    ).toBe(false);
    expect(
      cf.state.hostScripts.get(`user-${project.slug}-${deployed!.deployment}`)!.bindings,
    ).toContainEqual(expect.objectContaining({ name: '__VOID_SANDBOX', service: controller }));
  });

  const IMAGE_C = SANDBOX_IMAGE_V1.replace(/a{64}$/, 'c'.repeat(64));
  const isWorkerDelete = (slug: string, url: string, init: RequestInit | undefined) =>
    init?.method === 'DELETE' &&
    url.includes('/workers/dispatch/namespaces/') &&
    new URL(url).pathname.split('/').at(-1)!.startsWith(`user-${slug}-`);
  /** Fails the slug route publish once, after the project's controller moved to `image`. */
  const failRouteAfterSwitch = (
    cf: ReturnType<typeof mockCfApi>,
    slug: string,
    controller: string,
    image: string,
  ) => {
    const state = { failed: false };
    const put = env.ROUTING.put.bind(env.ROUTING);
    vi.spyOn(env.ROUTING, 'put').mockImplementation((async (
      key: string,
      value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
      options?: KVNamespacePutOptions,
    ) => {
      if (key === slug && !state.failed && controllerImage(cf, controller) === image) {
        state.failed = true;
        throw new Error('forced routing failure');
      }
      return put(key, value as never, options);
    }) as typeof env.ROUTING.put);
    return state;
  };

  it("keeps the next deploy's image when a deploy that failed at cutover cleans up late", async () => {
    const user = await createTestUser(env.db, 'sb-late-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-late-cleanup');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);
    const route = failRouteAfterSwitch(cf, project.slug, controller, IMAGE_B);
    // The failed deploy's Worker delete, after it released the deploy slot,
    // is delayed until the next deploy has set up its Sandbox controller.
    let next: Promise<Array<unknown>> | undefined;
    let nextUploading!: () => void;
    const nextUpload = new Promise<void>((resolve) => {
      nextUploading = resolve;
    });
    const images = watchControllerImages(cf, controller, async (url, init) => {
      if (next && isWorkerUpload(project.slug, url, init)) {
        nextUploading();
      } else if (route.failed && !next && isWorkerDelete(project.slug, url, init)) {
        next = deploy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_C })).then(
          readAllEvents,
        );
        await nextUpload;
      }
      return undefined;
    });

    const events = await readAllEvents(
      await deploy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B })),
    );
    expect(getDoneEvent(events)).toBeUndefined();
    expect(next).toBeDefined();
    const done = getDoneEvent(await next!);
    expect(done).toBeDefined();
    // Compensation put the live image back before releasing the slot, and its
    // late cleanup deleted only its own Worker and candidate.
    expect(images).toEqual([SANDBOX_IMAGE_V1, IMAGE_B, SANDBOX_IMAGE_V1, IMAGE_C]);
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.active_deployment_id).toBe(done!.deployment);
  }, 30_000);

  it("keeps the next deploy's image when a reaped deploy's recovery runs late", async () => {
    const user = await createTestUser(env.db, 'sb-late-recovery', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-late-recovery');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);
    // The stale deploy stops after its Sandbox controller step. Its recovery
    // runs while the next deploy prerenders.
    let reachedUpload!: () => void;
    const uploading = new Promise<void>((resolve) => {
      reachedUpload = resolve;
    });
    let releaseUpload!: (response: Response) => void;
    const released = new Promise<Response>((resolve) => {
      releaseUpload = resolve;
    });
    let stale: string | undefined;
    let recovered = false;
    const images = watchControllerImages(cf, controller, async (url, init) => {
      if (!isWorkerUpload(project.slug, url, init)) {
        return undefined;
      }
      if (!stale) {
        stale = new URL(url).pathname.split('/').at(-1)!.slice(`user-${project.slug}-`.length);
        reachedUpload();
        return released;
      }
      if (!recovered) {
        recovered = true;
        await settleExpiredDeployment(env as unknown as ApiEnv['Bindings'], env.db, stale);
      }
      return undefined;
    });
    const staleEvents = readAllEvents(
      await deploy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B })),
    );
    await uploading;
    const age = () =>
      env.db
        .update(deployments)
        .set({ updated_at: sql`now() - interval '11 minutes'` })
        .where(eq(deployments.id, stale!));
    await age();
    expect((await deploy(project.id, user.jwt)).status).toBe(409);
    await age();

    await deployedBy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_C }));
    expect(recovered).toBe(true);
    expect(images).toEqual([SANDBOX_IMAGE_V1, IMAGE_C]);
    expect(cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, stale!))).toBe(false);

    releaseUpload(new Response(null, { status: 503 }));
    await staleEvents;
  }, 30_000);

  it('keeps a deploy compensating until the live image is back after a failed restore', async () => {
    const user = await createTestUser(env.db, 'sb-restore-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-restore-retry');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);
    const route = failRouteAfterSwitch(cf, project.slug, controller, IMAGE_B);
    let restoreFailed = false;
    const images = watchControllerImages(cf, controller, async (url, init) => {
      if (
        route.failed &&
        !restoreFailed &&
        init?.method === 'PUT' &&
        new URL(url).pathname.endsWith(`/scripts/${controller}`)
      ) {
        restoreFailed = true;
        return new Response('unavailable', { status: 503 });
      }
      return undefined;
    });

    const events = await readAllEvents(
      await deploy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B })),
    );
    expect(getDoneEvent(events)).toBeUndefined();
    expect(restoreFailed).toBe(true);
    const status = async () =>
      (
        await env.db
          .select({ status: deployments.status })
          .from(deployments)
          .where(
            and(
              eq(deployments.project_id, project.id),
              sql`${deployments.manifest} LIKE ${`%${IMAGE_B}%`}`,
            ),
          )
      )[0].status;
    // The restore didn't land, so the deployment stays pending for recovery.
    expect(await status()).toBe('compensating');

    // The next deploy recovers it first, which puts the live image back.
    await deployedBy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_C }));
    expect(images).toEqual([SANDBOX_IMAGE_V1, IMAGE_B, SANDBOX_IMAGE_V1, IMAGE_C]);
    expect(await status()).toBe('failed');
  }, 30_000);

  it('puts the live image back when a rollback fails after moving the controller', async () => {
    const user = await createTestUser(env.db, 'sb-rollback-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-rollback-image');
    const cf = mockCfApi();
    const target = await deployedBy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B }));
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, target);
    expect(controllerImage(cf, controller)).toBe(SANDBOX_IMAGE_V1);
    // The rollback moves the controller to the target's image, then fails to
    // publish the slug route.
    failRouteAfterSwitch(cf, project.slug, controller, IMAGE_B);
    const images = watchControllerImages(cf, controller);

    const response = await rollback(project.id, user.jwt, target);
    expect(response.status).not.toBe(200);
    expect(images).toEqual([SANDBOX_IMAGE_V1, IMAGE_B, SANDBOX_IMAGE_V1]);
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.active_deployment_id).toBe(live);
  }, 30_000);

  it.each([
    ['one image', undefined],
    ['several images', { python: SANDBOX_IMAGE_V1 }],
  ])(
    'deletes a candidate controller later when its delete fails (%s)',
    async (_, named) => {
      const user = await createTestUser(env.db, 'sb-candidate-delete', 'github', undefined, 'solo');
      const project = await createTestProject(env.db, user.id, 'sb-candidate-delete');
      const cf = mockCfApi();
      const live = await deployedBy(project.id, user.jwt);
      const controller = sandboxControllerWorkerName(project.id, live);
      let failDelete = true;
      const images = watchControllerImages(cf, controller, async (url, init) =>
        failDelete &&
        init?.method === 'DELETE' &&
        url.includes('/workers/scripts/void-sb-') &&
        !url.endsWith(`/scripts/${controller}`)
          ? new Response('unavailable', { status: 503 })
          : undefined,
      );

      const next = await deployedBy(
        project.id,
        user.jwt,
        buildSandboxManifest({ image: IMAGE_B, images: named }),
      );
      // Live Sandboxes restart once, onto the new image, and stay there.
      expect(images).toEqual([SANDBOX_IMAGE_V1, IMAGE_B]);
      const candidate = sandboxControllerWorkerName(project.id, next);
      expect(cf.state.hostScripts.has(candidate)).toBe(true);

      failDelete = false;
      await retrySandboxControllerCleanup(env.db, env);
      expect(cf.state.hostScripts.has(candidate)).toBe(false);
      expect(controllerImage(cf, controller)).toBe(IMAGE_B);
    },
    30_000,
  );

  it("deletes a failed deploy's Worker and then its candidate once a Cloudflare outage ends", async () => {
    const user = await createTestUser(env.db, 'sb-outage-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-outage');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);
    // Cloudflare is unavailable for the cutover's rebind, and for the
    // failed deploy's immediate Worker and candidate deletes.
    let outage = true;
    watchControllerImages(cf, controller, async (url, init) =>
      outage &&
      ((init?.method === 'PATCH' && url.endsWith('/settings')) ||
        isWorkerDelete(project.slug, url, init) ||
        (init?.method === 'DELETE' &&
          url.includes('/workers/scripts/void-sb-') &&
          !url.endsWith(`/scripts/${controller}`)))
        ? new Response('unavailable', { status: 503 })
        : undefined,
    );

    const events = await readAllEvents(
      await deploy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B })),
    );
    expect(getDoneEvent(events)).toBeUndefined();
    const [failed] = await env.db
      .select()
      .from(deployments)
      .where(and(eq(deployments.project_id, project.id), eq(deployments.status, 'failed')));
    const candidate = sandboxControllerWorkerName(project.id, failed.id);
    const failedWorker = `user-${project.slug}-${failed.id}`;
    expect(cf.state.hostScripts.has(failedWorker)).toBe(true);
    expect(cf.state.hostScripts.has(candidate)).toBe(true);

    outage = false;
    await retrySandboxControllerCleanup(env.db, env);
    expect(cf.state.hostScripts.has(failedWorker)).toBe(false);
    expect(cf.state.hostScripts.has(candidate)).toBe(false);
    expect(cf.state.hostScripts.has(`user-${project.slug}-${live}`)).toBe(true);
    expect(controllerImage(cf, controller)).toBe(SANDBOX_IMAGE_V1);
  }, 30_000);

  it("never deletes the active or a retained deployment's Worker when the sweep deletes their candidates", async () => {
    const user = await createTestUser(env.db, 'sb-keep-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-keep-workers');
    const cf = mockCfApi();
    const first = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, first);
    let failDelete = true;
    watchControllerImages(cf, controller, async (url, init) =>
      failDelete &&
      init?.method === 'DELETE' &&
      url.includes('/workers/scripts/void-sb-') &&
      !url.endsWith(`/scripts/${controller}`)
        ? new Response('unavailable', { status: 503 })
        : undefined,
    );
    // Both deploys go live, and neither deletes its candidate.
    const retained = await deployedBy(
      project.id,
      user.jwt,
      buildSandboxManifest({ image: IMAGE_B }),
    );
    const active = await deployedBy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_C }));

    failDelete = false;
    await retrySandboxControllerCleanup(env.db, env);
    for (const id of [retained, active]) {
      expect(cf.state.hostScripts.has(sandboxControllerWorkerName(project.id, id))).toBe(false);
      expect(cf.state.hostScripts.has(`user-${project.slug}-${id}`)).toBe(true);
    }
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.active_deployment_id).toBe(active);
  }, 30_000);

  it('keeps the single-image admission protocol for an empty image map', async () => {
    const user = await createTestUser(env.db, 'sb-empty-images', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-empty-images');
    mockCfApi();
    const id = await deployedBy(project.id, user.jwt, buildSandboxManifest({ images: {} }));
    const [row] = await env.db.select().from(deployments).where(eq(deployments.id, id));
    expect(row.admission_protocol).toBe(4);
  });

  it("keeps the live deployment's admission protocol while a candidate prerenders", async () => {
    const user = await createTestUser(env.db, 'sb-candidate-protocol', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-candidate-protocol');
    const cf = mockCfApi();
    const live = await deployedBy(project.id, user.jwt);
    const controller = sandboxControllerWorkerName(project.id, live);
    // A deployment from before controllers reported internet access.
    await env.db.update(deployments).set({ admission_protocol: 3 }).where(eq(deployments.id, live));
    const protocol = async () =>
      (
        await env.db
          .select({ protocol: deployments.admission_protocol })
          .from(deployments)
          .where(eq(deployments.id, live))
      )[0].protocol;
    let atUpload: number | undefined;
    watchControllerImages(cf, controller, async (url, init) => {
      if (atUpload === undefined && isWorkerUpload(project.slug, url, init)) {
        atUpload = await protocol();
      }
      return undefined;
    });

    await deployedBy(project.id, user.jwt, buildSandboxManifest({ image: IMAGE_B }));
    // The candidate runs current code, but the live deployment doesn't run on
    // it. Cutover reinstalls the project's controller, which serves it.
    expect(atUpload).toBe(3);
    expect(await protocol()).toBe(4);
  }, 30_000);

  it('records that deployments served by a reinstalled project controller report internet access', async () => {
    const user = await createTestUser(env.db, 'sb-protocol-user', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'sb-protocol');
    mockCfApi();
    const deployed = async () => {
      const done = getDoneEvent(await readAllEvents(await deploy(project.id, user.jwt)));
      expect(done).toBeDefined();
      return done!.deployment;
    };
    const setProtocol = (deploymentId: string, protocol: number) =>
      env.db
        .update(deployments)
        .set({ admission_protocol: protocol })
        .where(eq(deployments.id, deploymentId));
    const protocols = async () =>
      Object.fromEntries(
        (
          await env.db
            .select({ id: deployments.id, protocol: deployments.admission_protocol })
            .from(deployments)
            .where(eq(deployments.project_id, project.id))
        ).map((row) => [row.id, row.protocol]),
      );
    const warnings = async () => {
      const response = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deployments`, {
          headers: { Authorization: `Bearer ${user.jwt}` },
        }),
        { ...env, PLATFORM_OUTBOUND_POLICY: 'on' },
      );
      return (await response.json<{ warnings?: Array<string> }>()).warnings;
    };

    // A deployment from before controllers reported internet access.
    const first = await deployed();
    await setProtocol(first, 3);
    expect(await warnings()).toHaveLength(1);
    // The next deploy reinstalls the project's controller with current code.
    const second = await deployed();
    expect(await protocols()).toEqual({ [first]: 4, [second]: 4 });

    // So does a rollback. A deployment refused before protocol 3 stays refused.
    await setProtocol(first, 3);
    await setProtocol(second, 2);
    expect((await rollback(project.id, user.jwt, first)).status).toBe(200);
    expect(await protocols()).toEqual({ [first]: 4, [second]: 2 });
    expect(await warnings()).toBeUndefined();
  });
});
