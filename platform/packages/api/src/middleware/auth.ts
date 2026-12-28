import { and, eq } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import { apiError } from '../api-error.ts';
import { authenticateBearer } from '../auth/bearer.ts';
import type { BearerRefusal } from '../auth/bearer.ts';
import type { ProjectCredential, ProjectCredentialScope } from '../auth/project-credentials.ts';
import { isDevBypass } from '../env.ts';
import type { ApiEnv } from '../env.ts';
import { deploymentOperations, oauthRequests, projects, users } from '../schema.ts';

/**
 * Endpoints a `deploy`-scoped credential (CI and build credentials) may call. It
 * authenticates as the user who issued it and is minted for one purpose only —
 * running the real `void deploy` CLI against its own project. Without this allowlist the token could reach every
 * route mounted under `/projects/*` (delete, secrets PUT, github connect,
 * domains, rollback, cancel), so a leaked
 * 15-minute CI token could take over the project. Default-deny: anything not
 * listed here is rejected with 403.
 *
 * The set is the exact list of authenticated API calls `void deploy` makes
 * (traced from `packages/void/src/cli/{deploy,client}.ts`):
 *   - `GET  /projects`                         listProjects (slug→id resolution)
 *   - `GET  /projects/resolve?slug=...`        resolve one project by slug
 *   - `GET  /projects/:id`                     read the linked project
 *   - `GET  /projects/:id/resources`           getResources (PostgreSQL gate)
 *   - `POST /projects/:id/database`            provisionDatabase (PostgreSQL gate)
 *   - `POST /projects/:id/prerender-token`      mint binding-proxy credential
 *   - `GET  /projects/:id/deployments`         listDeployments (live-binding restore)
 *   - `GET  /projects/:id/deployments/:d/events` deployment event stream
 *   - `GET  /projects/:id/secrets`             listSecrets (env.ts schema validation)
 *   - `GET  /projects/:id/security`            deploy notice (counts and F-ids only, spec §11.1)
 *   - `GET  /projects/:id/deploy/subdomains`   `routing.subdomains` check before the build
 *   - `POST /projects/:id/deploy/preflight`    asset preflight
 *   - `POST /projects/:id/deploy/upload-urls`  presigned R2 PUT URLs
 *   - `POST /projects/:id/deploy/asset-segment-urls` presigned asset segment PUTs
 *   - `POST /projects/:id/deploy/worker-upload-urls` presigned Worker module PUTs
 *   - `POST /projects/:id/deploy`              manifest finalize
 *
 * The entries carry a `null` segment placeholder for the credential's project id.
 */
type CredentialRoute = Readonly<{ method: string; segments: ReadonlyArray<string | null> }>;
const DEPLOY_ROUTES: ReadonlyArray<CredentialRoute> = [
  { method: 'GET', segments: ['projects'] },
  { method: 'GET', segments: ['projects', 'resolve'] },
  { method: 'GET', segments: ['projects', null] },
  { method: 'GET', segments: ['projects', null, 'resources'] },
  { method: 'POST', segments: ['projects', null, 'database'] },
  { method: 'POST', segments: ['projects', null, 'prerender-token'] },
  { method: 'GET', segments: ['projects', null, 'deployments'] },
  { method: 'GET', segments: ['projects', null, 'deployments', ':deploymentId', 'events'] },
  { method: 'GET', segments: ['projects', null, 'secrets'] },
  { method: 'GET', segments: ['projects', null, 'security'] },
  { method: 'GET', segments: ['projects', null, 'deploy', 'subdomains'] },
  { method: 'POST', segments: ['projects', null, 'deploy', 'preflight'] },
  { method: 'POST', segments: ['projects', null, 'deploy', 'upload-urls'] },
  { method: 'POST', segments: ['projects', null, 'deploy', 'asset-segment-urls'] },
  { method: 'POST', segments: ['projects', null, 'deploy', 'worker-upload-urls'] },
  { method: 'POST', segments: ['projects', null, 'deploy'] },
];

/** A publish approval uploads and finalizes the one approved deployment, then reads its receipt. */
const PUBLISH_ROUTES: ReadonlyArray<CredentialRoute> = [
  { method: 'GET', segments: ['projects', null] },
  { method: 'GET', segments: ['projects', null, 'deploy', 'subdomains'] },
  { method: 'POST', segments: ['projects', null, 'deploy', 'upload-urls'] },
  { method: 'POST', segments: ['projects', null, 'deploy', 'asset-segment-urls'] },
  { method: 'POST', segments: ['projects', null, 'deploy'] },
  { method: 'GET', segments: ['projects', null, 'deployments', ':deploymentId', 'events'] },
];

/** `void secret put` and `void secret sync` set each secret with one request, and send no other. */
const SECRETS_ROUTES: ReadonlyArray<CredentialRoute> = [
  { method: 'PUT', segments: ['projects', null, 'secrets', ':secret'] },
];

/** Every API route a credential scope reaches. `bindings` reaches only the proxy. Default-deny. */
const CREDENTIAL_SCOPE_ROUTES: Readonly<
  Record<ProjectCredentialScope, ReadonlyArray<CredentialRoute>>
> = {
  deploy: DEPLOY_ROUTES,
  publish: PUBLISH_ROUTES,
  secrets: SECRETS_ROUTES,
  bindings: [],
};

const SEGMENT_PATTERNS = new Map<string, RegExp>([
  [':deploymentId', /^[A-Za-z0-9_-]{1,128}$/],
  // The route itself explains an invalid name.
  [':secret', /./],
]);

/**
 * Whether one of `scopes` reaches `method` + `path`. Paths match as exact, slash-split segments,
 * so `/deploy/upload-urls` is never confused with `/deploy`. The `null` placeholder matches only
 * `projectNames`, which all name the credential's own project.
 */
export function credentialReaches(
  scopes: ReadonlyArray<ProjectCredentialScope>,
  method: string,
  path: string,
  projectNames: ReadonlyArray<string>,
): boolean {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  return scopes.some((scope) =>
    CREDENTIAL_SCOPE_ROUTES[scope].some(
      (entry) =>
        entry.method === method &&
        entry.segments.length === segments.length &&
        entry.segments.every((expected, index) => {
          const segment = segments[index] ?? '';
          if (expected === null) {
            return projectNames.includes(segment);
          }
          const pattern = SEGMENT_PATTERNS.get(expected);
          return pattern ? pattern.test(segment) : segment === expected;
        }),
    ),
  );
}

const REFUSALS = {
  invalid: {
    status: 401,
    error: 'invalid_token',
    message:
      'Your sign-in or credential is invalid or has expired. Sign in again, or replace the credential used by your automation.',
  },
  'session-ended': {
    status: 401,
    error: 'session_revoked',
    message: 'Your session is no longer active. Sign in to this platform again before continuing.',
  },
  suspended: {
    status: 403,
    error: 'account_suspended',
    message: 'Your account is suspended. Contact a platform administrator to restore access.',
  },
  'credential-ended': {
    status: 401,
    error: 'deploy_credential_revoked',
    message:
      'This deploy credential has expired or been revoked. Ask the project owner to issue a new credential and update your deployment configuration.',
  },
  'secrets-token-ended': {
    status: 401,
    error: 'deploy_credential_revoked',
    message:
      'This project token has expired or been revoked. Ask the project owner to issue a new one.',
  },
  'build-inactive': {
    status: 403,
    error: 'deploy_build_inactive',
    message:
      'This build is no longer active. Start a new build to obtain a valid deployment credential.',
  },
  'approval-inactive': {
    status: 401,
    error: 'invalid_token',
    message: 'Deployment approval expired or is unavailable.',
  },
  'parent-inactive': {
    status: 401,
    error: 'invalid_token',
    message: 'The sign-in or credential that issued this credential has ended.',
  },
} as const satisfies Record<
  BearerRefusal['reason'],
  Readonly<{ status: 401 | 403; error: string; message: string }>
>;

export function bearerRefused(context: Context<ApiEnv>, refusal: BearerRefusal): Response {
  const { status, error, message } = REFUSALS[refusal.reason];
  return apiError(context, status, error, message);
}

export const authMiddleware: MiddlewareHandler<ApiEnv> = async (context, next) => {
  if (isDevBypass(context.env) && !context.req.header('Authorization')) {
    const first = await context
      .get('db')
      .select()
      .from(users)
      .limit(1)
      .then((rows) => rows[0]);
    if (first) {
      context.set('user', first);
      return next();
    }
  }

  const header = context.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    return apiError(context, 401, 'unauthorized', 'Sign in to this platform before continuing.');
  }

  const db = context.get('db');
  const authentication = await authenticateBearer(db, header.slice(7), {
    root: context.env.JWT_SECRET,
    companyIdentity: context.get('companyIdentity'),
  });
  if ('refusal' in authentication) {
    return bearerRefused(context, authentication.refusal);
  }
  const { principal } = authentication;
  // Application routes accept only full sign-in sessions; admin, operator and link sessions have
  // their own entry points.
  if (principal.kind === 'session' && principal.session.audience !== 'api') {
    return bearerRefused(context, { reason: 'invalid' });
  }
  context.set('user', principal.user);

  const previewApproval =
    principal.kind === 'credential' &&
    principal.credential.kind === 'approval' &&
    (await previewApprovalOf(context, principal.credential.approval_id ?? ''));
  const projectId = context.req.path.match(/^\/projects\/(proj_[a-z0-9]+)(?:\/|$)/)?.[1];
  if (projectId && !previewApproval) {
    const [project] = await db
      .select({ preview: projects.preview_client_id })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (
      project?.preview &&
      !(
        principal.kind === 'session' &&
        context.req.method === 'DELETE' &&
        context.req.path === '/projects/' + projectId
      )
    ) {
      return apiError(
        context,
        403,
        'preview_authorization_required',
        'Private preview projects can only be updated with preview authorization.',
      );
    }
  }

  if (principal.kind === 'session') {
    context.set('humanSession', { id: principal.session.id, audience: 'api' });
    return next();
  }
  const { credential } = principal;

  // The CLI is told a project's slug, and a secrets token can't look up the ID that belongs to it.
  // A slug never looks like an ID, because it has no underscore.
  const projectSlug =
    credential.kind === 'secrets' ? await slugOfProject(context, credential.project_id) : null;
  // Default-deny: a credential reaches only its scopes' routes, and only for its own project.
  if (
    !credentialReaches(
      credential.scopes,
      context.req.method,
      context.req.path,
      projectSlug === null ? [credential.project_id] : [credential.project_id, projectSlug],
    )
  ) {
    return apiError(
      context,
      403,
      'forbidden',
      credentialForbiddenMessage(context, credential, projectSlug),
    );
  }
  context.set('credential', credential);
  context.set('deployScope', credential.project_id);
  context.set('deployTokenExpiresAt', Math.floor(Date.parse(credential.expires_at) / 1000));
  if (credential.kind === 'build') {
    context.set('deployBuild', credential.build_id ?? undefined);
  }
  if (credential.kind === 'ci') {
    context.set('deployCredential', credential.id);
  }
  if (credential.kind === 'approval') {
    const approvalId = credential.approval_id ?? '';
    // The receipt stream is the approved deployment's own, never another's.
    if (context.req.method === 'GET' && context.req.path.endsWith('/events')) {
      const base = '/projects/' + credential.project_id + '/deployments/';
      const deploymentId = context.req.path.slice(base.length, -'/events'.length);
      const [receipt] = await db
        .select({ id: deploymentOperations.id })
        .from(deploymentOperations)
        .where(
          and(
            eq(deploymentOperations.id, deploymentId),
            eq(deploymentOperations.project_id, credential.project_id),
            eq(deploymentOperations.idempotency_key, approvalId),
          ),
        );
      if (!receipt) {
        return apiError(
          context,
          403,
          'invalid_token',
          'This credential can read only its own deployment receipt.',
        );
      }
    }
    context.set('oauthApproval', approvalId);
  }
  await next();
};

/** What the credential can do, and which command creates one for the refused request. */
function credentialForbiddenMessage(
  context: Context<ApiEnv>,
  credential: ProjectCredential,
  projectSlug: string | null,
): string {
  const { method, path } = context.req;
  if (projectSlug !== null) {
    const message = `This project token can only set the secrets of ${projectSlug}. To deploy, create a token with \`void project token create\`. For anything else, sign in with your account.`;
    // Older CLIs look up the project's ID before they set a secret.
    return method === 'GET' && path === '/projects'
      ? `${message} If you ran \`void secret put\` or \`void secret sync\`, update Void to use this token.`
      : message;
  }
  if (credential.kind === 'approval') {
    return 'This credential permits only the approved deployment.';
  }
  if (credential.kind === 'ci' && method === 'PUT' && /^\/projects\/[^/]+\/secrets\//.test(path)) {
    return 'This project token can only deploy. To set secrets, ask the project owner to create a token with `void project token create --secrets`.';
  }
  return 'This credential can only deploy to its assigned project. Use a credential issued for the selected project, or sign in with your account to manage project settings and members.';
}

async function slugOfProject(context: Context<ApiEnv>, projectId: string): Promise<string> {
  const [project] = await context
    .get('db')
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId));
  return project.slug;
}

async function previewApprovalOf(context: Context<ApiEnv>, approvalId: string): Promise<boolean> {
  const [approval] = await context
    .get('db')
    .select({ data: oauthRequests.data })
    .from(oauthRequests)
    .where(eq(oauthRequests.id, approvalId));
  return approval?.data.kind === 'preview';
}
