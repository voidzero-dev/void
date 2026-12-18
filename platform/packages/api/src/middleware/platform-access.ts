import type { MiddlewareHandler } from 'hono';
import { apiError } from '../api-error.ts';
import { platformAccessVerifier } from '../auth/access.ts';
import { readAuthSettings } from '../auth/configuration.ts';
import { readLegacyBearer } from '../auth/legacy-jwt.ts';
import { CREDENTIAL_BEARER_PREFIX } from '../auth/project-credentials.ts';
import type { ApiEnv } from '../env.ts';
import { isProjectId } from '../id.ts';
import { hasInstallerProbe } from '../platform-probe.ts';
import { isWorkloadIdentityDiscoveryRequest } from '../workload-identity.ts';

/** These service-binding routes independently validate purpose-bound credentials. */
function internallyAuthenticated(method: string, path: string): boolean {
  if (/^\/oauth\/preview-serve\/proj_[a-z0-9]+$/.test(path)) {
    return true;
  }
  return (
    (method === 'GET' && /^\/internal\/ai-logging\/[^/]+$/.test(path)) ||
    ((method === 'GET' || method === 'POST') && path === '/email/destinations/confirm') ||
    (method === 'POST' &&
      (/^\/internal\/(?:resolve-resource|resolve-worker)\/[^/]+$/.test(path) ||
        path === '/internal/authorize-proxy' ||
        (path.startsWith('/internal/revalidate/') &&
          isProjectId(path.slice('/internal/revalidate/'.length))) ||
        path === '/internal/email/domain-credential' ||
        path === '/internal/email/probe-ingress' ||
        path === '/internal/email/resolve-ingress' ||
        /^\/internal\/email\/actions\/(?:admit|receipts(?:\/(?:claim|complete))?|[^/]+\/(?:start|finish|status))$/.test(
          path,
        ) ||
        path === '/internal/github-webhook'))
  );
}

export const platformAccessProtection: MiddlewareHandler<ApiEnv> = async (context, next) => {
  const settings = await readAuthSettings(context.get('db'));
  if (settings && context.env.PLATFORM_AUTH_DATABASE_UNCACHED !== 'true') {
    return apiError(
      context,
      503,
      'auth_database_cache_enabled',
      'Upgrade the platform to verify uncached authentication database reads.',
    );
  }
  if (!settings?.protection) {
    if (settings?.admission.mode === 'company' && settings.admission.access) {
      return apiError(
        context,
        503,
        'company_protection_unavailable',
        'Company sign-in requires Cloudflare Access protection, which is not configured. Ask a platform administrator to repair the authentication settings.',
      );
    }
    return next();
  }
  // Runtime service-binding calls carry their own scoped credentials, not a human session.
  // Do not exempt a whole /internal prefix or an external installer health probe.
  if (internallyAuthenticated(context.req.method, context.req.path)) {
    return next();
  }
  // Public at the edge through an Access path override, so no assertion arrives.
  if (isWorkloadIdentityDiscoveryRequest(context.req.method, context.req.path)) {
    return next();
  }
  try {
    const identity = await platformAccessVerifier.verify(
      context.req.url,
      context.req.header('Cf-Access-Jwt-Assertion'),
      settings.protection,
    );
    if (identity.kind === 'human') {
      context.set('companyIdentity', { issuer: identity.issuer, subject: identity.subject });
      // oxlint-disable-next-line typescript/return-await -- Downstream route failures must reach the normal HTTP error handler.
      return next();
    }
    const path = context.req.path;
    const method = context.req.method;
    // These routes independently authenticate the client or its scoped grant.
    // Browser consent records the human Access identity; grant validation also
    // checks its underlying session, including during queued execution.
    if (
      (method === 'POST' &&
        [
          '/oauth/token',
          '/oauth/revoke',
          '/oauth/deployment-requests',
          '/oauth/previews',
          '/oauth/preview-deployment-requests',
        ].includes(path)) ||
      (method === 'POST' && /^\/oauth\/previews\/proj_[a-z0-9]+\/launch$/.test(path)) ||
      (method === 'GET' && path === '/oauth/userinfo')
    ) {
      // oxlint-disable-next-line typescript/return-await -- Downstream route failures must reach the normal HTTP error handler.
      return next();
    }
    const probe = hasInstallerProbe(context.req.raw, context.env);
    if (
      (path === '/.well-known/void-platform' && method === 'GET') ||
      (probe &&
        ((path === '/health' && method === 'GET') ||
          (path === '/internal/platform/sandbox-drain' && method === 'GET') ||
          (path === '/__void/platform/deployment-execution' && method === 'GET') ||
          (path === '/internal/platform/email-bootstrap' && method === 'POST') ||
          // These handlers also require their installation-specific setup HMAC.
          (path === '/internal/platform/app-access' && method === 'POST') ||
          (path === '/internal/platform/app-access/turn-off' && method === 'POST') ||
          (path === '/internal/platform/domain-preflight' && method === 'POST') ||
          (path === '/internal/platform/domain-activate' && method === 'POST')))
    ) {
      // oxlint-disable-next-line typescript/return-await -- Downstream route failures must reach the normal HTTP error handler.
      return next();
    }
    if (path === '/auth/github-oidc' && method === 'POST') {
      // The route additionally verifies GitHub's scoped workload identity.
      // oxlint-disable-next-line typescript/return-await -- Downstream route failures must reach the normal HTTP error handler.
      return next();
    }
    if (path === '/internal/platform/auth-initialize' && method === 'POST') {
      // This route also requires its own installation-specific setup HMAC, never a health token.
      // oxlint-disable-next-line typescript/return-await -- Downstream route failures must reach the normal HTTP error handler.
      return next();
    }
    if (path === '/projects' || path.startsWith('/projects/')) {
      const authorization = context.req.header('Authorization');
      const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
      if (
        bearer.startsWith(CREDENTIAL_BEARER_PREFIX) ||
        (await readLegacyBearer(bearer, context.env.JWT_SECRET))?.kind === 'credential'
      ) {
        // Normal API middleware still enforces the exact project/build/endpoint scope.
        // oxlint-disable-next-line typescript/return-await -- Downstream route failures must reach the normal HTTP error handler.
        return next();
      }
    }
    return apiError(
      context,
      403,
      'access_human_identity_required',
      'This operation requires a company user identity, not an Access service token.',
    );
  } catch {
    return apiError(
      context,
      403,
      'access_required',
      'Authenticate through the configured Cloudflare Access application.',
    );
  }
};
