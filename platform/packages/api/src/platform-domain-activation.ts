import type { Context } from 'hono';
import { apiError } from './api-error.ts';
import type { ApiEnv } from './env.ts';
import { hasInstallerProbe } from './platform-probe.ts';
import {
  parseZeroTrustApplicationTarget,
  ZeroTrustConfigurationError,
} from './zero-trust/configuration.ts';
import { ZeroTrustUnavailableError } from './zero-trust/errors.ts';
import { activatePlatformApplication } from './zero-trust/installation.ts';

/** Final installer handoff; only the service may publish application routing. */
export async function platformDomainActivation(context: Context<ApiEnv>): Promise<Response> {
  if (
    !hasInstallerProbe(context.req.raw, context.env) ||
    !context.env.PLATFORM_APPLICATION ||
    !context.env.PLATFORM_INSTALLATION_ID
  ) {
    return apiError(context, 404, 'route_not_found', 'This route does not exist.');
  }
  let target;
  try {
    const body = await context.req.json<{ application: unknown }>();
    target = parseZeroTrustApplicationTarget(body.application);
  } catch {
    return apiError(
      context,
      400,
      'invalid_application_target',
      'Invalid application domain target.',
    );
  }
  try {
    const result = await activatePlatformApplication(context.env, context.get('db'), target);
    return context.json(
      { ok: true, installationId: context.env.PLATFORM_INSTALLATION_ID, ...result },
      result.ready ? 200 : 202,
    );
  } catch (error) {
    if (error instanceof ZeroTrustConfigurationError) {
      return apiError(context, 409, 'zero_trust_configuration_invalid', error.message);
    }
    if (error instanceof ZeroTrustUnavailableError) {
      return apiError(context, error.status, 'zero_trust_unavailable', error.message);
    }
    console.error('[platform] application domain activation failed', error);
    return apiError(
      context,
      503,
      'domain_protection_not_ready',
      'Application domain protection is not ready. Retry domain setup.',
    );
  }
}
