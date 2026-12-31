import { DEPLOY_ASSET_LIMIT } from '@void/deploy-core';
import { platformZone } from './application.ts';
import { createPlatformResourceOwnershipMarker } from './installation.ts';
import {
  createApplicationRoutes,
  platformDashboardUrl,
  serializePlatformCapabilities,
} from './manifest.ts';
import type { PlatformDeploymentManifest } from './manifest.ts';
import { projectResourceBinding } from './project-bindings.ts';

/**
 * Subrequests one invocation of the platform's API Worker may make; every R2
 * binding call counts. A deploy reads each asset Cloudflare asks for from R2
 * and uploads it in at most one request, so the most assets a deployment may
 * list need two each, plus headroom for the rest of the deploy.
 * https://developers.cloudflare.com/workers/platform/limits/#subrequests
 */
export const PLATFORM_API_SUBREQUEST_LIMIT: number = 2 * DEPLOY_ASSET_LIMIT + 50_000;

export type PlatformProvisionedResourceIds = Readonly<{
  hyperdrive: string;
  isrCacheKv: string;
  legacyAssetsKv: string;
  routingKv: string;
  zone: string;
}>;

export type PlatformWorkerConfigSet = Readonly<
  Record<'api' | 'dispatch' | 'proxy' | 'tail' | 'emailGateway', Record<string, unknown>>
>;

export function createPlatformWorkerConfigs(input: {
  authenticationDatabaseUncached?: boolean;
  accountId: string;
  apiUrl: string;
  deployment: PlatformDeploymentManifest;
  deploymentExecution?: 1;
  /** The runtime checks each feature's setting (runtime manifest `featureSettings: 1`). */
  featureSettings?: boolean;
  healthProbeToken: string;
  installationId: string;
  ownershipNonce: string;
  platformVersion: string;
  proxyHealthBinding?: boolean;
  publicEndpoints?: boolean;
  privatePreviews?: boolean;
  proxyUrl: string;
  emailGatewayUrl: string;
  resources: PlatformProvisionedResourceIds;
  /**
   * The runtime exports `SecurityScanScheduler` (runtime manifest `securityAudits: 1`).
   * The class and its migration then ship whatever the capability says.
   */
  securityScanScheduler?: boolean;
  /** Provision the class in maintenance before binding it on an existing API Worker. */
  deferSecurityScanSchedulerBinding?: boolean;
  runtimeEntrypoints: Readonly<
    Record<'api' | 'dispatch' | 'proxy' | 'tail' | 'emailGateway', string>
  >;
  runtimeApiAssetsDirectory?: string;
  /**
   * The account's workers.dev subdomain, where platform Workers also answer. Required
   * while the outbound network policy is on, so the policy can deny those hostnames.
   */
  workersSubdomain?: string;
  trafficState?: 'enabled' | 'sandbox-drain' | 'staging';
}): PlatformWorkerConfigSet {
  const {
    accountId,
    apiUrl,
    deployment,
    healthProbeToken,
    installationId,
    ownershipNonce,
    platformVersion,
    proxyUrl,
    emailGatewayUrl,
    resources,
    runtimeEntrypoints,
  } = input;
  const publicEndpoints = input.publicEndpoints ?? true;
  const trafficState = input.trafficState ?? 'enabled';
  const names = deployment.resources;
  const dashboardUrl = platformDashboardUrl(deployment);
  const sharedEmailIngress = deployment.emailSharedZoneId
    ? {
        EMAIL_SHARED_ACCOUNT_ID: accountId,
        EMAIL_SHARED_ZONE_ID: deployment.emailSharedZoneId,
        EMAIL_SHARED_INGRESS_NAME: names.emailGatewayWorker,
      }
    : {};
  const senderDomain = deployment.emailSenderDomain
    ? { EMAIL_SENDER_DOMAIN: deployment.emailSenderDomain }
    : {};
  const ownershipVars = (resourceKey: string, resourceName: string) => ({
    PLATFORM_OWNERSHIP_MARKER: JSON.stringify(
      createPlatformResourceOwnershipMarker({
        accountId,
        installationId,
        ownershipNonce,
        resourceId: resourceName,
        resourceKey,
        resourceKind: 'worker',
        resourceName,
      }),
    ),
  });
  const capabilitiesVar = serializePlatformCapabilities(deployment.capabilities);
  // Sent only in minimal mode, so default Worker configs stay unchanged.
  const runtimeLogs = deployment.runtimeLogs
    ? { PLATFORM_RUNTIME_LOGS: deployment.runtimeLogs }
    : {};
  const common = {
    account_id: accountId,
    compatibility_date: '2026-02-24',
    // Minimal runtime logs keep Workers Logs off on every platform Worker.
    observability: { enabled: !deployment.runtimeLogs },
    preview_urls: publicEndpoints && !deployment.authentication.accessProtection,
    workers_dev: publicEndpoints,
  };
  const kv = [
    { binding: 'ROUTING', id: resources.routingKv },
    { binding: 'ISR_CACHE', id: resources.isrCacheKv },
    { binding: 'STATIC_ASSETS', id: resources.legacyAssetsKv },
  ];
  // With the outbound network policy on, project Workers reached through any platform
  // Worker's DISPATCH send their fetch() subrequests through the tail Worker's fetch
  // handler. The tail Worker has no routes, so nothing else can reach that handler.
  const outbound = deployment.network?.outbound;
  const dispatchNamespace = [
    {
      binding: 'DISPATCH',
      namespace: names.dispatchNamespace,
      ...(outbound ? { outbound: { service: names.tailWorker } } : {}),
    },
  ];
  if (outbound && !input.workersSubdomain) {
    throw new Error('The outbound network policy needs the workers.dev subdomain.');
  }
  // The policy always refuses the platform's own hostnames.
  const outboundDeny = outbound
    ? [
        ...new Set([
          ...[apiUrl, proxyUrl, ...(dashboardUrl ? [dashboardUrl] : [])].map(
            (url) => new URL(url).hostname,
          ),
          ...[names.apiWorker, names.proxyWorker, names.emailGatewayWorker].map(
            (name) => `${name}.${input.workersSubdomain}.workers.dev`,
          ),
          ...outbound.deny,
        ]),
      ]
    : [];
  const r2 = [{ binding: 'STATIC_ASSETS_R2', bucket_name: names.assetsBucket }];
  // Installer probes must re-enter the public edge. The optional API-to-proxy
  // health binding is attached only at final cutover, after the proxy exists.
  const fetchWorkersDev =
    Boolean(deployment.application.workersDev) ||
    [apiUrl, proxyUrl, ...(deployment.capabilities.email ? [emailGatewayUrl] : [])].some((url) =>
      new URL(url).hostname.endsWith('.workers.dev'),
    );

  const catalog = deployment.projectBindings ?? [];
  const services = catalog.flatMap((resource) =>
    'service' in resource
      ? [{ binding: projectResourceBinding(resource.id), service: resource.service }]
      : [],
  );
  const storeSecrets = catalog.flatMap((resource) =>
    'storeId' in resource
      ? [
          {
            binding: projectResourceBinding(resource.id),
            store_id: resource.storeId,
            secret_name: resource.secretName,
          },
        ]
      : [],
  );
  const api: PlatformWorkerConfigSet['api'] = {
    ...common,
    ...(storeSecrets.length ? { secrets_store_secrets: storeSecrets } : {}),
    ...(services.length ||
    ((input.privatePreviews || input.proxyHealthBinding) &&
      publicEndpoints &&
      trafficState === 'enabled')
      ? {
          services: [
            ...services,
            ...(input.privatePreviews && publicEndpoints && trafficState === 'enabled'
              ? [
                  {
                    binding: 'PREVIEW_DISPATCH',
                    service: names.dispatchWorker,
                    entrypoint: 'PreviewDispatcher',
                  },
                ]
              : []),
            ...(input.proxyHealthBinding && publicEndpoints && trafficState === 'enabled'
              ? [{ binding: 'PLATFORM_PROXY', service: names.proxyWorker }]
              : []),
          ],
        }
      : {}),
    version_metadata: { binding: 'VERSION_METADATA' },
    workers_dev:
      publicEndpoints &&
      (!deployment.authentication.accessProtection ||
        new URL(apiUrl).hostname.endsWith('.workers.dev')),
    name: names.apiWorker,
    main: runtimeEntrypoints.api,
    no_bundle: true,
    ...(input.runtimeApiAssetsDirectory
      ? { assets: { directory: input.runtimeApiAssetsDirectory } }
      : {}),
    compatibility_flags: [
      'nodejs_compat',
      ...(fetchWorkersDev ? ['global_fetch_strictly_public'] : []),
    ],
    placement: { mode: 'smart' },
    limits: { subrequests: PLATFORM_API_SUBREQUEST_LIMIT },
    hyperdrive: [{ binding: 'HYPERDRIVE', id: resources.hyperdrive }],
    kv_namespaces: kv,
    ...(deployment.capabilities.email ? { send_email: [{ name: 'EMAIL' }] } : {}),
    // Security scans call the default Workers AI model through this binding.
    ...(input.featureSettings || deployment.capabilities.securityAudits
      ? { ai: { binding: 'AI' } }
      : {}),
    r2_buckets: r2,
    dispatch_namespaces: dispatchNamespace,
    durable_objects: {
      bindings: [
        { name: 'USAGE_COUNTER', class_name: 'UsageCounter' },
        { name: 'CRON_SCHEDULER', class_name: 'CronScheduler' },
        { name: 'ERROR_ALERT_MONITOR', class_name: 'ErrorAlertMonitor' },
        { name: 'SANDBOX_CONCURRENCY_COUNTER', class_name: 'SandboxConcurrencyCounter' },
        // Bound whatever the capability says: an idle SQLite DO works on Workers
        // Free, and dropping the class later would need a delete migration.
        ...(input.securityScanScheduler && !input.deferSecurityScanSchedulerBinding
          ? [{ name: 'SECURITY_SCAN_SCHEDULER', class_name: 'SecurityScanScheduler' }]
          : []),
      ],
    },
    migrations: [
      { tag: 'v1', new_sqlite_classes: ['UsageCounter'] },
      { tag: 'v2', new_sqlite_classes: ['CronScheduler'] },
      { tag: 'v3', new_sqlite_classes: ['ErrorAlertMonitor'] },
      { tag: 'v4', new_sqlite_classes: ['SandboxConcurrencyCounter'] },
      // Named tag so it never clashes with the hosted Worker's v5/v6.
      ...(input.securityScanScheduler
        ? [{ tag: 'security-audits-v1', new_sqlite_classes: ['SecurityScanScheduler'] }]
        : []),
    ],
    queues: {
      producers: [
        { binding: 'CRON_FIRES_QUEUE', queue: names.cronQueue },
        { binding: 'USAGE_EVENTS_QUEUE', queue: names.usageQueue },
        ...(input.deploymentExecution === 1
          ? [{ binding: 'DEPLOYMENTS_QUEUE', queue: names.deploymentQueue }]
          : []),
      ],
      consumers: [
        { queue: names.usageQueue, max_batch_size: 100, max_batch_timeout: 5 },
        { queue: names.cronQueue, max_batch_size: 50, max_batch_timeout: 1, max_retries: 3 },
        ...(input.deploymentExecution === 1
          ? [
              {
                queue: names.deploymentQueue,
                max_batch_size: 1,
                max_batch_timeout: 1,
                max_retries: 100,
                retry_delay: 60,
              },
            ]
          : []),
      ],
    },
    triggers: {
      crons: ['0 * * * *', ...(input.deploymentExecution === 1 ? ['*/2 * * * *'] : [])],
    },
    vars: {
      ...(catalog.length
        ? {
            PLATFORM_BINDING_SERVICE: names.apiWorker,
            PLATFORM_PROJECT_BINDINGS: JSON.stringify(catalog),
          }
        : {}),
      AUTH_REDIRECT_URI: `${apiUrl}/auth/callback`,
      ...(dashboardUrl ? { DASHBOARD_URL: dashboardUrl } : {}),
      AI_GATEWAY_ID: names.aiGateway,
      CRON_FIRES_QUEUE_NAME: names.cronQueue,
      ...(input.deploymentExecution === 1 ? { DEPLOYMENTS_QUEUE_NAME: names.deploymentQueue } : {}),
      DISPATCH_NAMESPACE: names.dispatchNamespace,
      DISPATCH_WORKER_NAME: names.dispatchWorker,
      LOGS_DATASET: names.logsDataset,
      PLATFORM_CAPABILITIES: capabilitiesVar,
      ...(input.authenticationDatabaseUncached ? { PLATFORM_AUTH_DATABASE_UNCACHED: 'true' } : {}),
      PLATFORM_DISPLAY_NAME: deployment.displayName,
      PLATFORM_FEATURES_URL: `${apiUrl}/admin/features`,
      PLATFORM_ENV: 'production',
      PLATFORM_HEALTH_PROBE_TOKEN: healthProbeToken,
      ...(deployment.appAccess ? { PLATFORM_APP_ACCESS: deployment.appAccess } : {}),
      PLATFORM_INSTALLATION_ID: installationId,
      ...runtimeLogs,
      ...(deployment.storageLocationHint
        ? { R2_LOCATION_HINT: deployment.storageLocationHint }
        : {}),
      PLATFORM_TRAFFIC_STATE: trafficState,
      ...ownershipVars('api-worker', names.apiWorker),
      PLATFORM_VERSION: platformVersion,
      PROXY_URL: proxyUrl,
      EMAIL_GATEWAY_ORIGIN: emailGatewayUrl,
      ...sharedEmailIngress,
      ...senderDomain,
      R2_STATIC_ASSETS_BUCKET: names.assetsBucket,
      REQUESTS_DATASET: names.requestsDataset,
      SITE_DOMAIN: deployment.application.baseDomain,
      ...(deployment.application.workersDev
        ? { PLATFORM_APPLICATION: JSON.stringify(deployment.application) }
        : { PLATFORM_ZONE: JSON.stringify(platformZone(deployment.application)) }),
      TAIL_SERVICE_NAME: names.tailWorker,
      ...(outbound ? { PLATFORM_OUTBOUND_POLICY: 'on' } : {}),
      VOID_PROXY_SERVICE: names.proxyWorker,
      SANDBOX_CONTROL_SERVICE: names.apiWorker,
    },
  };
  if (publicEndpoints && deployment.controlPlane.apiHostname) {
    api.routes = [{ pattern: deployment.controlPlane.apiHostname, custom_domain: true }];
  }

  const proxy: PlatformWorkerConfigSet['proxy'] = {
    ...common,
    workers_dev:
      publicEndpoints &&
      (!deployment.authentication.accessProtection ||
        new URL(proxyUrl).hostname.endsWith('.workers.dev')),
    name: names.proxyWorker,
    compatibility_date: '2026-03-24',
    main: runtimeEntrypoints.proxy,
    no_bundle: true,
    compatibility_flags: ['nodejs_compat'],
    ai: { binding: 'AI' },
    // Tenant Workers reach Browser Run only through the proxy's metered
    // BrowserRun entrypoint; the account binding stays here.
    browser: { binding: 'BROWSER' },
    // Tenant Workers reach it only through the proxy's Images entrypoint, which checks that Images
    // are on. Its transformations bill the platform account.
    ...(input.featureSettings || deployment.capabilities.images
      ? { images: { binding: 'IMAGES' } }
      : {}),
    // Per-project Quick Action rate limits, matching Cloudflare's account limits: 30
    // requests per second on Workers Paid, 1 every 10 seconds on Workers Free. The proxy
    // applies the second to Free-plan projects. The period must match
    // BROWSER_RATE_LIMIT_PERIOD_SECONDS in the proxy.
    ratelimits: [
      { name: 'BROWSER_RATE_LIMIT', namespace_id: '7201', simple: { limit: 300, period: 10 } },
      {
        name: 'BROWSER_RATE_LIMIT_FREE',
        namespace_id: '7211',
        simple: { limit: 1, period: 10 },
      },
    ],
    queues: { producers: [{ binding: 'USAGE_QUEUE', queue: names.usageQueue }] },
    // Browser Run time for usage reporting, beside dispatch's request data points.
    analytics_engine_datasets: [{ binding: 'ANALYTICS', dataset: names.requestsDataset }],
    kv_namespaces: [{ binding: 'ROUTING', id: resources.routingKv }],
    services: [{ binding: 'API', service: names.apiWorker }],
    dispatch_namespaces: dispatchNamespace,
    ...(deployment.capabilities.email ? { send_email: [{ name: 'SEND_EMAIL' }] } : {}),
    vars: {
      AI_GATEWAY_ID: names.aiGateway,
      PLATFORM_CAPABILITIES: capabilitiesVar,
      PLATFORM_DISPLAY_NAME: deployment.displayName,
      PLATFORM_FEATURES_URL: `${apiUrl}/admin/features`,
      PLATFORM_HEALTH_PROBE_TOKEN: healthProbeToken,
      PLATFORM_INSTALLATION_ID: installationId,
      PLATFORM_TRAFFIC_STATE: trafficState,
      ...senderDomain,
      ...ownershipVars('proxy-worker', names.proxyWorker),
    },
  };
  if (publicEndpoints && deployment.controlPlane.proxyHostname) {
    proxy.routes = [{ pattern: deployment.controlPlane.proxyHostname, custom_domain: true }];
  }

  return {
    api,
    proxy,
    emailGateway: {
      ...common,
      preview_urls: false,
      name: names.emailGatewayWorker,
      main: runtimeEntrypoints.emailGateway,
      no_bundle: true,
      compatibility_flags: ['nodejs_compat'],
      kv_namespaces: [{ binding: 'ROUTING', id: resources.routingKv }],
      services: [{ binding: 'API', service: names.apiWorker }],
      dispatch_namespaces: dispatchNamespace,
      ...(deployment.capabilities.email ? { send_email: [{ name: 'SEND_EMAIL' }] } : {}),
      vars: {
        PLATFORM_CAPABILITIES: capabilitiesVar,
        PLATFORM_INSTALLATION_ID: installationId,
        PLATFORM_VERSION: platformVersion,
        PLATFORM_TRAFFIC_STATE: trafficState,
        ...sharedEmailIngress,
        ...senderDomain,
        ...ownershipVars('email-gateway-worker', names.emailGatewayWorker),
      },
    },
    tail: {
      ...common,
      // The tail worker only receives trace events from the dispatch worker.
      workers_dev: false,
      preview_urls: false,
      name: names.tailWorker,
      main: runtimeEntrypoints.tail,
      no_bundle: true,
      analytics_engine_datasets: [{ binding: 'ANALYTICS', dataset: names.logsDataset }],
      vars: {
        PLATFORM_DISPATCH_WORKER_NAME: names.dispatchWorker,
        ...(outbound ? { PLATFORM_OUTBOUND_DENY: outboundDeny.join(',') } : {}),
        ...runtimeLogs,
        ...ownershipVars('tail-worker', names.tailWorker),
      },
    },
    dispatch: {
      ...common,
      ...(input.privatePreviews
        ? { services: [{ binding: 'PREVIEW_API', service: names.apiWorker }] }
        : {}),
      name: names.dispatchWorker,
      main: runtimeEntrypoints.dispatch,
      no_bundle: true,
      ...(publicEndpoints
        ? {
            routes: createApplicationRoutes(deployment.application).map((route) => ({
              pattern: route.pattern,
              zone_name: route.zoneName,
            })),
          }
        : {}),
      dispatch_namespaces: dispatchNamespace,
      kv_namespaces: kv,
      r2_buckets: r2,
      analytics_engine_datasets: [
        { binding: 'ANALYTICS', dataset: names.requestsDataset },
        { binding: 'LOGS', dataset: names.logsDataset },
      ],
      queues: { producers: [{ binding: 'USAGE_QUEUE', queue: names.usageQueue }] },
      tail_consumers: [{ service: names.tailWorker }],
      vars: {
        BASE_HOSTNAME: deployment.application.baseDomain,
        ...(deployment.application.workersDev
          ? { PLATFORM_APPLICATION: JSON.stringify(deployment.application) }
          : {}),
        PLATFORM_HEALTH_PROBE_TOKEN: healthProbeToken,
        PLATFORM_INSTALLATION_ID: installationId,
        PLATFORM_TRAFFIC_STATE: trafficState,
        ...runtimeLogs,
        ...ownershipVars('dispatch-worker', names.dispatchWorker),
      },
    },
  };
}
