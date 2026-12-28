import { readPlatformZone } from '@void/platform';
import { SITE_DOMAIN } from './constants.ts';
import type { ApiEnv } from './env.ts';
import { platformServiceHostnames } from './zero-trust/state.ts';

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

/** The platform's zone and application domain. All hostnames in them belong to the platform. */
function platformDomains(env: PlatformAddressEnv): ReadonlyArray<string> {
  return [readPlatformZone(env)?.name, env.SITE_DOMAIN ?? SITE_DOMAIN].filter(
    (domain) => domain !== undefined,
  );
}

/** Every domain and hostname that the platform uses itself. */
export function platformAddresses(env: PlatformAddressEnv): ReadonlyArray<string> {
  return [
    ...platformDomains(env),
    ...(env.EMAIL_SENDER_DOMAIN ? [env.EMAIL_SENDER_DOMAIN] : []),
    ...platformServiceHostnames(env),
  ];
}

/** The platform's zone or application domain, when `hostname` is it or one of its subdomains. */
function platformDomainOf(env: PlatformAddressEnv, hostname: string): string | undefined {
  return platformDomains(env).find(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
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
  return platformDomainOf(env, hostname) !== undefined || platformAddresses(env).includes(hostname);
}

/** Why a project can't add `hostname`, when `isPlatformAddress` is true. */
export function platformAddressMessage(env: PlatformAddressEnv, hostname: string): string {
  const domain = platformDomainOf(env, hostname);
  return domain && domain !== hostname
    ? `${hostname} is a subdomain of ${domain}, which this platform uses. Choose a domain outside ${domain}.`
    : `This platform uses ${hostname} itself. Choose another domain.`;
}
