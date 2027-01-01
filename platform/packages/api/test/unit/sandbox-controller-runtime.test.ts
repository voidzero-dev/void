import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
vi.mock('@cloudflare/sandbox', () => ({
  Files: class {},
  DirectoryBackup: class {},
  DirectoryBackupGateway: class {},
  S3Mount: class {},
  S3Gateway: class {},
}));
vi.mock('cloudflare:workers', () => ({
  RpcTarget: class {},
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  WorkerEntrypoint: class {
    env: unknown;
    constructor(_ctx: unknown, env: unknown) {
      this.env = env;
    }
  },
}));
import { SandboxConcurrencyCounter } from '../../src/sandbox-concurrency-counter.ts';
import { SandboxService, SandboxController } from '../../src/sandbox-controller-runtime.ts';

function fixture() {
  const data = new Map<string, unknown>();
  const process = {
    pid: 42,
    stdin: null,
    stdout: new Blob(['ok']).stream(),
    stderr: null,
    exitCode: Promise.resolve(0),
    output: vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0) }),
    kill: vi.fn(),
    resize: vi.fn(),
  };
  const container = {
    running: false,
    images: { default: 'registry.cloudflare.com/account/sandbox@sha256:digest' },
    start: vi.fn(() => {
      container.running = true;
    }),
    exec: vi.fn(async (_argv: Array<string>, _options?: { signal?: AbortSignal }) => ({
      ...process,
      stdout: new Blob(['ok']).stream(),
    })),
    setInactivityTimeout: vi.fn(),
    destroy: vi.fn(async () => {
      container.running = false;
    }),
  };
  const control = {
    reserve: vi.fn().mockResolvedValue({ ok: true }),
    started: vi.fn().mockResolvedValue({ ok: true }),
    heartbeat: vi.fn().mockResolvedValue({ ok: true }),
    stopped: vi.fn(),
    sandboxHelper: vi.fn().mockResolvedValue(new TextEncoder().encode('test sandbox helper')),
  };
  const ctx = {
    blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
    id: { toString: () => 'namespace-instance' },
    container,
    storage: {
      get: async (key: string) => structuredClone(data.get(key)),
      put: async (key: string, value: unknown) => {
        data.set(key, structuredClone(value));
      },
      delete: async (key: string) => data.delete(key),
      setAlarm: vi.fn(),
      deleteAlarm: vi.fn(),
    },
  };
  const env = { SANDBOX: { getByName: vi.fn() }, __VOID_SANDBOX_CONTROL: control };
  const controller = new SandboxController(ctx as never, env as never);
  env.SANDBOX.getByName.mockReturnValue(controller);
  return {
    controller,
    ctx,
    env,
    container,
    control,
    data,
    process,
    start: () => controller.invoke('exec', [['true']]),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('trusted Sandbox lifecycle', () => {
  it('retains the VM before waiting for boot readiness', async () => {
    const f = fixture();
    f.container.exec.mockImplementation(async () => {
      // The alarm decides idleness; Cloudflare's timeout only backs it up.
      expect(f.container.setInactivityTimeout).toHaveBeenCalledWith(11 * 60 * 1000);
      return f.process;
    });
    await f.start();
    expect(f.container.start.mock.invocationCallOrder[0]).toBeLessThan(
      f.container.setInactivityTimeout.mock.invocationCallOrder[0],
    );
    expect(f.container.setInactivityTimeout.mock.invocationCallOrder[0]).toBeLessThan(
      f.container.exec.mock.invocationCallOrder[0],
    );
  });
  it('reserves before boot and confirms readiness before billing', async () => {
    const f = fixture();
    f.control.reserve.mockImplementation(async () => {
      expect(f.container.running).toBe(false);
      return { ok: true };
    });
    f.control.started.mockImplementation(async () => {
      expect(f.process.output).toHaveBeenCalled();
      return { ok: true };
    });
    await f.start();
    expect(f.container.start).toHaveBeenCalledWith(
      expect.objectContaining({
        image: f.container.images.default,
        enableInternet: false,
        instance: 'lite',
      }),
    );
    expect(f.control.reserve).toHaveBeenCalledOnce();
    expect(f.control.started).toHaveBeenCalledWith({
      instance: 'namespace-instance',
      generation: expect.any(String),
      reused: true,
      internet: false,
      instanceType: 'lite',
      boot: { startedAt: expect.any(Number), snapshot: null },
    });
    expect(f.data.get('__voidSandboxLease')).toMatchObject({ phase: 'running' });
  });
  it('reports the internet access it starts with on every admission call', async () => {
    const f = fixture();
    await f.controller.configure({ enableInternet: true });
    await f.start();
    await f.controller.alarm();
    expect(f.control.reserve).toHaveBeenCalledWith({
      instance: 'namespace-instance',
      generation: expect.any(String),
      internet: true,
      instanceType: 'lite',
    });
    expect(f.control.started).toHaveBeenCalledWith({
      instance: 'namespace-instance',
      generation: expect.any(String),
      reused: true,
      internet: true,
      instanceType: 'lite',
      boot: { startedAt: expect.any(Number), snapshot: null },
    });
    expect(f.control.heartbeat).toHaveBeenCalledWith({
      instance: 'namespace-instance',
      generation: expect.any(String),
      internet: true,
      instanceType: 'lite',
      boot: { startedAt: expect.any(Number), snapshot: null },
    });
    expect(f.container.start).toHaveBeenCalledWith(
      expect.objectContaining({ enableInternet: true }),
    );
  });
  it('starts with the admitted internet access even if reconfigured during admission', async () => {
    const f = fixture();
    f.control.reserve.mockImplementation(async () => {
      await f.controller.configure({ enableInternet: true });
      return { ok: true };
    });
    await f.start();
    expect(f.control.reserve).toHaveBeenCalledWith({
      instance: 'namespace-instance',
      generation: expect.any(String),
      internet: false,
      instanceType: 'lite',
    });
    expect(f.container.start).toHaveBeenCalledWith(
      expect.objectContaining({ enableInternet: false }),
    );
    await f.controller.alarm();
    expect(f.control.heartbeat).toHaveBeenCalledWith({
      instance: 'namespace-instance',
      generation: expect.any(String),
      internet: false,
      instanceType: 'lite',
      boot: { startedAt: expect.any(Number), snapshot: null },
    });
  });
  it("reports and starts at the deployment's size in numbers when the app picks none", async () => {
    const f = fixture();
    const instanceType = { vcpu: 1, memoryMib: 8192, diskMb: 10_000 };
    Object.assign(f.env, { __VOID_SANDBOX_INSTANCE: JSON.stringify(instanceType) });
    await f.start();
    expect(f.control.reserve.mock.calls[0][0].instanceType).toEqual(instanceType);
    expect(f.container.start).toHaveBeenCalledWith(
      expect.objectContaining({ instance: instanceType }),
    );
  });
  it('keeps the admitted size when the app asks for another while admission waits', async () => {
    const f = fixture();
    await f.controller.configure({ instanceType: 'basic' });
    f.control.reserve.mockImplementation(async () => {
      await f.controller.configure({ instanceType: 'standard-4' });
      return { ok: true };
    });
    await f.start();
    expect(f.control.reserve.mock.calls[0][0].instanceType).toBe('basic');
    expect(f.container.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ instance: 'basic' }),
    );
    await f.controller.alarm();
    expect(f.control.heartbeat.mock.calls[0][0].instanceType).toBe('basic');
  });
  it('never restarts a container at a size its run was not admitted with', async () => {
    const f = fixture();
    await f.start();
    const resumed = new SandboxController(f.ctx as never, f.env as never);
    await resumed.configure({ instanceType: 'standard-4' });
    f.control.heartbeat.mockImplementation(async () => {
      f.container.running = false;
      return { ok: true };
    });
    await resumed.invoke('exec', [['true']]);
    expect(f.container.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ instance: 'lite' }),
    );
  });
  it('sends no size for a run leased before controllers reported it', async () => {
    const f = fixture();
    await f.start();
    const lease = f.data.get('__voidSandboxLease') as Record<string, unknown>;
    delete lease.instanceType;
    f.data.set('__voidSandboxLease', lease);
    const resumed = new SandboxController(f.ctx as never, f.env as never);
    await resumed.configure({ instanceType: 'standard-4' });
    await resumed.invoke('exec', [['true']]);
    expect(f.control.heartbeat.mock.calls[0][0].instanceType).toBeUndefined();
  });
  it('tells the app when the platform turns off Sandbox internet access', async () => {
    const f = fixture();
    await f.controller.configure({ enableInternet: true });
    f.control.reserve.mockResolvedValue({ ok: false, reason: 'internet_disabled' });
    await expect(f.start()).rejects.toThrow('VOID_SANDBOX_unavailable: internet_disabled');
    expect(f.container.start).not.toHaveBeenCalled();
  });
  it('installs the matching helper into the managed Node image before admitting operations', async () => {
    const f = fixture();
    Object.assign(f.env, { __VOID_SANDBOX_IMAGE: 'cloudflare/debian-trixie' });
    let installed: Promise<string> | undefined;
    f.container.exec.mockImplementation(async (argv, options) => {
      if (argv[0] === 'node') {
        const { stdin } = options as unknown as { stdin: ReadableStream<Uint8Array<ArrayBuffer>> };
        installed = new Response(stdin).text();
      }
      return f.process;
    });
    await f.start();
    // The platform's copy, with no download.
    expect(await installed).toBe('test sandbox helper');
    expect(f.control.sandboxHelper).toHaveBeenCalledOnce();
    expect(f.container.start).toHaveBeenCalledWith(
      expect.objectContaining({
        image: 'cloudflare/debian-trixie',
        entrypoint: ['sleep', 'infinity'],
      }),
    );
    expect(f.container.exec).toHaveBeenCalledWith(
      ['node', '-e', expect.any(String)],
      expect.objectContaining({ stdin: expect.any(ReadableStream) }),
    );
  });
  it('prepares each run for its own image, not for the default', async () => {
    const f = fixture();
    const node = 'cloudflare/debian-trixie';
    Object.assign(f.env, {
      __VOID_SANDBOX_IMAGE: f.container.images.default,
      __VOID_SANDBOX_IMAGES: JSON.stringify({ node }),
    });
    await f.start();
    expect(f.control.sandboxHelper).not.toHaveBeenCalled();
    expect(f.container.start).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ entrypoint: expect.anything() }),
    );
    await f.controller.destroy();

    await f.controller.configure({ image: 'node' });
    await f.start();
    expect(f.container.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ image: node, entrypoint: ['sleep', 'infinity'] }),
    );
    const installs = () => f.container.exec.mock.calls.filter(([argv]) => argv[0] === 'node');
    expect(installs()).toHaveLength(1);
    // After a restart, the run's image comes from its lease.
    const resumed = new SandboxController(f.ctx as never, f.env as never);
    await resumed.invoke('exec', [['true']]);
    expect(installs()).toHaveLength(2);
    expect(f.data.get('__voidSandboxLease')).toMatchObject({ phase: 'running', image: node });
  });
  it('stops before billing when helper preparation fails', async () => {
    const f = fixture();
    Object.assign(f.env, { __VOID_SANDBOX_IMAGE: 'cloudflare/debian-trixie' });
    f.container.exec.mockImplementation(async (argv) => ({
      ...f.process,
      stdout: new Blob(['ok']).stream(),
      output: vi.fn().mockResolvedValue({
        exitCode: argv[0] === 'node' ? 1 : 0,
        stdout: new ArrayBuffer(0),
        stderr: new ArrayBuffer(0),
      }),
    }));
    await expect(f.start()).rejects.toThrow('VOID_SANDBOX_unavailable');
    expect(f.container.running).toBe(false);
    expect(f.control.started).not.toHaveBeenCalled();
  });
  it('never boots on failed admission', async () => {
    const f = fixture();
    f.control.reserve.mockResolvedValue({ ok: false, reason: 'concurrency' });
    await expect(f.start()).rejects.toThrow('VOID_SANDBOX_concurrency');
    expect(f.container.start).not.toHaveBeenCalled();
    expect(f.control.started).not.toHaveBeenCalled();
  });
  it('coalesces starts while admission is pending', async () => {
    const f = fixture();
    await Promise.all([f.start(), f.start(), f.start()]);
    expect(f.control.reserve).toHaveBeenCalledOnce();
    expect(f.container.start).toHaveBeenCalledOnce();
  });
  it('cancels pending startup before it can boot after destroy', async () => {
    const f = fixture();
    let admitted!: () => void;
    f.control.reserve.mockImplementation(
      () =>
        new Promise((resolve) => {
          admitted = () => resolve({ ok: true });
        }),
    );
    const start = f.start();
    const rejected = expect(start).rejects.toThrow('stopped before the operation ran');
    await vi.waitFor(() => expect(f.control.reserve).toHaveBeenCalled());
    await f.controller.destroy();
    admitted();
    await rejected;
    expect(f.container.start).not.toHaveBeenCalled();
    expect(f.data.has('__voidSandboxLease')).toBe(false);
    // The next operation starts a run of its own.
    f.control.reserve.mockResolvedValue({ ok: true });
    await f.start();
    expect(f.container.start).toHaveBeenCalledOnce();
  });
  it('kills a container whose workspace preparation fails before confirming billing', async () => {
    const f = fixture();
    f.process.output.mockResolvedValue({
      exitCode: 1,
      stdout: new ArrayBuffer(0),
      stderr: new ArrayBuffer(0),
    });
    await expect(f.start()).rejects.toThrow('workspace initialization failed');
    expect(f.container.running).toBe(false);
    expect(f.control.started).not.toHaveBeenCalled();
  });
  it('hard-kills a booted container when startup confirmation fails', async () => {
    const f = fixture();
    f.control.started.mockResolvedValue({ ok: false, reason: 'runtime_budget' });
    await expect(f.start()).rejects.toThrow('VOID_SANDBOX_runtime_budget');
    expect(f.container.destroy).toHaveBeenCalledOnce();
    expect(f.control.stopped).toHaveBeenCalledOnce();
  });
  it('hard-kills on heartbeat denial before releasing capacity', async () => {
    const f = fixture();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await f.start();
    f.control.heartbeat.mockResolvedValue({ ok: false, reason: 'runtime_budget' });
    f.control.stopped.mockImplementation(async () => {
      expect(f.container.running).toBe(false);
    });
    await f.controller.alarm();
    expect(f.container.destroy).toHaveBeenCalledOnce();
    expect(f.control.stopped).toHaveBeenCalledOnce();
    expect(f.data.size).toBe(0);
  });
  it('also gates operations once the admission reuse window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = fixture();
    await f.start();
    f.control.heartbeat.mockResolvedValue({ ok: false, reason: 'runtime_budget' });
    await f.start();
    expect(f.control.heartbeat).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 16_000);
    await expect(f.start()).rejects.toThrow('VOID_SANDBOX_runtime_budget');
    expect(f.container.running).toBe(false);
  });
  it('terminates once bounded control timeouts outlast the grace period', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = fixture();
    await f.start();
    f.control.heartbeat.mockImplementation(() => new Promise(() => {}));
    let alarm = f.controller.alarm();
    await vi.advanceTimersByTimeAsync(5000);
    await alarm;
    expect(f.container.running).toBe(true);
    vi.setSystemTime(Date.now() + 60_000);
    alarm = f.controller.alarm();
    await vi.advanceTimersByTimeAsync(5000);
    await alarm;
    expect(f.container.running).toBe(false);
    expect(f.control.stopped).toHaveBeenCalledOnce();
  });
  it('persists a stopped generation until final accounting succeeds', async () => {
    const f = fixture();
    await f.start();
    const generation = (f.data.get('__voidSandboxLease') as { generation: string }).generation;
    f.container.running = false;
    f.control.stopped.mockRejectedValueOnce(new Error('unavailable'));
    await expect(f.controller.destroy()).rejects.toThrow('unavailable');
    expect(f.data.get('__voidSandboxLease')).toEqual({
      generation,
      phase: 'stopped',
      internet: false,
      instanceType: 'lite',
      image: 'registry.cloudflare.com/account/sandbox@sha256:digest',
      boot: { startedAt: expect.any(Number), snapshot: null },
      admittedAt: expect.any(Number),
    });
    await f.controller.alarm();
    expect(f.control.stopped).toHaveBeenLastCalledWith({
      instance: 'namespace-instance',
      generation,
    });
    expect(f.data.size).toBe(0);
  });
  it('reconciles interrupted startup before granting another lease', async () => {
    const f = fixture();
    f.data.set('__voidSandboxLease', { generation: 'orphan', phase: 'pending' });
    f.container.running = true;
    await f.start();
    expect(f.container.destroy).toHaveBeenCalledOnce();
    expect(f.control.stopped).toHaveBeenCalledWith({
      instance: 'namespace-instance',
      generation: 'orphan',
    });
    expect(f.container.running).toBe(true);
  });
  it('reapplies inactivity settings and retains the running lease after DO restart', async () => {
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 2000 });
    await f.start();
    const resumed = new SandboxController(f.ctx as never, f.env as never);
    await Promise.resolve();
    await Promise.resolve();
    expect(f.container.setInactivityTimeout).toHaveBeenLastCalledWith(2000 + 60_000);
    await resumed.invoke('exec', [['true']]);
    expect(f.control.reserve).toHaveBeenCalledOnce();
    expect(f.container.setInactivityTimeout).toHaveBeenLastCalledWith(2000 + 60_000);
  });
  it('never restarts a container with internet access its run was not admitted with', async () => {
    const f = fixture();
    await f.start();
    expect(f.data.get('__voidSandboxLease')).toMatchObject({ phase: 'running', internet: false });
    // The Durable Object restarts, the app asks for internet access, and the
    // container dies during the heartbeat that adopts the running lease.
    const resumed = new SandboxController(f.ctx as never, f.env as never);
    await resumed.configure({ enableInternet: true });
    f.control.heartbeat.mockImplementation(async () => {
      f.container.running = false;
      return { ok: true };
    });
    await resumed.invoke('exec', [['true']]);
    expect(f.container.start).toHaveBeenCalledTimes(2);
    expect(f.container.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableInternet: false }),
    );
  });
  /** A sandbox that runs from `snap-a`, with a real run counter. */
  async function runsFromSnapshot() {
    const f = fixture();
    const entries = new Map<string, unknown>();
    const counter = new SandboxConcurrencyCounter(
      {
        storage: {
          get: async (keys: Array<string>) =>
            new Map(
              keys.flatMap((key) => (entries.has(key) ? [[key, entries.get(key)] as const] : [])),
            ),
          put: async (key: string, value: unknown) => {
            entries.set(key, structuredClone(value));
          },
        },
      } as never,
      {} as never,
    );
    const account = { projectId: 'p', userId: 'u', slug: 'project' };
    f.control.reserve.mockImplementation(({ instance, generation }) =>
      counter.reserve(instance, generation, 0, account),
    );
    f.control.started.mockImplementation(({ instance, generation, boot }) =>
      counter.started(instance, generation, 0, boot),
    );
    f.control.heartbeat.mockImplementation(({ instance, generation, boot }) =>
      counter.heartbeat(instance, generation, 0, boot),
    );
    const authorizeSnapshot = vi.fn().mockResolvedValue({ ok: true, image: 'image' });
    const reserveSnapshot = vi.fn().mockResolvedValue({ ok: false, reason: 'snapshots' });
    Object.assign(f.control, { authorizeSnapshot, reserveSnapshot });
    await f.controller.configure({ snapshot: 'snap-a' });
    await f.start();
    expect(await counter.snapshotsInUse()).toEqual(['snap-a']);
    // The Durable Object restarts, and the app asks for another snapshot.
    const resumed = new SandboxController(f.ctx as never, f.env as never);
    await resumed.configure({ snapshot: 'snap-b' });
    return { f, counter, reserveSnapshot, resumed };
  }
  /** Adopts the running lease. The container stops meanwhile, and starts again from `snap-b`. */
  async function restartWhileAdopting({
    f,
    counter,
    resumed,
  }: Awaited<ReturnType<typeof runsFromSnapshot>>) {
    f.control.heartbeat.mockImplementationOnce(async ({ instance, generation, boot }) => {
      f.container.running = false;
      return counter.heartbeat(instance, generation, 0, boot);
    });
    await resumed.invoke('exec', [['true']]);
    expect(f.container.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ containerSnapshot: { id: 'snap-b' } }),
    );
    expect(await counter.snapshotsInUse()).toEqual(['snap-b']);
  }
  it('protects the snapshot that a container restarts from while its run is adopted', async () => {
    await restartWhileAdopting(await runsFromSnapshot());
  });
  it.each(['message', 'answer'])(
    'ignores the late %s of a heartbeat from before the container restarted',
    async (late) => {
      const sandbox = await runsFromSnapshot();
      const { f, counter, reserveSnapshot, resumed } = sandbox;
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const deliver = f.control.heartbeat.getMockImplementation() as (
        run: unknown,
      ) => Promise<unknown>;
      f.control.heartbeat.mockImplementationOnce(async (run) => {
        if (late === 'message') {
          await held;
          return deliver(run);
        }
        const answer = await deliver(run);
        await held;
        return answer;
      });
      const alarm = resumed.alarm();
      await vi.waitFor(() => expect(f.control.heartbeat).toHaveBeenCalledOnce());
      await restartWhileAdopting(sandbox);
      release();
      await alarm;
      expect(await counter.snapshotsInUse()).toEqual(['snap-b']);
      await resumed.alarm();
      expect(await counter.snapshotsInUse()).toEqual(['snap-b']);
      await expect(resumed.invoke('snapshot', [])).rejects.toThrow('VOID_SANDBOX_snapshots');
      expect(reserveSnapshot).toHaveBeenCalledWith(expect.objectContaining({ parent: 'snap-b' }));
    },
  );
  it('gives the reservation back when no answer to a commit arrives', async () => {
    const f = fixture();
    const commitSnapshot = vi.fn().mockRejectedValue(new Error('connection lost'));
    Object.assign(f.control, {
      reserveSnapshot: vi.fn().mockResolvedValue({ ok: true, reservation: 'r' }),
      commitSnapshot,
    });
    const snapshot = { id: 'snap', size: 1 };
    Object.assign(f.container, { snapshotContainer: vi.fn().mockResolvedValue(snapshot) });
    await expect(f.controller.invoke('snapshot', [])).rejects.toThrow('connection lost');
    // A commit that arrives after this finds no reservation, so it can't record the snapshot.
    expect(commitSnapshot.mock.calls).toEqual([
      [{ reservation: 'r', snapshot }],
      [{ reservation: 'r', snapshot }],
      [{ reservation: 'r', snapshot: null }],
    ]);
  });
  it('reports no internet access for a run leased before controllers reported it', async () => {
    const f = fixture();
    await f.controller.configure({ enableInternet: true });
    await f.start();
    const lease = f.data.get('__voidSandboxLease') as Record<string, unknown>;
    delete lease.internet;
    f.data.set('__voidSandboxLease', lease);
    const resumed = new SandboxController(f.ctx as never, f.env as never);
    f.control.heartbeat.mockImplementation(async () => {
      f.container.running = false;
      return { ok: true };
    });
    await resumed.invoke('exec', [['true']]);
    // The platform refuses an unreported value while the policy is on.
    expect(f.control.heartbeat).toHaveBeenCalledWith({
      instance: 'namespace-instance',
      generation: expect.any(String),
      internet: undefined,
      instanceType: 'lite',
      boot: { startedAt: expect.any(Number), snapshot: null },
    });
    expect(f.container.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableInternet: false }),
    );
  });
  it('does not use a long-running monitor that defeats inactivity expiration', async () => {
    const f = fixture();
    await f.start();
    f.container.running = false;
    await f.controller.alarm();
    expect(f.control.stopped).toHaveBeenCalledOnce();
    expect(f.ctx.storage.deleteAlarm).toHaveBeenCalled();
  });
  it('expires idle running containers even while accounting heartbeats continue', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 120_000 });
    await f.start();
    const lastActivity = () =>
      (f.data.get('__voidSandboxLease') as { lastActivity: number }).lastActivity;
    const activity = lastActivity();
    for (let check = 0; check < 3; check++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await f.controller.alarm();
      expect(f.container.running).toBe(true);
      expect(lastActivity()).toBe(activity);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    await f.controller.alarm();
    expect(f.container.running).toBe(false);
    expect(f.control.stopped).toHaveBeenCalledOnce();
  });
  it('keeps its alarm armed while running, through holds, until it stops', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 1000 });
    const armedFor = () => f.ctx.storage.setAlarm.mock.lastCall?.[0] - Date.now();
    const arms = () => f.ctx.storage.setAlarm.mock.calls.length;
    let resolve!: (code: number) => void;
    f.process.exitCode = new Promise((done) => {
      resolve = done;
    });
    const wire = (await f.start()) as {
      capability: { invoke(operation: string, args: Array<unknown>): Promise<unknown> };
    };
    // Armed by the start.
    const started = arms();
    expect(started).toBeGreaterThan(0);
    expect(armedFor()).toBe(30_000);
    // Re-armed by an alarm that heartbeats while a wait holds the sandbox.
    const waiting = wire.capability.invoke('exitCode', []);
    await vi.advanceTimersByTimeAsync(30_000);
    await f.controller.alarm();
    expect(f.control.heartbeat).toHaveBeenCalled();
    const heartbeat = arms();
    expect(heartbeat).toBeGreaterThan(started);
    expect(armedFor()).toBe(30_000);
    // Still armed once the hold ends, so the sandbox can idle.
    resolve(0);
    await waiting;
    await f.controller.alarm();
    const released = arms();
    expect(released).toBeGreaterThan(heartbeat);
    expect(armedFor()).toBe(30_000);
    await vi.advanceTimersByTimeAsync(1000);
    await f.controller.alarm();
    expect(f.container.running).toBe(false);
    // Stopped: the alarm is deleted after any arm for final accounting.
    expect(f.ctx.storage.deleteAlarm.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      f.ctx.storage.setAlarm.mock.invocationCallOrder.at(-1)!,
    );
  });
  it('preserves the idle deadline across a controller restart', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 120_000 });
    await f.start();
    await vi.advanceTimersByTimeAsync(90_000);
    const resumed = new SandboxController(f.ctx as never, f.env as never);
    await resumed.alarm();
    expect(f.container.running).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    await resumed.alarm();
    expect(f.container.running).toBe(false);
  });
  it('reads the activity record a controller from before the shared lifecycle stored', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 120_000 });
    await f.start();
    // A promoted controller keeps the earlier controller's storage.
    f.data.set('__voidSandboxActivity', {
      lastActivity: Date.now(),
      idleDeadline: Date.now() + 120_000,
    });
    const promoted = new SandboxController(f.ctx as never, f.env as never);
    await vi.advanceTimersByTimeAsync(90_000);
    await promoted.alarm();
    expect(f.container.running).toBe(true);
    expect(typeof f.data.get('__voidSandboxActivity')).toBe('number');
    await vi.advanceTimersByTimeAsync(30_000);
    await promoted.alarm();
    expect(f.container.running).toBe(false);
  });
  it('keeps an active startup request alive and starts a fresh idle deadline after boot', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 1000 });
    let resolve!: (value: { ok: true }) => void;
    f.control.reserve.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = f.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2000);
    await f.controller.alarm();
    resolve({ ok: true });
    await pending;
    await f.controller.alarm();
    expect(f.container.running).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await f.controller.alarm();
    expect(f.container.running).toBe(false);
  });
  it('keeps explicit exit-code waiters active without adopting unattended background processes', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 1000 });
    let resolve!: (code: number) => void;
    f.process.exitCode = new Promise((done) => {
      resolve = done;
    });
    const wire = (await f.start()) as {
      capability: { invoke(operation: string, args: Array<unknown>): Promise<unknown> };
    };
    const waiting = wire.capability.invoke('exitCode', []);
    await vi.advanceTimersByTimeAsync(2000);
    await f.controller.alarm();
    expect(f.container.running).toBe(true);
    resolve(0);
    await waiting;
    await vi.advanceTimersByTimeAsync(1000);
    await f.controller.alarm();
    expect(f.container.running).toBe(false);

    const background = fixture();
    await background.controller.configure({ inactivityTimeoutMs: 1000 });
    background.process.exitCode = new Promise(() => {});
    await background.start();
    await vi.advanceTimersByTimeAsync(1000);
    await background.controller.alarm();
    expect(background.container.running).toBe(false);
  });
  it('keeps streamed port responses active until completion or cancellation', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 1000 });
    const cancel = vi.fn();
    Object.assign(f.container, {
      getTcpPort: () => ({ fetch: async () => new Response(new ReadableStream({ cancel })) }),
    });
    const response = (await f.controller.invoke('fetch', [
      8080,
      new Request('http://container/'),
    ])) as Response;
    await vi.advanceTimersByTimeAsync(2000);
    await f.controller.alarm();
    expect(f.container.running).toBe(true);
    await response.body!.cancel();
    expect(cancel).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    await f.controller.alarm();
    expect(f.container.running).toBe(false);
  });
  it('does not count process output as activity', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.controller.configure({ inactivityTimeoutMs: 1000 });
    let source!: ReadableStreamDefaultController;
    f.container.exec.mockImplementation(async () => ({
      ...f.process,
      stdout: new ReadableStream({
        start(controller) {
          source = controller;
        },
      }),
    }));
    const wire = (await f.start()) as { stdout: ReadableStream };
    const reader = wire.stdout.getReader();
    const reading = reader.read();
    await vi.advanceTimersByTimeAsync(500);
    source.enqueue(new Uint8Array([1]));
    await reading;
    await reader.cancel();
    await vi.advanceTimersByTimeAsync(500);
    await f.controller.alarm();
    expect(f.container.running).toBe(false);
  });
  it('detaches initialization and command abort signals after their processes exit', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const abort = new AbortController();
    let forward!: () => void;
    const cancellation = new ReadableStream({
      start(controller) {
        forward = () => controller.close();
        abort.signal.addEventListener('abort', forward, { once: true });
      },
      cancel() {
        abort.signal.removeEventListener('abort', forward);
      },
    });
    await f.controller.invoke('exec', [['true'], { abort: cancellation }]);
    await vi.advanceTimersByTimeAsync(0);
    const signals = f.container.exec.mock.calls.map(([, options]) => options?.signal);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal && !signal.aborted)).toBe(true);
    abort.abort();
    await vi.advanceTimersByTimeAsync(60_001);
    expect(signals.every((signal) => signal && !signal.aborted)).toBe(true);
  });
});

describe('Sandbox capability boundary', () => {
  function service() {
    const f = fixture();
    return { ...f, host: new SandboxService({} as never, f.env as never) };
  }
  it('resolving a capability does not acquire admission or expose the namespace', async () => {
    const f = service();
    const c = await f.host.getSandbox('default');
    expect(Object.keys(c)).toEqual([]);
    expect(f.control.reserve).not.toHaveBeenCalled();
    const result = (await c.invoke('exec', [['true']])) as {
      capability: { invoke(op: string, args: Array<unknown>): Promise<unknown> };
    };
    await expect(result.capability.invoke('destroy', [])).rejects.toThrow(
      'Unsupported Sandbox process operation',
    );
  });
  it.each([
    'onStart',
    'onStop',
    'alarm',
    'beforeStart',
    'beforeUse',
    'start',
    'schedule',
    'configure',
    'constructor',
    '__proto__',
    'ctx',
    'env',
    'container',
    'client',
    'createSession',
    'tunnels',
  ])('rejects %s', async (method) => {
    const f = service();
    await expect((await f.host.getSandbox('default')).invoke(method, [])).rejects.toThrow(
      'Unsupported Sandbox operation',
    );
  });
  it('validates new options and rejects removed SDK options', async () => {
    const f = service();
    await expect(f.host.getSandbox('default', { keepAlive: true } as never)).rejects.toThrow(
      'Unsupported Sandbox option',
    );
    await expect(f.host.getSandbox('default', { enableInternet: 'true' } as never)).rejects.toThrow(
      'boolean',
    );
    await expect(f.host.getSandbox('default', { inactivityTimeoutMs: Infinity })).rejects.toThrow(
      'inactivityTimeoutMs',
    );
    await expect(
      f.host.getSandbox('default', { inactivityTimeoutMs: 1000, enableInternet: true }),
    ).resolves.toBeDefined();
  });
  it('rejects arbitrary file methods before boot', async () => {
    const f = service();
    await expect(
      (await f.host.getSandbox('default')).invoke('files', ['constructor']),
    ).rejects.toThrow('Unsupported Sandbox file operation');
    expect(f.container.start).not.toHaveBeenCalled();
  });
});

it('preserves budget termination for an old process after a new generation starts', async () => {
  const f = fixture();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let finish!: (code: number) => void;
  f.process.exitCode = new Promise((resolve) => {
    finish = resolve;
  });
  f.container.destroy.mockImplementation(async () => {
    f.container.running = false;
    finish(137);
  });
  const process = (await f.start()) as {
    capability: { invoke(op: string, args: Array<unknown>): Promise<unknown> };
  };
  f.control.heartbeat.mockResolvedValue({ ok: false, reason: 'runtime_budget' });
  await f.controller.alarm();
  f.control.heartbeat.mockResolvedValue({ ok: true });
  f.process.exitCode = Promise.resolve(0);
  const next = (await f.start()) as typeof process;
  expect(await next.capability.invoke('exitCode', [])).toBe(0);
  await expect(process.capability.invoke('exitCode', [])).rejects.toThrow(
    'VOID_SANDBOX_runtime_budget',
  );
});

it('keeps a completed process successful when the account exhausts its budget later', async () => {
  const f = fixture();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const process = (await f.start()) as {
    capability: { invoke(op: string, args: Array<unknown>): Promise<unknown> };
  };
  f.control.heartbeat.mockResolvedValue({ ok: false, reason: 'runtime_budget' });
  await f.controller.alarm();
  expect(await process.capability.invoke('exitCode', [])).toBe(0);
});
