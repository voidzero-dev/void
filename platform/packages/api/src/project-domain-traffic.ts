import {
  apiPath,
  CloudflareApiError,
  hasActiveCertificateForHostname,
  isDefinitiveRefusalStatus,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { and, eq, isNotNull, ne, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { platformCloudflareApi } from './cloudflare-client.ts';
import { getProject } from './db.ts';
import type { Db, DbOrTx, ProjectCleanupJobInput } from './db.ts';
import type { ApiEnv } from './env.ts';
import {
  domainHasRecords,
  missingPermissions,
  ProjectDomainError,
} from './project-domain-error.ts';
import type { ProjectDomainConflict, ProjectDomainPermission } from './project-domain-error.ts';
import type { CfFetchOptions } from './provisioning/cloudflare-api.ts';
import { isCloudflareDenied, isRateLimit, RouterRoutes } from './provisioning/router-routes.ts';
import { domains, projectCleanupJobs, projects } from './schema.ts';
import type { ProjectDomainSetup } from './schema.ts';
import type { Domain, Project } from './types.ts';
import { installationId } from './zero-trust/state.ts';

export type ProjectDomainZone = Readonly<{ id: string; name: string }>;

/** The permissions that the runtime token needs for a project domain. */
export const PROJECT_DOMAIN_PERMISSIONS: ReadonlyArray<ProjectDomainPermission> = [
  'Zone Read',
  'DNS Write',
  'Workers Routes Edit',
  'SSL and Certificates Read',
];

/**
 * Take the lock for everything that Cloudflare has for `hostname`, until the transaction ends. The
 * assignment of the hostname takes it too. So nothing can delete the DNS records and Workers routes
 * of a new assignment, or create them again after a removal deleted them. Take it before the lock of
 * a project, because the work under it waits for Cloudflare.
 */
async function lockProjectDomainTraffic(db: DbOrTx, hostname: string): Promise<void> {
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`void:project-domain:${hostname}`}, 0))`,
  );
}

/**
 * Take the lock of a project and, before it, that of its domain. Returns the project, or null when it
 * was deleted. Whatever assigns, activates or removes a project domain, or publishes or deletes its
 * route, does it under these locks. It first reads there which project has the domain and whether that
 * project is being deleted.
 *
 * Deployments and Access publish all routes of a project under the lock of the project alone. That is
 * enough for them, because an assignment only ends under that lock.
 */
export async function lockProjectWithDomain(
  tx: Db,
  projectId: string,
  hostname: string | undefined,
): Promise<Project | null> {
  if (hostname) {
    await lockProjectDomainTraffic(tx, hostname);
  }
  await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
  return getProject(tx, projectId);
}

/** A DNS record or Workers route that Void creates for a project domain. */
export type ProjectDomainTraffic = Readonly<{ kind: 'dns-record' | 'route'; name: string }>;

type DnsRecord = Readonly<{
  id: string;
  type: string;
  name: string;
  content?: string;
  proxied?: boolean;
  comment?: string | null;
}>;
type WorkerDomain = Readonly<{ hostname: string; service: string }>;

type TrafficEnv = Pick<
  ApiEnv['Bindings'],
  'CF_API_TOKEN' | 'CF_ACCOUNT_ID' | 'DISPATCH_WORKER_NAME' | 'PLATFORM_INSTALLATION_ID'
>;

/** Marks the DNS records this installation created, so it never deletes anyone else's. */
function recordComment(env: TrafficEnv): string {
  return `Void project domain, installation ${installationId(env as ApiEnv['Bindings'])}`.slice(
    0,
    100,
  );
}

/** Sends every request for the hostname to Cloudflare. `100::` is a discard address. */
const RECORD_FIELDS = { type: 'AAAA', content: '100::', proxied: true } as const;

const sendsToCloudflare = (record: DnsRecord): boolean =>
  record.type === RECORD_FIELDS.type &&
  record.content === RECORD_FIELDS.content &&
  record.proxied === RECORD_FIELDS.proxied;

const recordHostnames = (hostname: string) => [hostname, `*.${hostname}`];
const routePatterns = (hostname: string) => [`${hostname}/*`, `*.${hostname}/*`];

/** The zones with this name in the platform's account that the token has access to. */
async function listZones(env: TrafficEnv, hostname: string, requests: CfFetchOptions = {}) {
  const zones = await platformCloudflareApi(env.CF_API_TOKEN, { requests }).request<
    ReadonlyArray<{ id: string; name: string; status: string; paused?: boolean }>
  >('GET', '/zones', { query: { 'account.id': env.CF_ACCOUNT_ID, name: hostname } });
  return zones.filter(({ name }) => name === hostname);
}

/**
 * The active zone of the platform's account with exactly this name, or null. While a zone is paused,
 * Cloudflare only answers its DNS queries, so no request reaches a Worker.
 */
export async function findProjectDomainZone(
  env: TrafficEnv,
  hostname: string,
): Promise<ProjectDomainZone | null> {
  try {
    const zones = await listZones(env, hostname);
    const zone = zones.find(({ status, paused }) => status === 'active' && !paused);
    return zone ? { id: zone.id, name: zone.name } : null;
  } catch (error) {
    if (isCloudflareDenied(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Throw if the token can't write DNS records or Workers routes in the zone, or can't read its
 * certificates. Cloudflare has no API to read a token's permissions for a zone, so this deletes a
 * record and a route that don't exist. With the permission, that returns 404. Nothing changes either
 * way.
 */
export async function requireProjectDomainPermissions(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<void> {
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  // Random, so it can't be the ID of anything.
  const absent = crypto.randomUUID().replaceAll('-', '');
  const denied = async (method: 'DELETE' | 'GET', path: string) => {
    try {
      await api.request(method, path);
    } catch (error) {
      if (isCloudflareDenied(error)) {
        return true;
      }
      // Only a clear answer, such as 404, shows that the token has the permission.
      if (!(error instanceof CloudflareApiError) || !isDefinitiveRefusalStatus(error.status)) {
        throw error;
      }
    }
    return false;
  };
  const [dns, routes, certificates] = await Promise.all([
    denied('DELETE', apiPath`/zones/${zone.id}/dns_records/${absent}`),
    denied('DELETE', apiPath`/zones/${zone.id}/workers/routes/${absent}`),
    denied('GET', apiPath`/zones/${zone.id}/ssl/certificate_packs`),
  ]);
  if (dns || routes || certificates) {
    throw missingPermissions(zone.name, [
      ...(dns ? (['DNS Write'] as const) : []),
      ...(routes ? (['Workers Routes Edit'] as const) : []),
      ...(certificates ? (['SSL and Certificates Read'] as const) : []),
    ]);
  }
}

/** Run a request and name the permission when Cloudflare refuses it. */
async function permitted<T>(
  hostname: string,
  permission: ProjectDomainPermission,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw isCloudflareDenied(error) ? missingPermissions(hostname, [permission]) : error;
  }
}

function listRecords(api: CloudflareApi, zone: ProjectDomainZone): Promise<Array<DnsRecord>> {
  return permitted(zone.name, 'DNS Write', () =>
    api.paginate<DnsRecord>(apiPath`/zones/${zone.id}/dns_records`, {
      perPage: 100,
      maxPages: 50,
    }),
  );
}

/**
 * What assigning the domain would create or repair, and the conflicts. Changes nothing. A record that
 * Void created and someone changed since is in `creates` too, and `changedRecords` has its ID.
 */
export async function inspectProjectDomainTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
  requests: CfFetchOptions = {},
  routes = new RouterRoutes(env, zone.id, requests),
): Promise<{
  creates: ReadonlyArray<ProjectDomainTraffic>;
  changedRecords: ReadonlyMap<string, string>;
  conflicts: ReadonlyArray<ProjectDomainConflict>;
}> {
  const api = platformCloudflareApi(env.CF_API_TOKEN, { requests });
  const [records, existingRoutes, workerDomains] = await Promise.all([
    listRecords(api, zone),
    permitted(zone.name, 'Workers Routes Edit', () => routes.list()),
    // A Worker's custom domain also has a DNS record, which doesn't say that it belongs to a Worker.
    // This list has no pages.
    api.request<ReadonlyArray<WorkerDomain>>(
      'GET',
      apiPath`/accounts/${env.CF_ACCOUNT_ID}/workers/domains`,
      { query: { zone_id: zone.id } },
    ),
  ]);
  const hostnames = recordHostnames(zone.name);
  const patterns = routePatterns(zone.name);
  const comment = recordComment(env);
  // One record for each hostname. A copy of it that someone changed is a conflict.
  const ours = new Map<string, DnsRecord>();
  for (const record of records) {
    if (
      record.comment === comment &&
      hostnames.includes(record.name) &&
      (!ours.has(record.name) || sendsToCloudflare(record))
    ) {
      ours.set(record.name, record);
    }
  }
  const needsRecord = hostnames.filter((name) => {
    const record = ours.get(name);
    return !record || !sendsToCloudflare(record);
  });
  const servesHostname = (record: DnsRecord) =>
    record.proxied === true ||
    (hostnames.includes(record.name) && ['A', 'AAAA', 'CNAME'].includes(record.type));
  return {
    creates: [
      ...needsRecord.map((name) => ({ kind: 'dns-record' as const, name })),
      ...patterns
        .filter((pattern) => !routes.goesToRouter(existingRoutes.get(pattern)))
        .map((name) => ({ kind: 'route' as const, name })),
    ],
    changedRecords: new Map(
      needsRecord.flatMap((name) => {
        const record = ours.get(name);
        return record ? [[name, record.id] as const] : [];
      }),
    ),
    conflicts: [
      ...records
        .filter(
          (record) =>
            servesHostname(record) &&
            ours.get(record.name) !== record &&
            !workerDomains.some(({ hostname }) => hostname === record.name),
        )
        .map(({ type, name, content }) => ({ type, name, target: content ?? '' })),
      ...workerDomains.map(({ hostname, service }) => ({
        type: 'Worker',
        name: hostname,
        target: service,
      })),
      ...[...existingRoutes.values()].flatMap((route) =>
        patterns.includes(route.pattern) && routes.goesToRouter(route)
          ? []
          : [{ type: 'Route', name: route.pattern, target: route.script ?? 'none' }],
      ),
    ],
  };
}

/**
 * Whether a project has the domain. A project that is being deleted no longer does. Call it with the
 * lock of the hostname: an assignment waits for that lock, and so does the deletion after a removal.
 */
async function isAssigned(tx: Db, assignment: SQL | undefined): Promise<boolean> {
  const rows = await tx
    .select({ id: domains.id })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.project_id))
    .where(and(assignment, isNotNull(domains.zone_setup), ne(projects.status, 'deleting')))
    .limit(1);
  return rows.length > 0;
}

/** The setup of the domain is still the same run and at the same step as in `setup`. */
export const isAtSetupStep = (id: string, { revision, step }: ProjectDomainSetup) =>
  and(
    eq(domains.id, id),
    sql`${domains.zone_setup} @> ${JSON.stringify({ revision, step })}::jsonb`,
  );

/**
 * Throw if the zone's SSL/TLS mode is Off, because then the domain doesn't work over HTTPS. Void
 * doesn't require a permission to read the mode, so this ignores a token that can't.
 */
async function requireEncryption(env: TrafficEnv, zone: ProjectDomainZone): Promise<void> {
  try {
    const { value } = await platformCloudflareApi(env.CF_API_TOKEN).request<{ value: string }>(
      'GET',
      apiPath`/zones/${zone.id}/settings/ssl`,
    );
    if (value !== 'off') {
      return;
    }
  } catch (error) {
    if (isCloudflareDenied(error)) {
      return;
    }
    throw error;
  }
  throw new ProjectDomainError(
    409,
    'https_check_failed',
    `The SSL/TLS encryption mode of ${zone.name} is Off in Cloudflare, so the domain doesn't work over HTTPS. Choose another mode, such as Full (strict), then check again.`,
  );
}

/**
 * Whether the DNS records, the Workers routes and the certificate send the domain and its subdomains
 * to this platform over HTTPS. Only a response that says so is a better proof, and a client can't
 * always read one.
 */
export async function projectDomainTrafficIsReady(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<boolean> {
  const active = await findProjectDomainZone(env, zone.name);
  if (active?.id !== zone.id) {
    return false;
  }
  const { creates, conflicts } = await inspectProjectDomainTraffic(env, zone);
  if (creates.length > 0 || conflicts.length > 0) {
    return false;
  }
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  const certificates = await permitted(zone.name, 'SSL and Certificates Read', () =>
    Promise.all(
      recordHostnames(zone.name).map((name) => hasActiveCertificateForHostname(api, zone.id, name)),
    ),
  );
  if (!certificates.every(Boolean)) {
    return false;
  }
  await requireEncryption(env, zone);
  return true;
}

/**
 * Send the domain and its subdomains to dispatch, unless the assignment ended or its setup started
 * again. A create whose response was lost is found again by the next run, because each one first
 * reads what is there.
 */
export async function createProjectDomainTraffic(
  env: TrafficEnv,
  db: Db,
  { id, hostname, cf_hostname_id }: Pick<Domain, 'id' | 'hostname' | 'cf_hostname_id'>,
  setup: ProjectDomainSetup,
  requests: CfFetchOptions = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockProjectDomainTraffic(tx, hostname);
    if (await isAssigned(tx, isAtSetupStep(id, setup))) {
      await createTraffic(env, { id: cf_hostname_id, name: hostname }, requests);
    }
  });
}

async function createTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
  requests: CfFetchOptions,
): Promise<void> {
  const routes = new RouterRoutes(env, zone.id, requests);
  const traffic = await inspectProjectDomainTraffic(env, zone, requests, routes);
  if (traffic.conflicts.length > 0) {
    throw domainHasRecords(zone.name, traffic.conflicts);
  }
  try {
    await createMissing(env, zone, requests, routes, traffic);
  } catch (error) {
    if (isRateLimit(error)) {
      throw error;
    }
    // Another run may have created the rest, or the response to the last one was lost. Someone else
    // may also have created a record or route that keeps Cloudflare from accepting ours.
    const { creates: left, conflicts } = await inspectProjectDomainTraffic(env, zone, requests);
    if (conflicts.length > 0) {
      throw domainHasRecords(zone.name, conflicts);
    }
    if (left.length > 0) {
      throw error;
    }
  }
}

async function createMissing(
  env: TrafficEnv,
  zone: ProjectDomainZone,
  requests: CfFetchOptions,
  routes: RouterRoutes,
  {
    creates,
    changedRecords,
  }: Pick<Awaited<ReturnType<typeof inspectProjectDomainTraffic>>, 'creates' | 'changedRecords'>,
): Promise<void> {
  const api = platformCloudflareApi(env.CF_API_TOKEN, { requests });
  for (const { kind, name } of creates) {
    if (kind === 'route') {
      await permitted(zone.name, 'Workers Routes Edit', () => routes.create(name));
      continue;
    }
    const json = { ...RECORD_FIELDS, name, ttl: 1, comment: recordComment(env) };
    const changed = changedRecords.get(name);
    await permitted(zone.name, 'DNS Write', () =>
      changed
        ? api.request('PUT', apiPath`/zones/${zone.id}/dns_records/${changed}`, { json })
        : api.request('POST', apiPath`/zones/${zone.id}/dns_records`, { json }),
    );
  }
}

/** Someone else deleted it first. */
function ignoreMissing(error: unknown): void {
  if (!(error instanceof CloudflareApiError && error.status === 404)) {
    throw error;
  }
}

/** A zone that was deleted at Cloudflare has nothing left to delete. */
function emptyIfZoneIsMissing(error: unknown): Array<never> {
  ignoreMissing(error);
  return [];
}

export type DeletedProjectDomainTraffic = Readonly<{ routes: number; records: number }>;

/**
 * Delete the routes and DNS records that this installation created for the domain, and nothing else.
 * Every removal and every cleanup job deletes them here. If a project has the domain, this deletes
 * nothing and returns null. The domain of a project that is being deleted no longer counts, and
 * neither does an assignment of another zone with the same hostname. The cleanup jobs of all earlier
 * assignments of this zone then know that nothing is left.
 */
export async function deleteProjectDomainTraffic(
  env: TrafficEnv,
  db: Db,
  zone: ProjectDomainZone,
  requests: CfFetchOptions = {},
): Promise<DeletedProjectDomainTraffic | null> {
  return db.transaction(async (tx) => {
    await lockProjectDomainTraffic(tx, zone.name);
    const assigned = await isAssigned(
      tx,
      and(eq(domains.hostname, zone.name), eq(domains.cf_hostname_id, zone.id)),
    );
    if (assigned) {
      return null;
    }
    const deleted = await deleteTraffic(env, zone, requests);
    await tx
      .update(projectCleanupJobs)
      .set({ payload: sql`${projectCleanupJobs.payload} || '{"trafficDeleted":"yes"}'::jsonb` })
      .where(
        and(
          eq(projectCleanupJobs.kind, 'project-domain'),
          sql`${projectCleanupJobs.payload} @> ${JSON.stringify({ hostname: zone.name, zoneId: zone.id })}::jsonb`,
        ),
      );
    return deleted;
  });
}

/**
 * The deletion in the cleanup job of an assignment that ended. The platform's token can have lost its
 * access to the domain by then. The job ends if an earlier deletion succeeded (`trafficDeleted`), or
 * if the token no longer sees the zone, because then no later run can delete anything.
 */
export async function finishProjectDomainTraffic(
  env: TrafficEnv,
  db: Db,
  { zone, trafficDeleted }: Readonly<{ zone: ProjectDomainZone; trafficDeleted: boolean }>,
  requests: CfFetchOptions,
): Promise<void> {
  try {
    await deleteProjectDomainTraffic(env, db, zone, requests);
  } catch (error) {
    if (!(error instanceof ProjectDomainError && error.code === 'permission_missing')) {
      throw error;
    }
    if (trafficDeleted) {
      return;
    }
    // Any failure of this request says nothing about the zone, so the job stays.
    const zones = await listZones(env, zone.name, requests).catch(() => {
      throw error;
    });
    if (zones.some(({ id }) => id === zone.id)) {
      throw error;
    }
    console.warn(
      `[project-domain] The platform's token has no access to the zone ${zone.id} of ${zone.name} any more. Its cleanup ended. If the zone still exists, delete Void's DNS records and Workers routes in Cloudflare.`,
    );
  }
}

async function deleteTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
  requests: CfFetchOptions,
): Promise<DeletedProjectDomainTraffic> {
  const api = platformCloudflareApi(env.CF_API_TOKEN, { requests });
  const routes = new RouterRoutes(env, zone.id, requests);
  const patterns = await permitted(zone.name, 'Workers Routes Edit', async () => {
    const existing = await routes.list();
    return routePatterns(zone.name).filter((pattern) => routes.goesToRouter(existing.get(pattern)));
  }).catch(emptyIfZoneIsMissing);
  let deletedRoutes = 0;
  for (const pattern of patterns) {
    const deleted = await permitted(zone.name, 'Workers Routes Edit', () => routes.delete(pattern));
    deletedRoutes += deleted ? 1 : 0;
  }
  const records = (await listRecords(api, zone).catch(emptyIfZoneIsMissing)).filter(
    (record) =>
      record.comment === recordComment(env) && recordHostnames(zone.name).includes(record.name),
  );
  for (const { id } of records) {
    await permitted(zone.name, 'DNS Write', () =>
      api.request('DELETE', apiPath`/zones/${zone.id}/dns_records/${id}`),
    ).catch(ignoreMissing);
  }
  return { routes: deletedRoutes, records: records.length };
}

/** Deletes what the domain has at Cloudflare after this assignment ended. */
export function projectDomainCleanupJob(
  domain: Pick<Domain, 'id' | 'project_id' | 'hostname' | 'cf_hostname_id'>,
): ProjectCleanupJobInput {
  return {
    project_id: domain.project_id,
    kind: 'project-domain',
    target: `project-domain:${domain.id}`,
    // For a project domain, `cf_hostname_id` is the zone ID.
    payload: { assignment: domain.id, hostname: domain.hostname, zoneId: domain.cf_hostname_id },
  };
}

/**
 * Every assignment has its own cleanup job from the start. The job doesn't run before the assignment
 * ended. Then it deletes what is left at Cloudflare, also when an older platform version removed the
 * domain. After a removal, the first run comes after any request that Cloudflare still handles, and
 * after Workers KV returns the current routes.
 */
export async function scheduleProjectDomainCleanup(
  db: DbOrTx,
  domain: Parameters<typeof projectDomainCleanupJob>[0],
): Promise<void> {
  const job = projectDomainCleanupJob(domain);
  const next_attempt_at = sql`now() + interval '15 minutes'`;
  await db
    .insert(projectCleanupJobs)
    .values({ ...job, next_attempt_at })
    .onConflictDoUpdate({
      target: projectCleanupJobs.target,
      set: { next_attempt_at },
    });
}
