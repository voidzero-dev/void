/**
 * A local stand-in for the Void platform API that serves the endpoints `void deploy` calls.
 *
 * Tests start it with `startFakePlatform()` and point `VOID_API_URL` at it. It also runs on its
 * own for local CLI work and for recording terminal output:
 *
 *   node packages/void/test/helpers/fake-platform.ts --scenario stall --port 41800
 *
 * The file uses only Node built-ins and erasable TypeScript so Node runs it directly.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { ASSET_SEGMENT_URLS_BATCH_LIMIT, DEPLOY_UPLOAD_URLS_BATCH_LIMIT } from '@void/deploy-core';
import { Buffer } from '../../src/cli/node-buffer.ts';

/** A deploy event as the platform streams it. The CLI validates the shape. */
type FakeDeployEvent = { event: string; [key: string]: unknown };

/**
 * One scripted deploy event, emitted `afterMs` after the previous one. `step` is the
 * executor's step from then on, as its heartbeats report it; it defaults to the event's
 * name. With `executorSilent`, the executor stops reporting until the next entry.
 */
type FakeTimelineEntry = {
  afterMs: number;
  event: FakeDeployEvent;
  step?: string;
  executorSilent?: boolean;
};

/** The platform's segment layout digest: SHA-256 of `[hash, offset, size]` by offset, then hash. */
function segmentLayoutDigest(assets: ReadonlyArray<{ hash: string; size: number }>): string {
  const layout: Array<[string, number, number]> = [];
  let offset = 0;
  for (const asset of assets) {
    layout.push([asset.hash, offset, asset.size]);
    offset += asset.size;
  }
  layout.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(layout)).digest('hex');
}
export type FakePlatformScenario = {
  /** Events after `start`, in order. End with a `done` or `error` event. */
  timeline: Array<FakeTimelineEntry>;
  /** Another deployment is running: the deploy request gets 409 until it finishes. */
  conflict?: FakeRunningDeployment;
  /** Delay for each direct-to-R2 upload. */
  uploadDelayMs?: number;
  /** The project has no assets yet, so preflight reports every asset as new. */
  firstDeploy?: true;
  /**
   * The API stops answering this long after the deploy stream opens: the stream sends
   * nothing and event polling gets 503, until `durationMs` later.
   */
  apiOutage?: { afterMs: number; durationMs: number };
  /**
   * The platform keeps Worker modules in a content-addressed store and advertises
   * `workerModuleStore` in discovery. Without it, Worker modules use one URL per module.
   */
  workerModuleStore?: FakeWorkerModuleStore;
  /**
   * The platform stores assets in segments and advertises `assetSegments` in discovery, so the CLI
   * uploads bundles to `deploy/asset-segment-urls`. Without it, assets use one URL each.
   */
  assetSegments?: true;
  /** The platform sends files without the app, with the headers that the deploy works out. */
  filesFirst?: boolean;
};

/** The Worker module store of a `workerModuleStore` scenario, keyed by SHA-256. */
export type FakeWorkerModuleStore = {
  /** Hashes the store holds before the deploy. The upload URL request skips them. */
  stored?: Array<string>;
  /**
   * Hashes another deploy stores between the upload URL request and the PUT, so the URL is
   * issued but R2 answers the conditional PUT with 412.
   */
  storedAfterListing?: Array<string>;
  /**
   * Hashes that disappear from the store just before admission, which then answers 409
   * `worker_modules_missing`. `lostTimes` admissions lose them (default 1).
   */
  lostBeforeAdmission?: Array<string>;
  lostTimes?: number;
  /** A platform from before original sources: `/capabilities` leaves them out. */
  withoutOriginalSources?: boolean;
  /** Discovery answers 503, so the CLI can't tell from it that the platform has the store. */
  discoveryUnavailable?: boolean;
};

/** The deployment in the way of a `conflict` scenario, as the deployment list shows it. */
type FakeRunningDeployment = {
  id: string;
  commit: string | null;
  status: 'pending' | 'uploading' | 'migrating' | 'prerendering';
  /** How long before the first conflict it started. */
  startedAgoMs: number;
  /** It goes live this long after the first conflict. Omit to keep it running. */
  finishesAfterMs?: number;
};

export type FakePlatformOptions = {
  scenario: FakePlatformScenario;
  port?: number;
  /**
   * Multiplies every scenario delay and interval. Tests pass a small value to replay a scenario
   * quickly; recordings use 1 for real-time pacing.
   */
  timeScale?: number;
  /** Called for every request the server does not recognize. */
  onUnhandled?: (method: string, path: string) => void;
  /** Called when a preflight arrives, before it is answered: after the CLI hashed the assets. */
  onPreflight?: () => void;
};

export type FakePlatform = {
  url: string;
  projectId: string;
  projectSlug: string;
  /** Method and path of every request, in arrival order. */
  requests: Array<string>;
  /** Asset paths each preflight request listed, in arrival order. */
  preflightAssetPaths: Array<Array<string>>;
  /** JSON bodies of `worker-upload-urls` requests, in arrival order. */
  workerUploadRequests: Array<unknown>;
  /** Worker module PUTs: the key, the response status and the request headers. */
  workerPuts: Array<{ key: string; status: number; headers: Record<string, string> }>;
  /** JSON bodies of deploy requests, in arrival order. */
  deployRequests: Array<unknown>;
  /** JSON bodies of preflight requests, in arrival order. */
  preflightRequests: Array<unknown>;
  /**
   * Asset segment PUTs of an `assetSegments` scenario: the key (`{sha256}.{layout}`, as the
   * platform names it), the SHA-256 of the body it was checked against, status and body size.
   */
  segmentPuts: Array<{ key: string; sha256: string; status: number; size: number }>;
  close: () => Promise<void>;
};

/**
 * Where fake platforms ran in this process. The CLI keeps what it learned about a platform for as
 * long as it runs, so a new one at the same address would answer for the earlier one.
 */
const usedOrigins = new Set<string>();

/** Listens on `port`, or on a free one that no earlier fake platform in this process had. */
async function listenAtNewOrigin(server: Server, port?: number): Promise<string> {
  for (;;) {
    await new Promise<void>((resolve) => {
      server.listen(port ?? 0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('fake platform: could not read the listening address');
    }
    const origin = `http://127.0.0.1:${address.port}`;
    if (port !== undefined || !usedOrigins.has(origin)) {
      usedOrigins.add(origin);
      return origin;
    }
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
}

/** Arbitrary: higher than any real release, so every CLI minimum-version check passes. */
const DEFAULT_PLATFORM_VERSION = '99.0.0';

/**
 * The platform's receipt stream polls the deployment every 1000ms and sends a heartbeat when a poll
 * found no new events. See `deploymentReceiptResponse` in
 * `platform/packages/api/src/deployment-execution.ts`.
 */
const RECEIPT_POLL_INTERVAL_MS = 1000;

/**
 * Copied from `DEPLOYMENT_EXECUTION_LEASE_MS` in the same file: the platform may start recovery
 * this long after an execution was claimed. Heartbeats report it as `recoveryAt`.
 */
const EXECUTION_LEASE_MS = 18 * 60_000;

/** Copied from the platform's deploy pipeline: a running executor reports this often. */
const EXECUTOR_HEARTBEAT_MS = 15_000;

/**
 * Arbitrary: makes the upload phase visible without slowing tests. With the CLI's 10 parallel
 * uploads, the playground app's ~115 files take about half a second.
 */
const DEFAULT_UPLOAD_DELAY_MS = 40;

/**
 * The CLI warns once the executor has been quiet for 45 seconds (`EXECUTOR_QUIET_MS`). The
 * stall scenario stays quiet 15 seconds longer so the warning appears before the next event.
 */
const DEFAULT_STALL_MS = 60_000;

// Scenario delays below are arbitrary demo pacing, not measured platform timings.

/** Successful deploy of a Worker app with four bundled migrations. */
export function successScenario(): FakePlatformScenario {
  return {
    uploadDelayMs: DEFAULT_UPLOAD_DELAY_MS,
    timeline: [
      { afterMs: 400, event: { event: 'asset_upload', total: 87, new: 29, cached: 58 } },
      { afterMs: 600, event: { event: 'asset_upload_done' } },
      { afterMs: 300, event: { event: 'worker_upload', modules: 120 } },
      { afterMs: 1500, event: { event: 'worker_upload_done' } },
      { afterMs: 300, event: { event: 'migration_start', pending: 4 } },
      ...[1, 2, 3, 4].map((index) => ({
        afterMs: 500,
        event: { event: 'migration', name: `000${index}_init.sql`, durationMs: 412 },
      })),
      { afterMs: 400, event: { event: 'worker_readiness' } },
      {
        afterMs: 800,
        event: {
          event: 'done',
          deployment: 'dpl_fake0000001',
          url: 'https://react-pages.void.test',
          urls: ['https://react-pages.void.test'],
          assets: 87,
          workers: 1,
          migrations: 4,
          published: true,
        },
      },
    ],
  };
}

/**
 * A Worker with custom Durable Objects: the platform saves a release snapshot of its modules
 * before uploading it, while the executor keeps reporting.
 */
export function durableSnapshotScenario(): FakePlatformScenario {
  const success = successScenario();
  return {
    ...success,
    timeline: success.timeline.flatMap((entry) =>
      entry.event.event === 'worker_upload'
        ? [
            entry,
            { afterMs: 100, event: { event: 'snapshot', modules: 120 } },
            // Arbitrary: long enough to read the snapshot step.
            { afterMs: 3000, event: { event: 'snapshot_done' } },
          ]
        : [entry],
    ),
  };
}

/**
 * The executor stops reporting during the Worker upload, comes back, then fails.
 * `stallMs` should exceed the CLI's quiet-executor threshold to show its warning.
 */
export function stallScenario(stallMs: number = DEFAULT_STALL_MS): FakePlatformScenario {
  return {
    uploadDelayMs: DEFAULT_UPLOAD_DELAY_MS,
    timeline: [
      { afterMs: 400, event: { event: 'asset_upload', total: 87, new: 29, cached: 58 } },
      { afterMs: 300, event: { event: 'worker_upload', modules: 120 }, executorSilent: true },
      { afterMs: stallMs, event: { event: 'migration_start', pending: 4 }, step: 'migration' },
      {
        afterMs: 3000,
        // The message and causes the platform sends when the database connection
        // drops in the middle of a deploy transaction.
        event: {
          event: 'error',
          step: 'migration',
          message: 'The database connection closed during a transaction, so it was rolled back',
          causes: ['Connection terminated unexpectedly'],
        },
      },
    ],
  };
}

/**
 * A deploy with a long prerender while the executor keeps reporting, then a page cache
 * clear with no event of its own. The CLI should show both steps and warn about neither.
 */
export function slowStepScenario(): FakePlatformScenario {
  const success = successScenario();
  const done = success.timeline.filter((entry) => entry.event.event === 'done');
  return {
    ...success,
    timeline: [
      ...success.timeline.filter((entry) => entry.event.event !== 'done'),
      // Arbitrary: longer than the CLI's 45-second quiet threshold.
      { afterMs: 300, event: { event: 'prerender', pages: 412 } },
      // A recorded event the CLI does not show, so the next step comes from heartbeats only.
      { afterMs: 70_000, event: { event: 'prerender_done' }, step: 'cache_clear' },
      // Arbitrary: long enough to read the cache clear step.
      ...done.map((entry) => ({ ...entry, afterMs: 4000 })),
    ],
  };
}

/**
 * The platform API stops answering for 40 seconds during a long Worker upload. Longer than
 * the CLI's 30-second silence threshold and its 30-second stream read timeout, so the CLI
 * warns and then follows the deploy by polling.
 */
function apiOutageScenario(): FakePlatformScenario {
  const success = successScenario();
  return {
    ...success,
    apiOutage: { afterMs: 2000, durationMs: 40_000 },
    timeline: success.timeline.map((entry) =>
      // Arbitrary: the upload outlasts the outage, so the deploy is still running after it.
      entry.event.event === 'worker_upload_done' ? { ...entry, afterMs: 50_000 } : entry,
    ),
  };
}

/**
 * Another deployment of the project is still running. It finishes after
 * `finishesAfterMs`, then the deploy goes through as in `successScenario`.
 */
export function conflictScenario(
  // Arbitrary demo pacing: long enough to see the wait, short enough to watch.
  finishesAfterMs: number | undefined = 15_000,
): FakePlatformScenario {
  return {
    ...successScenario(),
    conflict: {
      id: 'dpl_fakerunning1',
      commit: '4f9c2e1a7b3d5f60',
      status: 'uploading',
      // Arbitrary: a deploy a teammate started a few minutes ago.
      startedAgoMs: 3 * 60_000,
      finishesAfterMs,
    },
  };
}

const fakePlatformScenarios: Record<string, () => FakePlatformScenario> = {
  success: successScenario,
  snapshot: durableSnapshotScenario,
  stall: () => stallScenario(),
  slow: slowStepScenario,
  'api-outage': apiOutageScenario,
  conflict: () => conflictScenario(),
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Start the fake platform on `127.0.0.1`. A port of 0 (the default) picks a free one. */
export async function startFakePlatform(options: FakePlatformOptions): Promise<FakePlatform> {
  const scenario = options.scenario;
  const timeScale = options.timeScale ?? 1;
  const scaled = (ms: number): number => ms * timeScale;
  const projectId = 'proj_fake00000001';
  const projectSlug = 'react-pages';
  const deploymentId = 'dpl_fake0000001';
  const requests: Array<string> = [];
  const preflightAssetPaths: Array<Array<string>> = [];
  const workerUploadRequests: Array<unknown> = [];
  const workerPuts: FakePlatform['workerPuts'] = [];
  const deployRequests: Array<unknown> = [];
  const preflightRequests: Array<unknown> = [];
  const segmentPuts: FakePlatform['segmentPuts'] = [];
  /** Sizes of the segments the platform presigned, and the keys it stores, by key. */
  const presignedSegments = new Map<string, number>();
  const storedSegments = new Set<string>();
  const moduleStore = scenario.workerModuleStore;
  /** SHA-256 hashes the module store holds. */
  const storedModules = new Set(moduleStore?.stored);
  let lostAdmissions = 0;
  const openResponses = new Set<ServerResponse>();
  let origin = '';

  const project = {
    id: projectId,
    user_id: 'usr_fake',
    slug: projectSlug,
    type: 'void',
    created_at: '2026-01-01T00:00:00.000Z',
    custom_domain: null,
    role: 'owner',
  };

  /** Events with sequence numbers, recorded as the timeline plays, for the polling endpoint. */
  const played: Array<{ seq: number; event: FakeDeployEvent }> = [];
  let terminal = false;
  /** Asset count from the last preflight, reported back in `done` like the platform does. */
  let assetTotal: number | undefined;
  /** When the scenario's running deployment was first in the way, and whether it was canceled. */
  let conflictSeenAt: number | undefined;
  let conflictCanceled = false;

  /** The running deployment as the list shows it now, or undefined without one. */
  function runningDeployment(): Record<string, unknown> | undefined {
    const running = scenario.conflict;
    if (!running) {
      return undefined;
    }
    const seenAt = (conflictSeenAt ??= Date.now());
    const finished =
      running.finishesAfterMs !== undefined &&
      Date.now() - seenAt >= scaled(running.finishesAfterMs);
    return {
      id: running.id,
      status: conflictCanceled ? 'canceled' : finished ? 'live' : running.status,
      source: 'cli',
      commit: running.commit,
      manifest: null,
      error_message: null,
      retained: false,
      applied_migrations: null,
      created_at: new Date(seenAt - running.startedAgoMs).toISOString(),
      deployed_at: null,
    };
  }

  /** The executor's step, when it last reported, and whether it has stopped reporting. */
  let executorStep = 'queued';
  let executorReportedAt = Date.now();
  let executorSilent = false;
  let claimedAt = Date.now();
  let streamOpenedAt: number | undefined;

  function inApiOutage(): boolean {
    const outage = scenario.apiOutage;
    if (!outage || streamOpenedAt === undefined) {
      return false;
    }
    const elapsed = Date.now() - streamOpenedAt;
    return (
      elapsed >= scaled(outage.afterMs) && elapsed < scaled(outage.afterMs + outage.durationMs)
    );
  }

  /** A receipt heartbeat, like the platform builds from the executor's last report. */
  function receiptHeartbeat(): FakeDeployEvent {
    const sinceReport = Date.now() - executorReportedAt;
    // A reporting executor sends a heartbeat every 15 seconds, so it is never quieter than that.
    const quietMs = executorSilent ? sinceReport : sinceReport % scaled(EXECUTOR_HEARTBEAT_MS);
    return {
      event: 'heartbeat',
      deploymentId,
      step: executorStep,
      status: 'running',
      recoveryAt: new Date(claimedAt + EXECUTION_LEASE_MS).toISOString(),
      // In scenario time, which is what the CLI's thresholds measure.
      quietMs: Math.round(quietMs / timeScale),
    };
  }

  async function streamDeploy(res: ServerResponse): Promise<void> {
    res.writeHead(200, {
      'content-type': 'application/x-ndjson',
      'x-void-deployment-id': deploymentId,
    });
    openResponses.add(res);
    res.on('close', () => openResponses.delete(res));
    const write = (event: FakeDeployEvent): void => {
      if (!res.writableEnded && !res.destroyed && !inApiOutage()) {
        res.write(`${JSON.stringify(event)}\n`);
      }
    };
    let seq = 0;
    const record = (event: FakeDeployEvent): void => {
      seq += 1;
      played.push({ seq, event });
      write({ ...event, seq });
    };
    record({ event: 'start', deploymentId });
    claimedAt = Date.now();
    streamOpenedAt = claimedAt;
    executorReportedAt = claimedAt;
    let recordedSinceLastPoll = false;
    // Like the platform's receipt stream: a poll that found no new events sends a heartbeat.
    const heartbeat = setInterval(() => {
      if (recordedSinceLastPoll) {
        recordedSinceLastPoll = false;
        return;
      }
      write(receiptHeartbeat());
    }, scaled(RECEIPT_POLL_INTERVAL_MS));
    try {
      for (const entry of scenario.timeline) {
        await sleep(scaled(entry.afterMs));
        recordedSinceLastPoll = true;
        executorStep = entry.step ?? entry.event.event;
        executorReportedAt = Date.now();
        executorSilent = entry.executorSilent === true;
        if (res.destroyed && !scenario.apiOutage) {
          return;
        }
        record(
          entry.event.event === 'done' && assetTotal !== undefined
            ? { ...entry.event, assets: assetTotal }
            : entry.event,
        );
        if (entry.event.event === 'done' || entry.event.event === 'error') {
          terminal = true;
          break;
        }
      }
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', origin);
    const method = req.method ?? 'GET';
    const path = url.pathname;
    requests.push(`${method} ${path}`);
    const projectPath = `/projects/${projectId}`;

    if (path === '/.well-known/void-platform') {
      if (moduleStore?.discoveryUnavailable) {
        return sendJson(res, 503, { error: 'unavailable' });
      }
      return sendJson(res, 200, {
        apiUrl: origin,
        applicationDomain: 'void.test',
        authenticationProviders: ['github'],
        capabilities: {
          ai: false,
          customDomains: false,
          email: false,
          githubActions: false,
          githubOAuth: true,
          googleOAuth: false,
          managedBuilds: false,
          sandbox: false,
        },
        displayName: 'Fake platform',
        installationId: null,
        platformVersion: DEFAULT_PLATFORM_VERSION,
        proxyUrl: origin,
        schemaVersion: 1,
        ...(moduleStore && { workerModuleStore: true }),
        ...(scenario.assetSegments && { assetSegments: true }),
      });
    }
    if (path === '/capabilities') {
      return sendJson(res, 200, {
        skipMigrations: true,
        d1ReadReplication: true,
        browserRun: true,
        flagship: true,
        filesFirst: scenario.filesFirst === true,
        ...(moduleStore && !moduleStore.withoutOriginalSources && { originalSources: true }),
      });
    }
    if (method === 'GET' && path === projectPath) {
      return sendJson(res, 200, project);
    }
    if (method === 'GET' && path === '/projects/resolve') {
      return sendJson(res, 200, {
        project: url.searchParams.get('slug') === projectSlug ? project : null,
      });
    }
    if (method === 'GET' && path === `${projectPath}/secrets`) {
      return sendJson(res, 200, []);
    }
    if (method === 'GET' && path === `${projectPath}/deployments`) {
      const running = runningDeployment();
      return sendJson(res, 200, {
        deployments: running ? [running] : [],
        activeDeploymentId: null,
      });
    }
    if (
      method === 'POST' &&
      scenario.conflict &&
      path === `${projectPath}/deployments/${scenario.conflict.id}/cancel`
    ) {
      conflictCanceled = true;
      return sendJson(res, 200, {
        ok: true,
        deploymentId: scenario.conflict.id,
        status: 'canceling',
      });
    }
    if (method === 'POST' && path === `${projectPath}/prerender-token`) {
      return sendJson(res, 200, { token: 'fake-prerender-token' });
    }
    if (method === 'POST' && path === `${projectPath}/deploy/preflight`) {
      const body = JSON.parse((await readBody(req)).toString()) as {
        assetManifest: Record<string, unknown>;
      };
      preflightRequests.push(body);
      options.onPreflight?.();
      const paths = Object.keys(body.assetManifest);
      preflightAssetPaths.push(paths);
      assetTotal = paths.length;
      // Arbitrary: a third of the assets are new, like a redeploy where most files are unchanged.
      const needed = scenario.firstDeploy ? paths : paths.filter((_, index) => index % 3 === 0);
      return sendJson(res, 200, {
        needed,
        total: paths.length,
        skipped: paths.length - needed.length,
      });
    }
    if (method === 'POST' && path === `${projectPath}/deploy/upload-urls`) {
      const body = JSON.parse((await readBody(req)).toString()) as {
        assets: Array<{ blake3: string }>;
      };
      // The platform presigns a limited number of assets per request.
      if (body.assets.length > DEPLOY_UPLOAD_URLS_BATCH_LIMIT) {
        return sendJson(res, 400, {
          error: `assets[] has ${body.assets.length} entries, exceeds the ${DEPLOY_UPLOAD_URLS_BATCH_LIMIT} per-request limit`,
        });
      }
      const urls: Record<string, { url: string; headers: Record<string, string> }> = {};
      for (const asset of body.assets) {
        urls[asset.blake3] = { url: `${origin}/__r2/assets/${asset.blake3}`, headers: {} };
      }
      return sendJson(res, 200, { urls });
    }
    if (
      method === 'POST' &&
      scenario.assetSegments &&
      path === `${projectPath}/deploy/asset-segment-urls`
    ) {
      const body = JSON.parse((await readBody(req)).toString()) as {
        segments?: Array<{
          sha256?: unknown;
          md5?: unknown;
          size?: unknown;
          assets?: Array<{ hash?: unknown; size?: unknown }>;
        }>;
      };
      const segments = body.segments;
      // Like the platform: a bounded list of segments whose assets add up to the declared size.
      const invalid =
        !Array.isArray(segments) ||
        segments.length === 0 ||
        segments.length > ASSET_SEGMENT_URLS_BATCH_LIMIT ||
        !segments.every(
          (segment) =>
            typeof segment.sha256 === 'string' &&
            /^[0-9a-f]{64}$/.test(segment.sha256) &&
            typeof segment.md5 === 'string' &&
            /^[0-9a-f]{32}$/.test(segment.md5) &&
            Number.isSafeInteger(segment.size) &&
            Array.isArray(segment.assets) &&
            segment.assets.length > 0 &&
            segment.assets.every(
              (entry) => typeof entry.hash === 'string' && Number.isSafeInteger(entry.size),
            ) &&
            segment.assets.reduce((total, entry) => total + Number(entry.size), 0) === segment.size,
        );
      if (invalid) {
        return sendJson(res, 400, { error: 'fake platform: invalid asset segments' });
      }
      // Like the platform: in request order, a URL per segment it does not store, keyed by the
      // segment's bytes and its declared assets, so the same bytes declared twice are two keys.
      const uploads: Array<{ url: string; headers: Record<string, string> } | null> = [];
      for (const segment of segments as Array<{
        sha256: string;
        md5: string;
        size: number;
        assets: Array<{ hash: string; size: number }>;
      }>) {
        const key = `${segment.sha256}.${segmentLayoutDigest(segment.assets)}`;
        if (storedSegments.has(key)) {
          uploads.push(null);
          continue;
        }
        presignedSegments.set(key, segment.size);
        uploads.push({
          url: `${origin}/__r2/asset-segments/${projectId}/${key}`,
          headers: {
            'x-amz-checksum-sha256': Buffer.from(segment.sha256, 'hex').toString('base64'),
            'Content-Length': String(segment.size),
            'If-None-Match': '*',
          },
        });
      }
      return sendJson(res, 200, { uploads });
    }
    if (method === 'PUT' && path.startsWith(`/__r2/asset-segments/${projectId}/`)) {
      const key = path.slice(`/__r2/asset-segments/${projectId}/`.length);
      const body = await readBody(req);
      await sleep(scaled(scenario.uploadDelayMs ?? 0));
      // R2 checks the signed length and SHA-256, refuses a second checksum such as
      // Content-MD5, then refuses to replace an existing object.
      const sha256 = createHash('sha256').update(body);
      const status =
        req.headers['content-md5'] !== undefined ||
        req.headers['x-amz-checksum-sha256'] !== sha256.copy().digest('base64') ||
        req.headers['if-none-match'] !== '*' ||
        presignedSegments.get(key) !== body.length ||
        sha256.digest('hex') !== key.slice(0, key.indexOf('.'))
          ? 400
          : storedSegments.has(key)
            ? 412
            : 200;
      if (status === 200) {
        storedSegments.add(key);
      }
      segmentPuts.push({ key, sha256: key.slice(0, key.indexOf('.')), status, size: body.length });
      res.writeHead(status);
      res.end();
      return;
    }
    if (method === 'POST' && path === `${projectPath}/deploy/worker-upload-urls`) {
      const body = JSON.parse((await readBody(req)).toString()) as {
        modules: Array<{ sha256: string; size: number; md5?: string }>;
        store?: boolean;
        originalSources?: { sha256: string; size: number; md5: string };
      };
      workerUploadRequests.push(body);
      if (moduleStore && body.store === true) {
        // Like the platform: one conditional PUT per hash the store does not hold.
        const uploads: Record<string, { url: string; headers: Record<string, string> }> = {};
        for (const module of [
          ...body.modules,
          ...(body.originalSources ? [body.originalSources] : []),
        ]) {
          if (storedModules.has(module.sha256) || uploads[module.sha256]) {
            continue;
          }
          uploads[module.sha256] = {
            url: `${origin}/__r2/worker-modules/${module.sha256}`,
            headers: {
              'Content-MD5': Buffer.from(module.md5 ?? '', 'hex').toString('base64'),
              'Content-Length': String(module.size),
              'If-None-Match': '*',
            },
          };
        }
        for (const sha256 of moduleStore.storedAfterListing ?? []) {
          storedModules.add(sha256);
        }
        return sendJson(res, 200, { id: 'wup_fake', uploads });
      }
      return sendJson(res, 200, {
        id: 'wup_fake',
        urls: body.modules.map((module) => ({
          url: `${origin}/__r2/worker/${module.sha256}`,
          headers: {},
        })),
      });
    }
    if (method === 'PUT' && path.startsWith('/__r2/worker-modules/')) {
      const key = path.slice('/__r2/worker-modules/'.length);
      const body = await readBody(req);
      await sleep(scaled(scenario.uploadDelayMs ?? 0));
      const headers = Object.fromEntries(
        Object.entries(req.headers).map(([name, value]) => [name, String(value)]),
      );
      // R2 checks the signed length and MD5, then refuses to replace an existing object.
      const md5 = createHash('md5').update(body).digest('base64');
      const status =
        headers['content-md5'] !== md5 ||
        headers['content-length'] !== String(body.length) ||
        headers['if-none-match'] !== '*' ||
        createHash('sha256').update(body).digest('hex') !== key
          ? 400
          : storedModules.has(key)
            ? 412
            : 200;
      if (status === 200) {
        storedModules.add(key);
      }
      workerPuts.push({ key, status, headers });
      res.writeHead(status);
      res.end();
      return;
    }
    if (method === 'PUT' && path.startsWith('/__r2/')) {
      await readBody(req);
      await sleep(scaled(scenario.uploadDelayMs ?? 0));
      res.writeHead(200);
      res.end();
      return;
    }
    if (method === 'POST' && path === `${projectPath}/deploy`) {
      const body = JSON.parse((await readBody(req)).toString()) as {
        workerInput?: {
          modules: Array<{ sha256: string }>;
          store?: boolean;
          originalSources?: { sha256: string };
        };
      };
      deployRequests.push(body);
      if (moduleStore && body.workerInput?.store === true) {
        if (lostAdmissions < (moduleStore.lostTimes ?? 1)) {
          lostAdmissions += 1;
          for (const sha256 of moduleStore.lostBeforeAdmission ?? []) {
            storedModules.delete(sha256);
          }
        }
        const missing = [
          ...new Set(
            [
              ...body.workerInput.modules,
              ...(body.workerInput.originalSources ? [body.workerInput.originalSources] : []),
            ].flatMap((module) => (storedModules.has(module.sha256) ? [] : [module.sha256])),
          ),
        ];
        if (missing.length > 0) {
          return sendJson(res, 409, {
            event: 'error',
            error: 'worker_modules_missing',
            message: `${missing.length} Worker modules are no longer stored. Upload them again.`,
            missing,
          });
        }
      }
      const running = runningDeployment();
      if (running && !['live', 'canceled'].includes(String(running.status))) {
        return sendJson(res, 409, { error: 'deploy in progress', deployment: running.id });
      }
      return streamDeploy(res);
    }
    if (method === 'GET' && path === `${projectPath}/deployments/${deploymentId}/events`) {
      if (inApiOutage()) {
        return sendJson(res, 503, { error: 'fake platform: API outage' });
      }
      const since = Number(url.searchParams.get('since') ?? '0');
      const events = played.filter((item) => item.seq > since);
      return sendJson(res, 200, {
        deploymentId,
        events,
        lastSeq: events.at(-1)?.seq ?? since,
        terminal,
        ...(!terminal && { heartbeat: receiptHeartbeat() }),
      });
    }
    if (method === 'GET' && path === `${projectPath}/security`) {
      return sendJson(res, 404, { error: 'not found' });
    }

    options.onUnhandled?.(method, path);
    return sendJson(res, 404, { error: `fake platform: no handler for ${method} ${path}` });
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: String(error) });
      } else {
        res.destroy();
      }
    });
  });
  origin = await listenAtNewOrigin(server, options.port);

  return {
    url: origin,
    projectId,
    projectSlug,
    requests,
    preflightAssetPaths,
    workerUploadRequests,
    workerPuts,
    deployRequests,
    preflightRequests,
    segmentPuts,
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of openResponses) {
          res.destroy();
        }
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const option = (name: string): string | undefined => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? undefined : args[index + 1];
  };
  const name = option('scenario') ?? 'success';
  const createScenario = fakePlatformScenarios[name];
  if (!createScenario) {
    throw new Error(
      `Unknown scenario "${name}". Choose one of: ${Object.keys(fakePlatformScenarios).join(', ')}.`,
    );
  }
  const platform = await startFakePlatform({
    scenario: createScenario(),
    port: Number(option('port') ?? '0'),
    onUnhandled: (method, path) => process.stderr.write(`unhandled: ${method} ${path}\n`),
  });
  process.stdout.write(
    `${JSON.stringify({ url: platform.url, projectId: platform.projectId, projectSlug: platform.projectSlug })}\n`,
  );
  process.on('SIGINT', () => {
    void platform.close().then(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    void platform.close().then(() => process.exit(0));
  });
}

if (import.meta.main) {
  await main();
}
