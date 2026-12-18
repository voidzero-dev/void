import { platformDisabled } from '@voidcloud/api/platform-gate';

/** Staging, a sandbox drain and `void platform disable` all stop tenant traffic. */
export async function isPlatformDisabled(
  env: Readonly<{
    PLATFORM_TRAFFIC_STATE?: string;
    PLATFORM_INSTALLATION_ID?: string;
    ROUTING: Pick<KVNamespace, 'get'>;
  }>,
): Promise<boolean> {
  return (
    env.PLATFORM_TRAFFIC_STATE === 'staging' ||
    env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
    (await platformDisabled(env))
  );
}
