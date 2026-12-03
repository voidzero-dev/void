import type { ConfigEnv, UserConfig } from 'vite';
import { expect, it } from 'vite-plus/test';
import {
  DEFAULT_WORKER_ENVIRONMENT_NAME as worker,
  createDefaultWorkerEnvironmentPlugin,
} from '../../src/plugin-worker-environment.ts';

function workerDevConfig(config: UserConfig) {
  const hook = createDefaultWorkerEnvironmentPlugin().config as (
    config: UserConfig,
    env: ConfigEnv,
  ) => UserConfig;
  return hook(config, { command: 'serve', mode: 'development' }).environments?.[worker]?.dev;
}

it('pre-transforms the dev Worker static imports unless the app turns that off', () => {
  expect(workerDevConfig({})?.preTransformRequests).toBe(true);
  expect(
    workerDevConfig({ environments: { [worker]: { dev: { preTransformRequests: false } } } })
      ?.preTransformRequests,
  ).toBe(false);
});
