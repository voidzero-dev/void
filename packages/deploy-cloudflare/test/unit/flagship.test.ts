import { expect, it, vi } from 'vite-plus/test';
import { setFlagshipBoolean } from '../../src/flagship.ts';

const flag = {
  key: 'probe',
  type: 'boolean',
  default_variation: 'off',
  variations: { canary: true, off: false },
  enabled: false,
  rules: [{ priority: 1, conditions: [], serve_variation: 'off' }],
  description: 'Probe targeting rule',
  metadata: { example: true },
  updated_at: '2026-12-01T00:00:00Z',
};

function providerError(status: number) {
  return Object.assign(new Error(`Provider ${status}`), { status });
}

it('Flagship leaves a matching Boolean default and its targeting rules alone', async () => {
  const request = vi.fn().mockResolvedValue(flag);
  await setFlagshipBoolean(request, 'probe', false);
  expect(request.mock.calls).toEqual([['/flags/probe']]);
});

it('Flagship rereads after a concurrent create and replaces the flag with a new default', async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(providerError(404))
    .mockRejectedValueOnce(providerError(409))
    .mockResolvedValueOnce(flag)
    .mockResolvedValueOnce({ ...flag, default_variation: 'canary' });
  await setFlagshipBoolean(request, 'probe', true);
  expect(request.mock.calls).toEqual([
    ['/flags/probe'],
    ['/flags', { method: 'POST', body: expect.any(String) }],
    ['/flags/probe'],
    ['/flags/probe', { method: 'PUT', body: expect.any(String) }],
  ]);
  expect(JSON.parse(String(request.mock.calls[3]?.[1]?.body))).toEqual({
    key: 'probe',
    enabled: false,
    rules: [{ priority: 1, conditions: [], serve_variation: 'off' }],
    variations: { canary: true, off: false },
    default_variation: 'canary',
    description: 'Probe targeting rule',
    metadata: { example: true },
  });
});

it('Flagship rejects an incompatible flag before any write', async () => {
  const request = vi.fn().mockResolvedValue({ ...flag, type: 'string' });
  await expect(setFlagshipBoolean(request, 'probe', true)).rejects.toThrow('Boolean default');
  expect(request).toHaveBeenCalledOnce();
});

it('Flagship fails from the update response even when a reread would return the desired value', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(flag)
    .mockResolvedValueOnce(flag)
    .mockResolvedValue({ ...flag, default_variation: 'canary' });
  await expect(setFlagshipBoolean(request, 'probe', true)).rejects.toThrow('different default');
  expect(request).toHaveBeenCalledTimes(2);
});

it('Flagship preserves provider denial before attempting a create', async () => {
  const denied = providerError(403);
  const request = vi.fn().mockRejectedValue(denied);
  await expect(setFlagshipBoolean(request, 'probe', false)).rejects.toBe(denied);
  expect(request).toHaveBeenCalledOnce();
});
