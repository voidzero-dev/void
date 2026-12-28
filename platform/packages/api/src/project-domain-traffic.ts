import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { sql } from 'drizzle-orm';
import { platformCloudflareApi } from './cloudflare-client.ts';
import type { DbOrTx, ProjectCleanupJobInput } from './db.ts';
import type { ApiEnv } from './env.ts';
import { projectCleanupJobs } from './schema.ts';
import type { Domain } from './types.ts';
import { installationId } from './zero-trust/state.ts';

/** The permissions that the runtime token needs for a project domain. */
export type ProjectDomainPermission = 'Zone Read' | 'DNS Edit' | 'Workers Routes Write';

export type ProjectDomainZone = Readonly<{ id: string; name: string }>;

/** A DNS record or Workers route that Void creates for a project domain. */
export type ProjectDomainTraffic = Readonly<{ kind: 'dns-record' | 'route'; name: string }>;

/** A record, route or Worker domain in the zone that already serves one of the hostnames. */
export type ProjectDomainConflict = Readonly<{ type: string; name: string; target: string }>;

type DnsRecord = Readonly<{
  id: string;
  type: string;
  name: string;
  content?: string;
  proxied?: boolean;
  comment?: string | null;
}>;
type WorkerRoute = Readonly<{ id: string; pattern: string; script?: string | null }>;
type WorkerDomain = Readonly<{ hostname: string; service: string }>;

type TrafficEnv = Pick<
  ApiEnv['Bindings'],
  'CF_API_TOKEN' | 'CF_ACCOUNT_ID' | 'DISPATCH_WORKER_NAME' | 'PLATFORM_INSTALLATION_ID'
>;

/** Cloudflare refused the token: it isn't valid, or lacks a permission for this zone. */
function isDenied(error: unknown): boolean {
  return error instanceof CloudflareApiError && (error.status === 401 || error.status === 403);
}

export class ProjectDomainPermissionError extends Error {
  constructor(
    readonly hostname: string,
    readonly permissions: ReadonlyArray<ProjectDomainPermission>,
  ) {
    super(
      `The platform's runtime token is missing permissions for ${hostname}: ${permissions.join(', ')}. Add them to the token, then try again.`,
    );
    this.name = 'ProjectDomainPermissionError';
  }
}

export class ProjectDomainConflictError extends Error {
  constructor(
    hostname: string,
    readonly conflicts: ReadonlyArray<ProjectDomainConflict>,
  ) {
    super(
      `${hostname} is already in use. Remove the conflicting DNS records, Workers routes and Worker domains, or use another domain.`,
    );
    this.name = 'ProjectDomainConflictError';
  }
}

function dispatchWorker(env: TrafficEnv): string {
  return env.DISPATCH_WORKER_NAME ?? 'void-dispatch';
}

/** Marks the DNS records this installation created, so it never deletes anyone else's. */
function recordComment(env: TrafficEnv): string {
  return `Void project domain, installation ${installationId(env as ApiEnv['Bindings'])}`.slice(
    0,
    100,
  );
}

const recordHostnames = (hostname: string) => [hostname, `*.${hostname}`];
const routePatterns = (hostname: string) => [`${hostname}/*`, `*.${hostname}/*`];

/** The active zone of the platform's account with exactly this name, or null. */
export async function findProjectDomainZone(
  env: TrafficEnv,
  hostname: string,
): Promise<ProjectDomainZone | null> {
  try {
    const zones = await platformCloudflareApi(env.CF_API_TOKEN).request<
      ReadonlyArray<{ id: string; name: string; status: string }>
    >('GET', '/zones', { query: { 'account.id': env.CF_ACCOUNT_ID, name: hostname } });
    const zone = zones.find(({ name, status }) => name === hostname && status === 'active');
    return zone ? { id: zone.id, name: zone.name } : null;
  } catch (error) {
    if (isDenied(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Throw if the token can't write DNS records or Workers routes in the zone. Cloudflare has no API to
 * read a token's permissions for a zone, so this deletes a record and a route that don't exist. With
 * the permission, that returns 404. Nothing changes either way.
 */
export async function requireProjectDomainPermissions(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<void> {
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  // Random, so it can't be the ID of anything.
  const absent = crypto.randomUUID().replaceAll('-', '');
  const denied = async (path: string) => {
    try {
      await api.request('DELETE', path);
    } catch (error) {
      if (isDenied(error)) {
        return true;
      }
      if (!(error instanceof CloudflareApiError) || error.status === 429 || error.status >= 500) {
        throw error;
      }
    }
    return false;
  };
  const [dns, routes] = await Promise.all([
    denied(apiPath`/zones/${zone.id}/dns_records/${absent}`),
    denied(apiPath`/zones/${zone.id}/workers/routes/${absent}`),
  ]);
  if (dns || routes) {
    throw new ProjectDomainPermissionError(zone.name, [
      ...(dns ? (['DNS Edit'] as const) : []),
      ...(routes ? (['Workers Routes Write'] as const) : []),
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
    throw isDenied(error) ? new ProjectDomainPermissionError(hostname, [permission]) : error;
  }
}

function listRecords(api: CloudflareApi, zone: ProjectDomainZone): Promise<Array<DnsRecord>> {
  return permitted(zone.name, 'DNS Edit', () =>
    api.paginate<DnsRecord>(apiPath`/zones/${zone.id}/dns_records`, {
      perPage: 100,
      maxPages: 50,
    }),
  );
}

function listRoutes(api: CloudflareApi, zone: ProjectDomainZone): Promise<Array<WorkerRoute>> {
  return permitted(zone.name, 'Workers Routes Write', () =>
    api.request<Array<WorkerRoute>>('GET', apiPath`/zones/${zone.id}/workers/routes`),
  );
}

/** What assigning the domain would create, and the conflicts. Changes nothing. */
export async function inspectProjectDomainTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<{
  creates: ReadonlyArray<ProjectDomainTraffic>;
  conflicts: ReadonlyArray<ProjectDomainConflict>;
}> {
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  const [records, routes, workers] = await Promise.all([
    listRecords(api, zone),
    listRoutes(api, zone),
    api.paginate<WorkerDomain>(apiPath`/accounts/${env.CF_ACCOUNT_ID}/workers/domains`, {
      perPage: 100,
      maxPages: 50,
    }),
  ]);
  const hostnames = recordHostnames(zone.name);
  const patterns = routePatterns(zone.name);
  const comment = recordComment(env);
  const isOurRecord = (record: DnsRecord) =>
    record.comment === comment && hostnames.includes(record.name);
  const isOurRoute = (route: WorkerRoute) =>
    route.script === dispatchWorker(env) && patterns.includes(route.pattern);
  // A Worker's custom domain also has a DNS record, which doesn't say that it belongs to a Worker.
  const workerDomains = workers.filter(
    ({ hostname }) => hostname === zone.name || hostname.endsWith(`.${zone.name}`),
  );
  const servesHostname = (record: DnsRecord) =>
    record.proxied === true ||
    (hostnames.includes(record.name) && ['A', 'AAAA', 'CNAME'].includes(record.type));
  return {
    creates: [
      ...hostnames
        .filter((name) => !records.some((record) => isOurRecord(record) && record.name === name))
        .map((name) => ({ kind: 'dns-record' as const, name })),
      ...patterns
        .filter((name) => !routes.some((route) => isOurRoute(route) && route.pattern === name))
        .map((name) => ({ kind: 'route' as const, name })),
    ],
    conflicts: [
      ...records
        .filter(
          (record) =>
            servesHostname(record) &&
            !isOurRecord(record) &&
            !workerDomains.some(({ hostname }) => hostname === record.name),
        )
        .map(({ type, name, content }) => ({ type, name, target: content ?? '' })),
      ...workerDomains.map(({ hostname, service }) => ({
        type: 'Worker',
        name: hostname,
        target: service,
      })),
      ...routes
        .filter((route) => !isOurRoute(route))
        .map(({ pattern, script }) => ({ type: 'Route', name: pattern, target: script ?? 'none' })),
    ],
  };
}

/**
 * Send the domain and its subdomains to dispatch. A create whose response was lost is found again by the
 * next run, because each one first reads what is there.
 */
export async function createProjectDomainTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<void> {
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  const { creates, conflicts } = await inspectProjectDomainTraffic(env, zone);
  if (conflicts.length > 0) {
    throw new ProjectDomainConflictError(zone.name, conflicts);
  }
  try {
    await createMissing(env, api, zone, creates);
  } catch (error) {
    // Another run may have created the rest, or the response to the last one was lost.
    const { creates: left } = await inspectProjectDomainTraffic(env, zone);
    if (left.length > 0) {
      throw error;
    }
  }
}

async function createMissing(
  env: TrafficEnv,
  api: CloudflareApi,
  zone: ProjectDomainZone,
  creates: ReadonlyArray<ProjectDomainTraffic>,
): Promise<void> {
  for (const { kind, name } of creates) {
    await (kind === 'dns-record'
      ? permitted(zone.name, 'DNS Edit', () =>
          api.request('POST', apiPath`/zones/${zone.id}/dns_records`, {
            json: {
              type: 'AAAA',
              name,
              content: '100::',
              proxied: true,
              ttl: 1,
              comment: recordComment(env),
            },
          }),
        )
      : permitted(zone.name, 'Workers Routes Write', () =>
          api.request('POST', apiPath`/zones/${zone.id}/workers/routes`, {
            json: { pattern: name, script: dispatchWorker(env) },
          }),
        ));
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

/** Delete the routes and DNS records this installation created for the domain, and nothing else. */
export async function deleteProjectDomainTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<DeletedProjectDomainTraffic> {
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  const routes = (await listRoutes(api, zone).catch(emptyIfZoneIsMissing)).filter(
    (route) =>
      route.script === dispatchWorker(env) && routePatterns(zone.name).includes(route.pattern),
  );
  for (const { id } of routes) {
    await permitted(zone.name, 'Workers Routes Write', () =>
      api.request('DELETE', apiPath`/zones/${zone.id}/workers/routes/${id}`),
    ).catch(ignoreMissing);
  }
  const records = (await listRecords(api, zone).catch(emptyIfZoneIsMissing)).filter(
    (record) =>
      record.comment === recordComment(env) && recordHostnames(zone.name).includes(record.name),
  );
  for (const { id } of records) {
    await permitted(zone.name, 'DNS Edit', () =>
      api.request('DELETE', apiPath`/zones/${zone.id}/dns_records/${id}`),
    ).catch(ignoreMissing);
  }
  return { routes: routes.length, records: records.length };
}

/** Deletes what the domain has at Cloudflare once no project has it. */
export function projectDomainCleanupJob(
  domain: Pick<Domain, 'project_id' | 'hostname' | 'cf_hostname_id'>,
): ProjectCleanupJobInput {
  return {
    project_id: domain.project_id,
    kind: 'project-domain',
    target: `project-domain:${domain.project_id}:${domain.hostname}`,
    // For a project domain, `cf_hostname_id` is the zone ID.
    payload: { hostname: domain.hostname, zoneId: domain.cf_hostname_id },
  };
}

/**
 * Every assigned domain has a cleanup job from the start. While the project has the domain, the job
 * only schedules its next run. When the domain or its project is gone, it deletes what is left at
 * Cloudflare, also when a setup step was still running at that time or an older platform version
 * removed the domain. The first run comes after any running step and after Workers KV returns the
 * current routes.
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
      set: { payload: job.payload, next_attempt_at },
    });
}
