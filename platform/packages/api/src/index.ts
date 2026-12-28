import {
  createPlatformDiscoveryDocument,
  readPlatformApplication,
  resolvePlatformApplicationEnvironment,
} from '@void/platform';
import { eq, lt, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { adminFateHandler } from './admin/fate/server.ts';
import { adminAuthMiddleware } from './admin/middleware/auth.ts';
import { adminCsrfMiddleware } from './admin/middleware/csrf.ts';
import adminAuthConfig from './admin/routes/auth-config.tsx';
import adminBindings from './admin/routes/bindings.ts';
import adminBuilds from './admin/routes/builds.tsx';
import connectedApps from './admin/routes/connected-apps.ts';
import adminDeployments from './admin/routes/deployments.tsx';
import adminEmail from './admin/routes/email.tsx';
import adminFeatures from './admin/routes/features.ts';
import adminInvitations from './admin/routes/invitations.tsx';
import adminLogin from './admin/routes/login.ts';
import adminPlans from './admin/routes/plans.ts';
import adminProjects from './admin/routes/projects.tsx';
import adminSecurity, { adminProjectSecurity } from './admin/routes/security.ts';
import adminSignupControl from './admin/routes/signup-control.tsx';
import { dashboardHandler, adminSystem } from './admin/routes/system.tsx';
import adminUsers from './admin/routes/users.tsx';
import adminZeroTrust from './admin/routes/zero-trust.tsx';
import { sweepAiLogging } from './ai-logging-sweep.ts';
import { apiError, legacyCliErrors } from './api-error.ts';
import { pendingAuthenticationSetup } from './auth/bootstrap.ts';
import { readAuthSettings, readEnabledLoginConnections } from './auth/configuration.ts';
import { purgeExpiredOAuthRequests } from './auth/oauth.ts';
import { purgeExpiredProjectCredentials } from './auth/project-credentials.ts';
import { BuildManager, BuildManagerLarge } from './build-manager.ts';
import { BuildScheduler } from './build-scheduler.ts';
import {
  capabilityMiddleware,
  deployCapabilities,
  getPlatformCapabilities,
} from './capabilities.ts';
import { CronScheduler } from './cron-scheduler.ts';
import {
  createDb,
  getPendingDomainsOlderThan,
  getPendingDomains,
  getPendingDomainsNewerThan,
  deleteDomain,
  purgeExpiredOAuthNonces,
  purgeExpiredAuthCodes,
  failStaleDeployments,
  failStaleActiveContainerBuilds,
  failStaleActiveGithubActionsBuilds,
  hasQueuedContainerBuilds,
  getProject,
  getDomain,
  getProjectsByIds,
  getUsersByIds,
} from './db.ts';
import type { Db } from './db.ts';
import {
  deploymentExecutionStatus,
  dispatchPendingDeployments,
  sweepStaleDeploymentInputs,
} from './deployment-execution.ts';
import { pruneEmailActionHistory } from './email/admission.ts';
import { emailDomainRoutes, emailOperations } from './email/connection-schema.ts';
import {
  ensureSharedEmailConnection,
  reconcilePendingEmailOperations,
  runEmailOperation,
  flushEmailCacheOutbox,
} from './email/connection-service.ts';
import { isValidEmailDomain, MAX_DOMAIN_LENGTH } from './email/domain-name.ts';
import emailIngressResolution from './email/ingress-resolution.ts';
import { repairEmailRecipientPolicyMirror } from './email/settings.ts';
import { reconcileSharedEmailRecipients } from './email/shared-recipient-service.ts';
import { isDevBypass } from './env.ts';
import type { ApiEnv } from './env.ts';
import { ErrorAlertMonitor } from './error-alert-monitor.ts';
import { armFastMaintenance, fastMaintenanceArmedAt } from './fast-maintenance.ts';
import { withFeatureSettings } from './feature-settings.ts';
import { cancelContainerBuildDos } from './github/cancel-builds.ts';
import { ManagedWorkflowControl, reapWorkflowRuns } from './managed-workflow-control.ts';
import { authMiddleware } from './middleware/auth.ts';
import { platformAccessProtection } from './middleware/platform-access.ts';
import {
  isMaintenanceReadRequest,
  isMaintenanceLoginCallback,
  isAdministratorCallback,
} from './middleware/platform-maintenance.ts';
import {
  platformWelcomePage,
  platformInvitationPage,
  platformRestrictedSignupPage,
} from './onboarding-pages.ts';
import { operatorApi } from './operator/index.ts';
import { sandboxDrainStatus } from './operator/sandbox-operations.ts';
import { initialPlanDefaultFor } from './plans.ts';
import { platformAppAccess, platformAppAccessTurnOff } from './platform-app-access.ts';
import { platformDomainActivation } from './platform-domain-activation.ts';
import { platformDomainPreflight } from './platform-domain-preflight.ts';
import { publishPlatformFeatures } from './platform-features.ts';
import { platformDisabled } from './platform-gate.ts';
import { getPlatformApiUrl, getPlatformDisplayName } from './platform-identity.ts';
import { hasInstallerProbe } from './platform-probe.ts';
import { processPlatformQueue } from './platform-queue.ts';
import { tryActivateDomain } from './provisioning/activate-domain.ts';
import { reconcileProjectCleanupJobs, reapExpiredPreviews } from './provisioning/cleanup.ts';
import {
  CloudflareApiError,
  deleteCustomHostname,
  getCustomHostname,
} from './provisioning/cloudflare-api.ts';
import {
  createMissingCustomDomainRoutes,
  queueCustomDomainRouteDeletion,
} from './provisioning/custom-domain-routes.ts';
import { reconcileEmailDestinationCleanups } from './provisioning/email-destination-cleanup.ts';
import { refreshPipelineStorageKeys } from './provisioning/pipelines.ts';
import { RouterRoutes } from './provisioning/router-routes.ts';
import { retrySandboxControllerCleanup } from './provisioning/sandbox-controller.ts';
import { reconcileProxyTokenRotations } from './proxy-token-rotation.ts';
import { oidcRoutes } from './routes/auth-oidc.ts';
import auth from './routes/auth.ts';
import deleteRoute from './routes/delete.ts';
import deploy from './routes/deploy.ts';
import domains from './routes/domains.ts';
import durableObjects from './routes/durable-objects.ts';
import emailConfirm from './routes/email-confirm.ts';
import emailRoutes from './routes/email.ts';
import { githubProjectRoutes, githubRoutes } from './routes/github.ts';
import internalAiLogging from './routes/internal-ai-logging.ts';
import internalAuthorizeProxy from './routes/internal-authorize-proxy.ts';
import internalEmailActions from './routes/internal-email-actions.ts';
import internalEmailDomainCredential from './routes/internal-email.ts';
import internalGitHubWebhook from './routes/internal-github-webhook.ts';
import internalResolveResource from './routes/internal-resolve-resource.ts';
import internalResolveWorker from './routes/internal-resolve-worker.ts';
import internalRevalidate from './routes/internal-revalidate.ts';
import me from './routes/me.ts';
import oauth, { oauthMetadata } from './routes/oauth.ts';
import platformBootstrapRoutes from './routes/platform-bootstrap.ts';
import projectAnalyticsRoutes from './routes/project-analytics.ts';
import projectSecurityRoutes from './routes/project-security.ts';
import {
  myProjectInvitationRoutes,
  projectInvitationResponseRoutes,
  projectTeamRoutes,
} from './routes/project-team.ts';
import projectTokens from './routes/project-tokens.ts';
import projectZeroTrustRoutes from './routes/project-zero-trust.ts';
import projects from './routes/projects.ts';
import revalidate from './routes/revalidate.ts';
import secrets from './routes/secrets.ts';
import securityPageRoutes from './routes/security-page.ts';
import { projectUsage, accountUsage } from './routes/usage.ts';
import { webhookRoutes } from './routes/webhooks.ts';
import { domainRouteKey } from './routing.ts';
import { SandboxConcurrencyCounter } from './sandbox-concurrency-counter.ts';
export { ProjectService, ProjectSecret } from './project-binding-broker.ts';
import { SandboxControl } from './sandbox-control.ts';
import { sweepSandboxSnapshots } from './sandbox-snapshots.ts';
import { platformAuthAttempts, platformLoginTests, platformHumanSessions } from './schema.ts';
import { SecurityScanControl } from './security/control.ts';
import { runSecurityMaintenance } from './security/maintenance.ts';
import { reconcilePendingPublicRequests } from './security/public-gate-flow.ts';
import { SecurityScanScheduler } from './security/scheduler.ts';
import { isAdminSuspended } from './suspension.ts';
import type { Domain } from './types.ts';
import { ensureUsageSigningKey, USAGE_PROTOCOL_VERSION } from './usage-auth.ts';
import { UsageCounter } from './usage-counter.ts';
import { runUsageRolloverSlice } from './usage-rollover.ts';
import { replayFailedWebhookDeliveries } from './webhook-replay.ts';
import { sweepEndedDeploymentBundles } from './worker-bundle-sweep.ts';
import { sweepOrphanWorkerModuleStores } from './worker-modules.ts';
import { resumePlatformZeroTrustOperation } from './zero-trust/installation.ts';
import { lockZeroTrustConfiguration } from './zero-trust/lock.ts';
import { reconcilePendingProjectZeroTrust } from './zero-trust/maintenance.ts';
import { reconcileProjectZeroTrustDomains } from './zero-trust/project.ts';
import { MAX_ROUTING_KEYS_PER_RUN } from './zero-trust/routing.ts';
import type { RoutingBudget } from './zero-trust/routing.ts';
import { markProjectCustomDomainsChanged } from './zero-trust/state.ts';

function sharedEmailBootstrapFailureDetail(
  domain: string | null,
  detail: string | null,
): string | null {
  // Provider errors may contain arbitrary response content. Only expose the
  // readiness reasons generated by our own route inspector to the installer.
  if (!domain || domain.length > MAX_DOMAIN_LENGTH || !isValidEmailDomain(domain)) {
    return null;
  }
  const safeReasons = [
    `MX records for ${domain} do not route mail to Cloudflare Email Routing`,
    'zone catch-all does not point to this ingress',
    `enabled explicit Cloudflare email rules conflict with ${domain}`,
    'another enabled catch-all owns this zone',
  ];
  return detail !== null && safeReasons.includes(detail) ? detail : null;
}

function isSandboxDrainMaintenanceRequest(request: Request): boolean {
  const path = new URL(request.url).pathname;
  const method = request.method;
  return (
    (path === '/operator/v1/system/sandbox-drain' && method === 'POST') ||
    (path === '/operator/v1/session' && (method === 'GET' || method === 'POST')) ||
    (path === '/operator/v1/session/logout' && method === 'POST') ||
    (path === '/auth/login' && method === 'GET') ||
    (path === '/auth/callback' && method === 'GET') ||
    (path === '/auth/exchange' && method === 'POST') ||
    (path === '/auth/cli/token' && method === 'POST')
  );
}

/** An upgrade or repair pauses traffic until it commits. */
function isPlatformMaintenance(env: ApiEnv['Bindings']): boolean {
  return env.PLATFORM_TRAFFIC_STATE === 'staging' || env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain';
}

/** 503 while traffic is paused. `reason: 'maintenance'` tells clients an upgrade or repair will reopen it. */
function platformDisabledResponse<ErrorContext extends Context<ApiEnv>>(
  context: ErrorContext,
  maintenance: boolean,
): Response {
  return maintenance
    ? apiError(
        context,
        503,
        'platform_disabled',
        'The platform is paused for an upgrade or repair. Retry when it finishes.',
        { reason: 'maintenance' },
      )
    : apiError(
        context,
        503,
        'platform_disabled',
        'The platform is disabled. A platform administrator can run `void platform enable` to turn it back on.',
      );
}

/** Installer-only routes answer callers without the probe credential as if they did not exist. */
function installerRouteNotFound(context: Context<ApiEnv>): Response {
  return apiError(context, 404, 'not_found', 'This platform endpoint does not exist.');
}

const app = new Hono<ApiEnv>()
  // Outermost, so CLIs older than 1.19.0 get the sentences they read on every error response.
  .use('*', legacyCliErrors)
  // No platform page is meant to be framed. Tenant apps can share a site with
  // the API (e.g. on workers.dev), so a framing page would get the admin cookie.
  .use('*', async (context, next) => {
    await next();
    if (
      !/^\/oauth\/preview-serve\/proj_[a-z0-9]+$/.test(context.req.path) &&
      context.res.headers.get('Content-Type')?.startsWith('text/html')
    ) {
      context.header('X-Frame-Options', 'DENY');
      context.header('Content-Security-Policy', "frame-ancestors 'none'");
    }
  })
  .use('*', async (context, next) => {
    context.env = await resolvePlatformApplicationEnvironment(context.env);
    await next();
  })
  .use('*', async (context, next) => {
    try {
      context.env = await withFeatureSettings(context.env);
    } catch (error) {
      console.error('[features] reading the settings failed:', error);
      context.header('Retry-After', '5');
      return apiError(
        context,
        503,
        'platform_unavailable',
        'The platform could not read its feature settings. Try again.',
      );
    }
    await next();
  })

  // Catch-all error handler. Without this, Hono returns a plain-text
  // `Internal Server Error` body which is opaque to the CLI and dashboard.
  // Routes still handle known cases inline (returning 400/404/etc. with
  // domain-specific messages); this is the safety net for unexpected
  // throws. The body is intentionally a generic string — leaking raw
  // `err.message` here would surface DB constraint names, library
  // internals, connection-string fragments, etc. to API clients. The
  // full error is logged for prod diagnosis.
  .onError((err, context) => {
    // Workers Logs can keep an error's stack without its message line.
    console.error('[api] unhandled error:', err.name, err.message, err);
    return apiError(
      context,
      500,
      'internal_error',
      'The platform could not complete the request. Retry it; if it still fails, contact the platform administrator.',
    );
  })

  // Lifecycle disablement lives in installation-owned KV, so it also gates
  // workers.dev without mutating a reusable Worker script name.
  .use('*', async (context, next) => {
    const installerProbe =
      hasInstallerProbe(context.req.raw, context.env) &&
      (context.req.path === '/health' ||
        context.req.path === '/.well-known/void-platform' ||
        context.req.path === '/internal/platform/sandbox-drain' ||
        context.req.path === '/__void/platform/deployment-execution' ||
        (context.req.path === '/internal/platform/email-bootstrap' &&
          context.req.method === 'POST') ||
        (context.req.path === '/internal/platform/app-access' && context.req.method === 'POST') ||
        (context.req.path === '/internal/platform/app-access/turn-off' &&
          context.req.method === 'POST') ||
        (context.req.path === '/internal/platform/domain-preflight' &&
          context.req.method === 'POST') ||
        (context.req.path === '/internal/platform/domain-activate' &&
          context.req.method === 'POST'));
    const maintenanceSandboxDrain =
      context.env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' &&
      isSandboxDrainMaintenanceRequest(context.req.raw);
    const authenticationSetup =
      context.env.PLATFORM_AUTH_SETUP_TOKEN &&
      context.req.header('X-Void-Auth-Setup') &&
      context.req.method === 'POST' &&
      context.req.path === '/internal/platform/auth-initialize';
    const maintenance = isPlatformMaintenance(context.env);
    const trafficPaused =
      maintenance ||
      !!(
        !authenticationSetup &&
        !installerProbe &&
        !maintenanceSandboxDrain &&
        (await platformDisabled(context.env))
      );
    context.set('platformTrafficPaused', trafficPaused);
    if (context.req.path === '/admin/status' || context.req.path === '/admin/status.json') {
      context.header('Cache-Control', 'private, no-store');
    }
    if (
      !authenticationSetup &&
      !installerProbe &&
      !maintenanceSandboxDrain &&
      !isMaintenanceReadRequest(context) &&
      !isMaintenanceLoginCallback(context) &&
      trafficPaused
    ) {
      if (
        context.req.method === 'GET' &&
        (context.req.path === '/admin' || context.req.path.startsWith('/admin/')) &&
        (context.req.header('Accept')?.includes('text/html') ||
          context.req.header('X-VoidPages') === 'true')
      ) {
        context.header('Cache-Control', 'private, no-store');
        return context.redirect('/admin/status', 302);
      }
      context.header('Cache-Control', 'no-store');
      context.header('Retry-After', '30');
      return platformDisabledResponse(context, maintenance);
    }
    await next();
  })

  // Drizzle middleware — creates a Db instance per request
  .use('*', async (context, next) => {
    context.set('db', createDb(context.env.HYPERDRIVE.connectionString));
    await next();
  })

  // Deploys, domains, email, deletions and operator commands all start as a
  // mutating request, and leave work for the two-minute cron to continue. A
  // request that failed on the server may have committed part of its work, so
  // only a rejected one (4xx) is known to have left nothing behind. Arming
  // never throws and the response is already final, so it runs after the
  // response is sent.
  .use('*', async (context, next) => {
    await next();
    const status = context.res.status;
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(context.req.method) &&
      (status < 400 || status >= 500)
    ) {
      const arming = armFastMaintenance(context.env);
      try {
        context.executionCtx.waitUntil(arming);
      } catch {
        // app.request() has no ExecutionContext in integration tests.
        await arming;
      }
    }
  })

  .use('*', platformAccessProtection)

  .use('*', async (context, next) => {
    if (
      context.get('platformTrafficPaused') &&
      isMaintenanceLoginCallback(context) &&
      !(
        context.env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' &&
        isSandboxDrainMaintenanceRequest(context.req.raw)
      ) &&
      !(await isAdministratorCallback(context))
    ) {
      context.header('Cache-Control', 'no-store');
      return platformDisabledResponse(context, isPlatformMaintenance(context.env));
    }
    await next();
  })

  .get('/health', async (context) => {
    try {
      // Provision the trusted queue key before an installer enables traffic.
      // Dispatch receives only this purpose-separated derivative via ROUTING;
      // tenant Workers receive neither the key nor a ROUTING binding.
      await ensureUsageSigningKey(context.env.ROUTING, context.env.JWT_SECRET);
      const installationId = context.env.PLATFORM_INSTALLATION_ID;
      if (installationId) {
        const result = await context.get('db').execute<{
          installation_id: string;
          users_table: string | null;
        }>(sql`
          SELECT
            "installation_id",
            to_regclass('"users"')::text AS "users_table"
          FROM "__void_platform_installation"
          WHERE "singleton" = true
        `);
        const claim = result.rows[0];
        if (claim?.installation_id !== installationId || claim.users_table !== 'users') {
          throw new Error('The database does not match the deployed platform installation.');
        }
      } else {
        // Void Cloud does not use the self-hosted installation claim. Still
        // exercise the configured database and a required schema relation so
        // this endpoint cannot report healthy from Worker startup alone.
        await context.get('db').execute(sql`SELECT 1 FROM "users" LIMIT 1`);
      }
      return context.json({ status: 'ok' });
    } catch (error) {
      console.error('[api] health check failed:', error);
      return context.json({ status: 'unhealthy' }, 503);
    }
  })
  .get('/.well-known/void-platform', async (context) => {
    context.header('Cache-Control', 'no-store');
    const settings = await readAuthSettings(context.get('db'));
    const setupPending = settings && !!(await pendingAuthenticationSetup(context.get('db')));
    const methods = settings
      ? (await readEnabledLoginConnections(context.get('db'))).map(({ configuration }) => ({
          id: configuration.id,
          kind: configuration.kind,
          label: configuration.label,
        }))
      : undefined;
    const capabilities = {
      ...getPlatformCapabilities(context.env),
      ...(methods
        ? {
            githubOAuth: methods.some((method) => method.kind === 'github'),
            googleOAuth: methods.some((method) => method.kind === 'google'),
          }
        : {}),
    };
    return context.json(
      createPlatformDiscoveryDocument({
        apiUrl: new URL(context.req.url).origin,
        applicationDomain: context.env.SITE_DOMAIN ?? 'void.app',
        ...(context.env.PLATFORM_APPLICATION
          ? { applicationRouting: readPlatformApplication(context.env) }
          : {}),
        authenticationProviders: methods?.map((method) => method.id) ?? [
          ...(capabilities.githubOAuth ? (['github'] as const) : []),
          ...(capabilities.googleOAuth ? (['google'] as const) : []),
        ],
        ...(methods
          ? {
              authentication: {
                methods,
                protectedByAccess: !!settings?.protection,
                ...(setupPending ? { setupPending: true } : {}),
              },
            }
          : {}),
        capabilities,
        displayName: context.env.PLATFORM_DISPLAY_NAME ?? 'Void Cloud',
        ...(context.env.DASHBOARD_URL ? { dashboardUrl: context.env.DASHBOARD_URL } : {}),
        installationId: context.env.PLATFORM_INSTALLATION_ID ?? null,
        platformVersion: context.env.PLATFORM_VERSION ?? 'hosted',
        proxyUrl:
          context.env.PROXY_URL ??
          (context.env.PLATFORM_ENV === 'staging'
            ? 'https://proxy.staging.void.cloud'
            : 'https://proxy.void.cloud'),
        usageProtocolVersion: USAGE_PROTOCOL_VERSION,
      }),
    );
  })
  .post('/internal/platform/app-access', platformAppAccess)
  .post('/internal/platform/app-access/turn-off', platformAppAccessTurnOff)
  .post('/internal/platform/domain-preflight', platformDomainPreflight)
  .post('/internal/platform/domain-activate', platformDomainActivation)
  .post('/internal/platform/email-bootstrap', async (context) => {
    if (
      !hasInstallerProbe(context.req.raw, context.env) ||
      !context.env.PLATFORM_INSTALLATION_ID ||
      !getPlatformCapabilities(context.env).email
    ) {
      return installerRouteNotFound(context);
    }
    let operationId: string | null = null;
    try {
      const db = context.get('db');
      operationId = await ensureSharedEmailConnection(db, context.env);
      if (!operationId) {
        return context.json({ version: 1, state: 'unconfigured' }, 503);
      }
      await runEmailOperation(db, context.env, operationId);
      const operation = (
        await db
          .select({
            currentStep: emailOperations.current_step,
            failureCode: emailOperations.failure_code,
            failureDetail: emailOperations.failure_detail,
            routeId: emailOperations.route_id,
            status: emailOperations.status,
          })
          .from(emailOperations)
          .where(eq(emailOperations.id, operationId))
          .limit(1)
      )[0];
      const route = operation?.routeId
        ? (
            await db
              .select({
                desiredState: emailDomainRoutes.desired_state,
                domain: emailDomainRoutes.domain,
                inboundStatus: emailDomainRoutes.inbound_status,
              })
              .from(emailDomainRoutes)
              .where(eq(emailDomainRoutes.id, operation.routeId))
              .limit(1)
          )[0]
        : null;
      if (
        operation?.status !== 'completed' ||
        route?.desiredState !== 'active' ||
        route.inboundStatus !== 'ready'
      ) {
        return context.json(
          {
            version: 1,
            state: 'incomplete',
            operationId,
            operationStatus: operation?.status ?? 'missing',
            currentStep: operation?.currentStep ?? null,
            failureCode: operation?.failureCode ?? null,
            failureDetail: sharedEmailBootstrapFailureDetail(
              route?.domain ?? null,
              operation?.failureDetail ?? null,
            ),
            domain: route?.domain ?? null,
            inboundStatus: route?.inboundStatus ?? null,
          },
          503,
        );
      }
      return context.json({ version: 1, state: 'ready', operationId });
    } catch (error) {
      console.error('[api] shared email installer bootstrap failed', error);
      return context.json(
        {
          version: 1,
          state: 'failed',
          ...(operationId ? { operationId, operationStatus: 'failed' } : {}),
        },
        503,
      );
    }
  })
  .get('/internal/platform/sandbox-drain', async (context) => {
    if (!hasInstallerProbe(context.req.raw, context.env)) {
      return installerRouteNotFound(context);
    }
    try {
      return context.json(await sandboxDrainStatus(context.get('db')));
    } catch (error) {
      console.error('[api] sandbox drain status failed', error);
      return context.json(
        {
          version: 1,
          state: 'invalid',
          complete: false,
          checkpoint: 'sandbox_drain_checkpoints',
        },
        503,
      );
    }
  })
  .get('/__void/platform/deployment-execution', async (context) => {
    if (!hasInstallerProbe(context.req.raw, context.env)) {
      return installerRouteNotFound(context);
    }
    return context.json(
      await deploymentExecutionStatus(context.get('db'), context.env.PLATFORM_INSTALLATION_ID),
    );
  })
  .get('/capabilities', (context) =>
    context.json({
      acceptsExecutionPlans: true,
      skipMigrations: true,
      // Dispatch answers `<name>.<project>.<domain>` for a deployment with `routing.subdomains`.
      subdomains: true,
      d1ReadReplication: true,
      browserRun: true,
      originalSources: true,
      // `sandbox.instanceType` can be numbers instead of a name.
      sandboxSizes: true,
      // `sandbox.images` lists images besides the default.
      sandboxImages: true,
      // Manifest v10: placement, subrequest limits, version metadata and a named Workers AI binding.
      workerSettings: true,
      // Manifest v13.
      rateLimits: true,
      // Manifest v19.
      appCallSockets: true,
      // flagship, images, artifacts and workersAi: one field per PLATFORM_FEATURES deployCapability.
      ...deployCapabilities(context.env),
      migrationProtocolVersion: 2,
      supportedClassifierVersions: [1],
    }),
  )
  .get('/', (context) => {
    context.header('Cache-Control', 'no-store');
    return context.html(
      platformWelcomePage(
        getPlatformDisplayName(context.env, context.req.url),
        getPlatformApiUrl(context.env, context.req.url),
      ),
    );
  })
  .get('/signup-restricted', (context) =>
    context.html(
      platformRestrictedSignupPage(getPlatformDisplayName(context.env, context.req.url)),
    ),
  )
  .get('/invite', (context) => {
    const invitationIdParam = context.req.query('project-invitation')?.trim();
    const invitationId =
      invitationIdParam && /^pinv_[0-9a-z]{12}$/.test(invitationIdParam) ? invitationIdParam : null;
    return context.html(
      platformInvitationPage(
        getPlatformDisplayName(context.env, context.req.url),
        getPlatformApiUrl(context.env, context.req.url),
        invitationId,
      ),
    );
  })
  .route('/', platformBootstrapRoutes)
  .route('/auth', auth)
  .get('/.well-known/oauth-authorization-server', oauthMetadata)
  .route('/oauth', oauth)
  .route('/auth', oidcRoutes)
  .route('/internal/revalidate', internalRevalidate)
  .use('/internal/email/*', capabilityMiddleware('email'))
  .route('/internal/email/domain-credential', internalEmailDomainCredential)
  .route('/internal/email/actions', internalEmailActions)
  .route('/internal/email', emailIngressResolution)
  .use('/internal/github-webhook', capabilityMiddleware('managedBuilds'))
  .route('/internal/github-webhook', internalGitHubWebhook)
  .route('/internal/resolve-resource', internalResolveResource)
  .route('/internal/ai-logging', internalAiLogging)
  .route('/internal/resolve-worker', internalResolveWorker)
  .route('/internal/authorize-proxy', internalAuthorizeProxy)
  .use('/webhooks/*', capabilityMiddleware('managedBuilds'))
  .route('/webhooks', webhookRoutes)
  .use('/github/*', capabilityMiddleware('managedBuilds'))
  .route('/github', githubRoutes)
  // The gateway relays this exact route through its API service binding. The
  // HMAC-signed token is the credential, so recipients need no Void or Access
  // session. A platform without email issued no token and returns the standard
  // capability response.
  .use('/email/*', capabilityMiddleware('email'))
  .route('/email', emailConfirm)
  // The signed link from `void project security open` is the credential (spec §13.2).
  .route('/security/projects', securityPageRoutes)
  .use('/me', authMiddleware)
  .use('/me/*', authMiddleware)
  .route('/me', me)
  .route('/me', myProjectInvitationRoutes)
  .use('/project-invitations/*', authMiddleware)
  .route('/project-invitations', projectInvitationResponseRoutes)
  .use('/projects/*', authMiddleware)
  .route('/projects', projects)
  .route('/projects', projectTokens)
  .route('/projects', projectTeamRoutes)
  .route('/projects', projectZeroTrustRoutes)
  .route('/projects', projectSecurityRoutes)
  .route('/projects', deploy)
  .route('/projects', deleteRoute)
  .route('/projects', revalidate)
  .route('/projects', secrets)
  .route('/projects', durableObjects)
  .route('/projects', domains)
  .route('/projects', emailRoutes)
  .route('/projects', githubProjectRoutes)
  .route('/projects', projectUsage)
  .route('/projects', projectAnalyticsRoutes)
  .use('/usage', authMiddleware)
  .route('/usage', accountUsage);

// Versioned bearer-authenticated operator API. It has no browser cookie bypass.
app.route('/operator/v1', operatorApi);

// Admin dashboard (HTML, cookie-based auth)
app.route('/admin', adminLogin);
app.get('/admin', (context) => context.redirect(`/admin/${new URL(context.req.url).search}`, 308));
app.use('/admin/*', adminAuthMiddleware);
app.use('/admin/*', adminCsrfMiddleware);
app.post('/admin/fate', adminFateHandler);
app.get('/admin/', dashboardHandler);
app.route('/admin/users', adminUsers);
app.route('/admin/projects', adminProjectSecurity);
app.route('/admin/projects', adminProjects);
app.route('/admin/security', adminSecurity);
app.route('/admin/email', adminEmail);
app.route('/admin/zero-trust', adminZeroTrust);
app.route('/admin/builds', adminBuilds);
app.route('/admin/deployments', adminDeployments);
app.route('/admin/signup-control', adminSignupControl);
app.route('/admin/config/auth', adminAuthConfig);
app.route('/admin/bindings', adminBindings);
app.route('/admin/features', adminFeatures);
app.route('/admin/connected-apps', connectedApps);
app.route('/admin/config/plans', adminPlans);
app.route('/admin/invitations', adminInvitations);
app.route('/admin', adminSystem);

const PENDING_DOMAIN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Pending custom domains created within this window are reconciled on the
// every-2-min fast tier; older ones fall back to the hourly tier. Tunable.
const RECENT_PENDING_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

// Cron expression for the fast reconciliation tier (every 2 minutes). Exported
// so the scheduled() branch condition and tests share the same literal.
export const FAST_CRON = '*/2 * * * *';

const MAX_PENDING_RECONCILE_PER_RUN = 200; // bound CF polling + protect later maintenance; tunable

// Max age before an ACTIVE GitHub Actions build is force-failed by the hourly
// reaper. The supported build timeout is at most 60 minutes; a 15-minute
// margin leaves admitted builds and their token grace period intact — only ones whose
// `workflow_run` completion was missed (or whose connection was removed
// mid-run) and that would otherwise pin a concurrency slot forever.
const STALE_ACTIONS_BUILD_MAX_AGE_MINUTES = 75;

// Max age (from `started_at`) before an ACTIVE container build is force-failed
// by the hourly reaper. The hard-max build timeout is 60 min, so 75 leaves a
// 15-min margin: this only ever catches rows whose BuildManager DO timeout
// already fired (or whose DO died) but whose terminal-status write to Postgres
// failed, leaving the row pinning a concurrency slot forever.
const STALE_CONTAINER_BUILD_MAX_AGE_MINUTES = 75;

async function scheduled(
  controller: ScheduledController,
  env: ApiEnv['Bindings'],
  _ctx: ExecutionContext,
): Promise<void> {
  // An idle fast tick must not query PostgreSQL: a query every two minutes
  // keeps a scale-to-zero database running. See fast-maintenance.ts.
  const armedAt = controller.cron === FAST_CRON ? await fastMaintenanceArmedAt(env) : undefined;
  if (armedAt === null) {
    return;
  }
  const fastTier = { unfinished: false };
  try {
    await runScheduledMaintenance(controller, env, fastTier);
  } finally {
    if (fastTier.unfinished) {
      await armFastMaintenance(env, armedAt);
    }
  }
}

/**
 * `fastTier.unfinished` is set when a step leaves work that the next
 * two-minute tick should continue, and keeps that tier armed. Only work that
 * ends by itself may set it. Retries that can repeat indefinitely (failed
 * project cleanup, email operations awaiting recovery) rely on the request
 * that created them and on the hourly cron.
 */
async function runScheduledMaintenance(
  controller: ScheduledController,
  env: ApiEnv['Bindings'],
  fastTier: { unfinished: boolean },
): Promise<void> {
  env = await withFeatureSettings(await resolvePlatformApplicationEnvironment(env));
  const deploymentDb = env.DEPLOYMENTS_QUEUE ? createDb(env.HYPERDRIVE.connectionString) : null;
  // Durable jobs admitted before maintenance must still execute and settle.
  if (deploymentDb) {
    await dispatchPendingDeployments(env, deploymentDb)
      .then((found) => {
        fastTier.unfinished ||= found;
      })
      .catch((error: unknown) => console.error('[scheduled] deployment outbox failed', error));
  }
  if (
    env.PLATFORM_TRAFFIC_STATE === 'staging' ||
    env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
    (await platformDisabled(env))
  ) {
    return;
  }
  const db = deploymentDb ?? createDb(env.HYPERDRIVE.connectionString);
  const capabilities = getPlatformCapabilities(env);
  // Without the deployment Queue the outbox above does not run, and deploys
  // run inside their request. Worker uploads that never became a deployment
  // are still removed here.
  if (!deploymentDb) {
    await sweepStaleDeploymentInputs(env, db).catch((error: unknown) =>
      console.error('[scheduled] deployment input sweep failed', error),
    );
  }

  if (env.PLATFORM_INSTALLATION_ID) {
    await publishPlatformFeatures(db, env).catch((error: unknown) =>
      console.error('[scheduled] publishing the feature settings failed:', error),
    );
  }

  // A stepped job that made progress ends by itself; failed retries wait for the hourly cron.
  await reconcileProjectCleanupJobs(db, env)
    .then((continues) => {
      fastTier.unfinished ||= continues;
    })
    .catch((error: unknown) => console.error('[scheduled] project cleanup retry failed:', error));
  // A presigned module PUT can land after teardown removed its project's store.
  await sweepOrphanWorkerModuleStores(env.STATIC_ASSETS_R2, env.ROUTING, db).catch(
    (error: unknown) => console.error('[scheduled] worker module store sweep failed', error),
  );

  // Fast tier: a resumable Zero Trust batch owns the rest of this invocation so
  // it stays within the per-invocation subrequest budget. A failed batch does
  // not, so the pending-domain and email work below still runs. An operation
  // already in error waits for the hourly tier or an explicit reconcile.
  if (controller.cron === FAST_CRON) {
    const zeroTrustProgressed = await resumePlatformZeroTrustOperation(env, db).catch(
      (error: unknown) => {
        console.error('[scheduled] Zero Trust operation resume failed:', error);
        return false;
      },
    );
    if (zeroTrustProgressed) {
      fastTier.unfinished = true;
      return;
    }
  }

  // Proxy token rotations, bounded per tick so deploys keep their share of the
  // Cloudflare API rate limit.
  if (!isDevBypass(env) && env.CF_API_TOKEN) {
    await reconcileProxyTokenRotations(db, env, { maxCfCalls: 100, maxMs: 25_000 })
      .then((summary) => {
        fastTier.unfinished ||= summary.done + summary.pending > 0;
      })
      .catch((error: unknown) => console.error('[scheduled] proxy token rotation failed:', error));
  }

  if (capabilities.email) {
    await reconcileEmailDestinationCleanups(db, {
      accountId: env.CF_ACCOUNT_ID,
      apiToken: env.CF_API_TOKEN,
    }).catch((error: unknown) =>
      console.error('[scheduled] email destination cleanup failed:', error),
    );
    await (async () => {
      const operationId = await ensureSharedEmailConnection(db, env);
      if (operationId) {
        await runEmailOperation(db, env, operationId);
      }
    })().catch((error: unknown) => console.error('[scheduled] shared email setup failed:', error));
    await reconcilePendingEmailOperations(db, env).catch((error: unknown) =>
      console.error('[scheduled] email operation reconciliation failed:', error),
    );
    await reconcileSharedEmailRecipients(db, env).catch((error: unknown) =>
      console.error('[scheduled] shared email recipient reconciliation failed:', error),
    );
    await flushEmailCacheOutbox(db, env.ROUTING).catch((error: unknown) =>
      console.error('[scheduled] email display publication failed:', error),
    );
    if (controller.cron !== FAST_CRON) {
      await pruneEmailActionHistory(db).catch((error: unknown) =>
        console.error('[scheduled] email history cleanup failed:', error),
      );
      await repairEmailRecipientPolicyMirror(db, env.ROUTING);
    }
  }

  // Fast tier (every 2 min): if no Zero Trust batch consumed this invocation,
  // reconcile recently-created pending domains (within the last 30 min) and
  // continue an unfinished usage rollover pass. The heavier hourly maintenance
  // does not run on this tick.
  if (controller.cron === FAST_CRON) {
    // Turning a feature off keeps what projects already have, so these steps don't check the setting.
    const cutoff = new Date(controller.scheduledTime - RECENT_PENDING_WINDOW_MS).toISOString();
    const young = await getPendingDomainsNewerThan(db, cutoff, MAX_PENDING_RECONCILE_PER_RUN);
    fastTier.unfinished ||= young.length > 0;
    if (young.length === MAX_PENDING_RECONCILE_PER_RUN) {
      console.warn(
        `[scheduled] fast pending-domain reconcile hit the per-run cap (${MAX_PENDING_RECONCILE_PER_RUN}); remaining pending domains will be processed on the next run`,
      );
    }
    // Fast tier does NOT re-trigger HTTP DCV via PATCH — only the hourly tier
    // does (see the hourly call below and tryActivateDomain's comment).
    await reconcilePendingDomains(env, db, young, false).catch((err: unknown) =>
      console.error('[scheduled] fast pending-domain reconcile failed:', err),
    );
    // Continue a usage rollover pass that did not fit the hourly slice.
    await runUsageRolloverSlice(env, db)
      .then((result) => {
        fastTier.unfinished ||= result.unfinished;
      })
      .catch((error: unknown) => console.error('[scheduled] usage rollover failed:', error));
    return;
  }

  // Hourly tier (every :00): full maintenance.

  // Failed and canceled deployments are never retained, so retention never
  // evicts their bundles, and an eviction whose bundle delete failed is not
  // retried by a later one.
  await sweepEndedDeploymentBundles(env.STATIC_ASSETS_R2, env.ROUTING, db).catch((error: unknown) =>
    console.error('[scheduled] ended deployment bundle sweep failed', error),
  );

  await refreshPipelineStorageKeys(db, env).catch((error: unknown) =>
    console.error('[scheduled] pipeline storage key refresh failed:', error),
  );

  // Security audits: reaper, re-poke, backlog skip, sweeps, retention, daily probe. The cleanup of
  // earlier scans also runs after they're turned off.
  await runSecurityMaintenance(env, db, Date.now()).catch((error: unknown) =>
    console.error('[scheduled] security audit maintenance failed:', error),
  );

  await retrySandboxControllerCleanup(db, env).catch((error: unknown) =>
    console.error('[scheduled] Sandbox controller cleanup failed:', error),
  );
  await sweepSandboxSnapshots(db, env).catch((error: unknown) =>
    console.error('[scheduled] Sandbox snapshot sweep failed:', error),
  );

  const routingBudget: RoutingBudget = { remaining: MAX_ROUTING_KEYS_PER_RUN };
  await reconcilePendingProjectZeroTrust(env, db, undefined, routingBudget).catch(
    (error: unknown) => console.error('[scheduled] Zero Trust reconciliation failed:', error),
  );

  // Public gate backstop: judge open public requests again (for example after an
  // installation operation ends). Flips only when the full reconcile fits its budget.
  await reconcilePendingPublicRequests(env, db, undefined, routingBudget).catch((error: unknown) =>
    console.error('[scheduled] public request re-check failed:', error),
  );

  // Repair published AI logging settings that drifted from Postgres, and advance
  // an unfinished plan default publish by one page.
  await sweepAiLogging(db, env.ROUTING, initialPlanDefaultFor(env)).catch((error: unknown) =>
    console.error('[scheduled] AI logging sweep failed:', error),
  );

  // Auto-fail deployments stuck in active states for more than 30 minutes
  await failStaleDeployments(db)
    .then((n) => {
      if (n > 0) {
        console.log(`[scheduled] auto-failed ${n} stale deployment(s)`);
      }
    })
    .catch((err: unknown) =>
      console.error('[scheduled] failed to clean up stale deployments:', err),
    );

  // Auto-fail GitHub Actions builds stuck ACTIVE far longer than any plan's
  // build timeout (see STALE_ACTIONS_BUILD_MAX_AGE_MINUTES).
  if (capabilities.managedBuilds) {
    await failStaleActiveGithubActionsBuilds(db, STALE_ACTIONS_BUILD_MAX_AGE_MINUTES)
      .then((n) => {
        if (n > 0) {
          console.log(`[scheduled] auto-failed ${n} stale github_actions build(s)`);
        }
      })
      .catch((err: unknown) =>
        console.error('[scheduled] failed to clean up stale github_actions builds:', err),
      );
  }

  // Auto-fail container builds stuck ACTIVE far longer than the hard-max build
  // timeout (see STALE_CONTAINER_BUILD_MAX_AGE_MINUTES).
  //
  // Two phases, ordered deliberately. (1) The DB terminalize is authoritative:
  // it frees the concurrency slot and revokes the bound deploy token (build-row
  // status is the token authority) even if the DO is unreachable, so it runs
  // first and stands alone. (2) The age predicate does not prove the container
  // is gone — an evicted DO or lost timeout alarm can leave it running — so each
  // reaped build also gets a best-effort `cancelBuild`. That is harmless on an
  // already-terminal row: its CAS no-ops the DB write and only DO-local status
  // becomes 'cancelled'. A DO RPC failure must not break the handler.
  if (capabilities.managedBuilds) {
    await failStaleActiveContainerBuilds(db, STALE_CONTAINER_BUILD_MAX_AGE_MINUTES)
      .then(async (staleBuilds) => {
        if (staleBuilds.length > 0) {
          console.log(`[scheduled] auto-failed ${staleBuilds.length} stale container build(s)`);
          await cancelContainerBuildDos(
            env,
            // The reaper deals only with container builds; carry each build's
            // instance_type so the cancel addresses the SAME size namespace the
            // scheduler started it on (a paid build cancelled against the base
            // namespace would miss its live container).
            staleBuilds.map((b) => ({ ...b, executor: 'container' as const })),
            'stale build reaper',
          );
        }
      })
      .catch((err: unknown) =>
        console.error('[scheduled] failed to clean up stale container builds:', err),
      );
  }

  await reapWorkflowRuns(env, db).catch((error: unknown) =>
    console.error('[scheduled] Workflow retention failed:', error),
  );

  // Re-arm the build scheduler if any container builds are still queued. The
  // webhook push handler pokes BUILD_SCHEDULER best-effort after inserting a
  // build row; the DO lets its alarm lapse on an empty queue. If that poke
  // failed (DO transport error, etc.) the row would sit `queued` with no alarm
  // to drain it. This cron safety net guarantees an orphaned queued build is
  // picked up within one tick. Best-effort and isolated like the steps around
  // it — one failure must not block the rest of the hourly maintenance.
  if (capabilities.managedBuilds) {
    await hasQueuedContainerBuilds(db)
      .then(async (hasQueued) => {
        if (hasQueued) {
          const scheduler = env.BUILD_SCHEDULER.get(env.BUILD_SCHEDULER.idFromName('global'));
          await scheduler.fetch('https://scheduler/poke', { method: 'POST' });
        }
      })
      .catch((err: unknown) => console.error('[scheduled] failed to re-arm build scheduler:', err));
  }

  // Purge expired OAuth nonces and auth codes left by abandoned login flows (best-effort)
  await purgeExpiredOAuthRequests(db).catch((err: unknown) =>
    console.error('[scheduled] failed to purge expired connected-app grants:', err),
  );
  await reapExpiredPreviews(db, env).catch((err: unknown) =>
    console.error('[scheduled] preview teardown failed:', err),
  );
  await purgeExpiredOAuthNonces(db).catch((err: unknown) =>
    console.error('[scheduled] failed to purge expired OAuth nonces:', err),
  );
  await purgeExpiredAuthCodes(db).catch((err: unknown) =>
    console.error('[scheduled] failed to purge expired auth codes:', err),
  );
  await purgeExpiredProjectCredentials(db).catch((err: unknown) =>
    console.error('[scheduled] failed to purge expired project credentials:', err),
  );
  for (const table of [platformAuthAttempts, platformLoginTests, platformHumanSessions]) {
    await db
      .delete(table)
      .where(lt(table.expires_at, new Date().toISOString()))
      .catch((err: unknown) =>
        console.error('[scheduled] failed to purge expired authentication state:', err),
      );
  }

  // Catch up on missed GitHub webhooks (design-doc 0074): list GitHub's own
  // `status=failure` delivery log and redeliver any failed event we haven't
  // already redelivered. Redelivered events re-enter the idempotent webhook
  // handler, so this is safe. App-secret gated, bounded per run, and isolated
  // like the steps around it — one failure must not block the rest.
  if (capabilities.managedBuilds) {
    try {
      const r = await replayFailedWebhookDeliveries(env, db);
      if (r.redelivered > 0) {
        console.log(
          `[scheduled] webhook-replay redelivered ${r.redelivered}/${r.scanned} failed deliveries`,
        );
      }
    } catch (err) {
      console.warn('[scheduled] webhook-replay failed', err);
    }
  }

  // Reconcile ALL pending domains BEFORE the stale-cleanup janitor, so a domain
  // that only just finished validating (even one near the 7-day cutoff) gets
  // activated instead of garbage-collected.
  const allPending = await getPendingDomains(db, MAX_PENDING_RECONCILE_PER_RUN);
  const youngCutoff = new Date(Date.now() - RECENT_PENDING_WINDOW_MS).toISOString();
  fastTier.unfinished ||= (await getPendingDomainsNewerThan(db, youngCutoff, 1)).length > 0;
  if (allPending.length === MAX_PENDING_RECONCILE_PER_RUN) {
    console.warn(
      `[scheduled] hourly pending-domain reconcile hit the per-run cap (${MAX_PENDING_RECONCILE_PER_RUN}); remaining pending domains will be processed on the next run`,
    );
  }
  // Only the hourly tier re-triggers HTTP DCV via PATCH: it bounds the
  // per-account CF custom-hostname API load (the every-2-min fast tier would
  // amplify PATCH volume under a burst of young pending domains and could 429
  // other tenants' hostname operations), while still re-triggering the long
  // tail and resetting CF's decaying 7-day validation backoff once per hour.
  await reconcilePendingDomains(env, db, allPending, true).catch((err: unknown) =>
    console.error('[scheduled] hourly pending-domain reconcile failed:', err),
  );

  // Cleanup janitor: custom hostnames that have sat in `pending` for more than
  // 7 days never completed ownership/cert validation. Their CF cert order is
  // still open (CT-log noise) and — under a wildcard-CNAME hijack attempt —
  // CF's own "Moved → Deleted after 7 days" sweep may not fire. Delete the CF
  // hostname (revokes the cert order) and drop the DB row. Run once globally;
  // conservative — only `status === 'pending'` rows are eligible.
  await cleanupStalePendingDomains(env, db, controller.scheduledTime).catch((err: unknown) =>
    console.error('[scheduled] failed to clean up stale pending domains:', err),
  );
  await createMissingCustomDomainRoutes(env, db).catch((err: unknown) =>
    console.error('[scheduled] failed to create missing custom domain routes:', err),
  );

  // Usage rollover: one budgeted slice. A pass that does not fit keeps the
  // two-minute tier armed until it finishes.
  await runUsageRolloverSlice(env, db)
    .then((result) => {
      fastTier.unfinished ||= result.unfinished;
    })
    .catch((error: unknown) => console.error('[scheduled] usage rollover failed:', error));
}

// Reconcile a set of pending custom domains: for each, re-run the shared
// activation gate (tryActivateDomain) and activate it if CF has finished
// validating ownership + cert AND the project has live slug routing. This is
// what lets a domain come online after the user configures DNS without them
// re-running `void domain status`. Per-domain failures (e.g. a CF API error)
// are isolated so one bad domain never aborts the batch. `retriggerDcv` is
// forwarded to tryActivateDomain to gate the HTTP-DCV re-trigger PATCH — only
// the hourly tier passes `true` (see the scheduled() call sites).
async function reconcilePendingDomains(
  env: ApiEnv['Bindings'],
  db: Db,
  pending: ReadonlyArray<Domain>,
  retriggerDcv: boolean,
): Promise<void> {
  if (pending.length === 0) {
    return;
  }

  const projectIds = [...new Set(pending.map((d) => d.project_id))];
  const projectRows = await getProjectsByIds(db, projectIds);
  const projectMap = new Map(projectRows.map((project) => [project.id, project]));

  // Batch-load the owners of the loaded projects so we can skip domains whose
  // owner is ADMIN-suspended. The authenticated `void domain status` route is
  // behind authMiddleware, which 403s admin-suspended owners; the cron must
  // match that — it should never advance a domain the authed path would
  // refuse. Usage-suspended owners (isAdminSuspended === false) are NOT skipped
  // — they retain access and their domains must still reconcile.
  const ownerIds = [...new Set(projectRows.map((p) => p.user_id))];
  const owners = await getUsersByIds(db, ownerIds);
  const suspendedOwnerIds = new Set(
    owners.filter((u) => isAdminSuspended(u.suspended_reason)).map((u) => u.id),
  );

  const routes = new RouterRoutes(env, env.CF_ZONE_ID);
  let activated = 0;
  for (const domain of pending) {
    const project = projectMap.get(domain.project_id);
    if (!project) {
      // Defensive: orphaned domain row with no project.
      console.error(
        `[scheduled] reconcile: project ${domain.project_id} not found for domain ${domain.hostname} — skipping`,
      );
      continue;
    }
    if (suspendedOwnerIds.has(project.user_id)) {
      // Expected, not an error: the owner is admin-suspended, so the cron must
      // not activate their domain (parity with the 403 the authed status route
      // returns). No error log.
      continue;
    }
    try {
      const result = await tryActivateDomain(env, db, domain, project, { retriggerDcv, routes });
      if (result.activated) {
        activated += 1;
      }
      if (result.routeProblem) {
        console.warn(`[scheduled] ${domain.hostname} stays pending: ${result.routeProblem}`);
      }
    } catch (err) {
      console.error('[scheduled] failed to reconcile pending domain ' + domain.hostname + ':', err);
    }
  }

  if (activated > 0) {
    console.log(
      '[scheduled] auto-activated ' + activated + '/' + pending.length + ' pending domain(s)',
    );
  }
}

async function cleanupPendingDomainUnderProjectFence(
  env: ApiEnv['Bindings'],
  db: Db,
  domain: Domain,
  beforeDelete?: () => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${domain.project_id} FOR UPDATE`);
    // Like domain removal: refuse during uninstall before any cleanup, and
    // record the change for Zero Trust retry with the deletion, because the
    // project's custom domain application may already list this hostname.
    await lockZeroTrustConfiguration(tx, 'shared');
    const current = await getDomain(tx, domain.id);
    if (current?.status !== 'pending') {
      return false;
    }
    await beforeDelete?.();
    await env.ROUTING.delete(domainRouteKey(domain.hostname)).catch(() => {});
    await markProjectCustomDomainsChanged(tx, domain.project_id);
    await deleteDomain(tx, domain.id);
    await queueCustomDomainRouteDeletion(env, tx, domain);
    return true;
  });
}

// Exported so tests can exercise the janitor without the reconcile pass that
// `scheduled()` runs first, which would activate any gate-passing pending
// domain before the janitor sees it.
export async function cleanupStalePendingDomains(
  env: ApiEnv['Bindings'],
  db: Db,
  nowMs: number,
): Promise<void> {
  const cutoff = new Date(nowMs - PENDING_DOMAIN_MAX_AGE_MS).toISOString();
  const stale = await getPendingDomainsOlderThan(db, cutoff, MAX_PENDING_RECONCILE_PER_RUN);
  if (stale.length === MAX_PENDING_RECONCILE_PER_RUN) {
    console.warn(
      `[scheduled] stale pending-domain cleanup hit the per-run cap (${MAX_PENDING_RECONCILE_PER_RUN}); remaining stale domains will be processed on the next run`,
    );
  }
  if (stale.length === 0) {
    return;
  }

  const routes = new RouterRoutes(env, env.CF_ZONE_ID);
  let cleaned = 0;
  for (const domain of stale) {
    // The `stale` snapshot can be racy: a user may finish DNS on day 8, or a
    // concurrent `void domain status` poll may activate the domain between the
    // snapshot and now. Re-check CF live before tearing anything down so we
    // never delete a hostname that has since verified.
    let live;
    try {
      live = await getCustomHostname(env.CF_ZONE_ID, env.CF_API_TOKEN, domain.cf_hostname_id);
    } catch (err) {
      // CF already removed the hostname (e.g. its own 7-day validation
      // cleanup). Nothing to revoke — fall through to drop the orphaned DB row
      // (and any stray KV) so the customer can re-add the hostname.
      if (err instanceof CloudflareApiError && err.status === 404) {
        if (!(await cleanupPendingDomainUnderProjectFence(env, db, domain))) {
          continue;
        }
        cleaned += 1;
        await reconcileProjectZeroTrustDomains(env, db, domain.project_id).catch((error: unknown) =>
          console.error(
            `[scheduled] failed to reconcile Zero Trust after deleting ${domain.hostname}:`,
            error,
          ),
        );
        continue;
      }
      console.error(`[scheduled] failed to read stale CF hostname for ${domain.hostname}:`, err);
      continue;
    }

    // Ownership completed since the snapshot — never delete a verified host.
    // We don't merely skip here: under a sustained >MAX_PENDING_RECONCILE_PER_RUN
    // backlog, the oldest-first reconcile cap can starve a verified-but-pending
    // domain that has aged past 7 days into this janitor, leaving it unrouted
    // indefinitely. Opportunistically run the shared activation gate so it comes
    // online, while preserving reconcile's admin-suspended-owner skip parity (the
    // authed status route 403s admin-suspended owners; the cron must match).
    if (live.status === 'active') {
      const project = await getProject(db, domain.project_id);
      if (!project) {
        // Defensive: orphaned domain row with no project. Never delete a
        // verified host — leave the row for ops/manual cleanup.
        continue;
      }
      const [owner] = await getUsersByIds(db, [project.user_id]);
      if (owner && isAdminSuspended(owner.suspended_reason)) {
        // Owner is admin-suspended — parity with reconcile and the authed
        // status route's 403. Do not activate; never delete a verified host.
        continue;
      }
      try {
        await tryActivateDomain(env, db, domain, project, { routes });
      } catch (err) {
        console.error(
          `[scheduled] failed to activate verified stale domain ${domain.hostname}:`,
          err,
        );
      }
      continue;
    }

    // Keep the row visible until provider and routing cleanup finish so a
    // concurrent add cannot publish a replacement that this run then removes.
    const claimed = await cleanupPendingDomainUnderProjectFence(env, db, domain, async () => {
      try {
        await deleteCustomHostname(env.CF_ZONE_ID, env.CF_API_TOKEN, domain.cf_hostname_id);
      } catch (err) {
        if (!(err instanceof CloudflareApiError && err.status === 404)) {
          try {
            await deleteCustomHostname(env.CF_ZONE_ID, env.CF_API_TOKEN, domain.cf_hostname_id);
          } catch (retryErr) {
            if (!(retryErr instanceof CloudflareApiError && retryErr.status === 404)) {
              console.error(
                `[scheduled] failed to delete stale CF hostname for ${domain.hostname} after retry — CF hostname ${domain.cf_hostname_id} is ORPHANED:`,
                retryErr,
              );
            }
          }
        }
      }
    });
    if (!claimed) {
      continue;
    }
    await reconcileProjectZeroTrustDomains(env, db, domain.project_id).catch((error: unknown) =>
      console.error(
        `[scheduled] failed to reconcile Zero Trust after deleting ${domain.hostname}:`,
        error,
      ),
    );
    cleaned += 1;
  }

  if (cleaned > 0) {
    console.log(`[scheduled] cleaned up ${cleaned} stale pending domain(s)`);
  }
}

export {
  UsageCounter,
  CronScheduler,
  ErrorAlertMonitor,
  SandboxConcurrencyCounter,
  SandboxControl,
  ManagedWorkflowControl,
  SecurityScanControl,
  SecurityScanScheduler,
  BuildScheduler,
  BuildManager,
  BuildManagerLarge,
};
export { app, scheduled };

export default {
  fetch: app.fetch,
  scheduled,
  async queue(batch: MessageBatch<unknown>, env: ApiEnv['Bindings']): Promise<void> {
    env = await resolvePlatformApplicationEnvironment(env);
    await processPlatformQueue(batch, env);
  },
} satisfies ExportedHandler<ApiEnv['Bindings']>;
