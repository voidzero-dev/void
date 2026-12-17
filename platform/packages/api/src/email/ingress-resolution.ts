import { isRecord } from '@void/deploy-core';
import { and, eq, or } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import { constantTimeEqual, hmacVerifyState } from '../auth/hmac.ts';
import type { ApiEnv } from '../env.ts';
import { getProjectDeploymentWorkerName } from '../naming.ts';
import { resolvePlanLimits } from '../plans.ts';
import { computeDispatchLimits } from '../routing.ts';
import { deployments, projects, users } from '../schema.ts';
import { emailProjectControls } from './admission-schema.ts';
import { emailZoneConnections } from './connection-schema.ts';
import {
  digest,
  emailInstallationId,
  readConnectionSecret,
  readStagedConnectionSecret,
  resolveEmailIngress,
} from './connection-service.ts';
import { EmailInternalBodyError, readBoundedInternalJson } from './internal-body.ts';
import { getSharedEmailRecipientReadiness } from './shared-recipient-service.ts';

const app = new Hono<ApiEnv>();
app.use('*', async (context, next) => {
  if (!context.req.header('x-void-internal')) {
    return invalidInternalSignature(context);
  }
  await next();
});

async function verifyInternalSignature(context: Context<ApiEnv>, signed: string): Promise<boolean> {
  const auth = context.req.header('x-void-internal');
  return (
    !!context.env.EMAIL_SIGNING_SECRET &&
    !!auth &&
    (await hmacVerifyState(signed, auth, context.env.EMAIL_SIGNING_SECRET))
  );
}

function invalidInternalSignature<ErrorContext extends Context<ApiEnv>>(context: ErrorContext) {
  return apiError(
    context,
    403,
    'invalid_internal_signature',
    'Internal email requests must carry a valid platform signature.',
  );
}

function ingressIdentityMismatch(context: Context<ApiEnv>) {
  return apiError(
    context,
    403,
    'ingress_identity_mismatch',
    'The ingress identity does not match this email domain.',
  );
}

/** Answers for a request body that could not be read. */
export function internalBodyErrorResponse(context: Context<ApiEnv>, error: unknown) {
  return error instanceof EmailInternalBodyError
    ? apiError(context, error.status, error.code, error.message)
    : apiError(context, 400, 'invalid_request', 'The request body could not be read.');
}

function ingressIdentityUnavailable(context: Context<ApiEnv>) {
  return apiError(
    context,
    503,
    'email_ingress_identity_unavailable',
    'The ingress identity could not be read. Retry shortly.',
  );
}

function sharedRecipientNotFound(context: Context<ApiEnv>) {
  return apiError(
    context,
    404,
    'shared_recipient_not_found',
    'No active project uses this shared email address.',
  );
}

function projectUnavailable(context: Context<ApiEnv>) {
  return apiError(context, 404, 'project_not_found', 'The project is not active.');
}

function isIngressField<Value>(value: Value): value is Value & string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function readEmailDeploymentLimits(raw: string | null | undefined): { cpuMs?: number } | null {
  if (!raw) {
    return null;
  }
  try {
    const manifest: unknown = JSON.parse(raw);
    if (!isRecord(manifest) || manifest.emailProtocolVersion !== 1) {
      return null;
    }
    const limits = manifest.limits;
    const cpuMs = isRecord(limits) && typeof limits.cpuMs === 'number' ? limits.cpuMs : undefined;
    return { cpuMs };
  } catch {
    return null;
  }
}

app.post('/probe-ingress', async (context) => {
  let body: Record<string, unknown>;
  try {
    body = await readBoundedInternalJson(context.req.raw, 2048);
  } catch (error) {
    return internalBodyErrorResponse(context, error);
  }
  const { accountId, zoneId, ingressName, secret } = body;
  if (
    !isIngressField(accountId) ||
    !isIngressField(zoneId) ||
    !isIngressField(ingressName) ||
    !isIngressField(secret)
  ) {
    return apiError(
      context,
      400,
      'invalid_ingress_probe',
      'The probe needs accountId, zoneId, ingressName and secret.',
    );
  }
  const signed = `email-probe-v1\n${accountId}\n${zoneId}\n${ingressName}`;
  if (!(await verifyInternalSignature(context, signed))) {
    return invalidInternalSignature(context);
  }
  const connection = (
    await context
      .get('db')
      .select()
      .from(emailZoneConnections)
      .where(
        and(
          eq(emailZoneConnections.installation_id, emailInstallationId(context.env)),
          eq(emailZoneConnections.account_id, accountId),
          eq(emailZoneConnections.zone_id, zoneId),
          eq(emailZoneConnections.ingress_worker_name, ingressName),
        ),
      )
      .limit(1)
  )[0];
  if (!connection) {
    return apiError(
      context,
      404,
      'email_ingress_not_found',
      'No email zone connection uses this ingress.',
    );
  }
  let accepted: boolean;
  try {
    accepted = constantTimeEqual(await readConnectionSecret(context.env, connection), secret);
    if (!accepted && connection.staged_secret_generation !== null) {
      accepted = constantTimeEqual(
        await readStagedConnectionSecret(context.env, connection),
        secret,
      );
    }
  } catch {
    return ingressIdentityUnavailable(context);
  }
  if (!accepted) {
    return ingressIdentityMismatch(context);
  }
  return context.body(null, 204);
});

/** Gateway-only read. The HMAC authenticates the service call; the zone
 * bearer separately proves the deployed Cloudflare ingress identity. */
app.post('/resolve-ingress', async (context) => {
  let body: Record<string, unknown>;
  try {
    body = await readBoundedInternalJson(context.req.raw, 4096);
  } catch (error) {
    return internalBodyErrorResponse(context, error);
  }
  const { accountId, zoneId, ingressName, to, secret } = body;
  const credential =
    body.native === true
      ? ({ native: true } as const)
      : isIngressField(secret)
        ? ({ native: false, secret } as const)
        : null;
  if (
    !isIngressField(accountId) ||
    !isIngressField(zoneId) ||
    !isIngressField(ingressName) ||
    !isIngressField(to) ||
    !credential
  ) {
    return apiError(
      context,
      400,
      'invalid_ingress_identity',
      'The request needs accountId, zoneId, ingressName, to and a secret or native flag.',
    );
  }
  const recipient = to.toLowerCase();
  const signed = `email-ingress-v1\n${accountId}\n${zoneId}\n${ingressName}\n${recipient}`;
  if (!(await verifyInternalSignature(context, signed))) {
    return invalidInternalSignature(context);
  }
  const db = context.get('db');
  const resolved = await resolveEmailIngress(db, {
    installationId: emailInstallationId(context.env),
    accountId,
    zoneId,
    ingressName,
    recipient,
  });
  if (!resolved) {
    return apiError(
      context,
      404,
      'email_domain_not_found',
      'The email domain is unregistered or disabled.',
    );
  }
  const route = resolved.route;
  if (credential.native) {
    if (
      resolved.connection.managed_by !== 'admin' ||
      resolved.connection.account_id !== context.env.CF_ACCOUNT_ID ||
      !context.env.EMAIL_SHARED_ACCOUNT_ID ||
      !context.env.EMAIL_SHARED_ZONE_ID ||
      !context.env.EMAIL_SHARED_INGRESS_NAME ||
      context.env.EMAIL_SHARED_ACCOUNT_ID !== accountId ||
      context.env.EMAIL_SHARED_ZONE_ID !== zoneId ||
      context.env.EMAIL_SHARED_INGRESS_NAME !== ingressName
    ) {
      return ingressIdentityMismatch(context);
    }
    if (
      route.addressing === 'shared' &&
      route.domain !== context.env.EMAIL_SENDER_DOMAIN?.toLowerCase()
    ) {
      return ingressIdentityMismatch(context);
    }
  } else {
    const { secret: ingressSecret } = credential;
    let expected: string;
    try {
      expected = await readConnectionSecret(context.env, resolved.connection);
    } catch {
      return ingressIdentityUnavailable(context);
    }
    let authorized = constantTimeEqual(expected, ingressSecret);
    if (!authorized && resolved.connection.staged_secret_generation !== null) {
      try {
        authorized = constantTimeEqual(
          await readStagedConnectionSecret(context.env, resolved.connection),
          ingressSecret,
        );
      } catch {
        return apiError(
          context,
          503,
          'email_ingress_identity_unavailable',
          'The staged ingress identity could not be read. Retry shortly.',
        );
      }
    }
    if (
      !authorized &&
      resolved.connection.previous_secret_hash &&
      resolved.connection.previous_secret_until &&
      Date.parse(resolved.connection.previous_secret_until) > Date.now()
    ) {
      authorized = constantTimeEqual(
        resolved.connection.previous_secret_hash,
        await digest(ingressSecret),
      );
    }
    if (!authorized) {
      return ingressIdentityMismatch(context);
    }
  }
  let projectId = route.project_id;
  let slug: string;
  // The shared-domain name the recipient used: the project's slug or its email alias.
  let mailbox: string | undefined;
  let alias: string | null = null;
  if (route.addressing === 'shared') {
    const local = recipient.slice(0, recipient.lastIndexOf('@'));
    const namePart = local.split('+', 1)[0];
    if (!namePart) {
      return sharedRecipientNotFound(context);
    }
    // Slugs and aliases share one namespace, so at most one project matches.
    const project = (
      await db
        .select({ id: projects.id, slug: projects.slug, alias: projects.email_alias })
        .from(projects)
        .where(
          and(
            or(eq(projects.slug, namePart), eq(projects.email_alias, namePart)),
            eq(projects.status, 'active'),
          ),
        )
        .limit(1)
    )[0];
    if (!project) {
      return sharedRecipientNotFound(context);
    }
    projectId = project.id;
    slug = project.slug;
    mailbox = namePart;
    alias = project.alias;
    if (
      (await getSharedEmailRecipientReadiness(db, context.env, projectId, false, namePart))
        ?.status !== 'ready'
    ) {
      return apiError(
        context,
        503,
        'shared_recipient_not_ready',
        'Shared recipient routing is not ready.',
      );
    }
  } else {
    if (!projectId) {
      return projectUnavailable(context);
    }
    const project = (
      await db
        .select({ id: projects.id, slug: projects.slug, status: projects.status })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1)
    )[0];
    if (!project || project.status !== 'active') {
      return projectUnavailable(context);
    }
    slug = project.slug;
  }
  if (!projectId) {
    return projectUnavailable(context);
  }
  const authority = (
    await db
      .select({
        projectStatus: projects.status,
        suspendedReason: users.suspended_reason,
        plan: users.plan,
        emailSuspendedAt: emailProjectControls.suspended_at,
        activeDeploymentId: projects.active_deployment_id,
      })
      .from(projects)
      .innerJoin(users, eq(projects.user_id, users.id))
      .leftJoin(emailProjectControls, eq(emailProjectControls.project_id, projects.id))
      .where(eq(projects.id, projectId))
      .limit(1)
  )[0];
  if (
    !authority ||
    authority.projectStatus !== 'active' ||
    authority.suspendedReason ||
    authority.emailSuspendedAt
  ) {
    return apiError(context, 403, 'project_email_suspended', 'Project email is suspended.');
  }
  const deploymentId = authority.activeDeploymentId;
  if (!deploymentId) {
    return apiError(context, 409, 'no_active_deployment', 'The project has no active deployment.');
  }
  const deployment = (
    await db
      .select({ manifest: deployments.manifest, status: deployments.status })
      .from(deployments)
      .where(and(eq(deployments.id, deploymentId), eq(deployments.project_id, projectId)))
      .limit(1)
  )[0];
  const manifestLimits = readEmailDeploymentLimits(deployment?.manifest);
  if (deployment?.status !== 'live' || !manifestLimits) {
    return apiError(
      context,
      409,
      'email_protocol_unsupported',
      'The active deployment does not support the email gateway protocol.',
    );
  }
  const limits = computeDispatchLimits(await resolvePlanLimits(db, authority.plan), manifestLimits);
  return context.json({
    projectId,
    slug,
    ...(mailbox ? { mailbox } : {}),
    // Replies may come from either name, whichever one the mail arrived at.
    ...(alias ? { alias } : {}),
    deploymentId,
    workerName: getProjectDeploymentWorkerName(slug, deploymentId),
    addressing: route.addressing,
    domain: route.domain,
    routeId: route.id,
    routeGeneration: route.desired_generation,
    connectionId: resolved.connection.id,
    ...(limits ? { limits } : {}),
  });
});

export default app;
