import { serialize } from 'node:v8';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  RECONCILE_INTERVAL_MS,
  SandboxConcurrencyCounter,
} from '../../src/sandbox-concurrency-counter.ts';
import type { SandboxUsageAttribution } from '../../src/sandbox-concurrency-counter.ts';
import { verifyUsageEnvelope } from '../../src/usage-auth.ts';
import type { UsageEvent } from '../../src/usage-counter.ts';

const SIGNING_KEY = 'sandbox-counter-test-key';
const ATTRIBUTION: SandboxUsageAttribution = { projectId: 'p', userId: 'u', slug: 'project' };
const START = 1_800_000_000_000;

// The counter class is KV-backed (`new_classes`), so production storage
// enforces these limits. workerd under Miniflare does not, so they live here.
const MAX_VALUE_BYTES = 128 * 1024;
const MAX_KEY_BYTES = 2048;
const MAX_BATCH_KEYS = 128;

type ListOptions = { prefix?: string; start?: string; end?: string; limit?: number };

const utf8 = (value: string) => new TextEncoder().encode(value);

function makeStorage() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const checkKeys = (keys: Array<string>) => {
    if (keys.length > MAX_BATCH_KEYS) {
      throw new RangeError(`A batch cannot contain more than ${MAX_BATCH_KEYS} keys.`);
    }
    for (const key of keys) {
      if (utf8(key).byteLength > MAX_KEY_BYTES) {
        throw new RangeError(`Keys cannot be larger than ${MAX_KEY_BYTES} bytes.`);
      }
    }
  };
  const write = (key: string, value: unknown) => {
    const size = serialize(value).byteLength;
    if (size > MAX_VALUE_BYTES) {
      throw new RangeError(
        `Values cannot be larger than ${MAX_VALUE_BYTES} bytes. A value of size ${size} was provided.`,
      );
    }
    data.set(key, structuredClone(value));
  };
  // Storage orders keys by their UTF-8 bytes.
  const byteOrder = (left: string, right: string) => {
    const [a, b] = [utf8(left), utf8(right)];
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      if (a[index] !== b[index]) {
        return a[index] - b[index];
      }
    }
    return a.length - b.length;
  };
  const storage = {
    get: vi.fn(async (key: string | Array<string>): Promise<unknown> => {
      if (typeof key === 'string') {
        checkKeys([key]);
        return structuredClone(data.get(key));
      }
      checkKeys(key);
      return new Map(
        key.filter((name) => data.has(name)).map((name) => [name, structuredClone(data.get(name))]),
      );
    }),
    put: vi.fn(async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === 'string') {
        checkKeys([key]);
        write(key, value);
        return;
      }
      checkKeys(Object.keys(key));
      for (const [name, entry] of Object.entries(key)) {
        write(name, entry);
      }
    }),
    delete: vi.fn(async (key: string | Array<string>): Promise<boolean | number> => {
      if (typeof key === 'string') {
        checkKeys([key]);
        return data.delete(key);
      }
      checkKeys(key);
      return key.filter((name) => data.delete(name)).length;
    }),
    list: vi.fn(async (options: ListOptions = {}) => {
      const keys = [...data.keys()]
        .filter(
          (key) =>
            key.startsWith(options.prefix ?? '') &&
            (options.start === undefined || byteOrder(key, options.start) >= 0) &&
            (options.end === undefined || byteOrder(key, options.end) < 0),
        )
        .sort(byteOrder)
        .slice(0, options.limit);
      return new Map(keys.map((key) => [key, structuredClone(data.get(key))]));
    }),
    getAlarm: async () => alarm,
    setAlarm: vi.fn(async (time: number) => {
      alarm = time;
    }),
    deleteAlarm: vi.fn(async () => {
      alarm = null;
    }),
  };
  return { data, storage, alarm: () => alarm };
}

function makeCounter(options?: { send?: (message: { event: UsageEvent }) => Promise<void> }) {
  const { data, storage, alarm } = makeStorage();
  const sent: Array<unknown> = [];
  const env = {
    JWT_SECRET: 'jwt-secret',
    ROUTING: { get: async () => SIGNING_KEY, put: async () => {} },
    USAGE_EVENTS_QUEUE: {
      send: async (message: { event: UsageEvent }) => {
        await options?.send?.(message);
        sent.push(message);
      },
    },
  };
  const ctx = { storage };
  const counter = new SandboxConcurrencyCounter(ctx as never, env as never);
  Object.assign(counter, { ctx, env });
  const reserve = (id = 'instance', generation = 'run', limit = 1) =>
    counter.reserve(id, generation, limit, ATTRIBUTION);
  const frames = async () =>
    Promise.all(
      sent.map(
        async (message) => (await verifyUsageEnvelope<UsageEvent>(message, SIGNING_KEY))?.event,
      ),
    );
  return { counter, reserve, storage, data, sent, frames, alarm };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => vi.useRealTimers());

describe('trusted Sandbox capacity and metering', () => {
  it('reserves capacity before start without billing idle reservations', async () => {
    const { counter, reserve, sent } = makeCounter();
    expect(await reserve()).toEqual({ ok: true });
    expect(await reserve('other')).toEqual({ ok: false, reason: 'concurrency' });
    vi.setSystemTime(START + 60_000);
    expect(await reserve()).toEqual({ ok: true });
    await counter.heartbeat('instance', 'run', 1);
    await counter.stopped('instance', 'run');
    expect(sent).toEqual([]);
    expect(await reserve('other')).toEqual({ ok: true });
  });

  it('bills only confirmed container time, preserving the original start on retry', async () => {
    const { counter, reserve, frames } = makeCounter();
    await reserve();
    vi.setSystemTime(START + 60_000);
    await counter.started('instance', 'run', 1);
    vi.setSystemTime(START + 65_000);
    await counter.started('instance', 'run', 1);
    await counter.heartbeat('instance', 'run', 1);
    vi.setSystemTime(START + 72_999);
    await counter.stopped('instance', 'run');
    expect(await frames()).toMatchObject([
      { ...ATTRIBUTION, sandboxMeteredFrom: START + 60_000, sandboxMeteredThrough: START + 65_000 },
      { ...ATTRIBUTION, sandboxMeteredFrom: START + 60_000, sandboxMeteredThrough: START + 72_000 },
    ]);
  });

  it('does not recover unknown starts or heartbeats by bypassing capacity', async () => {
    const { counter } = makeCounter();
    expect(await counter.started('unknown', 'run', 1)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await counter.heartbeat('unknown', 'run', 1)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('protects a new generation against a delayed release or heartbeat', async () => {
    const { counter, reserve } = makeCounter();
    await reserve();
    await counter.stopped('instance', 'run');
    expect(await reserve('instance', 'next')).toEqual({ ok: true });
    await counter.stopped('instance', 'run');
    expect(await counter.heartbeat('instance', 'run', 1)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await reserve('other')).toEqual({ ok: false, reason: 'concurrency' });
    expect(await counter.started('instance', 'next', 1)).toEqual({ ok: true });
  });

  it('fences a reserve that arrives after its confirmed stop', async () => {
    const { counter, reserve } = makeCounter();
    await counter.stopped('instance', 'run');
    expect(await reserve()).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('rejects delayed reserve retries for a completed generation', async () => {
    const { counter, reserve } = makeCounter();
    await reserve();
    await counter.stopped('instance', 'run');
    expect(await reserve()).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('uses different metering identities for starts in the same millisecond', async () => {
    const first = makeCounter();
    const second = makeCounter();
    await first.reserve('instance', 'run-a');
    await second.reserve('instance', 'run-b');
    await first.counter.started('instance', 'run-a', 1);
    await second.counter.started('instance', 'run-b', 1);
    vi.setSystemTime(START + 10_000);
    await first.counter.stopped('instance', 'run-a');
    await second.counter.stopped('instance', 'run-b');
    expect((await first.frames())[0]?.sandboxInstanceId).not.toBe(
      (await second.frames())[0]?.sandboxInstanceId,
    );
  });

  it('never expires a reservation or live container from elapsed age', async () => {
    const { counter, reserve, sent } = makeCounter();
    await reserve('pending', 'run', 2);
    await reserve('running', 'run', 2);
    await counter.started('running', 'run', 2);
    vi.setSystemTime(START + 30 * 24 * 3_600_000);
    await counter.alarm();
    expect(await reserve('third', 'run', 2)).toEqual({ ok: false, reason: 'concurrency' });
    expect(sent).toEqual([]);
  });

  it('enforces the current concurrency cap after a plan downgrade', async () => {
    const { counter, reserve } = makeCounter();
    await reserve('a', 'run', 2);
    await reserve('b', 'run', 2);
    expect(await counter.heartbeat('a', 'run', 1)).toEqual({ ok: true });
    expect(await counter.heartbeat('b', 'run', 1)).toEqual({ ok: false, reason: 'concurrency' });
  });

  it('supports unlimited account capacity', async () => {
    const { reserve } = makeCounter();
    for (let n = 0; n < 20; n++) {
      expect(await reserve(`instance-${n}`, 'run', 0)).toEqual({ ok: true });
    }
  });

  it('revokes every confirmed-gone container for one deployment without touching another', async () => {
    const { counter, reserve, frames } = makeCounter();
    const first = JSON.stringify(['p', 'deployment-a', 'instance-a']);
    const second = JSON.stringify(['p', 'deployment-a', 'instance-b']);
    const retained = JSON.stringify(['p', 'deployment-b', 'instance']);
    await reserve(first, 'run-a', 3);
    await reserve(second, 'run-b', 3);
    await reserve(retained, 'run-c', 3);
    await counter.started(first, 'run-a', 3);
    await counter.started(retained, 'run-c', 3);
    vi.setSystemTime(START + 10_000);

    await counter.revokeDeployment('p', 'deployment-a');

    expect(await frames()).toMatchObject([
      { sandboxMeteredFrom: START, sandboxMeteredThrough: START + 10_000 },
    ]);
    expect(await reserve(first, 'run-a', 3)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await counter.heartbeat(retained, 'run-c', 3)).toEqual({ ok: true });
    expect(await reserve('replacement', 'run', 3)).toEqual({ ok: true });
  });

  it('does not adopt legacy tenant-controlled leases', async () => {
    const { data, reserve } = makeCounter();
    data.set('entries', { untrusted: { acquiredAt: START } });
    expect(await reserve()).toEqual({ ok: true });
  });
});

describe('Sandbox stop recovery', () => {
  it('persists confirmed stop before publishing and never bills retry delay', async () => {
    let fail = true;
    const { counter, reserve, frames } = makeCounter({
      send: async () => {
        if (fail) {
          throw new Error('queue unavailable');
        }
      },
    });
    await reserve();
    await counter.started('instance', 'run', 1);
    vi.setSystemTime(START + 10_000);
    await expect(counter.stopped('instance', 'run')).rejects.toThrow('queue unavailable');
    expect(await reserve('other')).toEqual({ ok: false, reason: 'concurrency' });
    vi.setSystemTime(START + 60_000);
    fail = false;
    await counter.alarm();
    expect(await frames()).toMatchObject([
      { sandboxMeteredFrom: START, sandboxMeteredThrough: START + 10_000 },
    ]);
    expect(await reserve('other')).toEqual({ ok: true });
  });

  it('keeps capacity held when the final capacity release cannot persist', async () => {
    const { counter, reserve, storage, frames } = makeCounter();
    await reserve();
    await counter.started('instance', 'run', 1);
    vi.setSystemTime(START + 10_000);
    const put = storage.put.getMockImplementation()!;
    storage.put.mockImplementation(async (key, value) => {
      if (key === 'controlled-entries-v1' && Object.keys(value as object).length === 0) {
        throw new Error('storage unavailable');
      }
      await put(key, value);
    });
    await expect(counter.stopped('instance', 'run')).rejects.toThrow('storage unavailable');
    expect(await reserve('other')).toEqual({ ok: false, reason: 'concurrency' });
    storage.put.mockImplementation(put);
    vi.setSystemTime(START + 60_000);
    await counter.stopped('instance', 'run');
    const messages = await frames();
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual(messages[1]);
  });

  it('does not cache a failed reservation write', async () => {
    const { reserve, storage } = makeCounter();
    storage.put.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(reserve()).rejects.toThrow('storage unavailable');
    expect(await reserve('other')).toEqual({ ok: true });
  });

  it('serializes release behind a heartbeat blocked on the usage queue', async () => {
    let unblock!: () => void;
    let publishing!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const started = new Promise<void>((resolve) => {
      publishing = resolve;
    });
    const { counter, reserve, frames } = makeCounter({
      send: async () => {
        publishing();
        await blocked;
      },
    });
    await reserve();
    await counter.started('instance', 'run', 1);
    vi.setSystemTime(START + 10_000);
    const heartbeat = counter.heartbeat('instance', 'run', 1);
    await started;
    vi.setSystemTime(START + 15_000);
    const stopped = counter.stopped('instance', 'run');
    const next = reserve('other');
    unblock();
    await heartbeat;
    await stopped;
    expect(await next).toEqual({ ok: true });
    expect(await frames()).toMatchObject([
      { sandboxMeteredThrough: START + 10_000 },
      { sandboxMeteredThrough: START + 15_000 },
    ]);
  });

  it('recovers the run and final timestamp after a cold start', async () => {
    const first = makeCounter({
      send: async () => {
        throw new Error('queue unavailable');
      },
    });
    await first.reserve();
    await first.counter.started('instance', 'run', 1);
    vi.setSystemTime(START + 10_000);
    await expect(first.counter.stopped('instance', 'run')).rejects.toThrow();
    const recovered = makeCounter();
    for (const [key, value] of first.data) {
      recovered.data.set(key, structuredClone(value));
    }
    vi.setSystemTime(START + 60_000);
    await recovered.counter.alarm();
    expect(await recovered.frames()).toMatchObject([
      { sandboxMeteredFrom: START, sandboxMeteredThrough: START + 10_000 },
    ]);
    expect(await recovered.reserve()).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('Sandbox completion receipts', () => {
  // Real identities: the SandboxControl entrypoint's `[project, deployment,
  // controller id]` and the controller's random UUID generation.
  const instanceId = (n: number, deployment = 'dep_bbbbbbbbbbbb') =>
    JSON.stringify(['proj_aaaaaaaaaaaa', deployment, n.toString(16).padStart(64, '0')]);
  const runId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

  it('keeps releasing capacity after more completions than one storage value can hold', async () => {
    const { counter } = makeCounter();
    for (let n = 0; n < 1000; n++) {
      expect(await counter.reserve(instanceId(n), runId(n), 1, ATTRIBUTION)).toEqual({ ok: true });
      await counter.stopped(instanceId(n), runId(n));
    }
    expect(await counter.reserve(instanceId(0), runId(0), 1, ATTRIBUTION)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('settles every stopped run in the alarm when one keeps failing, then re-arms', async () => {
    const failing = new Set<string>();
    const { counter, reserve, frames, alarm } = makeCounter({
      send: async ({ event }) => {
        if (failing.has(event.sandboxInstanceId!)) {
          throw new Error('queue unavailable');
        }
      },
    });
    const a = JSON.stringify(['a', 'run']);
    const b = JSON.stringify(['b', 'run']);
    await reserve('a', 'run', 2);
    await reserve('b', 'run', 2);
    await counter.started('a', 'run', 2);
    await counter.started('b', 'run', 2);
    vi.setSystemTime(START + 10_000);
    failing.add(a).add(b);
    await expect(counter.stopped('a', 'run')).rejects.toThrow('queue unavailable');
    await expect(counter.stopped('b', 'run')).rejects.toThrow('queue unavailable');

    failing.delete(b);
    vi.setSystemTime(START + 70_000);
    await counter.alarm();
    expect(await frames()).toMatchObject([
      { sandboxInstanceId: b, sandboxMeteredFrom: START, sandboxMeteredThrough: START + 10_000 },
    ]);
    expect(alarm()).toBe(START + 70_000 + RECONCILE_INTERVAL_MS);
    expect(await reserve('c', 'run', 2)).toEqual({ ok: true });
    expect(await reserve('d', 'run', 2)).toEqual({ ok: false, reason: 'concurrency' });

    failing.clear();
    vi.setSystemTime(START + 130_000);
    await counter.alarm();
    expect(await frames()).toMatchObject([
      { sandboxInstanceId: b },
      { sandboxInstanceId: a, sandboxMeteredFrom: START, sandboxMeteredThrough: START + 10_000 },
    ]);
    expect(await reserve('d', 'run', 2)).toEqual({ ok: true });
  });
});

describe('shared Cloudflare read budget', () => {
  it('grants, caches and records a 429 without an alarm or the Sandbox keys', async () => {
    const { counter, reserve, storage, data } = makeCounter();
    await reserve();
    const entries = structuredClone(data.get('controlled-entries-v1'));

    expect(await counter.beginCloudflareRead({ units: 6, kind: 'rest', cacheKey: 'key' })).toEqual({
      status: 'granted',
    });
    expect(await counter.storeAnalyticsCache('key', '{"n":1}')).toBe(true);
    expect(await counter.beginCloudflareRead({ units: 6, kind: 'rest', cacheKey: 'key' })).toEqual({
      status: 'fresh',
      copy: { body: '{"n":1}', cachedAt: START },
    });
    vi.setSystemTime(START + 61_000);
    expect(await counter.recordCloudflareRateLimit(120, 'key')).toEqual({
      retryAfterSeconds: 120,
      stale: { body: '{"n":1}', cachedAt: START },
    });
    expect(await counter.beginCloudflareRead({ units: 1, kind: 'rest' })).toMatchObject({
      status: 'refused',
      blocked: true,
      retryAfterSeconds: 120,
    });

    expect(storage.setAlarm).not.toHaveBeenCalled();
    expect(data.get('controlled-entries-v1')).toEqual(entries);
    for (const [key] of storage.put.mock.calls.slice(1)) {
      expect(typeof key === 'string' && key.startsWith('cf-read-')).toBe(true);
    }
    for (const [key] of storage.delete.mock.calls) {
      expect(typeof key === 'string' && key.startsWith('cf-read-')).toBe(true);
    }
  });

  it('blocks only GraphQL for a GraphQL scope, and everything without one', async () => {
    const { counter } = makeCounter();
    expect(await counter.recordCloudflareRateLimit(120, undefined, 'graphql')).toEqual({
      retryAfterSeconds: 120,
    });
    expect(await counter.beginCloudflareRead({ units: 1, kind: 'rest' })).toEqual({
      status: 'granted',
    });
    expect(await counter.beginCloudflareRead({ units: 1, kind: 'graphql' })).toMatchObject({
      status: 'refused',
      blockScope: 'graphql',
    });
    // An older Worker sends no scope: a full block, as before.
    await counter.recordCloudflareRateLimit(60);
    expect(await counter.beginCloudflareRead({ units: 1, kind: 'rest' })).toMatchObject({
      status: 'refused',
      blockScope: 'all',
    });
  });
});
