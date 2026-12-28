import type { ProjectDomainCheckResponse } from '@void/platform';
import { Hono } from 'hono';
import { getProject, getProjectBySlug } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { ProjectDomainError } from '../project-domain-error.ts';
import {
  addProjectDomain,
  continueProjectDomain,
  planProjectDomainRemoval,
  projectDomainStatus,
  removeProjectDomain,
} from '../project-domain.ts';
import { ZeroTrustUnavailableError } from '../zero-trust/errors.ts';
import { OperatorError, dryRun, preview, readBody, stringField } from './common.ts';
import { zeroTrustOperatorError } from './zero-trust-routes.ts';

/** The operator API error for a project domain. The admin pages use the same mapping. */
export function projectDomainOperatorError(error: unknown): OperatorError {
  if (error instanceof OperatorError) {
    return error;
  }
  if (error instanceof ProjectDomainError) {
    return new OperatorError(error.status, error.message, error.code, error.details);
  }
  if (error instanceof ZeroTrustUnavailableError) {
    return zeroTrustOperatorError(error, 'project domain change failed');
  }
  console.error('[project-domain] change failed', error);
  return new OperatorError(
    502,
    'This change failed because of a Cloudflare error. Try again.',
    'project_domain_step_failed',
  );
}

const hostnameField = (body: Record<string, unknown>) =>
  stringField(body, 'hostname', { maxLength: 253 }).toLowerCase();

/** The caller's HTTPS check: the router's response, `unreadable`, or null without a check. */
export function projectDomainCheckResponse(
  body: Record<string, unknown>,
): ProjectDomainCheckResponse | 'unreadable' | null {
  if (body.unreadable === true) {
    return 'unreadable';
  }
  if (body.response === undefined) {
    return null;
  }
  // Any JSON: the domain can still send requests to another server.
  const { installationId, hostname } = Object(body.response) as Record<string, unknown>;
  return { installationId: String(installationId), hostname: String(hostname).toLowerCase() };
}

export const projectDomainOperatorRoutes = new Hono<ApiEnv>();
projectDomainOperatorRoutes.onError((error) => {
  throw projectDomainOperatorError(error);
});

projectDomainOperatorRoutes.get('/projects/:id/domain', async (context) => {
  const db = context.get('db');
  const name = context.req.param('id');
  const project = (await getProjectBySlug(db, name)) ?? (await getProject(db, name));
  if (!project) {
    throw new OperatorError(404, 'Project not found.');
  }
  return context.json({ domain: await projectDomainStatus(context.env, db, project) });
});
projectDomainOperatorRoutes.post('/projects/:id/domain', async (context) => {
  const body = await readBody(context);
  const plan = dryRun(body);
  const result = await addProjectDomain(context.env, context.get('db'), {
    project: context.req.param('id'),
    hostname: hostnameField(body),
    dryRun: plan,
    actorUserId: context.get('user').id,
  });
  const action = 'project-domains.add';
  const target = { projectId: result.project.id, hostname: result.hostname };
  return context.json(plan ? preview(action, target, result) : { action, target, ...result });
});
/**
 * Run the next step of the setup, so a client can show each step. The last step needs the JSON from
 * `PROJECT_DOMAIN_CHECK_PATH` as `response`, or `unreadable: true` when there was a response that
 * the client couldn't read.
 */
projectDomainOperatorRoutes.post('/project-domains/:hostname/continue', async (context) =>
  context.json({
    setup: await continueProjectDomain(
      context.env,
      context.get('db'),
      context.req.param('hostname').toLowerCase(),
      projectDomainCheckResponse(await readBody(context)),
    ),
  }),
);
projectDomainOperatorRoutes.post('/project-domains/:hostname/remove', async (context) => {
  const hostname = context.req.param('hostname').toLowerCase();
  if (dryRun(await readBody(context))) {
    return context.json(
      preview(
        'project-domains.remove',
        { hostname },
        {
          ...(await planProjectDomainRemoval(context.env, context.get('db'), hostname)),
        },
      ),
    );
  }
  return context.json(
    await removeProjectDomain(context.env, context.get('db'), hostname, context.get('user').id),
  );
});
