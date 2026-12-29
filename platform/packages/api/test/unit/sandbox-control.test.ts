import type { SandboxInstanceType } from '@void/deploy-core';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  authority: vi.fn(),
  checkpoint: vi.fn(),
  capability: vi.fn(),
  maxInstanceType: vi.fn(() => 'standard-4'),
  download: vi.fn(),
  verified: vi.fn(),
  reserveSnapshot: vi.fn(async () => ({ ok: true, reservation: 'r' })),
  deleteSnapshot: vi.fn(async () => ({ ok: true })),
  authorizeSnapshot: vi.fn(async () => ({ ok: true, image: 'python' })),
}));
vi.mock('../../src/sandbox-snapshots.ts', () => ({
  reserveSandboxSnapshot: mocks.reserveSnapshot,
  deleteSandboxSnapshot: mocks.deleteSnapshot,
  authorizeSandboxSnapshot: mocks.authorizeSnapshot,
  isSandboxSnapshot: () => true,
}));
// The real SHA-256 check, with the network download stubbed.
vi.mock('../../src/sandbox-helper.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/sandbox-helper.ts')>();
  mocks.verified.mockImplementation(actual.isVerifiedSandboxHelper);
  return {
    SANDBOX_HELPER_LAYER: 'layer',
    downloadSandboxHelper: mocks.download,
    isVerifiedSandboxHelper: mocks.verified,
  };
});
vi.mock('../../src/plans.ts', async () => {
  const { getPlanLimits } = await import('../../src/tiers.ts');
  return {
    resolvePlan: vi.fn(async (_db: unknown, plan: string) => ({
      limits: getPlanLimits(plan),
      sandboxMaxInstanceType: mocks.maxInstanceType(),
    })),
    resolvePlanLimits: vi.fn(async (_db: unknown, plan: string) => getPlanLimits(plan)),
  };
});

vi.mock('../../src/db.ts', () => ({
  createDb: () => {
    const query = {
      from: () => query,
      innerJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit: mocks.authority,
    };
    return { select: () => query };
  },
}));
vi.mock('../../src/sandbox-drain.ts', () => ({ readSandboxDrainCheckpoint: mocks.checkpoint }));
vi.mock('../../src/capabilities.ts', () => ({ getPlatformCapabilities: mocks.capability }));
vi.mock('../../src/routing.ts', () => ({ sandboxBlockKey: (id: string) => `sandbox-block:${id}` }));

import { SandboxControl } from '../../src/sandbox-control.ts';

const identity = {
  projectId: 'project',
  deploymentId: 'deployment',
  userId: 'owner',
  slug: 'old-slug',
};
const run = { instance: 'instance', generation: 'run' };
function authority() {
  return {
    project: {
      id: identity.projectId,
      user_id: identity.userId,
      slug: 'current-slug',
      status: 'active',
      active_deployment_id: identity.deploymentId,
    },
    deployment: {
      id: identity.deploymentId,
      project_id: identity.projectId,
      status: 'live',
      admission_protocol: 3,
      manifest: JSON.stringify({ sandbox: { runtime: { protocol: 1 } } }),
    },
    owner: { id: identity.userId, plan: 'solo', suspended_reason: null as string | null },
    candidateFresh: false,
  };
}
function setup(props: unknown = identity) {
  const counter = {
    reserve: vi.fn(async () => ({ ok: true })),
    started: vi.fn(async () => ({ ok: true })),
    heartbeat: vi.fn(async () => ({ ok: true })),
    stopped: vi.fn(async () => {}),
  };
  const routing = {
    get: vi.fn(async (_key: string, _options?: unknown): Promise<unknown> => null),
    put: vi.fn(async (_key: string, _value: unknown) => {}),
  };
  const namespace = { idFromName: vi.fn((id: string) => id), get: vi.fn(() => counter) };
  const env = {
    HYPERDRIVE: { connectionString: 'test' },
    ROUTING: routing,
    SANDBOX_CONCURRENCY_COUNTER: namespace,
    PLATFORM_TRAFFIC_STATE: 'active',
  };
  const ctx = { props };
  const control = new SandboxControl(ctx as never, env as never);
  Object.assign(control, { ctx, env });
  return { control, counter, routing, namespace, env };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authority.mockResolvedValue([authority()]);
  mocks.checkpoint.mockResolvedValue({ state: 'complete', admission_protocol: 3 });
  mocks.capability.mockReturnValue({ sandbox: true });
  mocks.maxInstanceType.mockReturnValue('standard-4');
});

describe('private SandboxControl authority', () => {
  it('derives owner, deployment and accounting identity exclusively from immutable binding props', async () => {
    const { control, counter, namespace } = setup();
    expect(await control.reserve(run)).toEqual({
      ok: true,
    });
    expect(namespace.idFromName).toHaveBeenCalledWith('account:owner');
    expect(counter.reserve).toHaveBeenCalledWith(
      JSON.stringify(['project', 'deployment', 'instance']),
      'run',
      2,
      { projectId: 'project', userId: 'owner', slug: 'current-slug' },
    );
  });

  it.each([1, 2])('authorizes controller protocol %s', async (protocol) => {
    const row = authority();
    row.deployment.manifest = JSON.stringify({ sandbox: { runtime: { protocol } } });
    mocks.authority.mockResolvedValue([row]);
    const { control } = setup();
    expect(await control.reserve(run)).toEqual({
      ok: true,
    });
  });

  it('fails closed when invoked without the private binding identity', async () => {
    const { control, counter } = setup({});
    expect(await control.reserve(run)).toEqual({ ok: false, reason: 'unavailable' });
    expect(counter.reserve).not.toHaveBeenCalled();
    await expect(control.stopped(run)).rejects.toThrow('Invalid Sandbox controller identity');
  });

  it.each(['reserve', 'started', 'heartbeat'] as const)(
    'live-checks authority for every %s',
    async (action) => {
      const row = authority();
      const { control, counter } = setup();
      expect(await control[action]({ ...run, reused: false })).toEqual({
        ok: true,
      });
      row.project.user_id = 'new-owner';
      mocks.authority.mockResolvedValue([row]);
      expect(await control[action]({ ...run, reused: false })).toEqual({
        ok: false,
        reason: 'unavailable',
      });
      expect(counter[action]).toHaveBeenCalledTimes(1);
    },
  );

  it('starts a run reserved within the reuse window without a second authority check', async () => {
    const { control, counter } = setup();
    expect(await control.started({ ...run, reused: true })).toEqual({ ok: true });
    expect(mocks.authority).not.toHaveBeenCalled();
    expect(mocks.checkpoint).not.toHaveBeenCalled();
    expect(counter.started).toHaveBeenCalledWith(
      JSON.stringify(['project', 'deployment', 'instance']),
      'run',
      0,
      undefined,
    );
    const boot = { startedAt: 1, snapshot: 'snap-1' };
    await control.started({ ...run, reused: true, boot });
    expect(counter.started).toHaveBeenLastCalledWith(expect.any(String), 'run', 0, boot);
    // Null for a start from an image.
    for (const started of [boot, { ...boot, snapshot: null }]) {
      expect(await control.heartbeat({ ...run, boot: started })).toEqual({ ok: true });
      expect(counter.heartbeat).toHaveBeenLastCalledWith(
        expect.any(String),
        'run',
        expect.any(Number),
        started,
      );
    }
    // The identity still comes only from the private binding.
    const anonymous = setup({});
    expect(await anonymous.control.started({ ...run, reused: true })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(anonymous.counter.started).not.toHaveBeenCalled();
  });

  it.each(['deleting', 'retained', 'failed', 'legacy', 'untrusted-marker'] as const)(
    'denies %s deployments',
    async (kind) => {
      const row = authority();
      if (kind === 'deleting') {
        row.project.status = 'deleting';
      }
      if (kind === 'retained') {
        row.project.active_deployment_id = 'next-deployment';
      }
      if (kind === 'failed') {
        row.deployment.status = 'failed';
      }
      if (kind === 'legacy') {
        row.deployment.manifest = JSON.stringify({ sandbox: {} });
      }
      if (kind === 'untrusted-marker') {
        row.deployment.admission_protocol = 2;
      }
      mocks.authority.mockResolvedValue([row]);
      const { control, counter } = setup();
      expect(await control.reserve(run)).toEqual({
        ok: false,
        reason: 'unavailable',
      });
      expect(counter.reserve).not.toHaveBeenCalled();
    },
  );

  it.each(['prerendering', 'cutover'])(
    'permits a fresh %s candidate and revokes it when its fence becomes stale',
    async (status) => {
      const row = authority();
      row.project.active_deployment_id = 'previous-deployment';
      row.deployment.status = status;
      row.candidateFresh = true;
      mocks.authority.mockResolvedValue([row]);
      const { control } = setup();
      expect(await control.reserve(run)).toEqual({
        ok: true,
      });
      row.candidateFresh = false;
      expect(await control.heartbeat(run)).toEqual({
        ok: false,
        reason: 'unavailable',
      });
    },
  );

  it.each([
    null,
    { state: 'draining', admission_protocol: 3 },
    { state: 'complete', admission_protocol: 2 },
  ])('requires completed trusted admission: %j', async (checkpoint) => {
    mocks.checkpoint.mockResolvedValue(checkpoint);
    const { control, counter } = setup();
    expect(await control.reserve(run)).toEqual({ ok: false, reason: 'unavailable' });
    expect(counter.reserve).not.toHaveBeenCalled();
  });

  it('rejects platform disable and capability disable before touching account capacity', async () => {
    const { control, counter, env } = setup();
    env.PLATFORM_TRAFFIC_STATE = 'sandbox-drain';
    expect(await control.heartbeat(run)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    env.PLATFORM_TRAFFIC_STATE = 'active';
    mocks.capability.mockReturnValue({ sandbox: false });
    expect(await control.heartbeat(run)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(counter.heartbeat).not.toHaveBeenCalled();
  });

  it('enforces runtime budget from database suspension or the account budget gate', async () => {
    const { control, counter, routing } = setup();
    const row = authority();
    row.owner.suspended_reason = 'sandbox_runtime_exceeded';
    mocks.authority.mockResolvedValue([row]);
    expect(await control.heartbeat(run)).toEqual({
      ok: false,
      reason: 'runtime_budget',
    });
    row.owner.suspended_reason = null;
    routing.get.mockImplementation(async (key) => (key === 'sandbox-block:owner' ? '1' : null));
    expect(await control.reserve(run)).toEqual({
      ok: false,
      reason: 'runtime_budget',
    });
    expect(counter.reserve).not.toHaveBeenCalled();
  });

  it.each(['reserve', 'started', 'heartbeat'] as const)(
    "refuses a size over the plan's limit on %s, before touching account capacity",
    async (action) => {
      mocks.maxInstanceType.mockReturnValue('standard-2');
      const { control, counter } = setup();
      const admit = (instanceType?: SandboxInstanceType) =>
        action === 'started'
          ? control.started({ ...run, reused: false, internet: false, instanceType })
          : control[action]({ ...run, internet: false, instanceType });
      expect(await admit('standard-3')).toEqual({
        ok: false,
        reason: 'instance_type',
        message: 'This Sandbox asks for standard-3, and the plan allows up to standard-2.',
      });
      for (const over of [{ vcpu: 1.01 }, { memoryMib: 6145 }, { diskMb: 12_001 }]) {
        const size = { vcpu: 1, memoryMib: 6144, diskMb: 12_000, ...over };
        expect(await admit(size)).toMatchObject({ reason: 'instance_type' });
      }
      expect(await admit({ vcpu: 0, memoryMib: 0, diskMb: 0 })).toEqual({
        ok: false,
        reason: 'unavailable',
      });
      expect(counter[action]).not.toHaveBeenCalled();
      expect(await admit('standard-2')).toEqual({ ok: true });
      mocks.maxInstanceType.mockReturnValue('none');
      expect(await admit({ vcpu: 8, memoryMib: 24_576, diskMb: 40_000 })).toMatchObject({
        ok: true,
      });
    },
  );

  it("holds a run from before sizes to its deployment's size", async () => {
    mocks.maxInstanceType.mockReturnValue('standard-1');
    const { control } = setup();
    const row = authority();
    mocks.authority.mockResolvedValue([row]);
    // Without a size in the config, every Sandbox started at lite.
    expect(await control.heartbeat(run)).toMatchObject({ ok: true });
    row.deployment.manifest = JSON.stringify({
      sandbox: { instanceType: 'standard-4', runtime: { protocol: 2 } },
    });
    expect(await control.heartbeat(run)).toMatchObject({
      reason: 'instance_type',
      message: 'This Sandbox asks for standard-4, and the plan allows up to standard-1.',
    });
  });

  it('only accepts stop notifications from controllers using positional arguments', async () => {
    const { control, counter } = setup();
    for (const action of ['reserve', 'started', 'heartbeat'] as const) {
      const older = control[action].bind(control) as (...args: Array<unknown>) => Promise<unknown>;
      expect(await older('instance', 'run', false)).toEqual({ ok: false, reason: 'unavailable' });
      expect(counter[action]).not.toHaveBeenCalled();
    }
    await control.stopped(run.instance, run.generation);
    expect(counter.stopped).toHaveBeenCalledWith(
      JSON.stringify(['project', 'deployment', run.instance]),
      run.generation,
    );
  });

  it('uses the new plan on heartbeat and denies manually suspended owners', async () => {
    const { control, counter } = setup();
    const row = authority();
    row.owner.plan = 'free';
    mocks.authority.mockResolvedValue([row]);
    await control.heartbeat(run);
    expect(counter.heartbeat).toHaveBeenCalledWith(
      JSON.stringify(['project', 'deployment', 'instance']),
      'run',
      1,
      // An older controller does not say what its container runs from, so the counter keeps what it has.
      undefined,
    );
    row.owner.suspended_reason = 'admin';
    expect(await control.heartbeat(run)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('propagates authority outages so the controller must stop, without admitting capacity', async () => {
    mocks.authority.mockRejectedValueOnce(new Error('database unavailable'));
    const { control, counter } = setup();
    await expect(control.reserve(run)).rejects.toThrow('database unavailable');
    expect(counter.reserve).not.toHaveBeenCalled();
  });

  it('serves the stored Sandbox helper without downloading it', async () => {
    const { control, routing } = setup();
    routing.get.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
    // Stands in for the pinned helper binary, which the repository doesn't vendor.
    mocks.verified.mockResolvedValueOnce(true);
    expect(await control.sandboxHelper()).toEqual(new Uint8Array([1, 2, 3]));
    expect(routing.get).toHaveBeenCalledWith('sandbox-helper:layer', {
      type: 'arrayBuffer',
      cacheTtl: 86_400,
    });
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it('downloads the Sandbox helper once and stores it for later starts', async () => {
    const { control, routing } = setup();
    mocks.download.mockResolvedValue(new Uint8Array([4, 5]));
    expect(await control.sandboxHelper()).toEqual(new Uint8Array([4, 5]));
    expect(routing.put).toHaveBeenCalledWith('sandbox-helper:layer', new Uint8Array([4, 5]));
  });

  it('replaces a stored Sandbox helper that fails verification', async () => {
    const { control, routing } = setup();
    routing.get.mockResolvedValue(new Uint8Array([0, 1]).buffer);
    mocks.download.mockResolvedValue(new Uint8Array([4, 5]));
    expect(await control.sandboxHelper()).toEqual(new Uint8Array([4, 5]));
    expect(routing.put).toHaveBeenCalledWith('sandbox-helper:layer', new Uint8Array([4, 5]));
  });

  it('serves the Sandbox helper only to a controller', async () => {
    const { control, routing } = setup({});
    await expect(control.sandboxHelper()).rejects.toThrow('Invalid Sandbox controller identity');
    expect(routing.get).not.toHaveBeenCalled();
  });

  it("reserves a snapshot only with run authority, within the plan's snapshot count", async () => {
    const { control } = setup();
    const origin = { parent: 'snap-1', diskMb: 4000 };
    expect(await control.reserveSnapshot({ image: 'image', ...origin })).toEqual({
      ok: true,
      reservation: 'r',
    });
    expect(mocks.reserveSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      identity,
      'image',
      10,
      undefined,
      origin,
    );
    // An older controller doesn't say its disk. The app can have asked for another size.
    await control.reserveSnapshot({ image: 'image' });
    expect(mocks.reserveSnapshot).toHaveBeenLastCalledWith(
      expect.anything(),
      identity,
      'image',
      10,
      undefined,
      { parent: undefined, diskMb: undefined },
    );
    mocks.reserveSnapshot.mockClear();
    const row = authority();
    row.owner.suspended_reason = 'abuse';
    mocks.authority.mockResolvedValue([row]);
    expect(await control.reserveSnapshot({ image: 'image' })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(mocks.reserveSnapshot).not.toHaveBeenCalled();
  });

  it('manages snapshots only for a controller', async () => {
    const { control } = setup({});
    expect(await control.reserveSnapshot({ image: 'image' })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await control.deleteSnapshot('snap-1')).toEqual({ ok: false, reason: 'unavailable' });
    expect(await control.authorizeSnapshot('snap-1')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(mocks.reserveSnapshot).not.toHaveBeenCalled();
    expect(mocks.deleteSnapshot).not.toHaveBeenCalled();
  });

  it('authorizes a snapshot by its project, and says which image it has', async () => {
    const { control } = setup();
    expect(await control.authorizeSnapshot('snap-1')).toEqual({ ok: true, image: 'python' });
    const asked = (image?: string, mode?: 'inspect') =>
      expect(mocks.authorizeSnapshot).toHaveBeenLastCalledWith(
        expect.anything(),
        identity,
        'snap-1',
        image,
        mode,
      );
    asked();
    // A controller from 1.21 names its own image.
    await control.authorizeSnapshot('snap-1', 'node');
    asked('node');
    await control.authorizeSnapshot('snap-1', undefined, 'inspect');
    asked(undefined, 'inspect');
  });

  it('allows confirmed stop after project deletion or platform/database shutdown', async () => {
    mocks.authority.mockRejectedValue(new Error('database unavailable'));
    mocks.checkpoint.mockRejectedValue(new Error('database unavailable'));
    const { control, counter, env } = setup();
    env.PLATFORM_TRAFFIC_STATE = 'sandbox-drain';
    await control.stopped(run);
    expect(counter.stopped).toHaveBeenCalledWith(
      JSON.stringify(['project', 'deployment', 'instance']),
      'run',
    );
    expect(mocks.authority).not.toHaveBeenCalled();
  });
});

describe('SandboxControl with the outbound network policy', () => {
  const actions = ['reserve', 'started', 'heartbeat'] as const;
  // How a controller reports internet access on each admission call.
  const admit = (control: SandboxControl, action: (typeof actions)[number], internet?: boolean) =>
    action === 'started'
      ? control.started({ ...run, reused: false, internet })
      : control[action]({ ...run, internet });

  it.each(actions)(
    'refuses a %s from a controller that does not report internet access',
    async (action) => {
      const { control, counter, env } = setup();
      Object.assign(env, { PLATFORM_OUTBOUND_POLICY: 'on' });
      expect(await admit(control, action)).toEqual({ ok: false, reason: 'redeploy' });
      expect(counter[action]).not.toHaveBeenCalled();
    },
  );

  it.each(actions)('refuses a %s for a Sandbox with internet access', async (action) => {
    const { control, counter, env } = setup();
    Object.assign(env, { PLATFORM_OUTBOUND_POLICY: 'on' });
    expect(await admit(control, action, true)).toEqual({
      ok: false,
      reason: 'internet_disabled',
    });
    expect(counter[action]).not.toHaveBeenCalled();
  });

  it.each(actions)('admits a %s for a Sandbox without internet access', async (action) => {
    const { control, counter, env } = setup();
    Object.assign(env, { PLATFORM_OUTBOUND_POLICY: 'on' });
    expect(await admit(control, action, false)).toEqual({ ok: true });
    expect(counter[action]).toHaveBeenCalledTimes(1);
  });

  it.each(actions)('admits every %s as before while the policy is off', async (action) => {
    const { control, counter } = setup();
    for (const internet of [undefined, true, false]) {
      expect(await admit(control, action, internet)).toEqual({
        ok: true,
      });
    }
    expect(counter[action]).toHaveBeenCalledTimes(3);
  });

  it('checks internet access on a start that reuses its reservation', async () => {
    const { control, counter, env } = setup();
    Object.assign(env, { PLATFORM_OUTBOUND_POLICY: 'on' });
    expect(await control.started({ ...run, reused: true })).toEqual({
      ok: false,
      reason: 'redeploy',
    });
    expect(await control.started({ ...run, reused: true, internet: true })).toEqual({
      ok: false,
      reason: 'internet_disabled',
    });
    expect(counter.started).not.toHaveBeenCalled();
    expect(await control.started({ ...run, reused: true, internet: false })).toEqual({ ok: true });
    expect(counter.started).toHaveBeenCalledOnce();
  });

  it('still refuses an unauthorized controller first', async () => {
    const { control, env } = setup({});
    Object.assign(env, { PLATFORM_OUTBOUND_POLICY: 'on' });
    expect(await control.reserve({ ...run, internet: false })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });
});
