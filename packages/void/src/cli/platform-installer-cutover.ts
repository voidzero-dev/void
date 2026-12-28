import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  parseCloudflareVersionMessage,
  readCloudflareTriggerConfig,
} from '@void/deploy-cloudflare';
import type { CloudflareTriggerConfig } from '@void/deploy-cloudflare';
import { recordInstallationStep } from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { join } from 'pathslash';
import { Buffer } from './node-buffer.ts';
import {
  readActivePlatformWorkerDeployment,
  readActivePlatformWorkerSnapshot,
  readPlatformWorkerOwnershipMarker,
} from './platform-installer-inspection.ts';
import { runPlatformWrangler } from './platform-installer-process.ts';
import type {
  InstallerClient,
  PlatformWorkerKey,
  PlatformWorkerCutoverSnapshot,
  PlatformWorkerLiveVersion,
  InterruptedWorkerCutover,
  PlatformInstallRunState,
  PlatformWorkerConfig,
} from './platform-installer-types.ts';
import { latestPlatformWorkerCutoverGeneration } from './platform-registry.ts';

export function withoutCompletedPlatformWorkerMigrations(
  config: PlatformWorkerConfig,
  activeMigrationTag: string | null,
): PlatformWorkerConfig {
  const migrations = Array.isArray(config.migrations) ? (config.migrations as Array<unknown>) : [];
  const target = migrations.at(-1);
  if (
    activeMigrationTag === null ||
    !target ||
    typeof target !== 'object' ||
    Array.isArray(target) ||
    (target as { tag?: unknown }).tag !== activeMigrationTag
  ) {
    return config;
  }
  const result = { ...config };
  delete result.migrations;
  return result;
}

export function readTriggerConfigFromObject(
  config: Record<string, unknown>,
): CloudflareTriggerConfig {
  const directory = mkdtempSync(join(tmpdir(), 'void-platform-triggers-'));
  try {
    const path = join(directory, 'wrangler.json');
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    return readCloudflareTriggerConfig(path);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

export function nextTrafficGeneration(manifest: PlatformInstallationManifest): number {
  return (
    Math.max(
      0,
      ...manifest.steps.flatMap((step) => {
        const match = /^traffic-enabled:(\d+)$/.exec(step.key);
        return match ? [Number(match[1])] : [];
      }),
    ) + 1
  );
}

export function nextWorkerCutoverGeneration(manifest: PlatformInstallationManifest): number {
  return latestPlatformWorkerCutoverGeneration(manifest) + 1;
}

export function recordWorkerSecretUpdateState(
  manifest: PlatformInstallationManifest,
  generation: number,
  state: 'pending' | 'committed',
  intentId: string,
  completedAt: string,
): PlatformInstallationManifest {
  return recordInstallationStep(
    manifest,
    {
      completedAt,
      key: `worker-secret-updates:${generation}:${state}`,
      resultHash: intentId,
    },
    completedAt,
  );
}

/** An older version may lack a newly provisioned class or hold a revoked credential. */
export function workerCutoverRollsForward(
  manifest: PlatformInstallationManifest,
  generation: number,
): boolean {
  return manifest.steps.some(
    (step) =>
      step.key === `worker-secret-updates:${generation}:pending` ||
      step.key === `worker-scheduler-migration:${generation}`,
  );
}

export function recordWorkerCutoverStage(
  manifest: PlatformInstallationManifest,
  generation: number,
  key: PlatformWorkerKey,
  previousVersionId: string | null,
  stagedVersionId: string,
  workerName: string,
  previousTriggers: CloudflareTriggerConfig,
  completedAt: string,
): PlatformInstallationManifest {
  return recordInstallationStep(
    manifest,
    {
      completedAt,
      key: `worker-cutover:${generation}:staged:${key}`,
      resultHash: Buffer.from(
        JSON.stringify({
          previousTriggers,
          previousVersionId,
          schema: 1,
          stagedVersionId,
          workerName,
        }),
      ).toString('base64url'),
    },
    completedAt,
  );
}

/** Record a live version uploaded without deploying it, for activation to promote. */
export function recordWorkerLiveVersion(
  manifest: PlatformInstallationManifest,
  generation: number,
  key: PlatformWorkerKey,
  liveVersion: PlatformWorkerLiveVersion,
  workerName: string,
  completedAt: string,
): PlatformInstallationManifest {
  return recordInstallationStep(
    manifest,
    {
      completedAt,
      key: `worker-live-version:${generation}:${key}`,
      resultHash: Buffer.from(JSON.stringify({ schema: 1, ...liveVersion, workerName })).toString(
        'base64url',
      ),
    },
    completedAt,
  );
}

/** The live version uploaded last for a Worker, if any. */
export function readWorkerLiveVersion(
  manifest: PlatformInstallationManifest,
  key: PlatformWorkerKey,
): PlatformWorkerLiveVersion | null {
  const step = [...manifest.steps]
    .reverse()
    .find((entry) => entry.key.startsWith('worker-live-version:') && entry.key.endsWith(`:${key}`));
  if (!step) {
    return null;
  }
  const value = JSON.parse(Buffer.from(step.resultHash, 'base64url').toString('utf8')) as {
    baseVersionId?: unknown;
    versionId?: unknown;
  };
  return typeof value.baseVersionId === 'string' && typeof value.versionId === 'string'
    ? { baseVersionId: value.baseVersionId, versionId: value.versionId }
    : null;
}

export function recordWorkerCutoverResolution(
  manifest: PlatformInstallationManifest,
  generation: number,
  resolution: 'committed' | 'restored',
  completedAt: string,
): PlatformInstallationManifest {
  return recordInstallationStep(
    manifest,
    {
      completedAt,
      key: `worker-cutover:${generation}:${resolution}`,
      resultHash: resolution,
    },
    completedAt,
  );
}

/**
 * Keep the Workers of the current cutover, which don't serve apps yet. Forget how to undo them
 * before anything is saved: if the save fails, recovery must not restore Workers that the manifest
 * says are kept.
 */
export function keepStagedWorkers(state: PlatformInstallRunState, completedAt: string): void {
  const generation = state.workerCutoverGeneration;
  state.workerRollbacks = [];
  state.manifest = recordWorkerTrafficState(
    recordWorkerCutoverResolution(state.manifest, generation, 'committed', completedAt),
    generation,
    false,
    completedAt,
  );
}

/** Whether this manifest keeps the Workers of a cutover that the earlier one had not kept. */
export function keptNewWorkers(
  manifest: PlatformInstallationManifest,
  earlier: PlatformInstallationManifest | null,
): boolean {
  return manifest.steps.some(
    ({ key }) =>
      /^worker-cutover:\d+:committed$/.test(key) &&
      !earlier?.steps.some((step) => step.key === key),
  );
}

export function recordWorkerUnsafeTraffic(
  manifest: PlatformInstallationManifest,
  generation: number,
  key: PlatformWorkerKey,
  workerName: string,
  completedAt: string,
): PlatformInstallationManifest {
  return recordInstallationStep(
    manifest,
    {
      completedAt,
      key: `worker-cutover:${generation}:unsafe-traffic:${key}`,
      resultHash: workerName,
    },
    completedAt,
  );
}

function parseWorkerCutoverSnapshot(value: string): PlatformWorkerCutoverSnapshot | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
      previousTriggers?: unknown;
      previousVersionId?: unknown;
      schema?: unknown;
      stagedVersionId?: unknown;
      workerName?: unknown;
    };
    const metadata = parseCloudflareVersionMessage(
      `void:${JSON.stringify({
        migrations: [],
        schema: 2,
        triggerConfig: parsed.previousTriggers,
      })}`,
    );
    if (
      parsed.schema !== 1 ||
      (parsed.previousVersionId !== null && typeof parsed.previousVersionId !== 'string') ||
      typeof parsed.stagedVersionId !== 'string' ||
      parsed.stagedVersionId === '' ||
      typeof parsed.workerName !== 'string' ||
      parsed.workerName === '' ||
      metadata?.schema !== 2
    ) {
      return null;
    }
    return {
      previousTriggers: metadata.triggerConfig,
      previousVersionId: parsed.previousVersionId,
      stagedVersionId: parsed.stagedVersionId,
      workerName: parsed.workerName,
    };
  } catch {
    return null;
  }
}

function workerCutoverGenerations(manifest: PlatformInstallationManifest) {
  const generations = new Map<
    number,
    {
      resolution: 'committed' | 'restored' | null;
      staged: Map<
        PlatformWorkerKey,
        {
          previousVersionId: string | null;
          previousTriggers: CloudflareTriggerConfig;
          stagedVersionId: string;
          workerName: string;
        }
      >;
      unsafeTraffic: Set<PlatformWorkerKey>;
    }
  >();
  for (const step of manifest.steps) {
    const resolution = /^worker-cutover:(\d+):(committed|restored)$/.exec(step.key);
    if (resolution) {
      const generation = Number(resolution[1]);
      const entry = generations.get(generation) ?? {
        resolution: null,
        staged: new Map(),
        unsafeTraffic: new Set(),
      };
      entry.resolution = resolution[2] as 'committed' | 'restored';
      generations.set(generation, entry);
      continue;
    }
    const unsafeTraffic =
      /^worker-cutover:(\d+):unsafe-traffic:(api|proxy|emailGateway|tail|dispatch)$/.exec(step.key);
    if (unsafeTraffic) {
      const generation = Number(unsafeTraffic[1]);
      const entry = generations.get(generation) ?? {
        resolution: null,
        staged: new Map(),
        unsafeTraffic: new Set(),
      };
      entry.unsafeTraffic.add(unsafeTraffic[2] as PlatformWorkerKey);
      generations.set(generation, entry);
      continue;
    }
    const staged = /^worker-cutover:(\d+):staged:(api|proxy|emailGateway|tail|dispatch)$/.exec(
      step.key,
    );
    if (!staged) {
      continue;
    }
    const generation = Number(staged[1]);
    const snapshot = parseWorkerCutoverSnapshot(step.resultHash);
    if (!snapshot) {
      throw new Error(`platform: Invalid Worker cutover checkpoint ${step.key}.`);
    }
    const entry = generations.get(generation) ?? {
      resolution: null,
      staged: new Map(),
      unsafeTraffic: new Set(),
    };
    entry.staged.set(staged[2] as PlatformWorkerKey, snapshot);
    generations.set(generation, entry);
  }
  return generations;
}

export function interruptedWorkerCutover(
  manifest: PlatformInstallationManifest,
): InterruptedWorkerCutover | null {
  const unresolved = [...workerCutoverGenerations(manifest).entries()]
    .filter(([, entry]) => entry.resolution === null && entry.staged.size > 0)
    .sort(([left], [right]) => right - left)[0];
  return unresolved
    ? {
        generation: unresolved[0],
        staged: unresolved[1].staged,
        unsafeTraffic: unresolved[1].unsafeTraffic,
      }
    : null;
}

export async function verifyPlatformWorkerCutoverVersions(
  manifest: PlatformInstallationManifest,
  generation: number,
  configs: Record<PlatformWorkerKey, Record<string, unknown>>,
  accountId: string,
  runner: typeof runPlatformWrangler = runPlatformWrangler,
  workerKeys: ReadonlyArray<PlatformWorkerKey> = [
    'api',
    'proxy',
    'emailGateway',
    'tail',
    'dispatch',
  ],
): Promise<void> {
  // Shared email setup commits the retained Worker set before its provider
  // mutations. Final verification must still inspect that exact generation.
  const cutover = workerCutoverGenerations(manifest).get(generation);
  if (!cutover || cutover.resolution === 'restored' || cutover.staged.size !== workerKeys.length) {
    throw new Error(
      `platform: Worker cutover generation ${generation} is missing a complete immutable-version checkpoint.`,
    );
  }
  const directory = mkdtempSync(join(tmpdir(), 'void-platform-cutover-verify-'));
  try {
    const checks = workerKeys.map((key) => {
      const snapshot = cutover.staged.get(key);
      if (!snapshot) {
        throw new Error(
          `platform: Worker cutover generation ${generation} is missing its ${key} checkpoint.`,
        );
      }
      return { key, snapshot };
    });
    // Each check only reads one Worker, so they run together. Wait for all of
    // them before the directory goes, and report the first in Worker order.
    const results = await Promise.allSettled(
      checks.map(async ({ key, snapshot }) => {
        const config = configs[key];
        const configPath = join(directory, `${key}.wrangler.json`);
        writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
        const active = await readActivePlatformWorkerSnapshot(
          configPath,
          accountId,
          snapshot.workerName,
          readPlatformWorkerOwnershipMarker(config),
          runner,
        );
        if (active.versionId !== snapshot.stagedVersionId) {
          throw new Error(
            `platform: Worker ${snapshot.workerName} changed concurrently from staged version ${snapshot.stagedVersionId} to ${active.versionId}; refusing to enable platform traffic.`,
          );
        }
      }),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) {
      throw failure.reason;
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

/** Check that every Worker that a cutover changed runs its version from before the cutover. */
export async function verifyRestoredPlatformWorkers(
  manifest: PlatformInstallationManifest,
  generation: number,
  client: Pick<InstallerClient, 'request'>,
): Promise<void> {
  const staged = workerCutoverGenerations(manifest).get(generation)?.staged.values() ?? [];
  for (const { previousVersionId, workerName } of staged) {
    const active = readActivePlatformWorkerDeployment(
      await client.request<unknown>(
        `/accounts/${encodeURIComponent(manifest.account.id)}/workers/scripts/${encodeURIComponent(workerName)}/deployments`,
      ),
    );
    if (active.kind !== 'active' || active.versionId !== previousVersionId) {
      throw new Error(
        previousVersionId
          ? `Worker ${workerName} does not run its previous version ${previousVersionId}.`
          : `Worker ${workerName} is new and has no previous version.`,
      );
    }
  }
}

export function recordWorkerTrafficState(
  manifest: PlatformInstallationManifest,
  generation: number,
  enabled: boolean,
  completedAt: string,
): PlatformInstallationManifest {
  return recordInstallationStep(
    manifest,
    {
      completedAt,
      key: `worker-traffic-state:${generation}`,
      resultHash: enabled ? 'enabled' : 'disabled',
    },
    completedAt,
  );
}

export function stablePublicEndpointState(existing: PlatformInstallationManifest | null): boolean {
  if (!existing) {
    return false;
  }
  // `void platform disable` removes traffic without redeploying Workers, so it
  // does not create a Worker cutover marker. Its durable desired state is
  // authoritative over the last successful install/upgrade marker.
  if (existing.status === 'disabled' || existing.desiredState === 'disabled') {
    return false;
  }
  const latest = existing.steps
    .flatMap((step) => {
      const match = /^worker-traffic-state:(\d+)$/.exec(step.key);
      return match ? [{ generation: Number(match[1]), state: step.resultHash }] : [];
    })
    .sort((left, right) => right.generation - left.generation)[0];
  if (latest) {
    return latest.state === 'enabled';
  }
  // Older manifests do not have a Worker traffic marker. Only a completed
  // install proves that their endpoints were ever intentionally published.
  // Fresh and interrupted installs begin with desiredState=enabled, so using
  // desired state here would let a resume bypass the initial traffic gate.
  return existing.status === 'installed';
}

export function resolvePlatformPreviousTriggerConfig(
  versionSnapshot: CloudflareTriggerConfig,
  configuredSnapshot: CloudflareTriggerConfig,
  publicEndpoints: boolean,
): CloudflareTriggerConfig {
  if (publicEndpoints) {
    return versionSnapshot;
  }
  // Disable removes public traffic without uploading a new immutable Worker
  // version, so the active version message can still describe the last enabled
  // routes. The durable lifecycle state owns those three traffic fields while
  // the version message remains authoritative for cron, queue, and workflow
  // triggers that disable does not change.
  return {
    ...versionSnapshot,
    preview_urls: configuredSnapshot.preview_urls,
    routes: configuredSnapshot.routes,
    workers_dev: configuredSnapshot.workers_dev,
  };
}
