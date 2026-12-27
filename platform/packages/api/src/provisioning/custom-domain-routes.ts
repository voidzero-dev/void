import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import { readPlatformZone } from '@void/platform';
import { eq } from 'drizzle-orm';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import {
  customDomainRouteCleanupJob,
  customDomainRouteTarget,
  enqueueProjectCleanupJobs,
  getActiveDomainsWithoutRoute,
  updateDomainRoute,
} from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isPlatformAddress } from '../platform-addresses.ts';
import { projectCleanupJobs } from '../schema.ts';
import type { CustomDomainRoute } from '../schema.ts';
import type { Domain } from '../types.ts';

type WorkerRoute = Readonly<{ id: string; pattern: string; script?: string | null }>;

type RouteEnv = Pick<ApiEnv['Bindings'], 'CF_API_TOKEN' | 'CF_ZONE_ID' | 'DISPATCH_WORKER_NAME'>;

/** Cloudflare's limit for one zone. */
const ROUTES_PER_ZONE = 1000;

/** Active domains that get a missing route in one hourly run. Each takes up to two calls. */
const MISSING_ROUTES_PER_RUN = 20;

/** Why a domain can't have its route yet. The message is for the project's team. */
export class CustomDomainRouteError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CustomDomainRouteError';
  }
}

const routePattern = (hostname: string) => `${hostname}/*`;

const routerWorker = (env: RouteEnv) => env.DISPATCH_WORKER_NAME ?? 'void-dispatch';

const isDenied = (error: unknown) =>
  error instanceof CloudflareApiError && (error.status === 401 || error.status === 403);

const findRoute = (routes: ReadonlyArray<WorkerRoute>, hostname: string) =>
  routes.find(({ pattern }) => pattern === routePattern(hostname));

function listRoutes(env: RouteEnv): Promise<ReadonlyArray<WorkerRoute>> {
  return platformCloudflareApi(env.CF_API_TOKEN).request<ReadonlyArray<WorkerRoute>>(
    'GET',
    apiPath`/zones/${env.CF_ZONE_ID}/workers/routes`,
  );
}

/**
 * Whether the domain still needs a Workers route. A dedicated zone sends everything to the router,
 * and Void Cloud and an installation without a recorded zone work as they did before these routes.
 */
export function needsCustomDomainRoute(
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_APPLICATION' | 'PLATFORM_ZONE'>,
  domain: Pick<Domain, 'route'>,
): boolean {
  const zone = readPlatformZone(env);
  return !!zone && !zone.dedicated && (!domain.route || domain.route.state === 'creating');
}

/**
 * Give a verified custom domain a route to the router. The platform's `*.<domain>/*` route already
 * runs when the domain's DNS record is proxied, and this one when it is DNS only. The router
 * answers 404 until the domain is active, so an early route opens nothing.
 *
 * Every step can run again. Throws `CustomDomainRouteError` when an administrator has to act.
 */
export async function ensureCustomDomainRoute(
  env: ApiEnv['Bindings'],
  db: Db,
  domain: Domain,
): Promise<void> {
  if (!needsCustomDomainRoute(env, domain)) {
    return;
  }
  const { hostname } = domain;
  if (isPlatformAddress(env, hostname)) {
    throw new CustomDomainRouteError(
      `${hostname} is an address of the platform. Remove it from this project.`,
    );
  }
  const zoneName = readPlatformZone(env)?.name;
  try {
    // An earlier owner's route may still wait to be deleted. This domain gets its own.
    await runCustomDomainRouteCleanup(env, db, hostname);
    const routes = await listRoutes(env);
    const existing = findRoute(routes, hostname);
    if (existing && existing.script !== routerWorker(env)) {
      throw new CustomDomainRouteError(
        `Another Worker already has the route ${existing.pattern} in ${zoneName}. Ask a platform administrator to remove it.`,
      );
    }
    if (existing) {
      const ours = domain.route?.state === 'creating';
      await saveRoute(
        db,
        domain,
        ours ? { state: 'created', id: existing.id } : { state: 'external' },
      );
      return;
    }
    if (!(await updateDomainRoute(db, domain.id, { state: 'creating' }))) {
      return;
    }
    const created = await createRoute(env, hostname).catch(async (error: unknown) => {
      if (!(error instanceof CloudflareApiError) || error.status >= 500) {
        throw error;
      }
      // Another check of the same domain may have added it just now.
      const added = findRoute(await listRoutes(env), hostname);
      if (added?.script === routerWorker(env)) {
        return added;
      }
      // Cloudflare refused, so a route found there later is not ours.
      await updateDomainRoute(db, domain.id, null);
      if (routes.length >= ROUTES_PER_ZONE) {
        throw new CustomDomainRouteError(
          `${zoneName} has no room for another custom domain: Cloudflare allows ${ROUTES_PER_ZONE.toLocaleString('en-US')} Workers routes in a zone. Ask a platform administrator to free one.`,
          { cause: error },
        );
      }
      throw error;
    });
    await saveRoute(db, domain, { state: 'created', id: created.id });
  } catch (error) {
    if (isDenied(error)) {
      throw new CustomDomainRouteError(
        `The platform can't add the domain's Workers route. Ask a platform administrator to give its runtime token Zone → Workers Routes → Edit on ${zoneName}.`,
        { cause: error },
      );
    }
    throw error;
  }
}

function createRoute(env: RouteEnv, hostname: string): Promise<WorkerRoute> {
  return platformCloudflareApi(env.CF_API_TOKEN).request<WorkerRoute>(
    'POST',
    apiPath`/zones/${env.CF_ZONE_ID}/workers/routes`,
    { json: { pattern: routePattern(hostname), script: routerWorker(env) } },
  );
}

/** Saves the route, or has it deleted when the domain was removed while Cloudflare added it. */
async function saveRoute(db: Db, domain: Domain, route: CustomDomainRoute): Promise<void> {
  if (!(await updateDomainRoute(db, domain.id, route))) {
    await enqueueProjectCleanupJobs(db, customDomainRouteCleanupJob({ ...domain, route }));
  }
}

/** Add routes for active domains that have none, such as those added before a rollback was undone. */
export async function addMissingCustomDomainRoutes(env: ApiEnv['Bindings'], db: Db): Promise<void> {
  if (!needsCustomDomainRoute(env, { route: null })) {
    return;
  }
  for (const domain of await getActiveDomainsWithoutRoute(db, MISSING_ROUTES_PER_RUN)) {
    await ensureCustomDomainRoute(env, db, domain).catch((error: unknown) =>
      console.error(`[scheduled] could not add the route of ${domain.hostname}:`, error),
    );
  }
}

/**
 * Delete the route Void added for a hostname, and nothing else: a route that someone pointed at
 * another Worker, or gave another pattern, stays.
 */
export async function deleteCustomDomainRoute(
  env: RouteEnv,
  hostname: string,
  routeId: string | undefined,
): Promise<void> {
  const route = (await listRoutes(env)).find(
    ({ id, pattern, script }) =>
      (routeId === undefined || id === routeId) &&
      pattern === routePattern(hostname) &&
      script === routerWorker(env),
  );
  if (!route) {
    return;
  }
  try {
    await platformCloudflareApi(env.CF_API_TOKEN).request(
      'DELETE',
      apiPath`/zones/${env.CF_ZONE_ID}/workers/routes/${route.id}`,
    );
  } catch (error) {
    if (!(error instanceof CloudflareApiError && error.status === 404)) {
      throw error;
    }
  }
}

/** Run the hostname's waiting cleanup now. When it fails, the scheduled cleanup tries again. */
export async function runCustomDomainRouteCleanup(
  env: RouteEnv,
  db: Db,
  hostname: string,
): Promise<void> {
  const job = eq(projectCleanupJobs.target, customDomainRouteTarget(hostname));
  const [waiting] = await db.select().from(projectCleanupJobs).where(job);
  if (waiting) {
    await deleteCustomDomainRoute(env, hostname, waiting.payload.routeId);
    await db.delete(projectCleanupJobs).where(job);
  }
}
