import { Hono } from 'hono';
import { getDeployment, getProject, getUser } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { requireProxyInternalAuth } from '../internal-proxy-auth.ts';
import { getProjectDeploymentWorkerName } from '../naming.ts';
import { resolvePlanLimits } from '../plans.ts';
import { generationZeroSendToken } from '../proxy-token-generation-zero.ts';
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
 *            "proxyToken"?: <that token, only for generation 0>,
 *            "limits": { cpuMs?, subRequests? } }
 * `limits` matches the routing entry fetch dispatches with, and is omitted
 * when the owner's plan sets none. The proxy derives the token for generation 1
 * and above itself; a generation-0 token needs the root key, which only the API
 * holds (remove `proxyToken` on or after 2027-03-17).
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
    return context.json({ error: 'project not found' }, 404);
  }

  if (!project.active_deployment_id) {
    return context.json({ error: 'project has no active deployment' }, 404);
  }

  const deployment = await getDeployment(context.get('db'), project.active_deployment_id);
  if (!deployment || deployment.project_id !== project.id || deployment.status !== 'live') {
    return context.json({ error: 'active deployment not found' }, 404);
  }

  if (project.type === 'static' || project.type === 'spa') {
    return context.json(
      { error: 'active deployment has no worker', deploymentId: deployment.id },
      409,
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
    ...(deployment.proxy_token_gen === 0
      ? { proxyToken: await generationZeroSendToken(context.env, project.id) }
      : {}),
    ...(limits ? { limits } : {}),
  });
});

export default app;
