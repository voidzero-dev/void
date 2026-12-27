import type { ProjectDomainAnswer } from '@void/platform';
import { Hono } from 'hono';
import { getProject, getProjectBySlug } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import {
  addProjectDomain,
  continueProjectDomain,
  ProjectDomainRefusal,
  planProjectDomainRemoval,
  projectDomainStatus,
  removeProjectDomain,
} from '../project-domain.ts';
import { ZeroTrustUnavailableError } from '../zero-trust/errors.ts';
import { OperatorError, dryRun, preview, readBody, stringField } from './common.ts';
import { zeroTrustOperatorError } from './zero-trust-routes.ts';

/** Say why a project's own domain couldn't be changed. The admin pages use the same mapping. */
export function projectDomainOperatorError(error: unknown): OperatorError {
  if (error instanceof OperatorError) {
    return error;
  }
  if (error instanceof ProjectDomainRefusal) {
    return new OperatorError(error.status, error.message, error.code, error.details);
  }
  if (error instanceof ZeroTrustUnavailableError) {
    return zeroTrustOperatorError(error, 'project domain change failed');
  }
  console.error('[project-domain] change failed', error);
  return new OperatorError(
    502,
    'This step failed because of a Cloudflare error. The completed steps are saved. Try again to continue.',
    'project_domain_step_failed',
  );
}

const hostnameField = (body: Record<string, unknown>) =>
  stringField(body, 'hostname', { maxLength: 253 }).toLowerCase();

/** What the caller got from the domain over HTTPS: the router's answer, or that it couldn't read it. */
export function projectDomainAnswer(
  body: Record<string, unknown>,
): ProjectDomainAnswer | 'unreadable' | null {
  if (body.reached === true) {
    return 'unreadable';
  }
  if (typeof body.answer !== 'object' || body.answer === null) {
    return null;
  }
  const answer = body.answer as Record<string, unknown>;
  return {
    installationId: stringField(answer, 'installationId', { maxLength: 200 }),
    hostname: hostnameField(answer),
  };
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
 * Do the next step of the setup, so a client can show each one as it runs. The last one takes what
 * `PROJECT_DOMAIN_CHECK_PATH` answered as `answer`, or `reached: true` when it couldn't be read.
 */
projectDomainOperatorRoutes.post('/project-domains/:hostname/continue', async (context) =>
  context.json({
    setup: await continueProjectDomain(
      context.env,
      context.get('db'),
      context.req.param('hostname').toLowerCase(),
      projectDomainAnswer(await readBody(context)),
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
