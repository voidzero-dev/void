import { defaultSecurityBudgets, defaultSecurityPolicy } from '@void/platform/security-policy';
import type { SecurityPolicyBudgets } from '@void/platform/security-policy';
import { expect, it } from 'vite-plus/test';
import {
  securityEffectiveProjectCapCents,
  securityProjectCeiling,
  securityScanReserveNano,
  securitySpendCaps,
} from '../../src/security/budget.ts';
import {
  admitModelCall,
  readModelCallFailure,
  recordModelCallFailure,
  SECURITY_CF_CALLS_PER_MINUTE,
  SECURITY_SESSION_CALL_LIMIT,
} from '../../src/security/call-ledger.ts';
import type { ModelCallFailureReason } from '../../src/security/call-ledger.ts';
import { memoryDurableStorage } from '../helpers/memory-storage.ts';

function budgets(overrides: Partial<SecurityPolicyBudgets> = {}): SecurityPolicyBudgets {
  return { ...defaultSecurityBudgets(), ...overrides };
}

const none = { monthlyCapCents: null, capCeilingCents: null, planCap: 'inherit' } as const;
const capsOn = budgets({ projectCapsOn: true });

// I7: the ceiling is the project limit, then the plan cap, then the default; the own cap only lowers it.
it.each([
  ['caps off, nothing set', budgets(), none, null, null],
  ['caps on, own cap lower', capsOn, { ...none, monthlyCapCents: 4000 }, 'default', 4000],
  ['plan cap with project caps off', budgets(), { ...none, planCap: 5000 }, 'plan', 5000],
  ['plan with no cap', capsOn, { ...none, planCap: 'none' as const }, null, null],
  [
    'project limit wins over the plan cap',
    capsOn,
    { ...none, planCap: 5000, capCeilingCents: 20_000 },
    'project',
    20_000,
  ],
  ['a $0 plan cap = no scans', budgets(), { ...none, planCap: 0 }, 'plan', 0],
])('caps: %s', (_label, policy, settings, source, effective) => {
  expect(securityProjectCeiling(settings, policy)?.source ?? null).toBe(source);
  expect(securityEffectiveProjectCapCents(settings, policy)).toBe(effective);
  expect(securitySpendCaps(settings, policy).projectNano).toBe(
    effective === null ? null : effective * 10_000_000,
  );
});

it('computes the automatic and explicit scan reserves', () => {
  const { limits } = defaultSecurityPolicy();
  const deepseek = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
  for (const [maxInputTokens, expected] of [
    [600_000, 324_000_000],
    [1_200_000, 504_000_000],
    [2_000_000, 504_000_000],
  ]) {
    expect(securityScanReserveNano(deepseek, { ...limits, maxInputTokens })).toBe(expected);
  }
  expect(securityScanReserveNano(deepseek, limits)).toBe(504_000_000);
  expect(securityScanReserveNano('@cf/zai-org/glm-5.3', limits)).toBe(2_208_000_000);
  expect(securityScanReserveNano('anthropic/claude-opus-5.5', limits)).toBe(8_400_000_000);
  expect(securityScanReserveNano('@cf/zai-org/glm-5.3', { ...limits, maxScanUsd: 2.58 })).toBe(
    2_580_000_000,
  );
  expect(securityScanReserveNano('anthropic/claude-sonnet-5.5', limits)).toBe(4_200_000_000);
});

it('stops the 41st call of a session and rate-limits @cf calls per model', async () => {
  const { storage } = memoryDurableStorage();
  const base = { scanId: 'ss_1', attempt: 1, rateModel: null, now: 0, session: 2 } as const;
  for (let index = 1; index <= SECURITY_SESSION_CALL_LIMIT; index++) {
    await expect(admitModelCall(storage, base)).resolves.toEqual({ ok: true, sessionCalls: index });
  }
  await expect(admitModelCall(storage, base)).resolves.toEqual({
    ok: false,
    reason: 'session_calls',
  });
  await expect(admitModelCall(storage, { ...base, attempt: 2 })).resolves.toMatchObject({
    sessionCalls: 1,
  });

  const cf = { ...base, session: 1, rateModel: '@cf/zai-org/glm-5.3' };
  for (let index = 0; index < SECURITY_CF_CALLS_PER_MINUTE; index++) {
    await expect(admitModelCall(storage, cf)).resolves.toMatchObject({ ok: true });
  }
  await expect(admitModelCall(storage, cf)).resolves.toEqual({
    ok: false,
    reason: 'rate',
    waitMs: 6000,
  });
  await expect(admitModelCall(storage, { ...cf, now: 6000 })).resolves.toMatchObject({ ok: true });
});

it.each([
  [['spend', 'upstream'], 'spend', 1],
  [['tokens', 'rate_wait'], 'tokens', 1],
  [['upstream', 'spend'], 'spend', 2],
  [['spend', 'spend'], 'spend', 2],
  [['spend', 'session_calls'], 'session_calls', 2],
  [['upstream', 'refused'], 'refused', 2],
  // A monthly cap or credits can free up, so a later failure replaces those stops.
  [['budget', 'upstream'], 'upstream', 2],
  [['credits', 'rate_wait'], 'rate_wait', 2],
  // A newer stop of any kind still replaces a limit stop.
  [['spend', 'credits'], 'credits', 2],
  [['tokens', 'budget'], 'budget', 2],
] as const)('the ledger keeps a stop over later failures: %j', async (reasons, reason, at) => {
  const { storage } = memoryDurableStorage();
  for (const [index, failure] of (reasons as ReadonlyArray<ModelCallFailureReason>).entries()) {
    await recordModelCallFailure(storage, 'ss_1', 1, {
      reason: failure,
      httpStatus: 429,
      at: index + 1,
    });
  }
  expect(await readModelCallFailure(storage, 'ss_1', 1)).toMatchObject({ reason, at });
});
