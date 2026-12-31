import { readFileSync } from 'node:fs';
import {
  ASSET_SEGMENT_URLS_BATCH_LIMIT,
  DEPLOY_UPLOAD_URLS_BATCH_LIMIT,
  canonicalJson,
  isFlagValue,
  errorMessage,
} from '@void/deploy-core';
import type { FlagValue } from '@void/deploy-core';
import { retry, sleep, within } from '@void/deploy-core/async';
import type { SecurityPackageClaims } from '@void/platform/security-lockfile';
import { join } from 'pathslash';
import { cfAccessHeaders } from '../shared/cf-access.ts';
import { getPackageDir } from './agents.ts';
import type {
  ProjectAnalyticsBody,
  ProjectAnalyticsBreakdownBody,
  ProjectAnalyticsBreakdownQuery,
  ProjectAnalyticsQuery,
  ProjectAnalyticsSettingsBody,
} from './analytics-api-types.ts';
import { getApiUrl } from './auth.ts';
import {
  ensurePlatformAccessToken,
  PlatformSignInCancelledError,
  isCloudflareAccessChallenge,
  retryWithAccessSignIn,
} from './cf-access.ts';
import { CliCommandError } from './cli-command.ts';
import { discardResponse } from './discard-response.ts';
import type { CliLogger } from './log-file.ts';
import { Buffer } from './node-buffer.ts';
import { readPlatformDiscoveryResponse } from './platform-discovery.ts';
import {
  formatPlatformApiError,
  parsePlatformErrorBody,
  platformErrorCode,
  platformErrorMessage,
} from './platform-errors.ts';
import type { PlatformErrorCode, ProjectPermission } from './platform-errors.ts';
import { normalizePlatformApiUrl } from './platform-registry.ts';
import type {
  ProjectSecurityStatus,
  SecurityPublicRequest,
  SecurityBudgetChange,
  SecurityCheckCreated,
  SecurityCheckPreview,
  SecurityCheckView,
  SecurityFindingChange,
  SecurityFindingDetail,
  SecurityFindingList,
  SecurityFindingQuery,
  SecurityModelChange,
  SecurityRescanPreview,
  SecurityRescanQueued,
  SecurityScanList,
  SecuritySeverityChange,
} from './security-api-types.ts';
import type {
  DeployAssetSegment,
  DeployAssetSegmentUrlsResponse,
  DeployAssetUploadRequest,
  DeployEvent,
  DeployOriginalSources,
  DeployUploadPayload,
  DeployWorkerModule,
  DeployWorkerStoreModule,
  DeployWorkerStoreUploadResponse,
  DeployWorkerUploadRequest,
  DeployWorkerUploadResponse,
} from './types.ts';

// Null omits `X-Void-CLI-Version`: the platform answers an unparseable version with 426.
function readCliVersion(): string | null {
  try {
    const pkgPath = join(getPackageDir(), 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

const VOID_CLI_VERSION = readCliVersion();

/** The oldest Void platform release this CLI supports. */
export const MIN_PLATFORM_VERSION = '1.22.0';

const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * Discovery probes keyed by platform base URL. Every outcome (pass,
 * inconclusive, or too old) is kept for the rest of the process, so polling
 * commands probe discovery once.
 */
const platformVersionProbes = new Map<string, Promise<PlatformVersionProbe>>();

/**
 * What public discovery says about the platform version:
 * - `version`: the reported `platformVersion`, whether the platform keeps
 *   Worker modules in its content-addressed module store, and whether it
 *   stores assets in segments
 * - `missing`: discovery answered 404, so the platform predates discovery
 * - `unknown`: no usable answer (network error, timeout, disabled platform,
 *   Access login page, or an invalid document)
 */
type PlatformVersionProbe =
  | {
      kind: 'version';
      version: string;
      installationId: string | null;
      workerModuleStore: boolean;
      assetSegments: boolean;
    }
  | { kind: 'missing' }
  | { kind: 'unknown' };

/**
 * Returns whether `version` is older than `minimumVersion`, or null when one of them
 * is not a release version. A prerelease sorts before its release.
 */
export function isOlderPlatformVersion(version: string, minimumVersion: string): boolean | null {
  const actual = RELEASE_VERSION.exec(version);
  const minimum = RELEASE_VERSION.exec(minimumVersion);
  if (!actual || !minimum) {
    return null;
  }
  for (const part of [1, 2, 3]) {
    const difference = Number(actual[part]) - Number(minimum[part]);
    if (difference !== 0) {
      return difference < 0;
    }
  }
  return actual[4] !== undefined && minimum[4] === undefined;
}

const UPGRADE_PLATFORM_ACTION =
  'Ask its administrator to upgrade the platform runtime with `void platform upgrade`.';

/**
 * Adds the installation's id to the `void platform upgrade` that `message` tells an administrator
 * to run, since one with several installations has to name it.
 */
function nameInstallationToUpgrade(message: string, probe: PlatformVersionProbe): string {
  return probe.kind === 'version' && probe.installationId
    ? message.replace('`void platform upgrade', (command) => `${command} ${probe.installationId}`)
    : message;
}

function assertSupportedPlatform(apiUrl: string, probe: PlatformVersionProbe): void {
  if (probe.kind === 'unknown') {
    // Let the real request run and report its own error.
    return;
  }
  if (probe.kind === 'missing') {
    // Every Void platform release serves discovery, so a 404 there means a
    // platform that predates it, and therefore predates the minimum.
    throw new Error(
      `The Void platform at ${apiUrl} does not report its version, but this CLI requires ${MIN_PLATFORM_VERSION} or later. ${UPGRADE_PLATFORM_ACTION}`,
    );
  }
  const { version } = probe;
  // Installed and hosted platforms report their release version. "hosted"
  // comes from a hosted deployment that does not set PLATFORM_VERSION yet.
  // Any other value that is not a release version comes from a custom or
  // development build and cannot be ordered. Both pass.
  if (version === 'hosted' || isOlderPlatformVersion(version, MIN_PLATFORM_VERSION) !== true) {
    return;
  }
  throw new Error(
    `The Void platform at ${apiUrl} runs version ${version}, but this CLI requires ${MIN_PLATFORM_VERSION} or later. ${nameInstallationToUpgrade(UPGRADE_PLATFORM_ACTION, probe)}`,
  );
}

export { parsePlatformErrorBody } from './platform-errors.ts';

/**
 * Detects the `cli_outdated` 426 response shape emitted by the platform's
 * `cliVersionGate` middleware. When present, callers should surface the
 * server's `message` field verbatim — it already includes upgrade
 * instructions — rather than the default `<action>: <status> <body>`
 * which would dump raw JSON at the user.
 */
export function isCliOutdatedError(err: unknown): err is PlatformApiError {
  if (!(err instanceof PlatformApiError)) {
    return false;
  }
  if (err.status !== 426) {
    return false;
  }
  return err.code === 'cli_outdated';
}

/**
 * A finalize was refused because another deployment or rollback of the project
 * is running. `deploymentId` names it.
 */
export class DeployConflictError extends Error {
  readonly deploymentId: string;
  constructor(deploymentId: string, message: string) {
    super(message);
    this.name = 'DeployConflictError';
    this.deploymentId = deploymentId;
  }
}

export class PlatformApiError extends Error {
  readonly status: number;
  readonly body: string;
  /** The platform's snake_case error code; absent when an older platform's sentence maps to none. */
  readonly code?: string;

  constructor(action: string, status: number, body: string, permission?: ProjectPermission) {
    super(formatPlatformApiError(action, status, body, permission));
    this.name = 'PlatformApiError';
    this.status = status;
    this.body = body;
    this.code = platformErrorCode(parsePlatformErrorBody(body));
  }
}

export type DurableObjectClassResponse = {
  className: string;
  inUse: boolean;
  /** Null when every deploy with the class failed. */
  lastDeployedAt: string | null;
  /** How many older deployments can't be rolled back to once the class is deleted. */
  rollbackTargets: number;
};

/** What deleting a class would remove. */
export type DurableObjectDeletionResponse = {
  className: string;
  /** False for a class that was never created, which holds no data. */
  storesData: boolean;
  /** Older deployments that can't be rolled back to afterwards, newest first. */
  rollbackDeployments: Array<{ id: string; deployedAt: string | null }>;
  /** Sent with the delete, so the platform removes only this. */
  confirmation: string;
};

export type DurableObjectClassesResponse = {
  limit: number;
  classes: Array<DurableObjectClassResponse>;
};

/** Whether `error` is a platform API refusal with `code`. */
export function hasPlatformErrorCode(
  error: unknown,
  code: PlatformErrorCode,
): error is PlatformApiError {
  return error instanceof PlatformApiError && error.code === code;
}

/**
 * Admission refused a `store: true` Worker input because the module store
 * lost some of its modules after the upload URLs were issued. `missing` holds
 * their SHA-256 hashes, so the caller can upload them again and resubmit.
 */
export class WorkerModulesMissingError extends PlatformApiError {
  readonly missing: ReadonlyArray<string>;

  constructor(body: string, missing: ReadonlyArray<string>, permission?: ProjectPermission) {
    super('Deploy failed', 409, body, permission);
    this.name = 'WorkerModulesMissingError';
    this.missing = missing;
  }
}

/** A SHA-256 digest as the platform names Worker modules: 64 lowercase hex characters. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Reads the hashes from a `409 { error: 'worker_modules_missing', missing }`
 * answer to a deploy, or null for any other body.
 */
function readWorkerModulesMissing(body: string): Array<string> | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return null;
  }
  const { error, missing } = json as Record<string, unknown>;
  if (
    error !== 'worker_modules_missing' ||
    !Array.isArray(missing) ||
    missing.length === 0 ||
    !missing.every((hash): hash is string => typeof hash === 'string' && SHA256_HEX.test(hash))
  ) {
    return null;
  }
  return missing;
}

async function throwPlatformApiError(
  action: string,
  res: Response,
  permission?: ProjectPermission,
): Promise<never> {
  throw new PlatformApiError(
    action,
    res.status,
    await res.text(),
    isCloudflareAccessChallenge(res) ? undefined : permission,
  );
}

/**
 * Turns a refused security route into the sentence the user should read. A 404 with no JSON body
 * is the router of a platform that has no security routes; a 404 with JSON is a real miss (unknown
 * project or finding). The platform's own message is the copy for the other refusals.
 */
function securityApiError(error: PlatformApiError): Error {
  const parsed = parsePlatformErrorBody(error.body);
  if (error.status === 404 && parsed === null) {
    return new Error(
      'project: This Void platform does not support security audits. Ask its administrator to upgrade with `void platform upgrade`.',
    );
  }
  const message = platformErrorMessage(parsed);
  if (message && [400, 409, 413, 422, 501, 503].includes(error.status)) {
    error.message = message;
  }
  return error;
}

/** "about a minute" or "about N minutes", rounded up; "a few minutes" without a usable number. */
export function aboutMinutes(seconds: unknown): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return 'a few minutes';
  }
  const minutes = Math.ceil(seconds / 60);
  return minutes > 1 ? `about ${minutes} minutes` : 'about a minute';
}

/**
 * Reads a `503 { error: 'platform_busy', retryAfterSeconds }` refusal, or null for any other
 * error. The platform answers this way when its shared budget of Cloudflare reads is spent.
 */
function readPlatformBusy(error: unknown): { retryAfterSeconds?: number } | null {
  if (!hasPlatformErrorCode(error, 'platform_busy') || error.status !== 503) {
    return null;
  }
  const seconds = (JSON.parse(error.body) as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? { retryAfterSeconds: seconds }
    : {};
}

/** True for a `503 platform_busy` refusal; its message is already the line to show. */
export function isPlatformBusyError(error: unknown): error is PlatformApiError {
  return readPlatformBusy(error) !== null;
}

/** Rethrows a read error; a platform busy refusal reads `<prefix>: … Try again in about N minutes.` */
function throwReadError(error: unknown, prefix: string): never {
  const busy = readPlatformBusy(error);
  if (busy && error instanceof PlatformApiError) {
    error.message = `${prefix}: The platform is busy right now. Try again in ${aboutMinutes(busy.retryAfterSeconds)}.`;
  }
  throw error;
}

/**
 * Turns a refused visit analytics route into the sentence the user should read. As for security
 * routes, a 404 with no JSON body comes from a platform that predates analytics.
 */
function analyticsApiError(error: PlatformApiError): Error {
  const parsed = parsePlatformErrorBody(error.body);
  if (error.status === 404 && parsed === null) {
    return new Error(
      'project: This Void platform does not support visit analytics yet. Ask its administrator to upgrade with `void platform upgrade`.',
      { cause: error },
    );
  }
  const busy = readPlatformBusy(error);
  if (busy) {
    error.message = `project: Analytics is busy right now. Try again in ${aboutMinutes(busy.retryAfterSeconds)}.`;
    return error;
  }
  if (error.status === 503 && error.code === 'analytics_unavailable') {
    return new Error('project: Analytics is unavailable right now. Try again in a minute.', {
      cause: error,
    });
  }
  const message = platformErrorMessage(parsed);
  if (message && [400, 503].includes(error.status)) {
    error.message = message;
  }
  return error;
}

export function isExpiredTokenError(error: unknown): boolean {
  if (error instanceof PlatformApiError) {
    return error.status === 401 && error.code === 'invalid_token';
  }
  return false;
}

/**
 * True when `fetch` gave up waiting for response headers (undici's
 * `HeadersTimeoutError`, 300 seconds by default). The request reached the
 * server, which is still working on it.
 */
export function isHeadersTimeoutError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object'; depth++) {
    const { code, name } = current as { code?: unknown; name?: unknown };
    if (code === 'UND_ERR_HEADERS_TIMEOUT' || name === 'HeadersTimeoutError') {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function isPreflightRejection(error: unknown): boolean {
  return (
    error instanceof PlatformApiError &&
    (([401, 403].includes(error.status) && !!parsePlatformErrorBody(error.body)?.error) ||
      isCliOutdatedError(error))
  );
}

export type ProjectResponse = {
  url?: string;
  id: string;
  user_id: string;
  slug: string;
  type: string;
  created_at: string;
  custom_domain: string | null;
  role: ProjectRole;
  owner?: {
    id: string;
    login?: string;
  };
};

export type ProjectRole = 'reader' | 'collaborator' | 'admin' | 'owner';

export type ProjectMemberResponse = {
  role: ProjectRole;
  created_at: string;
  user: {
    id: string;
    login: string | null;
  };
};

export type ProjectMemberListResponse = {
  members: Array<ProjectMemberResponse>;
  warnings?: Array<string>;
};

export type ProjectInvitationResponse = {
  id: string;
  target_email?: string;
  role: Exclude<ProjectRole, 'owner'>;
  status?: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';
  created_at: string;
  expires_at: string;
  accepted_at?: string | null;
  revoked_at?: string | null;
  project?: {
    id: string;
    slug: string;
    owner?: {
      id: string;
      login: string | null;
    };
  };
  target?: {
    id: string;
    login: string | null;
    email: string | null;
  };
  invited_by?: {
    id: string;
    login: string | null;
  };
};

type ProjectInvitationDelivery = {
  status: 'sent' | 'not_configured' | 'rate_limited' | 'failed';
};

/** Tells the platform that this CLI shows what each project token can do. */
const KNOWN_TOKEN_SCOPES = 'scopes=deploy,secrets';

export type ProjectDeployCredentialResponse = {
  id: string;
  name: string;
  /** What the token can do. Absent on older platforms, whose tokens all deploy. */
  scopes?: ReadonlyArray<string>;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
};

type ProjectZeroTrustState = {
  project_id: string;
  desired_protected: boolean;
  effective_protected: boolean;
  state: 'public' | 'protected' | 'reconciling' | 'error';
  last_error: string | null;
  updated_at: string;
};

/** `/capabilities` flags that a deploy can require before it builds. */
export type PlatformCapability =
  | 'aiSearch'
  | 'analyticsEngine'
  | 'appCallSockets'
  | 'artifacts'
  | 'browserRun'
  | 'databaseRestore'
  | 'images'
  | 'media'
  | 'pipelines'
  | 'vectorize'
  | 'dynamicWorkers'
  | 'rateLimits'
  | 'sandboxImages'
  | 'sandboxSizes'
  | 'workersAi'
  | 'd1ReadReplication'
  | 'flagship'
  | 'originalSources'
  | 'skipMigrations'
  | 'subdomains'
  | 'workerSettings';

/** `GET /projects/:id/zero-trust`. */
export type ProjectZeroTrustResponse = {
  /** Whether a project owner or admin can change protection now. */
  available: boolean;
  platformStatus:
    | 'not_configured'
    | 'invalid_configuration'
    | 'configuring'
    | 'ready'
    | 'disabling'
    | 'error';
  protectNewProjects: boolean;
  /** `admin`: going public waits for a platform administrator. Absent on older platforms. */
  publicApproval?: 'project' | 'admin';
  /** Present on platforms with security audits (the gate and the open public request). */
  publicGate?: boolean;
  publicRequest?: SecurityPublicRequest | null;
  /** The newest bypass; `reason` only for callers with `deploy` and up. */
  lastBypass?: { id: string; at: string; byRole: string | null; reason?: string } | null;
  project: ProjectZeroTrustState | null;
};

/** `PUT /projects/:id/zero-trust` and `POST /projects/:id/zero-trust/reconcile`. */
export type ProjectZeroTrustUpdateResponse = {
  ok: true;
  project: ProjectZeroTrustState;
  /** Set when a public gate request exists for the project (a held request answers 202). */
  publicRequest?: SecurityPublicRequest | null;
  /** The platform's copy for a held request. */
  message?: string;
};

/** `POST /projects/:id/zero-trust/public-request/bypass`. */
export type ProjectPublicRequestBypassResponse = ProjectZeroTrustUpdateResponse & {
  skipped: string | null;
};

export type IssuedProjectDeployCredentialResponse = ProjectDeployCredentialResponse & {
  token: string;
};

export type CreateProjectResponse = {
  url?: string;
  id: string;
  slug: string;
  warnings?: Array<string>;
  zero_trust?: ProjectZeroTrustState;
  /**
   * Set when the platform scheduled the owner's address as an email destination.
   * Registration runs after the response, so this says nothing about its outcome.
   */
  owner_email_destination?: {
    address: string;
  };
};

export type DeleteProjectResponse = {
  ok: boolean;
  id: string;
  slug: string;
  warnings?: Array<string>;
};

export type DeploymentResponse = {
  id: string;
  status: string;
  source: string | null;
  commit: string | null;
  manifest: string | null;
  error_message: string | null;
  retained: boolean;
  applied_migrations: string | null;
  /** The binding of its D1 database, if the platform couldn't read it and used the saved list. */
  unread_database?: string;
  created_at: string;
  deployed_at: string | null;
};

export type DeploymentListResponse = {
  deployments: Array<DeploymentResponse>;
  activeDeploymentId: string | null;
  warnings?: Array<string>;
};

export type SecretResponse = {
  ok: boolean;
  name: string;
};

export type LogEntry = {
  timestamp: number;
  outcome: string;
  logs: Array<{
    level: string;
    message: Array<unknown>;
    timestamp: number;
    errorInfo?: Array<{ name: string; message: string; stack?: string } | null>;
  }>;
  exceptions: Array<{ name: string; message: string; timestamp: number; stack?: string }>;
  url: string;
  method: string;
  status: string;
};

export type LogsResult = {
  entries: Array<LogEntry>;
  /** Set when the platform keeps messages and URLs out of its logs. */
  runtimeLogs?: 'minimal';
};

export type RequestEntry = {
  timestamp: string;
  type: string;
  method: string;
  status: string;
  bytes: number;
  durationMs: number;
  /**
   * Host, path (no query string) and raw user agent of the visitor request. '' when not
   * recorded: an older row, minimal runtime logs, or no header. Older platforms leave them out.
   */
  host?: string;
  path?: string;
  userAgent?: string;
};

export type RequestsResult = {
  entries: Array<RequestEntry>;
  /** Set when the platform keeps paths and user agents out of request rows. */
  runtimeLogs?: 'minimal';
};

export type BuildSummary = {
  id: string;
  status: string;
  executor: 'container' | 'github_actions';
  commit_sha: string | null;
  branch: string | null;
  exit_code: number | null;
  error: string | null;
  logs_url: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
};

type BuildLogRow = {
  seq: number;
  line: string;
  stream: 'stdout' | 'stderr';
  ts: number;
};

export type BuildLogsResponse = {
  lines: Array<BuildLogRow>;
  lastSeq: number;
  status: string;
  terminal: boolean;
  logsComplete: boolean | null;
  external: string | null;
};

export type EmailUsageResponse = {
  month: string;
  attempts: number;
  received: number;
  limit: number;
  remaining: number;
  suspended: boolean;
};

type EmailLogEntry = {
  timestamp: number;
  direction: 'sent' | 'received';
  operationId: string;
  receiptId: string | null;
  recipient: string | null;
  status: string;
  transport: string;
  providerReference: string | null;
  errorCode: string | null;
  policyVersion: number | null;
};

export type EmailLogsResponse = {
  logs: Array<EmailLogEntry>;
};

export type EmailDestinationResponse = {
  id: string;
  address: string;
  status: 'pending' | 'verified' | 'failed';
  verified_at: string | null;
  created_at: string;
  /** Set when the platform, not Cloudflare, mailed the confirmation link; a repeat add re-sends it. */
  platformVerificationPending?: boolean;
  /** `false` when this call mailed nothing because an earlier Cloudflare link is still pending. */
  verificationSent?: boolean;
};

/** The recipient policy that applies to a project, and whether it is the project's own. */
export type EmailRecipientPolicyResponse = {
  source: 'platform' | 'project';
  mode: 'verified' | 'domains' | 'any';
  domains: Array<string>;
};

/** GET /projects/:id/email/settings — installation settings the CLI reads before acting. */
export type EmailSettingsResponse = {
  domains: {
    /** `admin`: administrators register email domains; `void email domain add` prints their command. */
    management: 'self-serve' | 'admin';
    projectSlug?: string;
  };
  recipientPolicy?: { mode: 'verified' | 'domains' | 'any'; domains: Array<string> };
  /** A second, permanent name on the shared mail domain; the slug keeps working. */
  emailAlias?: string | null;
  /** The platform's shared mail domain, or null when it has none. */
  sharedDomain?: string | null;
  sharedInbound?: EmailSharedInbound | null;
};

export type EmailSharedInbound = {
  recipient: string;
  status: string;
  reason: string | null;
  observedAt: string | null;
};

export type EmailAliasResponse = {
  emailAlias: string;
  address: string;
  sharedInbound: EmailSharedInbound | null;
};

export type EmailDomainResponse = {
  id: string;
  domain: string;
  projectId: string;
  managed_by: 'owner' | 'admin';
  /** `none` sends only; the domain's MX provider keeps inbound mail. */
  inboundMode?: 'managed' | 'none';
  status: EmailReadiness['inbound']['status'];
  connectionId: string;
  account_id: string;
  zone_id: string;
  relay_worker_name: string;
  relay_version: number | null;
  operationId: string | null;
  operationStatus?: EmailOperationResponse['status'] | null;
  attemptId?: string | null;
  readiness: EmailReadiness;
  error?: string | null;
};

type EmailReadiness = {
  inbound: {
    status: 'pending' | 'ready' | 'disabled' | 'drifted';
    reason?: string | null;
    observedAt?: string | null;
  };
  outbound: {
    status: 'pending' | 'verified_only' | 'ready' | 'blocked';
    reason?: string | null;
    observedAt?: string | null;
  };
  management: {
    status: 'healthy' | 'expired' | 'revoked' | 'refresh_unknown' | 'probe_failed';
    reason?: string | null;
    observedAt?: string | null;
  };
};

export type EmailOperationResponse = {
  operationId: string;
  attemptId: string;
  status: 'pending' | 'running' | 'blocked' | 'unknown' | 'completed';
  domain: string;
  readiness: EmailReadiness;
  failedStep?: string;
  error?: string;
};

export type RemoveEmailDomainResponse = {
  operationId: string;
  operationStatus?: EmailOperationResponse['status'];
  error?: string | null;
  ok: boolean;
  removed: boolean;
};

export type DomainResponse = {
  id: string;
  project_id: string;
  hostname: string;
  cf_hostname_id: string;
  status: string;
  created_at: string;
  cname_target?: string;
  ownership_verification?: {
    type: 'txt';
    name: string;
    value: string;
  };
  ssl_validation_records?: Array<{
    txt_name?: string;
    txt_value?: string;
    status?: string;
  }>;
};

export type DomainStatusResponse = DomainResponse & {
  cname_target: string;
  ssl_status: string;
  verification_errors?: Array<string>;
  /** What stops the certificate from being issued or renewed. A live domain can have these too. */
  certificate_errors?: Array<string>;
  cf_status?: string;
  awaiting_deployment?: boolean;
  /** Why the platform couldn't create the domain's Workers route. */
  route_problem?: string;
};

export type GithubInstallation = {
  id: string;
  installation_id: string;
  account_login: string;
  account_id: string;
  account_type: 'User' | 'Organization';
  repositories: Array<{ full_name: string; id: number }>;
  repository_selection: 'all' | 'selected';
  status: 'active' | 'suspended' | 'deleted';
  created_at: string;
  updated_at: string;
};

export type GithubConnection = {
  id: string;
  project_id: string;
  installation_id: string;
  repo_full_name: string;
  branch: string;
  build_executor: 'container' | 'github_actions';
  workflow_path: string;
  created_at: string;
  updated_at: string;
};

type SecurityCheckTree = { files: number; bytes: number; size: number; md5: string };

/**
 * `securityPackages`: what the project lockfile says about the packages the Worker
 * bundle names, for security scans (`deploy-security-packages.ts`). Older platforms
 * ignore it.
 */
export type ManifestOnlyDeployPayload = DeployUploadPayload & {
  securityPackages?: SecurityPackageClaims;
};

// Only fetch rejections (TypeError, including a headers timeout) are retried; any
// HTTP response is final. Every attempt sends the same idempotency key, so the
// platform answers a replay with the earlier deployment's receipt or a 409.
const DEPLOY_POST_BACKOFF_MS = [1000, 5000, 10_000];
/**
 * Every transport failure is retried, so a `TypeError` thrown by the deploy
 * POST always comes after this many attempts.
 */
export const DEPLOY_POST_ATTEMPTS: number = DEPLOY_POST_BACKOFF_MS.length + 1;
const DEPLOY_OBSERVATION_TIMEOUT_MS = 30_000;
const DEPLOY_OBSERVATION_DEADLINE_MS = 30 * 60_000;
const DEPLOY_OBSERVATION_BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
const DEPLOY_EVENT_MAX_BYTES = 1024 * 1024;

// Heartbeats carry no `seq`. Pipeline streams can omit `status`; observation
// pages omit `heartbeat` when paging through a completed operation's events.
// `recoveryAt` is sent only while an execution lease exists, and `quietMs` only
// by platforms that record the executor's heartbeats.
type SequencedDeployEvent = DeployEvent & { seq?: number };
class DeploymentProtocolError extends Error {}
class DeploymentObservationTimeoutError extends Error {
  constructor(deploymentId: string) {
    super(`Timed out observing deployment ${deploymentId}. Inspect with \`void project status\`.`);
  }
}

function parseDeployEvent(value: unknown): SequencedDeployEvent {
  if (
    !value ||
    typeof value !== 'object' ||
    !('event' in value) ||
    typeof value.event !== 'string'
  ) {
    throw new DeploymentProtocolError('Invalid deployment event from platform.');
  }
  const event = value as SequencedDeployEvent;
  if (event.seq !== undefined && (!Number.isSafeInteger(event.seq) || event.seq < 1)) {
    throw new DeploymentProtocolError('Invalid deployment event sequence from platform.');
  }
  if (
    (event.event === 'start' && typeof event.deploymentId !== 'string') ||
    (event.event === 'heartbeat' &&
      (typeof event.step !== 'string' ||
        (event.status !== undefined &&
          !['queued', 'running', 'recovering'].includes(event.status)) ||
        (event.recoveryAt !== undefined &&
          (typeof event.recoveryAt !== 'string' ||
            !Number.isFinite(Date.parse(event.recoveryAt)))) ||
        (event.quietMs !== undefined &&
          (typeof event.quietMs !== 'number' ||
            !Number.isFinite(event.quietMs) ||
            event.quietMs < 0)))) ||
    (event.event === 'done' &&
      (typeof event.deployment !== 'string' ||
        typeof event.url !== 'string' ||
        !Array.isArray(event.urls) ||
        !event.urls.every((url) => typeof url === 'string') ||
        !Number.isSafeInteger(event.assets) ||
        event.assets < 0 ||
        !Number.isSafeInteger(event.workers) ||
        event.workers < 0 ||
        (event.certificateWarning !== undefined && typeof event.certificateWarning !== 'string') ||
        (event.published !== undefined && typeof event.published !== 'boolean'))) ||
    (event.event === 'error' &&
      (typeof event.message !== 'string' ||
        typeof event.step !== 'string' ||
        (event.causes !== undefined &&
          (!Array.isArray(event.causes) ||
            !event.causes.every((cause) => typeof cause === 'string')))))
  ) {
    throw new DeploymentProtocolError('Invalid deployment result from platform.');
  }
  return event;
}

/** The names below a project's own, from `routing.subdomains`. */
export type ProjectSubdomains = {
  /** Such as `*.my-app.example.app`. */
  hostname: string;
  /** Why the platform couldn't check the certificate of the names, and who can change that. */
  certificateWarning?: string;
};

/**
 * HTTP client for the Void platform API.
 */
type RollbackRequest = {
  deploymentId: string;
  allowDestructive?: Array<string>;
  allowMissingMigrations?: Array<string>;
};

export class PlatformClient {
  private capabilitiesRequest: Promise<Record<string, unknown> | null> | undefined;
  /** The platform's clock minus this computer's, by its last answer. */
  clockSkewMs = 0;
  /** Set when preflight refused per-asset uploads, which only a segment platform does. */
  private assetSegmentsRequired = false;
  /** Whether the token acts for one project, such as one from `void project token create`. */
  readonly hasProjectToken: boolean;
  private readonly baseUrl: string;
  private readonly authHeaders: Record<string, string>;
  private readonly accessHeaders: Record<string, string>;
  private readonly cliLog?: CliLogger;
  private readonly checkPlatformVersion: boolean;
  readonly apiUrl: string;

  /**
   * `checkPlatformVersion: false` skips the minimum platform version check.
   * Only login uses it, so users can still sign in to an older platform.
   */
  constructor(
    token: string,
    options?: {
      apiUrl?: string;
      root?: string;
      cliLog?: CliLogger;
      checkPlatformVersion?: boolean;
    },
  ) {
    this.baseUrl = normalizePlatformApiUrl(options?.apiUrl ?? getApiUrl(options?.root));
    this.cliLog = options?.cliLog;
    this.checkPlatformVersion = options?.checkPlatformVersion !== false;
    this.apiUrl = this.baseUrl;
    ensurePlatformAccessToken(this.baseUrl);
    this.accessHeaders = cfAccessHeaders(process.env, this.baseUrl);
    this.hasProjectToken = token.startsWith('void_p_');
    this.authHeaders = {
      Authorization: `Bearer ${token}`,
      ...(VOID_CLI_VERSION !== null && { 'X-Void-CLI-Version': VOID_CLI_VERSION }),
    };
  }

  private async request(url: string | URL, options: RequestInit = {}): Promise<Response> {
    if (new URL(url).origin !== this.baseUrl) {
      throw new Error('Platform credentials cannot be sent to another origin.');
    }
    if (this.checkPlatformVersion) {
      await this.ensureSupportedPlatform();
    }
    const response = await this.send(url, options);
    const date = response.headers.get('date');
    if (date) {
      this.clockSkewMs = Date.parse(date) - Date.now();
    }
    return response;
  }

  /**
   * Checks the platform version once per process and base URL. Concurrent
   * first requests share one probe, and its outcome is kept for later requests.
   */
  private async ensureSupportedPlatform(): Promise<void> {
    assertSupportedPlatform(this.baseUrl, await this.platformProbe());
  }

  private platformProbe(): Promise<PlatformVersionProbe> {
    const cached = platformVersionProbes.get(this.baseUrl);
    if (cached) {
      return cached;
    }
    const probe = this.probePlatformVersion();
    platformVersionProbes.set(this.baseUrl, probe);
    return probe;
  }

  /**
   * Whether discovery says the platform keeps Worker modules in its module
   * store. False when discovery omits the field or gave no usable answer:
   * every platform this CLI supports accepts the per-module upload.
   */
  async supportsWorkerModuleStore(): Promise<boolean> {
    const probe = await this.platformProbe();
    return probe.kind === 'version' && probe.workerModuleStore;
  }

  /**
   * Whether discovery says the platform stores assets in segments, so preflight may ask for
   * `assetSegments` and the deploy uploads bundles. False when discovery omits the field or gave
   * no usable answer: every platform this CLI supports accepts one upload per asset. True once
   * preflight refused per-asset uploads, since discovery may be unreadable behind Access.
   */
  async supportsAssetSegments(): Promise<boolean> {
    if (this.assetSegmentsRequired) {
      return true;
    }
    const probe = await this.platformProbe();
    return probe.kind === 'version' && probe.assetSegments;
  }

  /**
   * The platform's `/capabilities`, fetched once per client so a deploy's checks share one
   * request; `null` from a platform that predates the route.
   */
  private capabilities(): Promise<Record<string, unknown> | null> {
    this.capabilitiesRequest ??= (async () => {
      const response = await this.request(`${this.baseUrl}/capabilities`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 404) {
        discardResponse(response);
        return null;
      }
      if (!response.ok) {
        await throwPlatformApiError('Failed to check platform capabilities', response, 'deploy');
      }
      return await response.json<Record<string, unknown> | null>();
    })();
    return this.capabilitiesRequest;
  }

  async supports(capability: PlatformCapability): Promise<boolean> {
    return (await this.capabilities())?.[capability] === true;
  }

  /**
   * Stop before the build when the platform lacks a capability, since an older platform would
   * refuse the manifest only after the upload starts.
   */
  async requireCapability(capability: PlatformCapability, unavailable: string): Promise<void> {
    if (!(await this.supports(capability))) {
      throw new Error(nameInstallationToUpgrade(unavailable, await this.platformProbe()));
    }
  }

  /** Older servers otherwise ignore the execution mode and apply SQL anyway. */
  async requireMigrationSkipSupport(): Promise<void> {
    await this.requireCapability(
      'skipMigrations',
      'deploy: This Void platform does not support --skip-migrations. Ask its administrator to upgrade with `void platform upgrade`.',
    );
  }

  /** Platforms that predate the flag ignore the setting and keep replication on. */
  async requireD1ReadReplicationSupport(): Promise<void> {
    await this.requireCapability(
      'd1ReadReplication',
      'deploy: This Void platform cannot apply `database.readReplication` from void.config.ts. Ask its administrator to upgrade with `void platform upgrade`.',
    );
  }

  /** Older platforms accept a deploy and drop its original sources, which its maps no longer hold. */
  async requireOriginalSourcesSupport(): Promise<void> {
    await this.requireCapability(
      'originalSources',
      "deploy: This Void platform cannot keep the deployment's original sources, which Worker source maps no longer carry. Ask its administrator to upgrade with `void platform upgrade`.",
    );
  }

  /** Platforms that predate `routing.subdomains` ignore it, and its names would answer 404. */
  async requireSubdomainsSupport(): Promise<void> {
    await this.requireCapability(
      'subdomains',
      'deploy: This Void platform does not support `routing.subdomains` from void.config.ts. Ask its administrator to upgrade with `void platform upgrade`.',
    );
  }

  /** The names a deploy with `routing.subdomains` would answer. */
  async getProjectSubdomains(projectId: string): Promise<ProjectSubdomains> {
    try {
      return await this.json<ProjectSubdomains>(
        `${this.baseUrl}/projects/${projectId}/deploy/subdomains`,
        'Failed to check routing.subdomains',
        { permission: 'deploy' },
      );
    } catch (error) {
      // The platform's sentence says what is missing and who can add it.
      if (error instanceof PlatformApiError && (error.status === 409 || error.status === 503)) {
        error.message = platformErrorMessage(parsePlatformErrorBody(error.body)) ?? error.message;
      }
      throw error;
    }
  }

  async requireFlagsSupport(): Promise<void> {
    await this.requireCapability(
      'flagship',
      'deploy: Feature flags are unavailable on this Void platform. Choose a platform with feature flags enabled or configure flags for a direct Cloudflare deployment. See https://void.cloud/guide/flags.',
    );
  }

  /** Reads the platform version from public discovery, without credentials. */
  private async probePlatformVersion(): Promise<PlatformVersionProbe> {
    let response: Response;
    try {
      response = await this.send(`${this.baseUrl}/.well-known/void-platform`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      if (error instanceof PlatformSignInCancelledError) {
        throw error;
      }
      // A network error, a timeout or a missing sign-in says nothing about the version. The real
      // request reports its own error if the platform is unreachable.
      return { kind: 'unknown' };
    }
    if (response.status === 404) {
      discardResponse(response);
      return { kind: 'missing' };
    }
    try {
      const discovery = await readPlatformDiscoveryResponse(this.baseUrl, response);
      return {
        kind: 'version',
        version: discovery.platformVersion,
        installationId: discovery.installationId,
        workerModuleStore: discovery.workerModuleStore === true,
        assetSegments: discovery.assetSegments === true,
      };
    } catch {
      return { kind: 'unknown' };
    }
  }

  private async send(url: string | URL, options: RequestInit): Promise<Response> {
    // A service-token pair is long-lived and was captured before managed deploy
    // scrubs the parent environment. User tokens can be renewed in the browser,
    // so keep checking for a newer environment value when no service pair was
    // captured and let current credentials override the fallback below.
    if (!this.accessHeaders['CF-Access-Client-Id']) {
      ensurePlatformAccessToken(this.baseUrl);
    }
    const send = () => {
      const currentAccessHeaders = cfAccessHeaders(process.env, this.baseUrl);
      const accessHeaders = this.accessHeaders['CF-Access-Client-Id']
        ? this.accessHeaders
        : Object.keys(currentAccessHeaders).length > 0
          ? currentAccessHeaders
          : this.accessHeaders;
      return {
        accessHeaders,
        response: fetch(url, {
          ...options,
          headers: {
            ...(options.headers as Record<string, string>),
            ...accessHeaders,
          },
          redirect: 'manual',
        }),
      };
    };

    const first = send();
    const response = await first.response;
    if (!isCloudflareAccessChallenge(response)) {
      return response;
    }

    // Service-token rejection is an operator/CI configuration error. Never
    // replace a scoped machine credential with an interactive human session.
    if (first.accessHeaders['CF-Access-Client-Id']) {
      return response;
    }

    discardResponse(response);
    // Only at the exact original endpoint. `redirect: 'manual'` above means
    // credentials are never forwarded to the challenge Location.
    return retryWithAccessSignIn(
      this.baseUrl,
      first.accessHeaders['cf-access-token'],
      () => send().response,
    );
  }

  /** Sends an authenticated request and throws `PlatformApiError` unless it succeeds. */
  private async call(
    url: string | URL,
    action: string,
    options: {
      method?: string;
      body?: unknown;
      permission?: ProjectPermission;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const { method, body, permission, signal } = options;
    const res = await this.request(url, {
      ...(method !== undefined && { method }),
      ...(signal !== undefined && { signal }),
      headers:
        body === undefined
          ? { ...this.authHeaders }
          : { 'Content-Type': 'application/json', ...this.authHeaders },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      await throwPlatformApiError(action, res, permission);
    }
    return res;
  }

  private async json<T>(
    url: string | URL,
    action: string,
    options?: {
      method?: string;
      body?: unknown;
      permission?: ProjectPermission;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    return (await this.call(url, action, options)).json<Promise<T>>();
  }

  async startIdentityLink(
    connectionId: string,
  ): Promise<{ id: string; url: string; expiresAt: string }> {
    const result = await this.json<{ id: string; url: string; expiresAt: string }>(
      `${this.baseUrl}/auth/link`,
      'Failed to link login method',
      { method: 'POST', body: { connectionId } },
    );
    const url = new URL(result.url);
    if (
      url.origin !== this.baseUrl ||
      url.pathname !== '/auth/link' ||
      url.username ||
      url.password
    ) {
      throw new Error('auth: Invalid account-link URL from platform.');
    }
    return result;
  }

  async whoami(): Promise<{ id: string; login: string; plan: string }> {
    return this.json(`${this.baseUrl}/me`, 'Failed to fetch user info');
  }

  /** Ends the presented login session and the sessions started from it, such as operator sessions. */
  async logout(): Promise<void> {
    await this.call(`${this.baseUrl}/auth/logout`, 'Failed to end the session', { method: 'POST' });
  }

  /** Ends every login session of the signed-in account, including this one. */
  async signOutEverywhere(): Promise<void> {
    await this.call(`${this.baseUrl}/me/sessions/revoke`, 'Failed to sign out everywhere', {
      method: 'POST',
    });
  }

  async listProjects(): Promise<Array<ProjectResponse>> {
    return this.json(`${this.baseUrl}/projects`, 'Failed to list projects');
  }

  /** A lightweight project list for interactive linking. */
  async listProjectChoices(): Promise<Array<ProjectResponse>> {
    return this.json(`${this.baseUrl}/projects/choices`, 'Failed to list project choices');
  }

  /** Resolve one known project without loading account-wide deployment and traffic summaries. */
  async getProject(projectId: string): Promise<ProjectResponse | null> {
    const res = await this.request(`${this.baseUrl}/projects/${encodeURIComponent(projectId)}`, {
      headers: { ...this.authHeaders },
    });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      await throwPlatformApiError('Failed to get project', res);
    }
    return res.json();
  }

  /** Resolve a slug through the current platform contract. */
  async findProjectBySlug(slug: string): Promise<ProjectResponse | null> {
    const body = await this.json<{ project: ProjectResponse | null }>(
      `${this.baseUrl}/projects/resolve?${new URLSearchParams({ slug })}`,
      'Failed to resolve project',
    );
    return body.project;
  }

  async listProjectTokens(projectId: string): Promise<Array<ProjectDeployCredentialResponse>> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/tokens?${KNOWN_TOKEN_SCOPES}`,
      'Failed to list project tokens',
      {
        permission: 'owner',
      },
    );
  }

  async getProjectZeroTrust(projectId: string): Promise<ProjectZeroTrustResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/zero-trust`,
      'Failed to inspect project Zero Trust',
      { permission: 'read' },
    );
  }

  async setProjectZeroTrust(
    projectId: string,
    protectedProject: boolean,
  ): Promise<ProjectZeroTrustUpdateResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/zero-trust`,
      'Failed to update project Zero Trust',
      { method: 'PUT', body: { protected: protectedProject }, permission: 'settings' },
    );
  }

  /** `tooOld`: what a platform without this route cannot do, for a 404 with no JSON body. */
  private async security<T>(
    path: string,
    action: string,
    options: {
      method?: string;
      body?: unknown;
      permission: ProjectPermission;
      signal?: AbortSignal;
      tooOld?: string;
    },
  ): Promise<T> {
    const { tooOld, ...request } = options;
    try {
      return await this.json<T>(`${this.baseUrl}/projects/${path}`, action, request);
    } catch (error) {
      if (!(error instanceof PlatformApiError)) {
        throw error;
      }
      if (tooOld && error.status === 404 && parsePlatformErrorBody(error.body) === null) {
        throw new Error(
          `project: This Void platform ${tooOld} yet. Ask its administrator to upgrade with \`void platform upgrade\`.`,
          { cause: error },
        );
      }
      throw securityApiError(error);
    }
  }

  async getProjectSecurity(
    projectId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ProjectSecurityStatus> {
    const status = await this.security<
      Omit<ProjectSecurityStatus, 'publicApproval'> & {
        publicApproval?: ProjectSecurityStatus['publicApproval'];
      }
    >(`${projectId}/security`, 'Failed to read project security', {
      permission: 'read',
      ...(options.signal !== undefined && { signal: options.signal }),
    });
    // Older platforms have no public approval, so project members move requests on.
    return {
      ...status,
      publicApproval: status.publicApproval === undefined ? 'project' : status.publicApproval,
    };
  }

  async listProjectSecurityFindings(
    projectId: string,
    query: SecurityFindingQuery,
  ): Promise<SecurityFindingList> {
    const params = new URLSearchParams({
      state: query.state,
      limit: String(query.limit),
      ...(query.urgent ? { urgent: '1' } : {}),
      ...(query.severity ? { severity: query.severity } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
    });
    return this.security(
      `${projectId}/security/findings?${params}`,
      'Failed to list security findings',
      { permission: 'read' },
    );
  }

  async getProjectSecurityFinding(
    projectId: string,
    findingId: string,
  ): Promise<SecurityFindingDetail> {
    return this.security(
      `${projectId}/security/findings/${encodeURIComponent(findingId)}`,
      'Failed to read security finding',
      { permission: 'read' },
    );
  }

  async commentOnProjectSecurityFinding(
    projectId: string,
    findingId: string,
    text: string,
  ): Promise<{ ok: true; id: string }> {
    return this.security(
      `${projectId}/security/findings/${encodeURIComponent(findingId)}/comments`,
      'Failed to comment on security finding',
      { method: 'POST', body: { text }, permission: 'configure' },
    );
  }

  async resolveProjectSecurityFinding(
    projectId: string,
    findingId: string,
    body: { reason: string; comment: string; expectedRevision: number },
  ): Promise<SecurityFindingChange> {
    return this.security(
      `${projectId}/security/findings/${encodeURIComponent(findingId)}/resolve`,
      'Failed to resolve security finding',
      { method: 'POST', body, permission: 'settings' },
    );
  }

  async reopenProjectSecurityFinding(
    projectId: string,
    findingId: string,
    body: { comment: string; expectedRevision: number },
  ): Promise<SecurityFindingChange> {
    return this.security(
      `${projectId}/security/findings/${encodeURIComponent(findingId)}/reopen`,
      'Failed to reopen security finding',
      { method: 'POST', body, permission: 'settings' },
    );
  }

  /** Sets a finding's severity (`null`: back to the scan value). */
  async editProjectSecurityFindingSeverity(
    projectId: string,
    findingId: string,
    body: { severity: string | null; comment: string; expectedRevision: number },
  ): Promise<SecuritySeverityChange> {
    // The finding was read just before, so a plain 404 is a platform without this route.
    return this.security(
      `${projectId}/security/findings/${encodeURIComponent(findingId)}/severity`,
      'Failed to change the severity of the security finding',
      { method: 'POST', body, permission: 'settings', tooOld: 'cannot change finding severity' },
    );
  }

  async listProjectSecurityScans(projectId: string, limit: number): Promise<SecurityScanList> {
    return this.security(
      `${projectId}/security/scans?${new URLSearchParams({ limit: String(limit) })}`,
      'Failed to list security scans',
      { permission: 'deploy' },
    );
  }

  /** The rescan cost check: what a project rescan would run, queuing nothing. */
  async previewProjectSecurityScan(
    projectId: string,
    options: { clientAssets?: boolean } = {},
  ): Promise<SecurityRescanPreview> {
    return this.security(`${projectId}/security/scans`, 'Failed to preview the security scan', {
      method: 'POST',
      body: { dryRun: true, ...(options.clientAssets ? { clientAssets: true } : {}) },
      permission: 'settings',
    });
  }

  async startProjectSecurityScan(
    projectId: string,
    options: { clientAssets?: boolean } = {},
  ): Promise<SecurityRescanQueued> {
    return this.security(`${projectId}/security/scans`, 'Failed to start the security scan', {
      method: 'POST',
      body: options.clientAssets ? { clientAssets: true } : {},
      permission: 'settings',
    });
  }

  /** M32 local check: a platform without the check routes is named as too old. */
  private async securityCheck<T>(
    path: string,
    action: string,
    options: { method?: string; body?: unknown },
  ): Promise<T> {
    return this.security(path, action, {
      ...options,
      permission: 'deploy',
      tooOld: 'cannot run local security checks',
    });
  }

  /** What a local check would run (model, provider notice, estimated cost). Sends no code. */
  async previewProjectSecurityCheck(
    projectId: string,
    tree: SecurityCheckTree,
  ): Promise<SecurityCheckPreview> {
    const body = { dryRun: true, ...tree };
    return this.securityCheck(
      `${projectId}/security/checks`,
      'Failed to prepare the security check',
      { method: 'POST', body },
    );
  }

  /** Stores the check and returns the one presigned upload for its archive. */
  async createProjectSecurityCheck(
    projectId: string,
    tree: SecurityCheckTree,
  ): Promise<SecurityCheckCreated> {
    return this.securityCheck(
      `${projectId}/security/checks`,
      'Failed to start the security check',
      { method: 'POST', body: tree },
    );
  }

  async startProjectSecurityCheck(
    projectId: string,
    checkId: string,
  ): Promise<{ checkId: string; status: string }> {
    return this.securityCheck(
      `${projectId}/security/checks/${encodeURIComponent(checkId)}/start`,
      'Failed to start the security check',
      { method: 'POST', body: {} },
    );
  }

  async getProjectSecurityCheck(projectId: string, checkId: string): Promise<SecurityCheckView> {
    return this.securityCheck(
      `${projectId}/security/checks/${encodeURIComponent(checkId)}`,
      'Failed to read the security check',
      {},
    );
  }

  async setProjectSecurityModel(
    projectId: string,
    body: { model: string | null; acceptProviderNoticeVersion?: number },
  ): Promise<SecurityModelChange> {
    return this.security(`${projectId}/security/model`, 'Failed to set security model', {
      method: 'PUT',
      body,
      permission: 'settings',
    });
  }

  async setProjectSecurityBudget(
    projectId: string,
    monthlyUsd: number | null,
  ): Promise<SecurityBudgetChange> {
    return this.security(`${projectId}/security/budget`, 'Failed to set security budget', {
      method: 'PUT',
      body: { monthlyUsd },
      permission: 'settings',
    });
  }

  async createProjectSecurityPageLink(
    projectId: string,
  ): Promise<{ url: string; expiresAt: string }> {
    return this.security(`${projectId}/security/page-link`, 'Failed to create security page link', {
      method: 'POST',
      permission: 'read',
    });
  }

  /** `requestId`: the open request the caller saw; one closed meanwhile is a 409. */
  async bypassProjectPublicRequest(
    projectId: string,
    reason: string,
    requestId?: string,
  ): Promise<ProjectPublicRequestBypassResponse> {
    return this.security(
      `${projectId}/zero-trust/public-request/bypass`,
      'Failed to bypass the security scan',
      {
        method: 'POST',
        body: requestId === undefined ? { reason } : { reason, requestId },
        permission: 'settings',
      },
    );
  }

  async reconcileProjectZeroTrust(projectId: string): Promise<ProjectZeroTrustUpdateResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/zero-trust/reconcile`,
      'Failed to reconcile project Zero Trust',
      { method: 'POST', permission: 'settings' },
    );
  }

  async createProjectToken(
    projectId: string,
    input: { name?: string; expiresInDays?: number },
  ): Promise<IssuedProjectDeployCredentialResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/tokens`,
      'Failed to create project token',
      {
        method: 'POST',
        body: input,
        permission: 'owner',
      },
    );
  }

  /** Older platforms don't have this route. On the one above they would create a deploy token. */
  async createSecretsToken(
    { projectId, slug }: Readonly<{ projectId: string; slug: string }>,
    input: { name?: string; expiresInDays?: number },
  ): Promise<IssuedProjectDeployCredentialResponse> {
    let issued: IssuedProjectDeployCredentialResponse | null;
    try {
      issued = await this.json(
        `${this.baseUrl}/projects/${projectId}/tokens/secrets`,
        'Failed to create project token',
        { method: 'POST', body: input, permission: 'owner' },
      );
    } catch (error) {
      if (
        error instanceof PlatformApiError &&
        error.status === 404 &&
        error.code !== 'project_not_found'
      ) {
        throw new Error(
          nameInstallationToUpgrade(
            'project: This Void platform cannot create a token that only sets secrets, so no token was created. Ask its administrator to upgrade with `void platform upgrade`.',
            await this.platformProbe(),
          ),
          { cause: error },
        );
      }
      throw error;
    }
    if (!issued?.id) {
      throw new Error(
        `project: The platform gave an unexpected answer, so no token is shown. If \`void project token list --project ${slug}\` shows a new one, revoke it.`,
      );
    }
    if (issued.scopes?.length === 1 && issued.scopes[0] === 'secrets') {
      return issued;
    }
    const wrongToken = 'project: The platform created a token that can do more than set secrets.';
    try {
      await this.revokeProjectToken(projectId, issued.id);
    } catch (error) {
      throw new Error(
        `${wrongToken} Void could not revoke it. Revoke it now with \`void project token revoke ${issued.id} --project ${slug}\`.`,
        { cause: error },
      );
    }
    throw new Error(
      `${wrongToken} Void revoked it. Ask the platform's administrator to upgrade with \`void platform upgrade\`, then run the command again.`,
    );
  }

  async listProjectMembers(projectId: string): Promise<ProjectMemberListResponse> {
    const body = await this.json<ProjectMemberListResponse>(
      `${this.baseUrl}/projects/${projectId}/members`,
      'Failed to list project members',
      { permission: 'read' },
    );
    return { members: body.members, ...(body.warnings ? { warnings: body.warnings } : {}) };
  }

  async listProjectInvitations(projectId: string): Promise<Array<ProjectInvitationResponse>> {
    const body = await this.json<{ invitations: Array<ProjectInvitationResponse> }>(
      `${this.baseUrl}/projects/${projectId}/invitations`,
      'Failed to list project invitations',
      { permission: 'members' },
    );
    return body.invitations;
  }

  async inviteProjectMember(
    projectId: string,
    email: string,
    role: Exclude<ProjectRole, 'owner'>,
  ): Promise<{
    invitation: ProjectInvitationResponse;
    refreshed: boolean;
    delivery: ProjectInvitationDelivery;
  }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/invitations`,
      'Failed to invite project member',
      { method: 'POST', body: { email, role }, permission: 'members' },
    );
  }

  async renewProjectToken(
    projectId: string,
    credentialId: string,
    expiresInDays?: number,
  ): Promise<IssuedProjectDeployCredentialResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/tokens/${encodeURIComponent(credentialId)}/renew?${KNOWN_TOKEN_SCOPES}`,
      'Failed to renew project token',
      { method: 'POST', body: expiresInDays ? { expiresInDays } : {}, permission: 'owner' },
    );
  }

  async updateProjectMemberRole(
    projectId: string,
    userId: string,
    role: Exclude<ProjectRole, 'owner'>,
  ): Promise<{ member: ProjectMemberResponse }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/members/${encodeURIComponent(userId)}`,
      'Failed to change project member role',
      { method: 'PATCH', body: { role }, permission: 'members' },
    );
  }

  async listDurableObjectClasses(projectId: string): Promise<DurableObjectClassesResponse> {
    return this.durableObjects(projectId, '', 'Failed to list Durable Object classes', {
      permission: 'read',
    });
  }

  /** What deleting a class would remove. Fails with the reason when it can't be deleted. */
  async reviewDurableObjectDeletion(
    projectId: string,
    className: string,
  ): Promise<DurableObjectDeletionResponse> {
    return this.durableObjects(
      projectId,
      `/${encodeURIComponent(className)}/deletion`,
      'Failed to review the Durable Object class',
      { permission: 'settings' },
    );
  }

  async deleteDurableObjectClass(
    projectId: string,
    { className, confirmation }: DurableObjectDeletionResponse,
  ): Promise<{
    className: string;
    /** `pending` while the platform still has to retry deleting the data at Cloudflare. */
    storage: 'deleted' | 'pending';
    retiredDeployments: Array<string>;
    /** Classes the project has left. */
    remaining: number;
    limit: number;
  }> {
    return this.durableObjects(
      projectId,
      `/${encodeURIComponent(className)}?confirmation=${encodeURIComponent(confirmation)}`,
      'Failed to delete the Durable Object class',
      { method: 'DELETE', permission: 'settings' },
    );
  }

  private async durableObjects<T>(
    projectId: string,
    path: string,
    action: string,
    options: { method?: string; permission: ProjectPermission },
  ): Promise<T> {
    try {
      return await this.json<T>(
        `${this.baseUrl}/projects/${projectId}/durable-objects${path}`,
        action,
        options,
      );
    } catch (error) {
      if (
        error instanceof PlatformApiError &&
        error.status === 404 &&
        parsePlatformErrorBody(error.body) === null
      ) {
        throw new Error(
          'project: This Void platform cannot list or delete Durable Object classes yet. Ask its administrator to upgrade with `void platform upgrade`.',
          { cause: error },
        );
      }
      // A refusal is one sentence with its next step, such as deploying without the class first.
      const message =
        error instanceof PlatformApiError
          ? platformErrorMessage(parsePlatformErrorBody(error.body))
          : undefined;
      throw error instanceof PlatformApiError && error.status < 500 && message
        ? new CliCommandError(`project: ${message}`, error.code ?? 'request_failed', error.status)
        : error;
    }
  }

  async revokeProjectToken(projectId: string, credentialId: string): Promise<{ ok: boolean }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/tokens/${encodeURIComponent(credentialId)}`,
      'Failed to revoke project token',
      { method: 'DELETE', permission: 'owner' },
    );
  }

  async removeProjectMember(projectId: string, userId: string): Promise<void> {
    await this.call(
      `${this.baseUrl}/projects/${projectId}/members/${encodeURIComponent(userId)}`,
      'Failed to remove project member',
      { method: 'DELETE', permission: 'members' },
    );
  }

  async revokeProjectInvitation(projectId: string, invitationId: string): Promise<void> {
    await this.call(
      `${this.baseUrl}/projects/${projectId}/invitations/${encodeURIComponent(invitationId)}`,
      'Failed to revoke project invitation',
      { method: 'DELETE', permission: 'members' },
    );
  }

  async leaveProject(projectId: string): Promise<void> {
    await this.call(`${this.baseUrl}/projects/${projectId}/leave`, 'Failed to leave project', {
      method: 'POST',
    });
  }

  async listPendingProjectInvitations(): Promise<Array<ProjectInvitationResponse>> {
    const body = await this.json<{ invitations: Array<ProjectInvitationResponse> }>(
      `${this.baseUrl}/me/project-invitations`,
      'Failed to list pending project invitations',
    );
    return body.invitations;
  }

  async respondToProjectInvitation(
    invitationId: string,
    action: 'accept' | 'decline',
  ): Promise<void> {
    await this.call(
      `${this.baseUrl}/project-invitations/${encodeURIComponent(invitationId)}/${action}`,
      `Failed to ${action} project invitation`,
      { method: 'POST' },
    );
  }

  async listDeployments(projectId: string): Promise<DeploymentListResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/deployments`,
      'Failed to list deployments',
      {
        permission: 'read',
      },
    );
  }

  async rollback(
    projectId: string,
    deploymentId: string,
    options?: {
      allowDestructive?: Array<string>;
      /** An older platform ignores it, and never asks for it. */
      allowMissingMigrations?: Array<string>;
    },
  ): Promise<{
    ok: boolean;
    deploymentId?: string;
    migrationDiff?: Array<string>;
    certificateWarning?: string;
    error?: string;
  }> {
    const body: RollbackRequest = {
      deploymentId,
    };
    if (options?.allowDestructive && options.allowDestructive.length > 0) {
      body.allowDestructive = options.allowDestructive;
    }
    if (options?.allowMissingMigrations) {
      body.allowMissingMigrations = options.allowMissingMigrations;
    }
    return this.json(`${this.baseUrl}/projects/${projectId}/rollback`, 'Rollback failed', {
      method: 'POST',
      body,
      permission: 'deploy',
    });
  }

  async cancelDeployment(
    projectId: string,
    deploymentId: string,
  ): Promise<{ ok: boolean; deploymentId: string; status: string }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/deployments/${deploymentId}/cancel`,
      'Cancel deployment failed',
      { method: 'POST', permission: 'deploy' },
    );
  }

  async createProject(slug: string): Promise<CreateProjectResponse> {
    return this.json(`${this.baseUrl}/projects`, 'Failed to create project', {
      method: 'POST',
      body: { slug },
    });
  }

  async preflight(
    projectId: string,
    assetManifest: Record<string, { hash: string; size: number }>,
    hasWorker?: boolean,
  ): Promise<{ needed: Array<string>; total: number; skipped: number }> {
    const total = Object.keys(assetManifest).length;
    // A segment platform may then also ask for stored assets it wants packed into new segments.
    const assetSegments = await this.supportsAssetSegments();
    try {
      const res = await this.request(`${this.baseUrl}/projects/${projectId}/deploy/preflight`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.authHeaders,
        },
        body: JSON.stringify({
          assetManifest,
          ...(hasWorker && { hasWorker }),
          ...(assetSegments && { assetSegments }),
        }),
      });

      if (!res.ok) {
        const error = new PlatformApiError(
          'Preflight failed',
          res.status,
          await res.text(),
          isCloudflareAccessChallenge(res) ? undefined : 'deploy',
        );
        // Only a segment platform refuses per-asset uploads, so ask again with segments.
        if (
          !assetSegments &&
          res.status === 426 &&
          parsePlatformErrorBody(error.body)?.reason === 'asset_segments_required'
        ) {
          this.assetSegmentsRequired = true;
          return await this.preflight(projectId, assetManifest, hasWorker);
        }
        if (isPreflightRejection(error)) {
          throw error;
        }
        // Preflight not supported or error — fall back to uploading everything
        return { needed: Object.keys(assetManifest), total, skipped: 0 };
      }

      // oxlint-disable-next-line typescript/return-await -- A malformed preflight response must propagate instead of triggering an upload of all assets.
      return res.json();
    } catch (error) {
      if (isPreflightRejection(error)) {
        throw error;
      }
      // Network error — fall back to uploading everything
      return { needed: Object.keys(assetManifest), total, skipped: 0 };
    }
  }

  /**
   * Requests one presigned R2 PUT per asset, keyed by BLAKE3. The platform
   * presigns at most `DEPLOY_UPLOAD_URLS_BATCH_LIMIT` assets per request, so a
   * larger upload is sent as several requests.
   */
  async requestUploadUrls(
    projectId: string,
    assets: Array<DeployAssetUploadRequest>,
  ): Promise<Record<string, { url: string; headers: Record<string, string> }>> {
    const urls: Record<string, { url: string; headers: Record<string, string> }> = {};
    for (let start = 0; start < assets.length; start += DEPLOY_UPLOAD_URLS_BATCH_LIMIT) {
      const batch = assets.slice(start, start + DEPLOY_UPLOAD_URLS_BATCH_LIMIT);
      Object.assign(urls, await this.requestUploadUrlBatch(projectId, batch));
    }
    return urls;
  }

  private async requestUploadUrlBatch(
    projectId: string,
    assets: Array<DeployAssetUploadRequest>,
  ): Promise<Record<string, { url: string; headers: Record<string, string> }>> {
    const url = `${this.baseUrl}/projects/${projectId}/deploy/upload-urls`;
    this.cliLog?.info('upload_urls_post', { url, assetCount: assets.length });

    const res = await this.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.authHeaders,
      },
      body: JSON.stringify({ assets }),
    });

    const cfRay = res.headers.get('cf-ray');
    const cfCacheStatus = res.headers.get('cf-cache-status');
    this.cliLog?.info('upload_urls_response', {
      status: res.status,
      cfRay,
      cfCacheStatus,
    });

    if (!res.ok) {
      await throwPlatformApiError('Failed to request upload URLs', res, 'deploy');
    }

    const json = await res.json<{
      urls: Record<string, { url: string; headers: Record<string, string> }>;
    }>();
    return json.urls;
  }

  /**
   * Requests presigned conditional PUTs for asset segments, in `segments` order. Only platforms
   * that advertise `assetSegments` accept this. Segments the platform already stores get `null`.
   * The platform names at most `ASSET_SEGMENT_URLS_BATCH_LIMIT` segments per request, so more are
   * sent as several requests.
   */
  async requestAssetSegmentUrls(
    projectId: string,
    segments: ReadonlyArray<DeployAssetSegment>,
  ): Promise<DeployAssetSegmentUrlsResponse['uploads']> {
    const url = `${this.baseUrl}/projects/${projectId}/deploy/asset-segment-urls`;
    const uploads: DeployAssetSegmentUrlsResponse['uploads'] = [];
    for (let start = 0; start < segments.length; start += ASSET_SEGMENT_URLS_BATCH_LIMIT) {
      const batch = segments.slice(start, start + ASSET_SEGMENT_URLS_BATCH_LIMIT);
      this.cliLog?.info('asset_segment_urls_post', { url, segmentCount: batch.length });
      const res = await this.request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders },
        body: JSON.stringify({ segments: batch }),
      });
      this.cliLog?.info('asset_segment_urls_response', {
        status: res.status,
        cfRay: res.headers.get('cf-ray'),
      });
      if (!res.ok) {
        await throwPlatformApiError('Failed to request asset upload URLs', res, 'deploy');
      }
      // Each URL is signed for one segment, so an answer that does not match the request one
      // for one must not start.
      const { uploads: answered } = await res.json<DeployAssetSegmentUrlsResponse>();
      if (!Array.isArray(answered) || answered.length !== batch.length) {
        throw new Error('Invalid asset upload URLs from platform.');
      }
      uploads.push(...answered);
    }
    return uploads;
  }

  /**
   * Requests one presigned R2 PUT per Worker module, in `modules` order. The
   * platform refuses a Worker over Cloudflare's size limit here (413
   * `worker_too_large`), before any bytes are uploaded.
   */
  async requestWorkerUploadUrls(
    projectId: string,
    modules: Array<DeployWorkerModule>,
  ): Promise<DeployWorkerUploadResponse> {
    const res = await this.postWorkerUploadRequest(projectId, { modules });

    // Module i uploads to urls[i], so a short or malformed list must not start.
    const json = await res.json<Partial<DeployWorkerUploadResponse> | null>();
    if (
      typeof json?.id !== 'string' ||
      !json.id ||
      !Array.isArray(json.urls) ||
      json.urls.length !== modules.length ||
      !json.urls.every(
        (entry) =>
          typeof entry?.url === 'string' && typeof entry.headers === 'object' && !!entry.headers,
      )
    ) {
      throw new Error('Invalid worker upload URLs from platform.');
    }
    return { id: json.id, urls: json.urls };
  }

  /**
   * Requests presigned R2 PUTs into the project's Worker module store. Only
   * platforms that advertise `workerModuleStore` accept this. The answer holds
   * one PUT per distinct SHA-256 the store does not hold yet, and none for
   * modules it already has. The platform refuses a Worker over Cloudflare's
   * size limit here too.
   */
  async requestWorkerStoreUploadUrls(
    projectId: string,
    modules: Array<DeployWorkerStoreModule>,
    originalSources?: DeployOriginalSources & { md5: string },
  ): Promise<DeployWorkerStoreUploadResponse> {
    const res = await this.postWorkerUploadRequest(projectId, {
      modules,
      store: true,
      ...(originalSources && { originalSources }),
    });

    // Each URL is signed for one hash, so an entry for a hash the CLI did not
    // ask for, or one without a URL, must not start.
    const json = await res.json<Partial<DeployWorkerStoreUploadResponse> | null>();
    const requested = new Set(
      [...modules, ...(originalSources ? [originalSources] : [])].map((module) => module.sha256),
    );
    const uploads = json?.uploads;
    if (
      typeof json?.id !== 'string' ||
      !json.id ||
      typeof uploads !== 'object' ||
      uploads === null ||
      Array.isArray(uploads) ||
      !Object.entries(uploads).every(
        ([sha256, entry]) =>
          requested.has(sha256) &&
          typeof entry?.url === 'string' &&
          typeof entry.headers === 'object' &&
          entry.headers !== null &&
          !Array.isArray(entry.headers) &&
          Object.values(entry.headers).every((value) => typeof value === 'string'),
      )
    ) {
      throw new Error('Invalid worker upload URLs from platform.');
    }
    return { id: json.id, uploads };
  }

  private async postWorkerUploadRequest(
    projectId: string,
    request: DeployWorkerUploadRequest,
  ): Promise<Response> {
    const url = `${this.baseUrl}/projects/${projectId}/deploy/worker-upload-urls`;
    this.cliLog?.info('worker_upload_urls_post', {
      url,
      moduleCount: request.modules.length,
      store: request.store === true,
    });

    const res = await this.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.authHeaders,
      },
      body: JSON.stringify(request),
    });
    this.cliLog?.info('worker_upload_urls_response', {
      status: res.status,
      cfRay: res.headers.get('cf-ray'),
    });

    if (!res.ok) {
      await throwPlatformApiError('Failed to request worker upload URLs', res, 'deploy');
    }
    return res;
  }

  async *finalizeDeploy(
    projectId: string,
    payload: ManifestOnlyDeployPayload,
  ): AsyncGenerator<DeployEvent> {
    const url = `${this.baseUrl}/projects/${projectId}/deploy`;
    yield* this.streamDeployRequest(url, projectId, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.authHeaders,
        'x-void-deploy-idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify(payload),
    });
  }

  private async *streamDeployRequest(
    url: string,
    projectId: string,
    init: RequestInit,
  ): AsyncGenerator<DeployEvent> {
    const cliLog = this.cliLog;
    cliLog?.info('deploy_post', { url });

    let res: Response;
    let attempts = 0;
    try {
      res = await retry(
        (attempt) => {
          attempts = attempt + 1;
          return this.request(url, init);
        },
        {
          delays: DEPLOY_POST_BACKOFF_MS,
          retryOn: (err, attempt) => {
            if (!(err instanceof TypeError)) {
              return false;
            }
            cliLog?.warn('deploy_fetch_retry', {
              url,
              attempt: attempt + 1,
              delayMs: DEPLOY_POST_BACKOFF_MS[attempt],
              error: errorMessage(err),
            });
            return true;
          },
        },
      );
    } catch (err) {
      cliLog?.error('deploy_fetch_rejected', err, { url, attempts });
      throw err;
    }

    const cfRay = res.headers.get('cf-ray');
    const cfCacheStatus = res.headers.get('cf-cache-status');
    cliLog?.info('deploy_response', {
      status: res.status,
      cfRay,
      cfCacheStatus,
      contentType: res.headers.get('content-type'),
    });

    if (!res.ok) {
      const body = await res.text();
      if (res.status === 409) {
        // A deployment is in flight: possibly an earlier attempt of this deploy.
        const parsed = parsePlatformErrorBody(body);
        if (parsed?.deployment) {
          cliLog?.warn('deploy_conflict', {
            url,
            deploymentId: parsed.deployment,
            error: parsed.error,
          });
          throw new DeployConflictError(
            parsed.deployment,
            platformErrorMessage(parsed) ??
              // Platforms before 1.19.0 put the explanation in `error`.
              platformErrorMessage({ message: parsed.error }) ??
              'deploy in progress',
          );
        }
        // The module store lost uploaded modules before admission.
        const missing = readWorkerModulesMissing(body);
        if (missing) {
          cliLog?.warn('deploy_worker_modules_missing', { url, missingCount: missing.length });
          throw new WorkerModulesMissingError(
            body,
            missing,
            isCloudflareAccessChallenge(res) ? undefined : 'deploy',
          );
        }
      }
      throw new PlatformApiError(
        'Deploy failed',
        res.status,
        body,
        isCloudflareAccessChallenge(res) ? undefined : 'deploy',
      );
    }

    const receipt = res.headers.get('x-void-deployment-id');
    const observationDeadline = Date.now() + DEPLOY_OBSERVATION_DEADLINE_MS;
    if (receipt === null || !/^[A-Za-z0-9_-]{1,128}$/.test(receipt)) {
      discardResponse(res);
      throw new Error(
        receipt === null
          ? 'Platform returned no deployment receipt.'
          : 'Invalid deployment receipt from platform.',
      );
    }
    let cursor = 0;
    let terminal = false;
    // The platform owns execution independently of this observer. Capturing
    // the ID before the first byte also permits recovery when start was lost.
    if (!res.body) {
      yield { event: 'start', deploymentId: receipt };
      yield* this.followDeploymentEvents(projectId, receipt, cursor, observationDeadline);
      return;
    }
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let bytesRead = 0;
    let firstByteAt: number | null = null;
    const startedAt = Date.now();
    let eventCount = 0;
    let lastEventName = '<none>';
    let streamFinished = false;
    const read = () =>
      within(
        {
          ms: Math.min(DEPLOY_OBSERVATION_TIMEOUT_MS, observationDeadline - Date.now()),
          reason: () =>
            Date.now() >= observationDeadline
              ? new DeploymentObservationTimeoutError(receipt)
              : new TypeError('Deployment event stream timed out.'),
        },
        () => reader.read(),
      );
    const parseLine = (line: string): SequencedDeployEvent | null => {
      if (Buffer.byteLength(line) > DEPLOY_EVENT_MAX_BYTES) {
        throw new DeploymentProtocolError('Deployment event exceeds the platform response limit.');
      }
      if (!line.trim()) {
        return null;
      }
      const event = parseDeployEvent(JSON.parse(line));
      if (event.seq !== undefined) {
        if (event.seq <= cursor) {
          return null;
        }
        cursor = event.seq;
      }
      eventCount++;
      lastEventName = event.event;
      cliLog?.info('deploy_event', { eventCount, event: lastEventName, raw: line.slice(0, 200) });
      // The receipt already supplied start, but still advance its sequence.
      if (event.event === 'start') {
        return null;
      }
      terminal = event.event === 'done' || event.event === 'error';
      return event;
    };

    try {
      yield { event: 'start', deploymentId: receipt };
      while (true) {
        const { done, value } = await read();
        if (Date.now() >= observationDeadline) {
          throw new DeploymentObservationTimeoutError(receipt);
        }
        if (done) {
          streamFinished = true;
          buffer += decoder.decode();
          const event = parseLine(buffer);
          if (event) {
            yield event;
          }
          cliLog?.info('deploy_stream_eof', {
            bytesRead,
            eventCount,
            lastEvent: lastEventName,
          });
          break;
        }
        if (firstByteAt === null) {
          firstByteAt = Date.now() - startedAt;
          cliLog?.info('deploy_stream_ttfb', { ttfbMs: firstByteAt });
        }
        bytesRead += value.byteLength;
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          const event = parseLine(line);
          if (event) {
            yield event;
            if (terminal) {
              return;
            }
          }
        }
        if (Buffer.byteLength(buffer) > DEPLOY_EVENT_MAX_BYTES) {
          throw new DeploymentProtocolError(
            'Deployment event exceeds the platform response limit.',
          );
        }
      }
    } catch (err) {
      cliLog?.error('deploy_stream_error', err, {
        bytesRead,
        eventCount,
        lastEvent: lastEventName,
      });
      // Parse/protocol errors are not transient transport failures. Never hide
      // them behind polling, and never replay a POST that yielded a receipt.
      if (
        err instanceof DeploymentObservationTimeoutError ||
        err instanceof DeploymentProtocolError ||
        err instanceof SyntaxError ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        throw err;
      }
    } finally {
      if (!streamFinished) {
        // An underlying cancellation can stall; observer cleanup must not wait
        // indefinitely for a closed or broken network connection.
        void reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }
    if (!terminal) {
      yield* this.followDeploymentEvents(projectId, receipt, cursor, observationDeadline);
    }
  }

  private async *followDeploymentEvents(
    projectId: string,
    deploymentId: string,
    since: number,
    deadline: number,
  ): AsyncGenerator<DeployEvent> {
    let cursor = since;
    let failures = 0;
    while (Date.now() < deadline) {
      const url = `${this.baseUrl}/projects/${encodeURIComponent(projectId)}/deployments/${encodeURIComponent(deploymentId)}/events?since=${cursor}`;
      let page: {
        deploymentId: string;
        events: Array<{ seq: number; event: unknown }>;
        lastSeq: number;
        terminal: boolean;
        heartbeat?: unknown;
      };
      try {
        const response = await this.request(url, {
          headers: { ...this.authHeaders },
          signal: AbortSignal.timeout(
            Math.max(1, Math.min(DEPLOY_OBSERVATION_TIMEOUT_MS, deadline - Date.now())),
          ),
        });
        if (!response.ok) {
          await throwPlatformApiError('Failed to observe deployment', response, 'read');
        }
        page = await response.json<typeof page>();
        if (Date.now() >= deadline) {
          throw new DeploymentObservationTimeoutError(deploymentId);
        }
      } catch (err) {
        const transient =
          err instanceof TypeError ||
          (err instanceof DOMException && err.name === 'TimeoutError') ||
          (err instanceof PlatformApiError && (err.status === 429 || err.status >= 500));
        if (!transient || failures >= DEPLOY_OBSERVATION_BACKOFF_MS.length) {
          throw err;
        }
        const delayMs = DEPLOY_OBSERVATION_BACKOFF_MS[failures++];
        this.cliLog?.warn('deploy_observation_retry', { deploymentId, cursor, delayMs });
        await sleep(Math.min(delayMs, Math.max(0, deadline - Date.now())));
        continue;
      }
      failures = 0;
      if (
        !page ||
        page.deploymentId !== deploymentId ||
        !Array.isArray(page.events) ||
        page.events.length > 1000 ||
        !Number.isSafeInteger(page.lastSeq) ||
        page.lastSeq < cursor ||
        typeof page.terminal !== 'boolean'
      ) {
        throw new Error('Invalid deployment observation response from platform.');
      }
      let previousSeq = 0;
      for (const row of page.events) {
        if (
          !row ||
          !Number.isSafeInteger(row.seq) ||
          row.seq <= previousSeq ||
          row.seq > page.lastSeq
        ) {
          throw new Error('Invalid deployment observation sequence from platform.');
        }
        previousSeq = row.seq;
        const event = parseDeployEvent(row.event);
        if (row.seq <= cursor) {
          continue;
        }
        cursor = row.seq;
        if (event.event !== 'start') {
          yield event;
        }
        if (event.event === 'done' || event.event === 'error') {
          return;
        }
      }
      // Never skip a missing event merely because the server advertises a
      // later high-water mark. Only consumed events advance the cursor.
      if (page.terminal) {
        throw new Error('Platform finished deployment without a terminal result.');
      }
      if (page.heartbeat !== undefined) {
        const heartbeat = parseDeployEvent(page.heartbeat);
        if (
          heartbeat.event !== 'heartbeat' ||
          (heartbeat.deploymentId !== undefined && heartbeat.deploymentId !== deploymentId)
        ) {
          throw new DeploymentProtocolError('Invalid deployment observation heartbeat.');
        }
        yield heartbeat;
      }
      await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
    }
    throw new DeploymentObservationTimeoutError(deploymentId);
  }

  async listSecrets(projectId: string): Promise<Array<{ name: string }>> {
    return this.json(`${this.baseUrl}/projects/${projectId}/secrets`, 'Failed to list secrets', {
      permission: 'configure',
    });
  }

  /** `project` is the project's ID, or its slug with a project token. */
  async setSecret(project: string, name: string, value: string): Promise<SecretResponse> {
    try {
      return await this.json(
        `${this.baseUrl}/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(name)}`,
        'Failed to set secret',
        { method: 'PUT', body: { value }, permission: 'configure' },
      );
    } catch (error) {
      if (
        this.hasProjectToken &&
        error instanceof PlatformApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        // The platform's sentence says what the token can do, and who can replace it.
        const message = platformErrorMessage(parsePlatformErrorBody(error.body));
        error.message = message ? `secret: ${message}` : error.message;
      }
      throw error;
    }
  }

  async setFlag(
    projectId: string,
    key: string,
    value: FlagValue,
    replaceDefinition?: boolean,
  ): Promise<void> {
    const result = await this.json<{ ok?: boolean; key?: string; value?: unknown }>(
      `${this.baseUrl}/projects/${encodeURIComponent(projectId)}/flags/${encodeURIComponent(key)}`,
      'Failed to set flag',
      { method: 'PUT', body: { value, replaceDefinition }, permission: 'configure' },
    );
    if (
      result?.ok !== true ||
      result.key !== key ||
      !isFlagValue(result.value) ||
      canonicalJson(result.value) !== canonicalJson(value)
    ) {
      throw new Error('flags: The platform did not confirm the flag update.');
    }
  }

  async deleteProject(projectId: string): Promise<DeleteProjectResponse> {
    return this.json(`${this.baseUrl}/projects/${projectId}`, 'Failed to delete project', {
      method: 'DELETE',
      permission: 'owner',
    });
  }

  async getMigrationStatus(
    projectId: string,
    dialect?: 'sqlite' | 'postgresql' | 'mysql',
  ): Promise<{
    applied: Array<{ name: string; applied_at: string }>;
    /** The binding of the D1 database they are in. Missing without one, and from an older platform. */
    database?: string;
  }> {
    const url = new URL(`${this.baseUrl}/projects/${projectId}/migrations`);
    if (dialect) {
      url.searchParams.set('dialect', dialect);
    }
    try {
      return await this.json(url, 'Failed to get migration status', { permission: 'read' });
    } catch (error) {
      throwReadError(error, 'db');
    }
  }

  async applyRemoteMigrations(
    projectId: string,
    migrations: Array<{ name: string; sql: string }>,
    /** What was applied when `migrations` was put together. An older platform ignores it. */
    expectedApplied: ReadonlyArray<string>,
    /** The binding of the database that has them. The platform migrates no other one. */
    database: string | undefined,
  ): Promise<{
    ok: boolean;
    applied: Array<string>;
    skipped: Array<string>;
    error?: string;
    /** The D1 bookmark saved first. Missing from an older platform. */
    restorePoint?: string;
  }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/migrations/apply`,
      'Failed to apply remote migrations',
      { method: 'POST', body: { migrations, expectedApplied, database }, permission: 'configure' },
    );
  }

  async restoreDatabase(
    projectId: string,
    target: { bookmark: string } | { timestamp: string },
    /** The binding that the user confirmed. The platform restores no other database. */
    database: string,
  ): Promise<{
    previousBookmark?: string;
    applied?: Array<string>;
    /** Why the platform could not read the applied migrations of the restored database. */
    migrationsError?: string;
  }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/database/restore`,
      'Failed to restore the database',
      { method: 'POST', body: { ...target, database }, permission: 'configure' },
    );
  }

  async renameMigrations(
    projectId: string,
    renames: Array<{ from: string; to: string }>,
  ): Promise<{ ok: boolean }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/migrations/rename`,
      'Failed to rename remote migrations',
      { method: 'POST', body: { renames }, permission: 'configure' },
    );
  }

  async addDomain(projectId: string, hostname: string): Promise<DomainResponse> {
    return this.json(`${this.baseUrl}/projects/${projectId}/domains`, 'Failed to add domain', {
      method: 'POST',
      body: { hostname },
      permission: 'settings',
    });
  }

  async listDomains(projectId: string): Promise<Array<DomainResponse>> {
    return this.json(`${this.baseUrl}/projects/${projectId}/domains`, 'Failed to list domains', {
      permission: 'read',
    });
  }

  async getDomainStatus(projectId: string, domainId: string): Promise<DomainStatusResponse> {
    try {
      return await this.json(
        `${this.baseUrl}/projects/${projectId}/domains/${domainId}`,
        'Failed to get domain status',
        { permission: 'read' },
      );
    } catch (error) {
      throwReadError(error, 'domain');
    }
  }

  async removeDomain(
    projectId: string,
    domainId: string,
  ): Promise<{ ok: boolean; warnings?: Array<string> }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/domains/${domainId}`,
      'Failed to remove domain',
      { method: 'DELETE', permission: 'settings' },
    );
  }

  async deleteSecret(projectId: string, name: string): Promise<SecretResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/secrets/${encodeURIComponent(name)}`,
      'Failed to delete secret',
      { method: 'DELETE', permission: 'configure' },
    );
  }

  async getResources(projectId: string): Promise<Array<{ type: string; binding_name: string }>> {
    return this.json(`${this.baseUrl}/projects/${projectId}/resources`, 'Failed to get resources', {
      permission: 'read',
    });
  }

  async createPrerenderToken(projectId: string): Promise<string> {
    const body = await this.json<{ token: string }>(
      `${this.baseUrl}/projects/${projectId}/prerender-token`,
      'Failed to create prerender token',
      { method: 'POST', permission: 'deploy' },
    );
    return body.token;
  }

  async provisionDatabase(projectId: string, connectionString: string): Promise<{ ok: boolean }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/database`,
      'Failed to provision database',
      { method: 'POST', body: { connectionString }, permission: 'configure' },
    );
  }

  async setDatabaseUrl(projectId: string, connectionString: string): Promise<{ ok: boolean }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/database-url`,
      'Failed to update database URL',
      { method: 'PUT', body: { connectionString }, permission: 'configure' },
    );
  }

  async getDatabaseUrl(projectId: string): Promise<{ url: string }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/database-url`,
      'Failed to fetch database URL',
      { permission: 'owner' },
    );
  }

  async purgeCache(projectId: string): Promise<{ purged: number }> {
    return this.json(`${this.baseUrl}/projects/${projectId}/revalidate`, 'Cache purge failed', {
      method: 'POST',
      body: { all: true },
      permission: 'deploy',
    });
  }

  async getLogs(
    projectId: string,
    since: string,
    limit = 200,
    deploymentId?: string,
    level?: string,
  ): Promise<LogsResult> {
    const params = new URLSearchParams({
      since,
      limit: String(limit),
    });
    if (deploymentId) {
      params.set('deploymentId', deploymentId);
    }
    if (level && level !== 'all') {
      params.set('level', level);
    }
    let json: { data: Array<LogEntry>; runtimeLogs?: unknown };
    try {
      json = await this.json(
        `${this.baseUrl}/projects/${projectId}/logs?${params}`,
        'Failed to fetch logs',
        {
          permission: 'read',
        },
      );
    } catch (error) {
      throwReadError(error, 'logs');
    }
    return {
      entries: json.data,
      ...(json.runtimeLogs === 'minimal' ? { runtimeLogs: 'minimal' as const } : {}),
    };
  }

  async getRequests(
    projectId: string,
    since: string,
    limit = 200,
    status?: string,
  ): Promise<RequestsResult> {
    const params = new URLSearchParams({
      since,
      limit: String(limit),
    });
    if (status && status !== 'all') {
      params.set('status', status);
    }
    let json: { data: Array<RequestEntry>; runtimeLogs?: unknown };
    try {
      json = await this.json(
        `${this.baseUrl}/projects/${projectId}/requests?${params}`,
        'Failed to fetch requests',
        { permission: 'read' },
      );
    } catch (error) {
      throwReadError(error, 'requests');
    }
    return {
      entries: json.data,
      ...(json.runtimeLogs === 'minimal' ? { runtimeLogs: 'minimal' as const } : {}),
    };
  }

  /** Page views of a project; any member with read access may call it. */
  async getProjectAnalytics(
    projectId: string,
    query: ProjectAnalyticsQuery,
  ): Promise<ProjectAnalyticsBody> {
    const params = new URLSearchParams({ range: query.range, traffic: query.traffic });
    if (query.host) {
      params.set('host', query.host);
    }
    if (query.path) {
      params.set('path', query.path);
    }
    return this.analytics(`${projectId}/analytics?${params}`, 'Failed to read analytics', {
      permission: 'read',
    });
  }

  /** Page views grouped by path, user agent, or both; any member with read access may call it. */
  async getProjectAnalyticsBreakdown(
    projectId: string,
    query: ProjectAnalyticsBreakdownQuery,
  ): Promise<ProjectAnalyticsBreakdownBody> {
    const params = new URLSearchParams({
      by: query.by.join(','),
      range: query.range,
      traffic: query.traffic,
      limit: String(query.limit),
    });
    if (query.host) {
      params.set('host', query.host);
    }
    if (query.path) {
      params.set('path', query.path);
    }
    try {
      return await this.json<ProjectAnalyticsBreakdownBody>(
        `${this.baseUrl}/projects/${projectId}/analytics/breakdown?${params}`,
        'Failed to read analytics',
        { permission: 'read' },
      );
    } catch (error) {
      // A platform from before the breakdown answers a plain 404, even when it has analytics.
      if (
        error instanceof PlatformApiError &&
        error.status === 404 &&
        parsePlatformErrorBody(error.body) === null
      ) {
        throw new Error(
          'project: This Void platform does not support --by yet. Ask its administrator to upgrade with `void platform upgrade`.',
          { cause: error },
        );
      }
      throw error instanceof PlatformApiError ? analyticsApiError(error) : error;
    }
  }

  /** Turn page-view collection on or off; owners and project administrators may call it. */
  async setProjectAnalytics(
    projectId: string,
    enabled: boolean,
  ): Promise<ProjectAnalyticsSettingsBody> {
    return this.analytics(`${projectId}/analytics/settings`, 'Failed to change analytics', {
      method: 'PUT',
      body: { enabled },
      permission: 'settings',
    });
  }

  private async analytics<T>(
    path: string,
    action: string,
    options: { method?: string; body?: unknown; permission: ProjectPermission },
  ): Promise<T> {
    try {
      return await this.json<T>(`${this.baseUrl}/projects/${path}`, action, options);
    } catch (error) {
      throw error instanceof PlatformApiError ? analyticsApiError(error) : error;
    }
  }

  async listBuilds(projectId: string, limit = 20): Promise<Array<BuildSummary>> {
    const params = new URLSearchParams({ limit: String(limit) });
    const json = await this.json<{ builds: Array<BuildSummary> }>(
      `${this.baseUrl}/projects/${projectId}/builds?${params}`,
      'Failed to list builds',
      { permission: 'read' },
    );
    return json.builds;
  }

  async getBuildLogs(projectId: string, buildId: string, since = 0): Promise<BuildLogsResponse> {
    const params = new URLSearchParams({ since: String(since) });
    return this.json(
      `${this.baseUrl}/projects/${projectId}/builds/${buildId}/logs?${params}`,
      'Failed to fetch build logs',
      { permission: 'read' },
    );
  }

  async getGithubInstallUrl(): Promise<{ url: string }> {
    return this.json(`${this.baseUrl}/github/install-url`, 'Failed to get GitHub install URL');
  }

  async listGithubInstallations(): Promise<Array<GithubInstallation>> {
    return this.json(`${this.baseUrl}/github/installations`, 'Failed to list GitHub installations');
  }

  async connectGithub(
    projectId: string,
    body: {
      installationId: string;
      repoFullName: string;
      branch?: string;
      buildExecutor?: 'container' | 'github_actions';
      workflowPath?: string;
      connectGrant?: string;
      codeVerifier?: string;
    },
  ): Promise<GithubConnection> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/github`,
      'Failed to connect GitHub repository',
      { method: 'POST', body, permission: 'settings' },
    );
  }

  /**
   * Start the per-repo connect authorization for a non-owner org member. The
   * callback carries `?connect_grant=<signed>` or `?error=repo_not_accessible`.
   */
  async getGithubConnectAuthorizeUrl(
    redirect: string,
    codeChallenge: string,
    installationId: string,
    repoFullName: string,
  ): Promise<{ url: string }> {
    const params = new URLSearchParams({
      redirect,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      installationId,
      repoFullName,
    });
    return this.json(
      `${this.baseUrl}/github/connect-authorize-url?${params}`,
      'Failed to start GitHub connect authorization',
    );
  }

  async getGithubConnection(projectId: string): Promise<GithubConnection> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/github`,
      'Failed to get GitHub connection',
      { permission: 'read' },
    );
  }

  async updateGithubConnection(
    projectId: string,
    body: {
      branch?: string;
      buildExecutor?: 'container' | 'github_actions';
      workflowPath?: string;
    },
  ): Promise<GithubConnection> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/github`,
      'Failed to update GitHub connection',
      { method: 'PATCH', body, permission: 'settings' },
    );
  }

  async deleteGithubConnection(projectId: string): Promise<{ ok: boolean }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/github`,
      'Failed to disconnect GitHub repository',
      { method: 'DELETE', permission: 'settings' },
    );
  }

  async getGithubLinkUrl(redirect: string, codeChallenge: string): Promise<{ url: string }> {
    const params = new URLSearchParams({
      redirect,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    return this.json(`${this.baseUrl}/github/link-url?${params}`, 'Failed to start GitHub link');
  }

  async completeGithubLink(
    linkCode: string,
    codeVerifier: string,
  ): Promise<{ status: 'linked' | 'already_linked' }> {
    return this.json(`${this.baseUrl}/github/link/complete`, 'Failed to complete GitHub link', {
      method: 'POST',
      body: { link_code: linkCode, code_verifier: codeVerifier },
    });
  }

  async getGithubJoinUrl(redirect: string, codeChallenge: string): Promise<{ url: string }> {
    const params = new URLSearchParams({
      redirect,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    return this.json(`${this.baseUrl}/github/join-url?${params}`, 'Failed to start GitHub join');
  }

  async completeGithubJoin(
    joinCode: string,
    codeVerifier: string,
  ): Promise<{ status: 'joined'; count: number }> {
    return this.json(`${this.baseUrl}/github/join/complete`, 'Failed to complete GitHub join', {
      method: 'POST',
      body: { join_code: joinCode, code_verifier: codeVerifier },
    });
  }

  async getEmailUsage(projectId: string): Promise<EmailUsageResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/usage`,
      'Failed to fetch email usage',
      { permission: 'read' },
    );
  }

  async getEmailLogs(projectId: string, limit?: number): Promise<EmailLogsResponse> {
    const url = new URL(`${this.baseUrl}/projects/${projectId}/email/logs`);
    if (limit !== undefined) {
      url.searchParams.set('limit', String(limit));
    }
    return this.json(url, 'Failed to fetch email logs', { permission: 'read' });
  }

  async getEmailOperation(projectId: string, operationId: string): Promise<EmailOperationResponse> {
    return this.json(
      `${this.baseUrl}/projects/${encodeURIComponent(projectId)}/email/operations/${encodeURIComponent(operationId)}`,
      'Failed to fetch email operation',
      { permission: 'read' },
    );
  }

  async listEmailDestinations(projectId: string): Promise<Array<EmailDestinationResponse>> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/destinations`,
      'Failed to list email destinations',
      { permission: 'read' },
    );
  }

  async addEmailDestination(
    projectId: string,
    address: string,
  ): Promise<EmailDestinationResponse & { created: boolean }> {
    const res = await this.call(
      `${this.baseUrl}/projects/${projectId}/email/destinations`,
      'Failed to add email destination',
      { method: 'POST', body: { address }, permission: 'settings' },
    );
    // 201 registered the address now; 200 found it already listed. Whether a
    // link went out is the body's `verificationSent`, not the status.
    const body = await res.json<EmailDestinationResponse>();
    return { ...body, created: res.status === 201 };
  }

  async removeEmailDestination(projectId: string, destinationId: string): Promise<{ ok: boolean }> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/destinations/${destinationId}`,
      'Failed to remove email destination',
      { method: 'DELETE', permission: 'settings' },
    );
  }

  /** Installation email settings the CLI reads before starting a credential flow. */
  async getEmailSettings(projectId: string): Promise<EmailSettingsResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/settings`,
      'Failed to read email settings',
      { permission: 'read' },
    );
  }

  /** Null on a platform from before this route, which answers a plain 404. */
  async getEmailRecipientPolicy(projectId: string): Promise<EmailRecipientPolicyResponse | null> {
    try {
      return await this.json<EmailRecipientPolicyResponse>(
        `${this.baseUrl}/projects/${projectId}/email/recipient-policy`,
        'Failed to read the email recipient policy',
        { permission: 'read' },
      );
    } catch (error) {
      if (
        error instanceof PlatformApiError &&
        error.status === 404 &&
        parsePlatformErrorBody(error.body) === null
      ) {
        return null;
      }
      throw error;
    }
  }

  async setEmailAlias(projectId: string, alias: string): Promise<EmailAliasResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/alias`,
      'Failed to set the email alias',
      { method: 'PUT', body: { alias }, permission: 'settings' },
    );
  }

  async listEmailDomains(projectId: string): Promise<Array<EmailDomainResponse>> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/domains`,
      'Failed to list email domains',
      { permission: 'read' },
    );
  }

  /** Submit a scoped token once; later operations address the domain without it. */
  async addEmailDomain(
    projectId: string,
    input: { domain: string; apiToken?: string; attemptId?: string },
  ): Promise<EmailDomainResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/domains`,
      'Failed to add email domain',
      {
        method: 'POST',
        body: {
          domain: input.domain,
          ...(input.apiToken !== undefined ? { apiToken: input.apiToken } : {}),
          ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
        },
        permission: 'settings',
      },
    );
  }

  async getEmailDomain(projectId: string, domain: string): Promise<EmailDomainResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/domains/${encodeURIComponent(domain)}`,
      'Failed to fetch email domain status',
      { permission: 'read' },
    );
  }

  /** Rotates the shared zone connection secret. */
  async rotateEmailDomainSecret(
    projectId: string,
    domain: string,
    attemptId: string,
  ): Promise<EmailDomainResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/domains/${encodeURIComponent(domain)}/rotate-secret`,
      'Failed to rotate email connection secret',
      { method: 'POST', body: { attemptId }, permission: 'settings' },
    );
  }

  async syncEmailDomain(projectId: string, domain: string): Promise<EmailDomainResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/domains/${encodeURIComponent(domain)}/sync`,
      'Failed to sync email domain',
      { method: 'POST', permission: 'settings' },
    );
  }

  async removeEmailDomain(projectId: string, domain: string): Promise<RemoveEmailDomainResponse> {
    return this.json(
      `${this.baseUrl}/projects/${projectId}/email/domains/${encodeURIComponent(domain)}`,
      'Failed to remove email domain',
      { method: 'DELETE', permission: 'settings' },
    );
  }
}
