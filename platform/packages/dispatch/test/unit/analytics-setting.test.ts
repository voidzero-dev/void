import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  ANALYTICS_SETTING_DEADLINE_MS,
  clearAnalyticsSettingCache,
  readAnalyticsSetting,
} from '../../src/analytics-setting.ts';

function kv(get: () => Promise<string | null>) {
  return { get: vi.fn(get) } as unknown as KVNamespace & { get: ReturnType<typeof vi.fn> };
}

describe('readAnalyticsSetting', () => {
  beforeEach(() => {
    clearAnalyticsSettingCache();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearAnalyticsSettingCache();
  });

  it('settles with the KV answer and clears its deadline timer', async () => {
    const read = readAnalyticsSetting(
      kv(async () => null),
      'proj_fast',
    );
    await expect(read.done).resolves.toBe(true);
    expect(read.enabled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts a read still pending at the deadline as off, without caching it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const routing = kv(() => new Promise<string | null>(() => {}));
    const read = readAnalyticsSetting(routing, 'proj_stalled');
    expect(read.enabled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(ANALYTICS_SETTING_DEADLINE_MS - 1);
    expect(read.enabled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(read.done).resolves.toBe(false);
    expect(read.enabled).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    // The timeout is not remembered: the next request reads KV again.
    readAnalyticsSetting(routing, 'proj_stalled');
    expect(routing.get).toHaveBeenCalledTimes(2);
  });

  it('keeps the timed-out answer for this request and caches a late KV answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let release!: (value: string | null) => void;
    const routing = kv(
      () =>
        new Promise<string | null>((resolve) => {
          release = resolve;
        }),
    );
    const read = readAnalyticsSetting(routing, 'proj_late');
    await vi.advanceTimersByTimeAsync(ANALYTICS_SETTING_DEADLINE_MS);
    release(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(read.enabled).toBe(false);
    await expect(read.done).resolves.toBe(false);

    const next = readAnalyticsSetting(routing, 'proj_late');
    expect(next.enabled).toBe(true);
    expect(routing.get).toHaveBeenCalledOnce();
  });
});
