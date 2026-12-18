import { createHash } from 'node:crypto';
import {
  createDeployArtifact,
  createDeployUploadPayload,
  isWorkerManifestWithFlags,
  validateManifestShape,
} from '@void/deploy-core';
import { getContentType } from '@void/edge';
import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import type { NotFoundHandling, RoutingConfig } from '../config.ts';
import { getTokenSource } from './auth.ts';
import { DeployConflictError, WorkerModulesMissingError } from './client.ts';
import type { PlatformClient } from './client.ts';
import type { ManifestOnlyDeployPayload } from './client.ts';
import { resolveDeployConflict } from './deploy-conflict.ts';
import type { ConflictChoice } from './deploy-conflict.ts';
import {
  deployFailureHeadline,
  describeDeployStep,
  formatConnectionLostMessage,
  formatDeployFailureMessage,
  formatStreamDeployError,
} from './deploy-errors.ts';
import { log, DeployEventError } from './deploy-helpers.ts';
import type { DeployProgress } from './deploy-progress.ts';
import { readSecurityPackageClaims } from './deploy-security-packages.ts';
import type { ApplyDeployEventResult, StreamDeployResult } from './deploy-types.ts';
import { uploadAssetsToR2 } from './direct-r2-upload.ts';
import type { DirectR2PutItem } from './direct-r2-upload.ts';
import type { GitDeployMetadata } from './git-metadata.ts';
import { lintRoutingPhases, mergeRoutingRules } from './headers.ts';
import { catchInterrupt } from './interrupt.ts';
import type { CliLogger } from './log-file.ts';
import { formatCount, formatWait, highlightCommands } from './output.ts';
import type { AssetManifestEntry } from './package.ts';
import type {
  DeployEvent,
  DeployManifest,
  DeployWorkerInput,
  DeployWorkerModule,
} from './types.ts';

/**
 * Apply the visible side effects of a streamed deploy event (spinner
 * message or log warning). Returns a discriminated result so the caller
 * advances its own state (deploymentId capture, final return, error
 * throw). Pure function of (event, s) so the switch stays unit-testable.
 */
export function applyDeployEvent(event: DeployEvent, s: SpinnerResult): ApplyDeployEventResult {
  switch (event.event) {
    case 'asset_upload_done':
    case 'prerender_done':
    case 'provisioning_done':
    case 'worker_upload_done':
      return { kind: 'continue' };
    case 'start':
      s.message('Starting the deployment...');
      return { kind: 'start', deploymentId: event.deploymentId };
    case 'heartbeat':
      if (event.status === 'recovering') {
        s.message('Recovering interrupted deployment...');
      }
      return { kind: 'continue' };
    case 'asset_upload':
      // A Worker deploy copies the assets the CLI stored into Cloudflare's asset store; a static
      // deploy serves them from where the CLI stored them. An older platform received new
      // assets in the deploy request instead.
      s.message(
        event.new > 0
          ? `Uploading ${formatCount(event.total, 'asset')} (${event.new} new)...`
          : `Publishing ${formatCount(event.total, 'asset')}...`,
      );
      return { kind: 'continue' };
    case 'provisioning':
      s.message(`Provisioning ${event.bindings.join(', ')}`);
      return { kind: 'continue' };
    case 'worker_readiness':
      s.message('Waiting for the new Worker to answer...');
      return { kind: 'continue' };
    case 'migration_start':
      // `pending` counts every migration bundled with the build; the server
      // only learns which are unapplied while running them.
      s.message(`Checking ${event.pending} bundled migration${event.pending === 1 ? '' : 's'}...`);
      return { kind: 'continue' };
    case 'migration_warning':
    case 'prerender_warning':
      // log.warn persists above the spinner; a spinner message would be
      // overwritten by the next event.
      log.warn(event.message);
      return { kind: 'continue' };
    case 'migration':
      s.message(`Applied migration: ${event.name} (${event.durationMs}ms)`);
      return { kind: 'continue' };
    case 'worker_upload':
      s.message(`Uploading the Worker to Cloudflare (${formatCount(event.modules, 'module')})...`);
      return { kind: 'continue' };
    case 'snapshot_done':
      // The upload starts once the release snapshot is saved.
      s.message('Uploading the Worker to Cloudflare...');
      return { kind: 'continue' };
    case 'snapshot':
      s.message(`Saving a release snapshot of ${formatCount(event.modules, 'module')}...`);
      return { kind: 'continue' };
    case 'queue_setup':
      s.message(`Configuring queue consumers: ${event.queues.join(', ')}`);
      return { kind: 'continue' };
    case 'queue_consumer_conflict':
      // log.warn persists above the spinner so the warning survives the
      // next s.message call — the user needs to see this after deploy
      // completes, not just as a transient spinner frame.
      log.warn(
        `Queue consumer conflict on "${event.queue}": owned by "${event.ownerScript}". ` +
          `Messages for this queue will not be delivered to this deployment ` +
          `until the owning script is removed.`,
      );
      return { kind: 'continue' };
    case 'prerender':
      s.message(
        event.completed === undefined
          ? `Prerendering ${event.pages} pages...`
          : `Prerendering pages (${event.completed}/${event.pages})...`,
      );
      return { kind: 'continue' };
    case 'done':
      if (event.published === false) {
        // Committed-live in the DB but routing KV was not published. The
        // deploy succeeded (do NOT throw / return an error kind) but the
        // project may be unreachable (first deploy) or still serving the
        // previous deploy (later deploy). Degrade the message accordingly.
        s.stop(
          highlightCommands(
            'Deployed, but routing was not published — the project may be unreachable or still serving the previous deploy. Re-run `void deploy` to publish routing.',
          ),
        );
      } else {
        s.clear();
      }
      return { kind: 'done', event };
    case 'error':
      s.error(deployFailureHeadline(event.step));
      return {
        kind: 'error',
        message: event.message,
        step: event.step,
        ...(event.causes && { causes: event.causes }),
      };
  }
  return { kind: 'continue' };
}

/**
 * How long the platform's executor can go without reporting before the CLI
 * says so. Three missed heartbeats: the executor reports every 15 seconds.
 */
const EXECUTOR_QUIET_MS = 45_000;
/**
 * Without `quietMs` (older platforms), how long without a new event before the
 * CLI says progress has stalled. A guess, kept from before `quietMs`.
 */
const LEGACY_STALL_MS = 90_000;
/**
 * How long without any line from the platform API before the CLI says it is
 * not responding. Twice the longest normal gap: the direct deploy stream sends
 * a heartbeat every 15 seconds; the receipt stream and polling, every second.
 */
const API_SILENCE_MS = 30_000;
/** How often to check for that silence. Arbitrary: well under the threshold. */
const API_SILENCE_CHECK_MS = 1000;

/** The executor step behind each event that sets the spinner's message. */
const EVENT_STEPS = new Map([
  ['asset_upload', 'asset_upload'],
  ['provisioning', 'provisioning'],
  ['migration_start', 'migration'],
  ['migration', 'migration'],
  ['worker_upload', 'worker_upload'],
  // The platform saves the release snapshot as part of its Worker upload step.
  ['snapshot', 'worker_upload'],
  ['snapshot_done', 'worker_upload'],
  ['queue_setup', 'queue_setup'],
  ['prerender', 'prerender'],
]);
/** The executor step each event that ends one belongs to. */
const DONE_EVENT_STEPS = new Map([
  ['asset_upload_done', 'asset_upload'],
  ['provisioning_done', 'provisioning'],
  ['worker_upload_done', 'worker_upload'],
  ['prerender_done', 'prerender'],
]);

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** When automatic recovery can start, in local time, or nothing without a lease. */
function recoveryNotice(recoveryAt: string | undefined): string {
  if (!recoveryAt) {
    return '';
  }
  const time = new Date(recoveryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return ` If it stopped, automatic recovery starts at ${time}.`;
}

/**
 * Apply a streamed `DeployEvent` iterator to the spinner / cliLog and
 * resolve with the terminal `done` event (or throw on terminal error /
 * connection loss).
 */
export async function streamDeployEvents(
  projectId: string,
  events: AsyncGenerator<DeployEvent>,
  s: SpinnerResult,
  cliLog?: CliLogger,
): Promise<StreamDeployResult> {
  const startedAt = Date.now();
  let deploymentId: string | null = null;
  let lastProgressAt = startedAt;
  let waitNotice: 'recovering' | 'stalled' | 'quiet' | undefined;
  let interrupted = false;
  /** The executor's step at the last heartbeat, and the step the spinner shows. */
  let heartbeatStep: string | undefined;
  let shownStep: string | undefined;
  /**
   * Steps events have already reported. A heartbeat can name a step the events have moved
   * past, so showing it would put an older activity back on the spinner.
   */
  const reportedSteps = new Set<string>();
  // The platform sends a line at least every 15 seconds, so a long silence
  // means the API is not answering, not that the deploy is slow.
  let lastLineAt = startedAt;
  let apiSilent = false;
  const silenceCheck = setInterval(() => {
    const silentMs = Date.now() - lastLineAt;
    if (!apiSilent && silentMs >= API_SILENCE_MS) {
      apiSilent = true;
      log.warn(
        `No response from the platform API for ${formatWait(silentMs)}. Still trying; the deploy goes on without the CLI.`,
      );
      cliLog?.warn('deploy_api_silent', { deploymentId, silentMs });
    }
  }, API_SILENCE_CHECK_MS);
  silenceCheck.unref();
  cliLog?.info('stream_start', { projectId });
  const onSigint = () => {
    interrupted = true;
    s.stop('Deploy interrupted');
    if (deploymentId) {
      log.info(`Deployment: ${deploymentId}`);
    } else {
      log.info('Deployment id was not received before the interrupt.');
    }
    cliLog?.warn('stream_interrupted', { deploymentId });
    // The JSONL logger writes each record synchronously, so the warning above
    // is already on disk; close() only releases the file. Nothing to await
    // before `process.exit(130)`.
    cliLog?.close().catch(() => {});
    process.exit(130);
  };

  using interrupt = catchInterrupt();
  interrupt.signal.addEventListener('abort', onSigint);

  try {
    for await (const event of events) {
      lastLineAt = Date.now();
      if (apiSilent) {
        apiSilent = false;
        log.info('The platform API is responding again.');
        cliLog?.info('deploy_api_responding', { deploymentId });
      }
      if (event.event === 'heartbeat') {
        const id = deploymentId ?? event.deploymentId ?? '';
        const activity = describeDeployStep(event.step) ?? event.step.replaceAll('_', ' ');
        const fields = {
          deploymentId,
          step: event.step,
          status: event.status,
          recoveryAt: event.recoveryAt,
          quietMs: event.quietMs,
        };
        if (event.status === 'queued' && shownStep === undefined) {
          s.message('Waiting for the platform to start the deploy...');
          shownStep = 'queued';
        }
        if (event.status === 'recovering') {
          if (waitNotice !== 'recovering') {
            log.info(`Deployment ${id} is recovering; waiting for its result.`);
            cliLog?.info('deploy_recovering', fields);
            waitNotice = 'recovering';
          }
        } else if (event.quietMs !== undefined) {
          // The platform says how long the executor has been silent, so a long
          // step with a live executor is not mistaken for a stall.
          if (event.quietMs >= EXECUTOR_QUIET_MS) {
            if (waitNotice !== 'quiet') {
              log.warn(
                `Deployment ${id} has not heard from the platform's executor for ${formatWait(event.quietMs)} (last step: ${activity}).` +
                  recoveryNotice(event.recoveryAt) +
                  highlightCommands(' Inspect with `void project status`.'),
              );
              cliLog?.warn('deploy_executor_quiet', fields);
              waitNotice = 'quiet';
            }
          } else {
            if (waitNotice === 'quiet') {
              log.info(`Deployment ${id} is reporting again (${activity}).`);
              cliLog?.info('deploy_executor_reporting', fields);
            }
            waitNotice = undefined;
            // A step without an event that sets the spinner, such as clearing
            // the page cache, shows up only here. Showing it once per change
            // keeps an event's more detailed message until the step moves on.
            const known = describeDeployStep(event.step);
            if (
              known &&
              event.step !== heartbeatStep &&
              event.step !== shownStep &&
              !reportedSteps.has(event.step)
            ) {
              s.message(`${capitalize(known)}...`);
              shownStep = event.step;
            }
          }
          heartbeatStep = event.step;
        } else if (Date.now() - lastProgressAt >= LEGACY_STALL_MS && waitNotice === undefined) {
          log.warn(
            `Deployment ${id} has not reported new progress for ${formatWait(LEGACY_STALL_MS)} (last reported progress: ${activity}).` +
              recoveryNotice(event.recoveryAt) +
              highlightCommands(' Inspect with `void project status`.'),
          );
          cliLog?.warn('deploy_progress_stalled', fields);
          waitNotice = 'stalled';
        }
      } else {
        lastProgressAt = Date.now();
        shownStep = EVENT_STEPS.get(event.event) ?? shownStep;
        const reported = EVENT_STEPS.get(event.event) ?? DONE_EVENT_STEPS.get(event.event);
        if (reported) {
          reportedSteps.add(reported);
        }
        if (waitNotice !== 'recovering') {
          waitNotice = undefined;
        }
      }
      const result = applyDeployEvent(event, s);
      if (result.kind === 'start') {
        deploymentId = result.deploymentId;
        cliLog?.info('stream_deployment_id', { deploymentId });
      } else if (result.kind === 'done') {
        const degraded = result.event.published === false;
        // Degraded = committed-live but routing KV not published. Still a
        // `done` outcome (not an error), but logged distinctly so the
        // degraded result is greppable in the JSONL trace.
        cliLog?.info(degraded ? 'deploy_degraded' : 'deploy_success', {
          deploymentId,
          url: result.event.url,
          assets: result.event.assets,
          workers: result.event.workers,
          durationMs: Date.now() - startedAt,
          degraded,
        });
        return result.event;
      } else if (result.kind === 'error') {
        cliLog?.error('deploy_server_error', undefined, {
          deploymentId,
          step: result.step,
          message: result.message,
          causes: result.causes,
        });
        throw new DeployEventError(
          formatDeployFailureMessage(
            result.message,
            deploymentId,
            cliLog?.path ?? null,
            result.causes,
          ),
        );
      }
    }
  } catch (err) {
    // The caller decides what to do about a deploy that is in the way.
    if (
      err instanceof DeployEventError ||
      err instanceof DeployConflictError ||
      err instanceof WorkerModulesMissingError ||
      interrupted
    ) {
      throw err;
    }
    cliLog?.error('stream_deploy_caught', err, { deploymentId });
    s.error('Deploy failed');
    throw formatStreamDeployError(err, deploymentId, cliLog?.path ?? null);
  } finally {
    clearInterval(silenceCheck);
  }

  cliLog?.warn('stream_no_terminal_event', { deploymentId });
  s.error('Lost connection to the platform');
  throw new Error(formatConnectionLostMessage(deploymentId, cliLog?.path ?? null));
}

/**
 * Upload one batch to R2 under `message`, counting its bytes in the deploy's
 * estimate. `release` drops each buffer once R2 acknowledges it.
 */
function uploadBatch(
  items: Array<DirectR2PutItem>,
  {
    s,
    message,
    cliLog,
    progress,
  }: {
    s: SpinnerResult;
    message: string;
    cliLog: CliLogger | undefined;
    progress: DeployProgress | undefined;
  },
  release: (item: DirectR2PutItem) => void,
): Promise<void> {
  // Sizes are read now: each body is cleared before `onAfterPut` runs.
  const sizes = new Map(items.map((item) => [item.path, item.body?.length ?? 0]));
  // Before the message, so it never shows the previous batch's bytes.
  let total = 0;
  for (const size of sizes.values()) {
    total += size;
  }
  progress?.startUploadBatch(total);
  s.message(message);
  return uploadAssetsToR2(items, cliLog, undefined, (item) => {
    release(item);
    progress?.uploaded(sizes.get(item.path) ?? 0);
  });
}

type UploadContext = {
  s: SpinnerResult;
  cliLog: CliLogger | undefined;
  progress: DeployProgress | undefined;
};

/**
 * Upload Worker modules straight to R2 and return the `workerInput` that
 * finalization names them by. The platform checks the Worker against
 * Cloudflare's size limit when it issues the URLs, so a Worker that is too
 * large fails before any bytes are sent.
 *
 * When the platform keeps a Worker module store, only the modules it does not
 * hold are uploaded, and every buffer stays in `workerFiles` until the deploy
 * is admitted: admission can report a stored module as missing. Otherwise
 * each buffer leaves `workerFiles` once R2 acknowledges its PUT.
 */
async function uploadWorkerModules(
  client: PlatformClient,
  projectId: string,
  workerFiles: Map<string, Buffer>,
  originalSources: OriginalSourcesUpload | undefined,
  { s, cliLog, progress }: UploadContext,
): Promise<DeployWorkerInput> {
  const modules = Array.from(workerFiles, ([name, body]) => ({
    name,
    size: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
  }));
  // The deploy already checked that the platform keeps original sources, which only a module
  // store platform does. So they go to the store even when discovery failed or left the store
  // out: the per-module upload has nowhere to put them.
  const store = originalSources !== undefined || (await client.supportsWorkerModuleStore());

  s.message(`Requesting upload URLs for ${formatCount(modules.length, 'worker module')}...`);
  cliLog?.info('worker_presign_request_start', {
    moduleCount: modules.length,
    totalBytes: modules.reduce((total, module) => total + module.size, 0),
    store,
  });
  if (store) {
    const id = await uploadToWorkerModuleStore(
      client,
      projectId,
      workerFiles,
      modules,
      originalSources,
      { s, cliLog, progress },
    );
    return {
      id,
      modules,
      store: true,
      ...(originalSources && {
        originalSources: { size: originalSources.size, sha256: originalSources.sha256 },
      }),
    };
  }
  const presignStartedAt = Date.now();
  const { id, urls } = await client.requestWorkerUploadUrls(projectId, modules);
  cliLog?.info('worker_presign_request_end', {
    uploadId: id,
    durationMs: Date.now() - presignStartedAt,
  });

  const items: Array<DirectR2PutItem> = modules.map((module, index) => ({
    path: module.name,
    hash: module.sha256,
    body: workerFiles.get(module.name),
    url: urls[index].url,
    headers: urls[index].headers,
  }));
  const message = `Uploading ${formatCount(items.length, 'worker module')} to R2...`;
  await uploadBatch(items, { s, message, cliLog, progress }, (item) => {
    workerFiles.delete(item.path);
  });
  return { id, modules };
}

/**
 * Upload the `modules` the project's Worker module store does not hold and
 * return the upload `id`. The platform presigns one PUT per missing SHA-256,
 * so modules that share bytes are uploaded once. A PUT answered 412 found the
 * module already stored. Buffers stay in `workerFiles`.
 */
async function uploadToWorkerModuleStore(
  client: PlatformClient,
  projectId: string,
  workerFiles: Map<string, Buffer>,
  modules: ReadonlyArray<DeployWorkerModule>,
  originalSources: OriginalSourcesUpload | undefined,
  { s, cliLog, progress }: UploadContext,
): Promise<string> {
  const storeModules = modules.map((module) => ({
    ...module,
    md5: createHash('md5').update(workerBuffer(workerFiles, module.name)).digest('hex'),
  }));
  const presignStartedAt = Date.now();
  const { id, uploads } = await client.requestWorkerStoreUploadUrls(
    projectId,
    storeModules,
    originalSources && {
      size: originalSources.size,
      sha256: originalSources.sha256,
      md5: createHash('md5').update(originalSources.body).digest('hex'),
    },
  );
  const hashes = Object.keys(uploads);
  cliLog?.info('worker_presign_request_end', {
    uploadId: id,
    durationMs: Date.now() - presignStartedAt,
    uploadCount: hashes.length,
  });
  if (hashes.length === 0) {
    s.message(`${formatCount(modules.length, 'worker module')} already stored`);
    cliLog?.info('worker_upload_skipped', { reason: 'all_stored', moduleCount: modules.length });
    return id;
  }

  // The first module with each hash supplies its bytes.
  const names = new Map<string, string>();
  for (const module of modules) {
    if (!names.has(module.sha256)) {
      names.set(module.sha256, module.name);
    }
  }
  const items: Array<DirectR2PutItem> = hashes.map((sha256) => {
    const name = names.get(sha256);
    const scan = name === undefined && sha256 === originalSources?.sha256;
    return {
      path: scan ? ORIGINAL_SOURCES_PATH : (name ?? ''),
      hash: sha256,
      body: scan ? originalSources.body : workerBuffer(workerFiles, name ?? ''),
      url: uploads[sha256].url,
      headers: uploads[sha256].headers,
      existingIsUploaded: true,
    };
  });
  const message = `Uploading ${items.length} of ${formatCount(modules.length, 'worker module')} to R2...`;
  await uploadBatch(items, { s, message, cliLog, progress }, () => {});
  return id;
}

/** The deployment's original sources, uploaded beside the Worker modules. */
type OriginalSourcesUpload = Readonly<{ body: Buffer; size: number; sha256: string }>;

const ORIGINAL_SOURCES_PATH = 'original sources';

function workerBuffer(workerFiles: Map<string, Buffer>, name: string): Buffer {
  const body = workerFiles.get(name);
  if (!body) {
    throw new Error(`internal: Worker module ${name} is missing from the buffer cache`);
  }
  return body;
}

/** Yield `events`, calling `admitted` once the platform has accepted the deploy. */
async function* afterAdmission(
  events: AsyncGenerator<DeployEvent>,
  admitted: () => void,
): AsyncGenerator<DeployEvent> {
  let first = true;
  for await (const event of events) {
    if (first) {
      first = false;
      admitted();
    }
    yield event;
  }
}

/**
 * Direct-to-R2 deploy orchestration. Issues presigned PUT URLs for each
 * needed asset, uploads bytes directly to R2, then calls the manifest-only
 * deploy endpoint to finalize. Worker modules go to R2 the same way, before
 * the assets.
 *
 * Key invariants:
 *   1. No needed assets → skip asset presigns and PUTs (saves a
 *      round-trip when every asset was already present from a prior deploy).
 *   2. Asset and Worker bytes come exclusively from the in-memory
 *      `assetFiles` / `workerFiles` caches computed by `collectAndHashAssets`
 *      and `collectWorkerFiles` — files are NEVER re-read from disk during
 *      this flow.
 *   3. R2 PUT failures (4xx, 5xx, network) are surfaced with the asset
 *      path + hash (or Worker module name + SHA-256) so the user can
 *      correlate against the JSONL trace.
 */
export async function streamDirectR2Deploy({
  client,
  projectId,
  manifest,
  assetManifest,
  assetFiles,
  needed,
  gitMetadata,
  preflightUsed,
  workerFiles,
  originalSources,
  root,
  spinner: s,
  cliLog,
  progress,
}: {
  client: PlatformClient;
  projectId: string;
  manifest: DeployManifest;
  assetManifest: Record<string, AssetManifestEntry>;
  assetFiles: Map<string, Buffer>;
  needed: Array<string>;
  gitMetadata?: GitDeployMetadata;
  /** Whether preflight let the server reuse any stored asset. */
  preflightUsed: boolean;
  workerFiles?: Map<string, Buffer>;
  /** The build's original sources file, which a module store platform keeps with the deployment. */
  originalSources?: Buffer;
  /** The project folder: its nearest lockfile gives the security package claims. */
  root?: string;
  spinner: SpinnerResult;
  cliLog?: CliLogger;
  /** Times the upload and platform phases for the deploy's estimate. */
  progress?: DeployProgress;
}): Promise<StreamDeployResult> {
  if (manifest.bindings.flagship !== undefined) {
    const invalid = validateManifestShape(manifest);
    if (invalid || !isWorkerManifestWithFlags(manifest)) {
      throw new Error(invalid ?? 'Feature flags require a Worker manifest of version 8 or later.');
    }
    await client.requireFlagsSupport();
  }
  // Check before any upload: an older platform would accept the manifest and
  // leave replication on.
  if (manifest.database?.readReplication !== undefined) {
    await client.requireD1ReadReplicationSupport();
  }
  // The maps no longer carry the source text: an older platform would drop the file holding it.
  if (originalSources && workerFiles && workerFiles.size > 0) {
    await client.requireOriginalSourcesSupport();
  }
  // Read before the upload, which can empty `workerFiles`.
  const securityPackages =
    root && workerFiles && workerFiles.size > 0
      ? readSecurityPackageClaims(root, workerFiles)
      : null;
  progress?.start('upload');
  const originalSourcesUpload = originalSources && {
    body: originalSources,
    size: originalSources.length,
    sha256: createHash('sha256').update(originalSources).digest('hex'),
  };
  const workerInput =
    workerFiles && workerFiles.size > 0
      ? await uploadWorkerModules(client, projectId, workerFiles, originalSourcesUpload, {
          s,
          cliLog,
          progress,
        })
      : undefined;

  if (needed.length > 0) {
    // Drop buffers the server already has so peak memory tracks `needed`,
    // not the full bundle.
    const neededPaths = new Set(needed);
    const preBufferCount = assetFiles.size;
    for (const path of assetFiles.keys()) {
      if (!neededPaths.has(path)) {
        assetFiles.delete(path);
      }
    }
    if (assetFiles.size !== preBufferCount) {
      cliLog?.info('asset_cache_pruned', {
        before: preBufferCount,
        after: assetFiles.size,
      });
    }

    s.message(`Requesting upload URLs for ${formatCount(needed.length, 'asset')}...`);

    // Dedupe by content hash: identical files (same blake3) get presigned
    // and PUT once. `assetManifest` still lists every path for the
    // per-path serving manifest the platform builds in `finalizeDeploy`;
    // this only collapses the upload phase. Common with prerendered HTML,
    // duplicated images, and framework-emitted twins.
    const seenBlake3 = new Set<string>();
    const uniqueNeeded: Array<string> = [];
    for (const path of needed) {
      const entry = assetManifest[path];
      if (!entry) {
        throw new Error(`internal: preflight returned ${path} but assetManifest has no entry`);
      }
      if (seenBlake3.has(entry.blake3)) {
        continue;
      }
      seenBlake3.add(entry.blake3);
      uniqueNeeded.push(path);
    }

    const assetsToUpload = uniqueNeeded.map((path) => {
      const entry = assetManifest[path];
      return {
        blake3: entry.blake3,
        md5: entry.md5,
        size: entry.size,
        // Signed into the presigned PUT; dispatch serves with the same table.
        contentType: getContentType(path),
      };
    });

    cliLog?.info('presign_request_start', {
      assetCount: assetsToUpload.length,
      dedupedFrom: needed.length,
    });
    const presignStartedAt = Date.now();
    const urls = await client.requestUploadUrls(projectId, assetsToUpload);
    cliLog?.info('presign_request_end', {
      urlsReceived: Object.keys(urls).length,
      durationMs: Date.now() - presignStartedAt,
    });

    // Map unique-by-hash paths → DirectR2PutItem, with the asset bytes
    // pulled from the in-memory cache (no disk reads here).
    const items: Array<DirectR2PutItem> = uniqueNeeded.map((path) => {
      const entry = assetManifest[path];
      const presigned = urls[entry.blake3];
      if (!presigned) {
        throw new Error(
          `Platform did not return an upload URL for ${path} (blake3=${entry.blake3}). ` +
            `This indicates a server-side bug or a stale client.`,
        );
      }
      const body = assetFiles.get(path);
      if (!body) {
        throw new Error(
          `internal: asset ${path} declared in manifest but missing from buffer cache`,
        );
      }
      return {
        path,
        hash: entry.blake3,
        body,
        url: presigned.url,
        headers: presigned.headers,
      };
    });

    const message = `Uploading ${formatCount(items.length, 'asset')} to R2...`;
    // Per-PUT cleanup: once R2 acks the upload, drop the buffer from the
    // CLI-side cache so peak memory under the bounded upload pool stays
    // within `R2_PUT_MAX_BYTES_IN_FLIGHT`, not the full bundle.
    await uploadBatch(items, { s, message, cliLog, progress }, (item) => {
      assetFiles.delete(item.path);
    });
  } else {
    // Fully reused Worker/static assets need no bytes during finalization.
    assetFiles.clear();
    cliLog?.info('presign_skipped', { reason: 'no_needed_assets' });
  }

  const artifact = createDeployArtifact({ manifest, assetManifest });
  const payload: ManifestOnlyDeployPayload = createDeployUploadPayload(
    artifact,
    {
      source: getTokenSource(),
      commit: gitMetadata?.commit ?? null,
      repositoryUrl: gitMetadata?.repositoryUrl ?? null,
      commitUrl: gitMetadata?.commitUrl ?? null,
      gitRef: gitMetadata?.gitRef ?? null,
      preflight: preflightUsed ? 'true' : null,
    },
    workerInput,
  );
  if (securityPackages) {
    payload.securityPackages = securityPackages;
  }

  progress?.start('platform');
  s.message('Sending the deploy to the platform...');
  cliLog?.info('finalize_start', {
    workerFileCount: workerInput?.modules.length ?? 0,
    ...(workerInput && { workerUploadId: workerInput.id }),
    assetCount: Object.keys(assetManifest).length,
  });
  const finalizeStartedAt = Date.now();

  // Store uploads keep their buffers until admission, which can report
  // stored modules as missing. Nothing else needs them.
  const releaseWorkerFiles = () => workerFiles?.clear();
  try {
    let choice: ConflictChoice | undefined;
    let reuploaded = false;
    while (true) {
      try {
        return await streamDeployEvents(
          projectId,
          afterAdmission(client.finalizeDeploy(projectId, payload), releaseWorkerFiles),
          s,
          cliLog,
        );
      } catch (err) {
        if (err instanceof WorkerModulesMissingError) {
          // Modules left the store between the upload URLs and admission.
          // Upload them again once and resubmit the same input.
          const missing = new Set(err.missing);
          const scan =
            workerInput?.originalSources && missing.has(workerInput.originalSources.sha256)
              ? originalSourcesUpload
              : undefined;
          // A request names at least one module, and the store issues no URL for stored ones.
          const modules = !workerInput?.store
            ? []
            : scan
              ? workerInput.modules
              : workerInput.modules.filter((module) => missing.has(module.sha256));
          if (reuploaded || !workerFiles || modules.length === 0) {
            s.error('Deploy failed');
            throw formatStreamDeployError(err, null, cliLog?.path ?? null);
          }
          reuploaded = true;
          cliLog?.warn('worker_modules_reupload', {
            missingCount: missing.size,
            moduleCount: modules.length,
          });
          progress?.start('upload');
          s.message(
            `Requesting upload URLs for ${formatCount(modules.length, 'worker module')}...`,
          );
          await uploadToWorkerModuleStore(client, projectId, workerFiles, modules, scan, {
            s,
            cliLog,
            progress,
          });
          progress?.start('platform');
          s.message('Sending the deploy to the platform...');
          continue;
        }
        if (!(err instanceof DeployConflictError)) {
          throw err;
        }
        // The uploads stay valid for hours, so only the finalize is sent again.
        // Waiting on the other deploy is not this project's usual platform time.
        progress?.end();
        choice = await resolveDeployConflict({
          client,
          projectId,
          conflict: err,
          spinner: s,
          cliLog,
          choice,
        });
        progress?.start('platform');
      }
    }
  } finally {
    releaseWorkerFiles();
    cliLog?.info('finalize_end', { durationMs: Date.now() - finalizeStartedAt });
  }
}

/**
 * Surface a persistent warning when a deploy committed live but its routing
 * KV was not published. Uses `log.warn` (not the spinner) so the warning
 * survives the following `note`/`outro` calls and the user sees it after the
 * deploy summary. The deploy is still committed — this is a warning, not a
 * failure, so the process exit code is unaffected.
 */
export function warnUnpublishedRouting(result: StreamDeployResult): void {
  if (result.published !== false) {
    return;
  }
  log.warn(
    highlightCommands(
      'Routing was not published for this deploy. The project may be unreachable (first deploy) or still serving the previous deploy. Re-run `void deploy` to publish routing.',
    ),
  );
}

/** Merge `_headers` / `_redirects` in `dir` with `void.config.ts` routing rules, then lint them. */
export function mergeAndLintRoutingRules(
  dir: string,
  routing: RoutingConfig | undefined,
): ReturnType<typeof mergeRoutingRules> {
  const merged = mergeRoutingRules({ dir, routing });
  warnRedundantForceOn3xx(merged.redundantForceOn3xx);
  lintRoutingPhases(merged);
  return merged;
}

/** Warn once about `!` suffixes on 3xx `_redirects` entries, which are no-ops. */
export function warnRedundantForceOn3xx(count: number): void {
  if (count === 0) {
    return;
  }
  log.warn(
    `Found ${count} redundant "!" on 3xx entries in _redirects (these always force by nature; safe to remove).`,
  );
}

/**
 * Class B/C framework deploys pin `not_found_handling: 'none'`, so warn when
 * `routing.notFound` is set. Honoring it would turn framework 404s into a 200
 * `index.html` or take the 404 from the framework's own error route.
 */
export function warnIgnoredNotFoundForFramework(
  notFound: NotFoundHandling | undefined,
  frameworkName: string,
): void {
  if (notFound === undefined) {
    return;
  }
  log.warn(
    `"routing.notFound" in void.config.ts is ignored for ${frameworkName} deploys ` +
      `(not_found_handling is pinned to "none" — the framework's own worker owns unmatched HTML).`,
  );
}
