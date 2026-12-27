import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { platformCloudflareApi } from './cloudflare-client.ts';
import type { ProjectCleanupJobInput } from './db.ts';
import type { ApiEnv } from './env.ts';
import type { Domain } from './types.ts';
import { installationId } from './zero-trust/state.ts';

/** What the runtime token needs on a project's own domain. */
export type ProjectDomainPermission = 'Zone Read' | 'DNS Edit' | 'Workers Routes Write';

export type ProjectDomainZone = Readonly<{ id: string; name: string }>;

/** A record or route that Void creates for a project's own domain. */
export type ProjectDomainTraffic = Readonly<{ kind: 'dns-record' | 'route'; name: string }>;

/** Something in the zone that the domain would hide, or that would answer in its place. */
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

const recordNames = (hostname: string) => [hostname, `*.${hostname}`];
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
 * The write permissions the token lacks. Cloudflare can't be asked, so this deletes a record and a
 * route that don't exist: allowed, that is a 404, and nothing changes either way.
 */
async function missingWritePermissions(
  api: CloudflareApi,
  zoneId: string,
): Promise<ReadonlyArray<ProjectDomainPermission>> {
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
    denied(apiPath`/zones/${zoneId}/dns_records/${absent}`),
    denied(apiPath`/zones/${zoneId}/workers/routes/${absent}`),
  ]);
  return [
    ...(dns ? (['DNS Edit'] as const) : []),
    ...(routes ? (['Workers Routes Write'] as const) : []),
  ];
}

function listRecords(api: CloudflareApi, zoneId: string): Promise<Array<DnsRecord>> {
  return api.paginate<DnsRecord>(apiPath`/zones/${zoneId}/dns_records`, {
    perPage: 100,
    maxPages: 50,
  });
}

function listRoutes(api: CloudflareApi, zoneId: string): Promise<Array<WorkerRoute>> {
  return api.request<Array<WorkerRoute>>('GET', apiPath`/zones/${zoneId}/workers/routes`);
}

/** What adding the domain would create, and what stands in its way. It changes nothing. */
export async function inspectProjectDomainTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<{
  creates: ReadonlyArray<ProjectDomainTraffic>;
  conflicts: ReadonlyArray<ProjectDomainConflict>;
}> {
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  const missing = await missingWritePermissions(api, zone.id);
  if (missing.length > 0) {
    throw new ProjectDomainPermissionError(zone.name, missing);
  }
  const [records, routes, workers] = await Promise.all([
    listRecords(api, zone.id),
    listRoutes(api, zone.id),
    api.paginate<WorkerDomain>(apiPath`/accounts/${env.CF_ACCOUNT_ID}/workers/domains`, {
      perPage: 100,
      maxPages: 50,
    }),
  ]);
  const names = recordNames(zone.name);
  const patterns = routePatterns(zone.name);
  const comment = recordComment(env);
  const isOurRecord = (record: DnsRecord) =>
    record.comment === comment && names.includes(record.name);
  const isOurRoute = (route: WorkerRoute) =>
    route.script === dispatchWorker(env) && patterns.includes(route.pattern);
  // A Worker's custom domain also has a DNS record, which names no owner.
  const workerDomains = workers.filter(
    ({ hostname }) => hostname === zone.name || hostname.endsWith(`.${zone.name}`),
  );
  const answers = (record: DnsRecord) =>
    record.proxied === true ||
    (names.includes(record.name) && ['A', 'AAAA', 'CNAME'].includes(record.type));
  return {
    creates: [
      ...names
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
            answers(record) &&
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

/** Run a write and name the permission when Cloudflare refuses it. */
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

/**
 * Create the DNS records and Workers routes that send the domain and its subdomains to the dispatch
 * Worker. If the response of a create is lost, the next run finds the created record or route,
 * because each run first reads what exists.
 */
export async function createProjectDomainTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<void> {
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  const { creates, conflicts } = await inspectProjectDomainTraffic(env, zone);
  if (conflicts.length > 0) {
    throw new Error(
      `${zone.name} is already in use: ${conflicts.map(({ type, name, target }) => `${type} ${name} ${target}`).join(', ')}.`,
    );
  }
  try {
    await createMissing(env, api, zone, creates);
  } catch (error) {
    // Another run may have created the rest, or an answer was lost after the last one.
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

export type DeletedProjectDomainTraffic = Readonly<{ routes: number; records: number }>;

/** Delete the routes and DNS records this installation created for the domain, and nothing else. */
export async function deleteProjectDomainTraffic(
  env: TrafficEnv,
  zone: ProjectDomainZone,
): Promise<DeletedProjectDomainTraffic> {
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  const routes = (
    await permitted(zone.name, 'Workers Routes Write', () => listRoutes(api, zone.id))
  ).filter(
    (route) =>
      route.script === dispatchWorker(env) && routePatterns(zone.name).includes(route.pattern),
  );
  for (const { id } of routes) {
    await permitted(zone.name, 'Workers Routes Write', () =>
      api.request('DELETE', apiPath`/zones/${zone.id}/workers/routes/${id}`),
    ).catch(ignoreMissing);
  }
  const records = (await permitted(zone.name, 'DNS Edit', () => listRecords(api, zone.id))).filter(
    (record) =>
      record.comment === recordComment(env) && recordNames(zone.name).includes(record.name),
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
    // For a domain of the project's own, `cf_hostname_id` repeats the zone ID.
    payload: { hostname: domain.hostname, zoneId: domain.cf_hostname_id },
  };
}
