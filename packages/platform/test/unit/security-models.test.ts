import { expect, it } from 'vite-plus/test';
import {
  currentSecurityModelId,
  DEFAULT_SECURITY_MODEL,
  isRenamedSecurityModelId,
  securityModelSavedIds,
  securityEstimateInputTokens,
  securityModelCostNanoUsd,
  securityModelCostUsd,
  securityScanReserveUsd,
} from '../../src/security-models.ts';

// I7: a scan reserves its estimated cost. Calls add up in whole nano-dollars.
it('estimates the scan reserve and prices calls without drift', () => {
  expect(securityScanReserveUsd('@cf/zai-org/glm-5.3')).toBe(2.208);
  // 1.5M input tokens (1.25× for cache writes) at $2 and 120k output at $10.
  expect(securityScanReserveUsd('anthropic/claude-sonnet-5.5')).toBe(4.2);
  const limits = { maxInputTokens: 100_000, maxOutputTokens: 10_000 };
  expect(securityScanReserveUsd('anthropic/claude-opus-5.5', limits)).toBe(0.7);
  expect(securityEstimateInputTokens('anthropic/claude-opus-5.5', 25)).toBe(32);
  expect(() => securityEstimateInputTokens('anthropic/claude-opus-5.5', 0.5)).toThrow();
  let total = 0;
  for (let call = 0; call < 1000; call += 1) {
    total += securityModelCostNanoUsd('@cf/zai-org/glm-5.3', 1234, 56)!;
  }
  expect(total).toBe(1000 * (1234 * 1400 + 56 * 4400));
  // Cached input at the cached rate; a model with no cached price pays the plain price.
  expect(securityModelCostNanoUsd('@cf/zai-org/glm-5.3', 100, 0, 60)).toBe(40 * 1400 + 60 * 260);
  expect(securityModelCostNanoUsd('openai/gpt-6.2-sol', 100, 0, 60)).toBe(40 * 2000 + 60 * 100);
  expect(securityModelCostNanoUsd('anthropic/claude-opus-5.5', 100, 0, 60)).toBe(100 * 4000);
  expect(securityModelCostUsd('anthropic/claude-sonnet-5.5', 10, 10)).toBe(0.00012);
  expect(() => securityModelCostNanoUsd('@cf/zai-org/glm-5.3', -1, 0)).toThrow('inputTokens');
});

it('reads a renamed model ID as the model that replaced it', () => {
  expect(currentSecurityModelId('openai/gpt-6.1-sol')).toBe('openai/gpt-6.2-sol');
  expect(currentSecurityModelId('openai/gpt-6.1-terra')).toBe('openai/gpt-6.1-terra');
  expect(currentSecurityModelId('openai/gpt-5-retired')).toBeNull();
  expect(currentSecurityModelId('toString')).toBeNull();
  expect(currentSecurityModelId(42)).toBeNull();
  expect(isRenamedSecurityModelId('openai/gpt-6.1-sol')).toBe(true);
  expect(isRenamedSecurityModelId('openai/gpt-6.2-sol')).toBe(false);
  expect(securityModelSavedIds('openai/gpt-6.2-sol')).toEqual([
    'openai/gpt-6.2-sol',
    'openai/gpt-6.1-sol',
  ]);
  expect(securityModelSavedIds('openai/gpt-6.1-terra')).toEqual(['openai/gpt-6.1-terra']);
  expect(currentSecurityModelId('@cf/deepseek-ai/deepseek-v4.1-flash-1017')).toBe(
    '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  );
  expect(securityModelSavedIds('@cf/deepseek-ai/deepseek-v4.1-flash-1214')).toEqual([
    '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
    '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
  ]);
  expect(DEFAULT_SECURITY_MODEL).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1214');
});
