import type { DeployManifest } from '@void/deploy-core';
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

/** A permission of the runtime token, and the Cloudflare read that shows whether the token has it. */
export type PlatformTokenCheck = Readonly<{
  /** The permission, as Cloudflare's dashboard names it. */
  permission: string;
  scope: 'account' | 'zone';
  /**
   * The path to read, below the account or zone. `worker-routes` is the check that
   * `assertWorkerRoutesWritable` makes instead of a read.
   */
  read: `/${string}` | 'worker-routes';
  /**
   * What else the read shows that keeps the feature off: that it returns an entry (`found`), or
   * fails with this Cloudflare error code, which isn't about the permission. An install or upgrade
   * only stops for `found`.
   */
  refuse?: Readonly<{ when: 'found' | number; message: string }>;
  /**
   * `feature` leaves the check out of installs and upgrades. Sandboxes are on after an install,
   * and an account without Containers can still install a platform.
   */
  only?: 'feature';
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

/**
 * When turning a feature off applies: to every request within about a minute (`now`), to the next
 * deploy or rollback that uses it, or only to domains that aren't added yet.
 */
export type PlatformFeatureWhenOff = Readonly<{
  applies: 'now' | 'next-deploy' | 'new-domains';
  /** What projects stop doing within a minute, such as `getting images`. Only for `now`. */
  stops?: string;
  /** Why live apps stop too: what the platform does for them. */
  because?: string;
  /** What stays, and what an administrator has to keep. */
  keeps: string;
}>;

/** A card of the Features page. */
export type PlatformFeatureGroup = 'ai' | 'code' | 'media' | 'domains';

/** An installation capability: a `capabilities.<name>` boolean in the deployment manifest. */
export type PlatformFeature = PlatformDeploymentEntry &
  Readonly<{
    /** Names the feature in the list `void platform status` prints. */
    title: string;
    /** The title is a plural, so messages say `are` and `them`. */
    plural?: true;
    /**
     * `switch`: `void platform feature` turns it on and off, and the installation record holds the
     * setting. The Workers of an installed platform read any other feature from their variable,
     * because it needs bindings or accounts that only an upgrade sets up.
     */
    change?: 'switch';
    /** The card of the Features page that lists the feature. */
    group?: PlatformFeatureGroup;
    /** What the feature gives projects, in one line. */
    summary?: string;
    /** The feature this one is a part of. While that one is off, this one doesn't work either. */
    partOf?: keyof PlatformCapabilities;
    /** What using it costs, when it isn't billed to the platform's account by use. */
    cost?: string;
    /** It works only on the Workers Paid plan. */
    needsWorkersPaid?: true;
    /** Plans limit how much a project can use. */
    planLimit?: true;
    /** How many projects can use it. */
    projectLimit?: string;
    /** What else to know before turning it on. */
    warning?: string;
    /** What turning a `switch` feature off does. */
    whenOff?: PlatformFeatureWhenOff;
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
    /** What the runtime token has to be allowed before the feature can be turned on. */
    tokenChecks?: ReadonlyArray<PlatformTokenCheck>;
    /** Other permissions it needs, as Cloudflare's dashboard names them, that no check can show. */
    uncheckedPermissions?: ReadonlyArray<string>;
    /**
     * The permission that the CLI checked before `tokenChecks`, as Cloudflare's dashboard names it.
     *
     * @deprecated Use `tokenChecks`.
     */
    runtimeTokenCheck?: string;
    /** The deploy manifest's binding, or `sandbox`, that only a platform with the feature accepts. */
    deployBinding?: keyof DeployManifest['bindings'] | 'sandbox';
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

const CONTAINERS_CHECKS: ReadonlyArray<PlatformTokenCheck> = [
  {
    permission: 'Account → Containers → Edit',
    scope: 'account',
    read: '/containers/applications',
    only: 'feature',
  },
];

/**
 * One entry per installation capability. Key order is the order capabilities are written to the
 * deployment manifest, so it must not change.
 */
export const PLATFORM_FEATURES: Readonly<Record<keyof PlatformCapabilities, PlatformFeature>> = {
  ai: {
    title: 'AI',
    group: 'ai',
    summary: 'Workers AI models for every project',
    change: 'switch',
    planLimit: true,
    whenOff: {
      applies: 'now',
      stops: 'getting answers from AI models',
      because: 'The platform sends each call for them.',
      keeps: 'Nothing is deleted. Turning it on again brings it back.',
    },
    label: 'Workers AI',
    default: true,
    hosted: true,
    schemaVersion: 1,
    deployBinding: 'workersAi',
    deployCapability: 'workersAi',
  },
  customDomains: {
    title: 'Custom domains',
    plural: true,
    group: 'domains',
    summary: 'Projects add domains such as wiki.corp.example',
    change: 'switch',
    cost: '100 domains are included, then $0.10 a month each',
    whenOff: {
      applies: 'new-domains',
      keeps: 'Existing domains keep working, and projects can remove them.',
    },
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
    tokenChecks: [
      {
        permission: 'Zone → SSL and Certificates → Edit',
        scope: 'zone',
        read: '/custom_hostnames?per_page=1',
        // "No quota has been allocated for this zone", with HTTP 403 like a missing permission.
        refuse: {
          when: 1404,
          message:
            "Cloudflare for SaaS isn't on for the platform's zone. Turn it on in the Cloudflare dashboard under SSL/TLS → Custom Hostnames, then try again.",
        },
      },
      { permission: 'Zone → Workers Routes → Edit', scope: 'zone', read: 'worker-routes' },
    ],
    guide: 'https://void.cloud/guide/platform/installation/domains#project-custom-domains',
  },
  email: {
    title: 'Email',
    group: 'domains',
    summary: 'Needs a mail domain and an upgrade',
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
    plural: true,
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
    plural: true,
    label: 'managed builds',
    default: false,
    hosted: true,
    schemaVersion: 1,
  },
  sandbox: {
    title: 'Sandboxes',
    plural: true,
    group: 'code',
    summary: 'Containers that run commands for an app',
    change: 'switch',
    planLimit: true,
    needsWorkersPaid: true,
    whenOff: {
      applies: 'now',
      stops: 'starting sandboxes',
      keeps: 'Snapshots stay. They work again when you turn them on.',
    },
    deployBinding: 'sandbox',
    label: 'sandbox deployments',
    default: false,
    hosted: true,
    schemaVersion: 1,
    runtimeTokenPermissions: CONTAINERS_PERMISSIONS,
    tokenChecks: CONTAINERS_CHECKS,
    uncheckedPermissions: ['Account → Cloudchamber → Edit'],
  },
  securityAudits: {
    title: 'Security audits',
    plural: true,
    group: 'code',
    summary: 'Scans each deploy',
    change: 'switch',
    needsWorkersPaid: true,
    planLimit: true,
    warning: 'It scans nothing until you choose a scan mode in Security.',
    whenOff: { applies: 'now', stops: 'getting scanned', keeps: 'Findings stay.' },
    label: 'security audits',
    default: false,
    // The admin Security page turns scanning on (Scan defaults to Off).
    hosted: true,
    schemaVersion: 7,
    runtime: {
      protocol: 'securityAudits',
      unsupported:
        'This platform runtime does not include security audits. Use a current packaged runtime, or leave out --security-audits.',
      // Turning them off doesn't help: the API Worker keeps their Durable Object class.
      rollback:
        'The rollback target predates security audits and cannot replace this installation. Roll forward to a runtime with security audits instead.',
    },
    flag: {
      name: '--security-audits',
      commands: ['install', 'upgrade', 'repair'],
    },
    // The scanner runs on Containers, as Sandbox does.
    runtimeTokenPermissions: CONTAINERS_PERMISSIONS,
    tokenChecks: CONTAINERS_CHECKS,
    uncheckedPermissions: ['Account → Cloudchamber → Edit'],
  },
  flagship: {
    title: 'Feature flags',
    plural: true,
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
    plural: true,
    group: 'media',
    summary: 'Resize and convert images on request',
    change: 'switch',
    planLimit: true,
    whenOff: {
      applies: 'now',
      stops: 'getting images',
      because: 'Void resizes and converts their images, so live apps stop showing them.',
      keeps: 'Nothing is deleted. They work again when you turn them on.',
    },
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
    deployBinding: 'images',
    deployCapability: 'images',
  },
  artifacts: {
    title: 'Artifacts',
    plural: true,
    group: 'media',
    summary: 'Git repositories an app can create',
    change: 'switch',
    warning:
      'Workers Free includes 1,000 operations a day for all projects together, so use it with Workers Paid.',
    whenOff: {
      applies: 'next-deploy',
      keeps:
        'No repository is deleted, and Cloudflare keeps billing for them. Deleting a project still deletes its repositories, so keep the token’s permission.',
    },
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
    tokenChecks: [
      {
        permission: 'Account → Artifacts → Write',
        scope: 'account',
        read: '/artifacts/namespaces?limit=1',
      },
    ],
    deployBinding: 'artifacts',
    deployCapability: 'artifacts',
  },
  aiSearch: {
    title: 'AI Search',
    group: 'ai',
    summary: 'Search over a project’s own files and pages',
    change: 'switch',
    projectLimit: '100 projects at most, one namespace each.',
    warning:
      'A project that uses it can also call any AI Gateway in the account, outside its AI limit.',
    whenOff: {
      applies: 'next-deploy',
      keeps:
        'No index is deleted, and Cloudflare keeps billing for them. Deleting a project still deletes its indexes, so keep the token’s permission.',
    },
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
    tokenChecks: [
      {
        permission: 'Account → AI Search → Write',
        scope: 'account',
        read: '/ai-search/namespaces?per_page=1',
      },
      {
        permission: 'Account → AI Search → Write',
        scope: 'account',
        read: '/ai-search/tokens?per_page=1',
        // Projects hold their namespace binding directly, and `create({ type: 'r2', source })` reads
        // any bucket in the account through the account's service token.
        refuse: {
          when: 'found',
          message:
            'This Cloudflare account has an AI Search service token, which lets every project that binds AI Search index any R2 bucket in the account, including other projects’ files. Delete the token in the Cloudflare dashboard under AI Search, or install the platform in an account of its own, then retry.',
        },
      },
    ],
    deployBinding: 'aiSearch',
    deployCapability: 'aiSearch',
  },
  analyticsEngine: {
    title: 'Analytics Engine',
    group: 'media',
    summary: 'Projects write events. Free for now',
    change: 'switch',
    cost: 'free for now',
    whenOff: { applies: 'next-deploy', keeps: 'Nothing is deleted.' },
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
    deployBinding: 'analyticsEngine',
    deployCapability: 'analyticsEngine',
  },
  media: {
    title: 'Media Transformations',
    plural: true,
    group: 'media',
    summary: 'Cut and resize video. Free while in beta',
    change: 'switch',
    cost: 'free while in beta',
    whenOff: { applies: 'next-deploy', keeps: 'Nothing is deleted.' },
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
    deployBinding: 'media',
    deployCapability: 'media',
  },
  // A method of the Workers AI binding, so no deploy asks for it.
  webSearch: {
    title: 'Web Search',
    group: 'ai',
    summary: 'Lets a model search the web. Needs gateway credits',
    change: 'switch',
    partOf: 'ai',
    warning:
      'It needs AI Gateway credits or a search provider’s key on the platform’s gateway. Void can’t check either.',
    whenOff: {
      applies: 'now',
      stops: 'searching the web',
      keeps: 'Void doesn’t know which projects search the web. Turning it on again brings it back.',
    },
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
    plural: true,
    group: 'code',
    summary: 'An app loads code while it runs',
    change: 'switch',
    needsWorkersPaid: true,
    whenOff: { applies: 'next-deploy', keeps: 'Nothing is deleted.' },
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
    deployBinding: 'workerLoaders',
    deployCapability: 'dynamicWorkers',
  },
  vectorize: {
    title: 'Vectorize',
    group: 'ai',
    summary: 'Vector indexes for each project',
    change: 'switch',
    whenOff: {
      applies: 'next-deploy',
      keeps:
        'No index is deleted, and Cloudflare keeps billing for them. Deleting a project still deletes its indexes, so keep the token’s permission.',
    },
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
    tokenChecks: [
      {
        permission: 'Account → Vectorize → Write',
        scope: 'account',
        read: '/vectorize/v2/indexes',
      },
    ],
    deployBinding: 'vectorize',
    deployCapability: 'vectorize',
  },
  pipelines: {
    title: 'Basin Pipelines',
    plural: true,
    group: 'media',
    summary: 'Streams events to files. 20 projects at most',
    change: 'switch',
    projectLimit: '20 projects at most.',
    warning:
      'The platform’s R2 key has to open every bucket in the account, or a deploy with a pipeline fails.',
    whenOff: {
      applies: 'next-deploy',
      keeps:
        'No file is deleted. Deleting a project still deletes its pipeline, so keep the token’s permission.',
    },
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
    tokenChecks: [
      {
        permission: 'Account → Pipelines → Write',
        scope: 'account',
        read: '/pipelines/v1/streams?per_page=1',
      },
    ],
    deployBinding: 'pipeline',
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

/** The feature's name in `void platform feature` and in the operator API, such as `ai-search`. */
export function platformFeatureSlug(name: PlatformCapabilityName): string {
  return name.replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** The features that `void platform feature` turns on and off, in table order. */
export const PLATFORM_SWITCH_FEATURES: ReadonlyArray<PlatformCapabilityName> =
  PLATFORM_CAPABILITY_NAMES.filter((name) => PLATFORM_FEATURES[name].change === 'switch');

/**
 * What the runtime token has to be allowed before `name` can be turned on. A platform whose zone
 * is dedicated sends every hostname to its router with one route, so it creates none for a domain.
 */
export function platformFeatureTokenChecks(
  name: PlatformCapabilityName,
  options: Readonly<{ customDomainRoutes: boolean; installing?: boolean }>,
): ReadonlyArray<PlatformTokenCheck> {
  return (PLATFORM_FEATURES[name].tokenChecks ?? []).filter(
    (check) =>
      (options.customDomainRoutes || check.read !== 'worker-routes') &&
      !(options.installing && check.only === 'feature'),
  );
}

/** What the runtime token needs for a feature, as Cloudflare's dashboard names it. */
export type PlatformFeaturePermissions = Readonly<{
  /** The ones that Void checks before it turns the feature on. */
  checked: ReadonlyArray<string>;
  unchecked: ReadonlyArray<string>;
}>;

export function platformFeaturePermissions(
  name: PlatformCapabilityName,
  options: Readonly<{ customDomainRoutes: boolean }>,
): PlatformFeaturePermissions {
  const checks = platformFeatureTokenChecks(name, options);
  return {
    checked: [...new Set(checks.map(({ permission }) => permission))],
    unchecked: PLATFORM_FEATURES[name].uncheckedPermissions ?? [],
  };
}

/** What an administrator reads before turning a feature on, in the command and on the page. */
export type PlatformFeatureNotice = Readonly<{
  cost: string;
  projectLimit: string | null;
  warning: string | null;
}>;

export function platformFeatureNotice(name: PlatformCapabilityName): PlatformFeatureNotice {
  const { title, cost, needsWorkersPaid, planLimit, projectLimit, warning } =
    PLATFORM_FEATURES[name];
  return {
    cost: cost
      ? `${cost[0].toUpperCase()}${cost.slice(1)}.`
      : `Cloudflare bills the platform’s account. ${planLimit ? 'Plans can limit what a project uses.' : `Plans don’t limit ${title}, so one busy project can run up the bill.`}`,
    projectLimit: projectLimit ?? null,
    warning:
      [needsWorkersPaid && 'It needs the Workers Paid plan.', warning].filter(Boolean).join(' ') ||
      null,
  };
}

/**
 * What Cloudflare's refusal of a token can mean besides a missing permission. Cloudflare responds the
 * same way when the account has no Workers Paid plan.
 */
export function platformFeaturePlanNote(name: PlatformCapabilityName): string | null {
  const { title, needsWorkersPaid, plural } = PLATFORM_FEATURES[name];
  return needsWorkersPaid ? `${title} also ${plural ? 'need' : 'needs'} Workers Paid.` : null;
}

/** Whether projects can use a feature: its setting is on, and so is the feature it is a part of. */
export function platformFeatureWorks(
  name: PlatformCapabilityName,
  capabilities: PlatformCapabilities,
): boolean {
  const { partOf } = PLATFORM_FEATURES[name];
  return capabilities[name] === true && (!partOf || capabilities[partOf] === true);
}

/**
 * Why a request for a feature that is off failed, and how an administrator turns it on. A feature
 * that no administrator can turn on, and Void Cloud, only say that it's off. `usedByApp` words it
 * for a deploy or rollback of an app that needs the feature.
 */
export function platformFeatureOffMessage(
  name: PlatformCapabilityName,
  platform:
    | Readonly<{
        PLATFORM_DISPLAY_NAME?: string | undefined;
        /** The Features page. A Worker that an older CLI deployed doesn't have it. */
        PLATFORM_FEATURES_URL?: string | undefined;
        PLATFORM_INSTALLATION_ID?: string | undefined;
      }>
    // The installation's ID, as this function first took it.
    | string
    | undefined,
  { usedByApp = false }: { usedByApp?: boolean } = {},
): string {
  const { title, plural, label, change, guide } = PLATFORM_FEATURES[name];
  const { PLATFORM_DISPLAY_NAME, PLATFORM_FEATURES_URL, PLATFORM_INSTALLATION_ID } =
    typeof platform === 'object'
      ? platform
      : { PLATFORM_FEATURES_URL: undefined, PLATFORM_INSTALLATION_ID: platform };
  if (!PLATFORM_INSTALLATION_ID) {
    return `This Void platform does not enable ${label}.`;
  }
  const isOff = `${plural ? 'are' : 'is'} off on ${PLATFORM_DISPLAY_NAME ?? 'this platform'}`;
  const off = usedByApp ? `This app uses ${title}, which ${isOff}.` : `${title} ${isOff}.`;
  const turnOn = `A platform administrator can turn ${plural ? 'them' : 'it'} on`;
  if (change === 'switch') {
    return PLATFORM_FEATURES_URL
      ? `${off} ${turnOn}: ${PLATFORM_FEATURES_URL}${name === 'customDomains' ? '/custom-domains' : ''}`
      : `${off} ${turnOn} with \`void platform feature ${platformFeatureSlug(name)} on\`.`;
  }
  return guide ? `${off} ${turnOn}. Instructions: ${guide}` : off;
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
