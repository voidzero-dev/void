import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { parseRootWranglerConfig } from '@void/deploy-cloudflare';
import { isRecord } from '@void/deploy-core';
import { join } from 'pathslash';
import { PREVIEW_CLOUDFLARE_FILE } from '../cloudflare-config.ts';
import { writeFileAtomic } from '../shared/atomic-write.ts';
import { ensureGitignoreLines } from '../shared/gitignore.ts';
import { getVoidUserAgent } from './cf-user-agent.ts';
import { BETTER_AUTH_SECRET_NAME } from './deploy-resources.ts';
import { SelfHostEnvValidationError } from './env-validation.ts';
import type { SelfHostEnvContext } from './env-validation.ts';
import { quoteShellArgument } from './init-shell.ts';
import type { DesiredResourceSet } from './provision.ts';

export { PREVIEW_CLOUDFLARE_FILE };

/** Production-only settings a Preview never inherits. */
const PREVIEW_OMITTED_KEYS = [
  'routes',
  'route',
  'triggers',
  'addresses',
  'previews',
  'env',
  'workers_dev',
  'preview_urls',
  'streaming_tail_consumers',
] as const;

/** Binding lists that point at account resources the production Worker uses. */
const RESOURCE_BINDING_LABELS = {
  d1_databases: 'D1 database',
  kv_namespaces: 'KV namespace',
  r2_buckets: 'R2 bucket',
  hyperdrive: 'Hyperdrive config',
  vectorize: 'Vectorize index',
  pipelines: 'Pipeline',
  dispatch_namespaces: 'dispatch namespace',
  workflows: 'Workflow',
  secrets_store_secrets: 'Secrets Store secret',
  analytics_engine_datasets: 'Analytics Engine dataset',
  mtls_certificates: 'mTLS certificate',
  vpc_services: 'VPC service',
} as const;

type ResourceBindingField = keyof typeof RESOURCE_BINDING_LABELS;

const D1_MIGRATION_FIELDS = ['migrations_dir', 'migrations_table', 'migrations_pattern'] as const;

function entries(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function bindingOf(entry: Record<string, unknown>): string | undefined {
  return typeof entry.binding === 'string' ? entry.binding : undefined;
}

/** Durable Object, rate limit and email binding entries name their binding `name`. */
function bindingNameOf(entry: Record<string, unknown>): string | undefined {
  return bindingOf(entry) ?? (typeof entry.name === 'string' ? entry.name : undefined);
}

/** `base` with the entries `value` names replaced, or null when `value` replaces it whole. */
function mergeByBinding(base: unknown, value: unknown): Array<Record<string, unknown>> | null {
  const replacements = entries(value);
  if (
    !Array.isArray(value) ||
    !Array.isArray(base) ||
    replacements.length !== value.length ||
    !replacements.every((entry) => bindingNameOf(entry) !== undefined)
  ) {
    return null;
  }
  return [
    ...entries(base).filter((entry) =>
      replacements.every((replacement) => bindingNameOf(replacement) !== bindingNameOf(entry)),
    ),
    ...replacements,
  ];
}

/**
 * Write the Wrangler config for a Preview build. It copies the production config without
 * routes, triggers, email addresses, email sending or environments, and points the inferred D1, KV and R2
 * bindings at the shared Preview resources in `desired`. Other resource bindings come from the
 * config's `previews` block; a production one without a Preview entry stops the deploy.
 */
export function writeCloudflarePreviewConfig(input: {
  root: string;
  productionConfigPath: string;
  workerName: string;
  desired: DesiredResourceSet;
}): string {
  const { root, workerName, desired } = input;
  const source = parseRootWranglerConfig(input.productionConfigPath);
  const previews = isRecord(source.previews) ? source.previews : {};
  const config = { ...source };
  config.name = workerName;
  for (const key of PREVIEW_OMITTED_KEYS) {
    delete config[key];
  }
  if (isRecord(previews.vars)) {
    config.vars = { ...(isRecord(source.vars) ? source.vars : {}), ...previews.vars };
  }
  // As with Wrangler, Previews send tail events only to the consumers under `previews`.
  delete config.tail_consumers;
  // Production email bindings would send real mail from the production sender.
  delete config.send_email;
  // Other Preview settings replace production ones; binding lists replace entries by binding.
  const omitted: ReadonlySet<string> = new Set(PREVIEW_OMITTED_KEYS);
  for (const [key, value] of Object.entries(previews)) {
    if (key === 'vars' || key === 'queues' || key in RESOURCE_BINDING_LABELS || omitted.has(key)) {
      continue;
    }
    const base = config[key];
    config[key] =
      key === 'durable_objects' && isRecord(base) && isRecord(value)
        ? {
            ...base,
            ...value,
            ...(value.bindings === undefined
              ? {}
              : { bindings: mergeByBinding(base.bindings, value.bindings) ?? value.bindings }),
          }
        : (mergeByBinding(base, value) ?? value);
  }

  const managed: Partial<Record<ResourceBindingField, ReadonlySet<string>>> = {
    d1_databases: new Set(desired.d1 ? [desired.d1.binding] : []),
    kv_namespaces: new Set(desired.kvNamespaces.map((namespace) => namespace.binding)),
    r2_buckets: new Set(desired.r2 ? [desired.r2.binding] : []),
  };
  const blocked: Array<string> = [];
  for (const field of Object.keys(RESOURCE_BINDING_LABELS) as Array<ResourceBindingField>) {
    const previewEntries = entries(previews[field]);
    const result: Array<Record<string, unknown>> = [];
    for (const entry of entries(source[field])) {
      const binding = bindingOf(entry);
      if (binding !== undefined && managed[field]?.has(binding)) {
        // Keep the D1 migration settings; the provisioner fills in the Preview database id.
        if (field === 'd1_databases' && desired.d1) {
          const kept = Object.fromEntries(
            D1_MIGRATION_FIELDS.flatMap((key) => (key in entry ? [[key, entry[key]]] : [])),
          );
          result.push({ binding, database_name: desired.d1.name, ...kept });
        }
        continue;
      }
      const replacement = previewEntries.find((candidate) => bindingOf(candidate) === binding);
      if (replacement) {
        result.push(replacement);
      } else {
        blocked.push(`${binding ?? '(unnamed)'} (${RESOURCE_BINDING_LABELS[field]})`);
      }
    }
    for (const entry of previewEntries) {
      const binding = bindingOf(entry);
      if (!result.includes(entry) && (binding === undefined || !managed[field]?.has(binding))) {
        result.push(entry);
      }
    }
    if (result.length > 0) {
      config[field] = result;
    } else {
      delete config[field];
    }
  }
  // Rate limit counters are per account and namespace, so a shared namespace would let Preview
  // traffic use up production limits.
  const productionNamespaces = new Set(
    entries(source.ratelimits).map((entry) => String(entry.namespace_id)),
  );
  for (const entry of entries(config.ratelimits)) {
    if (productionNamespaces.has(String(entry.namespace_id))) {
      blocked.push(
        `${bindingNameOf(entry) ?? '(unnamed)'} (rate limit namespace ${String(entry.namespace_id)})`,
      );
    }
  }
  const queues = isRecord(source.queues) ? source.queues : {};
  if (entries(queues.producers).length > 0 || entries(queues.consumers).length > 0) {
    blocked.push('queues (Queues)');
  }
  delete config.queues;
  if (blocked.length > 0) {
    throw new Error(
      [
        'deploy: Previews cannot use these production resources:',
        ...blocked.map((entry) => `  • ${entry}`),
        'Void creates Preview resources only for the database, KV namespaces and storage bucket it infers.',
        'Add an entry with the same binding to `cloudflare.previews` in void.config.ts, or remove the binding, then rerun.',
        ...(blocked.some((entry) => entry.includes('(rate limit namespace '))
          ? [
              'Give each Preview rate limit its own namespace_id so Previews do not use up production limits.',
            ]
          : []),
      ].join('\n'),
    );
  }

  const path = join(root, PREVIEW_CLOUDFLARE_FILE);
  writeFileAtomic(path, `${JSON.stringify(config, null, 2)}\n`);
  if (existsSync(join(root, '.gitignore'))) {
    ensureGitignoreLines(root, [PREVIEW_CLOUDFLARE_FILE], {
      [PREVIEW_CLOUDFLARE_FILE]: [`/${PREVIEW_CLOUDFLARE_FILE}`],
    });
  }
  return path;
}

/** Workers API calls for the Worker that holds the Previews and their base config. */
export interface CloudflarePreviewWorkerApi {
  /** The Worker's Preview base config secret and variable names, or null when it does not exist. */
  readWorker(target: CloudflarePreviewWorkerTarget): Promise<{
    baseConfigNames: ReadonlySet<string>;
  } | null>;
  /** Set secrets in the Worker's Preview base config. */
  putBaseConfigSecrets(
    target: CloudflarePreviewWorkerTarget,
    secrets: Readonly<Record<string, string>>,
  ): Promise<void>;
  /** Secret names on the Preview's latest deployment, or null when the Preview has no deployment. */
  readPreviewSecrets(
    target: CloudflarePreviewWorkerTarget,
    previewName: string,
  ): Promise<ReadonlySet<string> | null>;
  /**
   * Set secrets on the Preview, or delete those set to null, with a new deployment. Returns false
   * when the Preview has no deployment.
   */
  patchPreviewSecrets(
    target: CloudflarePreviewWorkerTarget,
    previewName: string,
    secrets: Readonly<Record<string, string | null>>,
  ): Promise<boolean>;
}

export type CloudflarePreviewWorkerTarget = { accountId: string; workerName: string };

/** Workers API calls that manage the secrets in a Worker's Preview base config. */
export interface CloudflarePreviewSecretApi {
  /** Secret names in the Preview base config, or null when the Worker does not exist. */
  listBaseConfigSecrets(target: CloudflarePreviewWorkerTarget): Promise<Array<string> | null>;
  putBaseConfigSecrets(
    target: CloudflarePreviewWorkerTarget,
    secrets: Readonly<Record<string, string>>,
  ): Promise<void>;
  deleteBaseConfigSecret(target: CloudflarePreviewWorkerTarget, name: string): Promise<void>;
}

const WORKER_NOT_FOUND_CODES = new Set([10_007, 10_090]);
// The Preview does not exist (10025) or has no deployment yet (10222 on read, 10032 on update).
const PREVIEW_DEPLOYMENT_NOT_FOUND_CODES = new Set([
  ...WORKER_NOT_FOUND_CODES,
  10_025,
  10_032,
  10_222,
]);

function previewDeploymentMissing(result: { status: number; body: unknown }): boolean {
  return (
    result.status === 404 ||
    apiErrorCodes(result.body).some((code) => PREVIEW_DEPLOYMENT_NOT_FOUND_CODES.has(code))
  );
}

function succeeded(result: { status: number; body: unknown }): boolean {
  return (
    result.status >= 200 &&
    result.status < 300 &&
    isRecord(result.body) &&
    result.body.success === true
  );
}

function apiErrorCodes(body: unknown): Array<number> {
  return isRecord(body) && Array.isArray(body.errors)
    ? body.errors.flatMap((error) =>
        isRecord(error) && typeof error.code === 'number' ? [error.code] : [],
      )
    : [];
}

function apiFailure(action: string, workerName: string, status: number): Error {
  if (status === 401 || status === 403) {
    return new Error(
      `Cloudflare denied access while trying to ${action} for the Worker "${workerName}" (HTTP ${status}). Give the API token Account / Workers Scripts: Edit, then rerun.`,
    );
  }
  return new Error(
    `Cloudflare could not ${action} for the Worker "${workerName}" (HTTP ${status}).`,
  );
}

function latestDeploymentPath(target: CloudflarePreviewWorkerTarget, previewName: string): string {
  return `/${encodeURIComponent(target.workerName)}/previews/${encodeURIComponent(previewName)}/deployments/latest`;
}

/** The Workers API client for Previews. The bearer is read on first use. */
export function createCloudflarePreviewWorkerApi(options: {
  apiBaseUrl: string;
  getToken: () => Promise<string>;
}): CloudflarePreviewWorkerApi & CloudflarePreviewSecretApi {
  let token: Promise<string> | undefined;
  const request = async (
    target: CloudflarePreviewWorkerTarget,
    path: string,
    init: { method: string; contentType?: string; body?: unknown },
  ): Promise<{ status: number; body: unknown }> => {
    token ??= options.getToken();
    const response = await fetch(
      `${options.apiBaseUrl.replace(/\/$/, '')}/accounts/${encodeURIComponent(target.accountId)}/workers/workers${path}`,
      {
        method: init.method,
        headers: {
          'User-Agent': getVoidUserAgent(),
          Authorization: `Bearer ${await token}`,
          ...(init.contentType ? { 'Content-Type': init.contentType } : {}),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      },
    );
    // A non-JSON body reads as null; callers report it by status.
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  };
  const readBaseConfigEnv = async (
    target: CloudflarePreviewWorkerTarget,
  ): Promise<Record<string, unknown> | null> => {
    const result = await request(target, `/${encodeURIComponent(target.workerName)}`, {
      method: 'GET',
    });
    if (
      result.status === 404 ||
      apiErrorCodes(result.body).some((code) => WORKER_NOT_FOUND_CODES.has(code))
    ) {
      return null;
    }
    if (!succeeded(result) || !isRecord(result.body) || !isRecord(result.body.result)) {
      throw apiFailure('read the Preview settings', target.workerName, result.status);
    }
    const baseConfig = result.body.result.previews_base_config;
    return isRecord(baseConfig) && isRecord(baseConfig.env) ? baseConfig.env : {};
  };
  const patchBaseConfigEnv = async (
    target: CloudflarePreviewWorkerTarget,
    env: Record<string, unknown>,
  ): Promise<void> => {
    const result = await request(target, `/${encodeURIComponent(target.workerName)}`, {
      method: 'PATCH',
      contentType: 'application/merge-patch+json',
      body: { previews_base_config: { env } },
    });
    if (!succeeded(result)) {
      throw apiFailure('update the Preview base config', target.workerName, result.status);
    }
  };
  return {
    async readWorker(target) {
      const env = await readBaseConfigEnv(target);
      return env ? { baseConfigNames: new Set(Object.keys(env)) } : null;
    },
    async listBaseConfigSecrets(target) {
      const env = await readBaseConfigEnv(target);
      if (!env) {
        return null;
      }
      return Object.entries(env)
        .filter(([, binding]) => isRecord(binding) && binding.type === 'secret_text')
        .map(([name]) => name)
        .sort();
    },
    async putBaseConfigSecrets(target, secrets) {
      await patchBaseConfigEnv(
        target,
        Object.fromEntries(
          Object.entries(secrets).map(([name, text]) => [name, { type: 'secret_text', text }]),
        ),
      );
    },
    async deleteBaseConfigSecret(target, name) {
      await patchBaseConfigEnv(target, { [name]: null });
    },
    async readPreviewSecrets(target, previewName) {
      const result = await request(target, latestDeploymentPath(target, previewName), {
        method: 'GET',
      });
      if (previewDeploymentMissing(result)) {
        return null;
      }
      if (!succeeded(result) || !isRecord(result.body) || !isRecord(result.body.result)) {
        throw apiFailure(`read the Preview "${previewName}"`, target.workerName, result.status);
      }
      const env = isRecord(result.body.result.env) ? result.body.result.env : {};
      return new Set(
        Object.entries(env)
          .filter(([, binding]) => isRecord(binding) && binding.type === 'secret_text')
          .map(([name]) => name),
      );
    },
    async patchPreviewSecrets(target, previewName, secrets) {
      const result = await request(target, latestDeploymentPath(target, previewName), {
        method: 'PATCH',
        contentType: 'application/merge-patch+json',
        body: {
          env: Object.fromEntries(
            Object.entries(secrets).map(([name, text]) => [
              name,
              text === null ? null : { type: 'secret_text', text },
            ]),
          ),
        },
      });
      if (previewDeploymentMissing(result)) {
        return false;
      }
      if (!succeeded(result)) {
        throw apiFailure(`update the Preview "${previewName}"`, target.workerName, result.status);
      }
      return true;
    },
  };
}

/**
 * Make the Worker ready for a Preview: generate the secrets Void owns,
 * and fail when a required secret is missing. A new Preview copies its secrets from the Preview
 * base config; an existing one keeps those of its latest deployment.
 */
export async function prepareCloudflarePreviewWorker(input: {
  api: CloudflarePreviewWorkerApi;
  target: CloudflarePreviewWorkerTarget;
  previewName: string;
  authEnabled: boolean;
  envContext: SelfHostEnvContext;
  info: (message: string) => void;
}): Promise<void> {
  const { api, target, previewName, authEnabled, envContext, info } = input;
  const worker = await api.readWorker(target);
  if (!worker) {
    throw new Error(
      `deploy: Worker "${target.workerName}" was not found in Cloudflare account ${target.accountId}. Deploy production first: void deploy --platform cloudflare`,
    );
  }
  const previewSecrets = await api.readPreviewSecrets(target, previewName);
  if (authEnabled && !worker.baseConfigNames.has(BETTER_AUTH_SECRET_NAME)) {
    await api.putBaseConfigSecrets(target, {
      [BETTER_AUTH_SECRET_NAME]: randomBytes(32).toString('hex'),
    });
    info(`Generated ${BETTER_AUTH_SECRET_NAME} for Previews.`);
  }
  if (
    authEnabled &&
    previewSecrets &&
    !previewSecrets.has(BETTER_AUTH_SECRET_NAME) &&
    (await api.patchPreviewSecrets(target, previewName, {
      [BETTER_AUTH_SECRET_NAME]: randomBytes(32).toString('hex'),
    }))
  ) {
    info(`Generated ${BETTER_AUTH_SECRET_NAME} for the Preview "${previewName}".`);
  }
  if (!envContext.hasSchema) {
    return;
  }
  const available = previewSecrets ?? worker.baseConfigNames;
  const missing = envContext.absentRequired.filter((name) => !available.has(name)).sort();
  const invalid = [...envContext.invalidKeys].sort();
  if (missing.length === 0 && invalid.length === 0) {
    return;
  }
  const lines: Array<string> = [];
  if (missing.length > 0) {
    lines.push(
      previewSecrets
        ? `deploy: these required secrets are not set for the Preview "${previewName}":`
        : 'deploy: these required secrets are not set for Previews:',
      ...missing.map((name) => `  • ${name}`),
      'Set each one for Previews, then rerun:',
      ...missing.map(
        (name) =>
          `  void secret put ${name} --preview${previewSecrets ? ` --name ${quoteShellArgument(previewName)}` : ''}`,
      ),
    );
  }
  if (invalid.length > 0) {
    lines.push(
      ...(lines.length > 0 ? [''] : []),
      'deploy: these env vars failed schema validation:',
      ...invalid.map((name) => `  • ${name}`),
    );
  }
  throw new SelfHostEnvValidationError(lines.join('\n'));
}
