import {
  SECURITY_PROVIDER_NOTICE_VERSION,
  securityModelCostNanoUsd,
} from '@void/platform/security-models';
import { defaultSecurityPolicy } from '@void/platform/security-policy';
import type { SecurityPolicy } from '@void/platform/security-policy';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vite-plus/test';
import {
  projectSecuritySettings,
  securityPlatformSpend,
  securityProjectSpend,
  securityScans,
} from '../../src/schema.ts';
import {
  holdSecurityModelCall,
  reserveSecurityScanBudget,
  securityScanReserveNano,
  settleSecurityModelCall,
} from '../../src/security/budget.ts';
import {
  handleSecurityModelRequest,
  loadSecurityModelScan,
  SECURITY_STOP_HEADER,
  SECURITY_WRAP_UP_HEADER,
} from '../../src/security/model-proxy.ts';
import type { SecurityModelProxyDeps } from '../../src/security/model-proxy.ts';
import { changeSecurityPolicy, readSecurityPolicyLenient } from '../../src/security/policy.ts';
import { passingEntitlement } from '../helpers/security-policy.ts';
import {
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { liveProject, saveSecurityPolicy } from './security-fixtures.ts';

const CF = '@cf/zai-org/glm-5.3';
const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
const OPUS = 'anthropic/claude-opus-5.5';
const NOV = '2026-11-01';
const NOW = Date.parse('2026-11-18T12:00:00.000Z');
const LEASE = '2026-11-18T13:00:00.000Z';
const USD = 1_000_000_000;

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

async function project(slug: string) {
  const user = await createTestUser(env.db, `owner-${slug}`);
  const created = await createTestProject(env.db, user.id, slug);
  const deployment = await createTestDeployment(env.db, created.id);
  return { ...created, deploymentId: deployment.id };
}

async function scan(
  projectId: string,
  deploymentId: string,
  id: string,
  overrides: Partial<typeof securityScans.$inferInsert> = {},
) {
  await env.db.insert(securityScans).values({
    id,
    project_id: projectId,
    deployment_id: deploymentId,
    status: 'running',
    trigger: 'deploy',
    attempt: 1,
    lease_until: LEASE,
    model_used: CF,
    engine: 'void_loop',
    ...overrides,
  });
}

async function projectSpend(projectId: string, month = NOV) {
  const [row] = await env.db
    .select()
    .from(securityProjectSpend)
    .where(
      and(eq(securityProjectSpend.project_id, projectId), eq(securityProjectSpend.month, month)),
    );
  return row;
}

async function platformSpend(month = NOV) {
  const [row] = await env.db
    .select()
    .from(securityPlatformSpend)
    .where(eq(securityPlatformSpend.month, month));
  return row;
}

async function scanRow(id: string) {
  const [row] = await env.db.select().from(securityScans).where(eq(securityScans.id, id));
  return row;
}

describe('per-scan model holds on real SQL', () => {
  async function fixture(reserved: number, metered = 0, attempt = 1) {
    const app = await project('scan-hold');
    await scan(app.id, app.deploymentId, 'ss_hold', {
      attempt,
      reserved_nano_usd: reserved,
      metered_nano_usd: metered,
      lease_until: '2026-12-02T00:00:00.000Z',
    });
    return {
      scanId: 'ss_hold',
      attempt,
      projectId: app.id,
      maxCalls: 80,
      maxInputTokens: 10_000_000,
      maxOutputTokens: 120_000,
      caps: { projectNano: null, platformNano: null },
      now: NOW,
    };
  }

  test.each([
    ['one nano-dollar over', 100, 91, 10, 40],
    ['a zero reserve', 0, 0, 0, 0],
  ] as const)(
    'refuses %s without changing either meter',
    async (_case, reserve, metered, estimateNano, worstNano) => {
      const input = { ...(await fixture(reserve, metered)), worstNano, estimateNano };
      const before = await scanRow(input.scanId);
      await expect(holdSecurityModelCall(env.db, input)).resolves.toEqual({
        ok: false,
        reason: 'spend',
      });
      expect(await scanRow(input.scanId)).toEqual(before);
      expect(await projectSpend(input.projectId)).toBeUndefined();
      expect(await platformSpend()).toBeUndefined();
    },
  );

  test('accepts a hold that exactly fits the saved reserve', async () => {
    const input = { ...(await fixture(101, 91)), worstNano: 40, estimateNano: 10 };
    await expect(holdSecurityModelCall(env.db, input)).resolves.toMatchObject({ ok: true });
    expect(await scanRow(input.scanId)).toMatchObject({ metered_nano_usd: 101, model_calls: 1 });
    expect((await projectSpend(input.projectId)).spent_nano_usd).toBe(40);
    expect((await platformSpend()).spent_nano_usd).toBe(40);
  });

  test('a retried attempt counts the spend of earlier attempts against its new reserve', async () => {
    // The claim keeps `metered_nano_usd`; the new attempt saves a fresh reserve.
    const input = { ...(await fixture(100, 90, 2)), worstNano: 40 };
    await expect(holdSecurityModelCall(env.db, { ...input, estimateNano: 11 })).resolves.toEqual({
      ok: false,
      reason: 'spend',
    });
    await expect(
      holdSecurityModelCall(env.db, { ...input, estimateNano: 10 }),
    ).resolves.toMatchObject({ ok: true });
  });

  // PGlite runs one transaction at a time; the guarantee is the single conditional UPDATE.
  test('one of two overlapping holds fits, then a refund frees room across month rollover', async () => {
    const input = { ...(await fixture(100)), estimateNano: 60, worstNano: 120 };
    const holds = await Promise.all([
      holdSecurityModelCall(env.db, input),
      holdSecurityModelCall(env.db, input),
    ]);
    expect(holds).toEqual(
      expect.arrayContaining([
        { ok: true, month: NOV, holdNano: 120, modelCalls: 1 },
        { ok: false, reason: 'spend' },
      ]),
    );
    expect(await scanRow(input.scanId)).toMatchObject({ metered_nano_usd: 60, model_calls: 1 });
    expect((await projectSpend(input.projectId)).spent_nano_usd).toBe(120);
    expect((await platformSpend()).spent_nano_usd).toBe(120);
    const december = { ...input, now: Date.parse('2026-12-01T00:01:00.000Z') };
    await expect(holdSecurityModelCall(env.db, december)).resolves.toMatchObject({
      reason: 'spend',
    });
    const settled = await settleSecurityModelCall(env.db, {
      ...input,
      month: NOV,
      holdNano: 120,
      actualNano: 40,
      inputTokens: 150,
      outputTokens: 10,
    });
    // The row after the call, for the model proxy's wrap-up check.
    expect(settled.scan).toEqual({
      meteredNano: 40,
      reservedNano: 100,
      tokensIn: 150,
      tokensOut: 10,
    });
    expect(await scanRow(input.scanId)).toMatchObject({
      metered_nano_usd: 40,
      tokens_in: 150,
      tokens_out: 10,
    });
    await expect(holdSecurityModelCall(env.db, december)).resolves.toMatchObject({
      ok: true,
      month: '2026-12-01',
    });
    expect(await scanRow(input.scanId)).toMatchObject({ metered_nano_usd: 100, model_calls: 2 });
    for (const [month, expected] of [
      [NOV, 40],
      ['2026-12-01', 120],
    ] as const) {
      expect((await projectSpend(input.projectId, month)).spent_nano_usd).toBe(expected);
      expect((await platformSpend(month)).spent_nano_usd).toBe(expected);
    }
  });
});

describe('scan start reserve', () => {
  test('two scans near the platform cap: both reserve, only one fits (edge #51)', async () => {
    const a = await project('spend-a');
    const b = await project('spend-b');
    await scan(a.id, a.deploymentId, 'ss_a');
    await scan(b.id, b.deploymentId, 'ss_b');
    await env.db.insert(securityPlatformSpend).values({ month: NOV, spent_nano_usd: 8 * USD });
    const caps = { projectNano: null, platformNano: 10 * USD };
    const results = await Promise.all([
      reserveSecurityScanBudget(env.db, {
        scanId: 'ss_a',
        attempt: 1,
        projectId: a.id,
        reserveNano: 1.5 * USD,
        caps,
        now: NOW,
      }),
      reserveSecurityScanBudget(env.db, {
        scanId: 'ss_b',
        attempt: 1,
        projectId: b.id,
        reserveNano: 1.5 * USD,
        caps,
        now: NOW,
      }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toEqual({
      ok: false,
      cap: 'platform',
      capNano: 10 * USD,
      spentNano: 8 * USD,
    });
    expect((await platformSpend()).reserved_nano_usd).toBe(1.5 * USD);
    const reserved = [await scanRow('ss_a'), await scanRow('ss_b')].map(
      (row) => row.reserved_nano_usd,
    );
    expect(reserved.sort((a, b) => a - b)).toEqual([0, 1.5 * USD]);
    // The refused scan left no trace on its project row either.
    const loser = results[0].ok ? b : a;
    expect((await projectSpend(loser.id))?.reserved_nano_usd ?? 0).toBe(0);
    expect((await projectSpend(loser.id))?.scans ?? 0).toBe(0);
  });

  test('a project cap counts spent and other running reserves', async () => {
    const p = await project('spend-project');
    await scan(p.id, p.deploymentId, 'ss_1');
    await env.db.insert(securityProjectSpend).values({
      project_id: p.id,
      month: NOV,
      spent_nano_usd: 2 * USD,
      reserved_nano_usd: 1 * USD,
    });
    const caps = { projectNano: 4 * USD, platformNano: null };
    await expect(
      reserveSecurityScanBudget(env.db, {
        scanId: 'ss_1',
        attempt: 1,
        projectId: p.id,
        reserveNano: 1.5 * USD,
        caps,
        now: NOW,
      }),
    ).resolves.toEqual({ ok: false, cap: 'project', capNano: 4 * USD, spentNano: 2 * USD });
    await expect(
      reserveSecurityScanBudget(env.db, {
        scanId: 'ss_1',
        attempt: 1,
        projectId: p.id,
        reserveNano: 1 * USD,
        caps,
        now: NOW,
      }),
    ).resolves.toEqual({ ok: true, month: NOV, reserveNano: 1 * USD });
    expect(await projectSpend(p.id)).toMatchObject({ reserved_nano_usd: 2 * USD, scans: 1 });
  });
});

describe('model proxy on real SQL', () => {
  function deps(overrides: Partial<SecurityModelProxyDeps>): SecurityModelProxyDeps {
    return {
      now: () => NOW,
      sleep: async () => {},
      loadScan: (scanId) => loadSecurityModelScan(env.db, scanId),
      readPolicy: () => readSecurityPolicyLenient(env.db),
      admit: async () => ({ ok: true, sessionCalls: null }),
      recordFailure: async () => {},
      lastFailure: async () => null,
      rateLimited: async () => {},
      hold: (input) => holdSecurityModelCall(env.db, input),
      settle: (input) => settleSecurityModelCall(env.db, input),
      scanTag: async (scanId) => `${scanId}.tag`,
      gatewayId: 'void',
      accountId: 'acct',
      apiToken: 'token',
      ai: undefined,
      fetch: async () => Response.json({}),
      ...overrides,
    };
  }

  const savePolicy = (changes: Partial<SecurityPolicy>) => saveSecurityPolicy(env, changes);

  function chat(model: string = CF, content = 'scan', stream?: boolean): Request {
    return new Request('http://model.void.internal/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model, messages: [{ role: 'user', content }], stream }),
    });
  }

  async function opusCall(tokensIn: number) {
    const { owner, project: app, deployment } = await liveProject(env, `opus-${tokensIn}`);
    const scanId = `ss_opus_${tokensIn}`;
    const { limits } = await savePolicy({ entitlement: passingEntitlement() });
    await env.db.insert(projectSecuritySettings).values({
      project_id: app.id,
      provider_notice_version: SECURITY_PROVIDER_NOTICE_VERSION,
      provider_notice_at: new Date(NOW).toISOString(),
      provider_notice_by_user_id: owner.id,
    });
    const reserveNano = securityScanReserveNano(OPUS, limits)!;
    await scan(app.id, deployment.id, scanId, {
      engine: 'agent_sdk',
      model_used: OPUS,
      tokens_in: tokensIn,
      metered_nano_usd: securityModelCostNanoUsd(OPUS, (tokensIn * 5) / 4, 0)!,
      reserved_nano_usd: reserveNano,
    });

    const fetch = vi.fn<SecurityModelProxyDeps['fetch']>(async () =>
      Response.json({ content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
    );
    const hold = vi.fn<SecurityModelProxyDeps['hold']>((input) =>
      holdSecurityModelCall(env.db, input),
    );
    const recordFailure = vi.fn<SecurityModelProxyDeps['recordFailure']>(async () => {});
    const request = new Request('http://model.void.internal/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        model: OPUS,
        messages: [{ role: 'user', content: 'x'.repeat(1_600_000) }],
        max_tokens: 128_000,
      }),
    });
    const response = await handleSecurityModelRequest(
      deps({ fetch, hold, recordFailure }),
      scanId,
      1,
      request,
    );
    await response.text();
    const held = hold.mock.calls[0]?.[0];
    const forwarded = fetch.mock.calls[0]?.[1]?.body;
    return {
      status: response.status,
      reason: recordFailure.mock.calls[0]?.[2].reason ?? null,
      stop: response.headers.get(SECURITY_STOP_HEADER),
      holds: hold.mock.calls.length,
      providerCalls: fetch.mock.calls.length,
      forwardedBytes:
        typeof forwarded === 'string' ? new TextEncoder().encode(forwarded).length : null,
      reserveNano,
      estimateNano: held?.estimateNano ?? null,
      worstNano: held?.worstNano ?? null,
    };
  }

  test('allows a fresh Opus scan to send a 1.6 MB call with default limits', async () => {
    expect(await opusCall(0)).toMatchObject({
      status: 200,
      reason: null,
      stop: null,
      holds: 1,
      providerCalls: 1,
      forwardedBytes: 1_600_089,
      reserveNano: 8_400_000_000,
      estimateNano: 5_600_180_000,
      worstNano: 15_200_712_000,
    });
  });

  test('allows an Opus call that exactly fits the default limit, and refuses one over it', async () => {
    // The call's 640,036 estimated input tokens bring the first total to exactly 1.2M.
    expect(await opusCall(559_964)).toMatchObject({ status: 200, holds: 1, providerCalls: 1 });
    expect(await opusCall(559_968)).toMatchObject({
      status: 429,
      reason: 'spend',
      stop: 'tokens',
      holds: 0,
      providerCalls: 0,
    });
  });

  test('meters tokens × list price, and a project cap stops the next call that could cross it', async () => {
    const p = await project('spend-meter');
    await scan(p.id, p.deploymentId, 'ss_1', { reserved_nano_usd: 2 * USD });
    await savePolicy({});
    const run = vi.fn(async () => ({
      response: 'ok',
      usage: { prompt_tokens: 12_345, completion_tokens: 678 },
    }));
    const proxy = deps({ ai: { run } as unknown as Ai });
    expect((await handleSecurityModelRequest(proxy, 'ss_1', 1, chat())).status).toBe(200);
    const expected = securityModelCostNanoUsd(CF, 12_345, 678)!;
    expect(await scanRow('ss_1')).toMatchObject({ model_calls: 1, metered_nano_usd: expected });
    expect((await projectSpend(p.id)).spent_nano_usd).toBe(expected);
    expect((await platformSpend()).spent_nano_usd).toBe(expected);

    // $0.9999 spent of a $1.00 cap: the next call's worst case does not fit.
    await env.db
      .insert(projectSecuritySettings)
      .values({ project_id: p.id, monthly_cap_cents: 100 });
    await env.db
      .update(securityProjectSpend)
      .set({ spent_nano_usd: 999_900_000 })
      .where(eq(securityProjectSpend.project_id, p.id));
    const stopped = await handleSecurityModelRequest(proxy, 'ss_1', 1, chat());
    expect(stopped.status).toBe(429);
    expect(stopped.headers.get(SECURITY_STOP_HEADER)).toBe('budget');
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('asks Engine B to wrap up when the spend limit or the wall clock fits about one more call', async () => {
    const p = await project('spend-wrap-up');
    await scan(p.id, p.deploymentId, 'ss_1', { reserved_nano_usd: 2 * USD });
    await savePolicy({});
    let estimate = 0;
    const proxy = deps({
      ai: {
        run: async () => ({ response: 'ok', usage: { prompt_tokens: 100, completion_tokens: 10 } }),
      } as unknown as Ai,
      hold: (input) => {
        estimate = input.estimateNano;
        return holdSecurityModelCall(env.db, input);
      },
    });
    const wrapUp = async (scanId: string) => {
      const response = await handleSecurityModelRequest(proxy, scanId, 1, chat());
      expect(response.status).toBe(200);
      return response.headers.get(SECURITY_WRAP_UP_HEADER);
    };
    expect(await wrapUp('ss_1')).toBeNull();
    // The next call still fits, the one after it may not.
    const { metered_nano_usd: metered } = await scanRow('ss_1');
    await env.db
      .update(securityScans)
      .set({ reserved_nano_usd: metered + 2 * estimate })
      .where(eq(securityScans.id, 'ss_1'));
    expect(await wrapUp('ss_1')).toBe('spend');
    // Claimed 10:00 with a lease to 13:00 (2 x 1 h 27.5 min + 5 min): its wall clock ended 11:27:30.
    const q = await project('spend-wrap-up-time');
    await scan(q.id, q.deploymentId, 'ss_2', {
      reserved_nano_usd: 2 * USD,
      started_at: '2026-11-18T10:00:00.000Z',
    });
    expect(await wrapUp('ss_2')).toBe('time');
  });

  test.each([
    { case: 'a paid answer lacks usage', rejectSettlement: false },
    { case: 'settlement fails', rejectSettlement: true },
  ])('keeps each hold when $case', async ({ rejectSettlement }) => {
    const p = await project('spend-unsettled');
    await scan(p.id, p.deploymentId, 'ss_1', { reserved_nano_usd: 2 * USD });
    await savePolicy({});
    let estimate = 0;
    let worst = 0;
    const proxy = deps({
      hold: (input) => {
        estimate = input.estimateNano;
        worst = input.worstNano;
        return holdSecurityModelCall(env.db, input);
      },
      ai: {
        run: async () => {
          expect(estimate).toBeLessThan(worst);
          expect((await scanRow('ss_1')).metered_nano_usd).toBe(estimate);
          expect((await projectSpend(p.id)).spent_nano_usd).toBe(worst);
          return {
            response: 'ok',
            usage: rejectSettlement ? { prompt_tokens: 1, completion_tokens: 1 } : undefined,
          };
        },
      } as unknown as Ai,
      settle: (input) =>
        rejectSettlement
          ? Promise.reject(new Error('fixture settlement failed'))
          : settleSecurityModelCall(env.db, input),
    });
    expect((await handleSecurityModelRequest(proxy, 'ss_1', 1, chat())).status).toBe(200);
    const row = await scanRow('ss_1');
    expect(row.metered_nano_usd).toBe(estimate);
    expect(row.tokens_in).toBe(rejectSettlement ? 0 : 66);
    expect(row.tokens_out).toBe(rejectSettlement ? 0 : 16_384);
    expect((await projectSpend(p.id)).spent_nano_usd).toBe(worst);
    expect((await platformSpend()).spent_nano_usd).toBe(worst);
  });

  test('the 1.6 MB retry fits the original reserve while the first call is outstanding', async () => {
    const p = await project('spend-retry');
    await savePolicy({ defaultModel: DEEPSEEK });
    const policy = await readSecurityPolicyLenient(env.db);
    const reserve = securityScanReserveNano(DEEPSEEK, policy.limits)!;
    await scan(p.id, p.deploymentId, 'ss_1', { reserved_nano_usd: reserve, model_used: DEEPSEEK });
    const request = () => chat(DEEPSEEK, 'x'.repeat(1_600_000));
    let markEntered!: () => void;
    let finishFirstCall!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      finishFirstCall = resolve;
    });
    const run = vi.fn(async () => {
      if (run.mock.calls.length === 1) {
        markEntered();
        await release;
      }
      return { response: 'ok', usage: { prompt_tokens: 1, completion_tokens: 1 } };
    });
    const proxy = deps({ ai: { run } as unknown as Ai });
    const initial = handleSecurityModelRequest(proxy, 'ss_1', 1, request());
    try {
      await entered;
      expect((await scanRow('ss_1')).metered_nano_usd).toBeLessThan(reserve / 2);
      expect((await platformSpend()).spent_nano_usd).toBeGreaterThan(reserve / 2);
      await savePolicy({ defaultModel: DEEPSEEK, limits: { ...policy.limits, maxScanUsd: 0.01 } });
      expect((await handleSecurityModelRequest(proxy, 'ss_1', 1, request())).status).toBe(200);
      expect((await scanRow('ss_1')).reserved_nano_usd).toBe(reserve);
    } finally {
      finishFirstCall();
      await initial;
    }
    const actual = securityModelCostNanoUsd(DEEPSEEK, 1, 1)! * 2;
    expect(await scanRow('ss_1')).toMatchObject({ metered_nano_usd: actual, model_calls: 2 });
    expect((await platformSpend()).spent_nano_usd).toBe(actual);
  });

  test.each(['connection reset', 'stream cancellation'])(
    'fits a retry after %s with a saved 2M token limit',
    async (failure) => {
      const p = await project('spend-retry-settled');
      const policy = await savePolicy({
        defaultModel: DEEPSEEK,
        limits: { ...defaultSecurityPolicy().limits, maxInputTokens: 2_000_000 },
      });
      const reserve = securityScanReserveNano(DEEPSEEK, policy.limits)!;
      await scan(p.id, p.deploymentId, 'ss_1', {
        reserved_nano_usd: reserve,
        model_used: DEEPSEEK,
      });
      const stream = failure === 'stream cancellation';
      const run = vi.fn<() => Promise<unknown>>(async () => ({
        response: 'ok',
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
      if (stream) {
        run.mockResolvedValueOnce(new ReadableStream<Uint8Array>());
      } else {
        run.mockRejectedValueOnce(new Error('connection reset by peer'));
      }
      const hold = vi.fn<SecurityModelProxyDeps['hold']>((input) =>
        holdSecurityModelCall(env.db, input),
      );
      const proxy = deps({ ai: { run } as unknown as Ai, hold });
      const request = () => chat(DEEPSEEK, 'x'.repeat(1_600_000), stream);
      const first = await handleSecurityModelRequest(proxy, 'ss_1', 1, request());
      expect(first.status).toBe(stream ? 200 : 502);
      if (stream) {
        await first.body!.cancel();
      }
      const [firstHold] = hold.mock.calls[0];
      const afterLoss = await scanRow('ss_1');
      expect((await handleSecurityModelRequest(proxy, 'ss_1', 1, request())).status).toBe(200);
      expect(run).toHaveBeenCalledTimes(2);
      expect(afterLoss.metered_nano_usd).toBe(firstHold.estimateNano);
      expect(afterLoss.tokens_in).toBeGreaterThan(1_600_000);
      const monthly = firstHold.worstNano + securityModelCostNanoUsd(DEEPSEEK, 1, 1)!;
      expect((await projectSpend(p.id)).spent_nano_usd).toBe(monthly);
      expect((await platformSpend()).spent_nano_usd).toBe(monthly);
    },
  );

  test.each([
    { name: 'cached default', policySource: 'default', cached: true, refusal: null },
    { name: 'uncached default', policySource: 'default', cached: false, refusal: 'spend' },
    { name: 'saved limit', policySource: 'saved', cached: true, refusal: 'tokens' },
    { name: 'raised limit', policySource: 'raised', cached: true, refusal: null },
  ])(
    'applies token and spend limits to the next #966 call ($name)',
    async ({ policySource, cached, refusal }) => {
      const p = await project('replay-next-call');
      const saved = await savePolicy({
        defaultModel: DEEPSEEK,
        ...(policySource !== 'default'
          ? { limits: { ...defaultSecurityPolicy().limits, maxInputTokens: 2_000_000 } }
          : {}),
      });
      if (policySource === 'raised') {
        await changeSecurityPolicy(
          env.db,
          {
            limits: { maxInputTokens: 10_000_000, maxScanUsd: null },
            expectedRevision: saved.revision,
          },
          { env, userId: 'fixture', preview: false },
        );
      }
      const policy = await readSecurityPolicyLenient(env.db);
      const inputTokens = cached ? 2_034_125 : 1_400_000;
      const metered = cached ? 57_100_000 : securityModelCostNanoUsd(DEEPSEEK, inputTokens, 1200)!;
      const reserve = securityScanReserveNano(DEEPSEEK, policy.limits)!;
      expect(metered).toBeLessThan(reserve);
      await scan(p.id, p.deploymentId, 'ss_966', {
        model_used: DEEPSEEK,
        model_calls: 32,
        started_at: new Date(NOW).toISOString(),
        tokens_in: inputTokens,
        tokens_out: 1200,
        metered_nano_usd: metered,
      });
      await reserveSecurityScanBudget(env.db, {
        scanId: 'ss_966',
        attempt: 1,
        projectId: p.id,
        reserveNano: reserve,
        caps: { platformNano: null, projectNano: null },
        now: NOW,
      });
      const run = vi.fn(async () => ({
        response: 'ok',
        usage: {
          prompt_tokens: 250_000,
          prompt_tokens_details: { cached_tokens: cached ? 235_000 : 0 },
          completion_tokens: 200,
        },
      }));
      const recordFailure = vi
        .fn<SecurityModelProxyDeps['recordFailure']>()
        .mockResolvedValue(undefined);
      const proxy = deps({ ai: { run } as unknown as Ai, recordFailure });
      const response = await handleSecurityModelRequest(
        proxy,
        'ss_966',
        1,
        chat(DEEPSEEK, 'x'.repeat(1_600_000)),
      );
      expect(response.status).toBe(refusal ? 429 : 200);
      expect(response.headers.get(SECURITY_STOP_HEADER)).toBe(refusal ? 'tokens' : null);
      expect(recordFailure.mock.lastCall?.[2].reason ?? null).toBe(refusal);
      expect(run).toHaveBeenCalledTimes(refusal ? 0 : 1);
      expect(await scanRow('ss_966')).toMatchObject({
        model_calls: refusal ? 32 : 33,
        tokens_in: refusal ? inputTokens : 2_284_125,
        metered_nano_usd: refusal ? metered : 63_250_000,
        reserved_nano_usd: 504_000_000,
      });
    },
  );
});
