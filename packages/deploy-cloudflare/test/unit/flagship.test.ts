import { expect, it, vi } from 'vite-plus/test';
import { setFlagshipBoolean, setFlagshipValue } from '../../src/flagship.ts';

const flag = {
  key: 'probe',
  type: 'boolean',
  default_variation: 'off',
  variations: { canary: true, off: false },
};

function providerError(status: number) {
  return Object.assign(new Error(`Provider ${status}`), { status });
}

it('Flagship skips the write when the default already matches', async () => {
  const request = vi.fn().mockResolvedValue(flag);
  await setFlagshipBoolean(request, 'probe', false);
  expect(request.mock.calls).toEqual([['/flags/probe']]);
});

it('Flagship creates a missing Boolean flag with the requested default', async () => {
  const request = vi.fn().mockRejectedValueOnce(providerError(404)).mockResolvedValueOnce(flag);
  await setFlagshipBoolean(request, 'probe', false);
  expect(request.mock.calls).toEqual([
    ['/flags/probe'],
    ['/flags', { method: 'POST', body: expect.any(String) }],
  ]);
  expect(JSON.parse(String(request.mock.calls[1][1].body))).toEqual({
    key: 'probe',
    enabled: true,
    rules: [],
    variations: { on: true, off: false },
    default_variation: 'off',
  });
});

it('Flagship rereads after a concurrent create and updates only the default variation', async () => {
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
    ['/flags/probe', { method: 'PATCH', body: expect.any(String) }],
  ]);
  expect(JSON.parse(String(request.mock.calls[3]?.[1]?.body))).toEqual({
    default_variation: 'canary',
  });
});

it.each([
  [{ ...flag, type: 'string' }, 'boolean default'],
  [{ ...flag, variations: { off: false } }, '--replace-definition'],
] as const)(
  'Flagship rejects an incompatible definition before any write: %s',
  async (definition, error) => {
    const request = vi.fn().mockResolvedValue(definition);
    await expect(setFlagshipBoolean(request, 'probe', true)).rejects.toThrow(error);
    expect(request).toHaveBeenCalledOnce();
  },
);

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

it('requires explicit replacement before adding a variation to an existing flag', async () => {
  const original = {
    key: 'probe',
    type: 'json',
    enabled: false,
    rules: [{ serve_variation: 'v1' }],
    description: 'layout',
    metadata: { owner: 'theme' },
    default_variation: 'v1',
    variations: { v1: { color: 'blue' } },
  };
  const value = { color: 'green', sizes: [1, 2] };
  const read = vi.fn().mockResolvedValue(original);
  await expect(setFlagshipValue(read, 'probe', value)).rejects.toThrow('--replace-definition');
  expect(read.mock.calls).toEqual([['/flags/probe']]);
  const request = vi
    .fn()
    .mockResolvedValueOnce(original)
    .mockResolvedValueOnce({
      ...original,
      default_variation: 'v2',
      variations: { ...original.variations, v2: value },
    });
  await setFlagshipValue(request, 'probe', value, { replaceDefinition: true });
  const [, init] = request.mock.calls[1];
  expect(init.method).toBe('PUT');
  const { type: _type, ...fields } = original;
  expect(JSON.parse(String(init.body))).toEqual({
    ...fields,
    default_variation: 'v2',
    variations: { ...original.variations, v2: value },
  });
});

it('switches to an existing JSON variation using only a default patch', async () => {
  const flag = {
    key: 'probe',
    type: 'json',
    default_variation: 'control',
    variations: { control: {}, treatment: { b: 2, a: 1 } },
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce(flag)
    .mockResolvedValueOnce({ ...flag, default_variation: 'treatment' });
  await setFlagshipValue(request, 'probe', { a: 1, b: 2 });
  expect(request.mock.calls[1][1]).toEqual({
    method: 'PATCH',
    body: JSON.stringify({ default_variation: 'treatment' }),
  });
});

it.each([
  ['string', 'dark'],
  ['number', 0],
  ['json', []],
] as const)('creates a %s flag', async (type, value) => {
  const flag = { key: 'probe', type, default_variation: 'v1', variations: { v1: value } };
  const request = vi.fn().mockRejectedValueOnce(providerError(404)).mockResolvedValueOnce(flag);
  await setFlagshipValue(request, 'probe', value);
  expect(JSON.parse(String(request.mock.calls[1][1].body))).toEqual({
    key: 'probe',
    enabled: true,
    rules: [],
    default_variation: 'v1',
    variations: { v1: value },
  });
});
