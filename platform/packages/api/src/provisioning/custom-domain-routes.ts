import { readPlatformZone } from '@void/platform';
import { sql } from 'drizzle-orm';
import { getActiveDomainHostnames, getDomainByHostname } from '../db.ts';
import type { Db, DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isPlatformAddress } from '../platform-addresses.ts';
import { projectCleanupJobs } from '../schema.ts';
import type { Domain } from '../types.ts';
import { isCloudflareDenied, ROUTES_PER_ZONE } from './router-routes.ts';
import type { RouterRoutes } from './router-routes.ts';

/** Routes created in one hourly run, for active domains that have none. */
const MISSING_ROUTES_PER_RUN = 100;

/** Why a domain has no route yet. The message is for the project's team. */
export class CustomDomainRouteError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CustomDomainRouteError';
  }
}

const routePattern = (hostname: string) => `${hostname}/*`;

/**
 * Whether each custom domain needs a Workers route. A dedicated zone sends every request to the
 * router with one route. Void Cloud and a platform that hasn't recorded its zone work as they did
 * before these routes.
 */
export function usesCustomDomainRoutes(
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_APPLICATION' | 'PLATFORM_ZONE'>,
): boolean {
  return readPlatformZone(env)?.dedicated === false;
}

/**
 * Create the Workers route of a verified custom domain, unless it exists. Cloudflare uses it when
 * the domain's DNS record is DNS only. For a proxied record, it uses the platform's route for
 * `*.<application domain>/*`. The router returns 404 until the domain is active, so a route that
 * exists earlier opens nothing.
 *
 * Throws `CustomDomainRouteError` when an administrator has to change something first.
 */
export async function ensureCustomDomainRoute(
  env: ApiEnv['Bindings'],
  routes: RouterRoutes,
  hostname: string,
): Promise<void> {
  if (isPlatformAddress(env, hostname)) {
    throw new CustomDomainRouteError(
      `This platform uses ${hostname} itself, so a project can't have it. Remove it with \`void domain delete ${hostname}\`.`,
    );
  }
  const zoneName = readPlatformZone(env)?.name;
  const pattern = routePattern(hostname);
  try {
    const existing = await routes.list();
    const route = existing.get(pattern);
    if (route) {
      if (!routes.goesToRouter(route)) {
        throw new CustomDomainRouteError(
          `The zone ${zoneName} already has a route for ${pattern} that doesn't go to this platform. A platform administrator has to delete that route in Cloudflare.`,
        );
      }
      return;
    }
    if (existing.size >= ROUTES_PER_ZONE) {
      throw new CustomDomainRouteError(
        `The zone ${zoneName} has ${ROUTES_PER_ZONE.toLocaleString('en-US')} Workers routes, the most that Cloudflare allows. A platform administrator has to delete one before this domain can be used.`,
      );
    }
    await routes.create(pattern);
  } catch (error) {
    if (isCloudflareDenied(error)) {
      throw new CustomDomainRouteError(
        `The platform's Cloudflare token isn't allowed to create a Workers route for this domain. A platform administrator has to add the permission Workers Routes: Edit on the zone ${zoneName} to the platform's runtime token.`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Create the missing routes of active domains: those added while an older version ran, and those
 * whose route was deleted in Cloudflare.
 */
export async function createMissingCustomDomainRoutes(
  env: ApiEnv['Bindings'],
  db: Db,
  routes: RouterRoutes,
): Promise<void> {
  if (!usesCustomDomainRoutes(env)) {
    return;
  }
  const hostnames = await getActiveDomainHostnames(db);
  if (hostnames.length === 0) {
    return;
  }
  const existing = await routes.list();
  const withoutRoute = hostnames.filter(
    (hostname) => !routes.goesToRouter(existing.get(routePattern(hostname))),
  );
  for (const hostname of withoutRoute.slice(0, MISSING_ROUTES_PER_RUN)) {
    await ensureCustomDomainRoute(env, routes, hostname).catch((error: unknown) =>
      console.error(`[scheduled] could not create the Workers route of ${hostname}:`, error),
    );
  }
}

/**
 * Record that a deleted domain's route has to be deleted. Pass the transaction that deletes the
 * domain. The job runs after 15 minutes, also when `deleteCustomDomainRoute` deleted the route
 * before: a request that was creating the route at that time has ended by then.
 */
export async function queueCustomDomainRouteDeletion(
  env: ApiEnv['Bindings'],
  tx: DbOrTx,
  { project_id, hostname }: Pick<Domain, 'project_id' | 'hostname'>,
): Promise<void> {
  if (!usesCustomDomainRoutes(env)) {
    return;
  }
  const next_attempt_at = sql`now() + interval '15 minutes'`;
  await tx
    .insert(projectCleanupJobs)
    .values({
      project_id,
      kind: 'custom-domain-route',
      target: `custom-domain-route:${hostname}`,
      payload: { hostname },
      next_attempt_at,
    })
    .onConflictDoUpdate({
      target: projectCleanupJobs.target,
      set: { project_id, next_attempt_at },
    });
}

/**
 * Delete the route of a deleted domain. When a project has added the domain again, that domain uses
 * the route, so it stays.
 */
export async function deleteCustomDomainRoute(
  env: ApiEnv['Bindings'],
  db: Db,
  routes: RouterRoutes,
  hostname: string,
): Promise<void> {
  if (usesCustomDomainRoutes(env) && !(await getDomainByHostname(db, hostname))) {
    await routes.delete(routePattern(hostname));
  }
}
