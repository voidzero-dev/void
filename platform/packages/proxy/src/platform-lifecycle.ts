// Keep these wire values aligned with @void/platform. This private runtime is
// bundled into that package, but must not import the package being built.
export const PLATFORM_DISABLED_KEY = '__void/platform/disabled/v1';
export const PLATFORM_DISABLED_VALUE = 'disabled';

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
    (!!env.PLATFORM_INSTALLATION_ID &&
      (await env.ROUTING.get(PLATFORM_DISABLED_KEY)) === PLATFORM_DISABLED_VALUE)
  );
}
