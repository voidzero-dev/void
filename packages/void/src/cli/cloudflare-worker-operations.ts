/**
 * Run the Worker version, deployment, Preview and trigger operations against the Cloudflare
 * REST API: the half of Void's activation protocol that `cf` used to run.
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { convertToWranglerConfig } from '@cloudflare/config';
import { cloudflareVersionMessageReference } from '@void/deploy-cloudflare';
import type {
  CloudflareCommandResult,
  CloudflareOperation,
  CloudflarePreviewUploadResult,
  CloudflareUploadResult,
} from '@void/deploy-cloudflare';
import {
  CloudflareApiError,
  apiPath,
  cloudflareModuleContentType,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareApiRequestInit } from '@void/deploy-cloudflare/api';
import { parse as parseJsonc } from 'jsonc-parser';
import { dirname, join, resolve } from 'pathslash';
import { prepareCfBuildOutput } from './cf-build-output.ts';
import type { CfBuildOutput } from './cf-build-output.ts';
import { withCloudflareVersionMessage } from './cf-version-message.ts';
import { deployCloudflareWorkerTriggers } from './cloudflare-worker-triggers.ts';
import type { WranglerTriggerConfig } from './cloudflare-worker-triggers.ts';
import {
  CloudflareWorkerExistsError,
  readCloudflareBuildOutputWorker,
  uploadBuildOutputAssets,
  uploadCloudflareWorkerVersion,
} from './cloudflare-worker-upload.ts';
import type { CloudflareContainerImages } from './cloudflare-worker-upload.ts';
import { pushContainerImage } from './container-image.ts';

type Json = Record<string, unknown>;

/** One deployment, as `/workers/scripts/{worker}/deployments` lists it. */
type CloudflareDeploymentReply = Json & {
  versions: Array<{ version_id: string; percentage: number }>;
};
/** A version as the Workers API lists it. */
type ListedVersion = Json & { id: string; number: number };
type CloudflarePreviewReply = { id: string; name: string; urls?: Array<string> };
type CloudflarePreviewDeploymentReply = {
  id: string;
  urls?: Array<string>;
  env?: Record<string, { type: string }>;
};

/** The operations this module runs. */
export type CloudflareWorkerOperation = Extract<
  CloudflareOperation,
  {
    type:
      | 'versions.upload'
      | 'worker.deploy'
      | 'previews.deploy'
      | 'triggers.deploy'
      | 'deployments.status'
      | 'deployments.list'
      | 'versions.list'
      | 'versions.view'
      | 'versions.deploy';
  }
>;

const WORKER_OPERATIONS: ReadonlySet<CloudflareOperation['type']> = new Set<
  CloudflareWorkerOperation['type']
>([
  'versions.upload',
  'worker.deploy',
  'previews.deploy',
  'triggers.deploy',
  'deployments.status',
  'deployments.list',
  'versions.list',
  'versions.view',
  'versions.deploy',
]);

export function isCloudflareWorkerOperation(
  operation: CloudflareOperation,
): operation is CloudflareWorkerOperation {
  return WORKER_OPERATIONS.has(operation.type);
}

/** Where a Worker operation runs. */
export type CloudflareWorkerOperationContext = Readonly<{
  api: CloudflareApi;
  accountId: string;
  /** Resolves a relative `configPath`. */
  root: string;
  /**
   * The deploy's prepared Build Output. Uploads and Previews send it; without it, an upload
   * stages the prebuilt Worker its `configPath` names (`main` with `no_bundle`).
   */
  buildOutput?: CfBuildOutput;
  /** Pushes local Container images to the registry. Defaults to `docker push`. */
  containerImages?: CloudflareContainerImages;
  /** Stops every request, such as at the operation's deadline. */
  signal?: AbortSignal;
}>;

/** Cloudflare's codes for a missing R2 bucket and a missing Worker or deployment. */
const NOT_FOUND_CODES: ReadonlySet<number> = new Set([10_006, 10_007, 10_090]);
/** Cloudflare's codes for a missing Preview, or a Preview without a deployment. */
const PREVIEW_MISSING_CODES: ReadonlySet<number> = new Set([10_025, 10_222]);
const VERSION_ID = /^[0-9a-f-]{36}$/i;
const VERSION_PAGE_SIZE = 10;

function failed(
  stderr: string,
  extra: Partial<CloudflareCommandResult> = {},
): CloudflareCommandResult {
  return {
    status: 1,
    stdout: '',
    stderr,
    errors: [
      { ...(extra.errorCode === undefined ? {} : { code: extra.errorCode }), message: stderr },
    ],
    ...extra,
  };
}

function succeeded(data: unknown): CloudflareCommandResult {
  return { status: 0, stdout: '', stderr: '', data };
}

/**
 * A refused request as `cf` reported it: each of Cloudflare's reasons with its code, then the
 * request and its HTTP status, the first code, and not-found for a missing Worker or
 * deployment. Shared with the operation executor.
 */
export function cloudflareApiFailure(error: CloudflareApiError): CloudflareCommandResult {
  const reasons =
    error.messages.length === 0
      ? error.message
      : error.messages
          .map(({ code, message }) => (code ? `${message} [code: ${code}]` : message))
          .join('\n');
  const stderr = error.request ? `${reasons}\n${error.request} -> HTTP ${error.status}` : reasons;
  const errorCode = error.code;
  return failed(stderr, {
    errors: [{ ...(errorCode === undefined ? {} : { code: errorCode }), message: reasons }],
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(errorCode !== undefined && NOT_FOUND_CODES.has(errorCode)
      ? { failure: 'not-found' as const }
      : {}),
  });
}

function operationFailure(error: unknown): CloudflareCommandResult {
  if (error instanceof CloudflareApiError) {
    return cloudflareApiFailure(error);
  }
  if (error instanceof CloudflareWorkerExistsError) {
    return failed(error.message, { failure: 'worker-exists' });
  }
  return failed(error instanceof Error ? error.message : String(error));
}

/**
 * The registry `wrangler containers push` uses: `CLOUDFLARE_CONTAINER_REGISTRY`, else the one
 * beside the pinned API (FedRAMP's, staging's), else `registry.cloudflare.com`.
 */
export function cloudflareContainerRegistry(
  apiBaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.CLOUDFLARE_CONTAINER_REGISTRY) {
    return env.CLOUDFLARE_CONTAINER_REGISTRY;
  }
  const host = URL.canParse(apiBaseUrl) ? new URL(apiBaseUrl).hostname : '';
  const pinned = /^api(\.fed)?(\.staging)?\.cloudflare\.com$/.exec(host);
  return `${pinned?.[2] ? 'staging.' : ''}registry${pinned?.[1] ?? ''}.cloudflare.com`;
}

/** The client with `signal` on every request, alongside any signal the request has. */
function withSignal(api: CloudflareApi, signal: AbortSignal | undefined): CloudflareApi {
  if (!signal) {
    return api;
  }
  const combined = (own: AbortSignal | undefined) =>
    own ? AbortSignal.any([own, signal]) : signal;
  return {
    baseUrl: api.baseUrl,
    request: (method, path, init) =>
      api.request(method, path, { ...init, signal: combined(init?.signal) }),
    requestEnvelope: (method, path, init) =>
      api.requestEnvelope(method, path, { ...init, signal: combined(init?.signal) }),
    requestResponse: (method, path, init) =>
      api.requestResponse(method, path, { ...init, signal: combined(init?.signal) }),
    paginate: (path, init) => api.paginate(path, { ...init, signal: combined(init?.signal) }),
  };
}

/** One operation's target: its config, Worker and client. */
class WorkerOperationScope {
  readonly api: CloudflareApi;
  readonly accountId: string;
  readonly workerName: string;
  readonly configPath: string | undefined;
  /** Stops work outside the client too, such as a `docker push`. */
  readonly signal: AbortSignal | undefined;

  constructor(context: CloudflareWorkerOperationContext, operation: CloudflareWorkerOperation) {
    this.api = withSignal(context.api, context.signal);
    this.signal = context.signal;
    this.accountId = context.accountId;
    this.configPath = operation.configPath && resolve(context.root, operation.configPath);
    const name = operation.workerName ?? this.config().name;
    if (!name) {
      throw new Error('Cloudflare Worker name is missing from the generated config.');
    }
    this.workerName = name;
  }

  /** The Wrangler config Void generated for this operation. */
  config(): WranglerTriggerConfig {
    if (!this.configPath) {
      throw new Error('Cloudflare config path is required for this operation.');
    }
    // The parse boundary: Void wrote this file, in Wrangler's config format.
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- typed once, at the parse.
    const config: WranglerTriggerConfig = parseJsonc(readFileSync(this.configPath, 'utf8'));
    return config;
  }

  scriptPath(): string {
    return apiPath`/accounts/${this.accountId}/workers/scripts/${this.workerName}`;
  }

  workerPath(): string {
    return apiPath`/accounts/${this.accountId}/workers/workers/${this.workerName}`;
  }

  get<T>(path: string, init?: CloudflareApiRequestInit): Promise<T> {
    return this.api.request<T>('GET', path, init);
  }
}

async function readDeployments(
  scope: WorkerOperationScope,
): Promise<Array<CloudflareDeploymentReply>> {
  const result = await scope.get<{ deployments: Array<CloudflareDeploymentReply> }>(
    `${scope.scriptPath()}/deployments`,
  );
  return result.deployments;
}

/**
 * The latest deployment. A Worker without one fails as a missing Worker (10007), as Void's
 * metadata reader reports it, so a Worker created but never deployed bootstraps like a new one.
 */
async function deploymentStatus(scope: WorkerOperationScope): Promise<CloudflareCommandResult> {
  const [latest] = await readDeployments(scope);
  if (latest === undefined) {
    return failed(`The Worker ${scope.workerName} has no deployments.`, {
      errorCode: 10_007,
      failure: 'not-found',
    });
  }
  return succeeded(latest);
}

/**
 * The ten most recent versions, oldest first. Cloudflare's list order is undocumented, so read
 * past the first page when it is full and fail if versions arrive out of order meanwhile.
 */
function versionHistoryChanged(): CloudflareCommandResult {
  return failed('The Cloudflare Worker version history changed during inspection.', {
    failure: 'version-history-changed',
  });
}

async function versionList(scope: WorkerOperationScope): Promise<CloudflareCommandResult> {
  const readPage = async (page: number): Promise<Array<ListedVersion> | null> => {
    const versions = await scope.get<Array<ListedVersion>>(`${scope.workerPath()}/versions`, {
      query: { page, per_page: VERSION_PAGE_SIZE },
    });
    // A longer page, or a number listed twice, means the list changed while it was read.
    return versions.length <= VERSION_PAGE_SIZE &&
      new Set(versions.map((item) => item.number)).size === versions.length
      ? versions
      : null;
  };
  const first = await readPage(1);
  if (!first) {
    return failed('The Cloudflare Worker version list was not readable.');
  }
  const versions = [...first];
  if (first.length === VERSION_PAGE_SIZE) {
    const second = await readPage(2);
    if (!second) {
      return failed('The Cloudflare Worker version history was not readable.');
    }
    const firstNumbers = first.map((item) => item.number);
    const secondNumbers = second.map((item) => item.number);
    if (second.length > 0 && Math.min(...secondNumbers) > Math.max(...firstNumbers)) {
      // Oldest first: read on to the newest page.
      versions.push(...second);
      let last = Math.max(...secondNumbers);
      let pageLength = second.length;
      for (let page = 3; pageLength === VERSION_PAGE_SIZE; page++) {
        if (page > 1000) {
          return failed('The Cloudflare Worker version history is too large to verify.');
        }
        const next = await readPage(page);
        if (!next) {
          return failed('The Cloudflare Worker version history was not readable.');
        }
        if (next.length === 0) {
          break;
        }
        const numbers = next.map((item) => item.number);
        if (Math.min(...numbers) <= last) {
          return versionHistoryChanged();
        }
        versions.push(...next);
        last = Math.max(...numbers);
        pageLength = next.length;
      }
    } else if (second.length > 0 && Math.max(...secondNumbers) >= Math.min(...firstNumbers)) {
      return versionHistoryChanged();
    }
  }
  return succeeded(versions.sort((a, b) => a.number - b.number).slice(-10));
}

/**
 * The version as the Workers API returns it, with `resources` (bindings, script, runtime) from
 * the scripts API, and its modules when `includeSource` is set.
 */
async function versionView(
  scope: WorkerOperationScope,
  operation: Extract<CloudflareWorkerOperation, { type: 'versions.view' }>,
): Promise<CloudflareCommandResult> {
  const { versionId } = operation;
  const [version, scripts] = await Promise.all([
    scope.get<Json & { id: string; bindings?: Array<unknown> }>(
      `${scope.workerPath()}${apiPath`/versions/${versionId}`}`,
      operation.includeSource ? { query: { include: 'modules' }, deadlineMs: 120_000 } : undefined,
    ),
    scope.get<{ resources: Json }>(`${scope.scriptPath()}${apiPath`/versions/${versionId}`}`),
  ]);
  if (version.id !== versionId) {
    return failed('The Cloudflare Worker version was not readable.');
  }
  // Cloudflare omits `bindings` for a version that has none.
  return succeeded({ ...version, bindings: version.bindings ?? [], resources: scripts.resources });
}

async function deployVersions(
  scope: WorkerOperationScope,
  operation: Extract<CloudflareWorkerOperation, { type: 'versions.deploy' }>,
  buildOutput: CfBuildOutput | undefined,
): Promise<CloudflareCommandResult> {
  const versions = operation.versions.map(({ versionId, percentage }) => ({
    version_id: versionId,
    percentage,
  }));
  if (
    !versions.every(
      (version) => VERSION_ID.test(version.version_id) && Number.isFinite(version.percentage),
    )
  ) {
    return failed('The Cloudflare deployment versions were invalid.');
  }
  if (
    versions.length === 0 ||
    new Set(versions.map((item) => item.version_id)).size !== versions.length ||
    versions.some((item) => item.percentage < 0 || item.percentage > 100) ||
    Math.abs(versions.reduce((sum, item) => sum + item.percentage, 0) - 100) > 0.001
  ) {
    return failed('The Cloudflare deployment percentages were invalid.');
  }
  const strategy = buildOutput?.codeUpdateStrategy;
  const deployment = await scope.api.request<CloudflareDeploymentReply>(
    'POST',
    `${scope.scriptPath()}/deployments`,
    {
      ...(operation.bypassDeploymentChecks ? { query: { force: true } } : {}),
      json: {
        strategy: 'percentage',
        versions,
        ...(strategy ? { code_update_strategy: strategy } : {}),
        ...(operation.message
          ? {
              annotations: {
                'workers/message':
                  cloudflareVersionMessageReference(operation.message) ?? operation.message,
              },
            }
          : {}),
      },
    },
  );
  return succeeded(deployment);
}

/**
 * Stage the prebuilt Worker a config names as a Build Output: its `main` module, copied as
 * `index.js`, with the config beside it.
 */
async function withConfigBuildOutput<T>(
  scope: WorkerOperationScope,
  action: (output: CfBuildOutput) => Promise<T>,
): Promise<T> {
  const raw = scope.config();
  if (!raw.main || raw.no_bundle !== true || !scope.configPath) {
    throw new Error('Cloudflare Worker upload requires a prebuilt platform Worker.');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'void-cf-upload-'));
  try {
    copyFileSync(resolve(dirname(scope.configPath), raw.main), join(scratch, 'index.js'));
    writeFileSync(
      join(scratch, 'wrangler.json'),
      JSON.stringify({
        ...raw,
        main: 'index.js',
        compatibility_date: raw.compatibility_date ?? '2025-01-01',
      }),
      { mode: 0o600 },
    );
    const output = await prepareCfBuildOutput(scratch, scope.accountId);
    if (!output) {
      throw new Error('Could not prepare the Cloudflare Worker build output.');
    }
    try {
      return await action(output);
    } finally {
      await output.dispose();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Upload a version, or with `worker.deploy` create the Worker if needed and deploy the version
 * to all traffic. The upload makes no Workflow schedule PUTs; `triggers.deploy` installs every
 * schedule afterwards.
 */
async function uploadVersion(
  scope: WorkerOperationScope,
  operation: Extract<CloudflareWorkerOperation, { type: 'versions.upload' | 'worker.deploy' }>,
  context: CloudflareWorkerOperationContext,
): Promise<CloudflareCommandResult> {
  const deploy = operation.type === 'worker.deploy';
  const upload = async (output: CfBuildOutput) => {
    await output.verifySettings?.();
    // A message too long for an annotation travels as a module the annotation references.
    return withCloudflareVersionMessage(
      output.directory,
      { message: operation.message },
      (directory, message) =>
        uploadCloudflareWorkerVersion({
          api: scope.api,
          accountId: scope.accountId,
          output: { ...output, directory },
          workerName: scope.workerName,
          ...(message ? { message } : {}),
          ...(operation.secretsFilePath ? { secretsFilePath: operation.secretsFilePath } : {}),
          deploy,
          ...(operation.type === 'worker.deploy' && operation.createOnly
            ? { createOnly: true }
            : {}),
          containerImages: context.containerImages ?? {
            registry: cloudflareContainerRegistry(scope.api.baseUrl),
            push: pushContainerImage,
          },
          ...(scope.signal ? { signal: scope.signal } : {}),
        }),
    );
  };
  const { buildOutput } = context;
  if (
    buildOutput &&
    operation.assetsDirectory !== undefined &&
    operation.assetsDirectory !== buildOutput.assetsDirectory
  ) {
    return failed(
      deploy
        ? 'The Cloudflare bootstrap target changed.'
        : 'The Cloudflare version upload target changed.',
    );
  }
  const version = buildOutput
    ? await upload(buildOutput)
    : await withConfigBuildOutput(scope, upload);
  // The version Preview URL is the one named for the version: `https://<id prefix>-<worker>.…`.
  const previewUrl = version.urls.find((url) =>
    url.startsWith(`https://${version.id.slice(0, 8)}-`),
  );
  const data: CloudflareUploadResult = {
    versionId: version.id,
    ...(previewUrl ? { previewUrl } : {}),
  };
  return succeeded(data);
}

function firstUrl(urls: ReadonlyArray<string> | undefined): string | undefined {
  const url = urls?.[0];
  return url?.endsWith('/') ? url.slice(0, -1) : url;
}

/**
 * Create or update a named Preview and deploy the Build Output to it, as `cf previews deploy`
 * did. The Worker must exist: a Preview of a Worker without production is refused upstream.
 */
async function deployPreview(
  scope: WorkerOperationScope,
  operation: Extract<CloudflareWorkerOperation, { type: 'previews.deploy' }>,
  output: CfBuildOutput | undefined,
): Promise<CloudflareCommandResult> {
  if (!output) {
    throw new Error('Cloudflare Preview deployment requires a prepared Preview build.');
  }
  const worker = await readCloudflareBuildOutputWorker(output, scope.workerName);
  if (!worker.isPreview) {
    throw new Error('Build Output was not created by a Preview build.');
  }
  if (worker.config.triggers?.length) {
    throw new Error("Preview uploads from Build Output don't support the `triggers` field.");
  }
  if (worker.keepBindings.size > 0) {
    throw new Error("Preview uploads from Build Output don't support unsafe metadata.");
  }
  if (worker.containers.length > 0) {
    throw new Error("Preview uploads from Build Output don't support Containers.");
  }
  const { manifest: _manifest, ...workerConfig } = worker.config;
  const wrangler = convertToWranglerConfig({ worker: workerConfig, containers: [] });
  const settings = {
    ...(wrangler.observability === undefined ? {} : { observability: wrangler.observability }),
    ...(wrangler.logpush === undefined ? {} : { logpush: wrangler.logpush }),
    ...(wrangler.tail_consumers === undefined
      ? {}
      : { tail_consumers: wrangler.tail_consumers.map(({ service }) => ({ name: service })) }),
  };
  const { api, workerName } = scope;
  const previewsPath = `${scope.workerPath()}/previews`;
  const previewPath = `${previewsPath}${apiPath`/${operation.previewName}`}`;
  let preview: CloudflarePreviewReply | undefined;
  try {
    preview = await scope.get<CloudflarePreviewReply>(previewPath);
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || !error.codes.includes(10_025)) {
      throw error;
    }
  }
  let created = false;
  if (!preview) {
    try {
      preview = await api.request<CloudflarePreviewReply>('POST', previewsPath, {
        json: { name: operation.previewName, ...settings },
      });
      created = true;
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || !error.codes.includes(100_338)) {
        throw error;
      }
      preview = await scope.get<CloudflarePreviewReply>(previewPath);
    }
  }
  if (created && settings.tail_consumers !== undefined) {
    preview = await api.request<CloudflarePreviewReply>('PATCH', previewPath, {
      json: { tail_consumers: settings.tail_consumers },
    });
  } else if (!created && Object.keys(settings).length > 0) {
    preview = await api.request<CloudflarePreviewReply>('PATCH', previewPath, { json: settings });
  }
  const deploymentsPath = `${previewsPath}${apiPath`/${preview.id}/deployments`}`;

  const env: Record<string, Json> = {};
  for (const { name, ...binding } of [...worker.bindings, ...worker.unsafeBindings]) {
    env[name] = binding;
  }
  if (!created) {
    // Keep the secrets of the Preview's last deployment, which this upload cannot read.
    try {
      const latest = await scope.get<CloudflarePreviewDeploymentReply>(`${deploymentsPath}/latest`);
      for (const [name, binding] of Object.entries(latest.env ?? {})) {
        if (binding.type === 'secret_text' && !(name in env)) {
          env[name] = { type: 'inherit' };
        }
      }
    } catch (error) {
      if (
        !(error instanceof CloudflareApiError) ||
        (error.status !== 404 && !error.codes.some((code) => PREVIEW_MISSING_CODES.has(code)))
      ) {
        throw error;
      }
    }
  }
  const exports: Json = {};
  for (const [name, entry] of Object.entries(worker.exports ?? {})) {
    if ('container' in entry) {
      const { container: _container, ...rest } = entry;
      exports[name] = rest;
    } else {
      exports[name] = entry;
    }
  }
  const assets = wrangler.assets;
  const { placement } = wrangler;
  const jwt = await uploadBuildOutputAssets(api, scope.accountId, output, workerName);
  const metadata = {
    main_module: worker.mainModule,
    ...(jwt
      ? {
          assets: {
            jwt,
            config: {
              html_handling: assets?.html_handling,
              not_found_handling: assets?.not_found_handling,
              base_path: assets?.base_path,
              run_worker_first: assets?.run_worker_first,
            },
          },
        }
      : {}),
    ...(wrangler.compatibility_date ? { compatibility_date: wrangler.compatibility_date } : {}),
    ...(wrangler.compatibility_flags?.length
      ? { compatibility_flags: wrangler.compatibility_flags }
      : {}),
    ...(Object.keys(exports).length > 0 ? { exports } : {}),
    ...(wrangler.limits === undefined ? {} : { limits: wrangler.limits }),
    ...(wrangler.cache === undefined ? {} : { cache: wrangler.cache }),
    ...(placement === undefined
      ? {}
      : { placement: placement.mode === 'off' ? null : worker.placement }),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
  const form = new FormData();
  form.set('metadata', JSON.stringify(metadata));
  for (const module of worker.modules) {
    form.append(
      'files',
      new File([module.content], module.name, { type: cloudflareModuleContentType(module.type) }),
    );
  }
  const deployment = await api.request<CloudflarePreviewDeploymentReply>('POST', deploymentsPath, {
    form,
    deadlineMs: 120_000,
  });
  const previewUrl = firstUrl(preview.urls);
  const deploymentUrl = firstUrl(deployment.urls);
  const data: CloudflarePreviewUploadResult = {
    previewId: preview.id,
    previewName: preview.name,
    deploymentId: deployment.id,
    ...(previewUrl ? { previewUrl } : {}),
    ...(deploymentUrl ? { deploymentUrl } : {}),
  };
  return succeeded(data);
}

async function deployTriggers(scope: WorkerOperationScope): Promise<CloudflareCommandResult> {
  const config = scope.config();
  if (config.name !== undefined && config.name !== scope.workerName) {
    return failed('The Cloudflare trigger target changed.');
  }
  await deployCloudflareWorkerTriggers(scope.api, scope.accountId, scope.workerName, config);
  return { status: 0, stdout: '', stderr: '' };
}

/** Run one Worker operation against the Cloudflare API. Failures come back as results. */
export async function runCloudflareWorkerOperation(
  context: CloudflareWorkerOperationContext,
  operation: CloudflareWorkerOperation,
): Promise<CloudflareCommandResult> {
  try {
    const scope = new WorkerOperationScope(context, operation);
    switch (operation.type) {
      case 'deployments.status':
        return await deploymentStatus(scope);
      case 'deployments.list':
        return succeeded(await readDeployments(scope));
      case 'versions.list':
        return await versionList(scope);
      case 'versions.view':
        return await versionView(scope, operation);
      case 'versions.deploy':
        return await deployVersions(scope, operation, context.buildOutput);
      case 'versions.upload':
      case 'worker.deploy':
        return await uploadVersion(scope, operation, context);
      case 'previews.deploy':
        return await deployPreview(scope, operation, context.buildOutput);
      case 'triggers.deploy':
        return await deployTriggers(scope);
    }
  } catch (error) {
    return operationFailure(error);
  }
}
