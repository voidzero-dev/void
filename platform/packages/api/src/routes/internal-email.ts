/** Trusted proxy credential broker. Every request rechecks the committed
 * connection/domain authority; ROUTING KV is only a display hint. */
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import { hmacVerifyState } from '../auth/hmac.ts';
import { emailProjectControls } from '../email/admission-schema.ts';
import { credentialFor, resolveEmailDomain } from '../email/connection-service.ts';
import { normalizeEmailDomain } from '../email/domain-name.ts';
import { internalBodyErrorResponse } from '../email/ingress-resolution.ts';
import { readBoundedInternalJson } from '../email/internal-body.ts';
import type { ApiEnv } from '../env.ts';
import { projects, users } from '../schema.ts';

function invalidInternalSignature<ErrorContext extends Context<ApiEnv>>(context: ErrorContext) {
  return apiError(
    context,
    403,
    'invalid_internal_signature',
    'Internal email requests must carry a valid platform signature.',
  );
}

function emailCredentialUnavailable(context: Context<ApiEnv>, message: string) {
  return apiError(context, 503, 'email_credential_unavailable', message);
}

const app = new Hono<ApiEnv>();
app.use('*', async (context, next) => {
  if (!context.req.header('x-void-internal')) {
    return invalidInternalSignature(context);
  }
  await next();
});
app.post('/', async (context) => {
  let body: Record<string, unknown>;
  try {
    body = await readBoundedInternalJson(context.req.raw, 4096);
  } catch (error) {
    return internalBodyErrorResponse(context, error);
  }
  const domain = body.domain,
    projectId = body.projectId;
  if (
    typeof domain !== 'string' ||
    domain.length === 0 ||
    domain.length > 253 ||
    typeof projectId !== 'string' ||
    projectId.length === 0 ||
    projectId.length > 128
  ) {
    return apiError(context, 400, 'invalid_request', 'The request needs a domain and a projectId.');
  }
  const normalized = normalizeEmailDomain(domain);
  const signature = context.req.header('x-void-internal');
  if (
    !context.env.EMAIL_SIGNING_SECRET ||
    !signature ||
    !(await hmacVerifyState(
      `email-lease-v1\n${projectId}\n${normalized}`,
      signature,
      context.env.EMAIL_SIGNING_SECRET,
    ))
  ) {
    return invalidInternalSignature(context);
  }
  const db = context.get('db');
  const resolved = await resolveEmailDomain(db, normalized);
  if (
    !resolved ||
    resolved.route.addressing !== 'custom' ||
    resolved.route.project_id !== projectId ||
    resolved.route.desired_state !== 'active'
  ) {
    return apiError(
      context,
      404,
      'email_domain_not_found',
      'The project has no active custom email domain with this name.',
    );
  }
  if (
    resolved.route.outbound_status !== 'ready' &&
    resolved.route.outbound_status !== 'verified_only'
  ) {
    return apiError(
      context,
      409,
      'outbound_email_unavailable',
      'Outbound email is not ready for this domain.',
    );
  }
  if (resolved.connection.management_status !== 'healthy') {
    return emailCredentialUnavailable(
      context,
      'The email domain management credential is not healthy.',
    );
  }
  const project = (
    await db
      .select({
        status: projects.status,
        ownerSuspended: users.suspended_reason,
        emailSuspended: emailProjectControls.suspended_at,
      })
      .from(projects)
      .innerJoin(users, eq(projects.user_id, users.id))
      .leftJoin(emailProjectControls, eq(emailProjectControls.project_id, projects.id))
      .where(eq(projects.id, resolved.route.project_id))
      .limit(1)
  )[0];
  if (!project || project.status !== 'active' || project.ownerSuspended || project.emailSuspended) {
    return apiError(context, 403, 'project_email_suspended', 'Project email is suspended.');
  }
  try {
    const token = await credentialFor(context.env, db, resolved.connection);
    return context.json({ kind: 'api_token', token, accountId: resolved.connection.account_id });
  } catch {
    return emailCredentialUnavailable(
      context,
      'The email connection credential could not be read.',
    );
  }
});
export default app;
