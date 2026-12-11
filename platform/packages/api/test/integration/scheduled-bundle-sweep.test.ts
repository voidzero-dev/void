import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { FAST_MAINTENANCE_KEY } from '../../src/fast-maintenance.ts';
import { FAST_CRON, scheduled } from '../../src/index.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const mockCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
});

function bindings(): Parameters<typeof scheduled>[1] {
  return {
    HYPERDRIVE: env.HYPERDRIVE as unknown as Hyperdrive,
    ISR_CACHE: env.ISR_CACHE,
    ROUTING: env.ROUTING,
    STATIC_ASSETS: env.STATIC_ASSETS,
    STATIC_ASSETS_R2: env.STATIC_ASSETS_R2,
    DISPATCH: env.DISPATCH,
    CF_API_TOKEN: env.CF_API_TOKEN,
    CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
    CF_ZONE_ID: env.CF_ZONE_ID,
    JWT_SECRET: env.JWT_SECRET,
    EMAIL_SIGNING_SECRET: env.EMAIL_SIGNING_SECRET,
    PROJECT_SECRET_KEYS_JSON: env.PROJECT_SECRET_KEYS_JSON,
    PROJECT_SECRET_ACTIVE_KEY_VERSION: env.PROJECT_SECRET_ACTIVE_KEY_VERSION,
    USAGE_COUNTER: env.USAGE_COUNTER,
    CRON_SCHEDULER: env.CRON_SCHEDULER,
    ERROR_ALERT_MONITOR: env.ERROR_ALERT_MONITOR,
    SANDBOX_CONCURRENCY_COUNTER: env.SANDBOX_CONCURRENCY_COUNTER,
    SECURITY_SCAN_SCHEDULER: env.SECURITY_SCAN_SCHEDULER,
    BUILD_SCHEDULER: env.BUILD_SCHEDULER,
    BUILD_MANAGER: env.BUILD_MANAGER,
    BUILD_MANAGER_LARGE: env.BUILD_MANAGER_LARGE,
    CRON_FIRES_QUEUE: { send: async () => {}, sendBatch: async () => {} },
  } as unknown as Parameters<typeof scheduled>[1];
}

describe('scheduled() ended deployment bundle sweep', () => {
  it('runs on the hourly tier and not on two-minute ticks', async () => {
    const orphan = 'worker-bundles/prj_scheduled_gone/dpl_gone/modules.json';
    await env.STATIC_ASSETS_R2.put(orphan, '{}');
    await env.ROUTING.put(FAST_MAINTENANCE_KEY, new Date().toISOString());

    await scheduled(
      { cron: FAST_CRON, scheduledTime: Date.now() } as ScheduledController,
      bindings(),
      mockCtx,
    );
    expect(await env.STATIC_ASSETS_R2.head(orphan)).not.toBeNull();

    await scheduled(
      { cron: '0 * * * *', scheduledTime: Date.now() } as ScheduledController,
      bindings(),
      mockCtx,
    );
    expect(await env.STATIC_ASSETS_R2.head(orphan)).toBeNull();
  });
});
