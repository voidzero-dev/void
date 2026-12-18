/**
 * App-to-app calls on the platform (record 0105): the bindings a caller's production Worker gets,
 * and the `appCallers` and `appCallRoutes` a callee's routing entry carries. Both name projects by ID, resolved from the
 * slugs in the manifest at deploy, so a slug that is later deleted and taken by another project
 * fails closed instead of reaching the new owner.
 */
import { appCallBindingName } from '@void/deploy-core';
import type { AppCallBindingProps, AppCallRoutes } from '@void/edge/app-call';
import type { Db } from './db.ts';
import { getProjectBySlug } from './db/projects.ts';
import { ensurePersonGrantKey } from './person-grant-key.ts';
import type { WorkerBinding } from './provisioning/provision.ts';
import type { DeployManifest, Project } from './types.ts';

/** Dispatch's Worker on a platform that doesn't name it, the hosted default. */
const DEFAULT_DISPATCH_SERVICE = 'void-dispatch';

/** A deploy that names a project the platform doesn't have. */
export class AppCallProjectError extends Error {
  override name = 'AppCallProjectError';
}

async function findProject(db: Db, slug: string): Promise<Project | null> {
  const project = await getProjectBySlug(db, slug);
  return project && project.status !== 'deleting' && !project.preview_client_id ? project : null;
}

async function resolveProject(db: Db, slug: string, field: string): Promise<Project> {
  const project = await findProject(db, slug);
  if (!project) {
    throw new AppCallProjectError(
      `${field} names the project "${slug}", which this platform doesn't have. Deploy "${slug}" first, then deploy this app again.`,
    );
  }
  return project;
}

/** Whether a project's deployments take part in app calls: only production ones do. */
function isProduction(project: Pick<Project, 'preview_client_id'>): boolean {
  return !project.preview_client_id;
}

/**
 * The `__VOID_APP_*` service bindings for a caller's production deployment, one per declared app,
 * each to dispatch's `AppCallDispatcher` with props naming the caller and the target. A preview
 * gets none: preview code runs as the same project, so anyone who could push a preview could
 * otherwise call production callees as that project.
 */
export async function appCallBindings(
  db: Db,
  project: Pick<Project, 'id' | 'preview_client_id'>,
  manifest: Pick<DeployManifest, 'apps'>,
  dispatchService: string | undefined,
): Promise<Array<WorkerBinding>> {
  if (!manifest.apps || !isProduction(project)) {
    return [];
  }
  const bindings: Array<WorkerBinding> = [];
  for (const [name, { project: slug }] of Object.entries(manifest.apps)) {
    const target = await resolveProject(db, slug, `apps.${name}`);
    const props: AppCallBindingProps = {
      caller: project.id,
      target: { projectId: target.id, slug: target.slug },
    };
    bindings.push({
      type: 'service',
      name: appCallBindingName(name),
      service: dispatchService ?? DEFAULT_DISPATCH_SERVICE,
      entrypoint: 'AppCallDispatcher',
      props,
    });
  }
  return bindings;
}

/** The routing entry's app-call fields. */
export type AppCallRouting = {
  callsApps?: true;
  appCallers?: Record<string, string>;
  appCallRoutes?: AppCallRoutes;
};

/**
 * The routing entry's app-call fields for a deployment: `callsApps` when it declares apps, so
 * dispatch issues person grants on its requests, `appCallers`, each allowed project by ID with
 * its name in `callers`, and the manifest's `appCallRoutes`, which dispatch checks that name
 * against. All only for production. A new deploy fails on a project the platform doesn't have
 * (`unknown: 'fail'`). Publishing an existing deployment again, as a rollback does, leaves such a
 * caller out (`'skip'`): it can no longer call anyway.
 */
export async function resolveAppCallRouting(
  db: Db,
  project: Pick<Project, 'preview_client_id'>,
  manifest: Pick<DeployManifest, 'apps' | 'callers' | 'appCallRoutes'> | null,
  unknown: 'fail' | 'skip',
): Promise<AppCallRouting> {
  if (!manifest || !isProduction(project)) {
    return {};
  }
  const callers: Record<string, string> = {};
  for (const [app, { project: slug }] of Object.entries(manifest.callers ?? {})) {
    const caller =
      unknown === 'fail'
        ? await resolveProject(db, slug, `callers.${app}`)
        : await findProject(db, slug);
    if (!caller) {
      continue;
    }
    if (callers[caller.id]) {
      throw new AppCallProjectError(
        `callers.${app} and callers.${callers[caller.id]} both name "${slug}". Give each project one name.`,
      );
    }
    callers[caller.id] = app;
  }
  return {
    ...(manifest.apps && Object.keys(manifest.apps).length > 0 ? { callsApps: true } : {}),
    ...(Object.keys(callers).length > 0 ? { appCallers: callers } : {}),
    ...(Object.keys(callers).length > 0 && manifest.appCallRoutes
      ? { appCallRoutes: manifest.appCallRoutes }
      : {}),
  };
}

/**
 * `resolveAppCallRouting` for a routing entry about to be published, after storing the person grant
 * key when the entry makes dispatch issue grants. Every writer of a deployment's routing entry
 * (cutover, recovery and rollback) uses it, so a rollback also rolls back who may call.
 */
export async function publishAppCallRouting(
  db: Db,
  env: Readonly<{ ROUTING: KVNamespace; JWT_SECRET: string }>,
  project: Pick<Project, 'preview_client_id'>,
  manifest: Pick<DeployManifest, 'apps' | 'callers' | 'appCallRoutes'> | null,
): Promise<AppCallRouting> {
  const routing = await resolveAppCallRouting(db, project, manifest, 'skip');
  if (routing.callsApps) {
    await ensurePersonGrantKey(env.ROUTING, env.JWT_SECRET);
  }
  return routing;
}
