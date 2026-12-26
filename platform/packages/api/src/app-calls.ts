/**
 * App-to-app calls on the platform (record 0105): the bindings a caller's production Worker gets,
 * and the `appCallers` and `appCallRoutes` a callee's routing entry carries. Both name projects by
 * ID. A production deploy resolves each slug in `apps` and `callers` once, at admission, and
 * stores the project ID beside it in the deployment's manifest. Upload, cutover, rollback and
 * recovery use those stored IDs and never look a slug up again, so a slug that is later deleted
 * and taken by another account fails closed instead of reaching the new owner.
 */
import { appCallBindingName } from '@void/deploy-core';
import type { AppCallBindingProps, AppCallRoutes } from '@void/edge/app-call';
import { sql } from 'drizzle-orm';
import type { Db } from './db.ts';
import { getProjectBySlug } from './db/projects.ts';
import { ensurePersonGrantKey } from './person-grant-key.ts';
import type { WorkerBinding } from './provisioning/provision.ts';
import { deployments } from './schema.ts';
import type { DeployManifest, Project } from './types.ts';

/** Dispatch's Worker on a platform that doesn't name it, the hosted default. */
const DEFAULT_DISPATCH_SERVICE = 'void-dispatch';

/** Why a deploy's `apps` or `callers` are refused, as the API error code. */
type AppCallProjectErrorCode =
  | 'app_call_project_not_found'
  | 'app_call_project_changed'
  | 'app_call_project_named_twice';

/** A deploy whose `apps` or `callers` name a project the platform refuses. */
export class AppCallProjectError extends Error {
  override name = 'AppCallProjectError';
  readonly code: AppCallProjectErrorCode;

  constructor(code: AppCallProjectErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * An `apps` or `callers` entry as a production deployment stores it: the slug from the deploy,
 * and the ID of the project the platform resolved it to. Clients can't send `projectId`: the
 * manifest validator allows only `project` in these entries.
 */
type DeployedAppCallProject = Readonly<{ project: string; projectId: string }>;

type DeployedAppCalls = Readonly<{
  apps?: Readonly<Record<string, DeployedAppCallProject>>;
  callers?: Readonly<Record<string, DeployedAppCallProject>>;
}>;

/**
 * The project IDs of a production deployment's stored manifest. Only `withAppCallProjects` writes
 * `apps` and `callers` into a production deployment's manifest, always with their IDs.
 */
function deployedAppCalls(manifest: Pick<DeployManifest, 'apps' | 'callers'>): DeployedAppCalls {
  return manifest as DeployedAppCalls;
}

/** Whether a project's deployments take part in app calls: only production ones do. */
function isProduction(project: Pick<Project, 'preview_client_id'>): boolean {
  return !project.preview_client_id;
}

/**
 * The project ID each of `slugs` was last deployed with: from the newest deployment that stored one,
 * among the live deployment and the deployments newer than it that went live, which only a
 * rollback leaves. Older deployments don't count, so removing an entry, deploying and adding it
 * back accepts the project that has the name now.
 */
async function deployedProjectIds(
  db: Db,
  liveDeploymentId: string,
  slugs: ReadonlyArray<string>,
): Promise<Map<string, string>> {
  const result = await db.execute<{ slug: string; project_id: string }>(sql`
    SELECT DISTINCT ON (entry.value->>'project')
      entry.value->>'project' AS slug, entry.value->>'projectId' AS project_id
    FROM ${deployments} deployment
    CROSS JOIN LATERAL (
      SELECT value FROM jsonb_each(COALESCE(deployment.manifest::jsonb->'apps', '{}'::jsonb))
      UNION ALL
      SELECT value FROM jsonb_each(COALESCE(deployment.manifest::jsonb->'callers', '{}'::jsonb))
    ) entry
    JOIN ${deployments} live ON live.id = ${liveDeploymentId}
    WHERE deployment.project_id = live.project_id
      AND deployment.created_at >= live.created_at
      AND deployment.deployed_at IS NOT NULL
      AND entry.value->>'project' IN (${sql.join(
        slugs.map((slug) => sql`${slug}`),
        sql`, `,
      )})
    ORDER BY entry.value->>'project', deployment.created_at DESC`);
  return new Map(result.rows.map(({ slug, project_id }) => [slug, project_id]));
}

/**
 * `manifest` with the ID of each project its `apps` and `callers` name, resolved from the slugs,
 * for a production deployment to store. A slug that resolves to a different project than it was
 * last deployed with fails the deploy, unless that project has the deploying project's owner, who
 * recreated it: another account may have taken the name after it was deleted.
 *
 * A queued deploy resolves twice: when it's accepted, and when the queue runs it, with the
 * `accepted` IDs. A slug that no longer has its accepted project then fails the deploy, whoever
 * owns the name now.
 */
export async function withAppCallProjects<
  Manifest extends Pick<DeployManifest, 'apps' | 'callers'>,
>(
  db: Db,
  project: Pick<Project, 'user_id' | 'preview_client_id' | 'active_deployment_id'>,
  manifest: Manifest,
  accepted?: Readonly<Record<string, string>>,
): Promise<Manifest> {
  if (!isProduction(project) || (!manifest.apps && !manifest.callers)) {
    return manifest;
  }
  const slugs = [
    ...Object.values(manifest.apps ?? {}),
    ...Object.values(manifest.callers ?? {}),
  ].map(({ project: slug }) => slug);
  const deployedIds =
    project.active_deployment_id && slugs.length > 0
      ? await deployedProjectIds(db, project.active_deployment_id, slugs)
      : new Map<string, string>();
  const resolve = async (
    field: string,
    entries: Readonly<Record<string, { project: string }>> | undefined,
  ): Promise<Record<string, DeployedAppCallProject> | undefined> => {
    if (!entries) {
      return undefined;
    }
    const resolved: Record<string, DeployedAppCallProject> = {};
    for (const [name, { project: slug }] of Object.entries(entries)) {
      const named = await getProjectBySlug(db, slug);
      if (accepted && (named?.id !== accepted[slug] || named?.status === 'deleting')) {
        throw new AppCallProjectError(
          'app_call_project_changed',
          `${field}.${name} names the project "${slug}", which was deleted or replaced after this deploy was accepted. Deploy again to use the project that has the name now.`,
        );
      }
      if (!named || named.status === 'deleting' || named.preview_client_id) {
        throw new AppCallProjectError(
          'app_call_project_not_found',
          `${field}.${name} names the project "${slug}", which this platform doesn't have. Create it first by running \`void project link\` in its app's directory and choosing "Create new project", then deploy this app again. Two apps that name each other can both deploy once both projects exist.`,
        );
      }
      const deployedId = deployedIds.get(slug);
      if (
        deployedId !== undefined &&
        deployedId !== named.id &&
        named.user_id !== project.user_id
      ) {
        throw new AppCallProjectError(
          'app_call_project_changed',
          `${field}.${name} names the project "${slug}", which now belongs to a different project than the one this app was last deployed with. If that project is the one you mean, remove ${field}.${name}, deploy, then add it back and deploy again. Otherwise point ${field}.${name} at the right project.`,
        );
      }
      resolved[name] = { project: slug, projectId: named.id };
    }
    return resolved;
  };
  const apps = await resolve('apps', manifest.apps);
  const callers = await resolve('callers', manifest.callers);
  const callerNames = new Map<string, string>();
  for (const [name, { project: slug, projectId }] of Object.entries(callers ?? {})) {
    const other = callerNames.get(projectId);
    if (other !== undefined) {
      throw new AppCallProjectError(
        'app_call_project_named_twice',
        `callers.${name} and callers.${other} both name "${slug}". Give each project one name.`,
      );
    }
    callerNames.set(projectId, name);
  }
  return { ...manifest, ...(apps && { apps }), ...(callers && { callers }) };
}

/** The project ID of each slug that `withAppCallProjects` resolved in `manifest`. */
export function appCallProjectIds(
  manifest: Pick<DeployManifest, 'apps' | 'callers'>,
): Record<string, string> {
  const { apps, callers } = deployedAppCalls(manifest);
  return Object.fromEntries(
    [...Object.values(apps ?? {}), ...Object.values(callers ?? {})].map(
      ({ project, projectId }) => [project, projectId],
    ),
  );
}

/**
 * The `__VOID_APP_*` service bindings for a caller's production deployment, one per declared app,
 * each to dispatch's `AppCallDispatcher` with props naming the caller and the target. A preview
 * gets none: preview code runs as the same project, so anyone who could push a preview could
 * otherwise call production callees as that project.
 */
export function appCallBindings(
  project: Pick<Project, 'id' | 'preview_client_id'>,
  manifest: Pick<DeployManifest, 'apps' | 'callers'>,
  dispatchService: string | undefined,
): Array<WorkerBinding> {
  if (!isProduction(project)) {
    return [];
  }
  return Object.entries(deployedAppCalls(manifest).apps ?? {}).map(
    ([name, { project: slug, projectId }]) => {
      const props: AppCallBindingProps = { caller: project.id, target: { projectId, slug } };
      return {
        type: 'service',
        name: appCallBindingName(name),
        service: dispatchService ?? DEFAULT_DISPATCH_SERVICE,
        entrypoint: 'AppCallDispatcher',
        props,
      };
    },
  );
}

/** The routing entry's app-call fields. */
export type AppCallRouting = {
  callsApps?: true;
  appCallers?: Record<string, string>;
  appCallRoutes?: AppCallRoutes;
  appCallSocketRoutes?: AppCallRoutes;
};

/**
 * The routing entry's app-call fields for a production deployment, from the IDs its manifest
 * stores: `callsApps` when it declares apps, so dispatch issues person grants on its requests,
 * `appCallers`, each allowed project by ID with its name in `callers`, and the manifest's
 * `appCallRoutes` and `appCallSocketRoutes`, which dispatch checks that name against. Every writer of a deployment's
 * routing entry (cutover, recovery and rollback) uses it, after storing the person grant key when
 * the entry makes dispatch issue grants, so a rollback also rolls back who may call.
 */
export async function publishAppCallRouting(
  env: Readonly<{ ROUTING: KVNamespace; JWT_SECRET: string }>,
  project: Pick<Project, 'preview_client_id'>,
  manifest: Pick<
    DeployManifest,
    'apps' | 'callers' | 'appCallRoutes' | 'appCallSocketRoutes'
  > | null,
): Promise<AppCallRouting> {
  if (!manifest || !isProduction(project)) {
    return {};
  }
  const callers = Object.fromEntries(
    Object.entries(deployedAppCalls(manifest).callers ?? {}).map(([name, { projectId }]) => [
      projectId,
      name,
    ]),
  );
  const hasCallers = Object.keys(callers).length > 0;
  const callsApps = !!manifest.apps && Object.keys(manifest.apps).length > 0;
  if (callsApps) {
    await ensurePersonGrantKey(env.ROUTING, env.JWT_SECRET);
  }
  return {
    ...(callsApps ? { callsApps: true } : {}),
    ...(hasCallers ? { appCallers: callers } : {}),
    ...(hasCallers && manifest.appCallRoutes ? { appCallRoutes: manifest.appCallRoutes } : {}),
    ...(hasCallers && manifest.appCallSocketRoutes
      ? { appCallSocketRoutes: manifest.appCallSocketRoutes }
      : {}),
  };
}
