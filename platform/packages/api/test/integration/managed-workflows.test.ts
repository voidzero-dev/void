import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi, onTestFinished } from 'vite-plus/test';
import { getProjectResources } from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import {
  resolveWorkflowTarget,
  releaseWorkflowSlot,
  reapWorkflowRuns,
} from '../../src/managed-workflow-control.ts';
import { reconcileManagedResources } from '../../src/provisioning/reconcile.ts';
import {
  prepareManagedWorkflows,
  managedWorkflowName,
  deleteManagedWorkflow,
  applyWorkflowSettings,
} from '../../src/provisioning/workflows.ts';
import { deployments, projects, resources, users, workflowRuns } from '../../src/schema.ts';
import { pinnedWorkflowDeployments } from '../../src/workflow-retention.ts';
import {
  cfSuccess,
  createTestDeployment,
  createTestProject,
  createTestUser,
  mockCfApi,
  readAllEvents,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});

it('pins each instance to its starting project deployment across releases, rollback and class removal', async () => {
  const { db } = env;
  const owner = await createTestUser(db);
  const project = await createTestProject(db, owner.id);
  const other = await createTestProject(db, owner.id);
  const identity = { projectId: project.id, className: 'JobWorkflow' };
  const manifest = JSON.stringify({
    type: 'void',
    version: 7,
    bindings: {},
    workflows: [{ bindingName: 'WORKFLOW_JOB', className: 'JobWorkflow' }],
  });
  async function publish(projectId: string, body = manifest) {
    const { id } = await createTestDeployment(db, projectId);
    const [deployment] = await db
      .update(deployments)
      .set({ retained: true, manifest: body })
      .where(eq(deployments.id, id))
      .returning();
    await db.update(projects).set({ active_deployment_id: id }).where(eq(projects.id, projectId));
    return deployment;
  }
  const a = await publish(project.id);
  const first = await resolveWorkflowTarget(db, identity, 'first');
  expect(first?.workerName).toBe(`user-${project.slug}-${a.id}`);
  const b = await publish(project.id);
  expect(await resolveWorkflowTarget(db, identity, 'first')).toEqual(first);
  const second = await resolveWorkflowTarget(db, identity, 'second');
  expect(second?.workerName).toBe(`user-${project.slug}-${b.id}`);
  await db.update(projects).set({ active_deployment_id: a.id }).where(eq(projects.id, project.id));
  expect(await resolveWorkflowTarget(db, identity, 'second')).toEqual(second);
  expect(await resolveWorkflowTarget(db, identity, 'after-rollback')).toEqual(first);
  await publish(project.id, '{}');
  await expect(resolveWorkflowTarget(db, identity, 'unknown')).rejects.toThrow('unavailable');
  expect(await resolveWorkflowTarget(db, identity, 'first')).toEqual(first);
  expect(await pinnedWorkflowDeployments(db, project.id, [a, b])).toEqual(new Set([a.id, b.id]));
  const c = await publish(other.id);
  const isolated = await resolveWorkflowTarget(db, { ...identity, projectId: other.id }, 'first');
  expect(isolated?.workerName).toBe(`user-${other.slug}-${c.id}`);
  await db.update(users).set({ suspended_reason: 'suspended' }).where(eq(users.id, owner.id));
  await expect(resolveWorkflowTarget(db, identity, 'first')).rejects.toThrow('suspended');
});

it('waits for a committed deployment before pinning while already running instances resume', async () => {
  const { db } = env;
  const project = await createTestProject(
    db,
    (await createTestUser(db, 'cutover-workflow-owner')).id,
  );
  const identity = { projectId: project.id, className: 'TestWorkflow' };
  const definition = JSON.stringify({
    workflows: [{ className: identity.className, bindingName: 'WORKFLOW_TEST' }],
  });
  const first = await createTestDeployment(db, project.id, 'uploading');
  await db
    .update(deployments)
    .set({ status: 'cutover', manifest: definition })
    .where(eq(deployments.id, first.id));
  expect(await resolveWorkflowTarget(db, identity, 'pinned', 1)).toBeNull();
  await db
    .update(deployments)
    .set({ status: 'live', retained: true })
    .where(eq(deployments.id, first.id));
  await db
    .update(projects)
    .set({ active_deployment_id: first.id })
    .where(eq(projects.id, project.id));
  const pinned = await resolveWorkflowTarget(db, identity, 'pinned', 1);
  expect(pinned?.workerName).toBe('user-' + project.slug + '-' + first.id);
  const candidate = await createTestDeployment(db, project.id, 'uploading');
  for (const status of ['cutover', 'compensating'] as const) {
    await db
      .update(deployments)
      .set({ status, manifest: definition })
      .where(eq(deployments.id, candidate.id));
    expect(await resolveWorkflowTarget(db, identity, 'fresh')).toBeNull();
    expect(await resolveWorkflowTarget(db, identity, 'pinned', 2)).toBeNull();
    expect(await resolveWorkflowTarget(db, identity, 'pinned', 1)).toEqual(pinned);
  }
  await db
    .update(deployments)
    .set({ updated_at: sql`now() - interval '2 hours'` })
    .where(eq(deployments.id, candidate.id));
  await expect(resolveWorkflowTarget(db, identity, 'fresh')).rejects.toThrow('cutover stalled');
  await db
    .update(deployments)
    .set({ status: 'live', retained: true })
    .where(eq(deployments.id, candidate.id));
  await db
    .update(projects)
    .set({ active_deployment_id: candidate.id })
    .where(eq(projects.id, project.id));
  expect((await resolveWorkflowTarget(db, identity, 'fresh'))?.workerName).toBe(
    'user-' + project.slug + '-' + candidate.id,
  );
  expect(await resolveWorkflowTarget(db, identity, 'pinned', 1)).toEqual(pinned);
  const lease = await createTestDeployment(db, project.id, 'pending', 'rollback-lease');
  await db
    .update(deployments)
    .set({ manifest: JSON.stringify({ state: 'retryable' }) })
    .where(eq(deployments.id, lease.id));
  expect(await resolveWorkflowTarget(db, identity, 'after-rollback')).toBeNull();
  await db
    .update(projects)
    .set({ active_deployment_id: first.id })
    .where(eq(projects.id, project.id));
  await db
    .update(deployments)
    .set({ manifest: JSON.stringify({ state: 'applied' }) })
    .where(eq(deployments.id, lease.id));
  expect(await resolveWorkflowTarget(db, identity, 'after-rollback')).toEqual(pinned);
});

it('provisions one owned native binding, restores settings at cutover, and refuses to delete a foreign owner', async () => {
  const { db } = env;
  const project = await createTestProject(db, (await createTestUser(db, 'launcher-owner')).id);
  const deployment = await createTestDeployment(db, project.id, 'uploading');
  let scriptSettings: unknown;
  let registration:
    | { class_name: string; script_name: string; schedules?: Array<{ cron: string }> }
    | undefined;
  let uploads = 0;
  let rejectRegistration = false;
  let registrations = 0;
  const apiFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(String(input)).pathname;
    if (init?.method === 'PUT' && pathname.includes('/workers/scripts/')) {
      const metadata = (init.body as FormData).get('metadata') as Blob;
      scriptSettings = JSON.parse(await metadata.text()) as unknown;
      uploads++;
      return cfSuccess({});
    }
    if (init?.method === 'DELETE') {
      if (pathname.includes('/workflows/')) {
        registration = undefined;
      } else {
        scriptSettings = undefined;
      }
      return cfSuccess({});
    }
    if (pathname.includes('/workflows/') && init?.method === 'PUT') {
      registrations++;
      if (rejectRegistration) {
        return Response.json(
          { success: false, errors: [{ code: 1234, message: 'Unavailable' }] },
          { status: 503 },
        );
      }
      registration = JSON.parse(String(init.body)) as NonNullable<typeof registration>;
      return cfSuccess(registration);
    }
    const data = pathname.endsWith('/settings') ? scriptSettings : registration;
    return data
      ? cfSuccess(data)
      : Response.json(
          { success: false, errors: [{ code: 10_007, message: 'not found' }] },
          { status: 404 },
        );
  });
  vi.stubGlobal('fetch', apiFetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const definition = {
    bindingName: 'WORKFLOW_JOB',
    className: 'JobWorkflow',
    settings: { schedules: [{ cron: '0 0 * * *' }] },
  };
  const manifest = {
    version: 7 as const,
    type: 'void' as const,
    bindings: {},
    assetManifestVersion: 2 as const,
    workflows: [definition],
  };
  const bindings = await prepareManagedWorkflows(
    env as unknown as ApiEnv['Bindings'],
    db,
    project.id,
    deployment.id,
    [definition],
  );
  expect(bindings).toMatchObject([{ type: 'workflow', name: definition.bindingName }]);
  expect(
    await prepareManagedWorkflows(
      env as unknown as ApiEnv['Bindings'],
      db,
      project.id,
      deployment.id,
      [definition],
    ),
  ).toEqual(bindings);
  expect(uploads).toBe(1);
  expect(registration?.schedules).toBeUndefined();
  const undo: Array<() => Promise<void>> = [];
  await reconcileManagedResources(
    env as unknown as ApiEnv['Bindings'],
    db,
    project.id,
    deployment.id,
    manifest,
    (fn) => undo.push(fn),
  );
  expect(registration?.schedules).toEqual(definition.settings.schedules);
  await undo[0]();
  expect(registration?.schedules).toEqual([]);
  const resource = (await getProjectResources(db, project.id))[0];
  expect(resource.metadata.pendingDeployment).toBeUndefined();
  // A bridge upload can succeed while its Workflow registration update fails.
  await db
    .update(resources)
    .set({ metadata: { ...resource.metadata, bridgeVersion: 'old' } })
    .where(eq(resources.id, resource.id));
  rejectRegistration = true;
  const registerBridge = () =>
    prepareManagedWorkflows(env as unknown as ApiEnv['Bindings'], db, project.id, deployment.id, [
      definition,
    ]);
  await expect(registerBridge()).rejects.toThrow('Unavailable');
  const beforeRetry = registrations;
  rejectRegistration = false;
  await registerBridge();
  expect(registrations).toBe(beforeRetry + 1);
  expect(uploads).toBe(1);
  if (!registration) {
    throw new Error('Missing registration');
  }
  registration.script_name = 'foreign';
  await expect(
    deleteManagedWorkflow(env as unknown as ApiEnv['Bindings'], project.id, resource),
  ).rejects.toThrow('Another Worker owns');
  expect(uploads).toBe(1);
  registration.script_name = resource.cf_id;
  await deleteManagedWorkflow(env as unknown as ApiEnv['Bindings'], project.id, resource);
  await deleteManagedWorkflow(env as unknown as ApiEnv['Bindings'], project.id, resource);
  expect(scriptSettings).toBeUndefined();
  expect(registration).toBeUndefined();
});

function mockWorkflowProvider(fetchOtherRequests?: typeof fetch) {
  const scripts = new Map<string, unknown>();
  const registrations = new Map<string, unknown>();
  const instances = new Map<string, Array<{ status: string }>>();
  const status = { failRegistration: false };
  const apiFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input));
    if (
      fetchOtherRequests &&
      !pathname.includes('/workflows/') &&
      !pathname.includes('/workers/scripts/void-wf-')
    ) {
      return fetchOtherRequests(input, init);
    }
    if (pathname.endsWith('/instances')) {
      expect(searchParams.get('per_page')).toBe('1');
      return cfSuccess(instances.get(pathname.split('/').at(-2)!) ?? []);
    }
    const script = pathname.includes('/workers/scripts/');
    const provider = script ? scripts : registrations;
    const name = pathname
      .replace(/\/settings$/, '')
      .split('/')
      .at(-1)!;
    if (init?.method === 'DELETE') {
      provider.delete(name);
      return cfSuccess({});
    }
    if (init?.method === 'PUT') {
      if (status.failRegistration && !script) {
        return Response.json(
          { success: false, errors: [{ code: 1234, message: 'Unavailable' }] },
          { status: 503 },
        );
      }
      const body = script
        ? await ((init.body as FormData).get('metadata') as Blob).text()
        : String(init.body);
      const value = JSON.parse(body) as Record<string, unknown>;
      provider.set(name, value);
    }
    return provider.has(name)
      ? cfSuccess(provider.get(name))
      : Response.json(
          { success: false, errors: [{ code: 10_007, message: 'not found' }] },
          { status: 404 },
        );
  });
  vi.stubGlobal('fetch', apiFetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return { apiFetch, scripts, registrations, status, instances };
}

it('releases a recurring schedule before transferring a full account slot to another definition', async () => {
  const { db } = env;
  const owner = await createTestUser(db);
  const project = await createTestProject(db, owner.id);
  const oldDeployment = await createTestDeployment(db, project.id);
  const nextDeployment = await createTestDeployment(db, project.id);
  const schedule = { schedules: [{ cron: '0 6 * * *' }] };
  const oldDefinition = {
    bindingName: 'WORKFLOW_OLD',
    className: 'OldWorkflow',
    settings: schedule,
  };
  const nextDefinition = {
    bindingName: 'WORKFLOW_NEW',
    className: 'NewWorkflow',
    settings: schedule,
  };
  const namespace = 'quota-test';
  const bindings = { ...env, DISPATCH_NAMESPACE: namespace } as unknown as ApiEnv['Bindings'];
  const classes = new Map<string, string>();
  for (const definition of [oldDefinition, nextDefinition]) {
    const name = await managedWorkflowName({
      projectId: project.id,
      className: definition.className,
      namespace,
    });
    classes.set(name, definition.className);
    await db.insert(resources).values({
      id: crypto.randomUUID(),
      project_id: project.id,
      type: 'workflow',
      binding_name: definition.className,
      cf_id: name,
      metadata: { configurable: true, dispatchNamespace: namespace },
    });
  }
  await db
    .update(deployments)
    .set({ manifest: JSON.stringify({ workflows: [oldDefinition] }) })
    .where(eq(deployments.id, oldDeployment.id));
  await db
    .update(projects)
    .set({ active_deployment_id: oldDeployment.id })
    .where(eq(projects.id, project.id));
  const scheduled = new Set([oldDefinition.className]);
  const provider = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const parts = new URL(String(input)).pathname.split('/');
    const settingsRequest = parts.at(-1) === 'settings';
    const name = parts.at(settingsRequest ? -2 : -1)!;
    const className = classes.get(name)!;
    if (settingsRequest) {
      return cfSuccess({
        bindings: [
          {
            name: '__VOID_WORKFLOW_OWNER',
            type: 'plain_text',
            text: JSON.stringify({ projectId: project.id, className, namespace }),
          },
          { name: 'APPS', type: 'dispatch_namespace', namespace },
          {
            name: 'CONTROL',
            type: 'service',
            service: 'void-api',
            entrypoint: 'ManagedWorkflowControl',
          },
          {
            name: 'OWNER',
            type: 'workflow',
            workflow_name: name,
            class_name: 'VoidManagedWorkflow',
          },
        ],
      });
    }
    if (init?.method === 'PUT') {
      const desired = JSON.parse(String(init.body)) as { schedules: Array<unknown> };
      if (desired.schedules.length) {
        scheduled.add(className);
      } else {
        scheduled.delete(className);
      }
      expect(scheduled.size).toBeLessThanOrEqual(1);
    }
    return cfSuccess({
      name,
      script_name: name,
      class_name: 'VoidManagedWorkflow',
      schedules: scheduled.has(className) ? schedule.schedules : [],
    });
  });
  try {
    const undo: Array<() => Promise<void>> = [];
    await reconcileManagedResources(
      bindings,
      db,
      project.id,
      nextDeployment.id,
      {
        version: 7,
        bindings: {},
        workflows: [nextDefinition],
      },
      (restore) => undo.push(restore),
    );
    expect([...scheduled]).toEqual([nextDefinition.className]);
    // Simulate a routing failure *before* the DB committed the new deployment.
    // The committed manifest says Old still owns the schedule; Cloudflare actually scheduled New.
    await reconcileManagedResources(bindings, db, project.id, oldDeployment.id, {
      version: 7,
      bindings: {},
      workflows: [oldDefinition],
    });
    expect([...scheduled]).toEqual([oldDefinition.className]);
    scheduled.clear();
    scheduled.add(nextDefinition.className);
    for (const restore of undo.reverse()) {
      await restore();
    }
    expect([...scheduled]).toEqual([oldDefinition.className]);
  } finally {
    provider.mockRestore();
  }
});

it('rejects all recurring schedules in an over-limit batch before reserving definitions or calling Cloudflare', async () => {
  const { db } = env;
  const owner = await createTestUser(db, 'scheduled-free', 'github', undefined, 'free');
  const project = await createTestProject(db, owner.id);
  const deployment = await createTestDeployment(db, project.id, 'uploading');
  const provider = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected provider request'));
  try {
    const definitions = ['Alpha', 'Beta'].map((name) => ({
      bindingName: 'WORKFLOW_' + name.toUpperCase(),
      className: name + 'Workflow',
      settings: { schedules: [{ cron: '0 6 * * *' }] },
    }));
    await expect(
      prepareManagedWorkflows(
        env as unknown as ApiEnv['Bindings'],
        db,
        project.id,
        deployment.id,
        definitions,
      ),
    ).rejects.toThrow('Your plan allows 1 per project');
    expect(await getProjectResources(db, project.id)).toHaveLength(0);
    expect(provider).not.toHaveBeenCalled();
  } finally {
    provider.mockRestore();
  }
});

it('recovers the definition quota and permits plain deploys after a failed first registration', async () => {
  const { db } = env;
  const project = await createTestProject(
    db,
    (await createTestUser(db, 'failed-workflow-owner')).id,
  );
  const first = await createTestDeployment(db, project.id, 'uploading');
  const definitions = ['Alpha', 'Beta', 'Gamma'].map((name) => ({
    bindingName: 'WORKFLOW_' + name.toUpperCase(),
    className: name + 'Workflow',
    settings: { concurrency: { limit: 1 } },
  }));
  const { apiFetch, scripts, registrations, status } = mockWorkflowProvider();
  status.failRegistration = true;
  const bindings = env as unknown as ApiEnv['Bindings'];
  await expect(
    prepareManagedWorkflows(bindings, db, project.id, first.id, definitions),
  ).rejects.toThrow('Unavailable');
  expect(scripts.size).toBe(1);
  expect(registrations.size).toBe(0);
  await db.update(deployments).set({ status: 'failed' }).where(eq(deployments.id, first.id));
  // The new release and recovery can publish a Worker with no workflows.
  apiFetch.mockClear();
  await reconcileManagedResources(bindings, db, project.id, null, null);
  expect(apiFetch).not.toHaveBeenCalled();
  status.failRegistration = false;
  const next = await createTestDeployment(db, project.id, 'uploading');
  await prepareManagedWorkflows(bindings, db, project.id, next.id, [
    { bindingName: 'WORKFLOW_DELTA', className: 'DeltaWorkflow' },
  ]);
  expect((await getProjectResources(db, project.id)).map((row) => row.binding_name)).toEqual([
    'DeltaWorkflow',
  ]);
  expect(scripts.size).toBe(1);
  expect(registrations.size).toBe(1);
});

it('guides a Free project through replacing a Workflow at its definition limit', async () => {
  const owner = await createTestUser(env.db, 'workflow-replacement-owner');
  const project = await createTestProject(env.db, owner.id);
  mockCfApi({ uploadWorker: () => cfSuccess({}) });
  mockWorkflowProvider(globalThis.fetch);

  async function deploy(names: Array<string>) {
    const request = new Request(`http://localhost/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          version: 7,
          assetManifestVersion: 2,
          type: 'void',
          bindings: {},
          workflows: names.map((name) => ({
            bindingName: 'WORKFLOW_' + name.toUpperCase(),
            className: name + 'Workflow',
          })),
        },
        assetManifest: {},
        workerFiles: {
          'index.js': btoa('export default { fetch() { return new Response("ok"); } }'),
        },
      }),
    });
    const response = await app.fetch(request, env);
    expect(response.status).toBe(200);
    return (await readAllEvents(response)).at(-1);
  }

  const removed = ['Alpha', 'Beta'];
  const replaced = [...removed, 'Delta'];
  expect(await deploy([...removed, 'Gamma'])).toMatchObject({ event: 'done' });
  expect(await deploy(removed)).toMatchObject({ event: 'done' });
  expect(await deploy(replaced)).toMatchObject({
    event: 'error',
    message: expect.stringContaining('Deploy again without it'),
  });
  expect(await deploy(removed)).toMatchObject({ event: 'done' });
  expect(await deploy(replaced)).toMatchObject({ event: 'done' });
});

it('reclaims only enough retired definitions and preserves rollback and unfinished instances', async () => {
  const { db } = env;
  const project = await createTestProject(
    db,
    (await createTestUser(db, 'retired-workflow-owner')).id,
  );
  const old = await createTestDeployment(db, project.id, 'uploading');
  const bindings = env as unknown as ApiEnv['Bindings'];
  const { registrations, apiFetch, instances } = mockWorkflowProvider();
  function definition(name: string) {
    return { bindingName: 'WORKFLOW_' + name.toUpperCase(), className: name + 'Workflow' };
  }
  const previous = ['Alpha', 'Beta', 'Gamma'].map(definition);
  const provisioned = await prepareManagedWorkflows(bindings, db, project.id, old.id, previous);
  await reconcileManagedResources(bindings, db, project.id, old.id, {
    version: 7,
    assetManifestVersion: 2,
    type: 'void',
    bindings: {},
    workflows: previous,
  });
  await db.update(deployments).set({ status: 'live' }).where(eq(deployments.id, old.id));
  const retained = await createTestDeployment(db, project.id);
  await db
    .update(deployments)
    .set({ retained: true, manifest: JSON.stringify({ workflows: [previous[0]] }) })
    .where(eq(deployments.id, retained.id));
  const live = await createTestDeployment(db, project.id);
  await db
    .update(projects)
    .set({ active_deployment_id: live.id })
    .where(eq(projects.id, project.id));
  const beta = provisioned[1].workflow_name;
  const gamma = provisioned[2].workflow_name;
  instances.set(beta, [{ status: 'waiting' }]);
  instances.set(gamma, [{ status: 'complete' }]);
  const next = await createTestDeployment(db, project.id, 'uploading');
  const provision = (names: Array<string>) =>
    prepareManagedWorkflows(bindings, db, project.id, next.id, names.map(definition));
  await expect(provision(['Delta'])).rejects.toThrow('instance history');
  instances.delete(gamma);
  await expect(provision(['Delta', 'Echo'])).rejects.toThrow('no retained deployment uses it');
  expect(registrations.size).toBe(3);
  expect(apiFetch.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
  await provision(['Delta']);
  expect(registrations.has(provisioned[0].workflow_name)).toBe(true);
  expect(registrations.has(beta)).toBe(true);
  expect(registrations.has(provisioned[2].workflow_name)).toBe(false);
  await db.update(deployments).set({ retained: false }).where(eq(deployments.id, retained.id));
  await provision(['Delta', 'Echo']);
  expect(registrations.has(provisioned[0].workflow_name)).toBe(false);
  expect(registrations.has(beta)).toBe(true);
  expect(registrations.size).toBe(3);
  // Expired queued operations do not start another provider call.
  const resource = (await getProjectResources(db, project.id))[0];
  apiFetch.mockClear();
  await expect(
    applyWorkflowSettings(bindings, project.id, resource, undefined, Date.now() - 1),
  ).rejects.toThrow('time limit');
  await expect(
    prepareManagedWorkflows(bindings, db, project.id, next.id, previous, Date.now() - 1),
  ).rejects.toThrow('time limit');
  expect(apiFetch).not.toHaveBeenCalled();
});

it('enforces the plan across different Workflows and releases exactly the admitted generation', async () => {
  const { db } = env;
  const user = await createTestUser(db, 'workflow-plan-owner');
  const project = await createTestProject(db, user.id);
  const deployment = await createTestDeployment(db, project.id);
  const definitions = ['Alpha', 'Beta'].map((name) => ({
    bindingName: 'WORKFLOW_' + name.toUpperCase(),
    className: name + 'Workflow',
  }));
  await db
    .update(deployments)
    .set({
      retained: true,
      manifest: JSON.stringify({ version: 7, type: 'void', bindings: {}, workflows: definitions }),
    })
    .where(eq(deployments.id, deployment.id));
  await db
    .update(projects)
    .set({ active_deployment_id: deployment.id })
    .where(eq(projects.id, project.id));
  const alpha = { projectId: project.id, className: 'AlphaWorkflow' },
    beta = { ...alpha, className: 'BetaWorkflow' };
  const generation = Date.now();
  for (let i = 0; i < 5; i++) {
    expect(
      await resolveWorkflowTarget(db, i % 2 ? alpha : beta, 'slot-' + i, generation),
    ).not.toBeNull();
  }
  expect(await resolveWorkflowTarget(db, alpha, 'overflow', generation)).toBeNull();
  await releaseWorkflowSlot(db, beta, 'slot-0', generation - 1);
  expect(await resolveWorkflowTarget(db, alpha, 'overflow', generation)).toBeNull();
  await releaseWorkflowSlot(db, beta, 'slot-0', generation);
  expect(await resolveWorkflowTarget(db, alpha, 'overflow', generation)).not.toBeNull();
  expect(await resolveWorkflowTarget(db, beta, 'slot-2', generation)).not.toBeNull();
  await db.update(users).set({ plan: 'solo' }).where(eq(users.id, user.id));
  expect(await resolveWorkflowTarget(db, beta, 'slot-0', generation + 1)).not.toBeNull();
  await expect(resolveWorkflowTarget(db, beta, 'slot-0', generation)).rejects.toThrow('replaced');
  const tooMany = Array.from({ length: 13 }, (_, i) => ({
    className: 'Job' + i,
    bindingName: 'WORKFLOW_' + i,
  }));
  const attempt = await createTestDeployment(db, project.id, 'uploading');
  await expect(
    prepareManagedWorkflows(
      env as unknown as ApiEnv['Bindings'],
      db,
      project.id,
      attempt.id,
      tooMany,
    ),
  ).rejects.toThrow('12 Workflow definitions');
  expect(await getProjectResources(db, project.id)).toHaveLength(0);
});

it('reaps terminal instances without discarding waiting or concurrently resumed pins', async () => {
  const { db } = env;
  const project = await createTestProject(db, (await createTestUser(db, 'reap-owner')).id);
  const deployment = await createTestDeployment(db, project.id);
  await db
    .update(deployments)
    .set({
      retained: true,
      manifest: JSON.stringify({
        workflows: [{ bindingName: 'WORKFLOW_TEST', className: 'TestWorkflow' }],
      }),
    })
    .where(eq(deployments.id, deployment.id));
  await db
    .update(projects)
    .set({ active_deployment_id: deployment.id })
    .where(eq(projects.id, project.id));
  await db.insert(workflowRuns).values(
    ['finished', 'sleeping', 'resumed'].map((instance_id) => ({
      project_id: project.id,
      workflow: 'TestWorkflow',
      instance_id,
      deployment_id: deployment.id,
      checked_at: sql`now() - interval '2 hours'`,
    })),
  );
  const apiFetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit) => {
    const url = new URL(String(input));
    expect(url.searchParams.get('simple')).toBe('true');
    expect(init.signal).toBeDefined();
    const id = url.pathname.split('/').at(-1);
    if (id === 'resumed') {
      // An execution reclaimed the pin while the previous execution’s status was in flight.
      await resolveWorkflowTarget(
        db,
        { projectId: project.id, className: 'TestWorkflow' },
        id,
        Date.now(),
      );
    }
    return cfSuccess({ status: id === 'sleeping' ? 'waiting' : 'complete' });
  });
  vi.stubGlobal('fetch', apiFetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  expect(await reapWorkflowRuns(env as unknown as ApiEnv['Bindings'], db, project.id)).toBe(true);
  expect(apiFetch).toHaveBeenCalledTimes(3);
  const remaining = await db
    .select({ id: workflowRuns.instance_id })
    .from(workflowRuns)
    .where(eq(workflowRuns.project_id, project.id));
  expect(remaining.map(({ id }) => id).sort()).toEqual(['resumed', 'sleeping']);
});
