import { eq } from 'drizzle-orm';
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
import { app } from '../../src/index.ts';
import {
  acquireSandboxDrainLease,
  completeSandboxDrain,
  readSandboxDrainCheckpoint,
} from '../../src/sandbox-drain.ts';
import { deployments, sandboxDrainCheckpoints } from '../../src/schema.ts';
import {
  clearTables,
  createOperatorToken,
  createTestDeployment,
  createTestProject,
  createTestUser,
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

beforeEach(async () => {
  await clearTables(env.db);
  await env.db.delete(sandboxDrainCheckpoints);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Sandbox drain checkpoint fencing', () => {
  it('returns busy while another page owns the lease', async () => {
    const first = await acquireSandboxDrainLease(env.db);
    expect(first.kind).toBe('acquired');
    const second = await acquireSandboxDrainLease(env.db);
    expect(second.kind).toBe('busy');
  });

  it('rejects stale completion after a newer worker takes an expired lease', async () => {
    const first = await acquireSandboxDrainLease(env.db);
    if (first.kind !== 'acquired') {
      throw new Error('expected first lease');
    }
    await env.db
      .update(sandboxDrainCheckpoints)
      .set({ lease_expires_at: '2000-01-01T00:00:00.000Z' })
      .where(eq(sandboxDrainCheckpoints.singleton, true));
    const second = await acquireSandboxDrainLease(env.db);
    if (second.kind !== 'acquired') {
      throw new Error('expected replacement lease');
    }

    await expect(
      completeSandboxDrain(env.db, {
        generation: first.checkpoint.generation,
        owner: first.owner,
      }),
    ).rejects.toThrow(/stale work cannot complete/i);
    expect((await readSandboxDrainCheckpoint(env.db))?.state).toBe('draining');

    await completeSandboxDrain(env.db, {
      generation: second.checkpoint.generation,
      owner: second.owner,
    });
    expect((await readSandboxDrainCheckpoint(env.db))?.state).toBe('complete');
  });
});

describe('Sandbox drain deployment settlement', () => {
  it('reports a deployment whose settlement fails as a blocker and releases the page lease', async () => {
    const user = await createTestUser(env.db, 'operator', 'github', undefined, 'free', 'admin');
    const token = await createOperatorToken(env.db, user);
    const project = await createTestProject(env.db, user.id, 'sandbox-settlement-failure');
    // An abandoned cutover settles through the routing store, which is down.
    // One deployment has no manifest and one has a Sandbox manifest, so both
    // settlement call sites run. A third, healthy deployment still settles.
    const abandoned = { status: 'cutover' as const, updated_at: '2020-01-01T00:00:00.000Z' };
    const manifestless = await createTestDeployment(
      env.db,
      project.id,
      'pending',
      undefined,
      undefined,
      {
        admissionProtocol: 2,
      },
    );
    await env.db
      .update(deployments)
      .set({ ...abandoned, manifest: null })
      .where(eq(deployments.id, manifestless.id));
    const sandboxed = await createTestDeployment(
      env.db,
      project.id,
      'pending',
      undefined,
      undefined,
      {
        admissionProtocol: 2,
      },
    );
    await env.db
      .update(deployments)
      .set({
        ...abandoned,
        manifest: JSON.stringify({
          version: 4,
          type: 'void',
          bindings: {},
          sandbox: { bindingName: 'SANDBOX', className: 'Sandbox', containerName: 'void-sandbox' },
        }),
      })
      .where(eq(deployments.id, sandboxed.id));
    const healthy = await createTestDeployment(
      env.db,
      project.id,
      'pending',
      undefined,
      undefined,
      {
        admissionProtocol: 2,
      },
    );
    await env.db.update(deployments).set({ manifest: null }).where(eq(deployments.id, healthy.id));
    const read = env.ROUTING.get.bind(env.ROUTING) as (
      key: string,
      ...rest: Array<unknown>
    ) => Promise<unknown>;
    vi.spyOn(env.ROUTING, 'get').mockImplementation((async (
      key: string,
      ...rest: Array<unknown>
    ) => {
      if (key.startsWith('cutover-intent:')) {
        throw new Error('KV read failed');
      }
      return read(key, ...rest);
    }) as never);
    const drain = () =>
      app.fetch(
        new Request('http://localhost/operator/v1/system/sandbox-drain', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: '{}',
        }),
        env,
      );
    const blocker = (deploymentId: string) => ({
      kind: 'active_deployment',
      deploymentId,
      projectId: project.id,
      message: `Deployment ${deploymentId} could not settle before the Sandbox drain: KV read failed`,
    });

    for (let run = 0; run < 2; run++) {
      const response = await drain();
      expect(response.status).toBe(207);
      const body = await response.json<{
        busy?: boolean;
        blockers: Array<{ deploymentId: string }>;
        cancelRequested: Array<string>;
      }>();
      expect(body.busy).toBeUndefined();
      const byDeployment = (left: { deploymentId: string }, right: { deploymentId: string }) =>
        left.deploymentId.localeCompare(right.deploymentId);
      expect(body.blockers.sort(byDeployment)).toEqual(
        [
          blocker(manifestless.id),
          blocker(sandboxed.id),
          {
            kind: 'active_deployment',
            deploymentId: healthy.id,
            projectId: project.id,
            message: `Deployment ${healthy.id} must settle before the Sandbox drain can advance.`,
          },
        ].sort(byDeployment),
      );
      // The first run asks the healthy deployment to cancel; it then waits out its grace.
      expect(body.cancelRequested).toEqual(run === 0 ? [healthy.id] : []);
      expect(await readSandboxDrainCheckpoint(env.db)).toMatchObject({
        state: 'draining',
        phase: 'deployments',
        lease_owner: null,
      });
    }
  });
});
