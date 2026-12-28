import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { deadline, sleep } from '@void/deploy-core/async';
import { readPlatformZone } from '@void/platform';
import { SITE_DOMAIN } from '../constants.ts';
import type { ApiEnv } from '../env.ts';
import { OperatorError } from '../operator/common.ts';

const ACTIVE_WAIT_MS = 30_000;
const POLL_MS = 2000;

/** The hostname in the zone that Cloudflare for SaaS sends every custom hostname to. */
export type FallbackOrigin = Readonly<{
  origin: string;
  status: string;
  /** What Cloudflare needs before the hostname can work, such as a proxied DNS record. */
  errors: ReadonlyArray<string>;
}>;

/** The hostname that every custom domain points to. */
export function customDomainTarget(env: Pick<ApiEnv['Bindings'], 'SITE_DOMAIN'>): string {
  return `cname.${env.SITE_DOMAIN ?? SITE_DOMAIN}`;
}

const fallbackOriginPath = (env: Pick<ApiEnv['Bindings'], 'CF_ZONE_ID'>) =>
  apiPath`/zones/${env.CF_ZONE_ID}/custom_hostnames/fallback_origin`;

type FallbackOriginResult = Readonly<{
  origin?: string;
  status?: string;
  errors?: ReadonlyArray<string>;
}> | null;

function toFallbackOrigin(result: FallbackOriginResult): FallbackOrigin | null {
  return result?.origin
    ? { origin: result.origin, status: result.status ?? '', errors: result.errors ?? [] }
    : null;
}

/** The zone's fallback origin, or null when it has none. */
export async function readFallbackOrigin(
  api: CloudflareApi,
  env: Pick<ApiEnv['Bindings'], 'CF_ZONE_ID'>,
): Promise<FallbackOrigin | null> {
  try {
    return toFallbackOrigin(
      await api.request<FallbackOriginResult>('GET', fallbackOriginPath(env)),
    );
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * Make `cname.<domain>` the fallback origin of the platform's zone, and wait until Cloudflare uses
 * it. A zone has one fallback origin for all its custom hostnames, so another one stays as it is and
 * stops the change. Running this again continues where the last run stopped.
 */
export async function ensureFallbackOrigin(
  api: CloudflareApi,
  env: Pick<ApiEnv['Bindings'], 'CF_ZONE_ID' | 'PLATFORM_ZONE' | 'SITE_DOMAIN'>,
  { waitMs = ACTIVE_WAIT_MS, pollMs = POLL_MS }: { waitMs?: number; pollMs?: number } = {},
): Promise<void> {
  const target = customDomainTarget(env);
  let current = await readFallbackOrigin(api, env);
  if (current && current.origin !== target) {
    throw new OperatorError(
      409,
      `The zone ${readPlatformZone(env)?.name ?? 'of the platform'} already has the fallback origin ${current.origin}, so Void didn't change it. Set it to ${target} in the Cloudflare dashboard under SSL/TLS → Custom Hostnames, then try again.`,
      'invalid_state',
    );
  }
  if (!current) {
    current = toFallbackOrigin(
      await api.request<FallbackOriginResult>('PUT', fallbackOriginPath(env), {
        json: { origin: target },
      }),
    );
  }
  using waiting = deadline(waitMs, { reason: () => notActiveError(target, current) });
  while (current?.status !== 'active') {
    await sleep(pollMs, waiting);
    current = await readFallbackOrigin(api, env);
  }
}

/** Says what Cloudflare last answered about the fallback origin. */
function notActiveError(target: string, current: FallbackOrigin | null): OperatorError {
  return new OperatorError(
    409,
    current && current.errors.length > 0
      ? `Cloudflare can't use ${target} as the fallback origin yet: ${current.errors.join(' ')} Custom domains are still off.`
      : `Cloudflare is still setting up ${target} as the fallback origin. Custom domains are still off. Try again in a minute.`,
    'invalid_state',
  );
}
