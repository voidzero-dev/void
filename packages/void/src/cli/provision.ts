import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { isRecord } from '@void/deploy-core';
import type { R2LocationHint } from '@void/deploy-core';
import { parse } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import { basename, dirname, join, normalize, resolve } from 'pathslash';
import lockfile from 'proper-lockfile';
import { voidLog, voidWarn } from '../log.ts';
import type { CloudflareQueueNames } from '../queues/cloudflare-names.ts';
import { scanWranglerDotenvKeys } from '../shared/dotenv.ts';
import { cloudflareCliFetch } from './cloudflare-request-headers.ts';
import {
  assertNoDuplicateMembers,
  persistMaterializedWranglerConfig,
  readProvisionedBindingEntry,
  writeProvisionedWranglerConfig,
} from './wrangler.ts';
import type { WriteProvisionedWranglerResult } from './wrangler.ts';

/** The Cloudflare resources an app needs, computed by the deploy orchestrator. */
export interface DesiredResourceSet {
  /** `migrationsDir` is config-relative and defaults to `./db/migrations`. */
  d1?: { binding: string; name: string; migrationsDir?: string; readReplication?: boolean };
  /** KV namespaces (app KV + `ISR_CACHE`). Titles are NOT account-unique. */
  kvNamespaces: Array<{ binding: string; title: string }>;
  /** R2 bucket — bucket names ARE account-unique. */
  r2?: { binding: string; bucketName: string; locationHint?: R2LocationHint };
  /** Queue resource NAMES to ensure exist (account-unique). */
  queues: Array<string>;
  /** Each `queues/` name to its entry in `queues`; set by `void deploy`. */
  queueNames?: CloudflareQueueNames;
  /** Hyperdrive config — a connection string is required only to CREATE one. */
  hyperdrive?: { binding: string; name: string; connectionString: string };
}

/** One DESIRED id-bearing resource absent (or placeholder-only) in the config. */
export interface ProvisionDriftEntry {
  /** Binding name (`DB`, `KV`, `ISR_CACHE`, `STORAGE`, `HYPERDRIVE`). */
  binding: string;
  kind: 'd1' | 'kv' | 'r2' | 'hyperdrive';
  /** Resource name / KV title / bucket name the deploy wants. */
  name: string;
}

export interface ProvisionDriftResult {
  /** Desired id-bearing resources not yet provisioned (real-id) in the config. */
  missing: Array<ProvisionDriftEntry>;
}

/**
 * Desired id-bearing resources whose binding has no real id in the root config, using the
 * same rule as read-first. Reads only the local config; queues have no id and are skipped.
 */
export function checkCloudflareProvisionDrift(
  configPath: string,
  desired: DesiredResourceSet,
): ProvisionDriftResult {
  const config = readRootConfig(configPath);
  const missing: Array<ProvisionDriftEntry> = [];
  const isProvisioned = (
    field: string,
    binding: string,
    hasRealId: (entry: Record<string, unknown>) => boolean,
  ): boolean => {
    const entry = readProvisionedBindingEntry(config, field, binding, configPath);
    return entry !== undefined && hasRealId(entry);
  };
  if (desired.d1) {
    if (!isProvisioned('d1_databases', desired.d1.binding, (e) => isRealD1Id(e.database_id))) {
      missing.push({ binding: desired.d1.binding, kind: 'd1', name: desired.d1.name });
    }
  }
  for (const kv of desired.kvNamespaces) {
    if (!isProvisioned('kv_namespaces', kv.binding, (e) => isRealKvId(e.id))) {
      missing.push({ binding: kv.binding, kind: 'kv', name: kv.title });
    }
  }
  if (desired.r2) {
    if (
      !isProvisioned('r2_buckets', desired.r2.binding, (e) =>
        isRealStoredR2BucketName(e.bucket_name, desired.r2?.bucketName),
      )
    ) {
      missing.push({ binding: desired.r2.binding, kind: 'r2', name: desired.r2.bucketName });
    }
  }
  if (desired.hyperdrive) {
    if (!isProvisioned('hyperdrive', desired.hyperdrive.binding, (e) => isRealHyperdriveId(e.id))) {
      missing.push({
        binding: desired.hyperdrive.binding,
        kind: 'hyperdrive',
        name: desired.hyperdrive.name,
      });
    }
  }
  return { missing };
}

/**
 * Result of one Cloudflare operation. A non-null `signal` or `error` means the operation was
 * cut off, so its output is never read as success or absence ({@link isHardFailure}).
 */
export type RunWranglerResult = {
  data?: unknown;
  errorCode?: number;
  failure?: CloudflareCommandResult['failure'];
  stdout: string;
  stderr: string;
  status: number;
  signal?: NodeJS.Signals | null;
  /** Set when the operation was cut off, such as by its deadline — a HARD failure. */
  error?: string | null;
};

/**
 * Transport context passed to every Cloudflare operation. `accountId` is the one account this
 * provision is pinned to; an injected runner must use the same account.
 */
export interface WranglerCallContext {
  /** The reconciled effective Cloudflare account (never empty for a real call). */
  accountId: string;
  /** The pinned API base URL, shared with the Hyperdrive REST lister. */
  apiBaseUrl?: string;
  /** Pin the operator credential selected by the caller for every operation. */
  apiToken?: string;
  cwd?: string;
  input?: string;
}

/**
 * Returns a Promise, or a plain value from a test stub. The default runner is async so a slow
 * call never blocks the event loop and starves the lock heartbeat.
 */
export type RunWrangler = (
  args: CloudflareOperation,
  opts: WranglerCallContext,
) => RunWranglerResult | Promise<RunWranglerResult>;

/** A Cloudflare Hyperdrive config as returned by the account-list existence check. */
interface HyperdriveConfig {
  id: string;
  name: string;
}

/**
 * Lists the account's Hyperdrive configs. There is no machine-readable Hyperdrive list
 * command, so the default uses the REST API. It always receives the pinned account and base.
 */
type ListHyperdriveConfigs = (ctx: {
  accountId: string;
  apiBaseUrl: string;
  /** Aborts at the overall lister deadline; the caller also races the call against it. */
  signal: AbortSignal;
}) => Promise<Array<HyperdriveConfig>>;

/** Per-resource outcome, so the orchestrator can log what happened. */
interface ProvisionOutcome {
  kind: 'd1' | 'kv' | 'r2' | 'hyperdrive' | 'queue';
  /** Binding name (absent for queue resources, which are not bindings here). */
  binding?: string;
  /** Resource name / KV title / bucket name / queue name. */
  name: string;
  action: 'created' | 'reused' | 'adopted' | 'skipped';
  /** Real resource id captured on adopt (and reuse, when known). */
  id?: string;
  /** Reason, set only when `action === 'skipped'`. */
  reason?: string;
}

export interface ProvisionResult {
  resources: Array<ProvisionOutcome>;
  /** The root wrangler config the writer/wrangler operated on. */
  configPath: string;
  /** True when top-level `account_id` was written from `opts.accountId`. */
  accountIdWritten: boolean;
}

type PinnedRunWrangler = (
  args: CloudflareOperation,
  callOpts?: { cwd?: string; input?: string },
) => Promise<RunWranglerResult>;

type ProvisionConfigWriter = (
  patch: Parameters<typeof writeProvisionedWranglerConfig>[1],
) => WriteProvisionedWranglerResult;

export interface ProvisionLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

/** Where Void keeps D1 migrations — written as `migrations_dir` on the D1 entry. */
const D1_MIGRATIONS_DIR = './db/migrations';

/** UTF-8 byte-order mark. Node's utf-8 read preserves a leading one. */
const UTF8_BOM = '﻿';

// Placeholders `syncWranglerBindings` writes for a not-yet-provisioned binding. Each belongs
// to its own field only: `local` is a valid R2 bucket name.
const D1_ID_PLACEHOLDER = 'local';
const KV_ID_PLACEHOLDER = 'local';
const R2_BUCKET_NAME_PLACEHOLDER = 'default';

// Cloudflare id formats; a placeholder or malformed id never counts as provisioned.
//   - D1 `database_id`: a hyphenated UUID.
//   - KV namespace and Hyperdrive `id`: 32 hex chars, no hyphens.
//   - R2 identity is the `bucket_name`.
const D1_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX32_ID_RE = /^[0-9a-f]{32}$/i;
/** R2 bucket-name grammar (wrangler's `isValidR2BucketName`). */
const R2_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** A real (non-placeholder) D1 `database_id`. */
export function isRealD1Id(value: unknown): value is string {
  return typeof value === 'string' && value !== D1_ID_PLACEHOLDER && D1_ID_RE.test(value);
}
/** A real (non-placeholder) KV namespace `id`. */
export function isRealKvId(value: unknown): value is string {
  return typeof value === 'string' && value !== KV_ID_PLACEHOLDER && HEX32_ID_RE.test(value);
}
/** A Hyperdrive config `id` that is a real 32-hex string (no placeholder exists). */
export function isRealHyperdriveId(value: unknown): value is string {
  return typeof value === 'string' && HEX32_ID_RE.test(value);
}
/** An R2 `bucket_name` satisfying wrangler's bucket-name GRAMMAR (format only). */
function isValidR2BucketNameFormat(value: unknown): value is string {
  return typeof value === 'string' && R2_BUCKET_NAME_RE.test(value);
}
/**
 * A stored R2 `bucket_name` naming a real bucket: any non-empty string except the `default`
 * placeholder (unless desired). Grammar is not checked, so a contradicting name still fails.
 */
function isRealStoredR2BucketName(value: unknown, desiredName?: string): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    (value !== R2_BUCKET_NAME_PLACEHOLDER || value === desiredName)
  );
}

const defaultLogger: ProvisionLogger = {
  info: (msg) => voidLog(msg),
  warn: (msg) => voidWarn(msg),
};

/**
 * Env vars that move the Cloudflare CLI's API transport to another endpoint or select another
 * config env. Provisioning pins one base ({@link provisionEnv}) and rejects them in project
 * dotenv.
 */
const TRANSPORT_REDIRECT_ENV_VARS = [
  'CLOUDFLARE_API_BASE_URL',
  'CF_API_BASE_URL',
  'WRANGLER_API_ENVIRONMENT',
  'CLOUDFLARE_COMPLIANCE_REGION',
  'CLOUDFLARE_ENV',
] as const;

/**
 * Session-output file variables. Provisioning keeps operation output off disk, so they are
 * scrubbed from the child env and rejected in project dotenv.
 */
const OUTPUT_FILE_ENV_VARS = [
  'WRANGLER_OUTPUT_FILE_PATH',
  'WRANGLER_OUTPUT_FILE_DIRECTORY',
] as const;

/**
 * The one API base URL this provision uses, resolved like wrangler's `getCloudflareApiBaseUrl`
 * so the Hyperdrive REST lister and the Cloudflare CLI agree:
 *   1. a present `CLOUDFLARE_API_BASE_URL` (then `CF_API_BASE_URL`) is used as-is, even empty;
 *   2. otherwise the staging and compliance selectors derive it, and invalid values fail;
 *   3. the config's `compliance_region` is always validated.
 */
export function resolvePinnedApiBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  configComplianceRegion?: string,
): string {
  const configRegion =
    configComplianceRegion !== undefined
      ? assertComplianceChoice(configComplianceRegion, 'the Cloudflare config "compliance_region"')
      : undefined;
  const direct =
    env.CLOUDFLARE_API_BASE_URL !== undefined ? env.CLOUDFLARE_API_BASE_URL : env.CF_API_BASE_URL;
  if (direct !== undefined) {
    return direct;
  }
  const region = resolveComplianceRegion(env, configRegion);
  const fed = region === 'fedramp_high' ? '.fed' : '';
  const staging = resolveApiEnvironment(env) === 'staging' ? '.staging' : '';
  return `https://api${fed}${staging}.cloudflare.com/client/v4`;
}

/**
 * The compliance region that names the workers.dev host, resolved like wrangler's
 * `getComplianceRegionSubdomain`. It reads the same inputs as {@link resolvePinnedApiBaseUrl},
 * but a direct API base does not skip the region checks, because the base does not name the
 * workers.dev host. Returns undefined for an invalid or conflicting region, so that a caller
 * does not guess a host. Without a direct base, the API base resolution fails first.
 */
export function resolveWorkersDevComplianceRegion(
  env: NodeJS.ProcessEnv = process.env,
  configComplianceRegion?: string,
): ComplianceRegion | undefined {
  try {
    const configRegion =
      configComplianceRegion !== undefined
        ? assertComplianceChoice(
            configComplianceRegion,
            'the Cloudflare config "compliance_region"',
          )
        : undefined;
    return resolveComplianceRegion(env, configRegion);
  } catch {
    return undefined;
  }
}

/** `WRANGLER_API_ENVIRONMENT` like wrangler: absent means production; other values fail. */
function resolveApiEnvironment(env: NodeJS.ProcessEnv): 'production' | 'staging' {
  const raw = env.WRANGLER_API_ENVIRONMENT;
  if (raw === undefined) {
    return 'production';
  }
  if (raw !== 'production' && raw !== 'staging') {
    throw new Error(
      `provision: the WRANGLER_API_ENVIRONMENT environment variable must be one of ` +
        `"production" or "staging", got ${JSON.stringify(raw)}. The Cloudflare tooling rejects ` +
        `this value, so provisioning refuses to guess an endpoint; fix or unset it and retry.`,
    );
  }
  return raw;
}

/** Compliance-region values wrangler accepts. */
const COMPLIANCE_REGIONS = ['public', 'fedramp_high'] as const;
export type ComplianceRegion = (typeof COMPLIANCE_REGIONS)[number];

function assertComplianceChoice(value: string, source: string): ComplianceRegion {
  if (value !== 'public' && value !== 'fedramp_high') {
    throw new Error(
      `provision: ${source} must be one of ${COMPLIANCE_REGIONS.map((c) => JSON.stringify(c)).join(
        ' or ',
      )}, got ${JSON.stringify(value)}.`,
    );
  }
  return value;
}

/** Effective compliance region like wrangler: values are validated and a conflict fails. */
function resolveComplianceRegion(
  env: NodeJS.ProcessEnv,
  configRegion: ComplianceRegion | undefined,
): ComplianceRegion {
  const rawEnv = env.CLOUDFLARE_COMPLIANCE_REGION;
  const envRegion =
    rawEnv !== undefined
      ? assertComplianceChoice(rawEnv, 'the CLOUDFLARE_COMPLIANCE_REGION environment variable')
      : undefined;
  if (envRegion !== undefined && configRegion !== undefined && envRegion !== configRegion) {
    throw new Error(
      `provision: the Cloudflare compliance region is set to conflicting values — the ` +
        `CLOUDFLARE_COMPLIANCE_REGION environment variable is ${JSON.stringify(envRegion)} but the ` +
        `Cloudflare config "compliance_region" is ${JSON.stringify(configRegion)}. The Cloudflare ` +
        `tooling refuses to run with a mismatched compliance region; reconcile them (remove one, or ` +
        `set them equal) and retry.`,
    );
  }
  return envRegion ?? configRegion ?? 'public';
}

/** Project dotenv files the fence scans for `env`; provisioning selects no named env (`''`). */
function defaultWranglerEnvFiles(env: string): Array<string> {
  return ['.env', '.env.local', `.env.${env}`, `.env.${env}.local`];
}

/**
 * Fail when a project dotenv file sets a transport-redirect or session-output variable.
 * Cloudflare tooling reads these files from the project, which would move its authenticated
 * transport away from the pinned base. Values exported in the shell are honored instead.
 */
export function assertNoTransportRedirectInProjectDotenv(
  root: string,
  platform: NodeJS.Platform = process.platform,
): void {
  // Scan the project dotenv and dev-vars files with these case rules:
  //   - all four dotenv files; keys fold case only on win32;
  //   - `.dev.vars.` if present, else `.dev.vars`; keys are always case-sensitive.
  const dotenvCaseInsensitive = platform === 'win32';
  const devVarsFile = existsSync(join(root, '.dev.vars.')) ? '.dev.vars.' : '.dev.vars';
  const files: Array<{ file: string; caseInsensitive: boolean }> = [
    ...defaultWranglerEnvFiles('').map((file) => ({
      file,
      caseInsensitive: dotenvCaseInsensitive,
    })),
    { file: devVarsFile, caseInsensitive: false },
  ];
  for (const { file, caseInsensitive } of files) {
    const keys = scanWranglerDotenvKeys(join(root, file));
    const lowerKeys = caseInsensitive
      ? new Set([...keys].map((key) => key.toLowerCase()))
      : undefined;
    const declares = (name: string): boolean =>
      lowerKeys !== undefined ? lowerKeys.has(name.toLowerCase()) : keys.has(name);
    const offenders = TRANSPORT_REDIRECT_ENV_VARS.filter(declares);
    if (offenders.length > 0) {
      throw new Error(
        `provision: refusing to provision — the project file "${file}" sets ` +
          `${offenders.join(', ')}, which Cloudflare tooling reads from project files and would redirect its ` +
          `authenticated Cloudflare API transport (and credentials) to a different endpoint/account ` +
          `than this provision is pinned to (the Hyperdrive existence check would then run against a ` +
          `DIFFERENT endpoint, risking cross-environment writes or duplicate resources). Remove ` +
          `${offenders.join(', ')} from "${file}" and, if you truly need a non-default endpoint, ` +
          `export it in your shell/CI environment instead — that pin IS honored for both the ` +
          `Cloudflare operations and the existence check.`,
      );
    }
    // Session output files are not allowed while provisioning.
    const outputOffenders = OUTPUT_FILE_ENV_VARS.filter(declares);
    if (outputOffenders.length > 0) {
      throw new Error(
        `provision: refusing to provision — the project file "${file}" sets ` +
          `${outputOffenders.join(', ')}. Void does not allow Cloudflare session output files ` +
          `during provisioning. Remove ${outputOffenders.join(', ')} from "${file}".`,
      );
    }
  }
}

/**
 * Delete `name` from `env` in place. Windows env keys are case-insensitive, so every spelling
 * is removed there; elsewhere only the exact key.
 */
export function deleteEnvVarCaseAware(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32') {
    delete env[name];
    return;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      delete env[key];
    }
  }
}

/**
 * Child env for a Cloudflare operation. CF Access credentials, transport selectors and output
 * sinks are scrubbed; the account, API base and sanitized logging are pinned.
 */
export function provisionEnv(ctx?: {
  accountId?: string;
  apiBaseUrl?: string;
  apiToken?: string;
  /** Test seam for the win32 case rule; production always uses the real platform. */
  platform?: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const platform = ctx?.platform ?? process.platform;
  const scrub = (name: string): void => deleteEnvVarCaseAware(env, name, platform);
  scrub('CF_ACCESS_CLIENT_ID');
  scrub('CF_ACCESS_CLIENT_SECRET');
  scrub('CF_ACCESS_TOKEN');
  scrub('VOID_ACCESS_CREDENTIALS');
  scrub('VOID_ACCESS_ORIGIN');
  scrub('CF_ACCESS_READINESS_ORIGIN');
  for (const name of TRANSPORT_REDIRECT_ENV_VARS) {
    scrub(name);
  }
  // Scrub output sinks and pin sanitized logging (a truthy value survives the dotenv reload).
  for (const name of OUTPUT_FILE_ENV_VARS) {
    scrub(name);
  }
  scrub('WRANGLER_LOG_SANITIZE');
  env.WRANGLER_LOG_SANITIZE = 'true';
  // Pinned by presence: an empty base stays empty, so wrangler fails the same way.
  if (ctx?.apiBaseUrl !== undefined) {
    env.CLOUDFLARE_API_BASE_URL = ctx.apiBaseUrl;
  }
  // Pin the account so wrangler never prompts or falls back to an ambient account.
  if (ctx?.accountId) {
    scrub('CLOUDFLARE_ACCOUNT_ID');
    env.CLOUDFLARE_ACCOUNT_ID = ctx.accountId;
  }
  if (ctx?.apiToken) {
    for (const name of [
      'CLOUDFLARE_API_TOKEN',
      'CF_API_TOKEN',
      'CLOUDFLARE_API_KEY',
      'CF_API_KEY',
      'CLOUDFLARE_EMAIL',
      'CF_EMAIL',
    ]) {
      scrub(name);
    }
    env.CLOUDFLARE_API_TOKEN = ctx.apiToken;
  }
  return env;
}

/**
 * Default runner: runs each operation in-process against the Cloudflare API. It is async so the
 * lock heartbeat keeps running.
 */
export function createDefaultRunWrangler(root: string): RunWrangler {
  return async (args, opts) => {
    const { executeCloudflareOperation } = await import('./cloudflare-executor.ts');
    return executeCloudflareOperation(args, {
      root,
      accountId: opts.accountId,
      apiBaseUrl: opts.apiBaseUrl,
      apiToken: opts.apiToken,
      cwd: opts.cwd,
      input: opts.input,
      capture: true,
    });
  };
}

/** A cut-off operation: its output is never read as success or absence. */
function isHardFailure(result: RunWranglerResult): boolean {
  return (
    (result.signal !== null && result.signal !== undefined) ||
    (result.error !== null && result.error !== undefined)
  );
}

/** The operation completed and reported success. */
function isCleanSuccess(result: RunWranglerResult): boolean {
  return !isHardFailure(result) && result.status === 0;
}

/** A completed operation that failed: the only result that may mean "not found". */
function isCleanFailure(result: RunWranglerResult): boolean {
  return !isHardFailure(result) && Number.isSafeInteger(result.status) && result.status > 0;
}

/** Overall deadline for the Hyperdrive lister, so a stalled list cannot hold the lock forever. */
const HYPERDRIVE_LIST_TIMEOUT_MS = 60_000;

/** Run `start` under an overall deadline: abort and reject at `ms`, even if it ignores the signal. */
function withListerDeadline<T>(start: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`the existence check exceeded the ${ms}ms deadline`));
    }, ms);
    // Referenced until settled: the lock heartbeat is unref'd, so an unref'd timer could let
    // the process exit 0 while a lister never settles.
    // Defer `start` into the promise chain so a synchronous throw is captured as a rejection.
    Promise.resolve()
      .then(() => start(controller.signal))
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
  });
}

/**
 * API token for the Hyperdrive REST check: the caller's, else `CLOUDFLARE_API_TOKEN`. Shared by
 * the up-front fence and the default lister so they always agree.
 */
function resolveHyperdriveApiToken(apiToken?: string): string | undefined {
  const token = apiToken ?? process.env.CLOUDFLARE_API_TOKEN;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

/**
 * Default Hyperdrive lister over the REST API. Returns `undefined` without a token, so the
 * caller fails closed before a blind create.
 */
function createDefaultListHyperdriveConfigs(apiToken?: string): ListHyperdriveConfigs | undefined {
  const token = resolveHyperdriveApiToken(apiToken);
  if (!token) {
    return undefined;
  }
  return async ({ accountId, apiBaseUrl, signal }) => {
    // Concatenate exactly like wrangler (no trimming, no encoding), so both hit the same URL.
    const perPage = 100;
    const listUrl = (page: number): string =>
      `${apiBaseUrl}/accounts/${accountId}/hyperdrive/configs?page=${page}&per_page=${perPage}`;
    // Read every page and prove the list is complete against `result_info.total_count`. A
    // malformed payload, missing metadata, duplicate id or early empty page fails closed.
    const byId = new Map<string, HyperdriveConfig>();
    let expectedTotal: number | undefined;
    for (let page = 1; ; page++) {
      const res = await cloudflareCliFetch(listUrl(page), {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });
      if (!res.ok) {
        throw new Error(`Cloudflare API returned HTTP ${res.status} listing Hyperdrive configs`);
      }
      const body = await res.json<Record<string, unknown>>();
      if (!isRecord(body) || body.success !== true || !Array.isArray(body.result)) {
        throw new Error(
          'Cloudflare API returned an unsuccessful or malformed Hyperdrive configs payload',
        );
      }
      const info = body.result_info;
      const totalCount =
        isRecord(info) && typeof info.total_count === 'number' && Number.isInteger(info.total_count)
          ? info.total_count
          : undefined;
      if (totalCount === undefined || totalCount < 0) {
        throw new Error(
          'Cloudflare API returned Hyperdrive configs without valid pagination metadata ' +
            '(result_info.total_count); cannot prove the list is complete',
        );
      }
      if (expectedTotal === undefined) {
        expectedTotal = totalCount;
      } else if (totalCount !== expectedTotal) {
        throw new Error(
          'Cloudflare API returned inconsistent Hyperdrive pagination totals across pages; ' +
            'cannot prove the list is complete',
        );
      }
      if (body.result.length === 0 && byId.size < expectedTotal) {
        throw new Error(
          'Cloudflare API returned an empty Hyperdrive page before all configs were listed; ' +
            'cannot prove the list is complete',
        );
      }
      for (const entry of body.result) {
        if (
          !isRecord(entry) ||
          typeof entry.id !== 'string' ||
          entry.id.length === 0 ||
          typeof entry.name !== 'string' ||
          entry.name.length === 0
        ) {
          throw new Error(
            'Cloudflare API returned a malformed Hyperdrive config entry (missing id/name)',
          );
        }
        if (byId.has(entry.id)) {
          throw new Error(
            'Cloudflare API returned a duplicate Hyperdrive config id across pages; ' +
              'cannot prove the list is complete',
          );
        }
        byId.set(entry.id, { id: entry.id, name: entry.name });
      }
      if (byId.size > expectedTotal) {
        throw new Error(
          'Cloudflare API returned more Hyperdrive configs than result_info.total_count; ' +
            'cannot prove the list is complete',
        );
      }
      // Each page adds at least one new id, so the loop ends.
      if (byId.size === expectedTotal) {
        break;
      }
    }
    return [...byId.values()];
  };
}

/**
 * Validate a Hyperdrive list from any lister and return the config named `name`, if any. A
 * malformed member, a bad or duplicate id, or more than one match fails closed.
 */
function selectHyperdriveMatch(
  configs: Array<unknown>,
  name: string,
  configPath: string,
): HyperdriveConfig | undefined {
  const seenIds = new Set<string>();
  const validated: Array<HyperdriveConfig> = [];
  for (const config of configs) {
    if (
      !isRecord(config) ||
      typeof config.id !== 'string' ||
      config.id.length === 0 ||
      typeof config.name !== 'string' ||
      config.name.length === 0
    ) {
      throw new Error(
        `provision: the Hyperdrive existence check returned a malformed config entry (each must be ` +
          `an object with a non-empty string id and name). Cannot verify whether ` +
          `${JSON.stringify(name)} already exists; refusing to create a possible duplicate.`,
      );
    }
    if (!isRealHyperdriveId(config.id)) {
      throw new Error(
        `provision: the Hyperdrive existence check returned a config ` +
          `${JSON.stringify(config.name)} with a malformed id ${JSON.stringify(config.id)} ` +
          `(expected a 32-character hex Hyperdrive id). Cannot verify whether ` +
          `${JSON.stringify(name)} already exists; refusing to create a possible duplicate.`,
      );
    }
    if (seenIds.has(config.id)) {
      throw new Error(
        `provision: the Hyperdrive existence check returned a duplicate config id ` +
          `${JSON.stringify(config.id)}. Cannot verify existing configs; refusing to create a ` +
          `possible duplicate.`,
      );
    }
    seenIds.add(config.id);
    validated.push({ id: config.id, name: config.name });
  }
  const named = validated.filter((c) => c.name === name);
  if (named.length > 1) {
    throw new Error(
      `provision: cannot adopt Hyperdrive config ${JSON.stringify(name)} — ${named.length} configs ` +
        `in this account share that name (ids: ${named.map((c) => c.id).join(', ')}). Hyperdrive ` +
        `names are not account-unique; remove the duplicates or pin the id in "${configPath}", then ` +
        `retry.`,
    );
  }
  return named[0];
}

// Cross-process lock held for the whole provision. It serializes account reconciliation and
// Hyperdrive list→create (names are not unique), so a second run sees the first run's writes.

interface ProvisionLock {
  /** The synthetic lock target (`<configPath>.void-provision.lock`), for diagnostics. */
  readonly lockTargetPath: string;
  /** Drop the mutex. Rejects on a real unlock failure; repeated calls share one promise. */
  release: () => Promise<void>;
}

/** `realpathSync` returns backslashes on Windows; normalize so one file has one spelling. */
function toPosixConfigPath(nativePath: string): string {
  return process.platform === 'win32' ? normalize(nativePath) : nativePath;
}

/**
 * Canonical config path, so symlink aliases share one lock identity. A dangling symlink is
 * followed; a missing file canonicalizes its parent directory instead.
 */
function canonicalizeConfigPath(absoluteConfigPath: string, depth = 0): string {
  try {
    return toPosixConfigPath(realpathSync(absoluteConfigPath));
  } catch (error) {
    // Only ENOENT means "not created yet"; other errors are real.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  let linkStat: ReturnType<typeof lstatSync> | undefined;
  try {
    linkStat = lstatSync(absoluteConfigPath);
  } catch {
    linkStat = undefined;
  }
  if (linkStat?.isSymbolicLink()) {
    if (depth >= 40) {
      throw Object.assign(
        new Error(`ELOOP: too many symbolic links while resolving "${absoluteConfigPath}"`),
        { code: 'ELOOP' },
      );
    }
    const target = readlinkSync(absoluteConfigPath);
    return canonicalizeConfigPath(resolve(dirname(absoluteConfigPath), target), depth + 1);
  }
  const dir = dirname(absoluteConfigPath);
  try {
    return join(realpathSync(dir), basename(absoluteConfigPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    return absoluteConfigPath;
  }
}

/** proper-lockfile overrides for tests; production uses the defaults. */
export interface ProvisionLockOptions {
  stale?: number;
  update?: number;
  retries?: number | { retries: number; factor?: number; minTimeout?: number; maxTimeout?: number };
  fs?: unknown;
}

/**
 * A lock not refreshed for this long counts as abandoned. A live owner refreshes it every
 * {@link LOCK_UPDATE_MS}; this needs a free event loop, which is why the runner is async.
 */
const LOCK_STALE_MS = 120_000;
/** Refresh interval keeping a live owner's lock fresh (must be < {@link LOCK_STALE_MS}). */
const LOCK_UPDATE_MS = 20_000;
/** Backoff while waiting for a held lock (about a minute). */
const LOCK_RETRIES = { retries: 100, factor: 1.5, minTimeout: 200, maxTimeout: 2000 } as const;

/**
 * Acquire the provision lock (`<configPath>.void-provision.lock.lock`). The lock target is a
 * synthetic path, so `realpath: false` avoids creating a marker file; the config path is
 * already canonical. A compromised lock throws.
 */
export async function acquireProvisionLock(
  configPath: string,
  lockOptions?: ProvisionLockOptions,
): Promise<ProvisionLock> {
  const lockTarget = `${configPath}.void-provision.lock`;
  const staleMs = lockOptions?.stale ?? LOCK_STALE_MS;
  const retries =
    typeof lockOptions?.retries === 'number'
      ? { ...LOCK_RETRIES, retries: lockOptions.retries }
      : { ...LOCK_RETRIES, ...lockOptions?.retries };
  const release = await lockfile.lock(lockTarget, {
    stale: staleMs,
    update: lockOptions?.update ?? LOCK_UPDATE_MS,
    retries,
    realpath: false,
    ...(lockOptions?.fs !== undefined ? { fs: lockOptions.fs as never } : {}),
    onCompromised: (error) => {
      throw error;
    },
  });
  // One shared release promise. A real unlock failure is surfaced, because the mutex
  // directory may remain; ERELEASED means it was already dropped and counts as success.
  const doRelease = async (): Promise<void> => {
    try {
      await release();
    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'ERELEASED') {
        return;
      }
      throw new Error(
        `provision: failed to release the cross-process provision lock "${lockTarget}.lock" ` +
          `(${(error as Error).message}). The mutex directory may still exist and will block ` +
          `future provisions until it goes stale (~${Math.round(staleMs / 1000)}s). Remove it ` +
          `manually if it persists, then retry.`,
        { cause: error },
      );
    }
  };
  let releasePromise: Promise<void> | undefined;
  return {
    lockTargetPath: lockTarget,
    release: () => (releasePromise ??= doRelease()),
  };
}

/** One binding entry, via the strict reader that fails on duplicate or colliding bindings. */
function readBindingEntry(
  configPath: string,
  field: string,
  binding: string,
): Record<string, unknown> | undefined {
  return readProvisionedBindingEntry(readRootConfig(configPath), field, binding, configPath);
}

/**
 * Read the root config fresh (wrangler edits it), without a BOM. A parse error or a non-object
 * fails; a missing file reads as `{}`.
 */
function readRootConfig(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) {
    return {};
  }
  const raw = readFileSync(configPath, 'utf8');
  const content = raw.startsWith(UTF8_BOM) ? raw.slice(UTF8_BOM.length) : raw;
  const errors: Array<ParseError> = [];
  const parsed: unknown = parse(content, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new Error(
      `provision: cannot read "${configPath}" — it is not valid JSON/JSONC. Fix the file and retry.`,
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(`provision: "${configPath}" must be a JSON object.`);
  }
  return parsed;
}

/** Throw unless a discovery call exited cleanly, so a failed list never means "absent". */
function assertDiscoverySucceeded(result: RunWranglerResult, label: string): void {
  if (!isCleanSuccess(result)) {
    throw new Error(
      `provision: ${label} failed: ` +
        `${result.stderr || result.stdout || 'no output'}. Cannot verify existing resources; ` +
        `refusing to create a possible duplicate.`,
    );
  }
}

/** Field spec describing a Cloudflare list member's required identity. */
interface ResourceListSpec {
  /** Human resource name for messages, e.g. `KV namespace` / `D1 database`. */
  resource: string;
  /** Operation label for messages, e.g. `Cloudflare kv namespace list`. */
  command: string;
  /** Identity check for every member, before name filtering. */
  hasValidId: (member: Record<string, unknown>) => boolean;
  /** Human description of the id requirement for the whole-list rejection message. */
  idRule: string;
  /** The member field carrying the account-matched name/title. */
  nameField: string;
  /** Grammatical label for the name field in messages: `titled` / `named`. */
  nameLabel: string;
}

/**
 * Reject the whole list if any member lacks a non-empty name or a valid id. A malformed member
 * could be the target, so it is never filtered out as "absent".
 */
function validateResourceList(
  list: Array<unknown>,
  spec: ResourceListSpec,
): Array<Record<string, unknown>> {
  const validated: Array<Record<string, unknown>> = [];
  for (const member of list) {
    if (!isRecord(member)) {
      throw new Error(
        `provision: ${spec.command} returned a malformed ${spec.resource} entry (not an object). ` +
          `Cannot verify existing resources; refusing to create a possible duplicate.`,
      );
    }
    const rawName = member[spec.nameField];
    const nameValid = typeof rawName === 'string' && rawName.length > 0;
    const idValid = spec.hasValidId(member);
    if (nameValid && !idValid) {
      throw new Error(
        `provision: ${spec.command} returned a ${spec.resource} ${spec.nameLabel} ` +
          `${JSON.stringify(rawName)} with no valid id (${spec.idRule}). Cannot verify existing ` +
          `resources; refusing to create a possible duplicate.`,
      );
    }
    if (!nameValid) {
      throw new Error(
        `provision: ${spec.command} returned a malformed ${spec.resource} entry with no valid ` +
          `${spec.nameField}. Cannot verify existing resources; refusing to create a possible duplicate.`,
      );
    }
    validated.push(member);
  }
  return validated;
}

/** D1 identity outcome: the requested database, another one, or an ambiguous claim. */
type D1Match = { kind: 'match'; id: string } | { kind: 'claimed-but-invalid' } | { kind: 'other' };

/**
 * Reconcile D1's two id aliases (`database_id`, `uuid`; empty means absent). Valid only when
 * every present alias is a real D1 UUID and all agree.
 */
type D1ReconciledId = { kind: 'id'; id: string } | { kind: 'absent' } | { kind: 'invalid' };

function reconcileD1IdAliases(entry: Record<string, unknown>): D1ReconciledId {
  const present = [entry.database_id, entry.uuid].filter(
    (value) => value !== undefined && value !== '',
  );
  if (present.length === 0) {
    return { kind: 'absent' };
  }
  const ids = new Set<string>();
  for (const value of present) {
    if (!isRealD1Id(value)) {
      return { kind: 'invalid' };
    }
    ids.add(value);
  }
  if (ids.size !== 1) {
    return { kind: 'invalid' };
  }
  return { kind: 'id', id: [...ids][0] };
}

/**
 * Strict D1 identity check shared by `d1 list` and `d1 info`. `other` when no name alias
 * (`name`, `database_name`) equals `requestedName`; `claimed-but-invalid` when one does but the
 * name or id aliases conflict; otherwise `match`.
 */
function normalizeD1(entry: Record<string, unknown> | undefined, requestedName: string): D1Match {
  if (entry === undefined) {
    return { kind: 'other' };
  }
  const names = [entry.name, entry.database_name].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  if (!names.includes(requestedName)) {
    return { kind: 'other' };
  }
  if (new Set(names).size > 1) {
    return { kind: 'claimed-but-invalid' };
  }
  const reconciled = reconcileD1IdAliases(entry);
  if (reconciled.kind !== 'id') {
    return { kind: 'claimed-but-invalid' };
  }
  return { kind: 'match', id: reconciled.id };
}

/** True when a `d1 create` failure means the name is already taken (code 7502). */
function isAlreadyExistsError(result: RunWranglerResult): boolean {
  return result.errorCode === 7502;
}

/**
 * True only for a completed non-zero probe with the provider's typed not-found result (R2
 * code 10006, or the queue operation's `not-found`). Nothing else counts as absence.
 */
function isConfirmedAbsent(result: RunWranglerResult, kind: 'r2' | 'queue'): boolean {
  return (
    isCleanFailure(result) &&
    (kind === 'r2' ? result.errorCode === 10_006 : result.failure === 'not-found')
  );
}

/** Only a completed, typed not-found response confirms queue absence. */
export function isQueueConfirmedAbsent(result: RunWranglerResult): boolean {
  return isConfirmedAbsent(result, 'queue');
}

/** Reuse and post-create verification require clean success and the exact returned name. */
function queueInfoConfirmsExists(result: RunWranglerResult, name: string): boolean {
  return isCleanSuccess(result) && isRecord(result.data) && result.data.name === name;
}

/** Throw when the writer found no D1 entry to attach `migrations_dir` to. */
function assertD1MigrationsDirApplied(
  result: WriteProvisionedWranglerResult,
  binding: string,
  configPath: string,
): void {
  if (result.d1MigrationsDirSkipped) {
    throw new Error(
      `provision: could not set migrations_dir for D1 binding ${JSON.stringify(binding)} — no ` +
        `matching d1_databases entry exists in "${configPath}" after provisioning it. The D1 ` +
        `resource was not written to the config as expected; inspect the file and retry.`,
    );
  }
}

/** Which config field + id key a CONFIG-WRITING create must have populated. */
interface CreatePostcondition {
  /** Config array field the create's `--update-config` upserts into. */
  field: string;
  /** The member key that must hold a REAL (non-placeholder) id afterward. */
  idField: string;
  /** Resource-specific id format check. */
  idValidator: (value: unknown) => value is string;
  /** Field that must equal the requested name (R2 `bucket_name`, D1 `database_name`). */
  nameField?: string;
  /** Human resource name for the message. */
  resource: string;
  /** Operation label for the message. */
  command: string;
}

/**
 * After a create reports success, re-read the config and require a real id, plus the exact
 * name where the name is the identity. A success status alone is not trusted.
 */
function assertCreateWroteRealId(
  configPath: string,
  spec: CreatePostcondition,
  binding: string,
  name: string,
): void {
  const entry = readBindingEntry(configPath, spec.field, binding);
  const idOk = !!entry && spec.idValidator(entry[spec.idField]);
  const nameOk = spec.nameField === undefined || (!!entry && entry[spec.nameField] === name);
  if (!idOk || !nameOk) {
    throw new Error(
      `provision: ${spec.command} ${name} reported success but "${configPath}" does not hold the ` +
        `expected ${spec.resource} for binding ${JSON.stringify(binding)} afterward (need a real ` +
        `${spec.idField}${spec.nameField ? ` and ${spec.nameField} === ${JSON.stringify(name)}` : ''}). ` +
        `The create may have been interrupted or written a different resource. Refusing to record ` +
        `a wrong/unprovisioned resource; inspect the account/config and retry.`,
    );
  }
}

// Two separate name checks:
//   1. An option-injection guard for every argv positional: no empty value, leading `-` or
//      control character (queue names come from filenames).
//   2. Each resource's own Cloudflare naming grammar.

/** True when `value` contains an ASCII control character (0x00–0x1F or 0x7F). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** The universal option-injection guard for ANY Cloudflare operation ARGV positional. */
function assertNoOptionInjection(kind: string, name: string): void {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.startsWith('-') ||
    hasControlChar(name)
  ) {
    throw new Error(
      `provision: refusing to pass an unsafe ${kind} name ${JSON.stringify(name)} to a Cloudflare ` +
        `operation. A ` +
        `name may not be empty, begin with "-" (it would be parsed as a CLI flag), or contain ` +
        `control characters. Rename the resource and retry.`,
    );
  }
}

type ResourceNameKind = 'd1' | 'kvTitle' | 'r2' | 'hyperdrive' | 'queue';

/** Per-resource Cloudflare naming grammar. KV titles may contain spaces and mixed case. */
const RESOURCE_NAME_GRAMMARS: Record<
  ResourceNameKind,
  { re: RegExp; label: string; rule: string }
> = {
  r2: {
    re: R2_BUCKET_NAME_RE,
    label: 'R2 bucket',
    rule: 'be 3–63 characters, contain only lowercase letters, digits and "-", and begin and end with a letter or digit',
  },
  kvTitle: {
    // Control characters and a leading "-" are rejected by assertNoOptionInjection.
    re: /^[\s\S]{1,512}$/,
    label: 'KV namespace',
    rule: 'be 1–512 characters and contain no control characters (spaces are allowed)',
  },
  d1: {
    re: /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/,
    label: 'D1 database',
    rule: 'be 1–63 characters, start with a letter or digit, and contain only letters, digits, "-" or "_"',
  },
  hyperdrive: {
    re: /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/,
    label: 'Hyperdrive config',
    rule: 'be 1–63 characters, start with a letter or digit, and contain only letters, digits, "-" or "_"',
  },
  queue: {
    re: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/,
    label: 'queue',
    rule: 'be 1–63 characters, contain only letters, digits and "-", and begin and end with a letter or digit',
  },
};

/** Validate an argv positional: the option-injection guard, then the resource grammar. */
export function assertValidResourceName(kind: ResourceNameKind, name: string): void {
  assertNoOptionInjection(RESOURCE_NAME_GRAMMARS[kind].label, name);
  const grammar = RESOURCE_NAME_GRAMMARS[kind];
  if (!grammar.re.test(name)) {
    throw new Error(
      `provision: refusing to pass an invalid ${grammar.label} name ${JSON.stringify(name)} to ` +
        `a Cloudflare operation. A ${grammar.label} name must ${grammar.rule}. Rename the ` +
        `resource and retry.`,
    );
  }
}

/** Redactor that replaces the exact connection string and masks any URL userinfo password. */
function createSecretRedactor(connectionString?: string): (text: string) => string {
  return (text) => {
    let out = text;
    if (typeof connectionString === 'string' && connectionString.length > 0) {
      out = out.split(connectionString).join('[REDACTED]');
    }
    out = out.replaceAll(/(\w[\w+.-]*:\/\/[^\s/@:]+:)[^\s@/]+(@)/g, '$1[REDACTED]$2');
    return out;
  };
}

/** Redact a runner rejection, keeping the same Error object so quarantine fields survive. */
function redactRejection(error: unknown, redactText: (text: string) => string): Error {
  if (!(error instanceof Error)) {
    return new Error(redactText(String(error)));
  }
  error.message = redactText(error.message);
  if (typeof error.stack === 'string') {
    error.stack = redactText(error.stack);
  }
  return error;
}

/**
 * Ensure every desired resource exists in the user's Cloudflare account and record its id in
 * the root config, creating or adopting as needed. A binding with a real id is left as is.
 */
export async function provisionCloudflareResources(
  root: string,
  rootWranglerPath: string,
  desired: DesiredResourceSet,
  opts?: ProvisionOptions,
): Promise<ProvisionResult> {
  // One absolute, canonical path for reads, writes and the lock, resolved against `root`, so
  // symlink aliases share one lock.
  const configPath = canonicalizeConfigPath(resolve(root, rootWranglerPath));

  // One lock for the whole provision, keyed on the local config path. It does not
  // coordinate across machines; provisioning is a single-operator action.
  const lock = await acquireProvisionLock(configPath, opts?.lockOptions);
  // Always release, and never hide a release failure; with a body error, keep both.
  let result: ProvisionResult;
  try {
    result = await provisionCloudflareResourcesLocked(root, configPath, desired, opts);
  } catch (bodyError) {
    let releaseError: unknown;
    try {
      await lock.release();
    } catch (error) {
      releaseError = error;
    }
    if (releaseError !== undefined) {
      throw new AggregateError(
        [bodyError, releaseError],
        `provision failed AND the cross-process provision lock could not be released afterward — a ` +
          `leaked mutex may block future provisions. Primary error: ` +
          `${bodyError instanceof Error ? bodyError.message : String(bodyError)}; release error: ` +
          `${releaseError instanceof Error ? releaseError.message : String(releaseError)}.`,
        { cause: bodyError },
      );
    }
    throw bodyError;
  }
  // Body succeeded: a genuine unlock failure (leaked mutex) rejects the provision.
  await lock.release();
  return result;
}

/** Injectable seams + settings for {@link provisionCloudflareResources}. */
export interface ProvisionOptions {
  runWrangler?: RunWrangler;
  accountId?: string;
  apiToken?: string;
  /** Test seam for the D1 database-level read-replication update. */
  setD1ReadReplication?: (context: D1ReplicationContext) => Promise<void>;
  listHyperdriveConfigs?: ListHyperdriveConfigs;
  log?: ProvisionLogger;
  /** Test-only override of the `proper-lockfile` stale/update/retries/fs knobs. */
  lockOptions?: ProvisionLockOptions;
  /** Override the OVERALL Hyperdrive-lister deadline (ms). Defaults to {@link HYPERDRIVE_LIST_TIMEOUT_MS}. */
  listTimeoutMs?: number;
}

export type D1ReplicationContext = {
  databaseId: string;
  accountId: string;
  apiBaseUrl: string;
  readReplication: boolean;
};

export async function setD1ReadReplicationViaApi(
  context: D1ReplicationContext,
  token: string,
  fetchImpl: typeof fetch = cloudflareCliFetch,
): Promise<void> {
  const response = await fetchImpl(
    `${context.apiBaseUrl}/accounts/${context.accountId}/d1/database/${context.databaseId}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        read_replication: { mode: context.readReplication ? 'auto' : 'disabled' },
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const envelope = (await response.json().catch(() => null)) as { success?: unknown } | null;
  if (!response.ok || envelope?.success !== true) {
    throw new Error(
      `provision: could not ${context.readReplication ? 'enable' : 'disable'} D1 read replication for database ${context.databaseId} ` +
        `(Cloudflare API status ${response.status}). The credential needs D1 Edit permission.`,
    );
  }
}

async function reconcileD1(
  desired: DesiredResourceSet,
  configPath: string,
  runWrangler: PinnedRunWrangler,
  write: ProvisionConfigWriter,
  persistCreatedConfig: () => void,
  resources: Array<ProvisionOutcome>,
  log: ProvisionLogger,
  transportAccountId: string,
  transportApiBaseUrl: string,
  opts?: ProvisionOptions,
): Promise<void> {
  if (desired.d1) {
    const { binding, name } = desired.d1;
    const migrationsDir = desired.d1.migrationsDir ?? D1_MIGRATIONS_DIR;
    const entry = readBindingEntry(configPath, 'd1_databases', binding);
    if (entry && isRealD1Id(entry.database_id)) {
      // A stored name that differs from the desired one points at another database.
      const storedName = entry.database_name;
      if (storedName !== undefined && storedName !== name) {
        throw new Error(
          `provision: D1 binding ${JSON.stringify(binding)} in "${configPath}" stores ` +
            `database_name ${JSON.stringify(storedName)} (with a real database_id), but this ` +
            `deploy wants database ${JSON.stringify(name)}. Refusing to reuse a database that ` +
            `contradicts the desired name. Fix "${configPath}" — correct the entry's ` +
            `database_name/database_id (or remove the entry to re-provision) — or rename the ` +
            `desired database, then retry.`,
        );
      }
      // A crash after create may have skipped migrations_dir, so set it on every run.
      const res = write({ d1MigrationsDir: { binding, dir: migrationsDir } });
      assertD1MigrationsDirApplied(res, binding, configPath);
      resources.push({ kind: 'd1', binding, name, action: 'reused', id: entry.database_id });
    } else {
      const listResult = await runWrangler({ type: 'd1.list', configPath }, {});
      assertDiscoverySucceeded(listResult, 'Cloudflare d1 list');
      const rawList = listResult.data;
      if (!Array.isArray(rawList)) {
        throw new Error(
          `provision: Cloudflare d1 list did not return a JSON array; cannot verify whether ` +
            `D1 database ${JSON.stringify(name)} exists. Refusing to create a possible duplicate.`,
        );
      }
      const databases = validateResourceList(rawList, {
        resource: 'D1 database',
        command: 'Cloudflare d1 list',
        hasValidId: (member) => reconcileD1IdAliases(member).kind === 'id',
        idRule:
          'its uuid/database_id aliases must be present, well-formed D1 UUIDs agreeing on one id',
        nameField: 'name',
        nameLabel: 'named',
      });
      // Adopt a single valid claimant; several or an ambiguous one fail closed; none creates.
      const claimants = databases
        .map((db) => normalizeD1(db, name))
        .filter((m): m is Exclude<D1Match, { kind: 'other' }> => m.kind !== 'other');
      if (claimants.length > 1) {
        throw new Error(
          `provision: Cloudflare d1 list returned ${claimants.length} D1 databases named ` +
            `${JSON.stringify(name)}. D1 database names are account-unique, so this is ambiguous; ` +
            `cannot pick one to adopt and refusing to create a possible duplicate. Inspect the ` +
            `account and retry.`,
        );
      }
      if (claimants.length === 1 && claimants[0].kind === 'claimed-but-invalid') {
        throw new Error(
          `provision: Cloudflare d1 list returned a D1 database named ${JSON.stringify(name)} with ` +
            `an ambiguous or empty id (conflicting/blank uuid/database_id, or conflicting name ` +
            `aliases). Cannot adopt it, and refusing to create a possible duplicate; inspect the ` +
            `account and retry.`,
        );
      }
      // After the guards above, a lone claimant is necessarily a valid `match`.
      const existing =
        claimants.length === 1 && claimants[0].kind === 'match' ? claimants[0] : undefined;
      if (existing) {
        log.info(`adopted existing D1 database ${name} (${existing.id})`);
        const res = write({
          d1: { binding, databaseName: name, databaseId: existing.id },
          d1MigrationsDir: { binding, dir: migrationsDir },
        });
        assertD1MigrationsDirApplied(res, binding, configPath);
        resources.push({ kind: 'd1', binding, name, action: 'adopted', id: existing.id });
      } else {
        const created = await runWrangler({ type: 'd1.create', name, binding, configPath });
        if (isCleanSuccess(created)) {
          // Verify the id landed, then set migrations_dir.
          assertCreateWroteRealId(
            configPath,
            {
              field: 'd1_databases',
              idField: 'database_id',
              idValidator: isRealD1Id,
              nameField: 'database_name',
              resource: 'D1 database',
              command: 'Cloudflare d1 create',
            },
            binding,
            name,
          );
          persistCreatedConfig();
          const res = write({ d1MigrationsDir: { binding, dir: migrationsDir } });
          assertD1MigrationsDirApplied(res, binding, configPath);
          resources.push({ kind: 'd1', binding, name, action: 'created' });
        } else if (isCleanFailure(created) && isAlreadyExistsError(created)) {
          // Created between list and create (code 7502): adopt only an exact `d1 info` match.
          const infoResult = await runWrangler({ type: 'd1.info', name, configPath }, {});
          assertDiscoverySucceeded(infoResult, `Cloudflare d1 info ${name}`);
          const info = normalizeD1(isRecord(infoResult.data) ? infoResult.data : undefined, name);
          if (info.kind !== 'match') {
            throw new Error(
              `provision: Cloudflare d1 create ${name} reported the database already exists, ` +
                `but Cloudflare d1 info ${name} did not return a database with a matching ` +
                `name and an unambiguous id. Refusing to adopt an unverified database.`,
            );
          }
          log.info(`adopted existing D1 database ${name} (${info.id})`);
          const res = write({
            d1: { binding, databaseName: name, databaseId: info.id },
            d1MigrationsDir: { binding, dir: migrationsDir },
          });
          assertD1MigrationsDirApplied(res, binding, configPath);
          resources.push({ kind: 'd1', binding, name, action: 'adopted', id: info.id });
        } else {
          throw new Error(
            `provision: Cloudflare d1 create ${name} failed: ${created.stderr || created.stdout}`,
          );
        }
      }
    }

    // Omitted never changes existing replication or acquires an API bearer.
    if (desired.d1.readReplication === undefined) {
      return;
    }
    // The database-level setting is separate from the Worker binding.
    const databaseId = readBindingEntry(configPath, 'd1_databases', binding)?.database_id;
    if (!isRealD1Id(databaseId)) {
      throw new Error(`provision: D1 binding ${binding} has no real database id after setup.`);
    }
    const context: D1ReplicationContext = {
      databaseId,
      accountId: transportAccountId,
      apiBaseUrl: transportApiBaseUrl,
      readReplication: desired.d1.readReplication,
    };
    if (opts?.setD1ReadReplication) {
      await opts.setD1ReadReplication(context);
    } else {
      let token = opts?.apiToken ?? process.env.CLOUDFLARE_API_TOKEN;
      if (!token) {
        const auth = await runWrangler({ type: 'auth.token', configPath });
        const parsed = isCleanSuccess(auth) && isRecord(auth.data) ? auth.data : undefined;
        if (
          (parsed?.type === 'oauth' || parsed?.type === 'api_token') &&
          typeof parsed.token === 'string'
        ) {
          token = parsed.token;
        }
      }
      if (!token) {
        throw new Error(
          'provision: D1 read replication requires a Cloudflare API bearer with D1 Edit permission. ' +
            'Run `void cloudflare login`, or set CLOUDFLARE_API_TOKEN, then retry.',
        );
      }
      await setD1ReadReplicationViaApi(context, token);
    }
  }
}

async function reconcileKv(
  desired: DesiredResourceSet,
  configPath: string,
  runWrangler: PinnedRunWrangler,
  write: ProvisionConfigWriter,
  persistCreatedConfig: () => void,
  resources: Array<ProvisionOutcome>,
  log: ProvisionLogger,
): Promise<void> {
  for (const { binding, title } of desired.kvNamespaces) {
    const entry = readBindingEntry(configPath, 'kv_namespaces', binding);
    if (entry && isRealKvId(entry.id)) {
      resources.push({ kind: 'kv', binding, name: title, action: 'reused', id: entry.id });
      continue;
    }
    // KV titles are not unique and create never dedupes, so this list is the only orphan guard.
    const listResult = await runWrangler({ type: 'kv.namespace.list', configPath }, {});
    assertDiscoverySucceeded(listResult, 'Cloudflare kv namespace list');
    const rawList = listResult.data;
    if (!Array.isArray(rawList)) {
      throw new Error(
        `provision: Cloudflare kv namespace list did not return a JSON array; cannot verify whether ` +
          `KV namespace ${JSON.stringify(title)} exists. Refusing to create a possible duplicate.`,
      );
    }
    const namespaces = validateResourceList(rawList, {
      resource: 'KV namespace',
      command: 'Cloudflare kv namespace list',
      hasValidId: (member) => isRealKvId(member.id),
      idRule: 'its id is missing or not a well-formed 32-hex namespace id',
      nameField: 'title',
      nameLabel: 'titled',
    });
    // validateResourceList already required a real KV id on every member.
    const matches = namespaces
      .filter((ns) => ns.title === title)
      .map((ns) => ({ id: ns.id as string }));
    if (matches.length > 0) {
      // Pick the smallest id so re-runs adopt the same namespace.
      const chosen = matches.reduce((min, ns) => (ns.id < min.id ? ns : min));
      if (matches.length > 1) {
        log.warn(
          `multiple KV namespaces titled "${title}" (${matches
            .map((m) => m.id)
            .join(', ')}); adopting the lexicographically-smallest id ${chosen.id}`,
        );
      }
      log.info(`adopted existing KV namespace ${title} (${chosen.id})`);
      write({ kv: { binding, id: chosen.id } });
      resources.push({ kind: 'kv', binding, name: title, action: 'adopted', id: chosen.id });
    } else {
      const created = await runWrangler({
        type: 'kv.namespace.create',
        name: title,
        binding,
        configPath,
      });
      if (!isCleanSuccess(created)) {
        throw new Error(
          `provision: Cloudflare kv namespace create ${title} failed: ${created.stderr || created.stdout}`,
        );
      }
      assertCreateWroteRealId(
        configPath,
        {
          field: 'kv_namespaces',
          idField: 'id',
          idValidator: isRealKvId,
          resource: 'KV namespace',
          command: 'Cloudflare kv namespace create',
        },
        binding,
        title,
      );
      persistCreatedConfig();
      resources.push({ kind: 'kv', binding, name: title, action: 'created' });
    }
  }
}

async function reconcileR2(
  desired: DesiredResourceSet,
  configPath: string,
  runWrangler: PinnedRunWrangler,
  write: ProvisionConfigWriter,
  persistCreatedConfig: () => void,
  resources: Array<ProvisionOutcome>,
  log: ProvisionLogger,
): Promise<void> {
  if (desired.r2) {
    const { binding, bucketName } = desired.r2;
    const entry = readBindingEntry(configPath, 'r2_buckets', binding);
    // `bucket_name` is the identity: a stored real name that differs is a contradiction.
    const storedBucketName = entry?.bucket_name;
    if (entry && isRealStoredR2BucketName(storedBucketName, bucketName)) {
      if (storedBucketName !== bucketName) {
        throw new Error(
          `provision: R2 binding ${JSON.stringify(binding)} in "${configPath}" stores ` +
            `bucket_name ${JSON.stringify(storedBucketName)}, but this deploy wants bucket ` +
            `${JSON.stringify(bucketName)}. bucket_name IS the R2 identity, so this entry ` +
            `contradicts the desired bucket. Fix "${configPath}" — correct the entry's ` +
            `bucket_name (or remove the entry to re-provision) — or rename the desired bucket, ` +
            `then retry.`,
        );
      }
      resources.push({ kind: 'r2', binding, name: bucketName, action: 'reused' });
    } else {
      // Bucket names are account-unique, so probe by name.
      const info = await runWrangler({ type: 'r2.bucket.info', name: bucketName, configPath }, {});
      if (isCleanSuccess(info)) {
        // Adopt only when the payload names this bucket.
        const payload = info.data;
        if (!isRecord(payload) || payload.name !== bucketName) {
          throw new Error(
            `provision: Cloudflare r2 bucket info ${bucketName} exited 0 but did not identify ` +
              `the requested bucket (expected name ${JSON.stringify(bucketName)}). Refusing to adopt an ` +
              `unverified bucket. Output: ${info.stdout || info.stderr}`,
          );
        }
        log.info(`adopted existing R2 bucket ${bucketName}`);
        write({ r2: { binding, bucketName } });
        resources.push({ kind: 'r2', binding, name: bucketName, action: 'adopted' });
      } else if (isConfirmedAbsent(info, 'r2')) {
        const created = await runWrangler({
          type: 'r2.bucket.create',
          ...(desired.r2.locationHint ? { locationHint: desired.r2.locationHint } : {}),
          name: bucketName,
          binding,
          configPath,
        });
        if (!isCleanSuccess(created)) {
          throw new Error(
            `provision: Cloudflare r2 bucket create ${bucketName} failed: ${created.stderr || created.stdout}`,
          );
        }
        // No placeholder rule here: a bucket really named `default` is valid.
        assertCreateWroteRealId(
          configPath,
          {
            field: 'r2_buckets',
            idField: 'bucket_name',
            idValidator: isValidR2BucketNameFormat,
            nameField: 'bucket_name',
            resource: 'R2 bucket',
            command: 'Cloudflare r2 bucket create',
          },
          binding,
          bucketName,
        );
        // For a bucket named `default`, the config cannot tell a real create from the
        // placeholder, so confirm remotely.
        if (bucketName === R2_BUCKET_NAME_PLACEHOLDER) {
          const verify = await runWrangler(
            { type: 'r2.bucket.info', name: bucketName, configPath },
            {},
          );
          if (
            !isCleanSuccess(verify) ||
            !isRecord(verify.data) ||
            verify.data.name !== bucketName
          ) {
            throw new Error(
              `provision: Cloudflare r2 bucket create ${bucketName} reported success but a ` +
                `follow-up Cloudflare r2 bucket info ${bucketName} did not confirm the bucket ` +
                `exists. The create may have been interrupted, and the config entry is ` +
                `indistinguishable from the local-dev placeholder for this name. Refusing to ` +
                `record an unprovisioned bucket; inspect the account and retry.`,
            );
          }
        }
        persistCreatedConfig();
        resources.push({ kind: 'r2', binding, name: bucketName, action: 'created' });
      } else {
        // Any other failure: the bucket may exist, so do not create.
        throw new Error(
          `provision: Cloudflare r2 bucket info ${bucketName} failed: ${info.stderr || info.stdout}. ` +
            `Cannot determine whether the bucket exists; refusing to create a possible duplicate.`,
        );
      }
    }
  }
}

async function reconcileHyperdrive(
  desired: DesiredResourceSet,
  configPath: string,
  runWrangler: PinnedRunWrangler,
  write: ProvisionConfigWriter,
  persistCreatedConfig: () => void,
  resources: Array<ProvisionOutcome>,
  log: ProvisionLogger,
  transportAccountId: string,
  transportApiBaseUrl: string,
  redactSecrets: (value: string) => string,
  opts?: ProvisionOptions,
): Promise<void> {
  // Hyperdrive create duplicates same-named configs and there is no machine-readable list, so
  // existence is checked through the REST lister. Adoption needs no connection string.
  if (desired.hyperdrive) {
    const { binding, name, connectionString } = desired.hyperdrive;
    const entry = readBindingEntry(configPath, 'hyperdrive', binding);
    if (entry && isRealHyperdriveId(entry.id)) {
      resources.push({ kind: 'hyperdrive', binding, name, action: 'reused', id: entry.id });
    } else {
      const lister =
        opts?.listHyperdriveConfigs ?? createDefaultListHyperdriveConfigs(opts?.apiToken);
      // Existence stays unknown until the lister returns a real array.
      let validatedConfigs: Array<unknown> | undefined;
      let existenceUnknown = true;
      if (lister) {
        try {
          const result = await withListerDeadline(
            (signal) =>
              lister({
                accountId: transportAccountId,
                apiBaseUrl: transportApiBaseUrl,
                signal,
              }),
            opts?.listTimeoutMs ?? HYPERDRIVE_LIST_TIMEOUT_MS,
          );
          if (!Array.isArray(result)) {
            throw new Error(
              `the existence check returned a ${result === null ? 'null' : typeof result} result ` +
                `instead of an array`,
            );
          }
          validatedConfigs = result;
          existenceUnknown = false;
        } catch (error) {
          // A network error can echo a URL carrying userinfo credentials.
          log.warn(
            `Hyperdrive existence check for ${name} failed: ` +
              redactSecrets(error instanceof Error ? error.message : String(error)),
          );
          existenceUnknown = true;
          validatedConfigs = undefined;
        }
      }
      // Validate outside the try, so a malformed list is a hard failure, not "unknown".
      const existing =
        validatedConfigs !== undefined
          ? selectHyperdriveMatch(validatedConfigs, name, configPath)
          : undefined;
      if (existing) {
        log.info(`adopted existing Hyperdrive config ${name} (${existing.id})`);
        write({ hyperdrive: { binding, id: existing.id } });
        resources.push({ kind: 'hyperdrive', binding, name, action: 'adopted', id: existing.id });
      } else if (!connectionString) {
        // Without a connection string we can never create, so skip.
        const reason = 'no connection string provided';
        log.warn(`skipping Hyperdrive config ${name}: ${reason}`);
        resources.push({ kind: 'hyperdrive', binding, name, action: 'skipped', reason });
      } else if (existenceUnknown) {
        // We would create but cannot check for a duplicate.
        throw new Error(
          `provision: could not check whether Hyperdrive config ${JSON.stringify(name)} already ` +
            `exists (see the warning above). A create would duplicate a config with the same ` +
            `name, so Void did not create it. Check that CLOUDFLARE_API_TOKEN can read ` +
            `Hyperdrive configs, then retry.`,
        );
      } else {
        const created = await runWrangler(
          { type: 'hyperdrive.create', name, binding, configPath },
          { input: connectionString },
        );
        if (!isCleanSuccess(created)) {
          throw new Error(
            `provision: Cloudflare hyperdrive create ${name} failed: ${created.stderr || created.stdout}`,
          );
        }
        assertCreateWroteRealId(
          configPath,
          {
            field: 'hyperdrive',
            idField: 'id',
            idValidator: isRealHyperdriveId,
            resource: 'Hyperdrive config',
            command: 'Cloudflare hyperdrive create',
          },
          binding,
          name,
        );
        persistCreatedConfig();
        resources.push({ kind: 'hyperdrive', binding, name, action: 'created' });
      }
    }
  }
}

async function reconcileQueues(
  desired: DesiredResourceSet,
  configPath: string,
  runWrangler: PinnedRunWrangler,
  resources: Array<ProvisionOutcome>,
): Promise<void> {
  // Only ensures each queue exists; the deploy orchestrator writes the queue bindings.
  for (const name of desired.queues) {
    const info = await runWrangler({ type: 'queues.info', name, configPath });
    // Reuse only when the probe names this queue; a bare exit 0 is not trusted.
    if (queueInfoConfirmsExists(info, name)) {
      resources.push({ kind: 'queue', name, action: 'reused' });
      continue;
    }
    // Create only on a typed not-found; anything else fails closed.
    if (!isConfirmedAbsent(info, 'queue')) {
      throw new Error(
        `provision: Cloudflare queues info ${name} failed or did not confirm the queue exists: ` +
          `${info.stderr || info.stdout || 'no output'}`,
      );
    }
    const created = await runWrangler({ type: 'queues.create', name, configPath });
    if (!isCleanSuccess(created)) {
      throw new Error(
        `provision: Cloudflare queues create ${name} failed: ${created.stderr || created.stdout}`,
      );
    }
    // Queue creates write no config, so re-probe to confirm.
    const verify = await runWrangler({ type: 'queues.info', name, configPath });
    if (!queueInfoConfirmsExists(verify, name)) {
      throw new Error(
        `provision: Cloudflare queues create ${name} reported success but Cloudflare queues info ` +
          `${name} did not confirm the queue exists afterward. The create may have been ` +
          `interrupted. Refusing to record an unprovisioned queue; inspect the account and retry.`,
      );
    }
    resources.push({ kind: 'queue', name, action: 'created' });
  }
}

/** The provision body, run under the lock with the canonical config path. */
async function provisionCloudflareResourcesLocked(
  root: string,
  configPath: string,
  desired: DesiredResourceSet,
  opts?: ProvisionOptions,
): Promise<ProvisionResult> {
  // jsonc-parser accepts duplicate members, so reject them before any remote work.
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf8');
    const content = raw.startsWith(UTF8_BOM) ? raw.slice(UTF8_BOM.length) : raw;
    assertNoDuplicateMembers(content, configPath);
  }

  // Validate every argv name before any remote work.
  if (desired.d1) {
    assertValidResourceName('d1', desired.d1.name);
  }
  for (const { title } of desired.kvNamespaces) {
    assertValidResourceName('kvTitle', title);
  }
  if (desired.r2) {
    assertValidResourceName('r2', desired.r2.bucketName);
  }
  if (desired.hyperdrive) {
    assertValidResourceName('hyperdrive', desired.hyperdrive.name);
  }
  for (const queueName of desired.queues) {
    assertValidResourceName('queue', queueName);
  }

  // Effective account: config `account_id`, then `opts.accountId`, then CLOUDFLARE_ACCOUNT_ID.
  // Wrangler prefers the config value, so a config/option mismatch fails closed.
  const rootConfig = readRootConfig(configPath);
  const rawConfigAccountId = rootConfig.account_id;
  const configAccountId =
    typeof rawConfigAccountId === 'string' && rawConfigAccountId.length > 0
      ? rawConfigAccountId
      : undefined;
  // `compliance_region` selects the public or FedRAMP API base.
  const rawComplianceRegion = rootConfig.compliance_region;
  if (rawComplianceRegion !== undefined && typeof rawComplianceRegion !== 'string') {
    throw new Error(
      `provision: "${configPath}" has a non-string "compliance_region"; it must be "public" or ` +
        `"fedramp_high". Fix the config and retry.`,
    );
  }
  // Passed through as-is so an invalid value fails like it does in wrangler.
  const configComplianceRegion =
    typeof rawComplianceRegion === 'string' ? rawComplianceRegion : undefined;
  if (configAccountId && opts?.accountId && configAccountId !== opts.accountId) {
    throw new Error(
      `provision: Cloudflare account mismatch — "${configPath}" pins account_id ` +
        `${JSON.stringify(configAccountId)} but deploy requested ${JSON.stringify(opts.accountId)}. ` +
        `Reconcile them (correct or remove the config's account_id, or deploy to the pinned account) ` +
        `and retry.`,
    );
  }
  const ambientAccountId =
    typeof process.env.CLOUDFLARE_ACCOUNT_ID === 'string' &&
    process.env.CLOUDFLARE_ACCOUNT_ID.length > 0
      ? process.env.CLOUDFLARE_ACCOUNT_ID
      : undefined;
  const effectiveAccountId = configAccountId ?? opts?.accountId ?? ambientAccountId;

  const log = opts?.log ?? defaultLogger;
  const resources: Array<ProvisionOutcome> = [];
  const write = (
    patch: Parameters<typeof writeProvisionedWranglerConfig>[1],
  ): WriteProvisionedWranglerResult => writeProvisionedWranglerConfig(root, patch, { configPath });
  const persistCreatedConfig = (): void => persistMaterializedWranglerConfig(configPath);

  // Any resource to ensure implies remote work (list/info/create/REST).
  const hasRemoteWork =
    !!desired.d1 ||
    desired.kvNamespaces.length > 0 ||
    !!desired.r2 ||
    !!desired.hyperdrive ||
    desired.queues.length > 0;

  // Remote work needs a pinned account; otherwise a retry under another account could
  // rebind these resources.
  if (hasRemoteWork && !effectiveAccountId) {
    throw new Error(
      `provision: no Cloudflare account is resolvable. Set \`cloudflare.account_id\` in ` +
        `void.config.ts or export CLOUDFLARE_ACCOUNT_ID, then rerun \`void deploy\`. Void does ` +
        `not provision resources without a pinned account.`,
    );
  }

  // Cloudflare tooling reads project dotenv files; reject transport redirects first.
  if (hasRemoteWork) {
    assertNoTransportRedirectInProjectDotenv(root);
  }

  // The Hyperdrive existence check needs an API token (browser OAuth cannot call it). Stop
  // before the account pin and any create when no route can reach a real Hyperdrive id: a
  // connection string without a token, or neither a string nor a way to look it up.
  if (desired.hyperdrive && !opts?.listHyperdriveConfigs) {
    const { binding, name, connectionString } = desired.hyperdrive;
    const entry = readBindingEntry(configPath, 'hyperdrive', binding);
    const alreadyProvisioned = entry !== undefined && isRealHyperdriveId(entry.id);
    // An already-provisioned Hyperdrive needs no token.
    if (!alreadyProvisioned && !resolveHyperdriveApiToken(opts?.apiToken)) {
      if (connectionString) {
        throw new Error(
          `provision: Hyperdrive config ${JSON.stringify(name)} has no ID yet. Before Void ` +
            `creates one, it checks for an existing config with the Cloudflare API. That check ` +
            `needs an API token; a browser login cannot call it. Without the check, a create ` +
            `could duplicate an existing config with the same name, so nothing was ` +
            `provisioned. Either (a) export CLOUDFLARE_API_TOKEN with Hyperdrive ` +
            `edit permission and rerun, or (b) create the Hyperdrive config in the Cloudflare ` +
            `dashboard and add its ID to the ${JSON.stringify(binding)} entry in ` +
            `\`cloudflare.hyperdrive\` in void.config.ts. Deploying an already-provisioned ` +
            `Hyperdrive needs no token.`,
        );
      }
      // This run could only skip, which deploy treats as fatal. DATABASE_URL must come from
      // the shell: project dotenv is read only inside the credential-scrubbed build.
      throw new Error(
        `provision: Hyperdrive config ${JSON.stringify(name)} has no ID yet, and ` +
          `there is no DATABASE_URL to create it from. Nothing was provisioned. ` +
          `Either (a) export DATABASE_URL with your PostgreSQL connection string and rerun ` +
          `(Void reads it from the shell — a value in .env/.env.local is NOT used here, so it ` +
          `never ships as a plaintext worker var), or (b) create the Hyperdrive config in the ` +
          `Cloudflare dashboard and add its ID to the ${JSON.stringify(binding)} entry in ` +
          `\`cloudflare.hyperdrive\` in void.config.ts. Deploying an already-provisioned ` +
          `Hyperdrive needs neither DATABASE_URL nor an API token.`,
      );
    }
  }

  // Persist account_id before any create, so a retry under another account fails the
  // reconciliation above instead of rebinding these ids.
  let accountIdWritten = false;
  if (effectiveAccountId && configAccountId !== effectiveAccountId) {
    write({ accountId: effectiveAccountId });
    accountIdWritten = true;
  }

  // With no pinned account the fence above allowed only a local config update.
  if (!effectiveAccountId) {
    return { resources, configPath, accountIdWritten };
  }
  const transportAccountId = effectiveAccountId;
  // One API base for the runner and the Hyperdrive REST lister.
  const transportApiBaseUrl = resolvePinnedApiBaseUrl(process.env, configComplianceRegion);

  const selectedRunWrangler = opts?.runWrangler ?? createDefaultRunWrangler(root);
  // Every result and rejection is redacted here, so no error or log carries the connection
  // string.
  const redactSecrets = createSecretRedactor(desired.hyperdrive?.connectionString);
  const redactResult = (result: RunWranglerResult): RunWranglerResult => ({
    ...result,
    stdout: redactSecrets(result.stdout),
    stderr: redactSecrets(result.stderr),
    error:
      result.error !== null && result.error !== undefined
        ? redactSecrets(result.error)
        : result.error,
  });
  // Every call gets the pinned account and API base.
  const runWrangler = (
    args: CloudflareOperation,
    callOpts?: { cwd?: string; input?: string },
  ): Promise<RunWranglerResult> =>
    Promise.resolve(
      selectedRunWrangler(args, {
        ...callOpts,
        accountId: transportAccountId,
        apiBaseUrl: transportApiBaseUrl,
      }),
    ).then(redactResult, (error: unknown) => {
      throw redactRejection(error, redactSecrets);
    });

  await reconcileD1(
    desired,
    configPath,
    runWrangler,
    write,
    persistCreatedConfig,
    resources,
    log,
    transportAccountId,
    transportApiBaseUrl,
    opts,
  );

  await reconcileKv(desired, configPath, runWrangler, write, persistCreatedConfig, resources, log);

  await reconcileR2(desired, configPath, runWrangler, write, persistCreatedConfig, resources, log);

  await reconcileHyperdrive(
    desired,
    configPath,
    runWrangler,
    write,
    persistCreatedConfig,
    resources,
    log,
    transportAccountId,
    transportApiBaseUrl,
    redactSecrets,
    opts,
  );

  await reconcileQueues(desired, configPath, runWrangler, resources);

  return { resources, configPath, accountIdWritten };
}
