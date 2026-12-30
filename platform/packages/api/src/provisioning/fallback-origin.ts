import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { deadline, sleep, within } from '@void/deploy-core/async';
import { readPlatformZone } from '@void/platform';
import { SITE_DOMAIN } from '../constants.ts';
import type { ApiEnv } from '../env.ts';
import { OperatorError, previewChangedError } from '../operator/common.ts';

const ACTIVE_WAIT_MS = 30_000;
const POLL_MS = 2000;

/**
 * What Cloudflare says about the zone's fallback origin, the one hostname that Cloudflare for SaaS
 * sends every custom hostname to. Custom domains only work while it is `active`.
 */
export type FallbackOriginState = Readonly<
  | { kind: 'none' }
  /** The platform's own hostname, which Cloudflare uses. */
  | { kind: 'active' }
  /** The platform's own hostname. The reason is what Cloudflare still needs, when it says. */
  | { kind: 'setting-up' | 'failed'; reason: string | null }
  /** Another service's hostname, which Void doesn't replace. */
  | { kind: 'other'; origin: string }
  /** Cloudflare didn't say. */
  | { kind: 'unknown' }
>;

/** The hostname that every custom domain points to. */
export function customDomainTarget(env: Pick<ApiEnv['Bindings'], 'SITE_DOMAIN'>): string {
  return `cname.${env.SITE_DOMAIN ?? SITE_DOMAIN}`;
}

/** What a preview says when the platform would set the fallback origin, and a confirmation repeats. */
export function setFallbackOriginWork(env: Pick<ApiEnv['Bindings'], 'SITE_DOMAIN'>): string {
  return `sets ${customDomainTarget(env)} as the zone's fallback origin`;
}

const fallbackOriginPath = (env: Pick<ApiEnv['Bindings'], 'CF_ZONE_ID'>) =>
  apiPath`/zones/${env.CF_ZONE_ID}/custom_hostnames/fallback_origin`;

type FallbackOriginResult = Readonly<{
  origin?: string;
  status?: string;
  errors?: ReadonlyArray<string>;
}> | null;

/** Cloudflare's code for a zone without a fallback origin, which it sends with a 404. */
const NO_FALLBACK_ORIGIN = 1551;

function toFallbackOriginState(target: string, result: FallbackOriginResult): FallbackOriginState {
  if (!result?.origin || !result.status) {
    throw new TypeError("Cloudflare's response doesn't say what the fallback origin is.");
  }
  const { origin, status, errors = [] } = result;
  if (origin !== target) {
    return { kind: 'other', origin };
  }
  if (status === 'active') {
    return { kind: 'active' };
  }
  return {
    kind: status === 'initializing' || status === 'pending_deployment' ? 'setting-up' : 'failed',
    reason: errors.length > 0 ? toSentences(errors) : null,
  };
}

/** Cloudflare's messages in one text. Some end with a period and some don't. */
export function toSentences(messages: ReadonlyArray<string>): string {
  return messages.map((message) => `${message.trim().replace(/\.$/, '')}.`).join(' ');
}

/**
 * Throws unless Cloudflare says what the fallback origin is, or that there is none. The setting is for
 * every custom hostname in the zone, so any other 404 or an incomplete response must not make Void
 * replace another service's.
 */
export async function readFallbackOriginState(
  api: CloudflareApi,
  env: Pick<ApiEnv['Bindings'], 'CF_ZONE_ID' | 'SITE_DOMAIN'>,
  signal?: AbortSignal,
): Promise<FallbackOriginState> {
  try {
    return toFallbackOriginState(
      customDomainTarget(env),
      await api.request<FallbackOriginResult>('GET', fallbackOriginPath(env), { signal }),
    );
  } catch (error) {
    if (
      error instanceof CloudflareApiError &&
      error.status === 404 &&
      error.code === NO_FALLBACK_ORIGIN
    ) {
      return { kind: 'none' };
    }
    throw error;
  }
}

/**
 * Make `cname.<domain>` the fallback origin of the platform's zone, and wait until Cloudflare uses
 * it. A zone has one fallback origin for all its custom hostnames, so another one stays as it is and
 * stops the change. Running this again continues where the last run stopped, and tries again after
 * Cloudflare gave up. Returns whether it had to set the fallback origin.
 */
export async function ensureFallbackOrigin(
  api: CloudflareApi,
  env: Pick<ApiEnv['Bindings'], 'CF_ZONE_ID' | 'PLATFORM_ZONE' | 'SITE_DOMAIN'>,
  {
    isFeatureOn,
    canSet,
    waitMs = ACTIVE_WAIT_MS,
    pollMs = POLL_MS,
  }: {
    isFeatureOn: boolean;
    /** Whether an administrator confirmed that Void sets it. Without that, it only waits for it. */
    canSet: boolean;
    waitMs?: number;
    pollMs?: number;
  },
): Promise<boolean> {
  const target = customDomainTarget(env);
  let state = await readFallbackOriginState(api, env);
  if (state.kind === 'other') {
    throw fallbackOriginError(env, state, isFeatureOn);
  }
  const mustSet = state.kind === 'none' || state.kind === 'failed';
  if (mustSet && !canSet) {
    throw previewChangedError([`this now also ${setFallbackOriginWork(env)}`]);
  }
  if (mustSet) {
    state = toFallbackOriginState(
      target,
      await api.request<FallbackOriginResult>('PUT', fallbackOriginPath(env), {
        json: { origin: target },
      }),
    );
  }
  using waiting = deadline(waitMs, { reason: () => fallbackOriginError(env, state, isFeatureOn) });
  while (state.kind !== 'active') {
    await sleep(pollMs, waiting);
    // A check can take longer than what is left of the wait.
    state = await within(waiting, (signal) => readFallbackOriginState(api, env, signal));
  }
  return mustSet;
}

/** Says why custom domains can't use the fallback origin, and what to do. */
export function fallbackOriginError(
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_ZONE' | 'SITE_DOMAIN'>,
  state: FallbackOriginState,
  isFeatureOn: boolean,
): OperatorError {
  const target = customDomainTarget(env);
  const feature = customDomainsWithoutOrigin(env, isFeatureOn);
  if (state.kind === 'other') {
    const zone = readPlatformZone(env)?.name ?? 'the zone';
    return new OperatorError(
      409,
      `The fallback origin of ${zone} is ${state.origin}, so Void didn't change it. ${feature} Another service probably uses ${state.origin}. If you change the fallback origin, Cloudflare sends that service's requests to Void. Change it only if nothing uses it anymore: set it to ${target} in the Cloudflare dashboard under SSL/TLS → Custom Hostnames, then try again.`,
      'invalid_state',
    );
  }
  const reason = 'reason' in state ? state.reason : null;
  return new OperatorError(
    409,
    reason
      ? `Cloudflare can't use ${target} as the fallback origin yet: ${reason} ${feature} Check that ${target} has a proxied DNS record, such as an AAAA record that points to 100::, then try again.`
      : state.kind === 'failed'
        ? `Cloudflare couldn't set up ${target} as the fallback origin. ${feature} Try again.`
        : `Cloudflare is still setting up ${target} as the fallback origin. ${feature} Try again in a minute.`,
    'invalid_state',
    // A hostname that Cloudflare refused at once isn't in what it says about the zone afterwards.
    { fallbackOrigin: state },
  );
}

/** What a missing fallback origin means for the feature, for every message about one. */
export function customDomainsWithoutOrigin(
  env: Pick<ApiEnv['Bindings'], 'SITE_DOMAIN'>,
  isFeatureOn: boolean,
): string {
  return isFeatureOn
    ? `Custom domains stay on, but don't work without the fallback origin ${customDomainTarget(env)}.`
    : 'Custom domains are still off.';
}
