import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import { getDeployment, getProject, getUser } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { requireProxyInternalAuth } from '../internal-proxy-auth.ts';
import { getProjectDeploymentWorkerName } from '../naming.ts';
import { resolvePlanLimits } from '../plans.ts';
import { computeDispatchLimits } from '../routing-limits.ts';
import type { DeployManifest } from '../types.ts';

const app = new Hono<ApiEnv>();

/**
 * Internal worker name resolution — called by the proxy via service binding.
 * Returns the active versioned WfP worker name for a given projectId.
 * Authenticated by the proxy's own credential (see requireProxyInternalAuth).
 *
 * POST /internal/resolve-worker/:projectId
 * Returns: { "workerName": "user-<slug>-<deploymentId>", "deploymentId": "...",
 *            "proxyTokenGen": <generation of the token that Worker holds>,
 *            "limits": { cpuMs?, subRequests? } }
 * `limits` matches the routing entry fetch dispatches with, and is omitted
 * when the owner's plan sets none.
 * or 409 when the active deployment is static-only.
 */
app.post('/:projectId', async (context) => {
  const projectId = context.req.param('projectId');

  const denied = await requireProxyInternalAuth(context, 'resolve-worker', projectId);
  if (denied) {
    return denied;
  }

  const project = await getProject(context.get('db'), projectId);
  if (!project) {
    return apiError(context, 404, 'project_not_found', 'Project not found.');
  }

  if (!project.active_deployment_id) {
    return apiError(context, 404, 'no_active_deployment', 'The project has no active deployment.');
  }

  const deployment = await getDeployment(context.get('db'), project.active_deployment_id);
  if (!deployment || deployment.project_id !== project.id || deployment.status !== 'live') {
    return apiError(
      context,
      404,
      'active_deployment_not_found',
      'The active deployment of the project is not live.',
    );
  }

  if (project.type === 'static' || project.type === 'spa') {
    return apiError(
      context,
      409,
      'deployment_has_no_worker',
      'The active deployment serves static assets only and has no Worker.',
      { deploymentId: deployment.id },
    );
  }

  const owner = await getUser(context.get('db'), project.user_id);
  if (!owner) {
    throw new Error(`project ${project.id} has no owner`);
  }
  const manifest = deployment.manifest ? (JSON.parse(deployment.manifest) as DeployManifest) : null;
  const limits = computeDispatchLimits(
    await resolvePlanLimits(context.get('db'), owner.plan),
    manifest?.limits,
  );

  return context.json({
    workerName: getProjectDeploymentWorkerName(project.slug, deployment.id),
    deploymentId: deployment.id,
    proxyTokenGen: deployment.proxy_token_gen,
    ...(limits ? { limits } : {}),
  });
});

export default app;
