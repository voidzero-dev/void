import { ProxyKeyring } from '@void/platform/platform-key';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { hmacSignState } from '../../src/auth/hmac.ts';
import { setActiveDeployment } from '../../src/db.ts';
import app from '../../src/index.ts';
import { deriveProxyInternalAuth } from '../../src/proxy-token.ts';
import { deployments, projects } from '../../src/schema.ts';
import {
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
});

async function resolveWorker(projectId: string): Promise<Response> {
  const auth = await deriveProxyInternalAuth(
    ProxyKeyring.fromRoot(env.JWT_SECRET),
    'resolve-worker',
    projectId,
  );
  return app.fetch(
    new Request(`http://localhost/internal/resolve-worker/${projectId}`, {
      method: 'POST',
      headers: { 'x-void-proxy-internal': auth },
    }),
    env,
  );
}

describe('POST /internal/resolve-worker/:projectId', () => {
  it('follows the active deployment pointer across a rollback', async () => {
    const user = await createTestUser(env.db, 'resolve-worker-rollback');
    const project = await createTestProject(env.db, user.id, 'rollback-app');
    const rollbackTarget = await createTestDeployment(env.db, project.id, 'live');
    const newer = await createTestDeployment(env.db, project.id, 'live');

    const current = await resolveWorker(project.id);
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({
      workerName: `user-${project.slug}-${newer.id}`,
      deploymentId: newer.id,
      proxyTokenGen: 0,
      proxyToken: await hmacSignState(project.id, env.JWT_SECRET),
      limits: { cpuMs: 10, subRequests: 50 },
    });

    await setActiveDeployment(env.db, project.id, rollbackTarget.id);
    const rolledBack = await resolveWorker(project.id);
    expect(rolledBack.status).toBe(200);
    expect(await rolledBack.json()).toEqual({
      workerName: `user-${project.slug}-${rollbackTarget.id}`,
      deploymentId: rollbackTarget.id,
      proxyTokenGen: 0,
      proxyToken: await hmacSignState(project.id, env.JWT_SECRET),
      limits: { cpuMs: 10, subRequests: 50 },
    });
  });

  it('returns the dispatch limits a routing entry would carry', async () => {
    const user = await createTestUser(env.db, 'resolve-worker-limits', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, user.id, 'limits-app');
    const deployment = await createTestDeployment(env.db, project.id, 'live');

    const planDefault = await resolveWorker(project.id);
    expect(planDefault.status).toBe(200);
    expect(await planDefault.json()).toEqual({
      workerName: `user-${project.slug}-${deployment.id}`,
      deploymentId: deployment.id,
      proxyTokenGen: 0,
      proxyToken: await hmacSignState(project.id, env.JWT_SECRET),
      limits: { cpuMs: 50, subRequests: 1000 },
    });

    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify({ limits: { cpuMs: 200 } }) })
      .where(eq(deployments.id, deployment.id));
    const override = await resolveWorker(project.id);
    expect(await override.json()).toEqual({
      workerName: `user-${project.slug}-${deployment.id}`,
      deploymentId: deployment.id,
      proxyTokenGen: 0,
      proxyToken: await hmacSignState(project.id, env.JWT_SECRET),
      limits: { cpuMs: 200, subRequests: 1000 },
    });
  });

  it('clamps a manifest CPU override to the owner plan ceiling', async () => {
    const user = await createTestUser(env.db, 'resolve-worker-clamp');
    const project = await createTestProject(env.db, user.id, 'clamp-app');
    const deployment = await createTestDeployment(env.db, project.id, 'live');
    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify({ limits: { cpuMs: 200 } }) })
      .where(eq(deployments.id, deployment.id));

    const response = await resolveWorker(project.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      workerName: `user-${project.slug}-${deployment.id}`,
      deploymentId: deployment.id,
      proxyTokenGen: 0,
      proxyToken: await hmacSignState(project.id, env.JWT_SECRET),
      limits: { cpuMs: 10, subRequests: 50 },
    });
  });

  it('reports a static active deployment without inventing a worker', async () => {
    const user = await createTestUser(env.db, 'resolve-worker-static');
    const project = await createTestProject(env.db, user.id, 'static-app');
    const deployment = await createTestDeployment(env.db, project.id, 'live');
    await env.db.update(projects).set({ type: 'static' }).where(eq(projects.id, project.id));

    const response = await resolveWorker(project.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'deployment_has_no_worker',
      message: 'The active deployment serves static assets only and has no Worker.',
      deploymentId: deployment.id,
    });
  });

  it('rejects an active deployment pointer owned by another project', async () => {
    const user = await createTestUser(env.db, 'resolve-worker-owner');
    const project = await createTestProject(env.db, user.id, 'owner-app');
    const otherProject = await createTestProject(env.db, user.id, 'other-app');
    const otherDeployment = await createTestDeployment(env.db, otherProject.id, 'live');
    await setActiveDeployment(env.db, project.id, otherDeployment.id);

    const response = await resolveWorker(project.id);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: 'active_deployment_not_found',
      message: expect.any(String),
    });
  });
});
