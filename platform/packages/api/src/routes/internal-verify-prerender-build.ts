import { and, eq, gt, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import { ACTIVE_BUILD_STATUSES, getBuild, getUser } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { requireProxyInternalAuth } from '../internal-proxy-auth.ts';
import {
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  requireProjectCapability,
} from '../project-access.ts';
import { projectDeployCredentials, projects } from '../schema.ts';
import { isAdminSuspended } from '../suspension.ts';

const app = new Hono<ApiEnv>();

function prerenderAuthorityInactive(context: Context<ApiEnv>): Response {
  return apiError(
    context,
    403,
    'prerender_authority_inactive',
    'The account that issued the prerender credential can no longer deploy this project.',
  );
}

/**
 * Authoritative check for prerender credentials. The binding proxy calls this
 * for every request so access changes take effect before the JWT expires.
 */
app.post('/:projectId', async (context) => {
  const projectId = context.req.param('projectId');
  const denied = await requireProxyInternalAuth(context, 'verify-prerender-build', projectId);
  if (denied) {
    return denied;
  }

  const { userId, buildId, credentialId } = await context.req.json<{
    userId?: string;
    buildId?: string;
    credentialId?: string;
  }>();
  if (!userId) {
    return apiError(context, 400, 'invalid_request', 'Send the userId to verify.');
  }

  const db = context.get('db');
  const user = await getUser(db, userId);
  if (!user || isAdminSuspended(user.suspended_reason)) {
    return prerenderAuthorityInactive(context);
  }
  let access;
  try {
    access = await requireProjectCapability(db, projectId, userId, 'deploy');
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof ProjectAccessDeniedError) {
      return prerenderAuthorityInactive(context);
    }
    throw error;
  }
  if (access.project.status === 'deleting') {
    return prerenderAuthorityInactive(context);
  }

  if (buildId) {
    const build = await getBuild(db, buildId);
    if (
      !build ||
      build.project_id !== projectId ||
      build.user_id !== userId ||
      !ACTIVE_BUILD_STATUSES.includes(build.status)
    ) {
      return apiError(context, 403, 'build_inactive', 'The build is no longer active.');
    }
  }

  if (credentialId) {
    const credential = await db
      .select({ id: projectDeployCredentials.id })
      .from(projectDeployCredentials)
      .innerJoin(projects, eq(projects.id, projectDeployCredentials.project_id))
      .where(
        and(
          eq(projectDeployCredentials.id, credentialId),
          eq(projectDeployCredentials.project_id, projectId),
          eq(projectDeployCredentials.issued_by, userId),
          eq(projects.user_id, userId),
          isNull(projectDeployCredentials.revoked_at),
          gt(projectDeployCredentials.expires_at, new Date().toISOString()),
        ),
      )
      .limit(1)
      .then((rows) => rows[0]);
    if (!credential) {
      return apiError(
        context,
        403,
        'deploy_credential_inactive',
        'The deploy credential is no longer active.',
      );
    }
  }

  return context.json({ ok: true });
});

export default app;
