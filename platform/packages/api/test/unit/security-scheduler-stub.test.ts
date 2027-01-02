import { expect, it, vi } from 'vite-plus/test';
import { getPlatformCapabilities } from '../../src/capabilities.ts';
import { SecurityScanScheduler } from '../../src/security/scheduler.ts';

// I13: with the capability off the scheduler class ships idle and uses no resource.
it('does no work and uses no resource when the alarm fires with the capability off', async () => {
  const storage = { getAlarm: vi.fn(async () => null), setAlarm: vi.fn(async () => {}) };
  const env = new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, key) {
        // A platform that isn't installed has no settings to read. Reading them returns this object
        // from an async function, which looks for `then`.
        if (key === 'PLATFORM_INSTALLATION_ID' || key === 'then') {
          return undefined;
        }
        if (key !== 'PLATFORM_CAPABILITIES') {
          throw new Error(`unexpected binding ${String(key)}`);
        }
        return JSON.stringify({ ...getPlatformCapabilities({}), securityAudits: false });
      },
    },
  );
  const scheduler = new SecurityScanScheduler(
    { storage } as unknown as DurableObjectState,
    env as never,
  );
  await expect(scheduler.alarm()).resolves.toBeUndefined();
  expect(storage.setAlarm).not.toHaveBeenCalled();
});
