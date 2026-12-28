import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { resolve } from 'node:path';
import { serialize } from 'node:v8';
import { PLATFORM_USAGE_PROTOCOL_VERSION } from '@void/platform';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  RECONCILE_INTERVAL_MS,
  SandboxConcurrencyCounter,
} from '../../src/sandbox-concurrency-counter.ts';
import type { SandboxUsageAttribution } from '../../src/sandbox-concurrency-counter.ts';
import { verifyUsageEnvelope } from '../../src/usage-auth.ts';
import type { UsageEvent } from '../../src/usage-auth.ts';

const SIGNING_KEY = 'sandbox-counter-test-key';
const unavailable = { ok: false, reason: 'unavailable' };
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

// Real identities: the SandboxControl entrypoint's `[project, deployment,
// controller id]` and the controller's random UUID generation.
const instanceId = (n: number, deployment = 'dep_bbbbbbbbbbbb') =>
  JSON.stringify(['proj_aaaaaaaaaaaa', deployment, n.toString(16).padStart(64, '0')]);
const runId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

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

describe('Sandbox snapshots in use', () => {
  const boot = (startedAt: number, snapshot: string | null = `snap-${startedAt}`) => ({
    startedAt,
    snapshot,
  });

  it('names what a running sandbox started from until it stops', async () => {
    const { counter } = makeCounter();
    for (const id of ['from-snapshot', 'from-image']) {
      await counter.reserve(id, 'run', 0, ATTRIBUTION);
    }
    expect(await counter.snapshotsInUse()).toEqual([]);
    await counter.started('from-snapshot', 'run', 0, boot(1));
    await counter.started('from-image', 'run', 0);
    await counter.heartbeat('from-snapshot', 'run', 0);
    expect(await counter.snapshotsInUse()).toEqual(['snap-1']);
    await counter.stopped('from-snapshot', 'run');
    expect(await counter.snapshotsInUse()).toEqual([]);
  });

  it('goes by what a run last reported', async () => {
    const { counter, reserve } = makeCounter();
    await reserve();
    await counter.started('instance', 'run', 0, boot(2));
    await counter.heartbeat('instance', 'run', 0, boot(3));
    expect(await counter.snapshotsInUse()).toEqual(['snap-3']);
    // A report about a container that has stopped since, and arrives after the one about the next.
    expect(await counter.heartbeat('instance', 'run', 0, boot(2))).toEqual({ ok: true });
    await counter.started('instance', 'run', 0, boot(1, null));
    expect(await counter.snapshotsInUse()).toEqual(['snap-3']);
    // A controller that doesn't say it changes nothing, and null is a start from an image.
    await counter.heartbeat('instance', 'run', 0);
    expect(await counter.snapshotsInUse()).toEqual(['snap-3']);
    await counter.heartbeat('instance', 'run', 0, boot(4, null));
    expect(await counter.snapshotsInUse()).toEqual([]);
    // Another run's late report doesn't count.
    await counter.heartbeat('instance', 'earlier', 0, boot(5));
    expect(await counter.snapshotsInUse()).toEqual([]);
  });

  it("answers while a heartbeat's usage event is being sent, also after a restart", async () => {
    const { counter, reserve, storage } = makeCounter({ send: () => new Promise(() => {}) });
    await reserve();
    await counter.started('instance', 'run', 0, boot(1));
    vi.advanceTimersByTime(30_000);
    void counter.heartbeat('instance', 'run', 0, boot(1));
    expect(await counter.snapshotsInUse()).toEqual(['snap-1']);
    const restarted = new SandboxConcurrencyCounter({ storage } as never, {} as never);
    Object.assign(restarted, { ctx: { storage } });
    expect(await restarted.snapshotsInUse()).toEqual(['snap-1']);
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

describe('Sandbox receipt storage', () => {
  const DAY = 24 * 60 * 60 * 1000;
  // START is 08:00 UTC on this day.
  const TODAY = Math.floor(START / DAY);
  const LEGACY_KEY = 'controlled-completions-v1';
  const receiptKey = (day: number, id: string, generation: string) =>
    `controlled-receipt-v2:${String(day).padStart(8, '0')}:${JSON.stringify([id, generation])}`;
  const receiptKeys = (data: Map<string, unknown>) =>
    [...data.keys()].filter((key) => key.startsWith('controlled-receipt-v2:')).sort();
  /** The value earlier releases wrote: `[id, generation]` JSON to completion time, oldest first. */
  const legacyCompletions = (count: number, spacing: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, n) => [
        JSON.stringify([instanceId(n), runId(n)]),
        START - (count - n) * spacing,
      ]),
    );

  it('moves a full old completion value into receipts on first touch', async () => {
    const { counter, data, storage, alarm } = makeCounter();
    // About the largest value the old layout could store, spanning three days.
    const legacy = legacyCompletions(770, 5 * 60_000);
    await storage.put(LEGACY_KEY, legacy);
    storage.put.mockClear();

    expect(await counter.reserve('other', 'run', 0, ATTRIBUTION)).toEqual({ ok: true });

    const live = Object.entries(legacy).filter(([, at]) => Math.floor(at / DAY) >= TODAY - 1);
    expect(live).toHaveLength(384);
    expect(data.has(LEGACY_KEY)).toBe(false);
    expect(receiptKeys(data)).toEqual(
      live
        .map(([run, at]) => {
          const [id, generation] = JSON.parse(run) as [string, string];
          return receiptKey(Math.floor(at / DAY), id, generation);
        })
        .sort(),
    );
    expect(data.get(receiptKey(TODAY, instanceId(769), runId(769)))).toBe(START - 5 * 60_000);
    // 384 receipts in batches of at most 128 keys, then the reservation.
    expect(storage.put).toHaveBeenCalledTimes(4);
    expect(alarm()).toBe((TODAY + 1) * DAY);
    // The newest and oldest kept runs stay fenced; the first dropped one is admitted.
    expect(await counter.reserve(instanceId(769), runId(769), 0, ATTRIBUTION)).toEqual(unavailable);
    expect(await counter.reserve(instanceId(386), runId(386), 0, ATTRIBUTION)).toEqual(unavailable);
    expect(await counter.reserve(instanceId(385), runId(385), 0, ATTRIBUTION)).toEqual({
      ok: true,
    });
  });

  it('retries an interrupted migration on the next touch', async () => {
    const { reserve, data, storage } = makeCounter();
    await storage.put(LEGACY_KEY, legacyCompletions(300, 60_000));
    const put = storage.put.getMockImplementation()!;
    let batches = 0;
    storage.put.mockImplementation(async (key, value) => {
      if (typeof key !== 'string' && ++batches === 2) {
        throw new Error('storage unavailable');
      }
      await put(key, value);
    });

    await expect(reserve('other')).rejects.toThrow('storage unavailable');
    expect(data.has(LEGACY_KEY)).toBe(true);
    expect(await reserve('other')).toEqual({ ok: true });
    expect(data.has(LEGACY_KEY)).toBe(false);
    expect(receiptKeys(data)).toHaveLength(300);
    expect(await reserve(instanceId(0), runId(0))).toEqual(unavailable);
  });

  it('arms the sweep when a retried migration on a later day selects no receipts', async () => {
    const { counter, reserve, data, storage, alarm } = makeCounter();
    await storage.put(LEGACY_KEY, legacyCompletions(300, 60_000));
    const put = storage.put.getMockImplementation()!;
    let batches = 0;
    storage.put.mockImplementation(async (key, value) => {
      if (typeof key !== 'string' && ++batches === 2) {
        throw new Error('storage unavailable');
      }
      await put(key, value);
    });
    await expect(reserve('other')).rejects.toThrow('storage unavailable');
    expect(receiptKeys(data)).toHaveLength(128);

    // Retried two days later: every old entry has expired, so none is moved.
    vi.setSystemTime((TODAY + 2) * DAY);
    expect(await reserve('other')).toEqual({ ok: true });
    expect(data.has(LEGACY_KEY)).toBe(false);
    // An alarm is due, so the receipts the first attempt wrote get swept.
    expect(alarm()).toBeLessThanOrEqual((TODAY + 2) * DAY);
    await counter.alarm();
    expect(receiptKeys(data)).toEqual([]);
  });

  it('logs one line per alarm however many stopped runs fail', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { counter, reserve } = makeCounter({
      send: async () => {
        throw new Error('queue unavailable');
      },
    });
    for (const id of ['a', 'b', 'c']) {
      await reserve(id, 'run', 0);
      await counter.started(id, 'run', 0);
    }
    vi.setSystemTime(START + 10_000);
    for (const id of ['a', 'b', 'c']) {
      await expect(counter.stopped(id, 'run')).rejects.toThrow('queue unavailable');
    }
    await counter.alarm();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      '[void/sandbox] final usage for 3 stopped Sandbox runs failed; retrying',
      new Error('queue unavailable'),
    );
    error.mockRestore();
  });

  it('sweeps expired receipts in pages and stops arming once none remain', async () => {
    const { counter, reserve, data, storage, alarm } = makeCounter();
    for (let n = 0; n < 300; n++) {
      await counter.stopped(instanceId(n), runId(n));
    }
    expect(alarm()).toBe((TODAY + 2) * DAY);
    vi.setSystemTime((TODAY + 1) * DAY);
    await counter.stopped('tomorrow', 'run');
    expect(alarm()).toBe((TODAY + 2) * DAY);

    vi.setSystemTime((TODAY + 2) * DAY);
    await counter.alarm();
    expect(receiptKeys(data)).toEqual([receiptKey(TODAY + 1, 'tomorrow', 'run')]);
    expect(alarm()).toBe((TODAY + 3) * DAY);
    expect(await reserve(instanceId(0), runId(0), 0)).toEqual({ ok: true });
    expect(await reserve('tomorrow', 'run', 0)).toEqual(unavailable);

    vi.setSystemTime((TODAY + 3) * DAY);
    storage.setAlarm.mockClear();
    await counter.alarm();
    expect(receiptKeys(data)).toEqual([]);
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  it('fences a stopped run for at least 24 hours', async () => {
    const { counter, reserve } = makeCounter();
    vi.setSystemTime((TODAY + 1) * DAY - 1);
    await counter.stopped('instance', 'run');
    vi.setSystemTime((TODAY + 2) * DAY - 1);
    expect(await reserve()).toEqual(unavailable);
    vi.setSystemTime((TODAY + 2) * DAY);
    expect(await reserve()).toEqual({ ok: true });
  });

  it('brings a retry alarm forward past a later receipt sweep', async () => {
    const { counter, reserve, alarm } = makeCounter({
      send: async () => {
        throw new Error('queue unavailable');
      },
    });
    await counter.stopped('earlier', 'run');
    expect(alarm()).toBe((TODAY + 2) * DAY);
    await reserve();
    await counter.started('instance', 'run', 1);
    vi.setSystemTime(START + 10_000);
    await expect(counter.stopped('instance', 'run')).rejects.toThrow('queue unavailable');
    expect(alarm()).toBe(START + 10_000 + RECONCILE_INTERVAL_MS);
  });

  it('revokes every run of a deployment when one fails, then reports the failure', async () => {
    const failing = new Set<string>();
    const { counter, frames, alarm } = makeCounter({
      send: async ({ event }) => {
        if (failing.has(event.sandboxInstanceId!)) {
          throw new Error('queue unavailable');
        }
      },
    });
    const ids = ['a', 'b', 'c'].map((name) => JSON.stringify(['p', 'deployment-a', name]));
    for (const id of ids) {
      await counter.reserve(id, 'run', 3, ATTRIBUTION);
      await counter.started(id, 'run', 3);
    }
    failing.add(JSON.stringify([ids[0], 'run']));
    vi.setSystemTime(START + 10_000);

    await expect(counter.revokeDeployment('p', 'deployment-a')).rejects.toThrow(
      'queue unavailable',
    );
    expect((await frames()).map((event) => event?.sandboxInstanceId)).toEqual([
      JSON.stringify([ids[1], 'run']),
      JSON.stringify([ids[2], 'run']),
    ]);
    expect(alarm()).toBe(START + 10_000 + RECONCILE_INTERVAL_MS);
    expect(await counter.reserve(ids[1], 'run', 3, ATTRIBUTION)).toEqual(unavailable);
    expect(await counter.heartbeat(ids[0], 'run', 3)).toEqual(unavailable);

    failing.clear();
    await counter.alarm();
    expect(await frames()).toHaveLength(3);
    expect(await counter.reserve(ids[0], 'run', 3, ATTRIBUTION)).toEqual(unavailable);
  });

  it('settles a run once when the alarm races a deployment revoke', async () => {
    let fail = true;
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const { counter, frames } = makeCounter({
      send: async () => {
        if (fail) {
          throw new Error('queue unavailable');
        }
        await blocked;
      },
    });
    const id = JSON.stringify(['p', 'deployment-a', 'instance']);
    await counter.reserve(id, 'run', 1, ATTRIBUTION);
    await counter.started(id, 'run', 1);
    vi.setSystemTime(START + 10_000);
    await expect(counter.stopped(id, 'run')).rejects.toThrow('queue unavailable');

    fail = false;
    const alarm = counter.alarm();
    const revoke = counter.revokeDeployment('p', 'deployment-a');
    unblock();
    await Promise.all([alarm, revoke]);
    expect(await frames()).toMatchObject([
      { sandboxMeteredFrom: START, sandboxMeteredThrough: START + 10_000 },
    ]);
    expect(await counter.reserve('next', 'run', 1, ATTRIBUTION)).toEqual({ ok: true });
  });

  it('admits exactly the capacity under parallel reserves and releases', async () => {
    const { counter, reserve } = makeCounter();
    const first = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map(async (id) => reserve(id, 'run', 3)),
    );
    expect(first).toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
      { ok: false, reason: 'concurrency' },
      { ok: false, reason: 'concurrency' },
    ]);
    const second = await Promise.all([
      ...['a', 'b', 'c'].map(async (id) => counter.stopped(id, 'run')),
      ...['d', 'e', 'f', 'g'].map(async (id) => reserve(id, 'run', 3)),
    ]);
    expect(second).toEqual([
      undefined,
      undefined,
      undefined,
      { ok: true },
      { ok: true },
      { ok: true },
      { ok: false, reason: 'concurrency' },
    ]);
    expect(await reserve('a', 'run', 3)).toEqual(unavailable);
  });

  it('fences only the exact run for ids that look like key separators', async () => {
    const { counter, reserve, data } = makeCounter();
    await counter.stopped('a:b', 'c');
    await counter.stopped('a', '"b');
    await counter.stopped('ü😀\u0000', 'run');
    expect(await reserve('a:b', 'c', 0)).toEqual(unavailable);
    expect(await reserve('a', '"b', 0)).toEqual(unavailable);
    expect(await reserve('ü😀\u0000', 'run', 0)).toEqual(unavailable);
    expect(await reserve('a', 'b:c', 0)).toEqual({ ok: true });
    expect(await reserve('a"', 'b', 0)).toEqual({ ok: true });

    vi.setSystemTime((TODAY + 2) * DAY);
    await counter.alarm();
    expect(receiptKeys(data)).toEqual([]);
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

describe('Sandbox receipts in workerd storage', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('migrates an old value and sweeps expired days with real Durable Object storage', async () => {
    const root = resolve(import.meta.dirname, '../../src');
    // The built @void/deploy-core/async entry and the chunks it imports, at the
    // specifier usage-auth.ts imports.
    const deployCore = resolve(import.meta.dirname, '../../../../../packages/deploy-core/dist');
    const asyncEntry = await readFile(resolve(deployCore, 'async.mjs'), 'utf8');
    const asyncModules = [
      {
        type: 'ESModule' as const,
        path: resolve(root, '@void/deploy-core/async'),
        contents: asyncEntry,
      },
      ...(await Promise.all(
        Array.from(asyncEntry.matchAll(/from "\.\/([^"]+)"/g), async ([, chunk]) => ({
          type: 'ESModule' as const,
          path: resolve(root, '@void/deploy-core', chunk),
          contents: await readFile(resolve(deployCore, chunk), 'utf8'),
        })),
      )),
    ];
    const source = async (name: string) => ({
      type: 'ESModule' as const,
      path: resolve(root, name),
      contents: stripTypeScriptTypes(await readFile(resolve(root, name), 'utf8')),
    });
    const runtime = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-02-12',
        compatibilityFlags: ['nodejs_compat'],
        modulesRoot: root,
        durableObjects: { COUNTER: 'TestCounter' },
        modules: [
          {
            type: 'ESModule',
            path: resolve(root, 'test.mjs'),
            contents: `
import { SandboxConcurrencyCounter } from './sandbox-concurrency-counter.ts';
export class TestCounter extends SandboxConcurrencyCounter {
  put(key, value) { return this.ctx.storage.put(key, value); }
  async keys() { return [...(await this.ctx.storage.list()).keys()]; }
  // alarm() is reserved over RPC.
  sweep() { return this.alarm(); }
}
const DAY = 24 * 60 * 60 * 1000;
const run = (n) => JSON.stringify([JSON.stringify(['proj_aaaaaaaaaaaa', 'dep_bbbbbbbbbbbb', String(n).padStart(64, '0')]), 'run-' + n]);
const day = (offset) => String(Math.floor(Date.now() / DAY) + offset).padStart(8, '0');
export default {
  async fetch(request, env) {
    const counter = env.COUNTER.get(env.COUNTER.idFromName('account:user'));
    const attribution = { projectId: 'proj_aaaaaaaaaaaa', userId: 'user', slug: 'project' };
    const reserve = (n) => counter.reserve(JSON.parse(run(n))[0], 'run-' + n, 0, attribution);
    // 200 live runs and one from three days ago, in the old layout.
    const legacy = { [run(1000)]: Date.now() - 3 * DAY };
    for (let n = 0; n < 200; n++) legacy[run(n)] = Date.now() - n * 1000;
    await counter.put('controlled-completions-v1', legacy);
    // A receipt from two days ago and one from yesterday, in the new layout.
    await counter.put('controlled-receipt-v2:' + day(-2) + ':' + run(2000), 1);
    await counter.put('controlled-receipt-v2:' + day(-1) + ':' + run(3000), 1);
    const migrated = [await reserve(0), await reserve(199), await reserve(1000), await reserve(3000)];
    const beforeSweep = (await counter.keys()).length;
    await counter.sweep();
    return Response.json({
      migrated,
      fencedAfterSweep: await reserve(3000),
      beforeSweep,
      yesterday: day(-1),
      keys: (await counter.keys()).filter((key) => !key.startsWith('controlled-receipt-v2:' + day(0))),
    });
  },
};`,
          },
          // workerd loads these modules as listed and resolves nothing else, so
          // this list (and the stand-in for @void/platform) must match the
          // runtime imports of sandbox-concurrency-counter.ts and its imports.
          {
            type: 'ESModule',
            path: resolve(root, '@void/platform'),
            contents: `export const PLATFORM_USAGE_PROTOCOL_VERSION = ${JSON.stringify(PLATFORM_USAGE_PROTOCOL_VERSION)};`,
          },
          ...asyncModules,
          {
            type: 'ESModule',
            path: resolve(root, '@void/platform/platform-key'),
            contents: stripTypeScriptTypes(
              await readFile(
                resolve(
                  import.meta.dirname,
                  '../../../../../packages/platform/src/platform-key.ts',
                ),
                'utf8',
              ),
            ),
          },
          ...(await Promise.all(
            [
              'sandbox-concurrency-counter.ts',
              'alarm.ts',
              'usage-auth.ts',
              'usage-metered.ts',
              'base64url.ts',
              'cloudflare-read-budget-store.ts',
            ].map(source),
          )),
        ],
      }),
    );
    try {
      const response = await runtime.dispatchFetch('http://localhost/');
      const result = (await response.json()) as { keys: Array<string>; yesterday: string };
      const { yesterday } = result;
      expect(result).toEqual({
        migrated: [unavailable, unavailable, { ok: true }, unavailable],
        fencedAfterSweep: unavailable,
        // 200 receipts, two seeded receipts, the admitted reservation.
        beforeSweep: 203,
        yesterday,
        keys: [
          'controlled-entries-v1',
          ...result.keys.filter((key) => key.startsWith(`controlled-receipt-v2:${yesterday}:`)),
        ],
      });
      expect(result.keys).toContain(
        `controlled-receipt-v2:${yesterday}:${JSON.stringify([JSON.stringify(['proj_aaaaaaaaaaaa', 'dep_bbbbbbbbbbbb', '3000'.padStart(64, '0')]), 'run-3000'])}`,
      );
    } finally {
      await runtime.dispose();
    }
  }, 30_000);
});
