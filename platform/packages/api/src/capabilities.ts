import { readPlatformCapability } from '@void/platform';
import type { PlatformCapabilities } from '@void/platform';
import type { Context, MiddlewareHandler } from 'hono';
import { apiError } from './api-error.ts';
import type { ApiEnv } from './env.ts';

const HOSTED_CAPABILITIES: PlatformCapabilities = {
  ai: true,
  customDomains: true,
  email: true,
  githubActions: true,
  githubOAuth: true,
  googleOAuth: true,
  managedBuilds: true,
  sandbox: true,
  // The admin Security page turns scanning on (Scan defaults to Off).
  securityAudits: true,
  flagship: false,
  images: false,
  artifacts: false,
};

const CAPABILITY_NAMES = Object.keys(HOSTED_CAPABILITIES) as Array<keyof PlatformCapabilities>;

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
  const record = parsed as Record<string, unknown>;
  const capabilities: Partial<Record<keyof PlatformCapabilities, boolean>> = {};
  for (const name of CAPABILITY_NAMES) {
    // Older installers leave optional capabilities out; missing means off.
    const value = readPlatformCapability(record, name);
    if (typeof value !== 'boolean') {
      throw new Error(`PLATFORM_CAPABILITIES.${name} must be a boolean.`);
    }
    capabilities[name] = value;
  }
  return capabilities as PlatformCapabilities;
}

/** The `securityAudits` capability; unreadable capabilities count as off. */
export function securityAuditsEnabled(env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES'>) {
  try {
    return getPlatformCapabilities(env).securityAudits;
  } catch {
    return false;
  }
}

/** The standard 501 body of a route whose capability is off. */
const CAPABILITY_LABELS: Partial<Record<keyof PlatformCapabilities, string>> = {
  ai: 'Workers AI',
  flagship: 'feature flags',
  images: 'Cloudflare Images',
  artifacts: 'Cloudflare Artifacts',
  sandbox: 'sandbox deployments',
  securityAudits: 'security audits',
};

export function capabilityUnavailable(
  context: Context<ApiEnv>,
  capability: keyof PlatformCapabilities,
) {
  return apiError(
    context,
    501,
    'capability_unavailable',
    `This Void platform does not enable ${CAPABILITY_LABELS[capability] ?? capability}.`,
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
