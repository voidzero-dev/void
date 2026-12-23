import { isRecord, manifestBindingNames } from '@void/deploy-core';
import { projectBindingCatalog } from '@void/platform';
import { and, eq, isNull, inArray } from 'drizzle-orm';
import { array, boolean, object, parse, string } from 'valibot';
import type { Db, DbOrTx } from './db.ts';
import type { ApiEnv } from './env.ts';
import { OperatorError } from './operator/common.ts';
import { getPlatformSetting, setPlatformSetting } from './platform-settings.ts';
import type { WorkerBinding } from './provisioning/provision.ts';
import { isReservedBindingName } from './reserved-bindings.ts';
import {
  deployments,
  platformSettings,
  projects,
  projectOwnershipPeriods,
  projectSecrets,
  users,
} from './schema.ts';

type Env = ApiEnv['Bindings'];
const policySchema = object({
  enabled: boolean(),
  grants: array(
    object({
      id: string(),
      resourceId: string(),
      projectId: string(),
      periodId: string(),
      alias: string(),
    }),
  ),
});
const disabled = { enabled: false, grants: [] };
function configuration(env: Env) {
  if (
    !env.PLATFORM_INSTALLATION_ID ||
    !env.PLATFORM_BINDING_SERVICE ||
    !env.PLATFORM_PROJECT_BINDINGS
  ) {
    return null;
  }
  if (env.PLATFORM_AUTH_DATABASE_UNCACHED !== 'true') {
    throw new OperatorError(
      503,
      'Project bindings require an uncached authentication database. Upgrade the platform.',
      'capability_unavailable',
    );
  }
  return {
    key: 'project-bindings:' + env.PLATFORM_INSTALLATION_ID,
    resources: projectBindingCatalog(JSON.parse(env.PLATFORM_PROJECT_BINDINGS)),
  };
}
export async function projectBindingSettings(db: DbOrTx, env: Env) {
  const config = configuration(env);
  const policy = config
    ? parse(policySchema, (await getPlatformSetting(db, config.key)) ?? disabled)
    : disabled;
  const periods = policy.grants.length
    ? await db
        .select({ id: projectOwnershipPeriods.id, slug: projects.slug })
        .from(projectOwnershipPeriods)
        .innerJoin(projects, eq(projects.id, projectOwnershipPeriods.project_id))
        .where(
          and(
            isNull(projectOwnershipPeriods.ends_at),
            inArray(
              projectOwnershipPeriods.id,
              policy.grants.map((g) => g.periodId),
            ),
          ),
        )
    : [];
  const names = new Map(periods.map((row) => [row.id, row.slug]));
  return {
    configured: !!config,
    resources: (config?.resources ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      kind: 'service' in r ? ('service' as const) : ('secret' as const),
    })),
    enabled: policy.enabled,
    grants: policy.grants.map(({ periodId, ...grant }) => ({
      ...grant,
      projectName: names.get(periodId) ?? null,
    })),
  };
}

function owners(db: DbOrTx, projectId: string) {
  return db
    .select({
      periodId: projectOwnershipPeriods.id,
      active: projects.active_deployment_id,
      slug: projects.slug,
    })
    .from(projects)
    .innerJoin(users, eq(users.id, projects.user_id))
    .innerJoin(
      projectOwnershipPeriods,
      and(
        eq(projectOwnershipPeriods.project_id, projects.id),
        eq(projectOwnershipPeriods.owner_user_id, projects.user_id),
        isNull(projectOwnershipPeriods.ends_at),
      ),
    )
    .where(
      and(
        eq(projects.id, projectId),
        isNull(projects.preview_client_id),
        eq(projects.status, 'active'),
        isNull(users.suspended_reason),
      ),
    );
}

export type BindingChange =
  | { action: 'enable' | 'disable' }
  | { action: 'revoke'; grantId: string }
  | { action: 'grant'; resourceId: string; projectId: string; alias: string };
export function bindingChange(action: string, body: Record<string, unknown>): BindingChange {
  if (action === 'enable' || action === 'disable') {
    return { action };
  }
  if (action === 'revoke' && typeof body.grantId === 'string') {
    return { action, grantId: body.grantId };
  }
  if (
    action === 'grant' &&
    typeof body.resourceId === 'string' &&
    typeof body.projectId === 'string' &&
    typeof body.alias === 'string' &&
    /^[A-Z][A-Z0-9_]{0,62}$/.test(body.alias) &&
    !body.alias.startsWith('VOID_') &&
    !isReservedBindingName(body.alias)
  ) {
    return { action, resourceId: body.resourceId, projectId: body.projectId, alias: body.alias };
  }
  throw new OperatorError(
    400,
    'Choose a resource, a project and an available uppercase binding name.',
    'invalid_argument',
  );
}

// A single locked policy per installation serializes concurrent changes, including disable.
// A revoked grant ID is never reused, even if all three displayed fields match.
export async function changeProjectBindings(
  db: Db,
  env: Env,
  change: BindingChange,
  preview = false,
) {
  const config = configuration(env);
  if (!config) {
    throw new OperatorError(
      409,
      'Configure resources with void platform upgrade --bindings first.',
      'capability_unavailable',
    );
  }
  const { key, resources } = config;
  return db.transaction(async (tx) => {
    if (!preview) {
      await tx.insert(platformSettings).values({ key, value: disabled }).onConflictDoNothing();
      await tx
        .select({ key: platformSettings.key })
        .from(platformSettings)
        .where(eq(platformSettings.key, key))
        .for('update');
    }
    const policy = parse(policySchema, (await getPlatformSetting(tx, key)) ?? disabled);
    let target: { project: string; resource: string; access: string } | undefined;
    switch (change.action) {
      case 'enable':
        policy.enabled = true;
        break;
      case 'disable':
        policy.enabled = false;
        policy.grants = [];
        break;
      case 'revoke': {
        const index = policy.grants.findIndex((g) => g.id === change.grantId);
        if (index === -1) {
          throw new OperatorError(404, 'Grant no longer exists.', 'not_found');
        }
        policy.grants.splice(index, 1);
        break;
      }
      case 'grant': {
        if (!policy.enabled) {
          throw new OperatorError(409, 'Enable project bindings first.', 'invalid_state');
        }
        const { projectId, resourceId, alias } = change;
        const resource = resources.find((r) => r.id === resourceId);
        if (!resource) {
          throw new OperatorError(404, 'Choose an approved resource.', 'not_found');
        }
        const [owner] = await owners(tx, projectId).for('update', { of: projects });
        if (!owner) {
          throw new OperatorError(409, 'Choose an active production project.', 'invalid_state');
        }
        target = {
          project: owner.slug,
          resource: resource.name,
          access:
            'service' in resource
              ? 'Call the service with fetch()'
              : 'Read and copy the secret value',
        };
        if (owner.active) {
          const [live] = await tx
            .select({ manifest: deployments.manifest })
            .from(deployments)
            .where(eq(deployments.id, owner.active));
          const manifest: unknown = live?.manifest && JSON.parse(live.manifest);
          if (
            manifestBindingNames(manifest).has(alias) ||
            (isRecord(manifest) && isRecord(manifest.vars) && Object.hasOwn(manifest.vars, alias))
          ) {
            throw new OperatorError(
              409,
              'The live app already uses that binding name. Choose another name.',
              'conflict',
            );
          }
        }
        const [secret] = await tx
          .select({ name: projectSecrets.name })
          .from(projectSecrets)
          .where(and(eq(projectSecrets.project_id, projectId), eq(projectSecrets.name, alias)));
        if (
          secret ||
          policy.grants.some(
            (g) => g.projectId === projectId && (g.alias === alias || g.resourceId === resourceId),
          )
        ) {
          throw new OperatorError(
            409,
            'This project already uses the name or resource. Remove the existing grant or secret first.',
            'conflict',
          );
        }
        if (policy.grants.length >= 512) {
          throw new OperatorError(
            409,
            'Remove unused grants before adding more. The platform supports 512 grants.',
            'invalid_state',
          );
        }
        policy.grants.push({
          id: crypto.randomUUID(),
          resourceId,
          projectId,
          alias,
          periodId: owner.periodId,
        });
        break;
      }
    }
    if (!preview) {
      await setPlatformSetting(tx, key, policy);
    }
    return { enabled: policy.enabled, count: policy.grants.length, ...target };
  });
}

export type BindingIdentity = {
  installationId: string;
  projectId: string;
  grantId: string;
  resourceId: string;
  alias: string;
};

// Read the grant and current ownership in the same SQL snapshot on every use.
// Transferring a project back does not restore its previous owner's grants.
async function liveBindings(db: DbOrTx, env: Env, projectId: string) {
  const config = configuration(env);
  if (!config) {
    return [];
  }
  const currentOwner = owners(db, projectId).as('current_owner');
  const [row] = await db
    .select({ value: platformSettings.value, periodId: currentOwner.periodId })
    .from(platformSettings)
    .crossJoin(currentOwner)
    .where(eq(platformSettings.key, config.key));
  if (!row) {
    return [];
  }
  const policy = parse(policySchema, row.value);
  if (!policy.enabled) {
    return [];
  }
  return policy.grants.flatMap((grant) => {
    if (grant.projectId !== projectId || grant.periodId !== row.periodId) {
      return [];
    }
    const resource = config.resources.find((r) => r.id === grant.resourceId);
    return resource ? [{ grant, resource }] : [];
  });
}

export async function projectWorkerBindings(
  db: DbOrTx,
  env: Env,
  project: Pick<typeof projects.$inferSelect, 'id' | 'preview_client_id'>,
): Promise<Array<WorkerBinding>> {
  const service = env.PLATFORM_BINDING_SERVICE,
    installationId = env.PLATFORM_INSTALLATION_ID;
  if (!service || !installationId || project.preview_client_id !== null) {
    return [];
  }
  return (await liveBindings(db, env, project.id)).map(({ grant, resource }) => {
    const props: BindingIdentity = {
      installationId,
      projectId: project.id,
      grantId: grant.id,
      resourceId: resource.id,
      alias: grant.alias,
    };
    return {
      type: 'service',
      service,
      entrypoint: 'service' in resource ? 'ProjectService' : 'ProjectSecret',
      name: grant.alias,
      props,
    };
  });
}

export async function authorizedResource(db: DbOrTx, env: Env, props: BindingIdentity) {
  if (
    !props ||
    props.installationId !== env.PLATFORM_INSTALLATION_ID ||
    !props.projectId ||
    env.PLATFORM_TRAFFIC_STATE !== 'enabled'
  ) {
    return;
  }
  return (await liveBindings(db, env, props.projectId)).find(
    ({ grant }) =>
      grant.id === props.grantId &&
      grant.resourceId === props.resourceId &&
      grant.alias === props.alias,
  )?.resource;
}
