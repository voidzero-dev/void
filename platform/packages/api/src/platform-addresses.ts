import { readPlatformZone } from '@void/platform';
import { SITE_DOMAIN } from './constants.ts';
import type { ApiEnv } from './env.ts';
import { getPlatformApiUrl } from './platform-identity.ts';

/**
 * Whether `hostname` belongs to the platform, so no project may ever get it. A project with one of
 * these would answer in place of the platform's API, admin pages and sign-in, for everyone.
 *
 * The platform's API can be anywhere in the zone, also above the application domain, so every name
 * in the zone counts.
 */
export function isPlatformAddress(
  env: Pick<
    ApiEnv['Bindings'],
    | 'AUTH_REDIRECT_URI'
    | 'DASHBOARD_URL'
    | 'EMAIL_GATEWAY_ORIGIN'
    | 'EMAIL_SENDER_DOMAIN'
    | 'PLATFORM_APPLICATION'
    | 'PLATFORM_ENV'
    | 'PLATFORM_INSTALLATION_ID'
    | 'PLATFORM_ZONE'
    | 'PROXY_URL'
    | 'SITE_DOMAIN'
  >,
  hostname: string,
): boolean {
  const domains = [env.SITE_DOMAIN ?? SITE_DOMAIN, readPlatformZone(env)?.name];
  if (
    domains.some((domain) => domain && (hostname === domain || hostname.endsWith(`.${domain}`)))
  ) {
    return true;
  }
  const urls = [getPlatformApiUrl(env), env.DASHBOARD_URL, env.PROXY_URL, env.EMAIL_GATEWAY_ORIGIN];
  return (
    hostname === env.EMAIL_SENDER_DOMAIN ||
    urls.some((url) => !!url && hostname === new URL(url).hostname)
  );
}
