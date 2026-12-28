import type { ProjectZeroTrustRouting } from '@void/edge';
import type { BrowserRequestRate } from '@void/platform/plans';
import { eq, sql as drizzleSql } from 'drizzle-orm';
import type { AppCallRouting } from './app-calls.ts';
import { readProjectBrowserRateOverride, writeProjectBrowserRateOverride } from './browser-rate.ts';
import { getDomainsByProjectIds, getProject } from './db.ts';
import type { Db, DbOrTx, AssignedProjectDomain, DeploymentSubdomains } from './db.ts';
import type { ApiEnv } from './env.ts';
import { resolvePlanLimits } from './plans.ts';
import { computeDispatchLimits } from './routing-limits.ts';
import { domainRouteKey, previewRouteKey } from './routing-records.ts';
import type { RoutingEntry } from './routing-records.ts';
import { deployments, projects, users } from './schema.ts';
import { getCurrentBillingPeriodStart } from './tiers.ts';
import type { AssetConfig, DeployManifest, Project, User } from './types.ts';
import type { MeteredUsageKind } from './usage-metered.ts';
import {
  assertRouteBelongsToProject,
  resolveProjectZeroTrustRoutingForPublication,
  withProjectZeroTrustRouting,
} from './zero-trust/routing.ts';

export { computeDispatchLimits } from './routing-limits.ts';

export { domainRouteKey, isDomainRouteKey } from './routing-records.ts';

export function projectRouteKey(project: {
  slug: string;
  preview_client_id: string | null;
}): string {
  return project.preview_client_id ? previewRouteKey(project.slug) : project.slug;
}

/**
 * A project's route key followed by one route key per given domain. Pass every
 * domain dispatch may serve the project from, or only the active ones when a
 * caller deliberately limits itself to those.
 */
export function projectRouteKeys(
  project: { slug: string; preview_client_id: string | null },
  domains: ReadonlyArray<{ hostname: string }>,
): Array<string> {
  return [projectRouteKey(project), ...domains.map((domain) => domainRouteKey(domain.hostname))];
}

/**
 * The CPU and subrequest limits a project's tenant code runs under: the owner's
 * plan with the active deployment's manifest override, as the routing switch
 * computes them. `undefined` when the project or its owner no longer exists.
 */
export async function resolveProjectDispatchLimits(
  db: DbOrTx,
  projectId: string,
): Promise<ReturnType<typeof computeDispatchLimits> | undefined> {
  const [row] = await db
    .select({ plan: users.plan, activeDeploymentId: projects.active_deployment_id })
    .from(projects)
    .innerJoin(users, eq(users.id, projects.user_id))
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row) {
    return undefined;
  }
  const [deployment] = row.activeDeploymentId
    ? await db
        .select({ manifest: deployments.manifest })
        .from(deployments)
        .where(eq(deployments.id, row.activeDeploymentId))
        .limit(1)
    : [];
  const manifest = deployment?.manifest
    ? (JSON.parse(deployment.manifest) as DeployManifest)
    : null;
  return computeDispatchLimits(await resolvePlanLimits(db, row.plan), manifest?.limits);
}

export function sandboxBlockKey(userId: string): string {
  return `sandbox-block:${userId}`;
}

async function withLockedProjectOwner(
  db: Db,
  projectId: string,
  expectedOwnerUserId: string,
  update: (tx: DbOrTx) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const project = await getProject(tx, projectId);
    if (!project || project.user_id !== expectedOwnerUserId || project.status === 'deleting') {
      return false;
    }
    await update(tx);
    return true;
  });
}

export async function verifyActiveProjectOwner(
  db: Db,
  projectId: string,
  expectedOwnerUserId: string,
): Promise<boolean> {
  return withLockedProjectOwner(db, projectId, expectedOwnerUserId, async () => {});
}

/** Per-project monthly-quota blocks the proxy checks before calling a metered service. */
export type ProjectUsageBlock = 'ai' | MeteredUsageKind;

export function projectUsageBlockKey(kind: ProjectUsageBlock, projectId: string): string {
  return `${kind}-block:${projectId}`;
}

export async function setProjectUsageBlock(
  routing: KVNamespace,
  db: Db,
  kind: ProjectUsageBlock,
  projectId: string,
  expectedOwnerUserId: string,
  blocked: boolean,
): Promise<boolean> {
  return withLockedProjectOwner(db, projectId, expectedOwnerUserId, async () => {
    if (blocked) {
      await routing.put(projectUsageBlockKey(kind, projectId), '1');
    } else {
      await routing.delete(projectUsageBlockKey(kind, projectId));
    }
  });
}

/**
 * Holds the Browser Run Quick Actions a project may run in 10 seconds (`0` is
 * unlimited). The proxy picks its rate-limit binding from it and applies the
 * standard rate while the key is absent.
 */
export function browserRateKey(projectId: string): string {
  return `browser-rate:${projectId}`;
}

/**
 * Publishes a project's Quick Action rate: its own override, or else its plan's
 * `browserRequestsPer10Seconds`. `override` first replaces the project's own rate
 * (`null` removes it). Returns the published rate, or `null` when the project no
 * longer belongs to the expected owner; nothing is saved then.
 */
export async function setProjectBrowserRate(
  routing: KVNamespace,
  db: Db,
  projectId: string,
  expectedOwnerUserId: string,
  planRate: number,
  override?: BrowserRequestRate | null,
): Promise<number | null> {
  let rate: number | null = null;
  // Read and write on the locked transaction, so the publish uses one connection
  // and a failed publish rolls the override back.
  await withLockedProjectOwner(db, projectId, expectedOwnerUserId, async (tx) => {
    if (override !== undefined) {
      await writeProjectBrowserRateOverride(tx, projectId, override);
    }
    rate = (await readProjectBrowserRateOverride(tx, projectId)) ?? planRate;
    await routing.put(browserRateKey(projectId), String(rate));
  });
  return rate;
}

/**
 * Make a project's usage-policy keys match its counter: the AI and metered usage
 * blocks and its Quick Action rate (its own override, else `planRate`). Unlike
 * the setters above it reads each key and writes only those that differ, so the
 * counter's periodic refresh leaves converged keys alone. Returns the published
 * rate, or `null` when the project no longer belongs to the expected owner.
 */
export async function syncProjectUsageKeys(
  routing: KVNamespace,
  db: Db,
  projectId: string,
  expectedOwnerUserId: string,
  desired: Readonly<{ blocked: Readonly<Record<ProjectUsageBlock, boolean>>; planRate: number }>,
): Promise<number | null> {
  let rate: number | null = null;
  await withLockedProjectOwner(db, projectId, expectedOwnerUserId, async (tx) => {
    for (const [kind, blocked] of Object.entries(desired.blocked) as Array<
      [ProjectUsageBlock, boolean]
    >) {
      const key = projectUsageBlockKey(kind, projectId);
      if (((await routing.get(key)) !== null) !== blocked) {
        await (blocked ? routing.put(key, '1') : routing.delete(key));
      }
    }
    const published = (await readProjectBrowserRateOverride(tx, projectId)) ?? desired.planRate;
    if ((await routing.get(browserRateKey(projectId))) !== String(published)) {
      await routing.put(browserRateKey(projectId), String(published));
    }
    rate = published;
  });
  return rate;
}

export async function ensureProjectUsagePolicy(
  namespace: ApiEnv['Bindings']['USAGE_COUNTER'],
  project: Pick<Project, 'id' | 'user_id' | 'slug' | 'created_at'>,
  owner: Pick<User, 'billing_cycle_start' | 'created_at'>,
): Promise<void> {
  const counter = namespace.get(namespace.idFromName(project.user_id));
  const response = await counter.fetch(
    new Request('https://do/ensure-project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.id,
        userId: project.user_id,
        slug: project.slug,
        ownershipStartedAt: project.created_at,
        billingPeriodStart: getCurrentBillingPeriodStart(
          owner.billing_cycle_start ?? owner.created_at,
        ).toISOString(),
      }),
    }),
  );
  if (!response.ok) {
    throw new Error('Could not initialize project usage policy: HTTP ' + response.status);
  }
}

export async function initializeNewProjectUsagePolicy(
  namespace: ApiEnv['Bindings']['USAGE_COUNTER'],
  project: Pick<Project, 'id' | 'user_id' | 'slug' | 'created_at'>,
  owner: Pick<User, 'billing_cycle_start' | 'created_at'>,
): Promise<void> {
  try {
    await ensureProjectUsagePolicy(namespace, project, owner);
  } catch (error) {
    console.error('[usage-counter] new project initialization failed', {
      projectId: project.id,
      error,
    });
  }
}

export async function setProjectAiBlock(
  routing: KVNamespace,
  db: Db,
  projectId: string,
  expectedOwnerUserId: string,
  blocked: boolean,
): Promise<boolean> {
  return setProjectUsageBlock(routing, db, 'ai', projectId, expectedOwnerUserId, blocked);
}

/**
 * A reason-aware mutation of the `suspended` marker on a routing KV entry.
 *
 * The `suspended` field is shared by two unrelated suspension sources with a
 * precedence rule: an admin suspension (`admin_suspended` / a custom reason)
 * outranks an automatic usage suspension (`requests_exceeded`). Usage paths
 * must therefore NEVER clobber an admin marker, while admin actions are
 * authoritative and overwrite/clear anything. The discriminant encodes that:
 *
 *  - `{ op: 'suspend', reason, force }` — set `suspended = reason`. `force`
 *    (admin) overwrites a different existing reason; non-`force` (usage) only
 *    stamps when no marker exists, so it can't downgrade an admin suspension.
 *  - `{ op: 'unsuspend', matchReason }` — clear the marker. `matchReason: null`
 *    (admin) clears any reason; a string (usage) clears ONLY when the existing
 *    marker equals it, so a usage clear can't lift an admin suspension.
 */
export type RoutingSuspensionUpdate =
  | { op: 'suspend'; reason: string; force: boolean }
  | { op: 'unsuspend'; matchReason: string | null };

/** The routing reads and writes the suspension helpers make; `KVNamespace` satisfies it. */
export type RoutingTextStore = Readonly<{
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}>;

type RoutingUndo = { restore: boolean; value: string | null };

/**
 * Resolve a routing undo without overwriting a later authoritative mutation.
 * Exact matches restore directly. A suspension-only rewrite still belongs to
 * the attempted deployment, so restore its prior route while carrying the
 * newest `suspended` marker. Mutable owner, plan-limit and Zero Trust metadata
 * do not block the undo either; callers refresh them from PostgreSQL under the
 * project fence. Deployment identity and all other payload fields still match.
 * Any other change (including deletion) wins and suppresses the stale undo.
 */
export function resolveRoutingUndo(
  current: string | null,
  written: string | null,
  previous: string | null,
): RoutingUndo {
  if (current === written) {
    return { restore: true, value: previous };
  }
  if (current === null || written === null) {
    return { restore: false, value: null };
  }
  try {
    const currentEntry = JSON.parse(current) as Record<string, unknown>;
    const writtenEntry = JSON.parse(written) as Record<string, unknown>;
    const hasCurrentSuspension = Object.hasOwn(currentEntry, 'suspended');
    const currentSuspension = currentEntry.suspended;
    delete currentEntry.suspended;
    delete writtenEntry.suspended;
    delete currentEntry.zeroTrust;
    delete writtenEntry.zeroTrust;
    delete currentEntry.limits;
    delete writtenEntry.limits;
    delete currentEntry.userId;
    delete writtenEntry.userId;
    delete currentEntry.plan;
    delete writtenEntry.plan;
    if (JSON.stringify(currentEntry) !== JSON.stringify(writtenEntry)) {
      return { restore: false, value: null };
    }
    if (previous === null) {
      return { restore: true, value: null };
    }
    const restoredEntry = JSON.parse(previous) as Record<string, unknown>;
    if (hasCurrentSuspension) {
      restoredEntry.suspended = currentSuspension;
    } else {
      delete restoredEntry.suspended;
    }
    return { restore: true, value: JSON.stringify(restoredEntry) };
  } catch {
    return { restore: false, value: null };
  }
}

/**
 * Apply a {@link RoutingSuspensionUpdate} to each given routing KV entry. A
 * project's suspension lives on EVERY routing entry dispatch serves it from —
 * its slug route AND one `domain:<host>` route per active custom domain — so
 * callers pass the full key set (see {@link setProjectsRoutingSuspension}).
 *
 * Skips keys with no entry (a pending domain has no KV route yet; a slug may be
 * mid-deploy), and skips the write whenever the entry already satisfies the
 * update (set → same reason / weaker reason preserved, clear → no matching
 * marker) so repeated suspend/unsuspend is a cheap no-op.
 * Production callers supply the project and its protection read under the
 * project lock, because a stale KV value must never decide protection for a
 * newly published route. A cached route of another project (reused slug or
 * hostname) is left untouched; the remaining keys are still updated, and the
 * first rejection is thrown afterwards so the caller retries.
 */
export async function applyRoutingSuspension(
  routing: RoutingTextStore,
  keys: ReadonlyArray<string>,
  update: RoutingSuspensionUpdate,
  project?: Readonly<{ id: string; protection: ProjectZeroTrustRouting | null }>,
): Promise<void> {
  // oxlint-disable-next-line quality/no-known-value-widening -- Retain the first thrown value, including non-Error rejections.
  let rejected: unknown = null;
  for (const key of keys) {
    const raw = await routing.get(key);
    if (!raw) {
      continue;
    }
    const entry = JSON.parse(raw) as Record<string, unknown>;
    if (project) {
      try {
        assertRouteBelongsToProject(entry, project.id);
      } catch (error) {
        rejected ??= error;
        continue;
      }
    }
    if (update.op === 'suspend') {
      if (entry.suspended === update.reason) {
        continue; // already carries this reason
      }
      if (!update.force && entry.suspended) {
        continue; // usage suspend must not overwrite a stronger (admin) reason
      }
      entry.suspended = update.reason;
    } else {
      if (!('suspended' in entry)) {
        continue; // nothing to clear
      }
      if (update.matchReason !== null && entry.suspended !== update.matchReason) {
        continue; // usage clear must not lift a different (admin) reason
      }
      delete entry.suspended;
    }
    const next = JSON.stringify(entry);
    await routing.put(
      key,
      project ? withProjectZeroTrustRouting(next, project.protection, project.id) : next,
    );
  }
  if (rejected) {
    // oxlint-disable-next-line typescript/only-throw-error -- Forward the original rejection after all routing writes settle.
    throw rejected;
  }
}

/**
 * Apply a {@link RoutingSuspensionUpdate} across a set of projects' routing
 * entries — each project's slug route plus EVERY `domain:<host>` route the
 * project has. This is the single source of truth for which KV keys carry a
 * project's suspension; dispatch enforces `routing.suspended` on all of them,
 * so suspending only the slug would leave custom domains serving past the cap,
 * and unsuspending only the slug would leave them 429'd.
 *
 * We deliberately do NOT filter to `status === 'active'`. `tryActivateDomain`
 * writes the `domain:<host>` KV route BEFORE flipping the DB row to `active`
 * (self-healing ordering — see provisioning/activate-domain.ts), so a crash in
 * that window leaves a `pending` row whose KV route is already live and served
 * by dispatch. Filtering to active would skip that route and let a suspended
 * project keep serving on the hostname. Fanning out to every domain is safe:
 * {@link applyRoutingSuspension} skips any key with no KV entry, so a pending
 * domain that was never published is just a cheap no-op read.
 *
 * Each project's KV mutation runs under its project-row lock so deploy,
 * rollback, domain lifecycle, and failure compensation cannot overwrite a
 * newer suspension decision with a stale routing snapshot. One project's
 * failure does not stop the others; the first failure is thrown after every
 * project was attempted. No-ops for an empty project list.
 */
export async function setProjectsRoutingSuspension(
  routing: RoutingTextStore,
  db: Db,
  projects: ReadonlyArray<{
    id: string;
    slug: string;
    user_id: string;
  }>,
  update: RoutingSuspensionUpdate,
): Promise<void> {
  if (projects.length === 0) {
    return;
  }
  // oxlint-disable-next-line quality/no-known-value-widening -- Retain the first thrown value, including non-Error rejections.
  let failure: unknown = null;
  for (const project of projects) {
    await db
      .transaction(async (tx) => {
        await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${project.id} FOR UPDATE`);
        const current = await getProject(tx, project.id);
        // If ownership changed before this lock, transfer convergence owns the
        // route and this stale fan-out must stand down.
        if (!current || current.user_id !== project.user_id || current.status === 'deleting') {
          return;
        }
        // Resolve domains only after the project lock. Domain activation takes
        // the same lock before publishing a route, so this read must happen
        // behind it or a domain activated between the eager read and this lock
        // could escape the suspension entirely.
        const domainMap = await getDomainsByProjectIds(tx, [project.id]);
        const protection = await resolveProjectZeroTrustRoutingForPublication(tx, project.id);
        const keys = projectRouteKeys(current, domainMap.get(project.id) ?? []);
        await applyRoutingSuspension(routing, keys, update, {
          id: project.id,
          protection,
        });
      })
      .catch((error: unknown) => {
        failure ??= error;
      });
  }
  if (failure) {
    // oxlint-disable-next-line typescript/only-throw-error -- Forward the original failure after the routing writes settle.
    throw failure;
  }
}

/** Whether `*.<slug>.<platform domain>` is served. An active project domain gets a redirect instead. */
export function servesPlatformSubdomains(
  { onPlatformDomain }: DeploymentSubdomains,
  projectDomain: Pick<AssignedProjectDomain, 'redirectsOldSubdomains'> | null,
): boolean {
  return onPlatformDomain && !projectDomain?.redirectsOldSubdomains;
}

/** The route fields that say where the subdomains of a deployment are served. */
export function subdomainRouteFields(
  subdomains: DeploymentSubdomains,
  projectDomain: AssignedProjectDomain | null,
): Pick<RoutingEntry, 'subdomains' | 'projectDomain'> {
  return {
    ...(servesPlatformSubdomains(subdomains, projectDomain) ? { subdomains: true } : {}),
    ...(projectDomain
      ? {
          projectDomain: {
            hostname: projectDomain.hostname,
            subdomains: subdomains.enabled,
            redirectsOldSubdomains: projectDomain.redirectsOldSubdomains,
          },
        }
      : {}),
  };
}

export function buildRoutingJson(opts: {
  privatePreview?: boolean;
  workerName: string;
  projectId: string;
  userId: string;
  manifest: DeployManifest | null;
  /** From `subdomainRouteFields`. */
  subdomainRoute: Pick<RoutingEntry, 'subdomains' | 'projectDomain'>;
  deploymentId: string;
  dispatchLimits: { cpuMs?: number; subRequests?: number } | null;
  suspended?: string;
  hasCrons?: boolean;
  assetManifestId?: string;
  assetConfig?: AssetConfig;
  zeroTrust?: ProjectZeroTrustRouting | null;
  /** From `publishAppCallRouting` (record 0105). */
  appCalls?: AppCallRouting;
}): string {
  const { manifest } = opts;
  return JSON.stringify({
    ...(opts.privatePreview ? { privatePreview: true } : {}),
    workerName: opts.workerName,
    projectId: opts.projectId,
    userId: opts.userId,
    type: manifest?.type ?? (manifest?.framework ? 'framework' : 'void'),
    ...(manifest?.ssr ? { ssr: true } : {}),
    ...(manifest?.revalidate ? { revalidate: manifest.revalidate } : {}),
    ...(manifest?.pages?.length ? { pages: manifest.pages } : {}),
    ...(manifest?.pathRevalidate && Object.keys(manifest.pathRevalidate).length > 0
      ? { pathRevalidate: manifest.pathRevalidate }
      : {}),
    ...(manifest?.hashedAssetsPrefix ? { hashedAssetsPrefix: manifest.hashedAssetsPrefix } : {}),
    ...(manifest?.headerRules?.length ? { headerRules: manifest.headerRules } : {}),
    ...(manifest?.alwaysUseHttps !== undefined ? { alwaysUseHttps: manifest.alwaysUseHttps } : {}),
    ...opts.subdomainRoute,
    ...(manifest?.redirectRules?.length ? { redirectRules: manifest.redirectRules } : {}),
    ...(manifest?.fallbackRules?.length ? { fallbackRules: manifest.fallbackRules } : {}),
    ...(manifest?.revalidateQueryAllowlist
      ? { queryAllowlist: manifest.revalidateQueryAllowlist }
      : {}),
    version: opts.deploymentId,
    ...(opts.dispatchLimits ? { limits: opts.dispatchLimits } : {}),
    ...(opts.suspended ? { suspended: opts.suspended } : {}),
    ...(opts.hasCrons ? { hasCrons: true } : {}),
    ...(opts.assetManifestId ? { assetManifestId: opts.assetManifestId } : {}),
    ...(opts.assetConfig ? { assetConfig: opts.assetConfig } : {}),
    ...(opts.zeroTrust ? { zeroTrust: opts.zeroTrust } : {}),
    ...opts.appCalls,
  } satisfies RoutingEntry);
}

export function buildStaticRoutingJson(opts: {
  privatePreview?: boolean;
  projectId: string;
  userId: string;
  deploymentId: string;
  assetConfig: AssetConfig;
  manifest: DeployManifest | null;
  /** From `subdomainRouteFields`. */
  subdomainRoute: Pick<RoutingEntry, 'subdomains' | 'projectDomain'>;
  suspended?: string;
  zeroTrust?: ProjectZeroTrustRouting | null;
}): string {
  const { manifest } = opts;
  return JSON.stringify({
    ...(opts.privatePreview ? { privatePreview: true } : {}),
    staticDeploymentId: opts.deploymentId,
    projectId: opts.projectId,
    userId: opts.userId,
    type: manifest?.type ?? 'static',
    assetConfig: opts.assetConfig,
    version: opts.deploymentId,
    ...(manifest?.hashedAssetsPrefix ? { hashedAssetsPrefix: manifest.hashedAssetsPrefix } : {}),
    ...(manifest?.headerRules?.length ? { headerRules: manifest.headerRules } : {}),
    ...(manifest?.alwaysUseHttps !== undefined ? { alwaysUseHttps: manifest.alwaysUseHttps } : {}),
    ...opts.subdomainRoute,
    ...(manifest?.redirectRules?.length ? { redirectRules: manifest.redirectRules } : {}),
    ...(manifest?.fallbackRules?.length ? { fallbackRules: manifest.fallbackRules } : {}),
    ...(manifest?.revalidateQueryAllowlist
      ? { queryAllowlist: manifest.revalidateQueryAllowlist }
      : {}),
    ...(opts.suspended ? { suspended: opts.suspended } : {}),
    ...(opts.zeroTrust ? { zeroTrust: opts.zeroTrust } : {}),
  } satisfies RoutingEntry);
}
