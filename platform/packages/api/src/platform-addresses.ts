import { readPlatformZone } from '@void/platform';
import { SITE_DOMAIN } from './constants.ts';
import type { ApiEnv } from './env.ts';
import { urlHostnames } from './zero-trust/state.ts';

type PlatformAddressEnv = Pick<
  ApiEnv['Bindings'],
  | 'AUTH_REDIRECT_URI'
  | 'DASHBOARD_URL'
  | 'EMAIL_GATEWAY_ORIGIN'
  | 'EMAIL_SENDER_DOMAIN'
  | 'PLATFORM_APPLICATION'
  | 'PLATFORM_ZONE'
  | 'PROXY_URL'
  | 'SITE_DOMAIN'
>;

/** The platform's zone or application domain, when `hostname` is it or one of its subdomains. */
function platformDomainOf(env: PlatformAddressEnv, hostname: string): string | undefined {
  return [readPlatformZone(env)?.name, env.SITE_DOMAIN ?? SITE_DOMAIN].find(
    (domain) => domain && (hostname === domain || hostname.endsWith(`.${domain}`)),
  );
}

/**
 * Whether the platform uses `hostname` itself, so no project may have it. A project with such a
 * hostname would receive the requests of the platform's API, admin pages or sign-in.
 *
 * The API's hostname can be anywhere in the zone, also outside the application domain, so this
 * includes every hostname in the zone.
 */
export function isPlatformAddress(env: PlatformAddressEnv, hostname: string): boolean {
  return (
    platformDomainOf(env, hostname) !== undefined ||
    hostname === env.EMAIL_SENDER_DOMAIN ||
    urlHostnames([
      env.AUTH_REDIRECT_URI,
      env.DASHBOARD_URL,
      env.PROXY_URL,
      env.EMAIL_GATEWAY_ORIGIN,
    ]).includes(hostname)
  );
}

/** Why a project can't add `hostname`, when `isPlatformAddress` is true. */
export function platformAddressMessage(env: PlatformAddressEnv, hostname: string): string {
  const domain = platformDomainOf(env, hostname);
  return domain && domain !== hostname
    ? `${hostname} is a subdomain of ${domain}, which this platform uses. Choose a domain outside ${domain}.`
    : `This platform uses ${hostname} itself. Choose another domain.`;
}
