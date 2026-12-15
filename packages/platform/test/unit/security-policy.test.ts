import { describe, expect, it } from 'vite-plus/test';
import {
  defaultSecurityPolicy,
  isSecurityEntitlementFresh,
  parseSecurityLimitsPatch,
  parseSecurityPolicy,
  readSecurityPolicy,
  SECURITY_ENTITLEMENT_MAX_AGE_MS,
  SECURITY_LIMIT_KEYS,
  SECURITY_LIMIT_RANGES,
} from '../../src/security-policy.ts';
import type { SecurityPolicy, SecurityPolicyLimits } from '../../src/security-policy.ts';

const CHECKED_AT = '2026-11-18T03:00:00.000Z';
const CF_DEFAULT = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';

// oxlint-disable-next-line quality/no-unknown-returns -- The test feeds the parser untrusted stored JSON.
function stored(overrides: Partial<Record<keyof SecurityPolicy, unknown>> = {}): unknown {
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- Exercise the JSON representation read by the parser, which drops undefined keys.
  return JSON.parse(JSON.stringify({ ...defaultSecurityPolicy(), ...overrides }));
}

describe('security policy', () => {
  it('starts Off, with no gate, no budgets on and the @cf default', () => {
    const policy = defaultSecurityPolicy();
    expect(policy).toMatchObject({
      mode: 'disabled',
      defaultModel: CF_DEFAULT,
      thirdPartyNotice: null,
      publicGate: false,
      budgets: { platformCapOn: false, projectCapsOn: false },
    });
    expect(parseSecurityPolicy(stored())).toEqual(policy);
    expect(policy.limits).toMatchObject({
      timeoutMinutes: 60,
      maxInputTokens: 10_000_000,
      modelCallsPerScan: 500,
      maxScanUsd: null,
    });
  });

  it('keeps a saved 80-call limit until an admin raises it', () => {
    const row = stored({ limits: { ...defaultSecurityPolicy().limits, modelCallsPerScan: 80 } });
    expect(readSecurityPolicy(row).limits.modelCallsPerScan).toBe(80);
    expect(parseSecurityLimitsPatch({ modelCallsPerScan: 500 })).toEqual({
      modelCallsPerScan: 500,
    });
    expect(() => parseSecurityLimitsPatch({ modelCallsPerScan: 501 })).toThrow('modelCallsPerScan');
  });

  it.each([1_200_000, 2_000_000])('keeps a saved %s input-token limit', (maxInputTokens) => {
    const row = stored({
      limits: { ...defaultSecurityPolicy().limits, maxInputTokens, maxScanUsd: undefined },
    });
    expect(readSecurityPolicy(row).limits).toMatchObject({ maxInputTokens, maxScanUsd: null });
    expect(parseSecurityPolicy(row).limits).toMatchObject({ maxInputTokens, maxScanUsd: null });
  });

  it.each([null, 0.01, 2.58, 12])('accepts %s as the spend limit in all readers', (maxScanUsd) => {
    const row = stored({ limits: { ...defaultSecurityPolicy().limits, maxScanUsd } });
    expect(readSecurityPolicy(row).limits.maxScanUsd).toBe(maxScanUsd);
    expect(parseSecurityPolicy(row).limits.maxScanUsd).toBe(maxScanUsd);
    expect(parseSecurityLimitsPatch({ maxScanUsd })).toEqual({ maxScanUsd });
  });

  it.each([
    [0, 0.01],
    [12.01, 12],
    [1.236, 1.24],
  ])('normalizes a stored spend limit of %s to %s', (maxScanUsd, expected) => {
    const row = stored({ limits: { ...defaultSecurityPolicy().limits, maxScanUsd } });
    expect(readSecurityPolicy(row).limits.maxScanUsd).toBe(expected);
    expect(() => parseSecurityPolicy(row)).toThrow('maxScanUsd');
    expect(() => parseSecurityLimitsPatch({ maxScanUsd })).toThrow('maxScanUsd');
  });

  it('keeps every exported limit key paired with its range', () => {
    expect(SECURITY_LIMIT_KEYS).toEqual(Object.keys(SECURITY_LIMIT_RANGES));
    for (const key of SECURITY_LIMIT_KEYS) {
      expect(SECURITY_LIMIT_RANGES[key].max).toBeGreaterThan(SECURITY_LIMIT_RANGES[key].min);
    }
    // Limits written without the spend limit still type-check and read as automatic.
    const { maxScanUsd: _, ...whole } = defaultSecurityPolicy().limits;
    const limits: SecurityPolicyLimits = whole;
    expect(readSecurityPolicy(stored({ limits })).limits.maxScanUsd).toBeNull();
  });

  it('rejects a stored or requested spend limit of the wrong type', () => {
    const maxScanUsd = '1.00';
    const row = stored({ limits: { ...defaultSecurityPolicy().limits, maxScanUsd } });
    expect(() => readSecurityPolicy(row)).toThrow('maxScanUsd');
    expect(() => parseSecurityPolicy(row)).toThrow('maxScanUsd');
    expect(() => parseSecurityLimitsPatch({ maxScanUsd })).toThrow('maxScanUsd');
  });

  it('repairs a row another release wrote, which the write path refuses', () => {
    const retired = stored({
      mode: 'public',
      defaultModel: 'openai/gpt-5-retired',
      blockedModels: ['openai/gpt-5-retired', '@cf/zai-org/glm-5.3'],
    });
    expect(() => parseSecurityPolicy(retired)).toThrow('defaultModel must be one of');
    expect(readSecurityPolicy(retired)).toMatchObject({
      mode: 'public',
      defaultModel: CF_DEFAULT,
      blockedModels: ['@cf/zai-org/glm-5.3'],
    });
    // A renamed model keeps its block and stays the default under its new ID.
    const renamed = stored({
      defaultModel: 'openai/gpt-6.1-sol',
      blockedModels: ['openai/gpt-6.1-sol'],
    });
    expect(readSecurityPolicy(renamed)).toMatchObject({
      defaultModel: CF_DEFAULT,
      blockedModels: ['openai/gpt-6.2-sol'],
    });
    const notice = { acceptedByUserId: 'u1', acceptedAt: CHECKED_AT, version: 1 };
    const renamedDefault = stored({ defaultModel: 'openai/gpt-6.1-sol', thirdPartyNotice: notice });
    expect(readSecurityPolicy(renamedDefault).defaultModel).toBe('openai/gpt-6.2-sol');
    // I8: a third-party default needs the accepted provider notice.
    const noNotice = stored({ defaultModel: 'openai/gpt-6.1-terra' });
    expect(() => parseSecurityPolicy(noNotice)).toThrow('needs the accepted provider notice');
    expect(readSecurityPolicy(noNotice).defaultModel).toBe(CF_DEFAULT);
    const tooMany = stored({ limits: { ...defaultSecurityPolicy().limits, concurrency: 50 } });
    expect(() => parseSecurityPolicy(tooMany)).toThrow();
    expect(readSecurityPolicy(tooMany).limits.concurrency).toBe(
      SECURITY_LIMIT_RANGES.concurrency.max,
    );
  });

  it('counts only a passing probe, for 24 hours', () => {
    const now = Date.parse(CHECKED_AT);
    const entitlement = {
      checkedAt: CHECKED_AT,
      ok: true,
      missing: [],
      hosts: { openai: true, anthropic: false },
    };
    expect(isSecurityEntitlementFresh(entitlement, now)).toBe(true);
    expect(isSecurityEntitlementFresh(entitlement, now + SECURITY_ENTITLEMENT_MAX_AGE_MS)).toBe(
      false,
    );
    expect(isSecurityEntitlementFresh({ ...entitlement, ok: false }, now)).toBe(false);
    expect(isSecurityEntitlementFresh(null, now)).toBe(false);
  });
});
