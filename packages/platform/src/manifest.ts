import { isR2LocationHint } from '@void/deploy-core';
import type { R2LocationHint } from '@void/deploy-core';
import type { PlatformApplication } from './application.ts';
import { isPlatformLoginKind, PLATFORM_LOGIN_KINDS } from './authentication.ts';
import type { PlatformLoginKind } from './authentication.ts';
import {
  assertPlatformDeploymentSchemaVersion,
  isPlatformDeploymentSchemaVersion,
  mapPlatformCapabilities,
  PLATFORM_CAPABILITY_NAMES,
  PLATFORM_FEATURES,
  platformDeploymentSchemaVersion,
} from './features.ts';
import type { PlatformDeploymentSchemaVersion } from './features.ts';
import { parsePlatformOutboundDenyEntry } from './network.ts';
import type { PlatformOutboundPolicy } from './network.ts';
import { projectBindingCatalog } from './project-bindings.ts';
import type { ProjectBindingResource } from './project-bindings.ts';
import { assertRecord, requiredString } from './validate.ts';

export const PLATFORM_DEPLOYMENT_SCHEMA_VERSION = 1 as const;

/** One boolean per `PLATFORM_FEATURES` entry. */
export type PlatformCapabilities = Readonly<{
  ai: boolean;
  customDomains: boolean;
  email: boolean;
  githubActions: boolean;
  githubOAuth: boolean;
  googleOAuth: boolean;
  managedBuilds: boolean;
  sandbox: boolean;
  /** Optional in stored documents: missing means `false`. */
  securityAudits: boolean;
  /** Missing means off. */
  flagship?: boolean;
  /** Missing means off. */
  images?: boolean;
  /** Missing means off. Gives each project an Artifacts namespace per binding. */
  artifacts?: boolean;
  /** Missing means off. Gives each project that binds AI Search its own namespace. */
  aiSearch?: boolean;
  /** Missing means off. Lets projects write to Analytics Engine datasets of their own. */
  analyticsEngine?: boolean;
  /** Missing means off. Lets projects bind Media Transformations. */
  media?: boolean;
  /** Missing means off. Adds `websearch()` to the Workers AI binding. */
  webSearch?: boolean;
  /** Missing means off. Lets projects load code as Workers at run time. */
  dynamicWorkers?: boolean;
  /** Missing means off. Gives each project Vectorize indexes of its own. */
  vectorize?: boolean;
  /** Missing means off. Gives up to 20 projects a pipeline that writes events to their own bucket. */
  pipelines?: boolean;
}>;

export type PlatformControlPlane = Readonly<{
  apiHostname: string | null;
  dashboardHostname: string | null;
  /** Optional separately deployed dashboard origin, including its HTTPS port. */
  dashboardUrl?: string;
  proxyHostname: string | null;
}>;

export type PlatformResourceNames = Readonly<{
  aiGateway: string;
  apiWorker: string;
  assetsBucket: string;
  cronQueue: string;
  deploymentQueue: string;
  dashboardWorker: string;
  dispatchNamespace: string;
  dispatchWorker: string;
  emailGatewayWorker: string;
  hyperdrive: string;
  isrCacheKv: string;
  legacyAssetsKv: string;
  logsDataset: string;
  proxyWorker: string;
  requestsDataset: string;
  routingKv: string;
  tailWorker: string;
  usageQueue: string;
}>;

export type PlatformAppAccess = 'public' | 'platform' | 'custom';

function isPlatformAppAccess(value: unknown): value is PlatformAppAccess {
  return value === 'public' || value === 'platform' || value === 'custom';
}

/**
 * `minimal` keeps request URLs, console messages and exception messages out of
 * Workers Logs and the platform's request log rows. Omitted means `full`.
 */
export type PlatformRuntimeLogs = 'minimal';

export type PlatformDeploymentManifest = PlatformDeploymentManifestContent &
  Readonly<{
    /** The newest `PLATFORM_FEATURES` or `PLATFORM_DEPLOYMENT_SETTINGS` entry the document enables. */
    schemaVersion: PlatformDeploymentSchemaVersion;
  }>;

/** A deployment manifest without its schema version, which is derived from the content. */
export type PlatformDeploymentManifestContent = Readonly<{
  /** Initial app-access choice. Omitted on installations created before guided setup. */
  appAccess?: PlatformAppAccess;
  application: PlatformApplication;
  /** Zone that owns the installation's shared sender mail domain. */
  emailSharedZoneId?: string;
  /** Shared sender domain registered for managed email. */
  emailSenderDomain?: string;
  authentication: Readonly<{
    providers: ReadonlyArray<PlatformLoginKind>;
    configurable?: true;
    accessProtection?: true;
  }>;
  capabilities: PlatformCapabilities;
  controlPlane: PlatformControlPlane;
  displayName: string;
  installationSlug: string;
  resources: PlatformResourceNames;
  /** Present when the outbound network policy is on. Requires schema version 10. */
  projectBindings?: ReadonlyArray<ProjectBindingResource>;
  network?: PlatformNetworkSettings;
  /** Requires schema version 5, so an older CLI refuses the manifest instead of dropping it. */
  runtimeLogs?: PlatformRuntimeLogs;
  /** Requires schema version 6 so older CLIs cannot silently drop this setting. */
  storageLocationHint?: R2LocationHint;
}>;

export type PlatformNetworkSettings = Readonly<{ outbound: PlatformOutboundPolicy }>;

export type PlatformDeploymentManifestInput = Readonly<{
  appAccess?: PlatformAppAccess;
  application: Readonly<{
    baseDomain: string;
    dedicatedZone?: boolean;
    zoneName: string;
    workersDev?: PlatformApplication['workersDev'];
    zoneId?: string;
  }>;
  emailSharedZoneId?: string;
  emailSenderDomain?: string;
  authentication?: Readonly<{
    providers?: ReadonlyArray<PlatformLoginKind>;
    configurable?: true;
    accessProtection?: true;
  }>;
  capabilities?: Partial<PlatformCapabilities>;
  controlPlane?: Partial<PlatformControlPlane>;
  displayName: string;
  installationSlug: string;
  resources?: Partial<PlatformResourceNames>;
  projectBindings?: ReadonlyArray<ProjectBindingResource>;
  network?: PlatformNetworkSettings;
  runtimeLogs?: PlatformRuntimeLogs;
  storageLocationHint?: R2LocationHint;
}>;

export type PlatformApplicationRoute = Readonly<{
  pattern: string;
  zoneName: string;
}>;

const CORE_CAPABILITIES: PlatformCapabilities = mapPlatformCapabilities(
  (name) => PLATFORM_FEATURES[name].default,
);

/** Capabilities that older documents may omit; a missing value means `false`. */
const OPTIONAL_CAPABILITIES = new Set<string>(
  PLATFORM_CAPABILITY_NAMES.filter((name) => PLATFORM_FEATURES[name].schemaVersion > 1),
);

/**
 * Reads one capability from an untrusted record. An optional capability that
 * older documents omit reads as `false`; anything else is returned unchanged
 * for the caller to validate.
 */
export function readPlatformCapability(
  record: Readonly<Record<string, unknown>>,
  name: string,
  // oxlint-disable-next-line quality/no-unknown-returns -- The raw value stays unvalidated for the caller's own capability checks.
): unknown {
  const value = record[name];
  return value === undefined && OPTIONAL_CAPABILITIES.has(name) ? false : value;
}

/**
 * Reads every capability from an untrusted record, filling optional ones older documents omit.
 * `label` prefixes the error for a value that is not a boolean.
 */
export function readPlatformCapabilities(
  record: Readonly<Record<string, unknown>>,
  label: string,
): PlatformCapabilities {
  return mapPlatformCapabilities((name) => {
    const value = readPlatformCapability(record, name);
    if (typeof value !== 'boolean') {
      throw new Error(`${label}.${name} must be a boolean.`);
    }
    return value;
  });
}

/**
 * `PLATFORM_CAPABILITIES` for the platform Workers. An optional capability that
 * is off is left out, so an installation without it gets the same value as before.
 */
export function serializePlatformCapabilities(capabilities: PlatformCapabilities): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(capabilities).filter(
        ([key, value]) => value || !OPTIONAL_CAPABILITIES.has(key),
      ),
    ),
  );
}

const CONTROL_PLANE_DEFAULTS: PlatformControlPlane = {
  apiHostname: null,
  dashboardHostname: null,
  proxyHostname: null,
};

export function normalizeInstallationSlug(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .replaceAll(/-{2,}/g, '-');
  if (!slug) {
    throw new Error('The installation name must contain a letter or number.');
  }
  if (slug.length > 40) {
    throw new Error('The installation name must be 40 characters or fewer after normalization.');
  }
  return slug;
}

export function normalizeApplicationDomain(value: string): string {
  let domain = value.trim().toLowerCase();
  if (domain.endsWith('.')) {
    domain = domain.slice(0, -1);
  }
  if (
    domain.length > 253 ||
    !domain.includes('.') ||
    domain.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  ) {
    throw new Error(`Invalid domain: ${JSON.stringify(value)}.`);
  }
  return domain;
}

export function normalizePlatformDashboardUrl(value: string): string {
  const text = value.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('The dashboard URL must be an HTTPS origin.');
  }
  if (
    !/^https:\/\/[^/?#]+\/?$/i.test(text) ||
    /[\s\\]/.test(text) ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'The dashboard URL must be an HTTPS origin without credentials, a path, query, or fragment.',
    );
  }
  url.hostname = normalizeApplicationDomain(url.hostname);
  return url.origin;
}

export function platformDashboardUrl(deployment: PlatformDeploymentManifest): string | null {
  const url =
    deployment.controlPlane.dashboardUrl ??
    (deployment.controlPlane.dashboardHostname
      ? `https://${deployment.controlPlane.dashboardHostname}`
      : null);
  return url === null ? null : normalizePlatformDashboardUrl(url);
}

export function createPlatformResourceNames(installationSlug: string): PlatformResourceNames {
  const slug = normalizeInstallationSlug(installationSlug);
  const prefix = `void-${slug}`;
  const datasetPrefix = prefix.replaceAll('-', '_');
  return {
    aiGateway: prefix,
    apiWorker: `${prefix}-api`,
    assetsBucket: `${prefix}-assets`,
    cronQueue: `${prefix}-cron-fires`,
    deploymentQueue: `${prefix}-deployments`,
    dashboardWorker: `${prefix}-dashboard`,
    dispatchNamespace: `${prefix}-users`,
    dispatchWorker: `${prefix}-dispatch`,
    emailGatewayWorker: `${prefix}-email-gateway`,
    hyperdrive: `${prefix}-database`,
    isrCacheKv: `${prefix}-isr-cache`,
    legacyAssetsKv: `${prefix}-legacy-assets`,
    logsDataset: `${datasetPrefix}_logs`,
    proxyWorker: `${prefix}-proxy`,
    requestsDataset: `${datasetPrefix}_requests`,
    routingKv: `${prefix}-routing`,
    tailWorker: `${prefix}-tail`,
    usageQueue: `${prefix}-usage-events`,
  };
}

export function createApplicationRoutes(
  application: PlatformDeploymentManifest['application'],
): ReadonlyArray<PlatformApplicationRoute> {
  if (!application.zoneName && application.workersDev) {
    if (application.dedicatedZone) {
      throw new Error('workers.dev cannot use a dedicated-zone catch-all.');
    }
    return [];
  }
  const baseDomain = normalizeApplicationDomain(application.baseDomain);
  const zoneName = normalizeApplicationDomain(application.zoneName);
  if (baseDomain !== zoneName && !baseDomain.endsWith(`.${zoneName}`)) {
    throw new Error(`Application domain ${baseDomain} is not inside zone ${zoneName}.`);
  }
  const routes: Array<PlatformApplicationRoute> = [
    { pattern: `*.${baseDomain}/*`, zoneName },
    { pattern: `*.${baseDomain}`, zoneName },
  ];
  if (application.dedicatedZone) {
    if (baseDomain !== zoneName) {
      throw new Error('A dedicated-zone catch-all requires the application domain to be the zone.');
    }
    routes.push({ pattern: '*/*', zoneName }, { pattern: '*', zoneName });
  }
  return routes;
}

/** Validate application fields read independently from a persisted deployment manifest. */
export function readPlatformApplicationInput(
  value: unknown,
  label = 'application',
): PlatformDeploymentManifestInput['application'] {
  assertRecord(value, label);
  const { baseDomain, dedicatedZone, zoneName, workersDev, zoneId } = value;
  if (dedicatedZone !== undefined && dedicatedZone !== null && typeof dedicatedZone !== 'boolean') {
    throw new Error(`${label}.dedicatedZone must be a boolean.`);
  }
  let identity: PlatformApplication['workersDev'];
  if (workersDev) {
    assertRecord(workersDev, `${label}.workersDev`);
    identity = {
      ...workersDev,
      subdomain: requiredString(workersDev.subdomain, 'workersDev.subdomain'),
      installationId: requiredString(workersDev.installationId, 'workersDev.installationId'),
    };
  }
  return {
    baseDomain: requiredString(baseDomain, `${label}.baseDomain`),
    dedicatedZone: dedicatedZone ?? undefined,
    zoneName: identity && zoneName === '' ? '' : requiredString(zoneName, `${label}.zoneName`),
    ...(identity ? { workersDev: identity } : {}),
    ...(zoneId ? { zoneId: requiredString(zoneId, `${label}.zoneId`) } : {}),
  };
}

export function createPlatformDeploymentManifest(
  input: PlatformDeploymentManifestInput,
): PlatformDeploymentManifest {
  if ((input.emailSharedZoneId === undefined) !== (input.emailSenderDomain === undefined)) {
    throw new Error(
      'Shared email configuration requires both emailSenderDomain and emailSharedZoneId.',
    );
  }
  const installationSlug = normalizeInstallationSlug(input.installationSlug);
  const baseDomain = normalizeApplicationDomain(input.application.baseDomain);
  const workersDev = input.application.workersDev;
  if (
    workersDev &&
    (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workersDev.subdomain) ||
      !/^[a-z0-9][a-z0-9-]{0,80}$/.test(workersDev.installationId))
  ) {
    throw new Error('Invalid workers.dev installation identity.');
  }
  const zoneName =
    workersDev && input.application.zoneName === ''
      ? ''
      : normalizeApplicationDomain(input.application.zoneName);
  if (!zoneName && (!workersDev || baseDomain !== `${workersDev.subdomain}.workers.dev`)) {
    throw new Error('workers.dev application domain must match its account subdomain.');
  }
  const resources = { ...createPlatformResourceNames(installationSlug), ...input.resources };
  const capabilities = { ...CORE_CAPABILITIES, ...input.capabilities };
  if (capabilities.managedBuilds && !capabilities.githubActions) {
    throw new Error('Managed builds require the GitHub Actions capability.');
  }
  if (input.appAccess !== undefined && !isPlatformAppAccess(input.appAccess)) {
    throw new Error('appAccess must be public, platform, or custom.');
  }
  if (input.runtimeLogs !== undefined && input.runtimeLogs !== 'minimal') {
    throw new Error('runtimeLogs must be minimal when set.');
  }
  if (input.storageLocationHint !== undefined && !isR2LocationHint(input.storageLocationHint)) {
    throw new Error('Invalid storageLocationHint.');
  }
  const providers = input.authentication?.providers ?? ['github'];
  if (
    providers.some((provider) => !PLATFORM_LOGIN_KINDS.includes(provider)) ||
    new Set(providers).size !== providers.length
  ) {
    throw new Error('Authentication providers must be unique supported login kinds.');
  }
  const configurable =
    input.authentication?.configurable === true ||
    input.authentication?.accessProtection === true ||
    providers.some((provider) => provider === 'oidc' || provider === 'cloudflare-access');
  if (providers.length === 0) {
    throw new Error('At least one authentication provider is required.');
  }
  if (providers.includes('github') !== capabilities.githubOAuth) {
    throw new Error('The GitHub provider and githubOAuth capability must agree.');
  }
  if (providers.includes('google') !== capabilities.googleOAuth) {
    throw new Error('The Google provider and googleOAuth capability must agree.');
  }
  const dashboardUrl =
    input.controlPlane?.dashboardUrl === undefined
      ? undefined
      : normalizePlatformDashboardUrl(input.controlPlane.dashboardUrl);
  const projectBindings = input.projectBindings && projectBindingCatalog(input.projectBindings);
  for (const resource of projectBindings ?? []) {
    if ('service' in resource && Object.values(resources).includes(resource.service)) {
      throw new Error('A platform Worker cannot be a project binding target.');
    }
  }
  const content: PlatformDeploymentManifestContent = {
    ...(input.appAccess !== undefined ? { appAccess: input.appAccess } : {}),
    application: {
      baseDomain,
      dedicatedZone: input.application.dedicatedZone ?? false,
      zoneName,
      ...(workersDev ? { workersDev: { ...workersDev } } : {}),
      ...(input.application.zoneId
        ? { zoneId: requiredString(input.application.zoneId, 'application.zoneId') }
        : {}),
    },
    authentication: {
      providers: [...providers],
      ...(configurable ? { configurable: true } : {}),
      ...(input.authentication?.accessProtection ? { accessProtection: true } : {}),
    },
    capabilities,
    ...(input.emailSharedZoneId !== undefined
      ? { emailSharedZoneId: requiredString(input.emailSharedZoneId, 'emailSharedZoneId') }
      : {}),
    ...(input.emailSenderDomain !== undefined
      ? { emailSenderDomain: normalizeApplicationDomain(input.emailSenderDomain) }
      : {}),
    controlPlane: {
      ...CONTROL_PLANE_DEFAULTS,
      ...input.controlPlane,
      ...(dashboardUrl !== undefined
        ? {
            dashboardUrl,
            dashboardHostname:
              input.controlPlane?.dashboardHostname ?? new URL(dashboardUrl).hostname,
          }
        : {}),
    },
    displayName: requiredString(input.displayName, 'displayName').trim(),
    installationSlug,
    resources,
    ...(projectBindings?.length ? { projectBindings } : {}),
    ...(input.network
      ? {
          network: {
            outbound: {
              deny: [...new Set(input.network.outbound.deny.map(parsePlatformOutboundDenyEntry))],
            },
          },
        }
      : {}),
    ...(input.runtimeLogs ? { runtimeLogs: input.runtimeLogs } : {}),
    ...(input.storageLocationHint ? { storageLocationHint: input.storageLocationHint } : {}),
  };
  // Last, so the persisted key order stays the same.
  const manifest: PlatformDeploymentManifest = {
    ...content,
    schemaVersion: platformDeploymentSchemaVersion(content),
  };
  createApplicationRoutes(manifest.application);
  for (const [key, value] of Object.entries(manifest.controlPlane)) {
    if (key === 'dashboardUrl') {
      continue;
    }
    if (value !== null) {
      normalizeApplicationDomain(value);
    }
  }
  if (manifest.controlPlane.dashboardUrl) {
    const hostname = new URL(manifest.controlPlane.dashboardUrl).hostname;
    if (manifest.controlPlane.dashboardHostname !== hostname) {
      throw new Error('The dashboard URL and dashboard hostname must agree.');
    }
  }
  for (const [key, value] of Object.entries(manifest.resources)) {
    requiredString(value, `resources.${key}`);
  }
  return manifest;
}

export function parsePlatformDeploymentManifest(value: unknown): PlatformDeploymentManifest {
  assertRecord(value, 'Platform deployment manifest');
  const schemaVersion = value.schemaVersion;
  if (!isPlatformDeploymentSchemaVersion(schemaVersion)) {
    throw new Error(
      `Unsupported platform deployment schema version: ${String(value.schemaVersion)}.`,
    );
  }
  const application = value.application;
  const authentication = value.authentication;
  const rawCapabilities = value.capabilities;
  const controlPlane = value.controlPlane;
  const rawResources = value.resources;
  assertRecord(application, 'application');
  let workersDev: PlatformApplication['workersDev'];
  if (application.workersDev !== undefined) {
    assertRecord(application.workersDev, 'application.workersDev');
    workersDev = {
      subdomain: requiredString(application.workersDev.subdomain, 'workersDev.subdomain'),
      installationId: requiredString(
        application.workersDev.installationId,
        'workersDev.installationId',
      ),
    };
  }
  assertRecord(rawCapabilities, 'capabilities');
  assertRecord(controlPlane, 'controlPlane');
  assertRecord(authentication, 'authentication');
  assertRecord(rawResources, 'resources');
  const capabilities = readPlatformCapabilities(rawCapabilities, 'capabilities');
  let network: PlatformNetworkSettings | undefined;
  if (value.network !== undefined) {
    assertRecord(value.network, 'network');
    assertRecord(value.network.outbound, 'network.outbound');
    const deny = value.network.outbound.deny;
    if (!Array.isArray(deny) || !deny.every((entry) => typeof entry === 'string')) {
      throw new Error('network.outbound.deny must be a list of strings.');
    }
    network = { outbound: { deny } };
  }
  const providers = authentication.providers;
  if (
    !Array.isArray(providers) ||
    !providers.every((provider: unknown): provider is PlatformLoginKind =>
      isPlatformLoginKind(provider),
    )
  ) {
    throw new Error('authentication.providers must contain only github or google.');
  }
  if (authentication.accessProtection !== undefined && authentication.accessProtection !== true) {
    throw new Error('Configurable authentication requires deployment schema version 3.');
  }
  const appAccess = isPlatformAppAccess(value.appAccess) ? value.appAccess : undefined;
  if (value.appAccess !== undefined && appAccess === undefined) {
    throw new Error(
      'Guided app access requires deployment schema version 4 and a valid appAccess choice.',
    );
  }
  if (authentication.configurable !== undefined && authentication.configurable !== true) {
    throw new Error('Invalid configurable authentication flag.');
  }
  if (value.runtimeLogs !== undefined && value.runtimeLogs !== 'minimal') {
    throw new Error('Minimal runtime logs require deployment schema version 5.');
  }
  const storageLocationHint = isR2LocationHint(value.storageLocationHint)
    ? value.storageLocationHint
    : undefined;
  if (value.storageLocationHint !== undefined && storageLocationHint === undefined) {
    throw new Error(
      'storageLocationHint requires deployment schema version 6 and a valid R2 location hint.',
    );
  }
  const resourceDefaults = createPlatformResourceNames(
    requiredString(value.installationSlug, 'installationSlug'),
  );
  const resources = Object.fromEntries(
    Object.keys(resourceDefaults).map((key) => [
      key,
      requiredString(
        rawResources[key] ??
          (key === 'emailGatewayWorker' || key === 'deploymentQueue'
            ? resourceDefaults[key]
            : undefined),
        `resources.${key}`,
      ),
    ]),
  );
  const readHostname = (
    key: 'apiHostname' | 'dashboardHostname' | 'proxyHostname',
  ): string | null => {
    const hostname = controlPlane[key];
    return hostname === null ? null : requiredString(hostname, `controlPlane.${key}`);
  };
  const manifest = createPlatformDeploymentManifest({
    ...(appAccess === undefined ? {} : { appAccess }),
    application: {
      baseDomain: requiredString(application.baseDomain, 'application.baseDomain'),
      dedicatedZone: application.dedicatedZone === true,
      zoneName:
        workersDev && application.zoneName === ''
          ? ''
          : requiredString(application.zoneName, 'application.zoneName'),
      ...(workersDev ? { workersDev } : {}),
      ...(typeof application.zoneId === 'string' ? { zoneId: application.zoneId } : {}),
    },
    authentication: {
      providers,
      ...(authentication.configurable === true ? { configurable: true } : {}),
      ...(authentication.accessProtection === true ? { accessProtection: true } : {}),
    },
    capabilities,
    ...(value.emailSharedZoneId !== undefined
      ? { emailSharedZoneId: requiredString(value.emailSharedZoneId, 'emailSharedZoneId') }
      : {}),
    ...(value.emailSenderDomain !== undefined
      ? { emailSenderDomain: requiredString(value.emailSenderDomain, 'emailSenderDomain') }
      : {}),
    controlPlane: {
      apiHostname: readHostname('apiHostname'),
      dashboardHostname: readHostname('dashboardHostname'),
      ...(controlPlane.dashboardUrl !== undefined
        ? { dashboardUrl: requiredString(controlPlane.dashboardUrl, 'controlPlane.dashboardUrl') }
        : {}),
      proxyHostname: readHostname('proxyHostname'),
    },
    displayName: requiredString(value.displayName, 'displayName'),
    installationSlug: requiredString(value.installationSlug, 'installationSlug'),
    resources,
    ...(value.projectBindings !== undefined
      ? { projectBindings: projectBindingCatalog(value.projectBindings) }
      : {}),
    ...(network ? { network } : {}),
    ...(value.runtimeLogs === 'minimal' ? { runtimeLogs: 'minimal' as const } : {}),
    ...(storageLocationHint === undefined ? {} : { storageLocationHint }),
  });
  // Each version from 2 belongs to one entry, so this holds exactly when the stored version
  // is the one the content needs.
  assertPlatformDeploymentSchemaVersion(manifest, schemaVersion);
  return manifest;
}
