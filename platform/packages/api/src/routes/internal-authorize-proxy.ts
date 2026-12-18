import { ProxyKeyring } from '@void/platform/platform-key';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import { platformAccessVerifier } from '../auth/access.ts';
import { authenticateBearer } from '../auth/bearer.ts';
import type { BearerRefusal, PlatformPrincipal } from '../auth/bearer.ts';
import { readAuthSettings } from '../auth/configuration.ts';
import { CREDENTIAL_BEARER_PREFIX } from '../auth/project-credentials.ts';
import type { ApiEnv } from '../env.ts';
import { isProjectId } from '../id.ts';
import { checkTenantProxyToken } from '../internal-proxy-auth.ts';
import {
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  requireProjectCapability,
} from '../project-access.ts';
import { PROXY_INTERNAL_AUTH_HEADER, verifyProxyAuthorization } from '../proxy-token.ts';
import type {
  ProxyAuthorizationGrant,
  ProxyAuthorizationRefusal,
  ProxyAuthorizationRequest,
} from '../proxy-token.ts';

const app = new Hono<ApiEnv>();

/** Longer than any session, credential or legacy signed bearer the platform issues. */
const MAX_BEARER_LENGTH = 4096;
const MAX_ASSERTION_LENGTH = 16 * 1024;

// The proxy relays these to the developer or build that sent the bearer.
const REFUSALS: Readonly<
  Record<ProxyAuthorizationRefusal, Readonly<{ status: 401 | 403 | 503; message: string }>>
> = {
  invalid_token: {
    status: 401,
    message:
      'This proxy credential is invalid or expired. Sign in to the connected platform again for remote development, or restart the build to obtain a fresh prerender token.',
  },
  session_revoked: {
    status: 401,
    message:
      'Your platform sign-in has ended or was revoked. Sign in to the connected platform again.',
  },
  credential_revoked: {
    status: 403,
    message:
      'This prerender token has expired or was revoked. Restart the build to obtain a fresh prerender token.',
  },
  deploy_build_inactive: {
    status: 403,
    message:
      'This build is no longer authorized to prerender. Start a new build to obtain a fresh prerender token.',
  },
  parent_credential_inactive: {
    status: 403,
    message:
      'The deploy credential or sign-in this prerender token was issued under is no longer authorized. Sign in again or use an active deploy credential, then restart the build.',
  },
  credential_scope_missing: {
    status: 403,
    message:
      'This credential cannot use project bindings. Use the prerender token the build was given, or sign in for remote development.',
  },
  credential_project_mismatch: {
    status: 403,
    message:
      'This prerender token does not match the requested project. Restart the build with a prerender token issued for the selected project.',
  },
  forbidden: {
    status: 403,
    message:
      'Remote access could not be authorized. Check the selected platform and project, then ask a project admin or owner to confirm your access.',
  },
  company_identity_required: {
    status: 403,
    message:
      'This platform requires your company identity. Sign in through its Cloudflare Access application, then retry.',
  },
  project_token_state_unavailable: {
    status: 503,
    message: 'The project token state could not be read. Retry shortly.',
  },
};

const BEARER_REFUSALS: Readonly<Record<BearerRefusal['reason'], ProxyAuthorizationRefusal>> = {
  invalid: 'invalid_token',
  'session-ended': 'session_revoked',
  suspended: 'forbidden',
  'credential-ended': 'credential_revoked',
  'approval-inactive': 'credential_revoked',
  'build-inactive': 'deploy_build_inactive',
  'parent-inactive': 'parent_credential_inactive',
};

function refuse(context: Context<ApiEnv>, refusal: ProxyAuthorizationRefusal): Response {
  const { status, message } = REFUSALS[refusal];
  return apiError(context, status, refusal, message);
}

function grant(context: Context<ApiEnv>, value: ProxyAuthorizationGrant): Response {
  return context.json(value);
}

function isOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

function optionalString(value: unknown, maxLength: number): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= maxLength);
}

function parseRequest(raw: string): ProxyAuthorizationRequest | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const body = value as Record<string, unknown>;
  if (body.kind === 'generation-zero-token') {
    return typeof body.projectId === 'string' && typeof body.token === 'string'
      ? { kind: 'generation-zero-token', projectId: body.projectId, token: body.token }
      : null;
  }
  if (
    body.kind !== 'bearer' ||
    typeof body.bearer !== 'string' ||
    !body.bearer ||
    body.bearer.length > MAX_BEARER_LENGTH ||
    typeof body.proxyOrigin !== 'string' ||
    !isOrigin(body.proxyOrigin) ||
    !optionalString(body.projectId, 128) ||
    !optionalString(body.accessAssertion, MAX_ASSERTION_LENGTH)
  ) {
    return null;
  }
  return {
    kind: 'bearer',
    bearer: body.bearer,
    proxyOrigin: body.proxyOrigin,
    ...(body.projectId === undefined ? {} : { projectId: body.projectId }),
    ...(body.accessAssertion === undefined ? {} : { accessAssertion: body.accessAssertion }),
  };
}

/**
 * Whether the bearer's user may still use the project's bindings. A session
 * acts as its user, and a credential as the user who issued it, so both need
 * the deploy capability: removing someone from a project ends their prerender
 * tokens too. The answer never discloses whether the project exists.
 */
async function canUseProjectBindings(
  context: Context<ApiEnv>,
  projectId: string,
  userId: string,
): Promise<boolean> {
  try {
    const access = await requireProjectCapability(context.get('db'), projectId, userId, 'deploy');
    return access.project.status !== 'deleting';
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof ProjectAccessDeniedError) {
      return false;
    }
    throw error;
  }
}

async function authorizePrincipal(
  context: Context<ApiEnv>,
  principal: PlatformPrincipal,
  projectId: string | undefined,
): Promise<Response> {
  if (principal.kind === 'session') {
    // Administrator, operator and link sessions never reach project data.
    if (principal.session.audience !== 'api') {
      return refuse(context, 'invalid_token');
    }
    if (
      projectId !== undefined &&
      !(await canUseProjectBindings(context, projectId, principal.user.id))
    ) {
      return refuse(context, 'forbidden');
    }
    return grant(context, { principal: 'session' });
  }
  const { credential } = principal;
  if (!credential.scopes.includes('bindings')) {
    return refuse(context, 'credential_scope_missing');
  }
  if (projectId !== undefined && projectId !== credential.project_id) {
    return refuse(context, 'credential_project_mismatch');
  }
  if (!(await canUseProjectBindings(context, credential.project_id, credential.issued_by))) {
    return refuse(context, 'forbidden');
  }
  return grant(context, { principal: 'credential', projectId: credential.project_id });
}

/**
 * The proxy's one bearer check, for remote development sessions and prerender
 * credentials. The proxy authenticates with an HMAC over the exact body under
 * its `proxy-internal` key; it never sees the root key, so every bearer and
 * generation-0 token is checked here.
 *
 * POST /internal/authorize-proxy
 * Body: `ProxyAuthorizationRequest`. A bearer request without `projectId`
 * checks the bearer alone, which lets the proxy refuse it before reading a
 * request body; with `projectId` it also checks access to that project.
 * Returns 200 `ProxyAuthorizationGrant`, or `{ error: ProxyAuthorizationRefusal, message }`.
 */
app.post('/', async (context) => {
  const mac = context.req.header(PROXY_INTERNAL_AUTH_HEADER);
  if (!mac) {
    return apiError(
      context,
      401,
      'internal_auth_required',
      'Only the platform proxy may call this route.',
    );
  }
  const raw = await context.req.text();
  const keyring = ProxyKeyring.fromRoot(context.env.JWT_SECRET);
  if (!(await verifyProxyAuthorization(keyring, raw, mac))) {
    return apiError(
      context,
      403,
      'invalid_internal_auth',
      'Only the platform proxy may call this route.',
    );
  }
  const request = parseRequest(raw);
  if (!request || (request.projectId !== undefined && !isProjectId(request.projectId))) {
    return apiError(context, 400, 'invalid_request', 'The authorization request is malformed.');
  }
  const db = context.get('db');

  // Remove on or after 2027-03-17 with proxy-token-generation-zero.ts.
  if (request.kind === 'generation-zero-token') {
    const check = await checkTenantProxyToken(db, context.env, request.projectId, request.token);
    if (check === 'unavailable') {
      return refuse(context, 'project_token_state_unavailable');
    }
    return check === 'ok'
      ? grant(context, { principal: 'tenant' })
      : refuse(context, 'invalid_token');
  }

  const settings = await readAuthSettings(db);
  let companyIdentity: ApiEnv['Variables']['companyIdentity'];
  if (settings?.protection && request.accessAssertion) {
    try {
      // The proxy origin is the audience: the assertion Access issued for the proxy hostname.
      const identity = await platformAccessVerifier.verify(
        request.proxyOrigin,
        request.accessAssertion,
        settings.protection,
      );
      if (identity.kind === 'human') {
        companyIdentity = { issuer: identity.issuer, subject: identity.subject };
      }
    } catch {
      // An assertion that does not verify is no identity at all.
    }
  }
  // A person's session is bound to the company identity it signed in with. A
  // credential runs in a build with no Access session; its parent carries one.
  if (
    settings?.protection &&
    !companyIdentity &&
    !request.bearer.startsWith(CREDENTIAL_BEARER_PREFIX)
  ) {
    return refuse(context, 'company_identity_required');
  }

  const authentication = await authenticateBearer(db, request.bearer, {
    root: context.env.JWT_SECRET,
    companyIdentity,
  });
  if ('refusal' in authentication) {
    return refuse(context, BEARER_REFUSALS[authentication.refusal.reason]);
  }
  return authorizePrincipal(context, authentication.principal, request.projectId);
});

export default app;
