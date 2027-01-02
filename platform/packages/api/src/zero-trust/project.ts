import { retry } from '@void/deploy-core/async';
import type { ProjectZeroTrustRouting } from '@void/edge';
import { PLATFORM_HEALTH_HOSTNAME_LABEL } from '@void/platform';
import type { Db } from '../db.ts';
import { getProject, mayHaveSubdomainsAtAccess, mayServeSubdomains } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { requireProjectCapability } from '../project-access.ts';
import {
  installationAdminActor,
  recordProjectAuditEvent,
  SYSTEM_ACTOR,
  userActor,
} from '../project-audit.ts';
import type { ProjectAuditActor } from '../project-audit.ts';
import { subdomainsDomainLimitMessage } from '../project-subdomains.ts';
import type { projectZeroTrust } from '../schema.ts';
import { pokeSecurityScanScheduler } from '../security/enqueue.ts';
import {
  cancelOpenRequestForProtect,
  gateAsk,
  gateBypass,
  gateFlip,
  readGateState,
  readOpenPublicRequest,
  recordProtectionChange,
} from '../security/public-gate.ts';
import type {
  GateEffects,
  GateRequestedVia,
  GateStep,
  PublicRequestRow,
} from '../security/public-gate.ts';
import type { DeployManifest, Project, ProjectZeroTrust } from '../types.ts';
import type { ZeroTrustCloudflareClient } from './cloudflare.ts';
import { bypassPolicy, reusablePolicyReferences } from './cloudflare.ts';
import { readZeroTrustConfigurationStrict } from './configuration.ts';
import type { ManagedAccessApplication, ZeroTrustConfiguration } from './configuration.ts';
import { ZeroTrustUnavailableError } from './errors.ts';
import {
  lockZeroTrustConfiguration,
  UnrecordedRollback,
  withProjectZeroTrustLock,
} from './lock.ts';
import type { RecordProjectErrors } from './lock.ts';
import {
  publishProjectZeroTrustRoutingLocked,
  requiredRoutingBudget,
  resolveProjectZeroTrustRouting,
  resolveProjectZeroTrustRoutingForPublication,
  routingProtection,
} from './routing.ts';
import type { RoutingBudget } from './routing.ts';
import {
  applicationName,
  clientForConfiguration,
  getProjectZeroTrustState,
  initialProjectProtection,
  markProjectCustomDomainsChanged,
  projectApplicationReference,
  projectCustomDomainLimit,
  projectDestinations,
  projectZeroTrustAvailable,
  putProjectState,
  sameConfiguration,
  updateProjectState,
} from './state.ts';
import type { ProjectDestinations } from './state.ts';

/**
 * The operation a reconciled row completes. A public row is complete once its
 * bypass and routes are done, which the public-bypass phase already does. A
 * protected row depends on the wildcard audience, so it completes only after
 * the wildcard phase.
 */
function completedProjectOperation(
  configuration: ZeroTrustConfiguration,
  publicProject: boolean,
): string | null {
  const operation = configuration.operation;
  if (!operation || operation.kind === 'disable') {
    return null;
  }
  return operation.phase === 'projects' || (publicProject && operation.phase === 'public-bypasses')
    ? operation.id
    : null;
}

type ProjectReconciliationOptions = {
  /** Internal proof from the custom-hostname activation gate, never from request input. */
  verifiedDomainId?: string;
  /** Snapshot owned by an installation operation; it must still match under the lock. */
  configuration?: ZeroTrustConfiguration;
  client?: ZeroTrustCloudflareClient;
  desiredProtection?: boolean;
  /** Turn Access Managed OAuth on or off. It takes effect while the project is protected. */
  managedOAuth?: boolean;
  routingBudget?: RoutingBudget;
  /** Recheck this user's `settings` capability under the project lock. */
  actorUserId?: string;
  /**
   * Use the configuration saved under the lock even while an installation
   * operation runs. Domain changes must not wait for the whole operation.
   */
  duringOperation?: boolean;
  /** Who asked, for a platform admin acting from the admin panel or the operator route. */
  requester?: Readonly<{ userId: string | null; via: Exclude<GateRequestedVia, 'project'> }>;
  /**
   * The public gate (spec §5.5). `ask`: a person turns protection off. `flip`: the gate's
   * own re-check of the open request (ingest, resolve, cutover, rollback, hourly).
   * `bypass`: skip the scan. Without it the gate is not consulted.
   */
  gate?:
    | Readonly<{ kind: 'ask' }>
    | Readonly<{ kind: 'flip'; requestId: string }>
    | Readonly<{
        kind: 'bypass';
        requestId: string | null;
        reason: string;
        actor: ProjectAuditActor & { kind: 'user' | 'installation_admin'; userId: string };
      }>;
};

/** What a checkpoint committed. `held`: the request holds the project, the row is unchanged. */
type CheckpointResult = Readonly<{
  row: ProjectZeroTrust;
  request: PublicRequestRow | null;
  held: boolean;
  poke: boolean;
  /** A bypass: what it skipped. */
  skipped: string | null;
}>;

function savedConfigurationAllows(
  saved: ZeroTrustConfiguration | null,
  options?: ProjectReconciliationOptions,
): saved is ZeroTrustConfiguration {
  return options?.duringOperation
    ? !!saved?.enabled && !!saved.wildcardApplication && saved.operation?.kind !== 'disable'
    : projectZeroTrustAvailable(saved);
}

async function checkpointProjectReconciliation(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  options?: ProjectReconciliationOptions,
): Promise<CheckpointResult> {
  return withProjectZeroTrustLock(db, projectId, async (lockedDb) => {
    // The route precheck can go stale. Team and ownership changes share this
    // lock, so authorize again before committing the new intent. Platform
    // callers (operators, maintenance, domain hooks) have no actor here.
    const access = options?.actorUserId
      ? await requireProjectCapability(lockedDb, projectId, options.actorUserId, 'settings')
      : null;
    const project = await getProject(lockedDb, projectId);
    if (!project || project.status === 'deleting') {
      throw new ZeroTrustUnavailableError('Project is unavailable.');
    }
    const effects: GateEffects = { poke: false };
    let step: GateStep = { kind: 'open' };
    const held = async (request: PublicRequestRow | null): Promise<CheckpointResult> => {
      const row = await getProjectZeroTrustState(lockedDb, projectId);
      if (!row) {
        throw new ZeroTrustUnavailableError('Project Zero Trust state is unavailable.');
      }
      return { row, request, held: true, poke: effects.poke, skipped: null };
    };
    const intent = options?.gate;
    if (intent?.kind === 'flip') {
      // Judge first: a hold is recorded even while Zero Trust is busy; only a pass
      // needs the checks below.
      const flip = await gateFlip(lockedDb, env, {
        projectId,
        requestId: intent.requestId,
        effects,
      });
      if (flip.kind === 'closed') {
        return held(null);
      }
      if (flip.kind === 'held') {
        return held(flip.request);
      }
      step = flip;
    }
    const saved = await readZeroTrustConfigurationStrict(lockedDb);
    const configuration = options?.configuration ?? saved;
    if (
      !configuration ||
      configuration.operation?.kind === 'disable' ||
      (options?.configuration && !sameConfiguration(configuration, saved)) ||
      (!options?.configuration && !savedConfigurationAllows(saved, options))
    ) {
      throw new ZeroTrustUnavailableError('Project Zero Trust is not ready on this platform.');
    }
    const existing = await getProjectZeroTrustState(lockedDb, projectId);
    if (
      intent?.kind === 'ask' &&
      options?.desiredProtection === false &&
      existing?.desired_protected
    ) {
      const via = options.requester?.via ?? 'project';
      step = await gateAsk(lockedDb, env, {
        project,
        via,
        actor: options.requester
          ? installationAdminActor(options.requester.userId)
          : { kind: 'user', userId: options.actorUserId ?? null, role: access?.role ?? null },
        effects,
      });
      if (step.kind === 'held') {
        return held(step.request);
      }
    }
    if (intent?.kind === 'bypass') {
      step = await gateBypass(lockedDb, env, {
        projectId,
        slug: project.slug,
        requestId: intent.requestId,
        reason: intent.reason,
        actor: intent.actor,
        effects,
      });
    }
    const desired =
      options?.desiredProtection ??
      existing?.desired_protected ??
      initialProjectProtection(configuration, project);
    if (desired && configuration.publicAccess) {
      throw new ZeroTrustUnavailableError(
        'Choose company identity providers and policies in Admin → Zero Trust before protecting a project.',
      );
    }
    const destinations = await projectDestinations(env, lockedDb, project, desired, {
      verifiedDomainId: options?.verifiedDomainId,
    });
    const wasManagedOAuth = existing?.managed_oauth ?? false;
    if (options?.managedOAuth && !wasManagedOAuth) {
      // A protected, settled project has no public exception left on its platform hostnames.
      if (!desired || !existing?.effective_protected || existing.status !== 'ready') {
        throw new ZeroTrustUnavailableError(
          'Protect the project, and let that finish, before turning on Managed OAuth.',
        );
      }
      if (project.slug === PLATFORM_HEALTH_HOSTNAME_LABEL) {
        throw new ZeroTrustUnavailableError(
          'Managed OAuth is not available on the platform health hostname.',
        );
      }
      const limit = projectCustomDomainLimit(destinations.subdomains.length > 0, true);
      if (destinations.custom.length > limit) {
        throw new ZeroTrustUnavailableError(
          `Managed OAuth supports at most ${limit} custom domains on this project.`,
        );
      }
    }
    // Only protected projects keep it, so an approved public transition turns it off.
    const managedOAuth = desired && (options?.managedOAuth ?? wasManagedOAuth);
    const platformHostnames = managedOAuth ? [...destinations.platform].sort() : [];
    const confirmedHostnames = [
      ...(existing?.protected_application_platform_hostnames ?? []),
    ].sort();
    const values: Partial<typeof projectZeroTrust.$inferInsert> = {
      desired_protected: desired,
      managed_oauth: managedOAuth,
      // The platform hostnames are about to change application. Committed before the Access
      // write, so routing waits even if its response is lost.
      ...(desired && platformHostnames.join() !== confirmedHostnames.join()
        ? { protected_application_platform_pending: true }
        : {}),
      status: 'reconciling',
      last_error: null,
      ...(existing?.desired_protected !== desired ? { routing_cursor: null } : {}),
    };
    if (!desired && !existing?.bypass_application_name) {
      values.bypass_application_name = await applicationName(env, `public-${project.id}`);
    }
    if (
      ((destinations.custom.length > 0 && (desired || configuration.managePublicCustomDomains)) ||
        ((destinations.subdomains.length > 0 || managedOAuth) && desired)) &&
      !existing?.protected_application_name
    ) {
      values.protected_application_name = await applicationName(env, `protected-${project.id}`);
    }
    const row = await putProjectState(lockedDb, projectId, values);
    const actor = options?.requester
      ? installationAdminActor(options.requester.userId)
      : intent?.kind === 'bypass'
        ? intent.actor
        : options?.actorUserId
          ? userActor(options.actorUserId, access?.role ?? null)
          : null;
    // An asked-for change only: a first reconcile that applies the initial protection is not one.
    if (
      options?.desiredProtection !== undefined &&
      (existing?.desired_protected ?? false) !== options.desiredProtection
    ) {
      await recordProtectionChange(lockedDb, { projectId, protectedNow: desired, actor });
    }
    if (managedOAuth !== wasManagedOAuth) {
      await recordProjectAuditEvent(lockedDb, {
        projectId,
        actor: actor ?? SYSTEM_ACTOR,
        action: managedOAuth ? 'managed_oauth_on' : 'managed_oauth_off',
      });
    }
    // The request closes in the transaction that writes `desired_protected = false`.
    const request = step.kind === 'go' ? await step.complete(lockedDb) : null;
    return {
      row,
      request,
      held: false,
      poke: effects.poke,
      skipped: step.kind === 'go' ? (step.skipped ?? null) : null,
    };
  });
}

/**
 * Public transition, under the project lock: ensure the bypass, publish every
 * route without enforcement, mark the project effectively public, then delete
 * its protected application. It needs no wildcard application.
 *
 * The names of `routing.subdomains` leave the protected application before they join the bypass, so
 * two applications never claim them. In between they are closed.
 */
async function reconcilePublicProjectLocked(
  env: ApiEnv['Bindings'],
  lockedDb: Db,
  project: Project,
  current: ProjectZeroTrust,
  destinations: ProjectDestinations,
  client: ZeroTrustCloudflareClient,
  configuration: ZeroTrustConfiguration,
  routingBudget?: RoutingBudget,
): Promise<ProjectZeroTrust> {
  if (!current.bypass_application_name) {
    throw new Error('The project public application checkpoint is missing.');
  }
  if (
    current.protected_application_platform_hostnames?.length ||
    current.protected_application_platform_pending
  ) {
    // The bypass needs the platform hostnames the Managed OAuth application holds or may hold.
    await client.deleteApplication(
      current.protected_application_id,
      current.protected_application_name,
    );
    await updateProjectState(lockedDb, project.id, {
      protected_application_id: null,
      protected_application_audience: null,
      protected_application_platform_hostnames: null,
      protected_application_platform_pending: false,
    });
  }
  const bypassName = current.bypass_application_name;
  const putBypass = async (subdomains: ReadonlyArray<string>) => {
    const bypass = await client.ensureApplication(
      {
        name: bypassName,
        destinations: [...destinations.platform, ...subdomains],
        policies: bypassPolicy('Void project is public'),
      },
      projectApplicationReference(current, 'bypass'),
    );
    await updateProjectState(lockedDb, project.id, {
      bypass_application_id: bypass.id,
      bypass_application_name: bypass.name,
    });
  };
  const putPublicCustom = async (): Promise<ManagedAccessApplication> => {
    if (!current.protected_application_name) {
      throw new Error('The custom-domain Access checkpoint is missing.');
    }
    const application = await client.ensureApplication(
      {
        name: current.protected_application_name,
        destinations: destinations.custom,
        policies: bypassPolicy('Void project is public'),
      },
      projectApplicationReference(current, 'protected'),
    );
    await updateProjectState(lockedDb, project.id, {
      protected_application_id: application.id,
      protected_application_name: application.name,
      protected_application_audience: application.audience,
    });
    return application;
  };
  const keepsCustom = configuration.managePublicCustomDomains && destinations.custom.length > 0;
  const mayHoldSubdomains =
    destinations.subdomains.length > 0 && current.protected_application_name !== null;
  let publicCustom: ManagedAccessApplication | null = null;
  if (keepsCustom && mayHoldSubdomains) {
    publicCustom = await putPublicCustom();
  }
  // Without custom domains to keep, the protected application goes at the end, and the names after.
  const subdomainsLast = mayHoldSubdomains && !keepsCustom;
  await putBypass(subdomainsLast ? [] : destinations.subdomains);
  if (keepsCustom) {
    publicCustom ??= await putPublicCustom();
  }
  if (!(await publishProjectZeroTrustRoutingLocked(env, lockedDb, project, null, routingBudget))) {
    const pending = await getProjectZeroTrustState(lockedDb, project.id);
    if (!pending) {
      throw new Error('Project Zero Trust reconciliation state is missing.');
    }
    return pending;
  }
  const row = await updateProjectState(lockedDb, project.id, { effective_protected: false });
  if (!publicCustom) {
    await client.deleteApplication(row.protected_application_id, row.protected_application_name);
  }
  if (subdomainsLast) {
    await putBypass(destinations.subdomains);
  }
  return updateProjectState(lockedDb, project.id, {
    effective_protected: false,
    status: 'ready',
    reconciled_operation: completedProjectOperation(configuration, true),
    protected_application_id: publicCustom?.id ?? null,
    protected_application_name: publicCustom?.name ?? null,
    protected_application_audience: publicCustom?.audience ?? null,
    protected_application_platform_hostnames: null,
    protected_application_platform_pending: false,
    last_error: null,
  });
}

async function reconcileProjectZeroTrustLocked(
  env: ApiEnv['Bindings'],
  lockedDb: Db,
  projectId: string,
  recordErrors: RecordProjectErrors,
  options?: ProjectReconciliationOptions,
): Promise<ProjectZeroTrust> {
  const saved = await readZeroTrustConfigurationStrict(lockedDb);
  const configuration = options?.configuration ?? saved;
  if (
    !saved ||
    !configuration ||
    !saved.enabled ||
    !saved.wildcardApplication ||
    saved.operation?.kind === 'disable' ||
    (!options?.configuration && !savedConfigurationAllows(saved, options)) ||
    (options?.configuration && !sameConfiguration(configuration, saved))
  ) {
    throw new ZeroTrustUnavailableError('Project Zero Trust is not enabled on this platform.');
  }
  const project = await getProject(lockedDb, projectId);
  if (!project || project.status === 'deleting') {
    throw new ZeroTrustUnavailableError('Project is unavailable.');
  }
  const existing = await getProjectZeroTrustState(lockedDb, projectId);
  if (!existing) {
    throw new ZeroTrustUnavailableError('Project Zero Trust is still being initialized.');
  }
  const client = options?.client ?? (await clientForConfiguration(env, configuration));
  const destinations = await projectDestinations(
    env,
    lockedDb,
    project,
    existing.desired_protected,
    { verifiedDomainId: options?.verifiedDomainId },
  );

  return recordErrors(async () => {
    const row = existing;
    if (!row.desired_protected) {
      return reconcilePublicProjectLocked(
        env,
        lockedDb,
        project,
        row,
        destinations,
        client,
        configuration,
        options?.routingBudget,
      );
    }

    // The names leave the public exception before the protected application takes them. Then they
    // ask for a sign-in before the project's own address does, never after.
    if (destinations.subdomains.length > 0 && row.bypass_application_name) {
      await client.updateApplication(
        {
          name: row.bypass_application_name,
          destinations: destinations.platform,
          policies: bypassPolicy('Void project is public'),
        },
        projectApplicationReference(row, 'bypass'),
      );
    }
    let protectedApplication: ManagedAccessApplication | null = null;
    // Managed OAuth is set per Access application, so the project leaves the shared wildcard
    // for an application of its own that also covers its platform hostnames.
    const platformHostnames = row.managed_oauth ? destinations.platform : [];
    const protectedDestinations = [
      ...platformHostnames,
      ...destinations.custom,
      ...destinations.subdomains,
    ];
    if (protectedDestinations.length > 0) {
      if (!row.protected_application_name) {
        throw new Error('The project protected application checkpoint is missing.');
      }
      protectedApplication = await client.ensureApplication(
        {
          name: row.protected_application_name,
          destinations: protectedDestinations,
          allowedIdentityProviderIds: configuration.identityProviderIds,
          policies: reusablePolicyReferences(configuration.policyIds),
          managedOAuth: row.managed_oauth,
        },
        projectApplicationReference(row, 'protected'),
        {
          // A replacement has a new audience, so routing must wait until it is saved. The flag
          // has to be committed before the create; the caller does that and runs this again.
          beforeCreate:
            platformHostnames.length && !row.protected_application_platform_pending
              ? async () => {
                  throw new ReplacementCheckpointNeeded();
                }
              : undefined,
        },
      );
      await updateProjectState(lockedDb, projectId, {
        protected_application_id: protectedApplication.id,
        protected_application_name: protectedApplication.name,
        protected_application_audience: protectedApplication.audience,
        protected_application_platform_hostnames: platformHostnames.length
          ? [...platformHostnames]
          : null,
        protected_application_platform_pending: false,
      });
    } else if (row.protected_application_id || row.protected_application_name) {
      await client.deleteApplication(row.protected_application_id, row.protected_application_name);
      await updateProjectState(lockedDb, projectId, {
        protected_application_id: null,
        protected_application_name: null,
        protected_application_audience: null,
        protected_application_platform_hostnames: null,
        protected_application_platform_pending: false,
      });
    }
    if (
      !(await publishProjectZeroTrustRoutingLocked(
        env,
        lockedDb,
        project,
        routingProtection(configuration, protectedApplication),
        options?.routingBudget,
      ))
    ) {
      // Unpublished keys still lack the audience set. Keep the public
      // exception and stay reconciling until every route carries it.
      const pending = await getProjectZeroTrustState(lockedDb, projectId);
      if (!pending) {
        throw new Error('Project Zero Trust reconciliation state is missing.');
      }
      return pending;
    }
    const updated = await updateProjectState(lockedDb, projectId, { effective_protected: true });
    await client.deleteApplication(updated.bypass_application_id, updated.bypass_application_name);
    return updateProjectState(lockedDb, projectId, {
      effective_protected: true,
      status: 'ready',
      reconciled_operation: completedProjectOperation(configuration, false),
      bypass_application_id: null,
      bypass_application_name: null,
      last_error: null,
    });
  });
}

export type GatedReconciliation = Readonly<{
  row: ProjectZeroTrust;
  /** The public request this call stored, returned, closed or canceled. */
  publicRequest: PublicRequestRow | null;
  /** The request holds the project: the row is still protected and nothing was reconciled. */
  held: boolean;
  skipped: string | null;
}>;

/** A Managed OAuth application must be created again, and its pending flag isn't committed yet. */
class ReplacementCheckpointNeeded extends UnrecordedRollback {}

/** Checkpoint, then reconcile; the gate (when `options.gate` is set) decides in the checkpoint. */
export async function reconcileProjectZeroTrustGated(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  options?: ProjectReconciliationOptions,
): Promise<GatedReconciliation> {
  const checkpointed = await checkpointProjectReconciliation(env, db, projectId, options);
  if (checkpointed.poke) {
    await pokeSecurityScanScheduler(env);
  }
  const outcome = {
    publicRequest: checkpointed.request,
    held: checkpointed.held,
    skipped: checkpointed.skipped,
  };
  if (checkpointed.held) {
    return { row: checkpointed.row, ...outcome };
  }
  const budget = options?.routingBudget;
  if (budget && budget.remaining < requiredRoutingBudget(checkpointed.row)) {
    // The committed checkpoint keeps this project reconciling for the next batch.
    budget.exhausted = true;
    return { row: checkpointed.row, ...outcome };
  }
  const reconcile = () =>
    withProjectZeroTrustLock(db, projectId, (lockedDb, recordErrors) =>
      reconcileProjectZeroTrustLocked(env, lockedDb, projectId, recordErrors, options),
    );
  let row: ProjectZeroTrust;
  try {
    row = await reconcile();
  } catch (error) {
    if (!(error instanceof ReplacementCheckpointNeeded)) {
      throw error;
    }
    // Commit the pending flag on its own, so an interrupted create can't roll it back.
    await withProjectZeroTrustLock(db, projectId, async (lockedDb) => {
      const current = await getProjectZeroTrustState(lockedDb, projectId);
      if (current?.desired_protected && current.managed_oauth) {
        await updateProjectState(lockedDb, projectId, {
          protected_application_platform_pending: true,
        });
      }
    });
    row = await reconcile();
  }
  return { row, ...outcome };
}

export async function reconcileProjectZeroTrust(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  options?: ProjectReconciliationOptions,
): Promise<ProjectZeroTrust> {
  return (await reconcileProjectZeroTrustGated(env, db, projectId, options)).row;
}

/**
 * `protect` with an open public request only cancels it: the row is still protected, so
 * there is nothing to reconcile, and it works during an installation operation. A
 * request is read with the strict policy reader (bad data: 503, fail closed).
 */
async function cancelPublicRequestForProtect(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  options: Pick<ProjectReconciliationOptions, 'actorUserId' | 'requester'>,
): Promise<{ row: ProjectZeroTrust; request: PublicRequestRow } | null> {
  return withProjectZeroTrustLock(db, projectId, async (lockedDb) => {
    const access = options.actorUserId
      ? await requireProjectCapability(lockedDb, projectId, options.actorUserId, 'settings')
      : null;
    if (!(await readOpenPublicRequest(lockedDb, projectId))) {
      return null;
    }
    await readGateState(lockedDb, env);
    const row = await getProjectZeroTrustState(lockedDb, projectId);
    if (!row?.desired_protected) {
      return null;
    }
    const request = await cancelOpenRequestForProtect(
      lockedDb,
      projectId,
      options.requester
        ? installationAdminActor(options.requester.userId)
        : { kind: 'user', userId: options.actorUserId ?? null, role: access?.role ?? null },
    );
    return request ? { row, request } : null;
  });
}

export async function setProjectZeroTrustProtection(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  protectedProject: boolean,
  options?: Pick<ProjectReconciliationOptions, 'actorUserId' | 'requester'>,
): Promise<GatedReconciliation> {
  if (protectedProject) {
    const canceled = await cancelPublicRequestForProtect(env, db, projectId, options ?? {});
    if (canceled) {
      return { row: canceled.row, publicRequest: canceled.request, held: true, skipped: null };
    }
  }
  return reconcileProjectZeroTrustGated(env, db, projectId, {
    desiredProtection: protectedProject,
    actorUserId: options?.actorUserId,
    requester: options?.requester,
    ...(protectedProject ? {} : { gate: { kind: 'ask' as const } }),
  });
}

export async function setProjectZeroTrustManagedOAuth(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  managedOAuth: boolean,
  options?: Pick<ProjectReconciliationOptions, 'actorUserId'>,
): Promise<ProjectZeroTrust> {
  return reconcileProjectZeroTrust(env, db, projectId, {
    managedOAuth,
    actorUserId: options?.actorUserId,
  });
}

async function ensureProjectBypassLocked(
  env: ApiEnv['Bindings'],
  lockedDb: Db,
  projectId: string,
  client: ZeroTrustCloudflareClient,
  status: 'ready' | 'reconciling',
): Promise<ProjectZeroTrust | null> {
  const project = await getProject(lockedDb, projectId);
  const row = await getProjectZeroTrustState(lockedDb, projectId);
  if (!project || project.status === 'deleting' || !row || row.desired_protected) {
    return null;
  }
  if (!row.bypass_application_name) {
    throw new Error('The project public application checkpoint is missing.');
  }
  const destinations = await projectDestinations(env, lockedDb, project, false);
  const bypass = await client.ensureApplication(
    {
      name: row.bypass_application_name,
      destinations: [...destinations.platform, ...destinations.subdomains],
      policies: bypassPolicy('Void project is public'),
    },
    projectApplicationReference(row, 'bypass'),
  );
  return putProjectState(lockedDb, project.id, {
    bypass_application_id: bypass.id,
    bypass_application_name: bypass.name,
    desired_protected: false,
    effective_protected: false,
    status,
    last_error: null,
  });
}

/**
 * Save the name of the application that will protect `next`'s names, before the route switch that
 * creates it. A create whose answer is lost is only found again by a name committed earlier. Call it
 * outside the switch's transaction, once a deployment is in cutover: a protection change after that
 * reads its setting and creates the application itself.
 */
export async function checkpointProjectSubdomains(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  next: DeployManifest | null,
): Promise<void> {
  if (!next?.subdomains) {
    return;
  }
  await withProjectZeroTrustLock(db, projectId, async (lockedDb) => {
    const row = await getProjectZeroTrustState(lockedDb, projectId);
    if (row?.desired_protected && !row.protected_application_name) {
      await updateProjectState(lockedDb, projectId, {
        protected_application_name: await applicationName(env, `protected-${projectId}`),
      });
    }
  });
}

type SubdomainsUndo = Readonly<{
  outgoing: DeployManifest | null;
  record: (restore: () => Promise<void>) => void;
}>;

async function nothingToClose(): Promise<void> {}

/**
 * Make Access match `next`'s `routing.subdomains` in a route switch. The caller holds the project
 * lock. The names join the application that fits the project now, before the new route: the public
 * exception, or the protected application with its sign-in. Returns the step to run after the route,
 * which takes them out of the public exception when `next` doesn't have the setting.
 *
 * A failure on either side leaves names that answer 404, or ask for a sign-in first. A protected
 * application keeps them until the switch is final (`markUnusedProjectSubdomains`). `undo` puts the
 * public exception back for `outgoing` when a rollback fails.
 *
 * A project that never used the setting makes no Access request. One that turned it off writes the
 * exception on every switch until its older deployments with the setting are gone.
 */
export async function openProjectSubdomains(
  env: ApiEnv['Bindings'],
  lockedDb: Db,
  projectId: string,
  next: DeployManifest | null,
  undo?: SubdomainsUndo,
  /** Putting back the committed deployment after a failure, which must not fail on Access drift. */
  restoring = false,
): Promise<() => Promise<void>> {
  const opens = next?.subdomains === true;
  if (!opens && !(await mayHaveSubdomainsAtAccess(lockedDb, projectId))) {
    return nothingToClose;
  }
  await lockZeroTrustConfiguration(lockedDb, 'shared');
  const configuration = await readZeroTrustConfigurationStrict(lockedDb);
  const project = await getProject(lockedDb, projectId);
  const row = await getProjectZeroTrustState(lockedDb, projectId);
  if (!configuration || configuration.operation?.kind === 'disable' || !project || !row) {
    return nothingToClose;
  }
  if (row.desired_protected) {
    // Until the project is protected, its reconciliation owns the application.
    if (opens && row.effective_protected) {
      await protectProjectSubdomains(env, lockedDb, project, row, configuration, next, restoring);
    }
    return nothingToClose;
  }
  const name = row.bypass_application_name;
  // While the project is still becoming public, the protected application may hold the names.
  if (!name || (opens && row.status !== 'ready')) {
    return nothingToClose;
  }
  // Read everything before the first Access request, so a restore needs no database.
  const client = await clientForConfiguration(env, configuration);
  const { platform, subdomains } = await projectDestinations(env, lockedDb, project, false, {
    next: opens ? next : (undo?.outgoing ?? null),
  });
  const put = (open: boolean) =>
    client.ensureApplication(
      {
        name,
        destinations: open ? [...platform, ...subdomains] : platform,
        policies: bypassPolicy('Void project is public'),
      },
      projectApplicationReference(row, 'bypass'),
    );
  const change = async (open: boolean) => {
    const { id } = await put(open);
    if (id !== row.bypass_application_id) {
      await updateProjectState(lockedDb, projectId, { bypass_application_id: id });
    }
  };
  undo?.record(async () => {
    await put(undo.outgoing?.subdomains === true);
  });
  if (!opens) {
    return () => change(false);
  }
  await change(true);
  return nothingToClose;
}

async function protectProjectSubdomains(
  env: ApiEnv['Bindings'],
  lockedDb: Db,
  project: Project,
  row: ProjectZeroTrust,
  configuration: ZeroTrustConfiguration,
  next: DeployManifest,
  restoring: boolean,
): Promise<void> {
  if (!row.protected_application_name) {
    throw new ZeroTrustUnavailableError('The Access application for the project is not ready.');
  }
  const { custom, subdomains } = await projectDestinations(env, lockedDb, project, true, { next });
  // A restore must still finish, so it leaves the application to the hourly repair instead.
  const refuse = async (message: string) => {
    if (!restoring) {
      throw new ZeroTrustUnavailableError(message);
    }
    await markProjectCustomDomainsChanged(lockedDb, project.id);
  };
  // Managed OAuth may have been turned on since the deploy was admitted.
  const tooMany = await subdomainsDomainLimitMessage(lockedDb, project);
  if (tooMany) {
    return refuse(tooMany);
  }
  const client = await clientForConfiguration(env, configuration);
  const missing = new Error('The Managed OAuth application is missing.');
  let application: ManagedAccessApplication;
  try {
    application = await client.ensureApplication(
      {
        name: row.protected_application_name,
        destinations: [
          ...(row.managed_oauth ? (row.protected_application_platform_hostnames ?? []) : []),
          ...custom,
          ...subdomains,
        ],
        allowedIdentityProviderIds: configuration.identityProviderIds,
        policies: reusablePolicyReferences(configuration.policyIds),
        managedOAuth: row.managed_oauth,
      },
      projectApplicationReference(row, 'protected'),
      {
        beforeCreate: row.managed_oauth
          ? async () => {
              throw missing;
            }
          : undefined,
      },
    );
  } catch (error) {
    if (error !== missing) {
      throw error;
    }
    // A replacement has a new audience this switch can't keep if the answer is lost, so the
    // reconciliation creates it behind the pending flag.
    return refuse(
      'The Managed OAuth application is missing. Run `void project zero-trust reconcile`, then deploy again.',
    );
  }
  await updateProjectState(lockedDb, project.id, {
    protected_application_id: application.id,
    protected_application_audience: application.audience,
  });
}

/**
 * What a route switch to `next` needs from Zero Trust, under the project lock: its names at Access
 * and the protection its route carries. `restoreCommitted` fails closed instead of waiting for a
 * reconciliation, as the publication resolver does.
 */
export async function switchProjectProtection(
  env: ApiEnv['Bindings'],
  lockedDb: Db,
  projectId: string,
  next: DeployManifest | null,
  options: Readonly<{ restoreCommitted?: boolean; undo?: SubdomainsUndo }> = {},
): Promise<{ zeroTrust: ProjectZeroTrustRouting | null; afterRouting: () => Promise<void> }> {
  const resolve = () =>
    options.restoreCommitted
      ? resolveProjectZeroTrustRoutingForPublication(lockedDb, projectId, { next })
      : resolveProjectZeroTrustRouting(lockedDb, projectId, next);
  // Refuse before the first Access request. An application created here has a new audience.
  const zeroTrust = await resolve();
  if (options.restoreCommitted) {
    await markUnusedProjectSubdomains(lockedDb, projectId, next);
  }
  const afterRouting = await openProjectSubdomains(
    env,
    lockedDb,
    projectId,
    next,
    options.undo,
    options.restoreCommitted,
  );
  return { zeroTrust: zeroTrust && next?.subdomains ? await resolve() : zeroTrust, afterRouting };
}

/**
 * Mark a protected project whose application may still list names that `committed` doesn't have.
 * Call it in the transaction that makes `committed` final, after a switch or by undoing one. The
 * project then reads as pending, so the hourly repair takes the names out even when nothing else
 * runs, as after a custom domain is removed. Until then they ask for a sign-in and answer 404.
 */
export async function markUnusedProjectSubdomains(
  lockedDb: Db,
  projectId: string,
  committed: Pick<DeployManifest, 'subdomains'> | null,
): Promise<void> {
  const row = await getProjectZeroTrustState(lockedDb, projectId);
  if (
    !committed?.subdomains &&
    row?.desired_protected &&
    row.protected_application_name &&
    (await mayHaveSubdomainsAtAccess(lockedDb, projectId))
  ) {
    await markProjectCustomDomainsChanged(lockedDb, projectId);
  }
}

/**
 * Do what `markUnusedProjectSubdomains` left to the repair now, after its transaction. A failed
 * rollback has undone its mark, so this sets it again.
 */
export async function repairProjectSubdomains(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
): Promise<void> {
  try {
    if (!(await getProjectZeroTrustState(db, projectId))?.protected_application_name) {
      return;
    }
    const project = await getProject(db, projectId);
    if (project && !(await mayServeSubdomains(db, project))) {
      await markUnusedProjectSubdomains(db, projectId, null);
    }
    const row = await getProjectZeroTrustState(db, projectId);
    if (
      !row?.desired_protected ||
      row.status === 'ready' ||
      !(await mayHaveSubdomainsAtAccess(db, projectId))
    ) {
      return;
    }
    // Workers KV takes one write a second per key, and the switch has just written this route.
    await retry(() => reconcileProjectZeroTrustDomains(env, db, projectId), {
      delays: [1100],
      retryOn: () => true,
    });
  } catch (error) {
    // The switch itself is final, so this never fails it.
    console.error('[subdomains] left the names of a project to the hourly repair', {
      projectId,
      error,
    });
  }
}

/**
 * Public-bypass phase: finish one public project before the wildcard changes.
 * The row then counts as done for this operation, so the projects phase does
 * not repeat its Access and routing writes.
 */
export async function reconcilePublicProjectForOperation(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  configuration: ZeroTrustConfiguration,
  client: ZeroTrustCloudflareClient,
  routingBudget: RoutingBudget,
): Promise<ProjectZeroTrust> {
  await checkpointProjectReconciliation(env, db, projectId, { configuration });
  return withProjectZeroTrustLock(db, projectId, async (lockedDb, recordErrors) => {
    if (!sameConfiguration(configuration, await readZeroTrustConfigurationStrict(lockedDb))) {
      throw new ZeroTrustUnavailableError('The Zero Trust operation was replaced.');
    }
    const project = await getProject(lockedDb, projectId);
    const row = await getProjectZeroTrustState(lockedDb, projectId);
    if (!project || project.status === 'deleting' || !row) {
      throw new ZeroTrustUnavailableError('Project is unavailable.');
    }
    if (row.desired_protected) {
      return row;
    }
    return recordErrors(async () => {
      const destinations = await projectDestinations(env, lockedDb, project, false);
      return reconcilePublicProjectLocked(
        env,
        lockedDb,
        project,
        row,
        destinations,
        client,
        configuration,
        routingBudget,
      );
    });
  });
}

/** A running configure operation may start before the project exists or be seeded later. */
function initializesProjectZeroTrust(configuration: ZeroTrustConfiguration | null): boolean {
  return (
    !!configuration &&
    configuration.operation?.kind !== 'disable' &&
    (configuration.enabled || configuration.operation?.kind === 'configure')
  );
}

export async function initializeNewProjectZeroTrust(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
): Promise<ProjectZeroTrust | null> {
  if (!initializesProjectZeroTrust(await readZeroTrustConfigurationStrict(db))) {
    return null;
  }
  // Operation heartbeats advance the saved revision. Decide from the
  // configuration read under the lock, never from the unlocked snapshot above.
  const initialized = await withProjectZeroTrustLock(db, projectId, async (lockedDb) => {
    const project = await getProject(lockedDb, projectId);
    const saved = await readZeroTrustConfigurationStrict(lockedDb);
    if (!project || project.status === 'deleting') {
      throw new ZeroTrustUnavailableError('Project is unavailable.');
    }
    if (!saved || !initializesProjectZeroTrust(saved)) {
      return null;
    }
    // Project creation commits before this initializer runs. A platform batch
    // may already have seeded or reconciled it, including its ownership handles.
    const existing = await getProjectZeroTrustState(lockedDb, projectId);
    if (existing) {
      return { row: existing, created: false };
    }
    const desired = initialProjectProtection(saved, project);
    // A new protected project has no route or custom domain yet, so the
    // wildcard alone settles it when no operation is running.
    const settled = desired && !!saved.wildcardApplication && !saved.operation;
    return {
      row: await putProjectState(lockedDb, projectId, {
        desired_protected: desired,
        effective_protected: settled,
        status: settled ? 'ready' : 'reconciling',
        ...(!desired
          ? { bypass_application_name: await applicationName(env, `public-${project.id}`) }
          : {}),
      }),
      created: true,
    };
  });
  if (!initialized) {
    return null;
  }
  const { row } = initialized;
  if (!initialized.created || row.desired_protected) {
    return row;
  }
  return withProjectZeroTrustLock(db, projectId, async (lockedDb, recordErrors) => {
    const saved = await readZeroTrustConfigurationStrict(lockedDb);
    if (!saved || !initializesProjectZeroTrust(saved)) {
      throw new ZeroTrustUnavailableError('Project Zero Trust configuration changed.');
    }
    // A running operation still owns this row; its batch finishes the transition.
    return recordErrors(async () =>
      ensureProjectBypassLocked(
        env,
        lockedDb,
        projectId,
        await clientForConfiguration(env, saved),
        saved.operation ? 'reconciling' : 'ready',
      ),
    );
  });
}

export async function cleanupProjectZeroTrust(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
): Promise<void> {
  const [configuration, row] = await Promise.all([
    readZeroTrustConfigurationStrict(db),
    getProjectZeroTrustState(db, projectId),
  ]);
  if (
    !row ||
    (!row.bypass_application_id &&
      !row.bypass_application_name &&
      !row.protected_application_id &&
      !row.protected_application_name)
  ) {
    return;
  }
  if (!configuration) {
    throw new ZeroTrustUnavailableError(
      'Zero Trust configuration is unavailable; managed Access applications cannot be safely deleted.',
    );
  }
  const client = await clientForConfiguration(env, configuration);
  await client.deleteApplication(row.bypass_application_id, row.bypass_application_name);
  await client.deleteApplication(row.protected_application_id, row.protected_application_name);
}

export async function reconcileProjectZeroTrustDomains(
  env: ApiEnv['Bindings'],
  db: Db,
  projectId: string,
  options?: { verifiedDomainId: string },
): Promise<ProjectZeroTrust | null> {
  const [configuration, row] = await Promise.all([
    readZeroTrustConfigurationStrict(db),
    getProjectZeroTrustState(db, projectId),
  ]);
  if (!configuration?.enabled || configuration.operation?.kind === 'disable' || !row) {
    return row;
  }
  // Operation heartbeats advance the saved revision, so this unlocked read
  // only filters. Reconciliation uses the configuration saved under the lock.
  return reconcileProjectZeroTrust(env, db, projectId, {
    duringOperation: true,
    verifiedDomainId: options?.verifiedDomainId,
  });
}
