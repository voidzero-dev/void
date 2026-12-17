import { PlatformHeader } from '@void/edge/platform-headers';
import { checkVoidCredential } from '@void/edge/void-header-strip';
import type { ApiEnv } from './env.ts';

/**
 * Whether the request carries the installer's health probe token, compared in constant time. A
 * platform without one accepts no probe.
 */
export function hasInstallerProbe(
  request: Request,
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_HEALTH_PROBE_TOKEN'>,
): boolean {
  return checkVoidCredential(
    request.headers,
    PlatformHeader.ProbeAuth,
    env.PLATFORM_HEALTH_PROBE_TOKEN,
  );
}
