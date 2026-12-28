import type { ProjectDomainCheckResponse, ProjectDomainCheckResponses } from '@void/platform';
import { Hono } from 'hono';
import type { Context } from 'hono';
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
import type { ProjectDomainState } from '../project-domain.ts';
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

const hostnameParam = (context: Context<ApiEnv, '/project-domains/:hostname/*'>) =>
  context.req.param('hostname').trim().toLowerCase();

/** The `state` that the administrator confirmed. The change compares each field with its own. */
export function expectedDomainState(body: Record<string, unknown>): ProjectDomainState {
  if (typeof body.expected !== 'object' || !body.expected) {
    throw new OperatorError(
      400,
      'expected must be the state from the response to the same request with dryRun.',
      'invalid_argument',
    );
  }
  return body.expected as ProjectDomainState;
}

/** The plan of a removal has no `state` if no project has the domain. */
export const expectedRemovalState = (body: Record<string, unknown>): ProjectDomainState | null =>
  body.expected === null ? null : expectedDomainState(body);

/** The caller's HTTPS check, or null without one. */
export function projectDomainCheckResponses(
  body: Record<string, unknown>,
): ProjectDomainCheckResponses | null {
  if (body.responses === undefined) {
    return null;
  }
  const { domain, subdomain } = Object(body.responses) as Record<string, unknown>;
  return { domain: checkResponse(domain), subdomain: checkResponse(subdomain) };
}

/** Any JSON is possible, because the domain can still send requests to another server. */
function checkResponse(response: unknown): ProjectDomainCheckResponse | 'unreadable' {
  if (response === 'unreadable') {
    return response;
  }
  const { installationId, hostname } = Object(response) as Record<string, unknown>;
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
  const expected = plan ? null : expectedDomainState(body);
  const result = await addProjectDomain(context.env, context.get('db'), {
    project: context.req.param('id'),
    hostname: hostnameField(body),
    expected,
    actorUserId: context.get('user').id,
  });
  const action = 'project-domains.add';
  const target = { projectId: result.project.id, hostname: result.hostname };
  return context.json(plan ? preview(action, target, result) : { action, target, ...result });
});
/**
 * Run the next step of the setup of one `assignment`, so a client can show each step. The last step
 * needs `responses`: what `PROJECT_DOMAIN_CHECK_PATH` returned on the domain and on a subdomain.
 */
projectDomainOperatorRoutes.post('/project-domains/:hostname/continue', async (context) => {
  const body = await readBody(context);
  return context.json({
    domain: await continueProjectDomain(
      context.env,
      context.get('db'),
      hostnameParam(context),
      stringField(body, 'assignment'),
      projectDomainCheckResponses(body),
    ),
  });
});
projectDomainOperatorRoutes.post('/project-domains/:hostname/remove', async (context) => {
  const hostname = hostnameParam(context);
  const body = await readBody(context);
  if (dryRun(body)) {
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
    await removeProjectDomain(
      context.env,
      context.get('db'),
      hostname,
      expectedRemovalState(body),
      context.get('user').id,
    ),
  );
});
