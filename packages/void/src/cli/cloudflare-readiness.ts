import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  extractWorkersDevSubdomain,
  normalizeReadinessAccessOrigin,
  normalizeWorkersDevSubdomain,
} from '@void/deploy-cloudflare';
import type { CloudflareWorkersDevSubdomainLookup } from '@void/deploy-cloudflare';
import { dirname, join } from 'pathslash';
import { isCleanCloudflareExit } from './cloudflare-child-report.ts';
import type { CloudflareDeployRun } from './deploy-types.ts';
import type { ComplianceRegion } from './provision.ts';

const STATE_FILE = join('.void', 'cloudflare.json');

type CloudflareLocalState = {
  workersDevSubdomain?: unknown;
  workersDevSubdomains?: unknown;
};

/** Operator input that decides which hostname may receive readiness Access credentials. */
export type RecordedReadinessEnv = Readonly<{
  CLOUDFLARE_WORKERS_SUBDOMAIN?: string;
  CF_ACCESS_READINESS_ORIGIN?: string;
}>;

/**
 * Record the operator's readiness input before project code runs. `void.config.ts` is evaluated in
 * this process, so a later read of `process.env` could see a value that the project assigned, for
 * example through a dotenv import. An already recorded input is kept.
 */
export function withRecordedReadinessEnv<T extends { readinessEnv?: RecordedReadinessEnv }>(
  options: T,
  env: Readonly<Record<string, string | undefined>> = process.env,
): T {
  const { CLOUDFLARE_WORKERS_SUBDOMAIN, CF_ACCESS_READINESS_ORIGIN } = env;
  return options.readinessEnv
    ? options
    : { ...options, readinessEnv: { CLOUDFLARE_WORKERS_SUBDOMAIN, CF_ACCESS_READINESS_ORIGIN } };
}

/**
 * Validate the account subdomain that the operator set. Readiness Access credentials may go to it.
 */
export function resolveOperatorWorkersDevSubdomain(env: RecordedReadinessEnv): string | undefined {
  const configured = env.CLOUDFLARE_WORKERS_SUBDOMAIN?.trim();
  if (!configured) {
    return undefined;
  }
  const normalized = normalizeWorkersDevSubdomain(configured);
  if (!normalized) {
    throw new Error(
      'deploy: CLOUDFLARE_WORKERS_SUBDOMAIN must be the account subdomain, for example "my-team" or "my-team.workers.dev".',
    );
  }
  return normalized;
}

/**
 * Read the account subdomain that an earlier deploy cached in the project. The file does not prove
 * that the account owns it, so it never gets Access credentials.
 */
export function readCachedWorkersDevSubdomain(root: string, accountId: string): string | undefined {
  const cached = subdomainsByAccount(readCloudflareLocalState(root))[accountId];
  return typeof cached === 'string' ? normalizeWorkersDevSubdomain(cached) : undefined;
}

/**
 * Validate the operator-selected origin that may receive readiness Access credentials when the
 * probe uses a route or Custom Domain.
 */
export function resolveCloudflareReadinessAccessOrigin(
  env: RecordedReadinessEnv,
): string | undefined {
  const configured = env.CF_ACCESS_READINESS_ORIGIN?.trim();
  if (!configured) {
    return undefined;
  }
  const origin = normalizeReadinessAccessOrigin(configured);
  if (!origin) {
    throw new Error(
      'deploy: CF_ACCESS_READINESS_ORIGIN must be one exact https origin, without a wildcard, path, query, fragment, or credentials, for example "https://app.example.com".',
    );
  }
  return origin;
}

/**
 * Read the account subdomain from the Cloudflare API, for a readiness URL that Cloudflare did not
 * report. The API returns only the account label, so this adds `.fed` for FedRAMP High, as
 * Wrangler does. A failed lookup resolves `unavailable`.
 */
export async function readCloudflareWorkersDevSubdomain(options: {
  configPath: string;
  complianceRegion: ComplianceRegion;
  runWrangler: CloudflareDeployRun;
  verifyUploader: () => boolean;
}): Promise<CloudflareWorkersDevSubdomainLookup> {
  // The authenticated read runs in the pinned transport, keeping credentials in its process.
  if (!options.verifyUploader()) {
    return { ok: false, reason: 'uploader-changed' };
  }
  let label: string;
  try {
    const result = await options.runWrangler(
      { type: 'workers.subdomain.get', configPath: options.configPath },
      { capture: true },
    );
    if (
      !isCleanCloudflareExit(result) ||
      !result.data ||
      typeof result.data !== 'object' ||
      !('subdomain' in result.data) ||
      typeof result.data.subdomain !== 'string'
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    label = result.data.subdomain;
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  const subdomain = normalizeWorkersDevSubdomain(
    options.complianceRegion === 'fedramp_high' ? `${label}.fed` : label,
  );
  return subdomain ? { ok: true, subdomain } : { ok: false, reason: 'unavailable' };
}

/** Cache a Wrangler-reported account subdomain for later no-preview version probes. */
export function rememberCloudflareWorkersDevSubdomain(
  root: string,
  accountId: string,
  url: string,
): boolean {
  const workersDevSubdomain = extractWorkersDevSubdomain(url);
  if (!workersDevSubdomain) {
    return false;
  }
  const current = readCloudflareLocalState(root);
  const currentByAccount = subdomainsByAccount(current);
  if (currentByAccount[accountId] === workersDevSubdomain) {
    return false;
  }
  const { workersDevSubdomain: _legacy, ...state } = current;
  const filePath = join(root, STATE_FILE);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        ...state,
        workersDevSubdomains: { ...currentByAccount, [accountId]: workersDevSubdomain },
      },
      null,
      2,
    ) + '\n',
  );
  return true;
}

function subdomainsByAccount(state: CloudflareLocalState): Record<string, unknown> {
  const value = state.workersDevSubdomains;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readCloudflareLocalState(root: string): CloudflareLocalState {
  const filePath = join(root, STATE_FILE);
  if (!existsSync(filePath)) {
    return {};
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
