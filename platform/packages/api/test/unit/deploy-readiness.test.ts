import type { Context } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { candidateServesReadiness, probeCandidateReadiness } from '../../src/deploy/readiness.ts';
import type { ApiEnv } from '../../src/env.ts';
import type { DeployLogger } from '../../src/observability/logger.ts';

const logger = { info() {}, warn() {}, error() {} } as unknown as DeployLogger;

function contextAnswering(fetch: (request: Request) => Promise<Response>) {
  const timeouts: Array<number> = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    timeouts.push(ms);
    return timeout(ms);
  });
  const context = {
    env: { DISPATCH: { get: () => ({ fetch }) } },
  } as unknown as Context<ApiEnv>;
  return { context, timeouts };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('probeCandidateReadiness', () => {
  it('returns once the candidate answers ready', async () => {
    const fetch = vi.fn(async () => Response.json({ ready: true }));
    const { context } = contextAnswering(fetch);

    await probeCandidateReadiness({ context, workerName: 'w', logger, deadline: undefined });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('stops retrying before the queued run deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const fetch = vi.fn(async () => new Response('boom', { status: 500 }));
    const { context, timeouts } = contextAnswering(fetch);

    // 4 s left: attempts after 0, 1 and 3 s; the next 4 s wait would pass the deadline.
    const probe = probeCandidateReadiness({
      context,
      workerName: 'w',
      logger,
      deadline: Date.now() + 4000,
    });
    const settled = expect(probe).rejects.toThrow(
      'worker readiness probe failed: new worker not reachable after retries (last readiness response was HTTP 500: boom; the deploy ran out of time for another attempt).',
    );
    await vi.runAllTimersAsync();
    await settled;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(timeouts).toEqual([4000, 3000, 1000]);
  });
});

describe('candidateServesReadiness', () => {
  it.each([
    [{ type: 'void' }, true],
    [{}, true],
    [{ type: 'framework' }, false],
    [{ framework: 'astro' }, false],
    [{ type: 'framework', schedules: [{ cron: '* * * * *' }] }, true],
    [{ type: 'framework', queues: [{ name: 'q' }] }, true],
    [{ type: 'framework', migrations: { dialect: 'sqlite', pending: 0 } }, true],
    [{ type: 'spa' }, false],
  ])('%j -> %s', (manifest, expected) => {
    expect(
      candidateServesReadiness({ version: 3, bindings: {}, ...manifest } as Parameters<
        typeof candidateServesReadiness
      >[0]),
    ).toBe(expected);
  });
});
