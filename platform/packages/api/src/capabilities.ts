import {
  mapPlatformCapabilities,
  PLATFORM_CAPABILITY_NAMES,
  PLATFORM_FEATURES,
  platformFeatureOffMessage,
  readPlatformCapabilities,
} from '@void/platform';
import type { PlatformCapabilities, PlatformDeployCapability } from '@void/platform';
import type { Context, MiddlewareHandler } from 'hono';
import { apiError } from './api-error.ts';
import type { ApiEnv } from './env.ts';

const HOSTED_CAPABILITIES: PlatformCapabilities = mapPlatformCapabilities(
  (name) => PLATFORM_FEATURES[name].hosted,
);

export function getPlatformCapabilities(
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES'>,
): PlatformCapabilities {
  if (!env.PLATFORM_CAPABILITIES) {
    return HOSTED_CAPABILITIES;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.PLATFORM_CAPABILITIES) as unknown;
  } catch {
    throw new Error('PLATFORM_CAPABILITIES must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PLATFORM_CAPABILITIES must be an object.');
  }
  // Older installers leave optional capabilities out; missing means off.
  return readPlatformCapabilities(parsed as Record<string, unknown>, 'PLATFORM_CAPABILITIES');
}

/**
 * The capability fields of the deploy `/capabilities` response: each feature with a
 * `deployCapability` reports whether this installation enables it.
 */
export function deployCapabilities(
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES'>,
): Partial<Record<PlatformDeployCapability, boolean>> {
  const capabilities = getPlatformCapabilities(env);
  const fields: Partial<Record<PlatformDeployCapability, boolean>> = {};
  for (const name of PLATFORM_CAPABILITY_NAMES) {
    const field = PLATFORM_FEATURES[name].deployCapability;
    if (field) {
      fields[field] = capabilities[name] === true;
    }
  }
  return fields;
}

/** The `securityAudits` capability; unreadable capabilities count as off. */
export function securityAuditsEnabled(env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES'>) {
  try {
    return getPlatformCapabilities(env).securityAudits;
  } catch {
    return false;
  }
}

/** The standard 501 answer of a route whose capability is off, with who can turn it on and how. */
export function capabilityUnavailable(
  context: Context<ApiEnv>,
  capability: keyof PlatformCapabilities,
) {
  return apiError(
    context,
    501,
    'capability_unavailable',
    platformFeatureOffMessage(capability, context.env.PLATFORM_INSTALLATION_ID),
    { capability },
  );
}

export function capabilityMiddleware(
  capability: keyof PlatformCapabilities,
): MiddlewareHandler<ApiEnv> {
  return async (context, next) => {
    if (!getPlatformCapabilities(context.env)[capability]) {
      return capabilityUnavailable(context, capability);
    }
    await next();
  };
}
