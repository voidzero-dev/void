import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { R2CallBudget } from '../../src/concurrency.ts';
import { InvocationBudget } from '../../src/invocation-budget.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('InvocationBudget', () => {
  it('aborts once its time runs out, with its reason', async () => {
    vi.useFakeTimers({ now: 0 });
    const reason = new Error('out of time');
    const budget = new InvocationBudget(1000, { reason: () => reason });
    expect(budget.endsAt).toBe(1000);
    await vi.advanceTimersByTimeAsync(400);
    expect(budget.remainingMs()).toBe(600);
    await vi.advanceTimersByTimeAsync(600);
    expect(budget.signal.reason).toBe(reason);
    expect(budget.remainingMs()).toBe(0);
  });

  it('never ends for a non-finite time, and has ended for none', () => {
    const forever = new InvocationBudget(Infinity);
    expect(forever.endsAt).toBeUndefined();
    expect(forever.remainingMs()).toBe(Infinity);
    expect(forever.signal.aborted).toBe(false);
    expect(new InvocationBudget(0).signal.aborted).toBe(true);
  });

  it('gives a share its own end and reason, and the parent’s when that comes first', async () => {
    vi.useFakeTimers({ now: 0 });
    const parentReason = new Error('run over');
    const parent = new InvocationBudget(1000, { reason: () => parentReason });
    const short = parent.share(300, () => new Error('share over'));
    const long = parent.share(5000, () => new Error('never seen'));
    expect([short.endsAt, long.endsAt]).toEqual([300, 1000]);
    await vi.advanceTimersByTimeAsync(300);
    expect(short.signal.reason).toEqual(new Error('share over'));
    expect(parent.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(700);
    expect(long.signal.reason).toBe(parentReason);
    expect(parent.share(100).signal.reason).toBe(parentReason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares its R2 calls with every share', () => {
    const r2 = new R2CallBudget(10);
    const budget = new InvocationBudget(1000, { r2 });
    expect(budget.share(10).r2).toBe(r2);
    expect(new InvocationBudget(1000).r2.limit).toBeGreaterThan(0);
  });
});
