import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import { getActiveDeployment, getPendingDeploymentOperation } from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { projectAccess } from '../middleware/project-access.ts';
import type { ProjectAccess } from '../project-access.ts';
import { userActor } from '../project-audit.ts';
import { ProjectRequiresNormalizationError } from '../project-state.ts';
import {
  authorizeClassDeletion,
  listDurableObjectClasses,
  recordClassDeletion,
  settleClassDeletion,
} from '../provisioning/durable-object-classes.ts';
import type { AuthorizedClassDeletion } from '../provisioning/durable-object-classes.ts';
import { MAX_PROJECT_CLASSES } from '../provisioning/durable-objects.ts';
import { projectDeleting, requireProjectRouteCapability } from './project-access.ts';

/** Answer `409 project_requires_normalization` when the project doesn't record what is live. */
async function whenNormalized<T>(
  context: Context<ApiEnv>,
  run: () => Promise<T>,
): Promise<T | Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProjectRequiresNormalizationError) {
      return apiError(context, 409, error.code, error.message);
    }
    throw error;
  }
}

/** Run `use` with the deletion of a class, authorized under the project lock `use` still holds. */
async function withAuthorizedDeletion<T>(
  context: Context<ApiEnv>,
  className: string,
  use: (tx: Db, access: ProjectAccess, deletion: AuthorizedClassDeletion) => Promise<T>,
): Promise<T | Response> {
  const projectId = context.get('projectAccess').project.id;
  return whenNormalized(context, () =>
    context.get('db').transaction(async (tx) => {
      // The lock deploys, rollbacks and secret changes take.
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
      const access = await requireProjectRouteCapability(context, projectId, 'delete-data', tx);
      if (access instanceof Response) {
        return access;
      }
      if (access.project.status === 'deleting') {
        return projectDeleting(context, 410);
      }
      const running =
        (await getPendingDeploymentOperation(tx, projectId)) ??
        (await getActiveDeployment(tx, projectId));
      if (running) {
        return apiError(
          context,
          409,
          'deployment_in_progress',
          'A deployment, rollback or database restore is in progress. Delete the class when it completes.',
          { deployment: running.id },
        );
      }
      const deletion = await authorizeClassDeletion(tx, access.project, className);
      if (!('refused' in deletion)) {
        return use(tx, access, deletion);
      }
      switch (deletion.refused) {
        case 'missing':
          return apiError(
            context,
            404,
            'durable_object_class_not_found',
            `This project has no Durable Object class named ${className}. Run \`void project durable-objects list\` to see its classes.`,
          );
        case 'in-use':
          return apiError(
            context,
            409,
            'durable_object_class_in_use',
            `${className} is used by the live deployment. Remove it from the app and deploy, then delete it.`,
          );
        case 'workflow-running':
          return apiError(
            context,
            409,
            'durable_object_class_in_use',
            `A Workflow run still uses ${deletion.deploymentId}, which uses ${className}. Delete the class when the run finishes.`,
            { deployment: deletion.deploymentId },
          );
      }
    }),
  );
}

const app = new Hono<ApiEnv>()

  .get('/:id/durable-objects', projectAccess('read'), async (context) => {
    const result = await whenNormalized(context, () =>
      listDurableObjectClasses(context.get('db'), context.get('projectAccess').project),
    );
    return result instanceof Response ? result : context.json(result);
  })

  // What deleting a class would remove, or why it can't be deleted. Its `confirmation` goes with
  // the delete.
  .get(
    '/:id/durable-objects/:className/deletion',
    projectAccess('delete-data'),
    async (context) => {
      const className = context.req.param('className');
      return withAuthorizedDeletion(context, className, async (_tx, _access, deletion) =>
        context.json({
          className,
          storesData: deletion.storageId !== null,
          rollbackDeployments: deletion.rollbackDeployments,
          confirmation: deletion.confirmation,
        }),
      );
    },
  )

  // Permanently delete a class the live deployment does not use, with everything it stored.
  .delete('/:id/durable-objects/:className', projectAccess('delete-data'), async (context) => {
    const className = context.req.param('className');
    const confirmation = context.req.query('confirmation');
    if (!confirmation) {
      return apiError(
        context,
        400,
        'durable_object_confirmation_required',
        'This request does not say what was confirmed. Upgrade `void`, then run the command again.',
      );
    }
    const deletion = await withAuthorizedDeletion(context, className, async (tx, access, now) => {
      if (now.confirmation !== confirmation) {
        return apiError(
          context,
          409,
          'durable_object_deletion_changed',
          `Nothing was deleted, because ${className} or the deployments that use it changed after you confirmed. Run the command again to review it.`,
        );
      }
      const actor = userActor(context.get('user').id, access.role);
      return { ...now, ...(await recordClassDeletion(tx, access.project, now, actor)) };
    });
    if (deletion instanceof Response) {
      return deletion;
    }
    const outcome = await settleClassDeletion(
      context.env,
      context.get('db'),
      context.get('projectAccess').project.id,
      deletion,
    );
    const retiredDeployments = deletion.rollbackDeployments.map(({ id }) => id);
    if (outcome === 'canceled') {
      return apiError(
        context,
        409,
        'durable_object_deletion_canceled',
        `The deletion was canceled and the data was kept, because ${className} was deployed again before its data was deleted. Older deployments that use it still can't be rolled back to.`,
        { retiredDeployments },
      );
    }
    return context.json({
      className,
      storage: outcome,
      retiredDeployments,
      remaining: deletion.remaining,
      limit: MAX_PROJECT_CLASSES,
    });
  });

export default app;
