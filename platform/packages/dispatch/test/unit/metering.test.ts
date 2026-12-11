import { verifyUsageEnvelope } from '@voidcloud/api/usage-auth';
import { describe, it, expect } from 'vite-plus/test';
import type { Env } from '../../src/env.ts';
import {
  MAX_USER_AGENT_BYTES,
  MAX_VIEW_PATH_BYTES,
  recordRequest,
  sendUsageEvent,
} from '../../src/metering.ts';
import type { PageView } from '../../src/page-view.ts';

function createMockEnv(): { env: Env; writes: Array<unknown> } {
  const writes: Array<unknown> = [];
  const env = {
    ANALYTICS: {
      writeDataPoint: (data: unknown) => writes.push(data),
    },
  } as unknown as Env;
  return { env, writes };
}

const noDetail = { userAgent: null, path: '/', host: 'test.example' };

describe('recordRequest', () => {
  it('writes data point with correct shape', () => {
    const { env, writes } = createMockEnv();

    recordRequest(env, {
      projectId: 'proj_abc',
      type: 'api',
      method: 'POST',
      status: 200,
      responseBytes: 1234,
      durationMs: 42,
      slug: 'my-app',
      userAgent: 'curl/8.7.1',
      path: '/api/orders',
      host: 'my-app.void.app',
    });

    expect(writes).toHaveLength(1);
    const dp = writes[0] as {
      indexes: Array<string>;
      blobs: Array<string>;
      doubles: Array<number>;
    };

    expect(dp.indexes).toEqual(['proj_abc']);
    expect(dp.blobs).toEqual([
      'proj_abc',
      'api',
      'POST',
      '200',
      'my-app',
      '',
      ...Array(9).fill(''),
      'curl/8.7.1',
      '/api/orders',
      'my-app.void.app',
    ]);
    expect(dp.doubles).toEqual([1, 1234, 42, 0, 0, 1]);
  });

  it('sets index to projectId for sampling', () => {
    const { env, writes } = createMockEnv();

    recordRequest(env, {
      projectId: 'proj_xyz',
      type: 'static',
      method: 'GET',
      status: 304,
      responseBytes: 0,
      durationMs: 5,
      slug: 'other-app',
      ...noDetail,
    });

    const dp = writes[0] as { indexes: Array<string> };
    expect(dp.indexes[0]).toBe('proj_xyz');
  });

  it('converts status to string in blobs', () => {
    const { env, writes } = createMockEnv();

    recordRequest(env, {
      projectId: 'proj_1',
      type: 'ssr',
      method: 'GET',
      status: 500,
      responseBytes: 100,
      durationMs: 200,
      slug: 'ssr-app',
      ...noDetail,
    });

    const dp = writes[0] as { blobs: Array<string> };
    expect(dp.blobs[3]).toBe('500');
  });

  it('records platform failure attribution in blob6', () => {
    const { env, writes } = createMockEnv();

    recordRequest(env, {
      projectId: 'proj_1',
      type: 'static',
      method: 'GET',
      status: 503,
      responseBytes: 0,
      durationMs: 10_000,
      slug: 'docs',
      ...noDetail,
      failureKind: 'platform-static-asset-timeout',
    });

    const dp = writes[0] as { blobs: Array<string> };
    expect(dp.blobs[5]).toBe('platform-static-asset-timeout');
  });

  it('always sets double1 to 1 for counting', () => {
    const { env, writes } = createMockEnv();

    recordRequest(env, {
      projectId: 'proj_1',
      type: 'isr',
      method: 'GET',
      status: 200,
      responseBytes: 5000,
      durationMs: 100,
      slug: 'isr-app',
      ...noDetail,
    });

    const dp = writes[0] as { doubles: Array<number> };
    expect(dp.doubles[0]).toBe(1);
    expect(dp.doubles[1]).toBe(5000);
    expect(dp.doubles[2]).toBe(100);
  });

  it('handles all supported request types', () => {
    const { env, writes } = createMockEnv();
    const types = ['api', 'static', 'ssr', 'isr', 'websocket'] as const;

    for (const type of types) {
      recordRequest(env, {
        projectId: 'proj_1',
        type,
        method: 'GET',
        status: 200,
        responseBytes: 0,
        durationMs: 0,
        slug: 'test',
        ...noDetail,
      });
    }

    expect(writes).toHaveLength(5);
    const recordedTypes = (writes as Array<{ blobs: Array<string> }>).map((w) => w.blobs[1]);
    expect(recordedTypes).toEqual(['api', 'static', 'ssr', 'isr', 'websocket']);
  });
});

describe('recordRequest with a page view', () => {
  const firefox = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
  const usage = {
    projectId: 'proj_1',
    type: 'ssr' as const,
    method: 'GET',
    status: 200,
    responseBytes: 5120,
    durationMs: 42,
    slug: 'shop',
    userAgent: firefox,
    path: '/blog/hello',
    host: 'shop.example.com',
  };
  const view: PageView = {
    kind: 'document',
    path: '/blog/hello',
    host: 'shop.example.com',
    referrerHost: 'news.ycombinator.com',
    country: 'DE',
    device: 'desktop',
    browser: 'Chrome',
    botLabel: '',
    botGroup: '',
  };

  function onlyRow(writes: Array<unknown>) {
    expect(writes).toHaveLength(1);
    return writes[0] as { indexes: Array<string>; blobs: Array<string>; doubles: Array<number> };
  }

  function byteLength(value: string): number {
    return new TextEncoder().encode(value).length;
  }

  it('pads blobs 7-15 and keeps the request detail on a row without a view', () => {
    const { env, writes } = createMockEnv();
    recordRequest(env, usage);
    const dp = onlyRow(writes);
    expect(dp.blobs).toEqual([
      'proj_1',
      'ssr',
      'GET',
      '200',
      'shop',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      firefox,
      '/blog/hello',
      'shop.example.com',
    ]);
    // double5 = 0: not a view. double6 = 1: blob16-18 were recorded.
    expect(dp.doubles).toEqual([1, 5120, 42, 0, 0, 1]);
  });

  it('writes the view fields in blobs 7-15 and the request detail after them', () => {
    const { env, writes } = createMockEnv();
    recordRequest(env, usage, { ...view, botLabel: 'GPTBot', botGroup: 'ai', device: 'bot' });
    const dp = onlyRow(writes);
    expect(dp.indexes).toEqual(['proj_1']);
    expect(dp.blobs).toEqual([
      'proj_1',
      'ssr',
      'GET',
      '200',
      'shop',
      '',
      'document',
      '/blog/hello',
      'shop.example.com',
      'news.ycombinator.com',
      'DE',
      'bot',
      'Chrome',
      'GPTBot',
      'ai',
      firefox,
      '/blog/hello',
      'shop.example.com',
    ]);
    // double4 belongs to the proxy's browser time; double5 is the view count.
    expect(dp.doubles).toEqual([1, 5120, 42, 0, 1, 1]);
  });

  it('stores an empty user agent when the header is missing', () => {
    const { env, writes } = createMockEnv();
    recordRequest(env, { ...usage, userAgent: null });
    expect(onlyRow(writes).blobs[15]).toBe('');
  });

  it('blanks the paths, referrer and user agent in minimal runtime-logs mode', () => {
    const { env, writes } = createMockEnv();
    recordRequest({ ...env, PLATFORM_RUNTIME_LOGS: 'minimal' }, usage, view);
    const dp = onlyRow(writes);
    expect(dp.blobs[6]).toBe('document');
    expect(dp.blobs[7]).toBe('');
    expect(dp.blobs[8]).toBe('shop.example.com');
    expect(dp.blobs[9]).toBe('');
    expect(dp.blobs[10]).toBe('DE');
    expect(dp.blobs.slice(15)).toEqual(['', '', 'shop.example.com']);
    expect(dp.doubles[4]).toBe(1);
    expect(dp.doubles[5]).toBe(1);
  });

  it('blanks the request path and user agent of a non-view row in minimal mode', () => {
    const { env, writes } = createMockEnv();
    recordRequest({ ...env, PLATFORM_RUNTIME_LOGS: 'minimal' }, usage);
    expect(onlyRow(writes).blobs.slice(15)).toEqual(['', '', 'shop.example.com']);
  });

  it('cuts a long CJK path to 512 bytes on a character boundary', () => {
    const { env, writes } = createMockEnv();
    const path = '/' + '博'.repeat(2048); // about 6 KB of UTF-8
    recordRequest(env, { ...usage, path }, { ...view, path });
    for (const stored of [onlyRow(writes).blobs[7], onlyRow(writes).blobs[16]]) {
      const bytes = byteLength(stored);
      expect(bytes).toBeLessThanOrEqual(MAX_VIEW_PATH_BYTES);
      expect(bytes).toBeGreaterThan(MAX_VIEW_PATH_BYTES - 6);
      expect(stored.endsWith('…')).toBe(true);
      expect(stored).not.toContain('�');
    }
  });

  it('cuts an over-long user agent to 512 bytes', () => {
    const { env, writes } = createMockEnv();
    recordRequest(env, { ...usage, userAgent: 'Mozilla/5.0 ' + 'x'.repeat(20_000) });
    const stored = onlyRow(writes).blobs[15];
    expect(byteLength(stored)).toBeLessThanOrEqual(MAX_USER_AGENT_BYTES);
    expect(stored.startsWith('Mozilla/5.0 x')).toBe(true);
    expect(stored.endsWith('…')).toBe(true);
  });

  it('keeps the worst-case row under 3 KB', () => {
    const { env, writes } = createMockEnv();
    const long = 'a'.repeat(20_000);
    recordRequest(
      env,
      {
        ...usage,
        // A custom domain has no slug, so blob5 holds a hostname of up to 253 bytes.
        slug: 'a'.repeat(253),
        userAgent: long,
        path: '/' + long,
        host: long + '.example',
      },
      {
        ...view,
        path: '/' + long,
        host: long + '.example',
        referrerHost: long + '.example',
        country: long,
      },
    );
    const dp = onlyRow(writes);
    const total = dp.blobs.reduce((sum, blob) => sum + byteLength(blob), 0);
    // Capped: 3 x 512 (two paths, user agent) + 4 x 256 (three hosts, country).
    expect(total).toBeLessThan(3072);
  });
});

describe('sendUsageEvent', () => {
  const event = {
    projectId: 'project-1',
    userId: 'user-1',
    slug: 'my-app',
    requests: 1,
    responseBytes: 123,
  };

  it('publishes an authenticated dispatch envelope with the private KV key', async () => {
    const key = 'dispatch-usage-test-key';
    const sent: Array<unknown> = [];
    const env = {
      ROUTING: { get: async () => key },
      USAGE_QUEUE: { send: async (message: unknown) => sent.push(message) },
    } as unknown as Env;

    await sendUsageEvent(env, event);

    expect(sent).toHaveLength(1);
    const envelope = await verifyUsageEnvelope<typeof event>(sent[0], key);
    expect(envelope?.source).toBe('dispatch');
    expect(envelope?.event).toEqual(event);
  });

  it('does not emit an unsigned compatibility frame while the key is unavailable', async () => {
    const sent: Array<unknown> = [];
    const env = {
      ROUTING: { get: async () => null },
      USAGE_QUEUE: { send: async (message: unknown) => sent.push(message) },
    } as unknown as Env;

    await expect(sendUsageEvent(env, event)).rejects.toThrow('Usage metering is not initialized');
    expect(sent).toEqual([]);
  });
});
