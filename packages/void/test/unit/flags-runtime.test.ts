import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { envContext } from '../../src/runtime/env/raw.ts';
import { defineFlags } from '../../src/runtime/flags/index.ts';

const warning = Symbol.for('void.flags.missingBinding');
const proxyEnv = {
  __VOID_PROXY_URL: 'http://127.0.0.1:8000',
  __VOID_PROJECT_ID: 'proj_test',
  __VOID_TOKEN: 'fixture-token',
};

beforeEach(() => {
  Reflect.deleteProperty(globalThis, warning);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(globalThis, warning);
});

describe('defineFlags', () => {
  it.each(['x', 'app-mode_2', 'a'.repeat(64)])('accepts flag key %s', async (key) => {
    const getBooleanValue = vi.fn(async () => false);
    const flags = defineFlags({ [key]: true });
    await expect(
      envContext.run({ FLAGS: { getBooleanValue } }, () => flags.getBoolean(key)),
    ).resolves.toBe(false);
    expect(getBooleanValue).toHaveBeenCalledWith(key, true, undefined);
  });

  it.each(['', 'x.y', 'white space', 'a'.repeat(65)])('rejects flag key %s', (key) => {
    expect(() => defineFlags({ [key]: true })).toThrow(TypeError);
  });

  it('rejects invalid defaults and undeclared keys from JavaScript', async () => {
    expect(() => defineFlags({ test: Number.NaN })).toThrow(TypeError);
    await expect(defineFlags({ test: true }).getBoolean('toString' as never)).rejects.toThrow(
      /Unknown flag/,
    );
  });

  it('uses native evaluation before the opted-in proxy', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('__VOID_FLAGSHIP_PROXY__', true);
    const getBooleanValue = vi.fn(async () => true);
    const flags = defineFlags({ checkout: false });
    const shared = { n: 1, nil: null };
    const context = { attributes: [shared, shared, true] };
    const stringify = vi.spyOn(JSON, 'stringify');
    const enabled = await envContext.run({ ...proxyEnv, FLAGS: { getBooleanValue } }, () =>
      flags.getBoolean('checkout', context),
    );
    expect(stringify).not.toHaveBeenCalled();
    expect(enabled).toBe(true);
    expect(getBooleanValue).toHaveBeenCalledWith('checkout', false, context);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('warns once across flag maps when the env or a usable binding is absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a = defineFlags({ checkout: true });
    const b = defineFlags({ checkout: false });
    await expect(a.getBoolean('checkout')).resolves.toBe(true);
    await expect(envContext.run({}, () => b.getBoolean('checkout'))).resolves.toBe(false);
    await expect(
      envContext.run({ FLAGS: 'other binding' }, () => b.getBoolean('checkout')),
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/FLAGS.*declared fallbacks/),
    );
  });

  it('falls back on workerd’s missing RPC method and propagates native errors', async () => {
    const flags = defineFlags({ checkout: false });
    const getBooleanValue = vi
      .fn()
      .mockRejectedValue(
        new TypeError('The RPC receiver does not implement the method "getBooleanValue".'),
      );
    const read = () =>
      envContext.run({ FLAGS: { getBooleanValue } }, () => flags.getBoolean('checkout'));
    await expect(read()).resolves.toBe(false);
    getBooleanValue.mockRejectedValue(new TypeError('provider unavailable'));
    await expect(read()).rejects.toThrow('provider unavailable');
  });

  it('skips both evaluators for non-JSON context without invoking getters or serializers', async () => {
    const fetch = vi.fn();
    const getBooleanValue = vi.fn();
    const toJSON = vi.fn();
    const get = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('__VOID_FLAGSHIP_PROXY__', true);
    const flags = defineFlags({ checkout: true });
    const cycle: { next?: object } = {};
    cycle.next = cycle;
    for (const context of [
      [],
      null,
      cycle,
      { n: Number.NaN },
      { n: Number.POSITIVE_INFINITY },
      { n: undefined },
      { n: 1n },
      { n: new Date() },
      { n: () => 1 },
      { toJSON },
      { n: new Array(1) },
      Object.defineProperty({}, 'n', { get, enumerable: true }),
    ]) {
      for (const env of [proxyEnv, { ...proxyEnv, FLAGS: { getBooleanValue } }]) {
        await expect(
          envContext.run(env, () => flags.getBoolean('checkout', context as never)),
        ).resolves.toBe(true);
      }
    }
    for (const mock of [fetch, getBooleanValue, toJSON, get]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });
});

describe('native dev proxy evaluation', () => {
  const flags = defineFlags({ checkout: true });
  const context = { id: 'test', device: { tags: [null, 'desktop'] } };
  const read = () => envContext.run(proxyEnv, () => flags.getBoolean('checkout', context));

  beforeEach(() => vi.stubGlobal('__VOID_FLAGSHIP_PROXY__', true));

  it.each([false, null])('handles proxy value %s', async (value) => {
    const fetch = vi.fn(async () => Response.json({ value }));
    vi.stubGlobal('fetch', fetch);
    await expect(read()).resolves.toBe(value ?? true);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      proxyEnv.__VOID_PROXY_URL + '/flags/evaluate',
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        headers: expect.objectContaining({ Authorization: 'Bearer fixture-token' }),
        body: JSON.stringify({ flagKey: 'checkout', context, projectId: 'proj_test' }),
      }),
    );
  });

  it('uses the fallback without fetching when the request cannot be encoded', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(JSON, 'stringify').mockImplementationOnce(() => {
      throw new RangeError('Invalid string length');
    });
    const value = await read();
    expect(value).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('falls back when the platform has Flagship disabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { capability: 'flagship', error: 'platform capability unavailable' },
          { status: 501 },
        ),
      ),
    );
    await expect(read()).resolves.toBe(true);
  });

  it('falls back when an older proxy has no evaluation route', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('404 Not Found', { status: 404 })),
    );
    await expect(read()).resolves.toBe(true);
  });

  it.each([
    [401, { error: 'Unauthorized' }, /401/],
    [403, { error: 'Forbidden' }, /403/],
    [404, { error: 'Project not found' }, /404/],
    [502, { error: 'Provider failed' }, /502/],
    [501, { error: 'unknown' }, /Invalid flag evaluation response/],
    [200, { value: 'false' }, /Invalid flag evaluation response/],
  ] as const)('propagates proxy error status %i', async (status, body, message) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(body, { status })),
    );
    await expect(read()).rejects.toThrow(message);
  });

  it('propagates transport and invalid JSON errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection dropped')));
    await expect(read()).rejects.toThrow('connection dropped');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>', { status: 501 })),
    );
    await expect(read()).rejects.toThrow(SyntaxError);
  });
});

it.each([
  ['String', 'default', 'chosen'],
  ['Number', 2, 0],
  ['Object', { version: 0 }, { version: 1 }],
  ['Object', ['fallback'], []],
] as const)(
  'evaluates %s values and details through native bindings',
  async (kind, fallback, value) => {
    const flags = defineFlags({ flag: fallback });
    const details = { flagKey: 'flag', reason: 'TARGETING_MATCH', variant: 'canary', value };
    const context = { targetingKey: 'sample' };
    const getValue = vi.fn().mockResolvedValue(value);
    const getDetails = vi.fn().mockResolvedValue(details);
    await envContext.run(
      { FLAGS: { ['get' + kind + 'Value']: getValue, ['get' + kind + 'Details']: getDetails } },
      async () => {
        expect(await flags.getValue('flag', context)).toEqual(value);
        expect(await flags.getDetails('flag', context)).toEqual(details);
      },
    );
    if (kind === 'Object') {
      expect(getValue).not.toHaveBeenCalled();
    } else {
      expect(getValue).toHaveBeenCalledWith('flag', fallback, context);
    }
    expect(getDetails).toHaveBeenCalledWith('flag', fallback, context);
  },
);

it('isolates mutable fallbacks across requests and reports missing bindings', async () => {
  const original = { list: ['one'] };
  const flags = defineFlags({ options: original });
  original.list.push('two');
  (await flags.getValue('options')).list.push('three');
  expect(await flags.getDetails('options')).toMatchObject({
    flagKey: 'options',
    value: { list: ['one'] },
    reason: 'ERROR',
    errorCode: 'PROVIDER_NOT_READY',
  });
});

it('preserves remote evaluation reasons, errors and type mismatches', async () => {
  vi.stubGlobal('__VOID_FLAGSHIP_PROXY__', true);
  const flags = defineFlags({ mode: 'fallback', count: 5 });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ flagKey: 'mode', value: 'dark', variant: 'night', reason: 'DEFAULT' }),
    )
    .mockResolvedValueOnce(
      Response.json({ flagKey: 'count', value: 'oops', variant: 'x', reason: 'DEFAULT' }),
    )
    .mockResolvedValueOnce(
      Response.json({
        flagKey: 'mode',
        value: null,
        errorCode: 'FLAG_NOT_FOUND',
        reason: 'ERROR',
        errorMessage: 'missing',
      }),
    )
    .mockResolvedValueOnce(Response.json({ value: null }));
  vi.stubGlobal('fetch', fetch);
  await envContext.run(proxyEnv, async () => {
    expect(await flags.getDetails('mode')).toEqual({
      flagKey: 'mode',
      value: 'dark',
      variant: 'night',
      reason: 'DEFAULT',
    });
    expect(await flags.getDetails('count')).toMatchObject({ value: 5, errorCode: 'TYPE_MISMATCH' });
    expect(await flags.getDetails('mode')).toMatchObject({
      value: 'fallback',
      errorCode: 'FLAG_NOT_FOUND',
      errorMessage: 'missing',
    });
    expect(await flags.getValue('mode')).toBe('fallback');
  });
});
