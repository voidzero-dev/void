import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import { getActiveDeployment, getPendingDeploymentOperation } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { projectAccess } from '../middleware/project-access.ts';
import { userActor } from '../project-audit.ts';
import {
  listDurableObjectClasses,
  recordDurableObjectClassDeletion,
} from '../provisioning/durable-object-classes.ts';
import {
  finishDurableObjectDeletion,
  MAX_PROJECT_CLASSES,
} from '../provisioning/durable-objects.ts';
import { projectDeleting, requireProjectRouteCapability } from './project-access.ts';

const app = new Hono<ApiEnv>()

  .get('/:id/durable-objects', projectAccess('read'), async (context) =>
    context.json(
      await listDurableObjectClasses(context.get('db'), context.get('projectAccess').project),
    ),
  )

  // Permanently delete a class the live deployment does not use, with everything it stored.
  .delete('/:id/durable-objects/:className', projectAccess('delete-data'), async (context) => {
    const db = context.get('db');
    const projectId = context.get('projectAccess').project.id;
    const className = context.req.param('className');

    const deletion = await db.transaction(async (tx) => {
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
          'A deployment or rollback is in progress. Delete the class when it completes.',
          { deployment: running.id },
        );
      }
      const result = await recordDurableObjectClassDeletion(
        tx,
        access.project,
        className,
        userActor(context.get('user').id, access.role),
      );
      switch (result.status) {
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
            `A Workflow run still uses ${result.deploymentId}, which uses ${className}. Delete the class when the run finishes.`,
            { deployment: result.deploymentId },
          );
        case 'recorded':
          return result;
      }
    });
    if (deletion instanceof Response) {
      return deletion;
    }

    let storageDeleted = true;
    try {
      await finishDurableObjectDeletion(context.env, db, projectId, deletion.worker);
    } catch (error) {
      // The recorded job stays, and the scheduled runner retries it.
      storageDeleted = false;
      console.warn('[durable-objects] storage deletion will be retried', {
        worker: deletion.worker,
        err: error instanceof Error ? error.message : String(error),
      });
    }
    return context.json({
      ok: true,
      className,
      storageDeleted,
      retiredDeployments: deletion.retiredDeployments,
      remaining: deletion.remaining,
      limit: MAX_PROJECT_CLASSES,
    });
  });

export default app;
