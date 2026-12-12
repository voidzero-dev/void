import type { DeployManifest } from '@void/deploy-core';
import { describe, expect, it } from 'vite-plus/test';
import { candidateServesReadiness } from '../../src/deploy/migrate-worker.ts';

describe('candidateServesReadiness', () => {
  it.each([
    { type: 'void' },
    { type: 'framework', schedules: [{ name: 'daily', cron: '0 0 * * *' }] },
  ] satisfies Array<Pick<DeployManifest, 'type' | 'schedules'>>)(
    'skips legacy manifests even when the type or schedules suggest a wrapper',
    (fields) => {
      expect(candidateServesReadiness({ version: 3, bindings: {}, ...fields })).toBe(false);
    },
  );

  it.each([
    [undefined, false],
    [['/api', '/api/*'], false],
    [['/api', '/api/*', '/__void', '/__void/*'], true],
    [['/*', '!/__void/*'], false],
    [true, true],
  ] as const)('checks whether the SPA routes %j to the Worker', (workerFirst, expected) => {
    const manifest: DeployManifest = {
      version: 3,
      bindings: {},
      workerReadiness: true,
      assetConfig: {
        not_found_handling: 'single-page-application',
        run_worker_first:
          typeof workerFirst === 'boolean' || workerFirst === undefined
            ? workerFirst
            : [...workerFirst],
      },
    };
    expect(candidateServesReadiness(manifest)).toBe(expected);
  });

  it('checks a marked Worker without an SPA fallback', () => {
    expect(candidateServesReadiness({ version: 3, bindings: {}, workerReadiness: true })).toBe(
      true,
    );
  });
});
