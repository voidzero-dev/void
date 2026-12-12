import { describe, expect, it } from 'vite-plus/test';
import { candidateServesReadiness } from '../../src/deploy/migrate-worker.ts';

describe('candidateServesReadiness', () => {
  const spa = (runWorkerFirst?: boolean | Array<string>) => ({
    assetConfig: {
      not_found_handling: 'single-page-application',
      ...(runWorkerFirst === undefined ? {} : { run_worker_first: runWorkerFirst }),
    },
  });
  const cron = { schedules: [{ cron: '* * * * *' }] };
  it.each([
    [{ type: 'void' }, null, false],
    [{}, null, false],
    [{ type: 'framework' }, null, false],
    [{ framework: 'astro' }, null, false],
    [{ type: 'framework', ...cron }, '0.7.7', true],
    // CLIs before 0.7.2 send no version header.
    [{ type: 'framework', ...cron }, null, false],
    [{ type: 'framework', migrations: { dialect: 'sqlite', pending: 0 } }, null, false],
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
    [{ type: 'void', ...spa(['/api', '/api/*', '/__void', '/__void/*']) }, '0.10.5', true],
    [{ type: 'void', ...spa(['/*', '!/__void/*']) }, '0.10.5', false],
    [{ type: 'void', ...spa(true) }, '0.10.5', true],
    [
      { type: 'void', assetConfig: { not_found_handling: 'none', run_worker_first: ['/**'] } },
      '0.10.5',
      true,
    ],
    [{ type: 'void', assetConfig: { not_found_handling: '404-page' } }, '0.10.5', true],
  ])('%j from CLI %s -> %s', (manifest, cliVersion, expected) => {
    expect(
      candidateServesReadiness(
        { version: 3, bindings: {}, ...manifest } as Parameters<typeof candidateServesReadiness>[0],
        cliVersion,
      ),
    ).toBe(expected);
  });
});
