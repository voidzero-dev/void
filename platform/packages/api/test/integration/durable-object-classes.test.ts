import { and, asc, count, eq, like, sql } from 'drizzle-orm';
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
import { createDeployment } from '../../src/db.ts';
import app from '../../src/index.ts';
import { reconcileProjectCleanupJobs } from '../../src/provisioning/cleanup.ts';
import { durableObjectWorkerName } from '../../src/provisioning/durable-objects.ts';
import { retrySandboxControllerCleanup } from '../../src/provisioning/sandbox-controller.ts';
import {
  deployments,
  projectAuditEvents,
  projectCleanupJobs,
  projectMembers,
  projects,
  resources,
  workflowRuns,
} from '../../src/schema.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestCiCredential,
  createTestProject,
  createTestUser,
  mockCfApi,
  readAllEvents,
  setupEnv,
  skipOrphanSweepDelay,
  teardownEnv,
  withTestTransaction,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const context = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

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
});

type ClassList = {
  limit: number;
  classes: Array<{
    className: string;
    inUse: boolean;
    lastDeployedAt: string | null;
    rollbackTargets: number;
  }>;
};

async function createRoomProject() {
  const user = await createTestUser(env.db, 'room-owner', 'github', undefined, 'solo');
  const project = await createTestProject(env.db, user.id, 'room-app');
  const cf = mockCfApi();
  skipOrphanSweepDelay();

  async function request(method: string, path: string, body?: unknown, jwt = user.jwt) {
    return app.fetch(
      new Request(`http://localhost/projects/${project.id}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${jwt}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
      context,
    );
  }

  async function activeId(): Promise<string> {
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    return row.active_deployment_id!;
  }

  /** Deploy an app whose WebSocket routes have these classes. */
  async function deploy(classes: ReadonlyArray<string>) {
    const exports = classes.map((name) => `export class ${name} {}`).join('\n');
    return readAllEvents(
      await request('POST', '/deploy', {
        manifest: {
          version: 3,
          assetManifestVersion: 2,
          type: 'void',
          compatibilityDate: '2026-10-01',
          bindings: {},
          ...(classes.length > 0 && {
            websocket: {
              routes: classes.map((className) => ({ className, bindingName: className })),
              classes,
            },
          }),
        },
        assetManifest: {},
        workerFiles: { 'index.js': btoa(`${exports}\nexport default {};`) },
      }),
    );
  }

  const review = (className: string, jwt?: string) =>
    request('GET', `/durable-objects/${className}/deletion`, undefined, jwt);
  const confirm = (className: string, confirmation: string, jwt?: string) =>
    request('DELETE', `/durable-objects/${className}?confirmation=${confirmation}`, undefined, jwt);

  return {
    user,
    project,
    cf,
    request,
    activeId,
    deploy,
    async publish(...classes: ReadonlyArray<string>): Promise<string> {
      expect(await deploy(classes)).toContainEqual(expect.objectContaining({ event: 'done' }));
      return activeId();
    },
    rollback: (deploymentId: string) => request('POST', '/rollback', { deploymentId }),
    review,
    confirm,
    /** Review a deletion and confirm exactly that, as the CLI does. */
    async remove(className: string, jwt?: string): Promise<Response> {
      const reviewed = await review(className, jwt);
      if (!reviewed.ok) {
        return reviewed;
      }
      const { confirmation } = await reviewed.json<{ confirmation: string }>();
      return confirm(className, confirmation, jwt);
    },
    async list(): Promise<ClassList> {
      const response = await request('GET', '/durable-objects');
      expect(response.status).toBe(200);
      return response.json<ClassList>();
    },
    /** The storage Cloudflare holds for a class. */
    async storage(className: string): Promise<string | undefined> {
      return cf.state.hostScripts
        .get(await durableObjectWorkerName(project.id, className))
        ?.classes.get(className);
    },
    /** Run the hourly retry as if every job were due. */
    async runCleanup(): Promise<void> {
      await env.db.update(projectCleanupJobs).set({ next_attempt_at: sql`now()` });
      await reconcileProjectCleanupJobs(
        env.db,
        env as unknown as Parameters<typeof reconcileProjectCleanupJobs>[1],
      );
    },
  };
}

/** Cloudflare refuses to delete class scripts until `restore` is called. */
function failClassDeletes(): { restore: () => void } {
  const provider = globalThis.fetch;
  let failing = true;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    failing && init?.method === 'DELETE' && String(input).includes('/scripts/void-do-')
      ? cfError('Internal error', 500)
      : provider(input, init),
  );
  return {
    restore: () => {
      failing = false;
    },
  };
}

/** Fail the requests about class scripts that `matches`, until `restore` is called. */
function failClassRequests(
  matches: (request: { method: string; url: string; deleted: boolean }) => boolean,
  { afterwards = false }: { afterwards?: boolean } = {},
): { failed: () => number; restore: () => void } {
  const provider = globalThis.fetch;
  let failing = true;
  let failed = 0;
  let deleted = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (failing && url.includes('/scripts/void-do-') && matches({ method, url, deleted })) {
      failed++;
      if (afterwards) {
        await provider(input, init);
        throw new Error('connection lost');
      }
      return cfError('Internal error', 500);
    }
    const response = await provider(input, init);
    deleted ||= method === 'DELETE' && url.includes('/scripts/void-do-');
    return response;
  });
  return {
    failed: () => failed,
    restore: () => {
      failing = false;
    },
  };
}

function storageJobs() {
  return env.db
    .select()
    .from(projectCleanupJobs)
    .where(eq(projectCleanupJobs.kind, 'durable-object-storage'));
}

describe('listing Durable Object classes', () => {
  it('shows which classes are unused and which deployments still need them', async () => {
    const { user, publish, list, review, request, project } = await createRoomProject();
    const first = await publish('ChatWs', 'LobbyWs');
    const second = await publish('ChatWs', 'LobbyWs');
    await publish('ChatWs');

    const { limit, classes } = await list();
    expect(limit).toBe(32);
    expect(classes).toEqual([
      {
        className: 'ChatWs',
        inUse: true,
        lastDeployedAt: expect.any(String),
        rollbackTargets: 2,
      },
      {
        className: 'LobbyWs',
        inUse: false,
        lastDeployedAt: expect.any(String),
        rollbackTargets: 2,
      },
    ]);

    expect(await (await review('LobbyWs')).json()).toEqual({
      className: 'LobbyWs',
      storesData: true,
      rollbackDeployments: [
        { id: second, deployedAt: expect.any(String) },
        { id: first, deployedAt: expect.any(String) },
      ],
      confirmation: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    const reader = await createTestUser(env.db, 'room-reader');
    await env.db.insert(projectMembers).values({
      project_id: project.id,
      user_id: reader.id,
      role: 'reader',
      added_by_user_id: user.id,
    });
    expect((await request('GET', '/durable-objects', undefined, reader.jwt)).status).toBe(200);
  });
});

describe('counting the deployments that lose rollback', () => {
  // Checked apart: counted twice and left out would add up to the right number.
  it.each([
    [
      'binds the class twice',
      {
        manifest: sql`jsonb_set(${deployments.manifest}::jsonb, '{durableObjects,bindings}',
          ${deployments.manifest}::jsonb #> '{durableObjects,bindings}'
          || '[{"bindingName":"LOBBY_AGAIN","className":"LobbyWs","storage":"sqlite"}]')::text`,
      },
    ],
    ['has no deploy time', { deployed_at: null }],
  ])('agrees with the review when a deployment %s', async (_case, change) => {
    const { publish, list, review } = await createRoomProject();
    const changed = await publish('LobbyWs');
    const other = await publish('LobbyWs');
    await publish();
    await env.db.update(deployments).set(change).where(eq(deployments.id, changed));

    const { rollbackDeployments } = await (
      await review('LobbyWs')
    ).json<{ rollbackDeployments: Array<{ id: string }> }>();
    expect(rollbackDeployments.map(({ id }) => id)).toEqual([other, changed]);
    expect((await list()).classes).toEqual([
      expect.objectContaining({ rollbackTargets: 2, lastDeployedAt: expect.any(String) }),
    ]);
  });
});

describe('deleting a Durable Object class', () => {
  it('deletes its storage, and rollback to the deployments that need it', async () => {
    const { cf, project, user, publish, remove, rollback, list, storage, activeId, runCleanup } =
      await createRoomProject();
    const before = await publish('ChatWs');
    const withLobby = await publish('ChatWs', 'LobbyWs');
    const live = await publish('ChatWs');
    const chat = await storage('ChatWs');

    const response = await remove('LobbyWs');
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      className: 'LobbyWs',
      storage: 'deleted',
      retiredDeployments: [withLobby],
      remaining: 1,
      limit: 32,
    });
    expect(await storage('LobbyWs')).toBeUndefined();
    expect((await list()).classes.map(({ className }) => className)).toEqual(['ChatWs']);

    const refused = await rollback(withLobby);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: 'deployment_not_retained' });
    expect(await activeId()).toBe(live);

    // Dispatch may still route to a deployment that was just replaced, so its Worker goes later.
    const worker = `user-${project.slug}-${withLobby}`;
    await reconcileProjectCleanupJobs(
      env.db,
      env as unknown as Parameters<typeof reconcileProjectCleanupJobs>[1],
    );
    expect(cf.state.hostScripts.has(worker)).toBe(true);
    await runCleanup();
    expect(cf.state.hostScripts.has(worker)).toBe(false);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);

    // Nothing else changed.
    expect(await storage('ChatWs')).toBe(chat);
    expect((await rollback(before)).status).toBe(200);
    expect(await activeId()).toBe(before);

    expect(
      await env.db
        .select({
          actor: projectAuditEvents.actor_user_id,
          role: projectAuditEvents.actor_role,
          details: projectAuditEvents.details,
        })
        .from(projectAuditEvents)
        .where(eq(projectAuditEvents.action, 'durable_object_deleted')),
    ).toEqual([
      {
        actor: user.id,
        role: 'owner',
        details: { className: 'LobbyWs', retiredDeployments: [withLobby] },
      },
    ]);
  });

  it('frees a place for a new class in a full project', async () => {
    const { deploy, publish, remove, list } = await createRoomProject();
    const rooms = Array.from({ length: 31 }, (_, index) => `Room${index}Ws`);
    await publish(...rooms, 'LobbyWs');
    await publish(...rooms);
    expect(await deploy([...rooms, 'NewWs'])).toContainEqual(
      expect.objectContaining({
        event: 'error',
        message: expect.stringContaining(
          'These are unused: LobbyWs. To delete one for good, run `void project durable-objects delete <class>`.',
        ),
      }),
    );

    expect((await remove('LobbyWs')).status).toBe(200);
    await publish(...rooms, 'NewWs');
    expect((await list()).classes).toHaveLength(32);
  }, 60_000);

  it('gives a class that is added back new, empty storage', async () => {
    const { publish, remove, storage } = await createRoomProject();
    await publish('LobbyWs');
    const old = await storage('LobbyWs');
    await publish();
    expect((await remove('LobbyWs')).status).toBe(200);

    await publish('LobbyWs');
    const added = await storage('LobbyWs');
    expect(added).toEqual(expect.any(String));
    expect(added).not.toBe(old);
  });

  it('refuses a class the live deployment uses', async () => {
    const { publish, remove, storage } = await createRoomProject();
    await publish('ChatWs');
    const response = await remove('ChatWs');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'durable_object_class_in_use',
      message:
        'ChatWs is used by the live deployment. Remove it from the app and deploy, then delete it.',
    });
    expect(await storage('ChatWs')).toEqual(expect.any(String));
  });

  it('counts a class as used when the live deployment is from before rooms had lasting storage', async () => {
    const { publish, remove, storage } = await createRoomProject();
    const live = await publish('ChatWs');
    // Such a deployment names its rooms but was never bound to the lasting storage.
    await env.db
      .update(deployments)
      .set({ manifest: sql`(${deployments.manifest}::jsonb - 'durableObjects')::text` })
      .where(eq(deployments.id, live));
    expect((await remove('ChatWs')).status).toBe(409);
    expect(await storage('ChatWs')).toEqual(expect.any(String));
  });

  it('refuses while a deployment is running', async () => {
    const { project, publish, remove, storage } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const running = await createDeployment(env.db, project.id, null);
    const response = await remove('LobbyWs');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'deployment_in_progress',
      deployment: running.id,
    });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it('refuses while a Workflow run needs a deployment that uses the class', async () => {
    const { project, publish, remove, storage } = await createRoomProject();
    const old = await publish('LobbyWs');
    await publish();
    await env.db
      .update(deployments)
      .set({ manifest: sql`(${deployments.manifest}::jsonb || '{"workflows":[]}')::text` })
      .where(eq(deployments.id, old));
    await env.db.insert(workflowRuns).values({
      project_id: project.id,
      workflow: 'ReportWorkflow',
      instance_id: 'sleeping',
      deployment_id: old,
    });
    const response = await remove('LobbyWs');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      message: `A Workflow run still uses ${old}, which uses LobbyWs. Delete the class when the run finishes.`,
    });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));

    await env.db.delete(workflowRuns);
    expect((await remove('LobbyWs')).status).toBe(200);
  });

  it('refuses a collaborator', async () => {
    const { user, project, publish, remove, storage } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const collaborator = await createTestUser(env.db, 'room-collaborator');
    await env.db.insert(projectMembers).values({
      project_id: project.id,
      user_id: collaborator.id,
      role: 'collaborator',
      added_by_user_id: user.id,
    });
    const response = await remove('LobbyWs', collaborator.jwt);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      message:
        'Deleting stored data requires the admin or owner role. Ask a project admin or owner.',
    });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it.each([
    ['a rollback', 'rollback-lease', 'pending'],
    ['a failed deployment being undone', null, 'compensating'],
  ] as const)('refuses during %s', async (_operation, source, status) => {
    const { project, publish, remove, storage } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const running = await createDeployment(env.db, project.id, null, source);
    await env.db.update(deployments).set({ status }).where(eq(deployments.id, running.id));
    const response = await remove('LobbyWs');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'deployment_in_progress' });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it('refuses a deploy token, for listing too', async () => {
    const { user, project, publish, remove, confirm, request, storage } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const { token } = await createTestCiCredential(env.db, {
      projectId: project.id,
      userId: user.id,
    });
    expect((await remove('LobbyWs', token)).status).toBe(403);
    expect((await confirm('LobbyWs', 'a'.repeat(64), token)).status).toBe(403);
    expect((await request('GET', '/durable-objects', undefined, token)).status).toBe(403);
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it('does not reach a class of another project', async () => {
    const { user, publish, storage } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const other = await createTestProject(env.db, user.id, 'other-app');
    const response = await app.fetch(
      new Request(
        `http://localhost/projects/${other.id}/durable-objects/LobbyWs?confirmation=${'a'.repeat(64)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${user.jwt}` },
        },
      ),
      env,
      context,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'durable_object_class_not_found' });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it('deletes once when two people delete it at the same time', async () => {
    const { publish, remove, storage } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const responses = await Promise.all([remove('LobbyWs'), remove('LobbyWs')]);
    expect(new Set(responses.map(({ status }) => status))).toEqual(new Set([200, 404]));
    expect(await storage('LobbyWs')).toBeUndefined();
    expect(
      await env.db
        .select()
        .from(projectAuditEvents)
        .where(eq(projectAuditEvents.action, 'durable_object_deleted')),
    ).toHaveLength(1);
  });

  it('keeps rollback to a deployment that holds its own rooms of the same name', async () => {
    const { publish, remove, list } = await createRoomProject();
    const earlier = await publish('LobbyWs');
    // From before rooms had lasting storage: it names its rooms, but is not bound to it.
    await env.db
      .update(deployments)
      .set({ manifest: sql`(${deployments.manifest}::jsonb - 'durableObjects')::text` })
      .where(eq(deployments.id, earlier));
    await publish();
    expect((await list()).classes).toEqual([
      expect.objectContaining({ className: 'LobbyWs', inUse: false, rollbackTargets: 0 }),
    ]);
    expect(await (await remove('LobbyWs')).json()).toMatchObject({ retiredDeployments: [] });
    const [row] = await env.db.select().from(deployments).where(eq(deployments.id, earlier));
    expect(row.retained).toBe(true);
  });

  it('answers 404 for a class the project does not have, such as one already deleted', async () => {
    const { publish, remove } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    expect((await remove('LobbyWs')).status).toBe(200);
    const response = await remove('LobbyWs');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'durable_object_class_not_found' });
  });
});

describe('a class that a failed deploy recorded but did not finish creating', () => {
  /** Fail the upload that creates a class's script, before or after Cloudflare saves it. */
  async function deployFailing(
    { project, deploy }: Awaited<ReturnType<typeof createRoomProject>>,
    className: string,
    { saved, others = ['ChatWs'] }: { saved: boolean; others?: Array<string> },
  ): Promise<void> {
    const script = await durableObjectWorkerName(project.id, className);
    const provider = globalThis.fetch;
    let failing = true;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (failing && init?.method === 'PUT' && String(input).endsWith(`/scripts/${script}`)) {
        if (saved) {
          await provider(input, init);
        }
        throw new Error('connection lost');
      }
      return provider(input, init);
    });
    expect(await deploy([...others, className])).toContainEqual(
      expect.objectContaining({ event: 'error' }),
    );
    failing = false;
  }

  it('is not listed or counted, and deleting it leaves nothing behind', async () => {
    const roomProject = await createRoomProject();
    const { project, publish, list, remove, storage } = roomProject;
    await publish('ChatWs');
    await deployFailing(roomProject, 'FailedWs', { saved: false });
    await deployFailing(roomProject, 'LobbyWs', { saved: false });
    expect((await list()).classes.map(({ className }) => className)).toEqual(['ChatWs']);

    const response = await remove('LobbyWs');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      storage: 'deleted',
      retiredDeployments: [],
      remaining: 1,
    });
    const rows = await env.db.select().from(resources).where(eq(resources.project_id, project.id));
    expect(rows.map(({ binding_name }) => binding_name).sort()).toEqual(['ChatWs', 'FailedWs']);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);

    await publish('ChatWs', 'LobbyWs');
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it('is reported as deleted even when a deploy creates it again right after', async () => {
    const roomProject = await createRoomProject();
    const { publish, review, confirm, storage } = roomProject;
    await publish('ChatWs');
    await deployFailing(roomProject, 'LobbyWs', { saved: true });
    const { confirmation } = await (await review('LobbyWs')).json<{ confirmation: string }>();
    // The deploy runs between the deletion's cleanup and the command's answer.
    const transaction = env.db.transaction.bind(env.db);
    let calls = 0;
    const spy = vi.spyOn(env.db, 'transaction').mockImplementation(async (run, config) => {
      const result = await transaction(run, config);
      if (++calls === 2) {
        spy.mockRestore();
        await publish('ChatWs', 'LobbyWs');
      }
      return result;
    });
    const response = await confirm('LobbyWs', confirmation);
    expect(await response.json()).toMatchObject({ storage: 'deleted' });
    expect(response.status).toBe(200);
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it('has its script deleted when the upload reached Cloudflare', async () => {
    const roomProject = await createRoomProject();
    const { publish, list, remove, storage } = roomProject;
    await publish('ChatWs');
    await deployFailing(roomProject, 'LobbyWs', { saved: true });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
    expect((await list()).classes.map(({ className }) => className)).toEqual(['ChatWs']);

    expect((await remove('LobbyWs')).status).toBe(200);
    expect(await storage('LobbyWs')).toBeUndefined();
  });

  it('is not named as a class to delete when the project is full', async () => {
    const roomProject = await createRoomProject();
    const { deploy, publish, list } = roomProject;
    await deployFailing(roomProject, 'FailedWs', { saved: false, others: [] });
    const rooms = Array.from({ length: 31 }, (_, index) => `Room${index}Ws`);
    await publish(...rooms, 'LobbyWs');
    await publish(...rooms);
    expect((await list()).classes).toHaveLength(32);
    expect(await deploy([...rooms, 'NewWs'])).toContainEqual(
      expect.objectContaining({
        event: 'error',
        message: expect.stringContaining('These are unused: LobbyWs. To delete one'),
      }),
    );
  }, 60_000);
});

describe('a deletion acts only on what was reviewed', () => {
  it('is refused, like listing, when the live deployment is not recorded', async () => {
    const { project, publish, request, confirm, review, storage } = await createRoomProject();
    await publish('LobbyWs');
    await env.db
      .update(projects)
      .set({ active_deployment_id: null })
      .where(eq(projects.id, project.id));
    for (const response of [
      await request('GET', '/durable-objects'),
      await review('LobbyWs'),
      await confirm('LobbyWs', 'a'.repeat(64)),
    ]) {
      expect.soft(response.status).toBe(409);
      expect.soft(await response.json()).toMatchObject({ error: 'project_requires_normalization' });
    }
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it('keeps storage that replaced the reviewed storage under the same name', async () => {
    const { publish, review, confirm, remove, storage, project } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const { confirmation } = await (await review('LobbyWs')).json<{ confirmation: string }>();
    await remove('LobbyWs');
    const replacement = await publish('LobbyWs');
    const second = await storage('LobbyWs');
    await publish();

    const response = await confirm('LobbyWs', confirmation);
    expect.soft(response.status).toBe(409);
    expect.soft(await response.json()).toMatchObject({ error: 'durable_object_deletion_changed' });
    expect(await storage('LobbyWs')).toBe(second);
    const [row] = await env.db.select().from(deployments).where(eq(deployments.id, replacement));
    expect(row.retained).toBe(true);
    expect(
      await env.db.select().from(resources).where(eq(resources.project_id, project.id)),
    ).toHaveLength(1);
  });

  it('is refused when more deployments would lose rollback than were reviewed', async () => {
    const { publish, review, confirm, storage } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const { confirmation } = await (await review('LobbyWs')).json<{ confirmation: string }>();
    const later = await publish('LobbyWs');
    await publish();

    const response = await confirm('LobbyWs', confirmation);
    expect.soft(response.status).toBe(409);
    expect.soft(await response.json()).toMatchObject({ error: 'durable_object_deletion_changed' });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
    const [row] = await env.db.select().from(deployments).where(eq(deployments.id, later));
    expect(row.retained).toBe(true);
  });

  it('is refused once the class was live again, because the app may have saved more', async () => {
    const { publish, rollback, review, confirm, remove, storage } = await createRoomProject();
    const withLobby = await publish('LobbyWs');
    const withoutLobby = await publish('ChatWs');
    const reviewed = async () =>
      (await (await review('LobbyWs')).json<{ confirmation: string }>()).confirmation;
    const confirmation = await reviewed();
    expect((await rollback(withLobby)).status).toBe(200);
    expect((await rollback(withoutLobby)).status).toBe(200);

    const response = await confirm('LobbyWs', confirmation);
    expect.soft(response.status).toBe(409);
    expect.soft(await response.json()).toMatchObject({ error: 'durable_object_deletion_changed' });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));

    // A deploy that has nothing to do with the class leaves a review valid.
    const current = await reviewed();
    await publish('ChatWs', 'OtherWs');
    expect(await reviewed()).toBe(current);
    expect((await remove('LobbyWs')).status).toBe(200);
  });

  // Each rollback fails after Cloudflare applied its upload, so its retry finds nothing to move.
  it.each([
    ['the answer to the upload is lost', 'lost'],
    ['Cloudflare still shows the old Worker', 'stale'],
  ] as const)(
    'is refused after the class was live again when %s, both ways',
    async (_how, failure) => {
      const { project, cf, publish, rollback, activeId, review, confirm, storage } =
        await createRoomProject();
      const withLobby = await publish('LobbyWs');
      const withoutLobby = await publish('ChatWs');
      const { confirmation } = await (await review('LobbyWs')).json<{ confirmation: string }>();

      const script = await durableObjectWorkerName(project.id, 'LobbyWs');
      const provider = globalThis.fetch;
      let step: 'fail' | 'failed' | 'ok' = 'ok';
      let before: unknown;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (step === 'ok' || !url.includes(`/scripts/${script}`)) {
          return provider(input, init);
        }
        if (method === 'PUT' && step === 'fail') {
          step = 'failed';
          before = structuredClone(cf.state.hostScripts.get(script)!.bindings);
          const response = await provider(input, init);
          if (failure === 'lost') {
            throw new Error('connection lost');
          }
          return response;
        }
        if (step === 'failed' && failure === 'lost' && method === 'PUT') {
          // Undoing the move fails too.
          return cfError('Internal error', 500);
        }
        return step === 'failed' && failure === 'stale' && url.endsWith('/bindings')
          ? cfSuccess(before)
          : provider(input, init);
      });
      for (const target of [withLobby, withoutLobby]) {
        step = 'fail';
        expect((await rollback(target)).status).toBe(500);
        step = 'ok';
        expect((await rollback(target)).status).toBe(200);
        expect(await activeId()).toBe(target);
      }

      const response = await confirm('LobbyWs', confirmation);
      expect.soft(response.status).toBe(409);
      expect
        .soft(await response.json())
        .toMatchObject({ error: 'durable_object_deletion_changed' });
      expect(await storage('LobbyWs')).toEqual(expect.any(String));
    },
    30_000,
  );

  it('is refused without a confirmation, as an older CLI would send it', async () => {
    const { publish, request, storage } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const response = await request('DELETE', '/durable-objects/LobbyWs');
    expect.soft(response.status).toBe(400);
    expect.soft(await response.json()).toMatchObject({
      error: 'durable_object_confirmation_required',
      message: expect.stringContaining('Upgrade `void`'),
    });
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });
});

describe('a deletion ends only on proof', () => {
  it('keeps its retry while Cloudflare still has the Worker but shows no bindings', async () => {
    const { publish, deploy, remove, storage, runCleanup } = await createRoomProject();
    await publish('LobbyWs');
    const old = await storage('LobbyWs');
    await publish();
    const provider = globalThis.fetch;
    let accepted = false;
    let stuck = true;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (stuck && url.includes('/scripts/void-do-')) {
        if (init?.method === 'DELETE') {
          accepted = true;
          return cfSuccess(null);
        }
        if (accepted && url.endsWith('/bindings')) {
          return cfSuccess([]);
        }
        if (accepted && url.endsWith('/settings')) {
          return cfSuccess({ bindings: [] });
        }
      }
      return provider(input, init);
    });
    expect.soft(await (await remove('LobbyWs')).json()).toMatchObject({ storage: 'pending' });
    expect.soft(await storageJobs()).toHaveLength(1);
    expect
      .soft(await deploy(['LobbyWs']))
      .toContainEqual(expect.objectContaining({ event: 'error' }));

    stuck = false;
    await runCleanup();
    expect(await storage('LobbyWs')).toBeUndefined();
    await publish('LobbyWs');
    expect(await storage('LobbyWs')).not.toBe(old);
  });

  it.each([
    ['deployed again', true],
    ['created again by a deploy that then failed', false],
  ])(
    'never mistakes storage for the one a stale job names when the class was %s',
    async (_how, recorded) => {
      const { project, cf, publish, remove, storage, runCleanup } = await createRoomProject();
      await publish('LobbyWs');
      await publish();
      const script = await durableObjectWorkerName(project.id, 'LobbyWs');
      const saved = cf.state.hostScripts.get(script)!;
      const [row] = await env.db
        .select()
        .from(resources)
        .where(eq(resources.project_id, project.id));
      // Cloudflare deletes the first storage, but the answer is lost, so its job stays.
      const lost = failClassRequests(({ method }) => method === 'DELETE', { afterwards: true });
      await remove('LobbyWs');
      lost.restore();
      // An earlier platform release then creates the class again, with new storage.
      cf.state.hostScripts.set(script, {
        ...saved,
        classes: new Map([['LobbyWs', 'ns_second']]),
        bindings: saved.bindings.map((binding) =>
          binding.type === 'durable_object_namespace'
            ? { ...binding, namespace_id: 'ns_second' }
            : binding,
        ),
      });
      await env.db.insert(resources).values({
        ...row,
        metadata: { ...row.metadata, namespaceId: recorded ? 'ns_second' : undefined },
      });

      if (!recorded) {
        // The stale job ends without touching the new storage, which it was never about.
        await runCleanup();
        expect.soft(await storageJobs()).toEqual([]);
        expect.soft(await storage('LobbyWs')).toBe('ns_second');
      }
      const response = await remove('LobbyWs');
      expect.soft(await response.json()).toMatchObject({ storage: 'deleted' });
      await runCleanup();
      expect.soft(await storage('LobbyWs')).toBeUndefined();
      expect(await storageJobs()).toEqual([]);
      await publish('LobbyWs');
      expect(await storage('LobbyWs')).not.toBe('ns_second');
    },
  );
});

describe('retiring the deployments a class takes with it', () => {
  it('leaves their Workers to the delayed cleanup when a Sandbox cleanup is unfinished', async () => {
    const { project, cf, publish, remove, runCleanup } = await createRoomProject();
    const replaced = await publish('LobbyWs');
    await publish();
    // Its candidate controller could not be deleted at cutover.
    await env.db
      .update(deployments)
      .set({
        admission_protocol: 4,
        manifest: sql`(${deployments.manifest}::jsonb || ${JSON.stringify({
          sandbox: {
            bindingName: 'SANDBOX',
            className: 'Sandbox',
            containerName: 'sandbox',
            image: 'registry.example.com/app@sha256:0',
            runtime: { protocol: 2, controller: 'dpl_other', cleanupComplete: false },
          },
        })}::jsonb)::text`,
      })
      .where(eq(deployments.id, replaced));
    await remove('LobbyWs');

    const worker = `user-${project.slug}-${replaced}`;
    await retrySandboxControllerCleanup(env.db, env);
    expect(cf.state.hostScripts.has(worker)).toBe(true);
    await runCleanup();
    expect(cf.state.hostScripts.has(worker)).toBe(false);
  });

  it('does not hold up other cleanup while their Worker deletions fail', async () => {
    const { project, publish, remove, runCleanup } = await createRoomProject();
    const first = await publish('LobbyWs');
    await publish();
    await env.db.execute(sql`
      INSERT INTO deployments (id, project_id, status, retained, manifest, deployed_at)
      SELECT 'dpl_bulk' || n, project_id, 'live', true, manifest, deployed_at
      FROM deployments, generate_series(1, 99) AS n WHERE id = ${first}`);
    await remove('LobbyWs');
    await env.db.execute(
      sql`UPDATE project_cleanup_jobs SET next_attempt_at = now() - interval '1 hour'`,
    );
    await env.db.insert(projectCleanupJobs).values({
      target: 'routing-key:other',
      project_id: 'proj_other',
      kind: 'routing-key',
      payload: { key: 'other' },
    });
    await env.ROUTING.put('other', 'value');
    const provider = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'DELETE' && String(input).includes(`/scripts/user-${project.slug}-`)
        ? cfError('Internal error', 500)
        : provider(input, init),
    );
    // 100 failing jobs were due first, so two runs try each of them once, and the third is next.
    for (let runs = 0; runs < 3; runs++) {
      await reconcileProjectCleanupJobs(
        env.db,
        env as unknown as Parameters<typeof reconcileProjectCleanupJobs>[1],
      );
      // An hour passes before the next run.
      await env.db.execute(
        sql`UPDATE project_cleanup_jobs SET next_attempt_at = next_attempt_at - interval '1 hour'`,
      );
    }
    expect(await env.ROUTING.get('other')).toBeNull();
    // The rest is still there to retry.
    vi.stubGlobal('fetch', provider);
    await runCleanup();
    await runCleanup();
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  }, 60_000);

  it('works for a project that keeps every deployment', async () => {
    const { project, publish, remove, storage } = await createRoomProject();
    const first = await publish('LobbyWs');
    await publish();
    await env.db.execute(sql`
      INSERT INTO deployments (id, project_id, status, retained, manifest, deployed_at)
      SELECT 'dpl_bulk' || n, project_id, 'live', true,
        '{"durableObjects":{"bindings":[{"bindingName":"LobbyWs","className":"LobbyWs","storage":"sqlite"}]}}',
        deployed_at
      FROM deployments, generate_series(1, 13107) AS n WHERE id = ${first}`);
    const response = await remove('LobbyWs');
    expect(response.status).toBe(200);
    expect(
      (await response.json<{ retiredDeployments: Array<string> }>()).retiredDeployments,
    ).toHaveLength(13_108);
    expect(await storage('LobbyWs')).toBeUndefined();
    const [{ retained }] = await env.db
      .select({ retained: count() })
      .from(deployments)
      .where(and(eq(deployments.project_id, project.id), eq(deployments.retained, true)));
    expect(retained).toBe(1);
    const [{ jobs }] = await env.db.select({ jobs: count() }).from(projectCleanupJobs);
    expect(jobs).toBe(13_108);
  }, 60_000);
});

describe('when Cloudflare fails to delete the storage', () => {
  it('frees the place at once and retries later', async () => {
    const { publish, remove, list, storage, runCleanup } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const provider = failClassDeletes();
    const response = await remove('LobbyWs');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ storage: 'pending', remaining: 0 });
    expect((await list()).classes).toEqual([]);
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
    // A deploy without the class is not held up by the unfinished deletion.
    await publish('ChatWs');

    provider.restore();
    await runCleanup();
    expect(await storage('LobbyWs')).toBeUndefined();
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it.each([
    ['reading the script before the delete', ({ method, deleted }) => method === 'GET' && !deleted],
    ['the delete', ({ method }) => method === 'DELETE'],
    ['the check that it is gone', ({ method, deleted }) => method === 'GET' && deleted],
  ] satisfies Array<[string, Parameters<typeof failClassRequests>[0]]>)(
    'finishes on a retry when %s fails',
    async (_call, matches) => {
      const { publish, remove, storage, list, runCleanup } = await createRoomProject();
      await publish('LobbyWs');
      await publish();
      const provider = failClassRequests(matches);
      expect(await (await remove('LobbyWs')).json()).toMatchObject({ storage: 'pending' });
      expect(provider.failed()).toBeGreaterThan(0);
      expect((await list()).classes).toEqual([]);
      expect(await env.db.select().from(projectCleanupJobs)).toContainEqual(
        expect.objectContaining({ kind: 'durable-object-storage' }),
      );

      provider.restore();
      await runCleanup();
      expect(await storage('LobbyWs')).toBeUndefined();
      expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
      await publish('LobbyWs');
      expect(await storage('LobbyWs')).toEqual(expect.any(String));
    },
  );

  it('finishes on a retry when Cloudflare deletes the script but the answer is lost', async () => {
    const { publish, remove, storage, runCleanup } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const provider = failClassRequests(({ method }) => method === 'DELETE', { afterwards: true });
    expect(await (await remove('LobbyWs')).json()).toMatchObject({ storage: 'pending' });
    expect(await storage('LobbyWs')).toBeUndefined();

    provider.restore();
    // Two scheduled runs can overlap.
    await Promise.all([runCleanup(), runCleanup()]);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
    await publish('LobbyWs');
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
  });

  it('still finishes after a deploy failed to add the class back', async () => {
    const { deploy, publish, rollback, remove, list, storage, runCleanup } =
      await createRoomProject();
    await publish('LobbyWs');
    const before = await publish();
    await publish('ChatWs');
    const provider = failClassDeletes();
    await remove('LobbyWs');
    expect(await deploy(['ChatWs', 'LobbyWs'])).toContainEqual(
      expect.objectContaining({ event: 'error' }),
    );
    // The deploy stopped before it recorded the class, so nothing holds up a rollback or a deploy.
    expect((await rollback(before)).status).toBe(200);
    await publish('ChatWs');
    expect((await list()).classes.map(({ className }) => className)).toEqual(['ChatWs']);
    expect((await remove('LobbyWs')).status).toBe(404);
    provider.restore();
    await runCleanup();
    expect(await storage('LobbyWs')).toBeUndefined();
    expect(await storage('ChatWs')).toEqual(expect.any(String));
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it('keeps the storage when the earlier release adopts it before the command deletes it', async () => {
    const { project, publish, review, confirm, storage, list } = await createRoomProject();
    await publish('LobbyWs');
    const old = await storage('LobbyWs');
    await publish();
    const [row] = await env.db.select().from(resources).where(eq(resources.project_id, project.id));
    const reviewed = await review('LobbyWs');
    const { confirmation } = reviewed.ok
      ? await reviewed.json<{ confirmation: string }>()
      : { confirmation: '' };
    // While a platform upgrade rolls out, a deploy on the earlier release can run between the
    // command's two transactions. It finds the script still there and binds it.
    const transaction = env.db.transaction.bind(env.db);
    let calls = 0;
    vi.spyOn(env.db, 'transaction').mockImplementation(async (run, config) => {
      if (++calls === 2) {
        await env.db.insert(resources).values(row);
      }
      return transaction(run, config);
    });
    const response = await confirm('LobbyWs', confirmation);
    vi.mocked(env.db.transaction).mockRestore();
    expect.soft(response.status).toBe(409);
    expect.soft(await response.json()).toMatchObject({ error: 'durable_object_deletion_canceled' });
    expect(await storage('LobbyWs')).toBe(old);
    expect((await list()).classes.map(({ className }) => className)).toEqual(['LobbyWs']);
    expect(await storageJobs()).toEqual([]);
    expect(
      await env.db
        .select({ action: projectAuditEvents.action })
        .from(projectAuditEvents)
        .orderBy(asc(projectAuditEvents.seq)),
    ).toEqual([
      { action: 'durable_object_deleted' },
      { action: 'durable_object_deletion_canceled' },
    ]);
  });

  it('keeps the storage when an earlier platform release gave it back to the live app', async () => {
    const { project, publish, remove, storage, runCleanup } = await createRoomProject();
    const withLobby = await publish('LobbyWs');
    const old = (await storage('LobbyWs'))!;
    await publish();
    const [row] = await env.db.select().from(resources).where(eq(resources.project_id, project.id));
    expect(row.metadata.namespaceId).toBe(old);
    const provider = failClassDeletes();
    await remove('LobbyWs');
    provider.restore();
    const [job] = await env.db
      .select()
      .from(projectCleanupJobs)
      .where(like(projectCleanupJobs.target, '%void-do-%'));
    // The kinds the release before this one runs. It would delete the storage without a check.
    expect
      .soft([
        'cf-resource',
        'worker',
        'worker-bundle',
        'project-assets',
        'routing-key',
        'routing-put',
        'cron',
        'custom-hostname',
        'project-ingress',
        'artifacts-namespace',
        'artifacts-tokens',
      ])
      .not.toContain(job.kind);

    // Rolled back to that release, the platform deploys the class again: it finds the script
    // still there and adopts it.
    await env.db.insert(resources).values(row);
    await env.db
      .update(projects)
      .set({ active_deployment_id: withLobby })
      .where(eq(projects.id, project.id));

    // Upgraded again.
    await runCleanup();
    expect(await storage('LobbyWs')).toBe(old);
    expect(
      await env.db
        .select()
        .from(projectCleanupJobs)
        .where(eq(projectCleanupJobs.target, job.target)),
    ).toEqual([]);
  });

  it('still deletes the storage after the project is deleted', async () => {
    const { publish, remove, request, storage, runCleanup } = await createRoomProject();
    await publish('LobbyWs');
    await publish();
    const provider = failClassDeletes();
    await remove('LobbyWs');
    expect((await request('DELETE', '')).status).toBe(200);
    expect(await storage('LobbyWs')).toEqual(expect.any(String));

    provider.restore();
    await runCleanup();
    expect(await storage('LobbyWs')).toBeUndefined();
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it('keeps the job of a newer deletion while an earlier cleanup run is finishing', async () => {
    const { publish, deploy, remove, storage } = await createRoomProject();
    await publish('LobbyWs');
    const first = await storage('LobbyWs');
    await publish();
    const firstDelete = failClassDeletes();
    await remove('LobbyWs');
    firstDelete.restore();

    // The run stops right after its deletion commits, before it does anything else.
    let markCommitted = () => {};
    const committed = new Promise<void>((resolve) => {
      markCommitted = resolve;
    });
    let resumeRun = () => {};
    const resumed = new Promise<void>((resolve) => {
      resumeRun = resolve;
    });
    const transaction = env.db.transaction.bind(env.db);
    const pausingDb = withTestTransaction(env.db, async (run, config) => {
      const result = await transaction(run, config);
      markCommitted();
      await resumed;
      return result;
    });
    const earlierRun = reconcileProjectCleanupJobs(
      pausingDb,
      env as unknown as Parameters<typeof reconcileProjectCleanupJobs>[1],
    );
    await committed;
    expect(await storage('LobbyWs')).toBeUndefined();

    // Meanwhile the class comes back and is deleted again, and Cloudflare fails.
    await publish('LobbyWs');
    const second = await storage('LobbyWs');
    expect(second).not.toBe(first);
    await publish();
    const secondDelete = failClassDeletes();
    expect(await (await remove('LobbyWs')).json()).toMatchObject({ storage: 'pending' });
    resumeRun();
    await earlierRun;
    expect
      .soft(
        await env.db
          .select({ kind: projectCleanupJobs.kind })
          .from(projectCleanupJobs)
          .where(eq(projectCleanupJobs.kind, 'durable-object-storage')),
      )
      .toHaveLength(1);

    // A deploy that adds the class back must not get the deleted data.
    expect
      .soft(await deploy(['LobbyWs']))
      .toContainEqual(expect.objectContaining({ event: 'error' }));
    secondDelete.restore();
    await publish('LobbyWs');
    expect(await storage('LobbyWs')).toEqual(expect.any(String));
    expect(await storage('LobbyWs')).not.toBe(second);
  });

  it('never gives the old storage to a deploy that adds the class back', async () => {
    const { project, deploy, publish, remove, storage, runCleanup } = await createRoomProject();
    await publish('LobbyWs');
    const old = await storage('LobbyWs');
    await publish();
    const provider = failClassDeletes();
    await remove('LobbyWs');

    // The deploy finishes the deletion first, so it fails while Cloudflare does.
    expect(await deploy(['LobbyWs'])).toContainEqual(expect.objectContaining({ event: 'error' }));
    expect(await storage('LobbyWs')).toBe(old);

    provider.restore();
    await publish('LobbyWs');
    const added = await storage('LobbyWs');
    expect(added).toEqual(expect.any(String));
    expect(added).not.toBe(old);

    // The retry has nothing left to delete.
    await runCleanup();
    expect(await storage('LobbyWs')).toBe(added);
    expect(
      await env.db
        .select({ metadata: resources.metadata })
        .from(resources)
        .where(and(eq(resources.project_id, project.id), eq(resources.binding_name, 'LobbyWs'))),
    ).toEqual([{ metadata: expect.objectContaining({ namespaceId: added }) }]);
  });
});
