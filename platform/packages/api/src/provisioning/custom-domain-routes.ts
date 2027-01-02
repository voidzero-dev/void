import { CloudflareApiError, isDefinitiveRefusalStatus } from '@void/deploy-cloudflare/api';
import { readPlatformZone } from '@void/platform';
import { sql } from 'drizzle-orm';
import { getCustomDomainByHostname } from '../db.ts';
import type { Db, DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isPlatformAddress } from '../platform-addresses.ts';
import { projectCleanupJobs } from '../schema.ts';
import type { Domain } from '../types.ts';
import { isCloudflareDenied, ROUTES_PER_ZONE } from './router-routes.ts';
import type { RouterRoutes } from './router-routes.ts';

/** Why a domain has no route yet. The message is for the project's team. */
export class CustomDomainRouteError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CustomDomainRouteError';
  }
}

/** The pattern of a custom domain's Workers route. */
export const customDomainRoutePattern = (hostname: string) => `${hostname}/*`;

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
 * Bring the Workers route of one hostname in line with the database: the hostname of an active
 * domain gets a route, and any other hostname loses its route. Everything that creates or deletes
 * the route of a domain calls this. A project can add or delete the domain during the change, so
 * this reads the database again afterwards and repeats the change if that happened.
 *
 * A pending domain is not verified, so its hostname gets a route only from its own activation,
 * which passes the domain's ID as `activating`.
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
  activating?: string,
): Promise<void> {
  if (!usesCustomDomainRoutes(env)) {
    return;
  }
  const needsRoute = async () => {
    const domain = await getCustomDomainByHostname(db, hostname);
    return domain !== null && (domain.status === 'active' || domain.id === activating);
  };
  let needed = await needsRoute();
  let hasRoute: boolean | undefined;
  while (hasRoute !== needed) {
    if (needed) {
      await createRoute(env, routes, hostname);
    } else {
      await routes.delete(customDomainRoutePattern(hostname));
    }
    hasRoute = needed;
    needed = await needsRoute();
  }
}

/**
 * Check the route of a domain that just became active, and create it again if it is gone. The
 * removal of the same hostname from another project can have deleted the route after the activation
 * found it, while the domain was still pending.
 */
export async function confirmCustomDomainRoute(
  env: ApiEnv['Bindings'],
  db: Db,
  routes: RouterRoutes,
  hostname: string,
): Promise<void> {
  if (!usesCustomDomainRoutes(env)) {
    return;
  }
  await routes.refresh(customDomainRoutePattern(hostname));
  await syncCustomDomainRoute(env, db, routes, hostname);
}

/**
 * Create the Workers route of a custom domain, unless it exists. Cloudflare uses it when the
 * domain's DNS record is DNS only. For a proxied record, it uses the platform's route for
 * `*.<application domain>/*`. The router returns 404 until the domain is active, so a route that
 * exists earlier opens nothing.
 *
 * When Cloudflare rejects a request, repeating it doesn't help, so that is a `CustomDomainRouteError`
 * with Cloudflare's reason. A rate limit, a timeout or a failure of Cloudflare is thrown as it is.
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
  const pattern = customDomainRoutePattern(hostname);
  const usedByAnotherWorker = `The zone ${zoneName} already has a route for ${pattern} that doesn't go to this platform. A platform administrator has to delete that route in Cloudflare.`;
  try {
    const existing = await routes.list();
    const route = existing.get(pattern);
    if (route) {
      if (!routes.goesToRouter(route)) {
        throw new CustomDomainRouteError(usedByAnotherWorker);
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
    if (!(error instanceof CloudflareApiError) || !isDefinitiveRefusalStatus(error.status)) {
      throw error;
    }
    // After a 409, `create` read the routes again. It throws if none of them is the platform's.
    if (error.status === 409 && (await routes.list()).has(pattern)) {
      throw new CustomDomainRouteError(usedByAnotherWorker, { cause: error });
    }
    const reason = [
      `HTTP ${error.status}`,
      ...error.messages.map(({ message }) => message.replace(/\.$/, '')),
    ].join(': ');
    throw new CustomDomainRouteError(
      `Cloudflare didn't accept the Workers route ${pattern} in the zone ${zoneName} (${reason}). A platform administrator has to fix this in Cloudflare. The platform then tries again automatically.`,
      { cause: error },
    );
  }
}

/**
 * Record that the route of a deleted domain has to be checked. Pass the transaction that deletes
 * the domain. The job calls `syncCustomDomainRoute` after 15 minutes. It does so also when the route
 * was deleted right away: a request that was creating the route at that time has ended by then.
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
