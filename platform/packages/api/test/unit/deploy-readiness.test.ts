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
  const spa = (runWorkerFirst?: boolean | Array<string>) => ({
    assetConfig: {
      not_found_handling: 'single-page-application',
      ...(runWorkerFirst === undefined ? {} : { run_worker_first: runWorkerFirst }),
    },
  });
  const cron = { schedules: [{ cron: '* * * * *' }] };
  it.each([
    [{ type: 'void' }, null, true],
    [{}, null, true],
    [{ type: 'framework' }, null, false],
    [{ framework: 'astro' }, null, false],
    [{ type: 'framework', ...cron }, '0.7.7', true],
    // CLIs before 0.7.2 send no version header.
    [{ type: 'framework', ...cron }, null, false],
    [{ type: 'framework', migrations: { dialect: 'sqlite', pending: 0 } }, null, false],
    // Pending migrations were always probed first.
    [{ type: 'framework', migrations: { dialect: 'sqlite', pending: 1 } }, null, true],
    [{ type: 'void', ...spa(), migrations: { dialect: 'sqlite', pending: 1 } }, '0.10.4', true],
    [{ type: 'void' }, '0.7.0', true],
    // A queue-only wrapper answers /__void/ready from CLI 0.20.0.
    [{ type: 'framework', queues: [{ name: 'q' }] }, '0.10.13', false],
    [{ type: 'framework', queues: [{ name: 'q' }] }, '0.20.0', true],
    [{ type: 'framework', ...cron, queues: [{ name: 'q' }] }, '0.10.13', true],
    [{ type: 'framework', migrations: { dialect: 'sqlite', pending: 0 } }, '0.7.7', true],
    // Framework wrappers answer /__void/ready from CLI 0.7.7.
    [{ type: 'framework', ...cron }, '0.7.5', false],
    [{ type: 'spa' }, null, false],
    // CLIs before 0.10.5 left /__void/* out of the SPA worker-first list.
    [{ type: 'void', ...spa() }, '0.10.4', false],
    [{ type: 'void', ...spa(['/api', '/api/*']) }, '0.10.4', false],
    [{ type: 'void', ...spa(['/api', '/api/*', '/__void', '/__void/*']) }, null, true],
    [{ type: 'void', ...spa(['/*', '!/__void/*']) }, null, false],
    [{ type: 'void', ...spa(true) }, null, true],
    [
      { type: 'void', assetConfig: { not_found_handling: 'none', run_worker_first: ['/**'] } },
      null,
      true,
    ],
    [{ type: 'void', assetConfig: { not_found_handling: '404-page' } }, null, true],
  ])('%j from CLI %s -> %s', (manifest, cliVersion, expected) => {
    expect(
      candidateServesReadiness(
        { version: 3, bindings: {}, ...manifest } as Parameters<typeof candidateServesReadiness>[0],
        cliVersion,
      ),
    ).toBe(expected);
  });
});
