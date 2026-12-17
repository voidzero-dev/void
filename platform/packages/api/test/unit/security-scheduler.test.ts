import { defaultSecurityPolicy } from '@void/platform/security-policy';
import type { SecurityPolicy } from '@void/platform/security-policy';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import type { ApiEnv } from '../../src/env.ts';
import type { StartScanRequest } from '../../src/security-scanner-controller-runtime.ts';
import type { SecurityReserveResult } from '../../src/security/budget.ts';
import { resolveSecurityScanModel, securityPickProblem } from '../../src/security/models.ts';
import { securityProjectModelView } from '../../src/security/project-view.ts';
import type {
  SecurityClaimOutcome,
  SecurityScanCandidate,
  SecurityScanEnd,
} from '../../src/security/queue.ts';
import { securityScanTimes } from '../../src/security/queue.ts';
import {
  runSecurityScanQueue,
  securityScanControllerClient,
} from '../../src/security/scheduler.ts';
import type { SecurityScanQueueDeps } from '../../src/security/scheduler.ts';
import { memoryDurableStorage } from '../helpers/memory-storage.ts';
import { onPolicy as securityOn } from '../helpers/security-policy.ts';

const NOW = Date.parse('2026-11-18T12:00:00.000Z');
const CF = '@cf/zai-org/glm-5.3';
const FLASH = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
const OPUS = 'anthropic/claude-opus-5.5';

// These cases are written around glm; the product default is deepseek flash.
const onPolicy = (overrides: Partial<SecurityPolicy> = {}) =>
  securityOn({ defaultModel: CF, ...overrides });

function candidate(
  scanId: string,
  overrides: Partial<SecurityScanCandidate> = {},
): SecurityScanCandidate {
  return {
    scanId,
    projectId: `proj_${scanId}`,
    ownerId: `owner_${scanId}`,
    trigger: 'deploy',
    attempt: 0,
    firstQueuedAt: '2026-11-18T11:00:00.000Z',
    reservedNano: 0,
    model: null,
    noticeVersion: null,
    monthlyCapCents: null,
    capCeilingCents: null,
    planCap: 'inherit',
    ...overrides,
  };
}

function harness(policy: SecurityPolicy = onPolicy()) {
  const queue = {
    running: [] as Array<{ scanId: string; projectId: string; modelUsed: string | null }>,
    candidates: [] as Array<SecurityScanCandidate>,
  };
  const starts: Array<StartScanRequest> = [];
  const ends: Array<[string, number, SecurityScanEnd]> = [];
  const claim = vi.fn(
    async (input: { scanId: string; attempt: number }): Promise<SecurityClaimOutcome> => ({
      kind: 'claimed',
      attempt: input.attempt + 1,
      times: securityScanTimes({ timeoutMinutes: 20 }, NOW),
    }),
  );
  const reserve = vi.fn(async (): Promise<SecurityReserveResult> => ({
    ok: true,
    month: '2026-11-01',
    reserveNano: 1,
  }));
  const end = async (scanId: string, attempt: number, result: SecurityScanEnd) => {
    ends.push([scanId, attempt, result]);
    return true;
  };
  const deps: SecurityScanQueueDeps = {
    now: () => NOW,
    storage: memoryDurableStorage().storage,
    readPolicy: async () => policy,
    store: {
      read: async () => ({ ...queue, queued: queue.candidates.length }),
      claim,
      reserve,
      end,
      endQueued: end,
      requeue: async () => true,
      isRunning: async () => true,
    },
    controller: {
      start: async (request) => {
        starts.push(request);
        return { ok: true } as const;
      },
      cancel: async () => {},
    },
  };
  return { deps, queue, starts, ends, claim, reserve };
}

// I7: a scan starts only after the budget took its worst case.
it('starts a scan after reserving its worst case, with the policy times', async () => {
  const h = harness();
  h.queue.candidates = [candidate('s1')];
  expect((await runSecurityScanQueue(h.deps)).started).toEqual(['s1']);
  expect(h.reserve).toHaveBeenCalledWith(
    expect.objectContaining({ scanId: 's1', projectId: 'proj_s1', reserveNano: 2_208_000_000 }),
  );
  expect(h.starts).toEqual([
    {
      scanId: 's1',
      attempt: 1,
      engine: 'void_loop',
      wallClockMs: 20 * 60_000,
      hardCapMs: 40 * 60_000,
    },
  ]);
});

it('skips the scan when the budget refuses the reserve, and starts nothing while Off', async () => {
  const h = harness();
  h.reserve.mockResolvedValue({ ok: false, cap: 'platform', capNano: 1, spentNano: 1 });
  h.queue.candidates = [candidate('s1')];
  expect((await runSecurityScanQueue(h.deps)).started).toEqual([]);
  expect(h.starts).toEqual([]);
  expect(h.ends).toEqual([
    ['s1', 1, { status: 'skipped', reason: 'budget', errorClass: 'platform_cap' }],
  ]);

  const off = harness(defaultSecurityPolicy());
  off.queue.candidates = [candidate('s1')];
  expect(await runSecurityScanQueue(off.deps)).toEqual({ started: [], nextAlarm: null });
  expect(off.claim).not.toHaveBeenCalled();
});

it('keeps installation concurrency, one scan per project and one per @cf model', async () => {
  const h = harness();
  h.queue.running = [{ scanId: 'r1', projectId: 'proj_busy', modelUsed: OPUS }];
  h.queue.candidates = [
    candidate('busy', { projectId: 'proj_busy', model: FLASH }),
    candidate('s1', { model: FLASH }),
    candidate('s2', { model: FLASH }),
  ];
  // Concurrency 2, one running: one slot.
  expect((await runSecurityScanQueue(h.deps)).started).toEqual(['s1']);

  const wide = harness(onPolicy({ limits: { ...onPolicy().limits, concurrency: 5 } }));
  wide.queue.running = [{ scanId: 'r1', projectId: 'proj_r1', modelUsed: CF }];
  wide.queue.candidates = [candidate('s1'), candidate('s2', { model: FLASH })];
  expect((await runSecurityScanQueue(wide.deps)).started).toEqual(['s2']);

  // A scan claimed before its model was renamed holds its replacement's slot.
  const renamed = harness(onPolicy({ limits: { ...onPolicy().limits, concurrency: 5 } }));
  renamed.queue.running = [
    { scanId: 'r1', projectId: 'proj_r1', modelUsed: '@cf/deepseek-ai/deepseek-v4.1-flash-1017' },
  ];
  renamed.queue.candidates = [candidate('s1', { model: FLASH }), candidate('s2')];
  expect((await runSecurityScanQueue(renamed.deps)).started).toEqual(['s2']);
});

// I8: code stays on @cf until the project accepted the provider notice and the host check passed.
it('keeps code on @cf until the project accepts the notice', () => {
  const notice = { acceptedByUserId: 'u', acceptedAt: '2026-11-01T00:00:00Z', version: 1 };
  const policy = onPolicy({ defaultModel: OPUS, thirdPartyNotice: notice });
  expect(resolveSecurityScanModel(policy, { model: null, noticeVersion: null })?.used).toBe(FLASH);
  expect(resolveSecurityScanModel(policy, { model: null, noticeVersion: 1 })?.used).toBe(OPUS);
  const noHost = onPolicy({
    defaultModel: OPUS,
    thirdPartyNotice: notice,
    entitlement: { ...onPolicy().entitlement!, hosts: { openai: true, anthropic: false } },
  });
  expect(resolveSecurityScanModel(noHost, { model: null, noticeVersion: 1 })?.used).toBe(FLASH);
});

// A project that saved a renamed model runs on the model that replaced it.
it('runs a pick saved under a renamed model ID on its replacement', () => {
  const notice = { acceptedByUserId: 'u', acceptedAt: '2026-11-01T00:00:00Z', version: 1 };
  const policy = onPolicy({ thirdPartyNotice: notice });
  const project = { model: 'openai/gpt-6.1-sol', noticeVersion: 1 };
  const resolved = resolveSecurityScanModel(policy, project);
  expect(resolved).toEqual({
    requested: 'openai/gpt-6.2-sol',
    used: 'openai/gpt-6.2-sol',
    engine: 'codex_sdk',
  });
  expect(securityPickProblem(policy, project, resolved!.used)).toBeNull();
  expect(securityProjectModelView(policy, project)).toMatchObject({
    id: 'openai/gpt-6.2-sol',
    source: 'project',
    pickProblem: null,
  });
  // A block saved under the old ID still applies.
  const blocked = onPolicy({ thirdPartyNotice: notice, blockedModels: ['openai/gpt-6.2-sol'] });
  expect(securityPickProblem(blocked, project, CF)).toBe('blocked');
});

/** The real controller client over a stub gate that answers each path with `respond`. */
function gateClient(respond: (path: string) => Promise<Response>) {
  const requests: Array<{ path: string; body: unknown; signal: AbortSignal | null }> = [];
  const env = {
    DISPATCH: {
      get: () => ({
        fetch: async (url: string, init: RequestInit) => {
          const path = new URL(url).pathname;
          requests.push({ path, body: JSON.parse(String(init.body)), signal: init.signal ?? null });
          return respond(path);
        },
      }),
    },
  } as unknown as ApiEnv['Bindings'];
  return { controller: securityScanControllerClient(env), requests };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('resolves a cancel the controller accepted', async () => {
  const { controller, requests } = gateClient(async () => Response.json({ ok: true }));
  await expect(controller.cancel('s1', 2)).resolves.toBeUndefined();
  expect(requests).toEqual([
    {
      path: '/v1/scans/cancel',
      body: { scanId: 's1', attempt: 2 },
      signal: expect.any(AbortSignal),
    },
  ]);
});

// A cancel the controller refused, or could not finish, must not read as success.
it.each([400, 404, 500, 503])('rejects a cancel the controller answered %i', async (status) => {
  const { controller } = gateClient(async () =>
    Response.json({ ok: false, reason: 'cancel_failed' }, { status }),
  );
  await expect(controller.cancel('s1', 2)).rejects.toThrowError(new Error(`http_${status}`));
});

it('rejects a cancel that never got an answer', async () => {
  const network = gateClient(async () => {
    throw new TypeError('fetch failed');
  });
  await expect(network.controller.cancel('s1', 2)).rejects.toThrowError(
    new TypeError('fetch failed'),
  );
  const timeout = gateClient(async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  await expect(timeout.controller.cancel('s1', 2)).rejects.toMatchObject({ name: 'TimeoutError' });
});

it('logs a refused cancel of an attempt whose start failed', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const h = harness();
  h.queue.candidates = [candidate('s1')];
  const { controller, requests } = gateClient(async (path) =>
    path === '/v1/scans/cancel'
      ? Response.json({ ok: false, reason: 'cancel_failed' }, { status: 500 })
      : new Response('unavailable', { status: 503 }),
  );
  const result = await runSecurityScanQueue({ ...h.deps, controller });
  expect(result.started).toEqual([]);
  expect(requests.map((request) => request.path)).toEqual(['/v1/scans/start', '/v1/scans/cancel']);
  expect(warn.mock.calls).toEqual([
    ['[security-scan] controller start failed', { scanId: 's1', attempt: 1, reason: 'http_503' }],
    ['[security-scan] controller cancel failed', { scanId: 's1', error: 'http_500' }],
  ]);
});
