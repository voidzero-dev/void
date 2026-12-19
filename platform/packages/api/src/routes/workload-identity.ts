import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import type { ApiEnv } from '../env.ts';
import {
  parseWorkloadIdentityKeys,
  WORKLOAD_IDENTITY_JWKS_MAX_AGE_SECONDS,
  workloadIdentityJwks,
} from '../workload-identity.ts';
import type { WorkloadIdentityKeys } from '../workload-identity.ts';

/** The OIDC issuer for project workload identity (design record 0107), mounted at `/oidc`. */
const app = new Hono<ApiEnv>();

function configured(
  context: Context<ApiEnv>,
): { issuer: string; keys: WorkloadIdentityKeys } | Response {
  const issuer = context.env.WORKLOAD_IDENTITY_ISSUER;
  let keys: WorkloadIdentityKeys | null;
  try {
    keys = parseWorkloadIdentityKeys(context.env);
  } catch (error) {
    console.error('[workload-identity] invalid key configuration:', error);
    return apiError(
      context,
      503,
      'workload_identity_unavailable',
      'Workload identity keys are misconfigured.',
    );
  }
  if (!keys || !issuer) {
    return apiError(
      context,
      404,
      'not_found',
      'This Void platform does not enable workload identity.',
    );
  }
  return { issuer, keys };
}

function cacheable(context: Context<ApiEnv>): void {
  context.header('Cache-Control', `public, max-age=${WORKLOAD_IDENTITY_JWKS_MAX_AGE_SECONDS}`);
}

app.get('/.well-known/openid-configuration', (context) => {
  const config = configured(context);
  if (config instanceof Response) {
    return config;
  }
  cacheable(context);
  return context.json({
    issuer: config.issuer,
    jwks_uri: `${config.issuer}/.well-known/jwks.json`,
    response_types_supported: ['id_token'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    claims_supported: ['iss', 'sub', 'aud', 'iat', 'nbf', 'exp', 'jti'],
  });
});

app.get('/.well-known/jwks.json', (context) => {
  const config = configured(context);
  if (config instanceof Response) {
    return config;
  }
  cacheable(context);
  return context.json(workloadIdentityJwks(config.keys));
});

export default app;
