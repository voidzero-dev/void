import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { sql } from 'drizzle-orm';
import { DEFAULT_RATE_LIMIT_SECONDS } from '../cloudflare-read-budget-store.ts';
import { PlatformBusyError } from '../cloudflare-read-budget.ts';
import {
  deleteDomain,
  getActiveDomains,
  getDomain,
  getPendingDomains,
  getProject,
  getUsersByIds,
} from '../db.ts';
import type { Db } from '../db.ts';
import { databaseTimestampMs } from '../deploy/recovery.ts';
import type { ApiEnv } from '../env.ts';
import { parseRetryAfter } from '../retry-after.ts';
import { domainRouteKey } from '../routing.ts';
import { isAdminSuspended } from '../suspension.ts';
import type { Domain } from '../types.ts';
import { ZeroTrustCloudflareError } from '../zero-trust/cloudflare.ts';
import { lockZeroTrustConfiguration } from '../zero-trust/lock.ts';
import { reconcileProjectZeroTrustDomains } from '../zero-trust/project.ts';
import { markProjectCustomDomainsChanged } from '../zero-trust/state.ts';
import { tryActivateDomain } from './activate-domain.ts';
import { deleteCustomHostname, getCustomHostname } from './cloudflare-api.ts';
import type { CfFetchOptions } from './cloudflare-api.ts';
import {
  CustomDomainRouteError,
  customDomainRoutePattern,
  queueCustomDomainRouteDeletion,
  syncCustomDomainRoute,
  usesCustomDomainRoutes,
} from './custom-domain-routes.ts';
import { RouterRoutes } from './router-routes.ts';

/** A pending domain that isn't verified after this time is deleted. */
const PENDING_DOMAIN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Requests to Cloudflare that one run makes. The platform's token allows 1,200 in 5 minutes. In
 * that time one hourly run and three fast runs can start, so together they use half of it. The
 * reads of users take up to 300, and the rest is for deploys.
 */
const REQUESTS_PER_RUN = { hourly: 300, fast: 100 } as const;

/** Failures in a row after which a run ends, because Cloudflare itself has a problem. */
const FAILURES_IN_A_ROW = 3;

type MaintenanceTier = keyof typeof REQUESTS_PER_RUN;

/** The domain that a run tried last. The next run of the same tier starts after it. */
const lastDomainKey = (tier: MaintenanceTier) =>
  `__void/platform/custom-domain-maintenance/v1/${tier}`;

/** Ends a run at its number of requests or at the first 429, whichever request gets it. */
class MaintenanceRequests {
  #left: number;
  #rateLimit: PlatformBusyError | undefined;
  readonly options: CfFetchOptions;

  constructor(limit: number) {
    this.#left = limit;
    this.options = {
      beforeCall: async () => {
        if (this.#rateLimit) {
          throw this.#rateLimit;
        }
        if (this.#left === 0) {
          throw new PlatformBusyError(DEFAULT_RATE_LIMIT_SECONDS);
        }
        this.#left -= 1;
      },
      checkResponse: async (response) => {
        if (response.status !== 429) {
          return response;
        }
        this.#rateLimit = new PlatformBusyError(
          parseRetryAfter(response.headers.get('Retry-After'), DEFAULT_RATE_LIMIT_SECONDS),
        );
        await response.body?.cancel();
        throw this.#rateLimit;
      },
    };
  }

  get rateLimited(): boolean {
    return this.#rateLimit !== undefined;
  }

  get ended(): boolean {
    return this.rateLimited || this.#left === 0;
  }
}

/** Whether a failure says nothing about the next domain, so that the run goes on. */
const concernsOneDomain = (error: unknown): boolean =>
  error instanceof CustomDomainRouteError ||
  ((error instanceof CloudflareApiError || error instanceof ZeroTrustCloudflareError) &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429);

/**
 * Do the scheduled work on custom domains in one pass. Each domain gets one turn, which does all
 * that it needs:
 *
 * - A pending domain becomes active when Cloudflare verified it, and is deleted when that didn't
 *   happen in 7 days.
 * - An active domain gets its Workers route again when the route is missing: it became active on
 *   an older version, or someone deleted the route in Cloudflare.
 *
 * The fast tier passes the domains that were added recently, and does only the first part.
 *
 * All requests to Cloudflare count toward one limit. The run ends at the limit, at the first rate
 * limit, or after three failures in a row that no single domain causes. The next run starts with
 * the domain after the last one tried, so domains that always fail can't take the turn of others.
 *
 * Requests to Cloudflare Access aren't counted. They use the platform's Access token, which has a
 * rate limit of its own.
 */
export async function maintainCustomDomains(
  env: ApiEnv['Bindings'],
  db: Db,
  options: Readonly<{ nowMs: number; recent?: ReadonlyArray<Pick<Domain, 'id'>> }>,
): Promise<void> {
  const tier = options.recent ? 'fast' : 'hourly';
  const requests = new MaintenanceRequests(REQUESTS_PER_RUN[tier]);
  const routes = new RouterRoutes(env, env.CF_ZONE_ID, requests.options);
  const pending = options.recent ?? (await getPendingDomains(db));
  const withoutRoute = options.recent ? [] : await activeDomainsWithoutRoute(env, db, routes);
  const ids = [...pending, ...withoutRoute].map(({ id }) => id);
  ids.sort();
  if (ids.length === 0) {
    return;
  }

  const savedId = await env.ROUTING.get(lastDomainKey(tier));
  let lastId = savedId;
  const next = ids.findIndex((id) => id > (savedId ?? ''));
  const turns = next === -1 ? ids : [...ids.slice(next), ...ids.slice(0, next)];
  let done = 0;
  let failures = 0;
  let activated = 0;
  for (const id of turns) {
    if (requests.ended || failures === FAILURES_IN_A_ROW) {
      break;
    }
    try {
      activated += (await maintainDomain(env, db, id, { ...options, tier, requests, routes }))
        ? 1
        : 0;
      failures = 0;
    } catch (error) {
      if (error instanceof PlatformBusyError && !requests.rateLimited) {
        // The limit ended the run in the middle of this domain, so the next run starts with it.
        break;
      }
      failures = concernsOneDomain(error) ? 0 : failures + 1;
      console.error(`[scheduled] custom domain maintenance failed for domain ${id}:`, error);
    }
    lastId = id;
    done += 1;
  }

  if (activated > 0) {
    console.log(`[scheduled] auto-activated ${activated}/${pending.length} pending domain(s)`);
  }
  if (done < turns.length) {
    console.warn(
      `[scheduled] ${tier} custom domain maintenance ended early; the next run continues with the other ${turns.length - done} domain(s)`,
    );
    if (lastId !== null && lastId !== savedId) {
      await env.ROUTING.put(lastDomainKey(tier), lastId);
    }
  } else if (savedId !== null) {
    await env.ROUTING.delete(lastDomainKey(tier));
  }
}

/**
 * The active domains whose pattern has no route in the zone. A pattern that goes to another Worker
 * has one, and only an administrator can change it. `void domain status` shows the reason.
 */
async function activeDomainsWithoutRoute(
  env: ApiEnv['Bindings'],
  db: Db,
  routes: RouterRoutes,
): Promise<ReadonlyArray<Pick<Domain, 'id'>>> {
  if (!usesCustomDomainRoutes(env)) {
    return [];
  }
  const active = await getActiveDomains(db);
  if (active.length === 0) {
    return [];
  }
  try {
    const existing = await routes.list();
    return active.filter(({ hostname }) => !existing.has(customDomainRoutePattern(hostname)));
  } catch (error) {
    // Pending domains can still make progress without the list.
    console.error("[scheduled] couldn't list the Workers routes of the zone:", error);
    return [];
  }
}

/** One domain's turn. Returns whether the domain became active. */
async function maintainDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  id: string,
  {
    nowMs,
    tier,
    requests,
    routes,
  }: Readonly<{
    nowMs: number;
    tier: MaintenanceTier;
    requests: MaintenanceRequests;
    routes: RouterRoutes;
  }>,
): Promise<boolean> {
  const domain = await getDomain(db, id);
  if (!domain) {
    return false;
  }
  if (domain.status === 'active') {
    if (tier === 'hourly') {
      await syncCustomDomainRoute(env, db, routes, domain.hostname);
    }
    return false;
  }

  const project = await getProject(db, domain.project_id);
  if (!project) {
    return false;
  }
  // `void domain status` returns 403 when an administrator suspended the owner, so this doesn't
  // activate the domain either. An owner that is suspended for their usage keeps access.
  const [owner] = await getUsersByIds(db, [project.user_id]);
  const suspended = owner !== undefined && isAdminSuspended(owner.suspended_reason);
  const createdMs = databaseTimestampMs(domain.created_at) ?? nowMs;
  const expired = createdMs < nowMs - PENDING_DOMAIN_MAX_AGE_MS;
  if (suspended && !expired) {
    return false;
  }

  const cf = await getCustomHostname(
    env.CF_ZONE_ID,
    env.CF_API_TOKEN,
    domain.cf_hostname_id,
    requests.options,
  ).catch((error: unknown) => {
    // Cloudflare deletes a custom hostname itself when it isn't verified after some days.
    if (expired && error instanceof CloudflareApiError && error.status === 404) {
      return null;
    }
    throw error;
  });
  // A custom hostname that Cloudflare verified is never deleted here, however old it is.
  if (expired && cf?.status !== 'active') {
    await deleteExpiredDomain(env, db, domain, cf === null ? undefined : requests.options);
    return false;
  }
  if (suspended || cf === null) {
    return false;
  }
  // Only the hourly tier starts the certificate validation again: the fast tier would send too
  // many of these requests, and Cloudflare itself tries often during the first minutes.
  const { activated, routeProblem } = await tryActivateDomain(env, db, domain, project, {
    cf,
    retriggerDcv: tier === 'hourly',
    requests: requests.options,
    routes,
  });
  if (routeProblem) {
    console.warn(
      `[scheduled] ${domain.hostname} ${activated ? 'has no route' : 'stays pending'}: ${routeProblem}`,
    );
  }
  return activated;
}

/**
 * Delete a pending domain that was never verified, and its custom hostname, which ends the open
 * certificate order. `requests` is missing when Cloudflare has no custom hostname any more.
 */
async function deleteExpiredDomain(
  env: ApiEnv['Bindings'],
  db: Db,
  domain: Domain,
  requests: CfFetchOptions | undefined,
): Promise<void> {
  const deleted = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${domain.project_id} FOR UPDATE`);
    // Like domain removal: refuse during uninstall before any cleanup, and
    // record the change for Zero Trust retry with the deletion, because the
    // project's custom domain application may already list this hostname.
    await lockZeroTrustConfiguration(tx, 'shared');
    if ((await getDomain(tx, domain.id))?.status !== 'pending') {
      return false;
    }
    // Keep the row visible until provider and routing cleanup finish so a
    // concurrent add cannot publish a replacement that this run then removes.
    if (requests) {
      await deleteExpiredCustomHostname(env, domain, requests);
    }
    await env.ROUTING.delete(domainRouteKey(domain.hostname)).catch(() => {});
    await markProjectCustomDomainsChanged(tx, domain.project_id);
    await deleteDomain(tx, domain.id);
    await queueCustomDomainRouteDeletion(env, tx, domain);
    return true;
  });
  if (!deleted) {
    return;
  }
  console.log(`[scheduled] deleted ${domain.hostname}, which was never verified`);
  await reconcileProjectZeroTrustDomains(env, db, domain.project_id).catch((error: unknown) =>
    console.error(
      `[scheduled] failed to reconcile Zero Trust after deleting ${domain.hostname}:`,
      error,
    ),
  );
}

/** Tries twice. After a rate limit it throws, so the domain stays and a later run deletes both. */
async function deleteExpiredCustomHostname(
  env: ApiEnv['Bindings'],
  domain: Domain,
  requests: CfFetchOptions,
): Promise<void> {
  for (const lastAttempt of [false, true]) {
    try {
      await deleteCustomHostname(env.CF_ZONE_ID, env.CF_API_TOKEN, domain.cf_hostname_id, requests);
      return;
    } catch (error) {
      if (error instanceof PlatformBusyError) {
        throw error;
      }
      if (error instanceof CloudflareApiError && error.status === 404) {
        return;
      }
      if (lastAttempt) {
        console.error(
          `[scheduled] failed to delete stale CF hostname for ${domain.hostname} after retry — CF hostname ${domain.cf_hostname_id} is ORPHANED:`,
          error,
        );
      }
    }
  }
}
