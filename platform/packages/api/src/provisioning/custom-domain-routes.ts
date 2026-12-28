import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { readPlatformZone } from '@void/platform';
import { sql } from 'drizzle-orm';
import { getActiveDomainHostnames, getCustomDomainByHostname } from '../db.ts';
import type { Db, DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isPlatformAddress } from '../platform-addresses.ts';
import { projectCleanupJobs } from '../schema.ts';
import type { Domain } from '../types.ts';
import { isCloudflareDenied, RouterRoutes, ROUTES_PER_ZONE } from './router-routes.ts';

/** Active domains without a route that one hourly run creates a route for, or fails to. */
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
 * Bring the Workers route of one hostname in line with the database: a hostname that a project has
 * as a custom domain gets a route, and any other hostname loses its route. Everything that creates
 * or deletes the route of a domain calls this. A project can add or delete the domain during the
 * change, so this reads the database again afterwards and repeats the change if that happened.
 *
 * Read the domains before `routes` lists the zone, when one list is used for several domains.
 *
 * Throws `CustomDomainRouteError` when an administrator has to change something first.
 */
export async function syncCustomDomainRoute(
  env: ApiEnv['Bindings'],
  db: Db,
  routes: RouterRoutes,
  hostname: string,
): Promise<void> {
  if (!usesCustomDomainRoutes(env)) {
    return;
  }
  const isCustomDomain = async () => (await getCustomDomainByHostname(db, hostname)) !== null;
  let needed = await isCustomDomain();
  let hasRoute: boolean | undefined;
  while (hasRoute !== needed) {
    if (needed) {
      await createRoute(env, routes, hostname);
    } else {
      await routes.delete(routePattern(hostname));
    }
    hasRoute = needed;
    needed = await isCustomDomain();
  }
}

/**
 * Create the Workers route of a custom domain, unless it exists. Cloudflare uses it when the
 * domain's DNS record is DNS only. For a proxied record, it uses the platform's route for
 * `*.<application domain>/*`. The router returns 404 until the domain is active, so a route that
 * exists earlier opens nothing.
 */
async function createRoute(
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
        `The zone ${zoneName} has ${ROUTES_PER_ZONE.toLocaleString('en-US')} Workers routes, the most that Cloudflare allows. A platform administrator has to delete one to make room for this domain.`,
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
 * whose route was deleted in Cloudflare. A domain whose pattern goes to another Worker is left out,
 * because only an administrator can change that route. `void domain status` shows the reason.
 *
 * Stops when Cloudflare limits the requests or fails. Deploys use the same token and its limit.
 */
export async function createMissingCustomDomainRoutes(
  env: ApiEnv['Bindings'],
  db: Db,
): Promise<void> {
  if (!usesCustomDomainRoutes(env)) {
    return;
  }
  const hostnames = await getActiveDomainHostnames(db);
  if (hostnames.length === 0) {
    return;
  }
  const routes = new RouterRoutes(env, env.CF_ZONE_ID);
  const existing = await routes.list();
  const withoutRoute = hostnames
    .filter((hostname) => !existing.has(routePattern(hostname)))
    .slice(0, MISSING_ROUTES_PER_RUN);
  for (const hostname of withoutRoute) {
    try {
      await syncCustomDomainRoute(env, db, routes, hostname);
    } catch (error) {
      console.error(`[scheduled] could not create the Workers route of ${hostname}:`, error);
      if (error instanceof CloudflareApiError && (error.status === 429 || error.status >= 500)) {
        return;
      }
    }
  }
}

/**
 * Record that the route of a deleted domain has to be checked. Pass the transaction that deletes
 * the domain. The job calls `syncCustomDomainRoute` after 15 minutes, unless a project has the
 * domain again. It does so also when the route was deleted right away: a request that was creating
 * the route at that time has ended by then.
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
