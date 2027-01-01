import type { PlatformRuntimeProtocol } from './installer.ts';
import type { PlatformCapabilities, PlatformDeploymentManifestContent } from './manifest.ts';
import { tableKeys } from './validate.ts';

/** A `void platform` command that can turn a feature on. */
export type PlatformFeatureCommand = 'install' | 'upgrade' | 'repair';

/** The CLI flag that turns a feature on. Omitting it keeps the saved setting. */
export type PlatformFeatureFlag = Readonly<{
  name: `--${string}`;
  commands: ReadonlyArray<PlatformFeatureCommand>;
}>;

/** A field of the API's deploy `/capabilities` response that reports a capability. */
export type PlatformDeployCapability =
  | 'aiSearch'
  | 'analyticsEngine'
  | 'artifacts'
  | 'flagship'
  | 'images'
  | 'media'
  | 'pipelines'
  | 'vectorize'
  | 'dynamicWorkers'
  | 'workersAi';

/** A permission group on the token-creation page, by its key in Cloudflare's dashboard. */
export type PlatformTokenPermission = Readonly<{ key: string; type: 'edit' | 'read' | 'purge' }>;

/**
 * The runtime protocol a feature needs, and the error when the chosen runtime lacks it. Rolling
 * back says `rollback` instead when the way out differs from installing or upgrading. `null`
 * allows the rollback, because what already works keeps working on the older runtime.
 */
export type PlatformFeatureRuntimeRequirement = Readonly<{
  protocol: PlatformRuntimeProtocol;
  unsupported: string;
  rollback?: string | null;
}>;

/** What every entry of `PLATFORM_FEATURES` and `PLATFORM_DEPLOYMENT_SETTINGS` declares. */
type PlatformDeploymentEntry = Readonly<{
  /**
   * The deployment schema version that introduced the entry. A document that enables it must
   * have at least this version, and a document at exactly this version must enable it, so an
   * older CLI refuses the document instead of silently dropping the entry.
   */
  schemaVersion: PlatformDeploymentSchemaVersion;
  runtime?: PlatformFeatureRuntimeRequirement;
}>;

/**
 * Every deployment schema version this source reads and writes. Versions from 2 each belong to
 * one `PLATFORM_FEATURES` or `PLATFORM_DEPLOYMENT_SETTINGS` entry.
 */
export type PlatformDeploymentSchemaVersion =
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15
  | 16
  | 17
  | 18
  | 19;

/** An installation capability: a `capabilities.<name>` boolean in the deployment manifest. */
export type PlatformFeature = PlatformDeploymentEntry &
  Readonly<{
    /** Names the feature in the list `void platform status` prints. */
    title: string;
    /** Names the feature in API errors, such as `This Void platform does not enable …`. */
    label: string;
    /** Value on a new installation. */
    default: boolean;
    /** Value on hosted Void Cloud, whose API runs without `PLATFORM_CAPABILITIES`. */
    hosted: boolean;
    /** The capability mirrors this login provider, so it changes with authentication. */
    loginProvider?: 'github' | 'google';
    flag?: PlatformFeatureFlag;
    /** Permission groups the runtime token needs while the feature is on. */
    runtimeTokenPermissions?: ReadonlyArray<PlatformTokenPermission>;
    /**
     * The permission, as Cloudflare's dashboard names it, that the CLI checks on the saved runtime
     * token before turning the feature on in an existing installation.
     */
    runtimeTokenCheck?: string;
    /** The field of the API's deploy `/capabilities` response that reports the capability. */
    deployCapability?: PlatformDeployCapability;
    /** The docs page with an administrator's steps, when the command alone isn't enough. */
    guide?: `https://void.cloud/guide/${string}`;
  }>;

/** A deployment manifest setting that is not a capability but moves the schema version. */
export type PlatformDeploymentSetting = PlatformDeploymentEntry &
  Readonly<{
    /** The manifest field, named in schema version errors. */
    field: string;
    enabled(deployment: PlatformDeploymentManifestContent): boolean;
  }>;

const CONTAINERS_PERMISSIONS: ReadonlyArray<PlatformTokenPermission> = [
  { key: 'containers', type: 'edit' },
  { key: 'cloudchamber', type: 'edit' },
];

/**
 * One entry per installation capability. Key order is the order capabilities are written to the
 * deployment manifest, so it must not change.
 */
export const PLATFORM_FEATURES: Readonly<Record<keyof PlatformCapabilities, PlatformFeature>> = {
  ai: {
    title: 'AI',
    label: 'Workers AI',
    default: true,
    hosted: true,
    schemaVersion: 1,
    deployCapability: 'workersAi',
  },
  customDomains: {
    title: 'Custom domains',
    label: 'custom domains',
    default: false,
    hosted: true,
    schemaVersion: 1,
    flag: {
      name: '--custom-domains',
      commands: ['install', 'upgrade', 'repair'],
    },
    runtimeTokenPermissions: [{ key: 'ssl_and_certificates', type: 'edit' }],
    runtimeTokenCheck:
      'Zone → SSL and Certificates → Edit and, unless the zone is dedicated, Zone → Workers Routes → Edit on the application zone',
    guide: 'https://void.cloud/guide/platform/installation/domains#project-custom-domains',
  },
  email: {
    title: 'Email',
    label: 'email',
    default: false,
    hosted: true,
    schemaVersion: 1,
    // Email domain setup and destination consent use the runtime token.
    runtimeTokenPermissions: [
      { key: 'zone', type: 'read' },
      { key: 'zone_settings', type: 'edit' },
      { key: 'email_routing_address', type: 'edit' },
      { key: 'email_routing_rule', type: 'edit' },
      { key: 'email_sending', type: 'edit' },
    ],
    guide: 'https://void.cloud/guide/platform/installation/credentials#enable-email',
  },
  githubActions: {
    title: 'GitHub Actions',
    label: 'GitHub Actions',
    default: false,
    hosted: true,
    schemaVersion: 1,
  },
  githubOAuth: {
    title: 'GitHub sign-in',
    label: 'GitHub sign-in',
    default: true,
    hosted: true,
    schemaVersion: 1,
    loginProvider: 'github',
  },
  googleOAuth: {
    title: 'Google sign-in',
    label: 'Google sign-in',
    default: false,
    hosted: true,
    schemaVersion: 1,
    loginProvider: 'google',
  },
  managedBuilds: {
    title: 'Managed builds',
    label: 'managed builds',
    default: false,
    hosted: true,
    schemaVersion: 1,
  },
  sandbox: {
    title: 'Sandboxes',
    label: 'sandbox deployments',
    default: false,
    hosted: true,
    schemaVersion: 1,
    runtimeTokenPermissions: CONTAINERS_PERMISSIONS,
  },
  securityAudits: {
    title: 'Security audits',
    label: 'security audits',
    default: false,
    // The admin Security page turns scanning on (Scan defaults to Off).
    hosted: true,
    schemaVersion: 7,
    runtime: {
      protocol: 'securityAudits',
      unsupported:
        'This platform runtime does not include security audits. Use a current packaged runtime, or leave out --security-audits.',
    },
    flag: {
      name: '--security-audits',
      commands: ['install', 'upgrade', 'repair'],
    },
    // The scanner runs on Containers, as Sandbox does.
    runtimeTokenPermissions: CONTAINERS_PERMISSIONS,
  },
  flagship: {
    title: 'Feature flags',
    label: 'feature flags',
    default: false,
    hosted: false,
    schemaVersion: 8,
    runtime: {
      protocol: 'flagship',
      unsupported: 'Feature flags are enabled. Choose a runtime that supports them.',
    },
    deployCapability: 'flagship',
  },
  images: {
    title: 'Images',
    label: 'Cloudflare Images',
    default: false,
    hosted: false,
    schemaVersion: 9,
    runtime: {
      protocol: 'images',
      unsupported: 'Cloudflare Images is enabled. Choose a runtime that supports it.',
    },
    flag: {
      name: '--images',
      commands: ['install', 'upgrade', 'repair'],
    },
    deployCapability: 'images',
  },
  artifacts: {
    title: 'Artifacts',
    label: 'Cloudflare Artifacts',
    default: false,
    hosted: false,
    schemaVersion: 11,
    runtime: {
      protocol: 'cloudflareArtifacts',
      unsupported: 'Cloudflare Artifacts is enabled. Choose a runtime that supports it.',
    },
    flag: {
      name: '--artifacts',
      commands: ['install', 'upgrade', 'repair'],
    },
    // Account → Artifacts → Write has no short key. Project deletion and transfer delete
    // repositories and revoke tokens with the runtime token.
    runtimeTokenPermissions: [{ key: 'f9e1ba803b8d4d52b4d4184825b07a28', type: 'edit' }],
    runtimeTokenCheck: 'Account → Artifacts → Write',
    deployCapability: 'artifacts',
  },
  aiSearch: {
    title: 'AI Search',
    label: 'AI Search',
    default: false,
    hosted: false,
    schemaVersion: 12,
    runtime: {
      protocol: 'aiSearch',
      unsupported: 'AI Search is enabled. Choose a runtime that supports it.',
    },
    flag: {
      name: '--ai-search',
      commands: ['install', 'upgrade', 'repair'],
    },
    // Account → AI Search → Write has no short key. Deploys create each project's namespace and
    // project deletion removes it with the runtime token.
    runtimeTokenPermissions: [{ key: '384a77ea7c2e47d898715dc6a064f3f4', type: 'edit' }],
    runtimeTokenCheck: 'Account → AI Search → Write',
    deployCapability: 'aiSearch',
  },
  analyticsEngine: {
    title: 'Analytics Engine',
    label: 'Analytics Engine',
    default: false,
    hosted: false,
    schemaVersion: 13,
    runtime: {
      protocol: 'analyticsEngine',
      unsupported: 'Analytics Engine is enabled. Choose a runtime that supports it.',
    },
    flag: {
      name: '--analytics-engine',
      commands: ['install', 'upgrade', 'repair'],
    },
    deployCapability: 'analyticsEngine',
  },
  media: {
    title: 'Media Transformations',
    label: 'Media Transformations',
    default: false,
    hosted: false,
    schemaVersion: 14,
    runtime: {
      protocol: 'media',
      unsupported: 'Media Transformations is enabled. Choose a runtime that supports it.',
    },
    flag: {
      name: '--media',
      commands: ['install', 'upgrade', 'repair'],
    },
    deployCapability: 'media',
  },
  // A method of the Workers AI binding, so no deploy asks for it.
  webSearch: {
    title: 'Web Search',
    label: 'Web Search',
    default: false,
    hosted: false,
    schemaVersion: 15,
    runtime: {
      protocol: 'webSearch',
      unsupported: 'Web Search is enabled. Choose a runtime that supports it.',
    },
    flag: {
      name: '--web-search',
      commands: ['install', 'upgrade', 'repair'],
    },
  },
  dynamicWorkers: {
    title: 'Dynamic Workers',
    label: 'Dynamic Workers',
    default: false,
    hosted: false,
    schemaVersion: 16,
    runtime: {
      protocol: 'dynamicWorkers',
      unsupported: 'Dynamic Workers are enabled. Choose a runtime that supports them.',
    },
    flag: {
      name: '--dynamic-workers',
      commands: ['install', 'upgrade', 'repair'],
    },
    deployCapability: 'dynamicWorkers',
  },
  vectorize: {
    title: 'Vectorize',
    label: 'Vectorize',
    default: false,
    hosted: false,
    schemaVersion: 18,
    runtime: {
      protocol: 'vectorize',
      unsupported: 'Vectorize is enabled. Choose a runtime that supports it.',
    },
    flag: {
      name: '--vectorize',
      commands: ['install', 'upgrade', 'repair'],
    },
    // Account → Vectorize → Write. Deploys create indexes and project deletion removes them.
    runtimeTokenPermissions: [{ key: '64156ba5be47441096c83c7fc17c488b', type: 'edit' }],
    runtimeTokenCheck: 'Account → Vectorize → Write',
    deployCapability: 'vectorize',
  },
  pipelines: {
    title: 'Basin Pipelines',
    label: 'Basin Pipelines',
    default: false,
    hosted: false,
    schemaVersion: 19,
    runtime: {
      protocol: 'pipelines',
      unsupported: 'Basin Pipelines are enabled. Choose a runtime that supports them.',
    },
    flag: {
      name: '--pipelines',
      commands: ['install', 'upgrade', 'repair'],
    },
    // Account → Pipelines → Write. Deploys create each pipeline and project deletion removes it.
    runtimeTokenPermissions: [{ key: 'e34111af393449539859485aa5ddd5bd', type: 'edit' }],
    runtimeTokenCheck: 'Account → Pipelines → Write',
    deployCapability: 'pipelines',
  },
};

/** A deployment manifest setting that introduced a schema version. */
export type PlatformDeploymentSettingName =
  | 'workersDev'
  | 'configurable'
  | 'appAccess'
  | 'runtimeLogs'
  | 'storageLocationHint'
  | 'projectBindings'
  | 'network'
  | 'customDomainRoutes';

/**
 * Deployment manifest settings that each introduced a schema version but aren't capabilities,
 * so they have no flag or hosted default.
 */
export const PLATFORM_DEPLOYMENT_SETTINGS: Readonly<
  Record<PlatformDeploymentSettingName, PlatformDeploymentSetting>
> = {
  workersDev: {
    field: 'application.workersDev',
    schemaVersion: 2,
    enabled: (deployment: PlatformDeploymentManifestContent) =>
      deployment.application.workersDev !== undefined,
    runtime: {
      protocol: 'applicationRoutingVersion',
      unsupported:
        'This runtime does not support workers.dev application routing. Use a current platform runtime.',
    },
  },
  configurable: {
    field: 'authentication.configurable',
    schemaVersion: 3,
    enabled: (deployment: PlatformDeploymentManifestContent) =>
      deployment.authentication.configurable === true,
  },
  appAccess: {
    field: 'appAccess',
    schemaVersion: 4,
    enabled: (deployment: PlatformDeploymentManifestContent) => deployment.appAccess !== undefined,
    runtime: {
      protocol: 'appAccessSetup',
      unsupported: 'This runtime does not support the installation’s app access setup.',
    },
  },
  runtimeLogs: {
    field: 'runtimeLogs',
    schemaVersion: 5,
    enabled: (deployment: PlatformDeploymentManifestContent) =>
      deployment.runtimeLogs !== undefined,
    runtime: {
      protocol: 'runtimeLogs',
      unsupported:
        'This platform runtime cannot keep runtime logs minimal. Upgrade Void or use a current platform runtime.',
      rollback:
        'The rollback target cannot keep runtime logs minimal. Run `void platform upgrade --runtime-logs full` first, then roll back.',
    },
  },
  storageLocationHint: {
    field: 'storageLocationHint',
    schemaVersion: 6,
    enabled: (deployment: PlatformDeploymentManifestContent) =>
      deployment.storageLocationHint !== undefined,
    runtime: {
      protocol: 'storageLocationHint',
      unsupported:
        'This runtime cannot apply the storage location hint. Upgrade Void or use a current platform runtime.',
      rollback:
        'The rollback target cannot apply the storage location hint. Run `void platform upgrade --storage-location automatic` first, then roll back.',
    },
  },
  projectBindings: {
    field: 'projectBindings',
    schemaVersion: 17,
    enabled: (deployment: PlatformDeploymentManifestContent) =>
      deployment.projectBindings !== undefined,
    runtime: {
      protocol: 'projectBindings',
      unsupported: 'Choose a platform runtime that supports project bindings.',
    },
  },
  network: {
    field: 'network',
    schemaVersion: 10,
    enabled: (deployment: PlatformDeploymentManifestContent) => deployment.network !== undefined,
    runtime: {
      protocol: 'outboundPolicy',
      unsupported: 'The outbound network policy is on. Choose a runtime that supports it.',
    },
  },
  /** Follows from `capabilities.customDomains` and the zone, so it has no field of its own. */
  customDomainRoutes: {
    field: 'capabilities.customDomains',
    schemaVersion: 1,
    enabled: (deployment: PlatformDeploymentManifestContent) =>
      platformCustomDomainZone(deployment) !== null,
    runtime: {
      protocol: 'customDomainRoutes',
      unsupported:
        'Custom domains are on, but this runtime does not create Workers routes for them. Choose a newer runtime. If the platform was rolled back, this ends the rollback.',
      rollback: null,
    },
  },
};

export type PlatformCapabilityName = keyof PlatformCapabilities;

export const PLATFORM_CAPABILITY_NAMES: ReadonlyArray<PlatformCapabilityName> =
  tableKeys(PLATFORM_FEATURES);

/** One value per capability, built in table order. */
export function mapPlatformCapabilities<T>(
  read: (name: PlatformCapabilityName) => T,
): Record<PlatformCapabilityName, T> {
  const values: Partial<Record<PlatformCapabilityName, T>> = {};
  for (const name of PLATFORM_CAPABILITY_NAMES) {
    values[name] = read(name);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The loop sets every capability name.
  return values as Record<PlatformCapabilityName, T>;
}

/** One schema-versioned entry, read uniformly for versioning and runtime checks. */
type PlatformDeploymentRequirement = Readonly<{
  /** Names the entry in schema version errors. */
  field: string;
  schemaVersion: PlatformDeploymentSchemaVersion;
  runtime?: PlatformFeatureRuntimeRequirement;
  enabled(deployment: PlatformDeploymentManifestContent): boolean;
}>;

function deploymentRequirements(): ReadonlyArray<PlatformDeploymentRequirement> {
  const requirements: Array<PlatformDeploymentRequirement> = [];
  for (const name of PLATFORM_CAPABILITY_NAMES) {
    const feature = PLATFORM_FEATURES[name];
    requirements.push({
      field: `capabilities.${name}`,
      schemaVersion: feature.schemaVersion,
      ...(feature.runtime ? { runtime: feature.runtime } : {}),
      enabled: (deployment: PlatformDeploymentManifestContent) =>
        deployment.capabilities[name] === true,
    });
  }
  requirements.push(...Object.values(PLATFORM_DEPLOYMENT_SETTINGS));
  return requirements;
}

const PLATFORM_DEPLOYMENT_REQUIREMENTS = deploymentRequirements();

/** The newest deployment schema version this source writes. */
export const PLATFORM_DEPLOYMENT_LATEST_SCHEMA_VERSION: PlatformDeploymentSchemaVersion =
  PLATFORM_DEPLOYMENT_REQUIREMENTS.reduce<PlatformDeploymentSchemaVersion>(
    (latest, entry) => (entry.schemaVersion > latest ? entry.schemaVersion : latest),
    1,
  );

/** A schema version from 1 to the newest this source writes. */
export function isPlatformDeploymentSchemaVersion(
  value: unknown,
): value is PlatformDeploymentSchemaVersion {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= PLATFORM_DEPLOYMENT_LATEST_SCHEMA_VERSION
  );
}

/** The schema version a deployment manifest needs: the newest entry it enables. */
export function platformDeploymentSchemaVersion(
  deployment: PlatformDeploymentManifestContent,
): PlatformDeploymentSchemaVersion {
  let version: PlatformDeploymentSchemaVersion = 1;
  for (const entry of PLATFORM_DEPLOYMENT_REQUIREMENTS) {
    if (entry.schemaVersion > version && entry.enabled(deployment)) {
      version = entry.schemaVersion;
    }
  }
  return version;
}

/**
 * Refuses a stored schema version that differs from the one the content needs. An entry
 * enabled below its version would be dropped by an older CLI, and a version whose own entry is
 * off is not one this source writes.
 */
export function assertPlatformDeploymentSchemaVersion(
  deployment: PlatformDeploymentManifestContent,
  storedVersion: PlatformDeploymentSchemaVersion,
): void {
  for (const entry of PLATFORM_DEPLOYMENT_REQUIREMENTS) {
    const enabled = entry.enabled(deployment);
    if (enabled && storedVersion < entry.schemaVersion) {
      throw new Error(`${entry.field} requires deployment schema version ${entry.schemaVersion}.`);
    }
    // Version 1 is the baseline that every capability of the first schema shares.
    if (!enabled && entry.schemaVersion > 1 && storedVersion === entry.schemaVersion) {
      throw new Error(`Deployment schema version ${storedVersion} requires ${entry.field}.`);
    }
  }
}

/**
 * The first runtime requirement the deployment needs and the runtime lacks, or `undefined`
 * when the runtime serves every enabled feature and setting. `rollback` leaves out the
 * requirements that a rollback doesn't have.
 */
export function unsupportedPlatformRuntimeRequirement(
  deployment: PlatformDeploymentManifestContent,
  runtime: Readonly<Partial<Record<PlatformRuntimeProtocol, 1>>>,
  rollback = false,
): PlatformFeatureRuntimeRequirement | undefined {
  for (const entry of PLATFORM_DEPLOYMENT_REQUIREMENTS) {
    if (
      entry.runtime &&
      runtime[entry.runtime.protocol] !== 1 &&
      !(rollback && entry.runtime.rollback === null) &&
      entry.enabled(deployment)
    ) {
      return entry.runtime;
    }
  }
  return undefined;
}

/** Capabilities that change only with authentication; resumed plans must keep them. */
export function isPlatformLoginCapability(name: PlatformCapabilityName): boolean {
  const feature = PLATFORM_FEATURES[name];
  return feature.loginProvider !== undefined;
}

/** Capabilities with a CLI flag, in table order. */
export const PLATFORM_FLAG_FEATURES: ReadonlyArray<
  Readonly<{ capability: PlatformCapabilityName; flag: PlatformFeatureFlag }>
> = PLATFORM_CAPABILITY_NAMES.flatMap((capability) => {
  const feature = PLATFORM_FEATURES[capability];
  return feature.flag ? [{ capability, flag: feature.flag }] : [];
});

/**
 * Why a request for a feature that is off failed, and how an administrator turns it on. An
 * installation that has no command or guide for the feature, and Void Cloud, only say that it's off.
 */
export function platformFeatureOffMessage(
  name: PlatformCapabilityName,
  installationId: string | undefined,
): string {
  const { label, flag, guide } = PLATFORM_FEATURES[name];
  const off = `This Void platform does not enable ${label}.`;
  if (!installationId) {
    return off;
  }
  // An upgrade turns Sandbox on without a flag.
  const upgrade = flag ? ` ${flag.name}` : name === 'sandbox' ? '' : undefined;
  return [
    off,
    ...(upgrade === undefined
      ? []
      : [
          `A platform administrator can turn this on with \`void platform upgrade ${installationId}${upgrade}\`.`,
        ]),
    ...(guide && upgrade === undefined ? ['A platform administrator can turn this on.'] : []),
    ...(guide ? [`Instructions: ${guide}`] : []),
  ].join(' ');
}

/**
 * The zone where the API creates a Workers route for each custom domain. It's null when custom
 * domains are off, and for a dedicated zone, where one route sends every request to the router.
 */
export function platformCustomDomainZone(
  deployment: Pick<PlatformDeploymentManifestContent, 'application' | 'capabilities'>,
): string | null {
  const { application, capabilities } = deployment;
  return capabilities.customDomains && !application.dedicatedZone && application.zoneName
    ? application.zoneName
    : null;
}

/**
 * Runtime token permission groups the enabled capabilities need, once each, in table order.
 * `customDomainZone` is what `platformCustomDomainZone` returned for the deployment.
 */
export function platformRuntimeTokenPermissions(
  capabilities: PlatformCapabilities,
  customDomainZone: string | null = null,
): ReadonlyArray<PlatformTokenPermission> {
  const permissions = new Map<string, PlatformTokenPermission>();
  for (const name of PLATFORM_CAPABILITY_NAMES) {
    const feature = PLATFORM_FEATURES[name];
    if (!capabilities[name]) {
      continue;
    }
    for (const permission of feature.runtimeTokenPermissions ?? []) {
      permissions.set(`${permission.key}:${permission.type}`, permission);
    }
  }
  if (customDomainZone) {
    permissions.set('workers_routes:edit', { key: 'workers_routes', type: 'edit' });
  }
  return [...permissions.values()];
}
