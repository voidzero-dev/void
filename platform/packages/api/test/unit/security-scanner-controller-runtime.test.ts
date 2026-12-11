import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  CopyOutbound,
  DenyAll,
  EXEC_ENV,
  FINDINGS_PATH,
  MANAGED_IMAGE,
  MODEL_HOST,
  RUNNER_PATH,
  ScanModelOutbound,
  ScannerController,
  STATUS_PATH,
} from '../../src/security-scanner-controller-runtime.ts';
import { COPY_HOST } from '../../src/security/runtime-copy-names.ts';
import { createFakeContainer } from '../__mocks__/container.ts';
import type { FakeContainer } from '../__mocks__/container.ts';
import { memoryDurableStorage } from '../helpers/memory-storage.ts';

function fixture(
  options: Parameters<typeof createFakeContainer>[0] = {},
  Controller: typeof ScannerController = ScannerController,
) {
  const fake: FakeContainer = createFakeContainer(options);
  const { storage, map: data, alarms } = memoryDurableStorage();
  const control = {
    heartbeat: vi.fn(async () => ({ ok: true as const, leaseUntil: '2099-01-01T00:00:00.000Z' })),
    input: vi.fn(async () => new Blob(['TAR-BYTES']).stream()),
    model: vi.fn(async () => new Response('model answer')),
    result: vi.fn(async (_scanId: string, _attempt: number, _report: unknown) => ({ ok: true })),
  };
  const ctx = {
    container: fake.container,
    exports: {
      ScanModelOutbound: (init: { props: unknown }) => ({ outbound: 'model', props: init.props }),
      CopyOutbound: (init: { props: unknown }) => ({ outbound: 'copy', props: init.props }),
      DenyAll: () => ({ outbound: 'deny' }),
    },
    storage,
  };
  const env = { SCANNER: { getByName: vi.fn() }, __VOID_SECURITY_SCAN_CONTROL: control };
  const controller = new Controller(ctx as never, env as never);
  return { fake, data, alarms, control, ctx, env, controller };
}

const START = {
  scanId: 'ss_abc',
  attempt: 2,
  engine: 'void_loop',
  wallClockMs: 20 * 60_000,
  hardCapMs: 45 * 60_000,
};

type State = { phase: string; wallDeadline: number; hardDeadline: number; stopDeadline?: number };

async function startedScan(options: Parameters<typeof createFakeContainer>[0] = {}) {
  const setup = fixture(options);
  expect(await setup.controller.start(START)).toEqual({ ok: true });
  await setup.controller.alarm();
  return setup;
}

/** The start record every report carries: the wait from the first start, and the starts. */
function containerStart(starts = 1, ms: unknown = expect.any(Number)) {
  return { ms, starts };
}

const EGRESS_THEN_START = [
  `interceptOutboundHttp:${MODEL_HOST}`,
  `interceptOutboundHttp:${COPY_HOST}`,
  'interceptAllOutboundHttp',
  'interceptOutboundHttps:*',
  'start',
];

function patchState(data: Map<string, unknown>, patch: Partial<State>) {
  data.set('state', { ...(data.get('state') as State), ...patch });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// I2/I3: no internet, no credential, identity only in binding props.
describe('ScannerController scan attempt', () => {
  it('locks egress before start, then runs with no internet and no secret env, as the scanner user', async () => {
    const { fake, control } = await startedScan();
    expect(fake.calls.slice(0, 5)).toEqual([
      `interceptOutboundHttp:${MODEL_HOST}`,
      `interceptOutboundHttp:${COPY_HOST}`,
      'interceptAllOutboundHttp',
      'interceptOutboundHttps:*',
      'start',
    ]);
    expect(fake.intercepts[0]).toMatchObject({
      binding: { outbound: 'model', props: { scanId: 'ss_abc', attempt: 2 } },
    });
    expect(fake.intercepts[2]?.binding).toEqual({ outbound: 'deny' });
    expect(fake.intercepts[3]?.binding).toEqual({ outbound: 'deny' });
    expect(fake.started()).toMatchObject({ image: MANAGED_IMAGE, enableInternet: false, env: {} });
    expect(EXEC_ENV).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: '/scan',
    });
    for (const call of fake.execs) {
      if (call.argv[0] !== 'true') {
        expect(call.options?.env).toEqual(EXEC_ENV);
      }
    }
    const runner = fake.execs.find((call) => call.argv[1] === RUNNER_PATH);
    expect(runner?.options).toMatchObject({ user: 'scanner', cwd: '/scan' });
    expect(await runner!.stdin()).toBe('TAR-BYTES');
    // The API stops building the input when this controller stops waiting for it.
    expect(control.input).toHaveBeenCalledWith('ss_abc', 2, 120_000);
  });

  it('starts no container for a stale attempt, starts once, and only for Engine B', async () => {
    const { fake, control, controller, data } = fixture();
    control.heartbeat.mockResolvedValueOnce({ ok: false, reason: 'stale' } as never);
    expect(await controller.start(START)).toEqual({ ok: true });
    expect(await controller.start(START)).toEqual({ ok: false, reason: 'already_started' });
    await controller.alarm();
    expect(fake.calls).not.toContain('start');
    expect((data.get('state') as State).phase).toBe('done');
    expect(control.input).not.toHaveBeenCalled();
    expect(await fixture().controller.start({ ...START, engine: 'codex_sdk' })).toEqual({
      ok: false,
      reason: 'engine_unavailable',
    });
  });

  it('reports the result files once, refuses a linked status.json, then destroys the container', async () => {
    const { fake, control, controller } = await startedScan();
    fake.files.set(STATUS_PATH, JSON.stringify({ status: 'succeeded', reason: null }));
    fake.files.set(FINDINGS_PATH, '{"schema_version":1}');
    await controller.alarm();
    expect(control.result).toHaveBeenCalledWith('ss_abc', 2, {
      status: { status: 'succeeded', reason: null, container_start: containerStart() },
      findings: '{"schema_version":1}',
    });
    expect(fake.container.running).toBe(false);

    // Scanned code owns /scan: it links status.json to a file only root should read.
    const linked = await startedScan();
    linked.fake.unsafe.add(STATUS_PATH);
    linked.fake.files.set(STATUS_PATH, 'SECRET FROM /proc/1/environ');
    await linked.controller.alarm();
    expect(linked.control.result).toHaveBeenCalledWith('ss_abc', 2, {
      status: {
        status: 'failed',
        reason: 'bad_output',
        error_class: 'status_unreadable',
        container_start: containerStart(),
      },
      findings: null,
    });
  });

  it('sends SIGTERM at the wall clock and kills the container after the grace period', async () => {
    const { fake, control, controller, data } = await startedScan();
    patchState(data, { wallDeadline: Date.now() - 1 });
    await controller.alarm();
    expect(fake.execs.find((call) => call.argv[0] === 'kill')?.argv.slice(0, 2)).toEqual([
      'kill',
      '-TERM',
    ]);
    expect(fake.container.running).toBe(true);
    patchState(data, { stopDeadline: Date.now() - 1 });
    await controller.alarm();
    expect(control.result).toHaveBeenCalledWith('ss_abc', 2, {
      status: { status: 'timed_out', reason: 'wall_clock', container_start: containerStart() },
      findings: null,
    });
    expect(fake.container.running).toBe(false);
  });

  it('stops without reporting when a later heartbeat says the scan was canceled', async () => {
    const { fake, control, controller } = await startedScan();
    control.heartbeat.mockResolvedValueOnce({ ok: false, reason: 'canceled' } as never);
    fake.files.set(STATUS_PATH, JSON.stringify({ status: 'succeeded' }));
    await controller.alarm();
    expect(control.result).not.toHaveBeenCalled();
    expect(fake.container.running).toBe(false);
  });
});

// #966: a container start that fails or never answers is its own error class, a failed
// start gets one more start inside the same 120 s, and every attempt reports its start.
describe('ScannerController container start', () => {
  const READY_MS = 120_000;
  const startCount = (fake: FakeContainer) => fake.calls.filter((call) => call === 'start').length;

  it('records the start on the attempt and in a succeeded report', async () => {
    const { fake, control, controller, data } = await startedScan();
    expect((data.get('state') as { containerStart?: unknown }).containerStart).toEqual(
      containerStart(1),
    );
    fake.files.set(STATUS_PATH, JSON.stringify({ status: 'succeeded', reason: null }));
    await controller.alarm();
    expect(control.result.mock.calls[0]?.[2]).toMatchObject({
      status: { status: 'succeeded', container_start: containerStart(1) },
    });
  });

  it('starts again after a failed start, with the egress lock set again first', async () => {
    for (const first of ['fail', 'throw', 'vanish'] as const) {
      const { fake, control, controller, data } = await startedScan({ starts: [first] });
      const order = fake.calls.filter((call) => !call.startsWith('exec:'));
      expect(order.slice(0, 10)).toEqual([...EGRESS_THEN_START, ...EGRESS_THEN_START]);
      expect(startCount(fake)).toBe(2);
      expect(control.input).toHaveBeenCalledOnce();
      expect(data.get('state')).toMatchObject({
        phase: 'running',
        containerStart: containerStart(2),
      });
      fake.files.set(STATUS_PATH, JSON.stringify({ status: 'succeeded', reason: null }));
      await controller.alarm();
      expect(control.result.mock.calls[0]?.[2]).toMatchObject({
        status: { status: 'succeeded', container_start: containerStart(2) },
      });
    }
  });

  it('ends with container_start_failed when the second start fails too', async () => {
    const { fake, control, data } = await startedScan({ starts: ['fail', 'fail'] });
    expect(startCount(fake)).toBe(2);
    expect(control.input).not.toHaveBeenCalled();
    expect(control.result).toHaveBeenCalledWith('ss_abc', 2, {
      status: {
        status: 'failed',
        reason: 'infrastructure',
        error_class: 'container_start_failed',
        container_start: containerStart(2),
      },
      findings: null,
    });
    expect((data.get('state') as State).phase).toBe('done');
  });

  it('ends with container_start_timeout when the container never answers, at 120 s', async () => {
    vi.useFakeTimers();
    const { fake, control, controller } = fixture({ starts: ['hang'] });
    await controller.start(START);
    let done = false;
    const alarm = controller.alarm().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(READY_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await alarm;
    expect(startCount(fake)).toBe(1);
    expect(control.result).toHaveBeenCalledWith('ss_abc', 2, {
      status: {
        status: 'failed',
        reason: 'infrastructure',
        error_class: 'container_start_timeout',
        container_start: containerStart(1, READY_MS),
      },
      findings: null,
    });
    expect(fake.container.running).toBe(false);
  });

  it('keeps a restart inside the 120 s counted from the first start', async () => {
    vi.useFakeTimers();
    const { fake, control, controller } = fixture({ starts: [{ failAfterMs: 100_000 }, 'hang'] });
    await controller.start(START);
    let done = false;
    const alarm = controller.alarm().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(READY_MS - 1);
    expect(startCount(fake)).toBe(2);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await alarm;
    expect(control.result.mock.calls[0]?.[2]).toEqual({
      status: {
        status: 'failed',
        reason: 'infrastructure',
        error_class: 'container_start_timeout',
        container_start: containerStart(2, READY_MS),
      },
      findings: null,
    });
  });

  it('never starts again, reports or saves over done when the attempt is canceled while starting', async () => {
    vi.useFakeTimers();
    const { fake, control, controller, data } = fixture({ starts: ['hang', 'ok'] });
    await controller.start(START);
    const alarm = controller.alarm();
    await vi.advanceTimersByTimeAsync(5000);
    await controller.cancel();
    await vi.advanceTimersByTimeAsync(READY_MS);
    await alarm;
    expect(startCount(fake)).toBe(1);
    expect(control.input).not.toHaveBeenCalled();
    expect(control.result).not.toHaveBeenCalled();
    expect((data.get('state') as State).phase).toBe('done');
    expect(fake.container.running).toBe(false);
  });

  it('starts again when a container is already running at the first start', async () => {
    const setup = fixture();
    setup.fake.container.running = true;
    await setup.controller.start(START);
    await setup.controller.alarm();
    const order = setup.fake.calls.filter((call) => !call.startsWith('exec:'));
    expect(order.slice(0, 11)).toEqual([...EGRESS_THEN_START, 'destroy', ...EGRESS_THEN_START]);
    expect(setup.control.input).toHaveBeenCalledOnce();
    expect(setup.data.get('state')).toMatchObject({
      phase: 'running',
      containerStart: containerStart(2),
    });
  });

  it('keeps the start record when locking egress for a restart throws', async () => {
    const { fake, control, controller } = fixture({ starts: ['fail'] });
    const lock = fake.container.interceptOutboundHttp;
    let locks = 0;
    fake.container.interceptOutboundHttp = async (addr, binding) => {
      // Two hosts per lock: the third call is the restart's lock.
      if (++locks === 3) {
        throw new Error('intercept refused');
      }
      return lock(addr, binding);
    };
    await controller.start(START);
    await controller.alarm();
    expect(startCount(fake)).toBe(1);
    expect(control.result).toHaveBeenCalledWith('ss_abc', 2, {
      status: {
        status: 'failed',
        reason: 'infrastructure',
        error_class: 'controller_error',
        container_start: containerStart(1),
      },
      findings: null,
    });
  });

  /** Holds the restart's egress lock (the third host intercept) until `release()`. */
  function pauseRestartLock(fake: FakeContainer) {
    const lock = fake.container.interceptOutboundHttp;
    let locks = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.container.interceptOutboundHttp = async (addr, binding) => {
      if (++locks === 3) {
        await held;
      }
      return lock(addr, binding);
    };
    return { release: () => release(), held: () => locks >= 3 };
  }

  it('starts nothing more when the 120 s pass while the restart locks egress', async () => {
    vi.useFakeTimers();
    const { fake, control, controller } = fixture({ starts: [{ failAfterMs: 100_000 }, 'ok'] });
    const lock = pauseRestartLock(fake);
    await controller.start(START);
    const alarm = controller.alarm();
    await vi.advanceTimersByTimeAsync(READY_MS + 1000);
    expect(lock.held()).toBe(true);
    lock.release();
    await alarm;
    expect(startCount(fake)).toBe(1);
    expect(control.input).not.toHaveBeenCalled();
    expect(control.result.mock.calls[0]?.[2]).toEqual({
      status: {
        status: 'failed',
        reason: 'infrastructure',
        error_class: 'container_start_failed',
        container_start: containerStart(1),
      },
      findings: null,
    });
  });

  it('starts nothing more when the attempt is canceled while the restart locks egress', async () => {
    const { fake, control, controller, data } = fixture({ starts: ['fail', 'ok'] });
    const lock = pauseRestartLock(fake);
    await controller.start(START);
    const alarm = controller.alarm();
    await vi.waitFor(() => {
      expect(lock.held()).toBe(true);
    });
    await controller.cancel();
    lock.release();
    await alarm;
    expect(startCount(fake)).toBe(1);
    expect(control.input).not.toHaveBeenCalled();
    expect(control.result).not.toHaveBeenCalled();
    expect((data.get('state') as State).phase).toBe('done');
  });

  it('keeps controller_error for a later failure, with the start it had', async () => {
    const { control } = await startedScan({
      exec: (call) => (call.argv[1] === '-e' ? { exitCode: 1 } : undefined),
    });
    expect(control.result).toHaveBeenCalledWith('ss_abc', 2, {
      status: {
        status: 'failed',
        reason: 'infrastructure',
        error_class: 'controller_error',
        container_start: containerStart(1),
      },
      findings: null,
    });
  });

  it('keeps the probe on one lite start and a number for its cold start', async () => {
    const ok = fixture();
    const result = await ok.controller.selfTest('pr_1');
    expect(ok.fake.started()).toMatchObject({ instance: 'lite' });
    expect(result).toMatchObject({ started: true, coldStartMs: expect.any(Number) });

    const failed = fixture({ starts: ['fail'] });
    const refused = await failed.controller.selfTest('pr_2');
    expect(startCount(failed.fake)).toBe(1);
    expect(refused).toMatchObject({ started: false, coldStartMs: null });
    expect(refused.error).toContain('The scanner container did not start');
  });
});

describe('outbound handlers', () => {
  it('sends model calls with the identity from props, not the request, and denies other hosts', async () => {
    const model = vi.fn(async () => new Response('ok'));
    const outbound = new ScanModelOutbound(
      { props: { scanId: 'ss_1', attempt: 3 } } as never,
      { __VOID_SECURITY_SCAN_CONTROL: { model } } as never,
    );
    const request = new Request('http://model.void.internal/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-void-scan-id': 'ss_other' },
      body: '{}',
    });
    await outbound.fetch(request);
    expect(model).toHaveBeenCalledWith('ss_1', 3, request);
    const denied = new DenyAll({} as never, {} as never).fetch(new Request('https://example.com/'));
    expect(denied.status).toBe(403);
  });

  it('sends copy requests to the copy of this attempt only (M30)', async () => {
    const scripts: Array<string> = [];
    const namespace = {
      get: (script: string) => {
        scripts.push(script);
        return { fetch: async () => new Response('from the copy', { status: 201 }) };
      },
    };
    const outbound = new CopyOutbound(
      { props: { scanId: 'scan_abc123', attempt: 2 } } as never,
      {
        __VOID_SECURITY_COPIES: namespace,
        __VOID_SECURITY_COPY_PREFIX: 'void-sec-copy-0123456789ab-',
      } as never,
    );
    const response = await outbound.fetch(
      new Request('http://copy.void.internal/api/items', {
        headers: { 'x-void-copy': 'forged', 'x-void-scan-id': 'scan_other' },
      }),
    );
    expect(response.headers.get('x-void-copy')).toBe('dispatched');
    expect(scripts).toEqual(['void-sec-copy-0123456789ab-scanabc123-a2']);
  });
});
