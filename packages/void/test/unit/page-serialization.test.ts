import { describe, expect, it } from 'vite-plus/test';
import { normalizePageDataForJsonCache } from '../../../isr/src/core.ts';
import { deserializePageData, serializePageData } from '../../src/pages/serialize.ts';

describe('page serialization', () => {
  it('round-trips rich values, cycles, and shared references', () => {
    const date = new Date('2026-11-08T00:00:00Z');
    const values = {
      date,
      map: new Map([['created', date]]),
      set: new Set([date]),
      count: 42n,
      url: new URL('https://void.cloud/?q=hello'),
      regexp: /void/gi,
      missing: undefined,
      nan: Number.NaN,
      infinity: Infinity,
      negativeZero: -0,
    };
    const page = { props: values, shared: values, self: null as unknown };
    page.self = page;
    const restored = deserializePageData<typeof page>(serializePageData(page));
    expect(restored).toEqual(page);
    expect(restored.self).toBe(restored);
    expect(restored.shared).toBe(restored.props);
    expect(restored.props.map.get('created')).toBe(restored.props.date);
    expect(restored.props.url.href).toBe(values.url.href);
    expect(Object.hasOwn(restored.props, 'missing')).toBe(true);
  });

  it('reads old cached JSON without interpreting application data as type tags', () => {
    const page = { component: 'home', props: { type: 'Date', value: '2026-11-08' } };
    expect(deserializePageData(JSON.stringify(page))).toEqual(page);
  });

  it('preserves application fields named deferred, including cycles', () => {
    const value = { deferred: { cycle: null as unknown } };
    value.deferred.cycle = value;
    expect(deserializePageData(serializePageData(value))).toEqual(value);
  });

  it('keeps incomplete deferred pages out of existing ISR JSON caches', () => {
    expect(
      normalizePageDataForJsonCache(serializePageData({ props: {}, deferred: ['stats'] })),
    ).toBeNull();
    expect(
      normalizePageDataForJsonCache(
        serializePageData({ props: {}, deferredKeys: { stats: 'stats' } }),
      ),
    ).toBeNull();
    const complete = serializePageData({ props: { date: new Date() } });
    expect(normalizePageDataForJsonCache(complete)).toBe(complete);
  });

  it('writes JSON-safe pages as plain JSON', () => {
    const page = {
      component: 'home',
      props: { rows: [{ id: 1, label: '</script><!--', done: false }], ratio: 0.5, empty: null },
    };
    const text = serializePageData(page);
    expect(text).not.toContain('__void');
    expect(text).not.toContain('</script>');
    expect(JSON.parse(text)).toEqual(page);
    expect(deserializePageData(text)).toEqual(page);
    expect(normalizePageDataForJsonCache(text)).toBe(text);
  });

  it.each([
    ['undefined', { value: undefined }],
    ['NaN', { value: Number.NaN }],
    ['Infinity', { value: -Infinity }],
    ['negative zero', { value: -0 }],
    ['array holes', { value: new Array<number>(3).fill(1, 0, 1) }],
    ['Date', { value: new Date(0) }],
    ['null prototype', { value: Object.assign(Object.create(null), { a: 1 }) }],
    [
      'shared reference',
      (() => {
        const shared = { a: 1 };
        return { a: shared, b: [shared] };
      })(),
    ],
    ['envelope key', { __void: 'devalue', data: [] }],
  ])('keeps values JSON cannot restore exactly: %s', (_name, page) => {
    const text = serializePageData(page);
    expect(text.startsWith('{"__void":"devalue"')).toBe(true);
    expect(deserializePageData(text)).toEqual(page);
  });

  it('ignores toJSON like devalue, even when it is inherited or not enumerable', () => {
    const list = Object.assign([1, 2], { toJSON: () => 'replaced' });
    const hidden = Object.defineProperty({ a: 1 }, 'toJSON', { value: () => 'replaced' });
    for (const value of [list, hidden]) {
      const text = serializePageData({ value });
      expect(text.startsWith('{"__void":"devalue"')).toBe(true);
      expect(text).not.toContain('replaced');
    }
    expect(deserializePageData(serializePageData({ value: list }))).toEqual({ value: [1, 2] });
  });

  it.each([
    ['object', {}, 'reading', { reading: 'available' }],
    ['array', [], 0, ['available']],
  ] as const)('reads a nested %s accessor only once', (_name, value, key, expected) => {
    const readings = ['available'].values();
    Object.defineProperty(value, key, { get: () => readings.next().value, enumerable: true });
    expect(deserializePageData(serializePageData({ props: value }))).toEqual({ props: expected });
  });

  it('rejects thenables even when JSON would omit their then method', () => {
    for (const value of [{ id: 1 }, [1]]) {
      Object.defineProperty(value, 'then', { value: () => {} });
      expect(() => serializePageData({ props: { value } })).toThrow(/Promise or thenable/);
    }
  });

  it('keeps rejecting symbol and own __proto__ keys', () => {
    expect(() => serializePageData(JSON.parse('{"value":{"__proto__":{"a":1}}}'))).toThrow();
    expect(() => serializePageData({ props: { [Symbol('key')]: 1 } })).toThrow();
  });

  it('rejects functions and custom classes instead of silently dropping values', () => {
    expect(() => serializePageData({ fn() {} })).toThrow();
    expect(() => serializePageData({ instance: new (class Custom {})() })).toThrow();
  });
});
