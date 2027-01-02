import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'pathslash';
import {
  isRecord,
  isHeaderStripProtocol,
  isSandboxDrainProtocol,
  isSourceRevision,
  isUsageProtocolVersion,
  tableKeys,
} from './validate.ts';
import type { PlatformSafetyProtocols } from './validate.ts';

export type PlatformRuntimeArtifact = Readonly<{
  path: string;
  sha256: string;
  size: number;
}>;

export const PLATFORM_ADMIN_ASSETS_DIRECTORY = 'api/assets';
export const PLATFORM_ADMIN_CLIENT_ASSET_PATH: string = `${PLATFORM_ADMIN_ASSETS_DIRECTORY}/admin/client.js`;
export const PLATFORM_ADMIN_STYLE_ASSET_PATH: string = `${PLATFORM_ADMIN_ASSETS_DIRECTORY}/admin/style.css`;

export type PlatformRuntimeMigration = Readonly<{
  index: number;
  sha256: string;
  tag: string;
  timestampMillis: number;
}>;

export type PlatformRuntimeDatabaseCompatibility = Readonly<{
  platformVersion: string;
  schemaDigest: string;
}>;

export type PlatformRuntimeDatabaseManifest = Readonly<{
  journalSha256: string;
  lineage: string;
  migrations: ReadonlyArray<PlatformRuntimeMigration>;
  protocolVersion: 1;
  rollbackSafeFrom: ReadonlyArray<PlatformRuntimeDatabaseCompatibility>;
  schemaDigest: string;
}>;

/**
 * Optional protocols a runtime declares with `1` in its manifest. A runtime built from this
 * source declares every one (`build-runtime.mjs`). Platform features name the protocol they
 * need (`PLATFORM_FEATURES`), and the installer refuses a runtime without it.
 */
export type PlatformRuntimeProtocol =
  | 'appAccessSetup'
  | 'applicationRoutingVersion'
  | 'flagship'
  | 'managedWorkflows'
  | 'projectLimits'
  | 'sandboxSnapshotLimits'
  | 'sandboxSizeLimit'
  | 'runtimeLogs'
  | 'storageLocationHint'
  | 'securityAudits'
  | 'images'
  | 'projectBindings'
  | 'outboundPolicy'
  | 'cloudflareArtifacts'
  | 'aiSearch'
  | 'analyticsEngine'
  | 'media'
  | 'webSearch'
  | 'dynamicWorkers'
  | 'vectorize'
  | 'pipelines'
  | 'deploymentExecution'
  | 'privatePreviews'
  | 'customDomainRoutes'
  | 'featureSettings'
  | 'emailProtocolVersion';

export const PLATFORM_RUNTIME_PROTOCOLS: Readonly<
  Record<PlatformRuntimeProtocol, Readonly<{ label: string }>>
> = {
  appAccessSetup: { label: 'app access setup protocol' },
  /** Guided workers.dev application routing. */
  applicationRoutingVersion: { label: 'application routing version' },
  /** Can provision and delete managed Flagship apps. */
  flagship: { label: 'feature flag protocol' },
  /** Requires runtime manifest schema version 3. */
  managedWorkflows: { label: 'managed Workflow protocol' },
  /** The API parses plan catalogs that save project limits such as `maxProjects`. */
  projectLimits: { label: 'project limit protocol' },
  /** The API parses plan catalogs that save Sandbox snapshot limits such as `sandboxMaxSnapshots`. */
  sandboxSnapshotLimits: { label: 'Sandbox snapshot limit protocol' },
  /** The API applies a plan's `sandboxMaxInstanceType`. */
  sandboxSizeLimit: { label: 'Sandbox size limit protocol' },
  /** The runtime honours `runtimeLogs: minimal` (PLATFORM_RUNTIME_LOGS). */
  runtimeLogs: { label: 'runtime logs protocol' },
  storageLocationHint: { label: 'storage location hint protocol' },
  /** The runtime ships the `SecurityScanScheduler` class and reads `capabilities.securityAudits`. */
  securityAudits: { label: 'security audits protocol' },
  /** The proxy meters the `Images` entrypoint and the API counts its usage. */
  images: { label: 'Cloudflare Images protocol' },
  /** The tail Worker serves the outbound network policy (`network.outbound`). */
  projectBindings: { label: 'project binding broker protocol' },
  outboundPolicy: { label: 'outbound network policy protocol' },
  /** The API provisions, cleans up and revokes tokens in per-project Artifacts namespaces. */
  cloudflareArtifacts: { label: 'Cloudflare Artifacts protocol' },
  /** The API provisions and deletes per-project AI Search namespaces. */
  aiSearch: { label: 'AI Search protocol' },
  /** The API binds a dataset of its own to each project. */
  analyticsEngine: { label: 'Analytics Engine protocol' },
  /** The API binds Media Transformations to projects. */
  media: { label: 'Media Transformations protocol' },
  /** The proxy's Workers AI entrypoint has `websearch()`. */
  webSearch: { label: 'Web Search protocol' },
  /** The API binds the Worker Loader to projects. */
  dynamicWorkers: { label: 'Dynamic Workers protocol' },
  /** The API creates and deletes per-project Vectorize indexes. */
  vectorize: { label: 'Vectorize protocol' },
  /** The API creates, re-keys and deletes a stream, sink and pipeline per project. */
  pipelines: { label: 'Basin Pipelines protocol' },
  /** Durable deployment Queue payload and PostgreSQL operation journal contract. */
  deploymentExecution: { label: 'deployment execution protocol' },
  privatePreviews: { label: 'private preview protocol' },
  /** The API creates and deletes a Workers route for each custom domain. */
  customDomainRoutes: { label: 'custom domain route protocol' },
  /**
   * The Workers read which features are on from the installation record, so one that is off has its
   * bindings too. An older proxy serves Images whenever it has the binding.
   */
  featureSettings: { label: 'feature settings protocol' },
  /** Requires an `emailGateway` runtime artifact. */
  emailProtocolVersion: { label: 'email protocol version' },
};

export const PLATFORM_RUNTIME_PROTOCOL_NAMES: ReadonlyArray<PlatformRuntimeProtocol> = tableKeys(
  PLATFORM_RUNTIME_PROTOCOLS,
);

export type PlatformRuntimeManifest = Readonly<
  Partial<Record<PlatformRuntimeProtocol, 1>> & {
    /**
     * Version 2 also invalidates administrator credentials when the account's role changes. Version 3
     * issues opaque session and project credential bearers, which earlier runtimes can't read.
     */
    authenticationProtocolVersion?: 1 | 2 | 3;
    artifacts: Readonly<
      Record<'api' | 'dispatch' | 'proxy' | 'tail', PlatformRuntimeArtifact> &
        Partial<Record<'emailGateway', PlatformRuntimeArtifact>>
    >;
    assets?: Readonly<{
      adminClient: PlatformRuntimeArtifact;
      adminStyle?: PlatformRuntimeArtifact;
    }>;
    database: PlatformRuntimeDatabaseManifest;
    platformVersion: string;
    safetyProtocols: PlatformSafetyProtocols;
    schemaVersion: 2 | 3;
    sourceRevision: string | null;
    /** Queue payload contract shared by the API consumer and trusted producers. */
    usageProtocolVersion: 0 | 1 | 2;
  }
>;

export type PlatformRuntime = Readonly<{
  directory: string;
  manifest: PlatformRuntimeManifest;
  manifestSha256: string;
  source: 'custom' | 'package';
}>;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const TAG_PATTERN = /^[0-9]{4}_[a-z0-9_]+$/;

export function platformDatabaseSchemaDigest(
  lineage: string,
  migrations: ReadonlyArray<PlatformRuntimeMigration>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        lineage,
        migrations: migrations.map(({ index, sha256, tag, timestampMillis }) => ({
          index,
          sha256,
          tag,
          timestampMillis,
        })),
      }),
    )
    .digest('hex');
}

export function parsePlatformRuntimeManifest(value: unknown): PlatformRuntimeManifest {
  const root = record(value, 'runtime manifest');
  const protocols: Partial<Record<PlatformRuntimeProtocol, 1>> = {};
  for (const name of PLATFORM_RUNTIME_PROTOCOL_NAMES) {
    if (root[name] === 1) {
      protocols[name] = 1;
    } else if (root[name] !== undefined) {
      throw new Error(`Unsupported ${PLATFORM_RUNTIME_PROTOCOLS[name].label}.`);
    }
  }
  if (root.schemaVersion !== 2 && root.schemaVersion !== 3) {
    throw new Error('runtime manifest schemaVersion must be 2 or 3');
  }
  if (root.managedWorkflows === 1 && root.schemaVersion !== 3) {
    throw new Error('Managed Workflows require runtime manifest schemaVersion 3.');
  }
  if (
    root.authenticationProtocolVersion !== undefined &&
    root.authenticationProtocolVersion !== 1 &&
    root.authenticationProtocolVersion !== 2 &&
    root.authenticationProtocolVersion !== 3
  ) {
    throw new Error('Unsupported authentication protocol version.');
  }
  const artifactsValue = record(root.artifacts, 'runtime manifest artifacts');
  if (root.emailProtocolVersion === 1 && artifactsValue.emailGateway === undefined) {
    throw new Error('Email protocol version 1 requires an emailGateway runtime artifact.');
  }
  if (artifactsValue.emailGateway !== undefined && root.emailProtocolVersion !== 1) {
    throw new Error('An emailGateway runtime artifact requires email protocol version 1.');
  }
  const artifacts = {
    api: parseArtifact(artifactsValue.api, 'api'),
    dispatch: parseArtifact(artifactsValue.dispatch, 'dispatch'),
    proxy: parseArtifact(artifactsValue.proxy, 'proxy'),
    tail: parseArtifact(artifactsValue.tail, 'tail'),
    ...(artifactsValue.emailGateway === undefined
      ? {}
      : { emailGateway: parseArtifact(artifactsValue.emailGateway, 'emailGateway') }),
  } satisfies PlatformRuntimeManifest['artifacts'];
  let assets: PlatformRuntimeManifest['assets'];
  if (root.assets !== undefined) {
    const assetsValue = record(root.assets, 'runtime manifest assets');
    const adminClient = parseArtifact(assetsValue.adminClient, 'admin client asset');
    if (adminClient.path !== PLATFORM_ADMIN_CLIENT_ASSET_PATH) {
      throw new Error(
        `runtime manifest admin client asset path must be ${PLATFORM_ADMIN_CLIENT_ASSET_PATH}`,
      );
    }
    const adminStyle =
      assetsValue.adminStyle === undefined
        ? undefined
        : parseArtifact(assetsValue.adminStyle, 'admin style asset');
    if (adminStyle && adminStyle.path !== PLATFORM_ADMIN_STYLE_ASSET_PATH) {
      throw new Error(
        `runtime manifest admin style asset path must be ${PLATFORM_ADMIN_STYLE_ASSET_PATH}`,
      );
    }
    assets = { adminClient, ...(adminStyle ? { adminStyle } : {}) };
  }
  const databaseValue = record(root.database, 'runtime manifest database');
  if (databaseValue.protocolVersion !== 1) {
    throw new Error('runtime manifest database protocolVersion must be 1');
  }
  const lineage = nonemptyString(databaseValue.lineage, 'database lineage');
  const migrationsValue = array(databaseValue.migrations, 'database migrations');
  const migrations = migrationsValue.map((migration, position) =>
    parseMigration(migration, position),
  );
  const seenIndexes = new Set<number>();
  const seenTags = new Set<string>();
  const seenTimestamps = new Set<number>();
  let previousIndex = -1;
  let previousTimestamp = -1;
  for (const migration of migrations) {
    if (
      seenIndexes.has(migration.index) ||
      seenTags.has(migration.tag) ||
      seenTimestamps.has(migration.timestampMillis)
    ) {
      throw new Error('runtime manifest database migrations must be unique');
    }
    if (migration.index <= previousIndex || migration.timestampMillis <= previousTimestamp) {
      throw new Error('runtime manifest database migrations must be strictly ordered');
    }
    seenIndexes.add(migration.index);
    seenTags.add(migration.tag);
    seenTimestamps.add(migration.timestampMillis);
    previousIndex = migration.index;
    previousTimestamp = migration.timestampMillis;
  }
  const schemaDigest = sha256(databaseValue.schemaDigest, 'database schema digest');
  if (schemaDigest !== platformDatabaseSchemaDigest(lineage, migrations)) {
    throw new Error('runtime manifest database schema digest does not match its migrations');
  }
  const rollbackSafeFrom = array(
    databaseValue.rollbackSafeFrom,
    'database rollback compatibility entries',
  ).map((entry, position) => {
    const compatibility = record(entry, `database rollback compatibility entry ${position}`);
    return {
      platformVersion: nonemptyString(
        compatibility.platformVersion,
        `database rollback compatibility entry ${position} platformVersion`,
      ),
      schemaDigest: sha256(
        compatibility.schemaDigest,
        `database rollback compatibility entry ${position} schemaDigest`,
      ),
    };
  });
  const compatibilityKeys = rollbackSafeFrom.map(
    ({ platformVersion, schemaDigest: digest }) => `${platformVersion}\0${digest}`,
  );
  if (new Set(compatibilityKeys).size !== compatibilityKeys.length) {
    throw new Error('runtime manifest database rollback compatibility entries must be unique');
  }
  const prefixDigests = new Set(
    Array.from({ length: migrations.length + 1 }, (_, length) =>
      platformDatabaseSchemaDigest(lineage, migrations.slice(0, length)),
    ),
  );
  if (rollbackSafeFrom.some((entry) => !prefixDigests.has(entry.schemaDigest))) {
    throw new Error(
      'runtime manifest database rollback compatibility must reference this migration lineage',
    );
  }
  return {
    ...protocols,
    artifacts,
    ...(assets ? { assets } : {}),
    ...(root.authenticationProtocolVersion !== undefined
      ? { authenticationProtocolVersion: root.authenticationProtocolVersion }
      : {}),
    database: {
      journalSha256: sha256(databaseValue.journalSha256, 'database journal digest'),
      lineage,
      migrations,
      protocolVersion: 1,
      rollbackSafeFrom,
      schemaDigest,
    },
    platformVersion: nonemptyString(root.platformVersion, 'runtime manifest platformVersion'),
    safetyProtocols: parseSafetyProtocols(root.safetyProtocols),
    schemaVersion: root.schemaVersion,
    sourceRevision:
      root.sourceRevision === undefined || root.sourceRevision === null
        ? null
        : sourceRevision(root.sourceRevision),
    // Runtime manifests released before authenticated usage envelopes did not
    // declare a protocol. Keep them usable for explicit rollback while making
    // the installer treat every move to or from that legacy contract as a
    // traffic-fenced transition.
    usageProtocolVersion: usageProtocolVersion(root.usageProtocolVersion),
  };
}

function parseSafetyProtocols(value: unknown): PlatformRuntimeManifest['safetyProtocols'] {
  if (value === undefined) {
    return { sandboxDrain: 0, headerStrip: 0 };
  }
  const { sandboxDrain, headerStrip = 0 } = record(value, 'runtime manifest safetyProtocols');
  if (!isSandboxDrainProtocol(sandboxDrain)) {
    throw new Error('runtime manifest safetyProtocols.sandboxDrain must be 0, 1, 2, or 3');
  }
  if (!isHeaderStripProtocol(headerStrip)) {
    throw new Error('runtime manifest safetyProtocols.headerStrip must be 0 or 1');
  }
  return { sandboxDrain, headerStrip };
}

function usageProtocolVersion(value: unknown): 0 | 1 | 2 {
  if (value === undefined) {
    return 0;
  }
  if (!isUsageProtocolVersion(value)) {
    throw new Error('runtime manifest usageProtocolVersion must be 0, 1, or 2');
  }
  return value;
}

export function getPlatformRuntimeDirectory(): string {
  return join(import.meta.dirname, 'runtime');
}

export function readPlatformRuntimeManifest(
  runtimeDirectory: string = getPlatformRuntimeDirectory(),
): PlatformRuntimeManifest {
  return readRuntimeManifestFile(join(runtimeDirectory, 'manifest.json')).manifest;
}

export function resolvePlatformRuntime(
  customRuntimeDirectory?: string,
  baseDirectory: string = process.cwd(),
): PlatformRuntime {
  const source = customRuntimeDirectory ? 'custom' : 'package';
  const requestedDirectory = customRuntimeDirectory
    ? isAbsolute(customRuntimeDirectory)
      ? customRuntimeDirectory
      : resolve(baseDirectory, customRuntimeDirectory)
    : getPlatformRuntimeDirectory();
  let directory: string;
  try {
    directory = realpathSync(requestedDirectory);
    if (!statSync(directory).isDirectory()) {
      throw new Error('not a directory');
    }
  } catch (error) {
    throw new Error(
      `Void Platform runtime directory is unavailable at ${requestedDirectory}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const { contents, manifest } = readRuntimeManifestFile(join(directory, 'manifest.json'));
  return {
    directory,
    manifest,
    manifestSha256: createHash('sha256').update(contents).digest('hex'),
    source,
  };
}

function readRuntimeManifestFile(path: string) {
  try {
    const contents = readFileSync(path);
    return {
      contents,
      manifest: parsePlatformRuntimeManifest(JSON.parse(contents.toString('utf8'))),
    };
  } catch (error) {
    throw new Error(
      `Void Platform deployment artifacts are missing or invalid at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function parseArtifact(value: unknown, name: string): PlatformRuntimeArtifact {
  const artifact = record(value, `runtime manifest artifact ${name}`);
  const path = nonemptyString(artifact.path, `runtime manifest artifact ${name} path`);
  if (path.startsWith('/') || path.split(/[\\/]/u).includes('..')) {
    throw new Error(`runtime manifest artifact ${name} path must stay inside the package`);
  }
  const size = safeInteger(artifact.size, `runtime manifest artifact ${name} size`);
  if (size < 0) {
    throw new Error(`runtime manifest artifact ${name} size must not be negative`);
  }
  return {
    path,
    sha256: sha256(artifact.sha256, `runtime manifest artifact ${name} digest`),
    size,
  };
}

function parseMigration(value: unknown, position: number): PlatformRuntimeMigration {
  const migration = record(value, `database migration ${position}`);
  const tag = nonemptyString(migration.tag, `database migration ${position} tag`);
  if (!TAG_PATTERN.test(tag)) {
    throw new Error(`database migration ${position} tag is invalid`);
  }
  const index = safeInteger(migration.index, `database migration ${position} index`);
  const timestampMillis = safeInteger(
    migration.timestampMillis,
    `database migration ${position} timestampMillis`,
  );
  if (index < 0 || timestampMillis < 0) {
    throw new Error(`database migration ${position} index and timestampMillis must be positive`);
  }
  return {
    index,
    sha256: sha256(migration.sha256, `database migration ${position} digest`),
    tag,
    timestampMillis,
  };
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value;
}

function array(value: unknown, name: string): ReadonlyArray<unknown> {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array`);
  }
  return value;
}

function nonemptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function sourceRevision(value: unknown): string {
  const revision = nonemptyString(value, 'runtime manifest sourceRevision');
  if (!isSourceRevision(revision)) {
    throw new Error('runtime manifest sourceRevision is invalid');
  }
  return revision;
}

function safeInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer`);
  }
  return value;
}

function sha256(value: unknown, name: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new Error(`${name} must be a lowercase SHA-256 digest`);
  }
  return value;
}
