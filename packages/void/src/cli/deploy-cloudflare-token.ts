import { existsSync } from 'node:fs';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { formatCloudflareChildFailure } from './cloudflare-child-report.ts';
import { isCleanCloudflareExit } from './cloudflare-process.ts';
import type { CloudflareDeployDeps } from './deploy-types.ts';
import { checkCloudflareProvisionDrift } from './provision.ts';
import type { DesiredResourceSet, ProvisionDriftEntry } from './provision.ts';

type TokenProduct = ProvisionDriftEntry['kind'] | 'queues';

/** The dashboard name of the account permission each product needs. */
const TOKEN_PERMISSIONS: Record<TokenProduct, { product: string; permission: string }> = {
  d1: { product: 'D1', permission: 'D1: Edit' },
  kv: { product: 'Workers KV', permission: 'Workers KV Storage: Edit' },
  r2: { product: 'R2', permission: 'Workers R2 Storage: Edit' },
  hyperdrive: { product: 'Hyperdrive', permission: 'Hyperdrive: Edit' },
  queues: { product: 'Queues', permission: 'Queues: Edit' },
};

/** Cloudflare's authorization error codes: 10000 (authentication), 9109 and 7403 (no access). */
const PERMISSION_ERROR_CODES = new Set([10_000, 9109, 7403]);

export type CloudflareTokenProbe = Readonly<{
  kind: TokenProduct;
  binding: string;
  /** A read-only command, or null for the Hyperdrive REST read. */
  operation: CloudflareOperation | null;
}>;

/**
 * The API token this deploy uses from the environment, or undefined for a browser session.
 * Read at call time like every other deploy step, so a check and the step it guards use one token.
 */
export function readCloudflareEnvApiToken(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env.CLOUDFLARE_API_TOKEN?.trim() || env.CF_API_TOKEN?.trim() || undefined;
}

/**
 * The read-only probes for the products this deploy will call. Queues are read on every deploy
 * that uses them, and D1 on every deploy that applies migrations. Otherwise a product is only
 * called to provision, so it is probed only when a resource is missing or `--provision` is
 * set. An app that uses none of them runs no probe.
 */
export function planCloudflareTokenProbes(input: {
  desired: DesiredResourceSet;
  configPath: string;
  provision: boolean;
  /** This deploy applies D1 migrations. */
  appliesD1Migrations: boolean;
}): Array<CloudflareTokenProbe> {
  const { desired, provision } = input;
  const configPath = existsSync(input.configPath) ? input.configPath : undefined;
  const missing = checkCloudflareProvisionDrift(input.configPath, desired).missing;
  const needs = (kind: ProvisionDriftEntry['kind']): boolean =>
    provision || missing.some((entry) => entry.kind === kind);
  const probes: Array<CloudflareTokenProbe> = [];
  if (
    desired.d1 &&
    (input.appliesD1Migrations || desired.d1.readReplication !== undefined || needs('d1'))
  ) {
    probes.push({
      kind: 'd1',
      binding: desired.d1.binding,
      operation: { type: 'd1.list', configPath },
    });
  }
  const kv = desired.kvNamespaces[0];
  if (kv && needs('kv')) {
    probes.push({
      kind: 'kv',
      binding: desired.kvNamespaces.map((namespace) => namespace.binding).join(', '),
      operation: { type: 'kv.namespace.list', configPath },
    });
  }
  if (desired.r2 && needs('r2')) {
    probes.push({
      kind: 'r2',
      binding: desired.r2.binding,
      operation: { type: 'r2.bucket.info', name: desired.r2.bucketName, configPath },
    });
  }
  if (desired.hyperdrive && needs('hyperdrive')) {
    probes.push({ kind: 'hyperdrive', binding: desired.hyperdrive.binding, operation: null });
  }
  const queue = desired.queues[0];
  if (queue) {
    probes.push({
      kind: 'queues',
      binding: desired.queues.join(', '),
      operation: { type: 'queues.info', name: queue, configPath },
    });
  }
  return probes;
}

/** Cloudflare reported that the token lacks access, as opposed to another failure. */
function isPermissionDenied(result: CloudflareCommandResult): boolean {
  if (result.errorCode !== undefined && PERMISSION_ERROR_CODES.has(result.errorCode)) {
    return true;
  }
  return /\b(?:HTTP )?40[13]\b|forbidden|authentication error|not authorized|unauthorized/i.test(
    `${result.stderr}\n${result.stdout}`,
  );
}

/** A completed read that found no resource still proves the token can use the product. */
function isConfirmedAbsent(result: CloudflareCommandResult): boolean {
  return (
    result.status > 0 &&
    !result.signal &&
    !result.error &&
    (result.failure === 'not-found' || result.errorCode === 10_006)
  );
}

async function readHyperdrive(options: {
  accountId: string;
  apiBaseUrl: string;
  token: string;
  fetchImpl: typeof fetch;
}): Promise<CloudflareCommandResult> {
  try {
    const response = await options.fetchImpl(
      `${options.apiBaseUrl}/accounts/${options.accountId}/hyperdrive/configs?page=1&per_page=1`,
      {
        headers: { Authorization: `Bearer ${options.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (response.ok) {
      return { status: 0, stdout: '', stderr: '' };
    }
    const body = await response
      .json<{ errors?: Array<{ code?: unknown; message?: unknown }> }>()
      .catch(() => null);
    const error = body?.errors?.[0];
    const code = typeof error?.code === 'number' ? error.code : undefined;
    const detail = typeof error?.message === 'string' ? ` ${error.message}` : '';
    return {
      status: 1,
      stdout: '',
      stderr: `Cloudflare API returned HTTP ${response.status}.${detail}`,
      ...(code === undefined ? {} : { errorCode: code }),
    };
  } catch (error) {
    return { status: 1, stdout: '', stderr: '', error: String(error) };
  }
}

/**
 * Check, before anything is built, that the deploy's API token can use every product this
 * deploy calls. Returns null when it can, or one message listing every missing permission.
 */
export async function verifyCloudflareTokenPermissions(input: {
  probes: ReadonlyArray<CloudflareTokenProbe>;
  accountId: string;
  apiBaseUrl: string;
  token: string;
  runWrangler: NonNullable<CloudflareDeployDeps['runWrangler']>;
  fetchImpl?: typeof fetch;
  workersBuilds: boolean;
}): Promise<string | null> {
  const denied: Array<string> = [];
  const failed: Array<string> = [];
  for (const probe of input.probes) {
    const result = probe.operation
      ? await Promise.resolve(input.runWrangler(probe.operation, { capture: true }))
      : await readHyperdrive({
          accountId: input.accountId,
          apiBaseUrl: input.apiBaseUrl,
          token: input.token,
          fetchImpl: input.fetchImpl ?? fetch,
        });
    if (isCleanCloudflareExit(result) || isConfirmedAbsent(result)) {
      continue;
    }
    const { product, permission } = TOKEN_PERMISSIONS[probe.kind];
    if (isPermissionDenied(result)) {
      denied.push(`  • ${permission} (${product}, for ${probe.binding})`);
    } else {
      failed.push(`  • ${product} (${probe.binding}): ${formatCloudflareChildFailure(result)}`);
    }
  }
  if (denied.length > 0) {
    return [
      'deploy: the Cloudflare API token is missing permissions this app needs:',
      ...denied,
      input.workersBuilds
        ? 'Add them to the Workers Builds API token in My Profile > API Tokens, or choose a token that has them in your Worker under Settings > Build > API token. Then retry the build.'
        : 'Add them to the token in My Profile > API Tokens, or use a token that has them, then retry.',
      'Nothing was built or deployed.',
    ].join('\n');
  }
  if (failed.length > 0) {
    return [
      'deploy: could not confirm that the Cloudflare API token can use the products this app needs:',
      ...failed,
      'Fix any problem Cloudflare reported above, or retry the deploy if it was temporary. Nothing was built or deployed.',
    ].join('\n');
  }
  return null;
}
