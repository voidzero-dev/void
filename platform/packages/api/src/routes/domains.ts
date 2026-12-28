import { sql as drizzleSql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import {
  capabilityMiddleware,
  capabilityUnavailable,
  getPlatformCapabilities,
} from '../capabilities.ts';
import { PlatformBusyError, busyResponse, readBudgetFor } from '../cloudflare-read-budget.ts';
import { SITE_DOMAIN } from '../constants.ts';
import { CUSTOM_HOSTNAME_SHAPE, pendingDomainChallenge } from '../custom-domain-verification.ts';
import type { DomainChallenge } from '../custom-domain-verification.ts';
import {
  createDomain,
  getDomainsByProjectId,
  getDomain,
  getDomainByHostname,
  getDomainByHostnameOrCfHostnameId,
  deleteDomain,
  getProject,
  mayServeSubdomains,
  routedDeploymentManifest,
  shownDomain,
} from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { projectAccess } from '../middleware/project-access.ts';
import { isPlatformAddress, platformAddressMessage } from '../platform-addresses.ts';
import { getProjectDomainAbove, lockHostnames } from '../project-domain.ts';
import { tryActivateDomain } from '../provisioning/activate-domain.ts';
import {
  CloudflareApiError,
  createCustomHostname,
  deleteCustomHostname,
  getCustomHostnameByHostname,
} from '../provisioning/cloudflare-api.ts';
import type { CustomHostnameInfo } from '../provisioning/cloudflare-api.ts';
import {
  queueCustomDomainRouteDeletion,
  syncCustomDomainRoute,
} from '../provisioning/custom-domain-routes.ts';
import { RouterRoutes } from '../provisioning/router-routes.ts';
import { PublicDnsError } from '../public-dns.ts';
import { domainRouteKey } from '../routing.ts';
import type { DomainVerificationData } from '../schema.ts';
import { ZeroTrustUnavailableError } from '../zero-trust/errors.ts';
import { lockZeroTrustConfiguration } from '../zero-trust/lock.ts';
import { reconcileProjectZeroTrustDomains } from '../zero-trust/project.ts';
import {
  getProjectZeroTrustState,
  markProjectCustomDomainsChanged,
  projectCustomDomainLimit,
} from '../zero-trust/state.ts';
import { projectDeleting, requireProjectRouteCapability } from './project-access.ts';

const ORPHAN_ADOPTION_MIN_AGE_MS = 60_000;
// Whitelist of CF status codes the create-hostname route surfaces to the
// caller. See the catch block on `createCustomHostname` for the full
// rationale on why 401/403/404 are NOT in this set.
const CF_PASSTHROUGH_STATUSES = new Set<number>([400, 409, 422, 429]);

function isAdoptablePostCreateOrphan(cfHostname: CustomHostnameInfo): boolean {
  if (cfHostname.status !== 'pending') {
    return false;
  }

  if (!cfHostname.ownership_verification && !cfHostname.ownership_verification_http) {
    return false;
  }

  if (!cfHostname.created_at) {
    return false;
  }

  const createdAtMs = Date.parse(cfHostname.created_at);
  return Number.isFinite(createdAtMs) && Date.now() - createdAtMs >= ORPHAN_ADOPTION_MIN_AGE_MS;
}

function hostnameInUse(context: Context) {
  return apiError(
    context,
    409,
    'hostname_in_use',
    'This hostname is already in use. Choose another hostname or remove it from the project that uses it.',
  );
}

function domainLimitReached(
  context: Context,
  { limit, uses, projectDomain }: ProtectedDomainLimit,
) {
  const allowed = projectDomain
    ? `can have at most ${limit} domains, including the separate one`
    : `support at most ${limit} custom domains`;
  return apiError(
    context,
    409,
    'domain_limit_reached',
    `Protected projects${uses.length > 0 ? ` with ${uses.join(' and ')}` : ''} ${allowed}.`,
  );
}

/** A project domain has no custom hostname to read or delete. */
function projectDomainManaged(context: Context, hostname: string, ask: string) {
  return apiError(
    context,
    409,
    'domain_managed_by_platform',
    `A platform administrator manages ${hostname}. ${ask}`,
  );
}

function domainNotFound(context: Context) {
  return apiError(
    context,
    404,
    'domain_not_found',
    'This domain could not be found in this project.',
  );
}

/** A Cloudflare custom hostname refusal the caller can act on; its text becomes the message. */
function customHostnameRejected(
  context: Context,
  status: 400 | 409 | 422 | 429,
  error: CloudflareApiError,
) {
  return apiError(context, status, 'custom_hostname_create_failed', error.message);
}

/** `uses` says what else takes room in the project's Access application. */
type ProtectedDomainLimit = Readonly<{
  limit: number;
  uses: ReadonlyArray<string>;
  projectDomain: boolean;
}>;

/** The custom domain limit of a protected project that has reached it, or null. */
async function reachedProtectedDomainLimit(
  db: Db,
  projectId: string,
): Promise<ProtectedDomainLimit | null> {
  const zeroTrust = await getProjectZeroTrustState(db, projectId);
  if (!zeroTrust?.desired_protected) {
    return null;
  }
  const project = await getProject(db, projectId);
  const domains = await getDomainsByProjectId(db, projectId);
  const protectedSubdomains = !!project && (await mayServeSubdomains(db, project));
  const projectDomain = domains.some((domain) => domain.zone_setup);
  const limit = projectCustomDomainLimit({ protectedSubdomains, projectDomain });
  return domains.length >= limit
    ? {
        limit,
        projectDomain,
        uses: [
          ...(protectedSubdomains ? ['routing.subdomains'] : []),
          ...(projectDomain ? ['a separate domain'] : []),
        ],
      }
    : null;
}

const app = new Hono<ApiEnv>()
  // List domains for a project. A project domain works without custom domains on the platform.
  .get('/:id/domains', projectAccess('read'), async (context) => {
    const { project } = context.get('projectAccess');
    const db = context.get('db');
    const domains = await getDomainsByProjectId(db, project.id);
    if (!domains.some((domain) => domain.zone_setup)) {
      return getPlatformCapabilities(context.env).customDomains
        ? context.json(domains.map(shownDomain))
        : capabilityUnavailable(context, 'customDomains');
    }
    const subdomains = (await routedDeploymentManifest(db, project))?.subdomains === true;
    return context.json(
      domains.map((domain) =>
        domain.zone_setup ? { ...shownDomain(domain), subdomains } : shownDomain(domain),
      ),
    );
  })

  .use('/:id/domains/*', capabilityMiddleware('customDomains'))

  .post('/:id/domains', projectAccess('settings'), async (context) => {
    const projectId = context.get('projectAccess').project.id;
    const { hostname } = await context.req.json<{ hostname: string }>();

    if (!hostname || typeof hostname !== 'string') {
      return apiError(context, 400, 'invalid_hostname', 'A hostname is required.');
    }

    if (!CUSTOM_HOSTNAME_SHAPE.test(hostname)) {
      return apiError(
        context,
        400,
        'invalid_hostname',
        'Enter a valid hostname, such as app.example.com.',
      );
    }

    if (isPlatformAddress(context.env, hostname)) {
      return apiError(
        context,
        400,
        'invalid_hostname',
        platformAddressMessage(context.env, hostname),
      );
    }

    const existing =
      (await getDomainByHostname(context.get('db'), hostname)) ??
      (await getProjectDomainAbove(context.get('db'), hostname));
    if (existing) {
      return hostnameInUse(context);
    }
    const domainLimit = await reachedProtectedDomainLimit(context.get('db'), projectId);
    if (domainLimit !== null) {
      return domainLimitReached(context, domainLimit);
    }

    // In a verified zone, ownership is proven before Cloudflare sees the hostname.
    let challenge: DomainChallenge | null;
    try {
      challenge = await pendingDomainChallenge(context.get('db'), projectId, hostname);
    } catch (error) {
      if (error instanceof PublicDnsError) {
        return apiError(
          context,
          503,
          'dns_lookup_failed',
          `Could not look up the TXT record for ${hostname}. Try again.`,
        );
      }
      throw error;
    }
    if (challenge) {
      return apiError(
        context,
        409,
        'domain_verification_required',
        `${hostname} is in a zone that needs proof of ownership. Add a TXT record named ${challenge.name} with the value ${challenge.value}, then run \`void domain add ${hostname}\` again. A platform administrator can also approve it.`,
        { verification: challenge },
      );
    }

    // Create custom hostname via CF API. CF's 4xx responses are not all
    // semantically equivalent and only a subset can be safely surfaced to
    // the caller:
    //
    //   400 — hostname validation (reserved TLDs, malformed names): caller-fixable
    //   409 — hostname already registered to another account: caller-fixable
    //   422 — other validation: caller-fixable
    //   429 — CF rate limit: transient; caller should back off (retry-after)
    //
    // 401 and 403 BOTH commonly indicate our `CF_API_TOKEN` is broken or
    // under-scoped — a server-config fault the caller can't act on, and
    // whose CF message ("Authentication error", "permission denied", etc.)
    // would leak internal state if surfaced. 403 is also returned for some
    // caller-fixable cases (SaaS zone-apex collision), but the HTTP status
    // alone can't disambiguate and this route does not map CF error codes,
    // so 403 is treated like 401 and re-thrown → onError → generic 500.
    //
    // Same for 404 (could be zone-not-found = misconfig) and any other
    // status not in the whitelist. CF 5xx (upstream degraded) also re-throws.
    //
    // The duplicate-hostname case can be a CF object left behind after an
    // earlier post-create DB failure. Only adopt still-pending CF objects with
    // an outstanding ownership challenge; a previously verified/active hostname
    // must not become claimable by another project without fresh ownership.
    // Cloudflare creation is a reversible first phase. The durable second
    // phase below takes the project lock and rechecks access before inserting
    // the row. If a membership change or teardown wins that lock, hand the CF
    // object back before returning the rejection; if this request wins, the
    // domain commits before the membership write can proceed.
    let cfHostname: CustomHostnameInfo;
    let createdCfHostname: CustomHostnameInfo | undefined;
    try {
      cfHostname = await createCustomHostname(
        context.env.CF_ZONE_ID,
        context.env.CF_API_TOKEN,
        hostname,
      );
      createdCfHostname = cfHostname;
    } catch (err) {
      if (err instanceof CloudflareApiError && err.status === 409) {
        const existingAfterConflict = await getDomainByHostname(context.get('db'), hostname);
        if (existingAfterConflict) {
          return hostnameInUse(context);
        }

        let orphanedHostname: CustomHostnameInfo | null;
        try {
          orphanedHostname = await getCustomHostnameByHostname(
            context.env.CF_ZONE_ID,
            context.env.CF_API_TOKEN,
            hostname,
          );
        } catch (lookupErr) {
          if (lookupErr instanceof CloudflareApiError && lookupErr.status === 429) {
            return customHostnameRejected(context, 429, lookupErr);
          }
          return customHostnameRejected(context, 409, err);
        }

        if (orphanedHostname && isAdoptablePostCreateOrphan(orphanedHostname)) {
          cfHostname = orphanedHostname;
        } else {
          return customHostnameRejected(context, 409, err);
        }
      } else if (err instanceof CloudflareApiError && CF_PASSTHROUGH_STATUSES.has(err.status)) {
        return customHostnameRejected(context, err.status as 400 | 409 | 422 | 429, err);
      } else {
        throw err;
      }
    }

    const rollbackCreatedHostname = async (): Promise<void> => {
      if (!createdCfHostname) {
        return;
      }
      const persistedDomain = await getDomainByHostnameOrCfHostnameId(
        context.get('db'),
        hostname,
        createdCfHostname.id,
      );
      if (!persistedDomain) {
        await deleteCustomHostname(
          context.env.CF_ZONE_ID,
          context.env.CF_API_TOKEN,
          createdCfHostname.id,
        ).catch((deleteErr: unknown) => {
          console.error(
            `Failed to delete orphaned custom hostname ${createdCfHostname?.id} after DB transaction failure:`,
            deleteErr,
          );
        });
      }
    };

    try {
      const lockedResult = await context.get('db').transaction(async (tx) => {
        await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const lockedAccess = await requireProjectRouteCapability(
          context,
          projectId,
          'settings',
          tx,
        );
        if (lockedAccess instanceof Response) {
          return lockedAccess;
        }
        if (lockedAccess.project.status === 'deleting') {
          return projectDeleting(context, 410);
        }

        // Recheck after waiting for the project lock. A prior request for this
        // project may have committed while this request was queued.
        await lockHostnames(tx);
        const lockedExisting =
          (await getDomainByHostname(tx, hostname)) ?? (await getProjectDomainAbove(tx, hostname));
        if (lockedExisting) {
          return hostnameInUse(context);
        }
        const domainLimit = await reachedProtectedDomainLimit(tx, projectId);
        if (domainLimit !== null) {
          return domainLimitReached(context, domainLimit);
        }

        // Under HTTP-DCV the certificate is validated at CF's edge once the
        // hostname proxies through it, so CF never emits
        // `ssl.validation_records`. Persist the ownership challenge returned
        // synchronously with the create response.
        const verificationData: DomainVerificationData = {
          ownership_verification: cfHostname.ownership_verification,
          ssl_validation_records: cfHostname.ssl.validation_records,
        };
        const domain = await createDomain(tx, projectId, hostname, cfHostname.id, verificationData);

        return context.json({
          ...domain,
          cname_target: `cname.${context.env.SITE_DOMAIN ?? SITE_DOMAIN}`,
          ownership_verification: cfHostname.ownership_verification,
          ssl_validation_records: cfHostname.ssl.validation_records ?? [],
        });
      });
      if (!lockedResult.ok) {
        await rollbackCreatedHostname();
      }
      return lockedResult;
    } catch (err) {
      // A CF create can succeed even when the DB transaction later fails to
      // insert or commit. Hand back only the object this request created; an
      // adopted pre-existing hostname belongs to the recovery path and must
      // not be deleted. The read-back also protects a concurrent winning
      // request that durably persisted this exact object.
      await rollbackCreatedHostname();
      throw err;
    }
  })

  // Get domain status (polls CF API for live status)
  .get('/:id/domains/:domainId', projectAccess('read'), async (context) => {
    const { project } = context.get('projectAccess');
    const domain = await getDomain(context.get('db'), context.req.param('domainId'));
    if (!domain || domain.project_id !== project.id) {
      return domainNotFound(context);
    }

    if (domain.zone_setup) {
      return projectDomainManaged(
        context,
        domain.hostname,
        'Ask them about its DNS and certificate.',
      );
    }
    // The live read takes one unit from the shared Cloudflare read budget, and
    // its raw response goes to the budget first, so a 429 with any body is
    // recorded. The reconcile cron still activates domains while this answers busy.
    const budget = readBudgetFor(context);
    let activation: Awaited<ReturnType<typeof tryActivateDomain>>;
    try {
      await budget.spend(1);
      activation = await tryActivateDomain(context.env, context.get('db'), domain, project, {
        checkResponse: (response) => budget.checkResponse(response),
        routes: new RouterRoutes(context.env, context.env.CF_ZONE_ID, () => budget.spend(1)),
      });
    } catch (error) {
      if (error instanceof PlatformBusyError) {
        return busyResponse(context, error.retryAfterSeconds);
      }
      if (error instanceof CloudflareApiError && error.status === 429) {
        const limited = await budget.rateLimited();
        return busyResponse(context, limited.retryAfterSeconds);
      }
      throw error;
    }
    const { cf, activated, awaitingDeployment, routeProblem } = activation;
    const certificateErrors = cf.ssl.status === 'active' ? [] : (cf.ssl.validation_errors ?? []);

    return context.json({
      ...domain,
      status: activated || domain.status === 'active' ? 'active' : domain.status,
      cname_target: `cname.${context.env.SITE_DOMAIN ?? SITE_DOMAIN}`,
      ssl_status: cf.ssl.status,
      cf_status: cf.status,
      awaiting_deployment: awaitingDeployment,
      ...(routeProblem === undefined ? {} : { route_problem: routeProblem }),
      verification_errors: cf.verification_errors,
      // Apart from the errors above, because a live domain can have them while its certificate renews.
      ...(certificateErrors.length > 0
        ? { certificate_errors: certificateErrors.map(({ message }) => message) }
        : {}),
      ownership_verification: cf.ownership_verification,
      ssl_validation_records: cf.ssl.validation_records ?? [],
    });
  })

  .delete('/:id/domains/:domainId', projectAccess('settings'), async (context) => {
    const projectId = context.get('projectAccess').project.id;
    const domain = await getDomain(context.get('db'), context.req.param('domainId'));
    if (!domain || domain.project_id !== projectId) {
      return domainNotFound(context);
    }

    if (domain.zone_setup) {
      return projectDomainManaged(
        context,
        domain.hostname,
        `Ask them to run: void platform domain remove ${domain.hostname}`,
      );
    }
    const warnings: Array<string> = [];

    // CF cleanup is best-effort. KV + DB deletion serialize with deploy,
    // rollback, activation, and failed-cutover compensation through the
    // project row so none can resurrect this hostname from a stale snapshot.
    // The shared Zero Trust lock comes before any cleanup: when it refuses
    // during uninstall, nothing outside the database has been removed yet.
    const lockedResponse = await context.get('db').transaction(async (tx) => {
      await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
      try {
        await lockZeroTrustConfiguration(tx, 'shared');
      } catch (error) {
        if (error instanceof ZeroTrustUnavailableError) {
          return apiError(context, error.status, 'zero_trust_unavailable', error.message);
        }
        throw error;
      }
      const lockedAccess = await requireProjectRouteCapability(context, projectId, 'settings', tx);
      if (lockedAccess instanceof Response) {
        return lockedAccess;
      }
      await deleteCustomHostname(
        context.env.CF_ZONE_ID,
        context.env.CF_API_TOKEN,
        domain.cf_hostname_id,
      ).catch((err: unknown) => {
        if (err instanceof CloudflareApiError && err.status === 404) {
          return;
        }
        // Cloudflare's message can be about the platform's token, which the project can't change.
        console.warn(`[domains] could not delete the custom hostname ${domain.hostname}:`, err);
        warnings.push(
          `The domain was deleted, but Cloudflare still has the custom hostname ${domain.hostname}. A platform administrator can delete it in Cloudflare.`,
        );
      });
      await context.env.ROUTING.delete(domainRouteKey(domain.hostname)).catch((err: unknown) => {
        warnings.push(
          `Failed to delete routing entry: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      // The project's custom domain application still lists this hostname.
      // Record that with the deletion, so the hostname is never freed while
      // no retry would remove it from that application.
      await markProjectCustomDomainsChanged(tx, projectId);
      await deleteDomain(tx, domain.id);
      await queueCustomDomainRouteDeletion(context.env, tx, domain);
      return null;
    });
    if (lockedResponse) {
      return lockedResponse;
    }

    await syncCustomDomainRoute(
      context.env,
      context.get('db'),
      new RouterRoutes(context.env, context.env.CF_ZONE_ID),
      domain.hostname,
    ).catch((err: unknown) => {
      console.warn(`[domains] could not delete the Workers route of ${domain.hostname}:`, err);
      warnings.push(
        'The domain was deleted, but not its Workers route. The platform tries again within an hour.',
      );
    });
    await reconcileProjectZeroTrustDomains(context.env, context.get('db'), projectId).catch(
      (err: unknown) => {
        warnings.push(
          `Failed to reconcile Zero Trust custom-domain protection: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );

    return context.json({ ok: true, ...(warnings.length > 0 && { warnings }) });
  });

export default app;
