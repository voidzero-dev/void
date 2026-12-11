import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  activateCloudflareVersion,
  assertCloudflareDurableObjectLifecycleSupported,
  canPreserveCloudflareTraffic,
  deployCloudflareVersionTriggers,
  encodeCloudflareVersionMessage,
  summarizeCloudflareMigrations,
  cloudflareVersionMessageReference,
  cloudflareVersionMessageModule,
  resolveCloudflareVersionMessage,
  extractWorkersDevSubdomain,
  normalizeReadinessAccessOrigin,
  normalizeWorkersDevSubdomain,
  parseCloudflareVersionMessage,
  readCloudflareTriggerConfig,
} from '../../src/index.ts';
import type {
  CloudflareCommandResult,
  CloudflareOperation,
  CloudflareTriggerConfig,
} from '../../src/index.ts';
import {
  stabilizeCloudflareVersionTriggers,
  STALE_VERSION_HISTORY_DELAYS_MS,
} from '../../src/version.ts';
import { operationFixture } from '../operation-fixture.ts';
import { apiSecretDraftVersion, voidSecretDraftVersion } from '../secret-draft-fixture.ts';

const CURRENT = '11111111-1111-4111-8111-111111111111';
const NEXT = '22222222-2222-4222-8222-222222222222';
const CONCURRENT = '33333333-3333-4333-8333-333333333333';
const STAGING_PAIR = {
  id: 'staging-deployment',
  versions: [
    { version_id: CURRENT, percentage: 100 },
    { version_id: CONCURRENT, percentage: 0 },
  ],
};
const STAGING_GUIDANCE = 'Active Deployment still shows this exact pair';

function triggersWith(overrides: Partial<CloudflareTriggerConfig> = {}): CloudflareTriggerConfig {
  return {
    workers_dev: true,
    preview_urls: true,
    routes: [],
    crons: [],
    queueConsumers: [],
    workflows: [],
    ...overrides,
  };
}

function customDomainTriggers(pattern: string): CloudflareTriggerConfig {
  return triggersWith({
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern, custom_domain: true }],
  });
}

function noWorkersDevMessage(): string {
  return encodeCloudflareVersionMessage(
    [],
    triggersWith({ workers_dev: false, preview_urls: false }),
  );
}

function preservedTriggerMessage(): string {
  return encodeCloudflareVersionMessage([], triggersWith({ preserve: true }));
}

function readConfigArg(args: Array<string>): Record<string, unknown> {
  return JSON.parse(readFileSync(args[args.indexOf('-c') + 1], 'utf8')) as Record<string, unknown>;
}

function sdkDraftActivation(
  source: Record<string, unknown> = voidSecretDraftVersion(),
  listed: Record<string, unknown> = { annotations: { 'workers/triggered_by': 'secret' } },
) {
  const events: Array<string> = [];
  const operations: Array<CloudflareOperation> = [];
  const message = encodeCloudflareVersionMessage([], triggersWith());
  let traffic = [{ version_id: CURRENT, percentage: 100 }];
  let uploaded = false;
  let published = false;
  let triggers = false;
  let ordinary = false;
  let readSource = async () => source;
  const runWrangler = vi.fn(
    async (operation: CloudflareOperation): Promise<CloudflareCommandResult> => {
      operations.push(operation);
      if (operation.type === 'deployments.status') {
        return { ...ok(), data: { id: 'production-deployment', versions: traffic } };
      }
      if (operation.type === 'versions.list') {
        return {
          ...ok(),
          data: [
            {
              id: CURRENT,
              number: 2,
              ...(ordinary ? { annotations: { 'workers/message': message } } : listed),
            },
            ...(uploaded
              ? [{ id: NEXT, number: 3, annotations: { 'workers/message': message } }]
              : []),
          ],
        };
      }
      if (operation.type === 'versions.view') {
        if (operation.includeSource) {
          events.push('source');
          return { ...ok(), data: await readSource() };
        }
        return {
          ...ok(),
          data: {
            id: operation.versionId,
            resources: { bindings: [{ name: 'TOKEN', type: 'secret_text' }] },
          },
        };
      }
      if (operation.type === 'versions.upload') {
        events.push('upload');
        uploaded = true;
        return {
          ...ok(),
          data: {
            versionId: NEXT,
            previewUrl: `https://${NEXT.slice(0, 8)}-app.example.workers.dev`,
          },
        };
      }
      if (operation.type === 'worker.deploy') {
        events.push('publish');
        uploaded = true;
        published = true;
        traffic = [{ version_id: NEXT, percentage: 100 }];
        return {
          ...ok(),
          data: { versionId: NEXT, workersDevUrl: 'https://app.example.workers.dev' },
        };
      }
      if (operation.type === 'versions.deploy') {
        events.push('activate');
        traffic = operation.versions.map(({ versionId, percentage }) => ({
          version_id: versionId,
          percentage,
        }));
        return ok();
      }
      if (operation.type.startsWith('triggers.')) {
        events.push('triggers');
        triggers = true;
        return ok();
      }
      throw new Error(`Unexpected SDK draft operation: ${operation.type}`);
    },
  );
  const pinActiveSecrets = vi.fn(async (id: string, bindings: unknown) => {
    expect(id).toBe(CURRENT);
    expect(bindings).toEqual([{ name: 'TOKEN', type: 'secret_text' }]);
    events.push('pin');
    return true;
  });
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    if (published) {
      expect(triggers).toBe(true);
      expect(String(url)).toBe('https://app.example.workers.dev/__void/ready');
    }
    events.push('ready');
    return Response.json({ ready: true, versionId: NEXT });
  });
  return {
    events,
    operations,
    runWrangler,
    pinActiveSecrets,
    fetcher,
    changeOwner: (versions = [{ version_id: CONCURRENT, percentage: 100 }]) => {
      traffic = versions;
    },
    sourceRead: (read: () => Promise<Record<string, unknown>>) => {
      readSource = read;
    },
    ordinary: () => {
      ordinary = true;
    },
    options: {
      runWrangler,
      pinActiveSecrets,
      fetch: fetcher,
      workerName: 'app',
      message,
      verifyUploader: () => true,
      verifyInheritedSecrets: true,
      requireVersionMetadata: true,
      readinessAttempts: 1,
    },
  };
}

// The bundled uploader rejects locally without an API error code; keep its actual diagnostic.
const LOCAL_DURABLE_MIGRATION_ERROR =
  'This Worker has a pending Durable Object migration, which cannot be applied by `wrangler versions upload`. Durable Object migrations must be applied with `wrangler deploy`. Run `wrangler deploy` to apply the migration, then retry `wrangler versions upload`.';

function secretOnlyDraftVersion() {
  return {
    id: CURRENT,
    annotations: { 'workers/triggered_by': 'secret' },
    resources: {
      bindings: [{ name: 'API_TOKEN', type: 'secret_text' }],
      script: {
        etag: 'draft',
        handlers: ['fetch'],
        last_deployed_from: 'wrangler',
      },
      script_runtime: { usage_model: 'standard', limits: {} },
    },
  };
}

function ok(stdout = ''): CloudflareCommandResult {
  return { stdout, stderr: '', status: 0 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function runner(overrides?: {
  status?: CloudflareCommandResult;
  upload?: CloudflareCommandResult;
  bootstrap?: CloudflareCommandResult;
  activate?: CloudflareCommandResult;
  triggers?: CloudflareCommandResult;
  triggerRollback?: CloudflareCommandResult;
  rollback?: CloudflareCommandResult;
  versions?: CloudflareCommandResult;
}) {
  let deployCalls = 0;
  let triggerCalls = 0;
  let statusCalls = 0;
  let activeVersionId: string | null = CURRENT;
  let deploymentId = 'initial-deployment';
  let deploymentVersions: Array<VersionTraffic> = [{ version_id: CURRENT, percentage: 100 }];
  let uploaded = false;
  return operationFixture((args: Array<string>) => {
    if (args[0] === 'deployments') {
      statusCalls++;
      if (statusCalls === 1 && overrides?.status) {
        if (overrides.status.status !== 0) {
          activeVersionId = null;
          deploymentVersions = [];
        }
        return overrides.status;
      }
      return ok(JSON.stringify({ id: deploymentId, versions: deploymentVersions }));
    }
    if (args[0] === 'versions' && args[1] === 'upload') {
      uploaded = true;
      return (
        overrides?.upload ??
        ok(
          `Worker Version ID: ${NEXT}\nVersion Preview Alias URL: https://ready.example.workers.dev`,
        )
      );
    }
    if (args[0] === 'versions' && args[1] === 'deploy') {
      deployCalls++;
      const result =
        deployCalls === 1 ? (overrides?.activate ?? ok()) : (overrides?.rollback ?? ok());
      if (result.status === 0) {
        deploymentId = `deployment-${deployCalls}`;
        deploymentVersions = args.flatMap((argument) => {
          const matched = argument.match(/^([^@]+)@(\d+(?:\.\d+)?)$/);
          return matched ? [{ version_id: matched[1], percentage: Number(matched[2]) }] : [];
        });
        activeVersionId =
          deploymentVersions.find((version) => version.percentage === 100)?.version_id ?? null;
        return { ...result, data: result.data ?? { id: deploymentId } };
      }
      return result;
    }
    if (args[0] === 'versions' && args[1] === 'list') {
      return (
        overrides?.versions ??
        ok(
          JSON.stringify([
            {
              id: CURRENT,
              number: 1,
              annotations: {
                'workers/message': encodeCloudflareVersionMessage(
                  [],
                  triggersWith({ crons: ['0 * * * *'] }),
                ),
              },
            },
            ...(uploaded ? [{ id: NEXT, number: 2, annotations: {} }] : []),
          ]),
        )
      );
    }
    if (args[0] === 'deploy') {
      const result = overrides?.bootstrap ?? ok();
      if (result.status === 0) {
        activeVersionId =
          `${result.stdout}\n${result.stderr}`.match(
            /(?:Worker|Current) Version ID:\s*([0-9a-f-]+)/i,
          )?.[1] ?? activeVersionId;
        deploymentVersions = activeVersionId
          ? [{ version_id: activeVersionId, percentage: 100 }]
          : [];
      }
      return result;
    }
    if (args[0] === 'triggers') {
      triggerCalls++;
      return triggerCalls === 1
        ? (overrides?.triggers ?? ok())
        : (overrides?.triggerRollback ?? ok());
    }
    if (args[0] === 'queues') {
      return ok();
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`);
  });
}

const TRIGGER_FAILURE: CloudflareCommandResult = {
  stdout: '',
  stderr: 'Queue "jobs" already has a consumer. [code: 11004]',
  status: 1,
};

/** Placeholder Void's secret transport deploys before a Worker exists: no bindings yet. */
function voidZeroBindingPlaceholder() {
  return {
    ...voidSecretDraftVersion(),
    number: 1,
    annotations: { 'workers/message': 'void:secret-draft', 'workers/triggered_by': 'deployment' },
    bindings: [],
    env: {},
  };
}

/**
 * Typed fake that tracks production traffic, so recovery tests assert which version is live at
 * the end instead of matching a substring of some versions.deploy call.
 */
function recoveryActivation(setup: {
  previous: Record<string, unknown>;
  previousSource?: Record<string, unknown>;
  triggers?: Array<CloudflareCommandResult>;
  /** `applied` moves traffic even though the command result is a failure. */
  deploys?: Array<CloudflareCommandResult & { applied?: true }>;
  statusFailsAfter?: 'first-trigger-failure' | 'restore';
  verifyUploaderAfterRestore?: boolean;
  atomic?: boolean;
}) {
  let traffic: Array<VersionTraffic> = [{ version_id: CURRENT, percentage: 100 }];
  let uploaded = false;
  let statusFails = false;
  let restored = false;
  const deploys: Array<Array<string>> = [];
  let triggerCalls = 0;
  const runWrangler = vi.fn(
    async (operation: CloudflareOperation): Promise<CloudflareCommandResult> => {
      switch (operation.type) {
        case 'deployments.status':
          return statusFails
            ? { stdout: '', stderr: 'Cloudflare API unavailable.', status: 1 }
            : { ...ok(), data: { versions: traffic } };
        case 'versions.list':
          return {
            ...ok(),
            data: [
              setup.previous,
              ...(uploaded
                ? [{ id: NEXT, number: 2, annotations: { 'workers/message': 'next' } }]
                : []),
            ],
          };
        case 'versions.view':
          if (operation.includeSource && setup.previousSource) {
            return { ...ok(), data: setup.previousSource };
          }
          return { stdout: '', stderr: 'Version view is unavailable.', status: 1 };
        case 'triggers.clear-workflow-schedules':
          return { ...ok(), data: true };
        case 'versions.upload':
          uploaded = true;
          return {
            ...ok(),
            data: {
              versionId: NEXT,
              previewUrl: `https://${NEXT.slice(0, 8)}-app.example.workers.dev`,
            },
          };
        case 'worker.deploy':
          uploaded = true;
          traffic = [{ version_id: NEXT, percentage: 100 }];
          return {
            ...ok(),
            data: { versionId: NEXT, workersDevUrl: 'https://app.example.workers.dev' },
          };
        case 'versions.deploy': {
          const versions = operation.versions.map(
            ({ versionId, percentage }) => `${versionId}@${percentage}`,
          );
          const planned: CloudflareCommandResult & { applied?: true } =
            setup.deploys?.[deploys.length] ?? ok();
          const { applied, ...result } = planned;
          deploys.push(versions);
          if (result.status === 0 || applied) {
            traffic = operation.versions.map(({ versionId, percentage }) => ({
              version_id: versionId,
              percentage,
            }));
            if (versions.length === 1 && versions[0] === `${CURRENT}@100`) {
              restored = true;
              statusFails ||= setup.statusFailsAfter === 'restore';
            }
          }
          return result;
        }
        case 'triggers.deploy': {
          const result = setup.triggers?.[triggerCalls] ?? ok();
          triggerCalls++;
          statusFails ||= setup.statusFailsAfter === 'first-trigger-failure' && result.status !== 0;
          return result;
        }
        default:
          throw new Error(`Unexpected recovery operation: ${operation.type}`);
      }
    },
  );
  return {
    deploys,
    owner: () => traffic,
    triggerCalls: () => triggerCalls,
    options: {
      runWrangler,
      workerName: 'app',
      message: encodeCloudflareVersionMessage([], triggersWith({ crons: ['*/5 * * * *'] })),
      verifyUploader: () => !(restored && setup.verifyUploaderAfterRestore === false),
      fetch: async () => Response.json({ ready: true }),
      readinessAttempts: 1,
      ...(setup.atomic ? { atomic: true } : {}),
    },
  };
}

const VOID_SCHEMA_2_PREVIOUS = {
  id: CURRENT,
  number: 1,
  annotations: {
    'workers/message': encodeCloudflareVersionMessage([], triggersWith({ crons: ['0 * * * *'] })),
  },
};

/** Every versions.deploy request the argv runner received, as version@percentage lists. */
function deployRequests(runWrangler: ReturnType<typeof runner>): Array<Array<string>> {
  return runWrangler.mock.calls
    .filter(([args]) => args[0] === 'versions' && args[1] === 'deploy')
    .map(([args]) => {
      // Version targets come right after `versions deploy`, before the first flag.
      const end = args.findIndex((argument, index) => index > 1 && argument.startsWith('-'));
      return args.slice(2, end < 0 ? undefined : end);
    });
}

interface VersionTraffic {
  version_id: string;
  percentage: number;
}

/** Production traffic the argv runner holds after the activation finished. */
async function productionTraffic(runWrangler: ReturnType<typeof runner>) {
  const status = await runWrangler({ type: 'deployments.status', workerName: 'my-worker' });
  return (status.data as { versions: Array<VersionTraffic> }).versions;
}

describe('Cloudflare version activation', () => {
  it('pins ordinary revision secrets to the inspected active UUID before upload and readiness', async () => {
    const fixture = sdkDraftActivation();
    fixture.ordinary();
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({ ok: true, versionId: NEXT, previousVersionId: CURRENT });
    expect(fixture.pinActiveSecrets).toHaveBeenCalledExactlyOnceWith(CURRENT, [
      { name: 'TOKEN', type: 'secret_text' },
    ]);
    expect(fixture.events.indexOf('pin')).toBeLessThan(fixture.events.indexOf('upload'));
    expect(fixture.events.indexOf('upload')).toBeLessThan(fixture.events.indexOf('ready'));
    expect(fixture.events.indexOf('ready')).toBeLessThan(fixture.events.indexOf('activate'));
    expect(fixture.operations.filter((op) => op.type === 'versions.upload')).toHaveLength(1);
    expect(
      fixture.operations.some(
        (op) => op.type === 'worker.deploy' || (op.type === 'versions.view' && op.includeSource),
      ),
    ).toBe(false);
  });

  it.each(['refused', 'thrown', 'unreadable', 'wrong-version'] as const)(
    'does not upload an ordinary revision when active-secret pinning is %s',
    async (kind) => {
      const fixture = sdkDraftActivation();
      fixture.ordinary();
      if (kind === 'refused') {
        fixture.pinActiveSecrets.mockResolvedValue(false);
      }
      if (kind === 'thrown') {
        fixture.pinActiveSecrets.mockRejectedValue(new Error('private synthetic pin detail'));
      }
      const original = fixture.runWrangler.getMockImplementation()!;
      if (kind === 'unreadable' || kind === 'wrong-version') {
        fixture.runWrangler.mockImplementation(async (op) =>
          op.type === 'versions.view'
            ? kind === 'unreadable'
              ? { status: 1, stdout: '', stderr: 'private synthetic inspection detail' }
              : {
                  ...ok(),
                  data: { id: CONCURRENT, resources: { bindings: [] } },
                }
            : original(op),
        );
      }
      const result = await activateCloudflareVersion(fixture.options);
      expect(result).toMatchObject({
        ok: false,
        reason:
          kind === 'refused' ? 'inheritance-source-changed' : 'inheritance-source-unavailable',
      });
      expect(JSON.stringify(result)).not.toContain('private synthetic');
      expect(fixture.events).not.toContain('upload');
      expect(fixture.events).not.toContain('publish');
      expect(fixture.fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ name: '', type: 'secret_text' }],
    [{ name: ' TOKEN ', type: 'secret_text' }],
    [
      { name: 'TOKEN', type: 'secret_text' },
      { name: 'TOKEN', type: 'secret_key' },
    ],
  ])('rejects ambiguous active secret names before ordinary upload: %j', async (...bindings) => {
    const fixture = sdkDraftActivation();
    fixture.ordinary();
    const original = fixture.runWrangler.getMockImplementation()!;
    fixture.runWrangler.mockImplementation(async (op) =>
      op.type === 'versions.view'
        ? { ...ok(), data: { id: CURRENT, resources: { bindings } } }
        : original(op),
    );
    expect(await activateCloudflareVersion(fixture.options)).toMatchObject({
      ok: false,
      reason: 'inheritance-source-changed',
    });
    expect(fixture.pinActiveSecrets).not.toHaveBeenCalled();
    expect(fixture.events).not.toContain('upload');
  });

  it.each(['replacement', 'companion'] as const)(
    'refuses ordinary upload when a %s deployment appears during secret pinning',
    async (kind) => {
      const fixture = sdkDraftActivation();
      fixture.ordinary();
      const entered = deferred<void>();
      const release = deferred<boolean>();
      fixture.pinActiveSecrets.mockImplementation(async () => {
        entered.resolve();
        return release.promise;
      });
      const activation = activateCloudflareVersion({
        ...fixture.options,
        accountId: 'test-account',
      });
      await entered.promise;
      fixture.changeOwner(
        kind === 'replacement'
          ? [{ version_id: CONCURRENT, percentage: 100 }]
          : [
              { version_id: CURRENT, percentage: 100 },
              { version_id: CONCURRENT, percentage: 0 },
            ],
      );
      release.resolve(true);
      const result = await activation;
      expect(result).toMatchObject({
        ok: false,
        reason: 'deployment-changed',
        rollback: 'not-needed',
      });
      if (kind === 'companion') {
        expect(result).toHaveProperty('diagnostic', expect.stringContaining(STAGING_GUIDANCE));
      }
      expect(fixture.events).not.toContain('upload');
      expect(fixture.events).not.toContain('publish');
      expect(fixture.fetcher).not.toHaveBeenCalled();
    },
  );

  it('retains ordinary explicit replacement without requiring remote-only secret pinning', async () => {
    const fixture = sdkDraftActivation();
    fixture.ordinary();
    fixture.pinActiveSecrets.mockResolvedValue(false);
    const original = fixture.runWrangler.getMockImplementation()!;
    fixture.runWrangler.mockImplementation(async (op) => {
      if (op.type === 'versions.upload') {
        expect(JSON.parse(readFileSync(op.secretsFilePath!, 'utf8'))).toEqual({
          TOKEN: 'synthetic replacement',
          NEW_SECRET: 'synthetic new secret',
        });
      }
      return original(op);
    });
    expect(
      await activateCloudflareVersion({
        ...fixture.options,
        candidateSecrets: { TOKEN: 'synthetic replacement', NEW_SECRET: 'synthetic new secret' },
      }),
    ).toMatchObject({ ok: true, versionId: NEXT });
    expect(fixture.pinActiveSecrets).not.toHaveBeenCalled();
    expect(fixture.operations.filter((op) => op.type === 'versions.upload')).toHaveLength(1);
  });

  it('keeps an ordinary app without remote secrets on the normal uploader', async () => {
    const fixture = sdkDraftActivation();
    fixture.ordinary();
    fixture.pinActiveSecrets.mockResolvedValue(false);
    const original = fixture.runWrangler.getMockImplementation()!;
    fixture.runWrangler.mockImplementation(async (op) =>
      op.type === 'versions.view'
        ? { ...ok(), data: { id: CURRENT, resources: { bindings: [] } } }
        : original(op),
    );
    expect(await activateCloudflareVersion(fixture.options)).toMatchObject({
      ok: true,
      versionId: NEXT,
    });
    expect(fixture.pinActiveSecrets).not.toHaveBeenCalled();
    expect(fixture.operations.filter((op) => op.type === 'versions.upload')).toHaveLength(1);
    expect(
      fixture.operations.some(
        (op) => op.type === 'worker.deploy' || (op.type === 'versions.view' && op.includeSource),
      ),
    ).toBe(false);
  });

  it('publishes over the placeholder that the secret transport deployed in one request', async () => {
    const draft = apiSecretDraftVersion();
    const fixture = sdkDraftActivation(draft, {
      source: draft.source,
      annotations: draft.annotations,
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({ ok: true, versionId: NEXT, previousVersionId: CURRENT });
    expect(fixture.events.slice(0, 3)).toEqual(['source', 'pin', 'publish']);
    expect(fixture.pinActiveSecrets).toHaveBeenCalledExactlyOnceWith(CURRENT, [
      { name: 'TOKEN', type: 'secret_text' },
    ]);
    expect(fixture.operations.filter((op) => op.type === 'worker.deploy')).toHaveLength(1);
  });

  it.each([
    [
      'application code',
      { modules: [{ ...apiSecretDraftVersion().modules[0], content_base64: 'YXBw' }] },
    ],
    ['another source', { source: 'dash' }],
    [
      'another message',
      {
        annotations: { 'workers/message': 'release', 'workers/triggered_by': 'create_version_api' },
      },
    ],
  ])(
    'does not treat an API-deployed version with %s as the placeholder',
    async (_label, change) => {
      const draft: ReturnType<typeof apiSecretDraftVersion> & { source?: string } = {
        ...apiSecretDraftVersion(),
        ...change,
      };
      const fixture = sdkDraftActivation(draft, {
        source: draft.source,
        annotations: draft.annotations,
      });
      await activateCloudflareVersion(fixture.options);
      expect(fixture.operations.some((op) => op.type === 'worker.deploy')).toBe(false);
      expect(fixture.events).not.toContain('publish');
    },
  );

  it('publishes an exact private SDK draft once, proving secrets and callbacks before readiness', async () => {
    const fixture = sdkDraftActivation({
      ...voidSecretDraftVersion(),
      number: undefined,
      compatibility_date: undefined,
      usage_model: undefined,
    });
    const validateUploadedVersion = vi.fn(async (id: string) => {
      expect(id).toBe(NEXT);
      fixture.events.push('validate');
    });
    const recordVerifiedCandidate = vi.fn(async (id: string, parent: string | null) => {
      expect([id, parent]).toEqual([NEXT, CURRENT]);
      fixture.events.push('checkpoint');
    });
    const result = await activateCloudflareVersion({
      ...fixture.options,
      validateUploadedVersion,
      recordVerifiedCandidate,
    });
    expect(result).toMatchObject({ ok: true, versionId: NEXT, previousVersionId: CURRENT });
    expect(fixture.events.slice(0, 5)).toEqual([
      'source',
      'pin',
      'publish',
      'validate',
      'checkpoint',
    ]);
    expect(fixture.operations.filter((op) => op.type === 'worker.deploy')).toHaveLength(1);
    expect(
      fixture.operations.some(
        (op) => op.type === 'versions.upload' || op.type === 'versions.deploy',
      ),
    ).toBe(false);
    expect(fixture.fetcher).toHaveBeenCalledOnce();
  });

  // A draft Worker from `void secret put` has workers.dev disabled, so its first
  // publish reports a version id without a URL (issue #573).
  function urlLessDraftPublish(
    fixture: ReturnType<typeof sdkDraftActivation>,
    publishedTriggers: Array<Record<string, unknown>> = [],
  ) {
    return vi.fn(async (operation: CloudflareOperation): Promise<CloudflareCommandResult> => {
      if (operation.type === 'triggers.deploy' && operation.configPath) {
        publishedTriggers.push(
          JSON.parse(readFileSync(operation.configPath, 'utf8')) as Record<string, unknown>,
        );
      }
      const result = await fixture.runWrangler(operation);
      return operation.type === 'worker.deploy' ? { ...result, data: { versionId: NEXT } } : result;
    });
  }

  it.each([true, false])(
    'looks up the account subdomain when a draft publish reports no URL (atomic=%s)',
    async (atomic) => {
      const fixture = sdkDraftActivation();
      const publishedTriggers: Array<Record<string, unknown>> = [];
      const resolveWorkersDevSubdomain = vi.fn(async () => ({
        ok: true as const,
        subdomain: 'example',
      }));
      const result = await activateCloudflareVersion({
        ...fixture.options,
        runWrangler: urlLessDraftPublish(fixture, publishedTriggers),
        atomic,
        resolveWorkersDevSubdomain,
      });
      expect(result.ok ? null : result.reason).toBeNull();
      expect(result).toMatchObject({
        ok: true,
        versionId: NEXT,
        previousVersionId: CURRENT,
        previewUrl: 'https://app.example.workers.dev',
        workersDevSubdomain: 'example',
      });
      expect(resolveWorkersDevSubdomain).toHaveBeenCalledOnce();
      expect(fixture.events).toEqual(['source', 'pin', 'publish', 'triggers', 'ready']);
      expect(publishedTriggers).toMatchObject([{ workers_dev: true }]);
      expect(fixture.fetcher).toHaveBeenCalledOnce();
    },
  );

  // The CLI marks traffic settings that the config leaves unset as preserved.
  // Most projects do not set workers_dev, so this is the usual message.
  it.each([true, false])(
    'looks up the account subdomain for the CLI message that preserves unset traffic (atomic=%s)',
    async (atomic) => {
      const fixture = sdkDraftActivation();
      const publishedTriggers: Array<Record<string, unknown>> = [];
      const resolveWorkersDevSubdomain = vi.fn(async () => ({
        ok: true as const,
        subdomain: 'example',
      }));
      const result = await activateCloudflareVersion({
        ...fixture.options,
        message: encodeCloudflareVersionMessage(
          [],
          triggersWith({
            preserveWorkersDev: true,
            preservePreviewUrls: true,
            preserveRoutes: true,
          }),
        ),
        runWrangler: urlLessDraftPublish(fixture, publishedTriggers),
        atomic,
        resolveWorkersDevSubdomain,
      });
      expect(result.ok ? null : result.reason).toBeNull();
      expect(result).toMatchObject({ ok: true, previewUrl: 'https://app.example.workers.dev' });
      expect(resolveWorkersDevSubdomain).toHaveBeenCalledOnce();
      expect(publishedTriggers).toMatchObject([{ workers_dev: true }]);
    },
  );

  it('sends Access headers only to the FedRAMP High workers.dev host from the lookup', async () => {
    const fixture = sdkDraftActivation();
    const probes: Array<{ url: string; secret: string | null }> = [];
    const result = await activateCloudflareVersion({
      ...fixture.options,
      runWrangler: urlLessDraftPublish(fixture),
      atomic: true,
      readinessHeaders: {
        'CF-Access-Client-Id': 'synthetic.access',
        'CF-Access-Client-Secret': 'synthetic-secret',
      },
      resolveWorkersDevSubdomain: async () => ({ ok: true, subdomain: 'example.fed' }),
      fetch: async (url, init) => {
        probes.push({
          url: String(url),
          secret: new Headers(init?.headers).get('cf-access-client-secret'),
        });
        return Response.json({ ready: true, versionId: NEXT });
      },
    });
    expect(result).toMatchObject({
      ok: true,
      previewUrl: 'https://app.example.fed.workers.dev',
      workersDevSubdomain: 'example.fed',
    });
    expect(probes).toEqual([
      { url: 'https://app.example.fed.workers.dev/__void/ready', secret: 'synthetic-secret' },
    ]);
  });

  it.each([
    { atomic: true, outcome: 'unavailable' },
    { atomic: false, outcome: 'unavailable' },
    { atomic: true, outcome: 'thrown' },
  ] as const)(
    'stops before triggers when no workers.dev URL is known (atomic=$atomic, $outcome)',
    async ({ atomic, outcome }) => {
      const fixture = sdkDraftActivation();
      const resolveWorkersDevSubdomain = vi.fn(async () => {
        if (outcome === 'thrown') {
          throw new Error('synthetic lookup failure');
        }
        return { ok: false as const, reason: 'unavailable' as const };
      });
      const result = await activateCloudflareVersion({
        ...fixture.options,
        runWrangler: urlLessDraftPublish(fixture),
        atomic,
        resolveWorkersDevSubdomain,
      });
      expect(result).toEqual({
        ok: false,
        reason: atomic ? 'atomic-output-invalid' : 'bootstrap-output-invalid',
        versionId: NEXT,
        previousVersionId: CURRENT,
        workersDev: true,
      });
      expect(fixture.events).not.toContain('triggers');
      expect(fixture.fetcher).not.toHaveBeenCalled();
    },
  );

  it('reports an uploader change that the lookup detects', async () => {
    const fixture = sdkDraftActivation();
    const result = await activateCloudflareVersion({
      ...fixture.options,
      runWrangler: urlLessDraftPublish(fixture),
      atomic: true,
      resolveWorkersDevSubdomain: async () => ({ ok: false, reason: 'uploader-changed' }),
    });
    expect(result).toEqual({
      ok: false,
      reason: 'uploader-changed',
      versionId: NEXT,
      previousVersionId: CURRENT,
      rollback: 'unsafe',
    });
    expect(fixture.events).not.toContain('triggers');
    expect(fixture.fetcher).not.toHaveBeenCalled();
  });

  it('does not look up the account subdomain after the uploader changes', async () => {
    const fixture = sdkDraftActivation();
    const resolveWorkersDevSubdomain = vi.fn(async () => ({
      ok: true as const,
      subdomain: 'example',
    }));
    const result = await activateCloudflareVersion({
      ...fixture.options,
      runWrangler: urlLessDraftPublish(fixture),
      atomic: true,
      verifyUploader: () => !fixture.events.includes('publish'),
      resolveWorkersDevSubdomain,
    });
    expect(result).toEqual({
      ok: false,
      reason: 'uploader-changed',
      versionId: NEXT,
      previousVersionId: CURRENT,
      rollback: 'unsafe',
    });
    expect(resolveWorkersDevSubdomain).not.toHaveBeenCalled();
    expect(fixture.events).not.toContain('triggers');
  });

  it.each([
    { label: 'workers.dev is off', options: { message: noWorkersDevMessage() } },
    { label: 'a subdomain is configured', options: { workersDevSubdomain: 'example' } },
    { label: 'triggers are preserved', options: { preserveTriggers: true } },
    { label: 'the snapshot is preserved', options: { message: preservedTriggerMessage() } },
  ])('does not look up the account subdomain when $label', async ({ options }) => {
    const fixture = sdkDraftActivation();
    const resolveWorkersDevSubdomain = vi.fn(async () => ({
      ok: true as const,
      subdomain: 'other',
    }));
    const result = await activateCloudflareVersion({
      ...fixture.options,
      runWrangler: urlLessDraftPublish(fixture),
      atomic: true,
      ...options,
      resolveWorkersDevSubdomain,
    });
    expect(resolveWorkersDevSubdomain).not.toHaveBeenCalled();
    if ('workersDevSubdomain' in options) {
      expect(result).toMatchObject({ ok: true, previewUrl: 'https://app.example.workers.dev' });
    } else {
      expect(result).toMatchObject({ ok: false, reason: 'atomic-output-invalid' });
    }
  });

  it('does not look up the account subdomain when the publish reports a URL', async () => {
    const fixture = sdkDraftActivation();
    const resolveWorkersDevSubdomain = vi.fn(async () => ({
      ok: true as const,
      subdomain: 'other',
    }));
    expect(
      await activateCloudflareVersion({ ...fixture.options, resolveWorkersDevSubdomain }),
    ).toMatchObject({ ok: true, previewUrl: 'https://app.example.workers.dev' });
    expect(resolveWorkersDevSubdomain).not.toHaveBeenCalled();
  });

  it('does not overwrite a deployment that changed during immutable draft source inspection', async () => {
    const fixture = sdkDraftActivation();
    const entered = deferred<void>(),
      release = deferred<Record<string, unknown>>();
    fixture.sourceRead(() => {
      entered.resolve();
      return release.promise;
    });
    const activation = activateCloudflareVersion(fixture.options);
    await entered.promise;
    fixture.changeOwner();
    release.resolve(voidSecretDraftVersion());
    expect(await activation).toMatchObject({
      ok: false,
      reason: 'deployment-changed',
      activeVersionId: CONCURRENT,
    });
    expect(
      fixture.operations.some((op) =>
        ['worker.deploy', 'versions.upload', 'versions.deploy', 'triggers.deploy'].includes(
          op.type,
        ),
      ),
    ).toBe(false);
    expect(fixture.fetcher).not.toHaveBeenCalled();
  });

  it('refuses extra zero-percent traffic before publishing a draft', async () => {
    const fixture = sdkDraftActivation();
    fixture.sourceRead(async () => {
      fixture.changeOwner([
        { version_id: CURRENT, percentage: 100 },
        { version_id: CONCURRENT, percentage: 0 },
      ]);
      return voidSecretDraftVersion();
    });
    expect(await activateCloudflareVersion(fixture.options)).toMatchObject({
      ok: false,
      reason: 'deployment-changed',
    });
    expect(fixture.events).not.toContain('publish');
  });

  it.each(['missing', 'refused', 'unreadable', 'failed'] as const)(
    'refuses %s required secret pinning before publishing an SDK draft',
    async (kind) => {
      const fixture = sdkDraftActivation();
      if (kind === 'refused') {
        fixture.pinActiveSecrets.mockResolvedValue(false);
      }
      if (kind === 'failed') {
        fixture.pinActiveSecrets.mockRejectedValue(new Error('private synthetic pin detail'));
      }
      const original = fixture.runWrangler.getMockImplementation()!;
      if (kind === 'unreadable') {
        fixture.runWrangler.mockImplementation(async (op) =>
          op.type === 'versions.view' && !op.includeSource
            ? { status: 1, stdout: '', stderr: 'synthetic failure' }
            : original(op),
        );
      }
      const result = await activateCloudflareVersion({
        ...fixture.options,
        pinActiveSecrets: kind === 'missing' ? undefined : fixture.pinActiveSecrets,
      });
      expect(result).toMatchObject({
        ok: false,
        reason:
          kind === 'refused' ? 'inheritance-source-changed' : 'inheritance-source-unavailable',
      });
      expect(fixture.events).not.toContain('publish');
      expect(fixture.fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    { bindings: [] },
    { bindings: [{ name: 'OTHER', type: 'secret_text' }] },
    { bindings: [{ name: 'TOKEN', type: 'secret_key' }] },
    {
      bindings: [
        { name: 'TOKEN', type: 'secret_text' },
        { name: 'TOKEN', type: 'secret_text' },
      ],
    },
  ])('refuses active secrets that contradict the immutable SDK draft: %j', async ({ bindings }) => {
    const fixture = sdkDraftActivation();
    const original = fixture.runWrangler.getMockImplementation()!;
    fixture.runWrangler.mockImplementation(async (op) =>
      op.type === 'versions.view' && !op.includeSource
        ? { ...ok(), data: { id: CURRENT, resources: { bindings } } }
        : original(op),
    );
    expect(await activateCloudflareVersion(fixture.options)).toMatchObject({
      ok: false,
      reason: 'inheritance-source-changed',
    });
    expect(fixture.pinActiveSecrets).not.toHaveBeenCalled();
    expect(fixture.events).not.toContain('publish');
    expect(fixture.fetcher).not.toHaveBeenCalled();
  });

  it('honors a refused active-secret pin for an atomic existing app', async () => {
    const fixture = sdkDraftActivation();
    fixture.ordinary();
    fixture.pinActiveSecrets.mockResolvedValue(false);
    expect(await activateCloudflareVersion({ ...fixture.options, atomic: true })).toMatchObject({
      ok: false,
      reason: 'inheritance-source-changed',
    });
    expect(fixture.events).not.toContain('publish');
  });

  it.each(['validation', 'checkpoint'] as const)(
    'reports a published UUID and stops triggers/readiness after %s fails',
    async (stage) => {
      const fixture = sdkDraftActivation();
      const validateUploadedVersion = vi.fn(async () => {
        if (stage === 'validation') {
          throw new Error('private synthetic detail');
        }
      });
      const recordVerifiedCandidate = vi.fn(async () => {
        throw new Error('private synthetic detail');
      });
      const result = await activateCloudflareVersion({
        ...fixture.options,
        validateUploadedVersion,
        recordVerifiedCandidate,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'bootstrap-failed',
        versionId: NEXT,
        rollback: 'unavailable',
      });
      expect(result.ok ? '' : result.diagnostic).toContain(NEXT);
      expect(result.ok ? '' : result.diagnostic).not.toContain('private synthetic detail');
      expect(fixture.events).toContain('publish');
      expect(fixture.events).not.toContain('triggers');
      expect(fixture.fetcher).not.toHaveBeenCalled();
      expect(recordVerifiedCandidate).toHaveBeenCalledTimes(stage === 'validation' ? 0 : 1);
    },
  );

  it('does not record a checkpoint or publish triggers after validation observes a newer owner', async () => {
    const fixture = sdkDraftActivation();
    const recordVerifiedCandidate = vi.fn();
    const result = await activateCloudflareVersion({
      ...fixture.options,
      validateUploadedVersion: async () => {
        fixture.changeOwner();
      },
      recordVerifiedCandidate,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'deployment-changed',
      activeVersionId: CONCURRENT,
    });
    expect(recordVerifiedCandidate).not.toHaveBeenCalled();
    expect(fixture.events).not.toContain('triggers');
    expect(fixture.fetcher).not.toHaveBeenCalled();
  });

  it('retains preview-first activation for a secret-triggered real app', async () => {
    const fixture = sdkDraftActivation({
      ...voidSecretDraftVersion(),
      modules: [
        {
          ...voidSecretDraftVersion().modules[0],
          content_base64: (Buffer as BufferConstructor)
            .from('export default { fetch() { return new Response("real app"); } };')
            .toString('base64'),
        },
      ],
    });
    expect(await activateCloudflareVersion(fixture.options)).toMatchObject({
      ok: true,
      versionId: NEXT,
    });
    expect(fixture.events).not.toContain('publish');
    expect(fixture.events).toContain('upload');
  });

  it('does not inspect source or bootstrap an ordinary version', async () => {
    const fixture = sdkDraftActivation();
    fixture.ordinary();
    expect(await activateCloudflareVersion(fixture.options)).toMatchObject({
      ok: true,
      versionId: NEXT,
    });
    expect(fixture.events).not.toContain('source');
    expect(fixture.events).not.toContain('publish');
  });

  it('never uses the draft bootstrap to bypass an explicit preview requirement', async () => {
    const fixture = sdkDraftActivation();
    expect(
      await activateCloudflareVersion({ ...fixture.options, requirePreviewForReadiness: true }),
    ).toMatchObject({ ok: true });
    expect(fixture.events).not.toContain('publish');
    expect(fixture.events).toContain('upload');
  });

  it('publishes explicitly atomic Durable Object deployments without a candidate stage', async () => {
    const runWrangler = runner({
      bootstrap: ok(`Worker Version ID: ${NEXT}\nhttps://my-worker.example.workers.dev`),
    });
    const result = await activateCloudflareVersion({
      runWrangler,
      workerName: 'my-worker',
      verifyUploader: () => true,
      verifyInheritedSecrets: true,
      atomic: true,
      workersDevSubdomain: 'example',
      message: encodeCloudflareVersionMessage([]),
      fetch: async () => Response.json({ ready: true }),
    });
    expect(result).toMatchObject({
      ok: true,
      versionId: NEXT,
      previousVersionId: CURRENT,
      trafficConfig: { workers_dev: true },
    });
    expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'deploy')).toHaveLength(1);
    expect(
      runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'upload'),
    ).toBe(false);
    expect(
      runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'deploy'),
    ).toBe(false);
  });

  it.each(['atomic publication', 'readiness staging', 'activation'] as const)(
    'explains the staging pair before %s',
    async (gate) => {
      const base = runner(
        gate === 'readiness staging' ? { upload: ok(`Worker Version ID: ${NEXT}`) } : {},
      );
      let statuses = 0;
      const runWrangler = operationFixture((args: Array<string>) =>
        args[0] === 'deployments' && ++statuses === 2
          ? ok(JSON.stringify(STAGING_PAIR))
          : base(args),
      );
      const result = await activateCloudflareVersion({
        runWrangler,
        accountId: 'test-account',
        workerName: 'my-worker',
        verifyUploader: () => true,
        atomic: gate === 'atomic publication',
        workersDevSubdomain: 'example',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'deployment-changed',
        diagnostic: expect.stringContaining(STAGING_GUIDANCE),
      });
      expect(deployRequests(runWrangler)).toEqual([]);
      expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(false);
    },
  );

  it('pins active secrets for atomic publication when the active version is the latest', async () => {
    const base = runner({
      bootstrap: ok(`Worker Version ID: ${NEXT}\nhttps://my-worker.example.workers.dev`),
    });
    const runWrangler = operationFixture((args: Array<string>) =>
      args[0] === 'versions' && args[1] === 'view'
        ? ok(
            JSON.stringify({
              id: CURRENT,
              resources: { bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }] },
            }),
          )
        : base(args),
    );
    const pinActiveSecrets = vi.fn().mockResolvedValue(true);
    const result = await activateCloudflareVersion({
      runWrangler,
      workerName: 'my-worker',
      verifyUploader: () => true,
      verifyInheritedSecrets: true,
      pinActiveSecrets,
      atomic: true,
      workersDevSubdomain: 'example',
      message: encodeCloudflareVersionMessage([]),
      fetch: async () => Response.json({ ready: true }),
    });
    expect(result).toMatchObject({ ok: true, versionId: NEXT });
    expect(pinActiveSecrets).toHaveBeenCalledWith(CURRENT, [
      { name: 'AUTH_SECRET', type: 'secret_text' },
    ]);
  });
  it('returns the Cloudflare error when zero-percent staging fails', async () => {
    const runWrangler = runner({
      upload: ok(`Worker Version ID: ${NEXT}`),
      activate: {
        status: 1,
        stdout: '',
        stderr: `[ERROR] Invalid deployment: version depends on Durable Object migration fate-live-v1, but the current deployment is using live-v1. [code: 10210]`,
      },
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'example',
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'readiness-staging-failed',
      cloudflareErrorCode: 10_210,
      diagnostic: expect.stringContaining('Durable Object migration fate-live-v1'),
    });
  });
  it('shares the initial version snapshot while rechecking inheritance after upload', async () => {
    const runWrangler = runner();
    const result = await activateCloudflareVersion({
      runWrangler,
      workerName: 'my-worker',
      verifyUploader: () => true,
      verifyInheritedSecrets: true,
      message: encodeCloudflareVersionMessage([], triggersWith()),
      fetch: async () => Response.json({ ready: true }),
    });
    expect(result).toMatchObject({ ok: true, versionId: NEXT });
    const commands = runWrangler.mock.calls.map(([args]) => args.slice(0, 2).join(' '));
    expect(commands.filter((command) => command === 'versions list')).toHaveLength(2);
    expect(commands.indexOf('versions list')).toBeLessThan(commands.indexOf('versions upload'));
    expect(commands.lastIndexOf('versions list')).toBeGreaterThan(
      commands.indexOf('versions upload'),
    );
    expect(commands.filter((command) => command === 'deployments status')).toHaveLength(4);
  });

  it.each([
    { firstRead: 'unavailable', outcome: 'recovers' },
    { firstRead: 'unavailable', outcome: 'exhausted' },
    { firstRead: 'unavailable', outcome: 'concurrent' },
    { firstRead: 'unavailable', outcome: 'uploader-changed' },
    { firstRead: 'stale', outcome: 'recovers' },
    { firstRead: 'stale', outcome: 'exhausted' },
    { firstRead: 'stale', outcome: 'concurrent' },
    { firstRead: 'stale', outcome: 'uploader-changed' },
    { firstRead: 'different', outcome: 'concurrent' },
  ] as const)(
    'bounds retries of a $firstRead post-upload version list ($outcome)',
    async ({ firstRead, outcome }) => {
      const base = runner();
      let uploaded = false;
      let reads = 0;
      let uploaderVerified = true;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'upload') {
          uploaded = true;
        }
        if (args[0] === 'versions' && args[1] === 'list' && uploaded) {
          reads++;
          if (reads === 1 || outcome === 'exhausted') {
            if (firstRead === 'unavailable') {
              return { status: 1, stdout: '', stderr: 'Version list temporarily unavailable' };
            }
            if (firstRead === 'stale') {
              return ok(JSON.stringify([{ id: CURRENT, number: 1 }]));
            }
          }
          if (outcome === 'concurrent') {
            return ok(
              JSON.stringify([
                { id: CURRENT, number: 1 },
                { id: NEXT, number: 2 },
                { id: CONCURRENT, number: 3 },
              ]),
            );
          }
        }
        return base(args);
      });
      const sleep = vi.fn(async () => {
        if (outcome === 'uploader-changed') {
          uploaderVerified = false;
        }
      });
      const result = await activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => uploaderVerified,
        verifyInheritedSecrets: true,
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch: async () => Response.json({ ready: true }),
        sleep,
      });
      expect(result).toMatchObject(
        outcome === 'recovers'
          ? { ok: true, versionId: NEXT }
          : {
              ok: false,
              reason:
                outcome === 'exhausted'
                  ? 'inheritance-source-unavailable'
                  : outcome === 'concurrent'
                    ? 'inheritance-source-changed'
                    : 'uploader-changed',
            },
      );
      // A failed read gets two quick retries. A stale one waits out the whole schedule.
      const exhaustedDelays =
        firstRead === 'stale'
          ? STALE_VERSION_HISTORY_DELAYS_MS
          : STALE_VERSION_HISTORY_DELAYS_MS.slice(0, 2);
      expect(reads).toBe(
        outcome === 'exhausted'
          ? 1 + exhaustedDelays.length
          : outcome === 'uploader-changed' || firstRead === 'different'
            ? 1
            : 2,
      );
      expect(sleep.mock.calls).toEqual(
        outcome === 'exhausted'
          ? exhaustedDelays.map((delay) => [delay])
          : firstRead === 'different'
            ? []
            : [[STALE_VERSION_HISTORY_DELAYS_MS[0]]],
      );
      expect(runWrangler.mock.calls.filter(([args]) => args[1] === 'upload')).toHaveLength(1);
      expect(runWrangler.mock.calls.some(([args]) => args[1] === 'deploy')).toBe(
        outcome === 'recovers',
      );
    },
  );

  it.each([
    { read: 'older', outcome: 'recovers' },
    { read: 'older', outcome: 'exhausted' },
    { read: 'deleted', outcome: 'changed' },
    { read: 'recreated', outcome: 'changed' },
  ] as const)(
    'waits for an older post-upload snapshot but not a $read Worker ($outcome)',
    async ({ read, outcome }) => {
      const PREVIOUS = '44444444-4444-4444-8444-444444444444';
      const base = runner();
      let uploaded = false;
      let reads = 0;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'upload') {
          uploaded = true;
        }
        if (args[0] === 'versions' && args[1] === 'list') {
          if (!uploaded) {
            return ok(
              JSON.stringify([
                { id: PREVIOUS, number: 1 },
                { id: CURRENT, number: 2 },
              ]),
            );
          }
          reads++;
          if (read === 'deleted') {
            return { stdout: '', stderr: 'Worker not found. [code: 10007]', status: 1 };
          }
          if (read === 'recreated') {
            return ok(
              JSON.stringify([
                { id: CONCURRENT, number: 1 },
                { id: NEXT, number: 2 },
              ]),
            );
          }
          return ok(
            JSON.stringify(
              reads === 1 || outcome === 'exhausted'
                ? [{ id: PREVIOUS, number: 1 }]
                : [
                    { id: PREVIOUS, number: 1 },
                    { id: CURRENT, number: 2 },
                    { id: NEXT, number: 3 },
                  ],
            ),
          );
        }
        return base(args);
      });
      const sleep = vi.fn(async () => {});
      const result = await activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch: async () => Response.json({ ready: true }),
        sleep,
      });
      expect(result).toMatchObject(
        outcome === 'recovers'
          ? { ok: true, versionId: NEXT }
          : {
              ok: false,
              reason:
                outcome === 'exhausted'
                  ? 'inheritance-source-unavailable'
                  : 'inheritance-source-changed',
            },
      );
      expect(sleep.mock.calls).toEqual(
        outcome === 'recovers'
          ? [[STALE_VERSION_HISTORY_DELAYS_MS[0]]]
          : outcome === 'exhausted'
            ? STALE_VERSION_HISTORY_DELAYS_MS.map((delay) => [delay])
            : [],
      );
    },
  );

  it('fails at once on a post-upload list that disagrees with the baseline about a version', async () => {
    const base = runner();
    let uploaded = false;
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'upload') {
        uploaded = true;
      }
      if (args[0] === 'versions' && args[1] === 'list' && uploaded) {
        // Lower than the baseline, but number 1 names another version: a different history.
        return ok(JSON.stringify([{ id: CONCURRENT, number: 1 }]));
      }
      return base(args);
    });
    const sleep = vi.fn(async () => {});
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch: async () => Response.json({ ready: true }),
        sleep,
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'inheritance-source-changed' });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('reads production again only after a wait for a lagging list, not a quick retry', async () => {
    const statusReads = async (firstRead: 'unavailable' | 'stale') => {
      const base = runner();
      let uploaded = false;
      let reads = 0;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'upload') {
          uploaded = true;
        }
        if (args[0] === 'versions' && args[1] === 'list' && uploaded && ++reads === 1) {
          return firstRead === 'stale'
            ? ok(JSON.stringify([{ id: CURRENT, number: 1 }]))
            : { status: 1, stdout: '', stderr: 'Version list temporarily unavailable' };
        }
        return base(args);
      });
      const result = await activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch: async () => Response.json({ ready: true }),
        sleep: async () => {},
      });
      expect(result).toMatchObject({ ok: true, versionId: NEXT });
      return runWrangler.mock.calls.filter(
        ([args]) => args.slice(0, 2).join(' ') === 'deployments status',
      ).length;
    };
    // The same count as a deploy with no retry (see the shared snapshot test), plus one re-read
    // after the wait for a stale list.
    expect(await statusReads('unavailable')).toBe(4);
    expect(await statusReads('stale')).toBe(5);
  });

  it('reports a post-upload wait that starts after a failed read', async () => {
    const base = runner();
    let uploaded = false;
    let reads = 0;
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'upload') {
        uploaded = true;
      }
      if (args[0] === 'versions' && args[1] === 'list' && uploaded) {
        reads++;
        if (reads === 1) {
          return { status: 1, stdout: '', stderr: 'Version list temporarily unavailable' };
        }
        if (reads === 2) {
          return ok(JSON.stringify([{ id: CURRENT, number: 1 }]));
        }
      }
      return base(args);
    });
    const onProgress = vi.fn();
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch: async () => Response.json({ ready: true }),
        sleep: async () => {},
        onProgress,
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT });
    expect(onProgress).toHaveBeenCalledWith(
      "Waiting for Cloudflare's Worker version list to catch up...",
    );
  });

  it.each([
    { outcome: 'present' },
    { outcome: 'recovers' },
    { outcome: 'exhausted' },
    { outcome: 'uploader-changed' },
  ] as const)(
    'waits for a stale version list to show the active version before upload ($outcome)',
    async ({ outcome }) => {
      const base = runner();
      let uploaded = false;
      let reads = 0;
      let uploaderVerified = true;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'upload') {
          uploaded = true;
        }
        if (args[0] === 'versions' && args[1] === 'list' && !uploaded) {
          reads++;
          // The version list has not caught up with the write that made CURRENT active.
          const behind = outcome === 'exhausted' || outcome === 'uploader-changed' || reads <= 2;
          if (outcome !== 'present' && behind) {
            return ok(JSON.stringify([{ id: CONCURRENT, number: 0 }]));
          }
        }
        if (args[0] === 'versions' && args[1] === 'view' && args[2] === CURRENT) {
          // CURRENT is newer than everything the stale list shows.
          return ok(JSON.stringify({ id: CURRENT, number: 1 }));
        }
        return base(args);
      });
      const sleep = vi.fn(async () => {
        if (outcome === 'uploader-changed') {
          uploaderVerified = false;
        }
      });
      const delays = [10, 20, 30];
      const result = await activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => uploaderVerified,
        expectedPreviousVersionId: CURRENT,
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch: async () => Response.json({ ready: true }),
        sleep,
        versionHistoryRetryDelaysMs: delays,
      });
      expect(result).toMatchObject(
        outcome === 'present' || outcome === 'recovers'
          ? { ok: true, versionId: NEXT }
          : {
              ok: false,
              reason:
                outcome === 'exhausted' ? 'inheritance-source-unavailable' : 'uploader-changed',
            },
      );
      expect(sleep.mock.calls).toEqual(
        outcome === 'present'
          ? []
          : outcome === 'recovers'
            ? [[10], [20]]
            : outcome === 'exhausted'
              ? [[10], [20], [30]]
              : [[10]],
      );
      expect(reads).toBe(
        outcome === 'present' ? 1 : outcome === 'recovers' ? 3 : outcome === 'exhausted' ? 4 : 1,
      );
      // The wait happens before the upload, so a version list that never catches up uploads nothing.
      expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(
        outcome === 'present' || outcome === 'recovers',
      );
    },
  );

  it.each([
    { phase: 'before', failure: 'overlap', outcome: 'recovers' },
    { phase: 'before', failure: 'overlap', outcome: 'exhausted' },
    { phase: 'before', failure: 'other', outcome: 'exhausted' },
    { phase: 'after', failure: 'overlap', outcome: 'recovers' },
    { phase: 'after', failure: 'overlap', outcome: 'exhausted' },
    { phase: 'after', failure: 'other', outcome: 'exhausted' },
  ] as const)(
    'retries a version list whose pages overlapped on the stale-list schedule ($phase upload, $failure failure, $outcome)',
    async ({ phase, failure, outcome }) => {
      const base = runner();
      let uploaded = false;
      let reads = 0;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'upload') {
          uploaded = true;
        }
        if (args[0] === 'versions' && args[1] === 'list' && uploaded === (phase === 'after')) {
          reads++;
          if (outcome === 'exhausted' || reads <= 2) {
            return failure === 'overlap'
              ? {
                  status: 1,
                  stdout: '',
                  stderr: 'The Cloudflare Worker version history changed during inspection.',
                  failure: 'version-history-changed',
                }
              : { status: 1, stdout: '', stderr: 'Version list rejected' };
          }
        }
        return base(args);
      });
      const sleep = vi.fn(async (_milliseconds: number) => {});
      const delays = [10, 20, 30];
      const result = await activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        ...(phase === 'before'
          ? { expectedPreviousVersionId: CURRENT }
          : { verifyInheritedSecrets: true }),
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch: async () => Response.json({ ready: true }),
        sleep,
        versionHistoryRetryDelaysMs: delays,
      });
      expect(result).toMatchObject(
        outcome === 'recovers'
          ? { ok: true, versionId: NEXT }
          : { ok: false, reason: 'inheritance-source-unavailable' },
      );
      // Only the overlap failure waits the whole schedule. Any other failure stops at once before
      // the upload and keeps its two quick retries after it.
      const waits =
        outcome === 'recovers'
          ? delays.slice(0, 2)
          : failure === 'overlap'
            ? delays
            : phase === 'before'
              ? []
              : delays.slice(0, 2);
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual(waits);
      expect(reads).toBe(1 + waits.length);
      expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(
        outcome === 'recovers' || phase === 'after',
      );
    },
  );

  it('does not upload on a direct deploy if the version list never catches up', async () => {
    const base = runner();
    const runWrangler = operationFixture((args: Array<string>) =>
      args[0] === 'versions' && args[1] === 'list'
        ? ok(JSON.stringify([{ id: CONCURRENT, number: 0 }]))
        : args[0] === 'versions' && args[1] === 'view'
          ? ok(JSON.stringify({ id: args[2], number: 1, resources: { bindings: [] } }))
          : base(args),
    );
    const sleep = vi.fn(async (_milliseconds: number) => {});
    const onProgress = vi.fn();
    const result = await activateCloudflareVersion({
      runWrangler,
      workerName: 'my-worker',
      verifyUploader: () => true,
      verifyInheritedSecrets: true,
      message: encodeCloudflareVersionMessage([], triggersWith()),
      sleep,
      onProgress,
    });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
    expect(result).toMatchObject({ ok: false, reason: 'inheritance-source-unavailable' });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([...STALE_VERSION_HISTORY_DELAYS_MS]);
    const totalMs = STALE_VERSION_HISTORY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(totalMs).toBeGreaterThanOrEqual(5 * 60_000);
    expect(totalMs).toBeLessThan(6 * 60_000);
    expect(onProgress).toHaveBeenCalledWith(
      "Waiting for Cloudflare's Worker version list to catch up...",
    );
  });

  it('retains a verified handoff upload when status fails after waiting for the list', async () => {
    const base = runner();
    let uploads = 0;
    let staleList = false;
    let failStatus = false;
    const history = [{ id: CURRENT, number: 1 }];
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'deployments' && failStatus) {
        failStatus = false;
        return { status: 1, stdout: '', stderr: 'Cloudflare status is temporarily unavailable' };
      }
      if (args[0] === 'versions' && args[1] === 'list') {
        if (staleList) {
          staleList = false;
          failStatus = true;
          return ok(JSON.stringify(history.slice(0, -1)));
        }
        return ok(JSON.stringify(history));
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        const versionId = uploads++ === 0 ? NEXT : CONCURRENT;
        history.push({ id: versionId, number: history.length + 1 });
        staleList = uploads === 1;
        return ok(
          `Worker Version ID: ${versionId}\nVersion Preview URL: https://${versionId.slice(0, 8)}-my-worker.example.workers.dev`,
        );
      }
      return base(args);
    });
    const candidateIds: Array<string> = [];
    const options = {
      runWrangler,
      workerName: 'my-worker',
      message: preservedTriggerMessage(),
      verifyUploader: () => true,
      verifyInheritedSecrets: true,
      expectedPreviousVersionId: CURRENT,
      preserveTriggers: true,
      validateUploadedVersion: async (versionId: string) => {
        expect(versionId).toBe(history.at(-1)?.id);
      },
      recordVerifiedCandidate: (versionId: string, parentVersionId: string | null) => {
        expect(parentVersionId).toBe(CURRENT);
        candidateIds.push(versionId);
      },
      fetch: async () => Response.json({ ready: true }),
      sleep: async () => {},
    };

    expect(await activateCloudflareVersion(options)).toMatchObject({
      ok: false,
      reason: 'status-failed',
      versionId: NEXT,
      rollback: 'not-needed',
    });
    expect(candidateIds).toEqual([NEXT]);
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'deploy')).toBe(false);

    expect(
      await activateCloudflareVersion({
        ...options,
        trustedInheritanceVersionIds: [...candidateIds],
      }),
    ).toMatchObject({ ok: true, versionId: CONCURRENT });
    expect(candidateIds).toEqual([NEXT, CONCURRENT]);
  });

  it.each([
    { phase: 'before', change: 'rollback' },
    { phase: 'after', change: 'rollback' },
    { phase: 'before', change: 'staging pair' },
    { phase: 'after', change: 'staging pair' },
  ] as const)(
    'stops without saving a candidate when a $change appears during the version list wait ($phase upload)',
    async ({ phase, change }) => {
      const base = runner();
      let uploaded = false;
      let ownerChanged = false;
      let reads = 0;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'upload') {
          uploaded = true;
        }
        if (args[0] === 'deployments' && ownerChanged) {
          return ok(
            JSON.stringify(
              change === 'staging pair'
                ? STAGING_PAIR
                : { versions: [{ version_id: CONCURRENT, percentage: 100 }] },
            ),
          );
        }
        if (args[0] === 'versions' && args[1] === 'list' && uploaded === (phase === 'after')) {
          reads++;
          if (reads === 1) {
            // Before the upload the list trails the write that made CURRENT active. After it, the
            // list still shows the exact pre-upload history.
            return ok(
              JSON.stringify(
                phase === 'before' ? [{ id: CONCURRENT, number: 0 }] : [{ id: CURRENT, number: 1 }],
              ),
            );
          }
        }
        if (args[0] === 'versions' && args[1] === 'view' && args[2] === CURRENT) {
          return ok(JSON.stringify({ id: CURRENT, number: 1 }));
        }
        return base(args);
      });
      const sleep = vi.fn(async (_milliseconds: number) => {
        ownerChanged = true;
      });
      const recordVerifiedCandidate = vi.fn();
      const fetch = vi.fn(async () => Response.json({ ready: true }));
      const result = await activateCloudflareVersion({
        runWrangler,
        accountId: 'test-account',
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        recordVerifiedCandidate,
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch,
        sleep,
        versionHistoryRetryDelaysMs: [10, 20, 30],
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'deployment-changed',
        activeVersionId: change === 'staging pair' ? CURRENT : CONCURRENT,
        rollback: 'not-needed',
      });
      if (change === 'staging pair') {
        expect(result).toHaveProperty('diagnostic', expect.stringContaining(STAGING_GUIDANCE));
      }
      expect(sleep.mock.calls).toEqual([[10]]);
      // The deployment must match the starting snapshot before Void records the candidate.
      expect(recordVerifiedCandidate).not.toHaveBeenCalled();
      expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(phase === 'after');
      expect(fetch).not.toHaveBeenCalled();
      expect(runWrangler.mock.calls.some(([args]) => args[1] === 'deploy')).toBe(false);
    },
  );

  it.each([
    { view: 'older', waits: false },
    { view: 'unnumbered', waits: true },
    { view: 'failed', waits: true },
    { view: 'throws', waits: true },
  ] as const)(
    'waits for an absent active version only when it is not older than the version list ($view)',
    async ({ view, waits }) => {
      const base = runner();
      // The ten most recent versions are 11 to 20. Production was rolled back to CURRENT, number 1.
      const listed = Array.from({ length: 10 }, (_, index) => ({
        id: `44444444-4444-4444-8444-4444444444${String(index + 11)}`,
        number: index + 11,
      }));
      let uploaded = false;
      let numberReads = 0;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'upload') {
          uploaded = true;
        }
        if (args[0] === 'versions' && args[1] === 'list') {
          return ok(
            JSON.stringify(uploaded ? [...listed.slice(1), { id: NEXT, number: 21 }] : listed),
          );
        }
        if (args[0] === 'versions' && args[1] === 'view') {
          const resources = { bindings: [] };
          if (args[2] === CURRENT && numberReads++ === 0) {
            if (view === 'unnumbered') {
              return ok(JSON.stringify({ id: CURRENT, resources }));
            }
            if (view === 'failed') {
              return { status: 1, stdout: '', stderr: 'Version unavailable' };
            }
            if (view === 'throws') {
              throw new Error('Version transport failed');
            }
          }
          return ok(
            JSON.stringify({ id: args[2], number: args[2] === CURRENT ? 1 : 20, resources }),
          );
        }
        return base(args);
      });
      const sleep = vi.fn(async (_milliseconds: number) => {});
      const delays = [10, 20, 30];
      const result = await activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        message: encodeCloudflareVersionMessage([], triggersWith()),
        fetch: async () => Response.json({ ready: true }),
        sleep,
        versionHistoryRetryDelaysMs: delays,
      });
      expect(result).toMatchObject({ ok: true, versionId: NEXT });
      // A version older than the list can never appear in it, so waiting only delays the deploy.
      // A transient failure waits until the next read confirms the active version is older.
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual(waits ? delays.slice(0, 1) : []);
    },
  );

  it('links an existing version without publishing routes or Worker settings', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'void-link-version-'));
    const configPath = join(directory, 'wrangler.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        name: 'my-worker',
        account_id: 'account',
        observability: { enabled: false },
        logpush: false,
      }),
    );
    try {
      const base = runner();
      const validateUploadedVersion = vi.fn().mockResolvedValue(undefined);
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'deploy') {
          expect(readConfigArg(args)).toEqual({ account_id: 'account', name: 'my-worker' });
        }
        return base(args);
      });
      const result = await activateCloudflareVersion({
        runWrangler,
        configPath,
        workerName: 'my-worker',
        verifyUploader: () => true,
        preserveTriggers: true,
        expectedPreviousVersionId: CURRENT,
        validateUploadedVersion,
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      });
      expect(result).toMatchObject({ ok: true, previousVersionId: CURRENT, versionId: NEXT });
      expect(validateUploadedVersion).toHaveBeenCalledWith(NEXT);
      expect(
        runWrangler.mock.calls.some(([args]) => ['triggers', 'deploy', 'secret'].includes(args[0])),
      ).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not activate a candidate with changed bindings or upload over a changed baseline', async () => {
    const runWrangler = runner();
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        preserveTriggers: true,
        expectedPreviousVersionId: CURRENT,
        message: encodeCloudflareVersionMessage([]),
        validateUploadedVersion: async () => {
          throw new Error('bindings changed');
        },
      }),
    ).rejects.toThrow('bindings changed');
    expect(
      runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'deploy'),
    ).toBe(false);
    runWrangler.mockClear();
    expect(
      await activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        preserveTriggers: true,
        expectedPreviousVersionId: CONCURRENT,
        message: encodeCloudflareVersionMessage([]),
      }),
    ).toMatchObject({ ok: false, reason: 'deployment-changed' });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
  });

  it('does not inherit secrets from an unpublished Worker version', async () => {
    const unpublished = '44444444-4444-4444-8444-444444444444';
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          { id: CURRENT, number: 1 },
          { id: unpublished, number: 2 },
        ]),
      ),
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        preserveTriggers: true,
        expectedPreviousVersionId: CURRENT,
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'inheritance-source-changed',
      activeVersionId: unpublished,
    });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
  });

  it('retries across its own recorded unpublished version without requiring secret values', async () => {
    const draft = '44444444-4444-4444-8444-444444444444';
    const base = runner();
    let uploaded = false;
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(
          JSON.stringify([
            { id: CURRENT, number: 1 },
            { id: draft, number: 2 },
            ...(uploaded ? [{ id: NEXT, number: 3 }] : []),
          ]),
        );
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        uploaded = true;
      }
      if (args[0] === 'versions' && args[1] === 'view') {
        throw new Error('Trusted chain should not need plaintext secret replacement');
      }
      return base(args);
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        trustedInheritanceVersionIds: [draft],
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT });
  });

  it('recovers a receipt whose last candidate already owns production', async () => {
    const runWrangler = runner();
    const recordVerifiedCandidate = vi.fn();
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        trustedInheritanceVersionIds: [CONCURRENT, CURRENT],
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
        recordVerifiedCandidate,
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT, previousVersionId: CURRENT });
    expect(recordVerifiedCandidate).toHaveBeenCalledWith(NEXT, CURRENT);
  });

  it('still rejects a foreign upload after the recorded candidate became active', async () => {
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          { id: CURRENT, number: 1 },
          { id: CONCURRENT, number: 2 },
        ]),
      ),
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        trustedInheritanceVersionIds: [CURRENT],
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'inheritance-source-changed' });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
  });

  it('does not inherit any remote secret from a failed candidate newer than production', async () => {
    const failed = '44444444-4444-4444-8444-444444444444';
    const directory = mkdtempSync(join(tmpdir(), 'void-active-secret-inheritance-'));
    const configPath = join(directory, 'wrangler.json');
    writeFileSync(configPath, JSON.stringify({ name: 'my-worker' }));
    try {
      const base = runner({
        versions: ok(
          JSON.stringify([
            { id: CURRENT, number: 1 },
            { id: failed, number: 2 },
          ]),
        ),
      });
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'versions' && args[1] === 'view') {
          const versionId = args[2];
          return ok(
            JSON.stringify({
              id: versionId,
              resources: {
                bindings: versionId === failed ? [{ name: 'RAW_SECRET', type: 'secret_text' }] : [],
              },
            }),
          );
        }
        return base(args);
      });
      await expect(
        activateCloudflareVersion({
          runWrangler,
          configPath,
          workerName: 'my-worker',
          verifyUploader: () => true,
          verifyInheritedSecrets: true,
          message: encodeCloudflareVersionMessage([]),
        }),
      ).resolves.toMatchObject({
        ok: false,
        reason: 'inheritance-source-changed',
        activeVersionId: failed,
      });
      expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not treat a newer foreign draft as a first-secret placeholder', async () => {
    const foreign = '44444444-4444-4444-8444-444444444444';
    const base = runner({
      status: { stdout: '', stderr: 'The Worker first has no deployments.', status: 1 },
      versions: ok(JSON.stringify([{ id: foreign, number: 1 }])),
    });
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'view') {
        return ok(
          JSON.stringify({
            id: foreign,
            resources: { bindings: [{ name: 'FOREIGN_SECRET', type: 'secret_text' }] },
          }),
        );
      }
      return base(args);
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'first-with-secret',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        allowFirstDeploymentBootstrap: true,
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'inheritance-source-changed',
      activeVersionId: foreign,
    });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
  });

  it('can replace every text secret explicitly when a failed candidate is latest', async () => {
    const failed = '44444444-4444-4444-8444-444444444444';
    const base = runner();
    let uploaded = false;
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(
          JSON.stringify([
            { id: CURRENT, number: 1 },
            { id: failed, number: 2 },
            ...(uploaded ? [{ id: NEXT, number: 3 }] : []),
          ]),
        );
      }
      if (args[0] === 'versions' && args[1] === 'view') {
        return ok(
          JSON.stringify({
            id: args[2],
            resources: { bindings: [{ name: 'API_TOKEN', type: 'secret_text' }] },
          }),
        );
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        uploaded = true;
      }
      return base(args);
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        candidateSecrets: { API_TOKEN: 'explicit-value' },
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(true);
  });

  it('pins opaque secrets to the active version when an abandoned upload is latest', async () => {
    const abandoned = '44444444-4444-4444-8444-444444444444';
    const base = runner();
    let uploaded = false;
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(
          JSON.stringify([
            { id: CURRENT, number: 1 },
            { id: abandoned, number: 2 },
            ...(uploaded ? [{ id: NEXT, number: 3 }] : []),
          ]),
        );
      }
      if (args[0] === 'versions' && args[1] === 'view') {
        return ok(
          JSON.stringify({
            id: args[2],
            resources: { bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }] },
          }),
        );
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        uploaded = true;
      }
      return base(args);
    });
    const pinActiveSecrets = vi.fn().mockResolvedValue(true);
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        expectedPreviousVersionId: CURRENT,
        pinActiveSecrets,
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT });
    expect(pinActiveSecrets).toHaveBeenCalledWith(CURRENT, [
      { name: 'AUTH_SECRET', type: 'secret_text' },
    ]);
    expect(uploaded).toBe(true);
  });

  it('pins the active secrets when a saved receipt no longer covers the latest upload', async () => {
    const abandoned = '44444444-4444-4444-8444-444444444444';
    const base = runner({
      versions: ok(
        JSON.stringify([
          { id: CURRENT, number: 1 },
          { id: CONCURRENT, number: 2 },
          { id: abandoned, number: 3 },
        ]),
      ),
    });
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'view') {
        return ok(
          JSON.stringify({
            id: args[2],
            resources: { bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }] },
          }),
        );
      }
      return base(args);
    });
    const pinActiveSecrets = vi.fn().mockResolvedValue(false);
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        expectedPreviousVersionId: CURRENT,
        trustedInheritanceVersionIds: [CONCURRENT],
        pinActiveSecrets,
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'inheritance-source-changed' });
    expect(pinActiveSecrets).toHaveBeenCalledWith(CURRENT, [
      { name: 'AUTH_SECRET', type: 'secret_text' },
    ]);
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
  });

  it('does not trust an unpublished version with a copied Void annotation', async () => {
    const unpublished = '44444444-4444-4444-8444-444444444444';
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          { id: CURRENT, number: 1 },
          {
            id: unpublished,
            number: 2,
            annotations: { 'workers/message': encodeCloudflareVersionMessage([]) },
          },
        ]),
      ),
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        preserveTriggers: true,
        expectedPreviousVersionId: CURRENT,
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'inheritance-source-changed',
      activeVersionId: unpublished,
    });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
  });

  it('does not activate when another version is uploaded during secret inheritance', async () => {
    const concurrent = '44444444-4444-4444-8444-444444444444';
    let listed = 0;
    const base = runner();
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'list') {
        listed++;
        return ok(
          JSON.stringify(
            listed === 1
              ? [{ id: CURRENT, number: 1 }]
              : [
                  { id: CURRENT, number: 1 },
                  { id: concurrent, number: 2 },
                  { id: NEXT, number: 3 },
                ],
          ),
        );
      }
      return base(args);
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        preserveTriggers: true,
        expectedPreviousVersionId: CURRENT,
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'inheritance-source-changed' });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'deploy')).toBe(false);
  });

  it('detects an intervening version even when it is deleted before the second list', async () => {
    let listed = 0;
    const base = runner();
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'list') {
        listed++;
        return ok(
          JSON.stringify(
            listed === 1
              ? [{ id: CURRENT, number: 1 }]
              : [
                  { id: CURRENT, number: 1 },
                  { id: NEXT, number: 3 },
                ],
          ),
        );
      }
      return base(args);
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        preserveTriggers: true,
        expectedPreviousVersionId: CURRENT,
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'inheritance-source-changed' });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'deploy')).toBe(false);
  });

  it('can retry through a consecutive inactive version with a local verification receipt', async () => {
    let listed = 0;
    const failedCandidate = CONCURRENT;
    const base = runner();
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'list') {
        listed++;
        return ok(
          JSON.stringify(
            listed === 1
              ? [
                  { id: CURRENT, number: 1 },
                  { id: failedCandidate, number: 2 },
                ]
              : [
                  { id: CURRENT, number: 1 },
                  { id: failedCandidate, number: 2 },
                  { id: NEXT, number: 3 },
                ],
          ),
        );
      }
      return base(args);
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        preserveTriggers: true,
        expectedPreviousVersionId: CURRENT,
        trustedInheritanceVersionIds: [failedCandidate],
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT });
  });

  it('snapshots and restores effective workers.dev and preview URL defaults', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'void-version-defaults-'));
    const configPath = join(directory, 'wrangler.json');
    try {
      writeFileSync(
        configPath,
        JSON.stringify({
          name: 'app',
          account_id: 'account',
          assets: { directory: '/already-removed/client' },
          main: '/already-removed/worker.js',
        }),
      );
      const triggerConfig = readCloudflareTriggerConfig(configPath);
      expect(triggerConfig.workers_dev).toBe(true);
      expect(triggerConfig.preview_urls).toBe(true);

      writeFileSync(
        configPath,
        JSON.stringify({
          name: 'app',
          account_id: 'account',
          assets: { directory: '/already-removed/client' },
          main: '/already-removed/worker.js',
          workers_dev: false,
          preview_urls: false,
        }),
      );
      let applied: Record<string, unknown> | undefined;
      await deployCloudflareVersionTriggers({
        runWrangler: operationFixture(async (args) => {
          applied = readConfigArg(args);
          return ok();
        }),
        workerName: 'app',
        configPath,
        triggerConfig,
      });
      expect(applied).not.toHaveProperty('workers_dev');
      expect(applied).not.toHaveProperty('preview_urls');
      expect(applied).not.toHaveProperty('routes');
      expect(applied).toMatchObject({ name: 'app', account_id: 'account' });
      expect(applied).not.toHaveProperty('assets');
      expect(applied).not.toHaveProperty('main');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not infer whole-trigger preservation for an ordinary empty config', () => {
    const directory = mkdtempSync(join(tmpdir(), 'void-version-empty-source-'));
    const generatedPath = join(directory, 'generated.json');
    const sourcePath = join(directory, 'wrangler.json');
    try {
      writeFileSync(generatedPath, JSON.stringify({ name: 'app', triggers: { crons: [] } }));
      writeFileSync(sourcePath, JSON.stringify({ name: 'app' }));
      expect(readCloudflareTriggerConfig(generatedPath, sourcePath)).toMatchObject({
        preserveRoutes: true,
        preserveWorkersDev: true,
        preservePreviewUrls: true,
        crons: [],
      });
      expect(readCloudflareTriggerConfig(generatedPath, sourcePath)).not.toHaveProperty('preserve');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails before upload when omitted existing visibility has no trusted snapshot', async () => {
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          { id: CURRENT, annotations: { 'workers/message': encodeCloudflareVersionMessage([]) } },
        ]),
      ),
    });
    const desired = triggersWith({
      preserveRoutes: true,
      preserveWorkersDev: true,
      preservePreviewUrls: true,
      crons: ['0 * * * *'],
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        message: encodeCloudflareVersionMessage([], desired),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'traffic-preservation-unavailable' });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
  });

  it('uses the last published traffic values while adding an ordinary cron', async () => {
    let applied: Record<string, unknown> | undefined;
    const uploadedMessages: Array<string | undefined> = [];
    const base = runner();
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'triggers') {
        applied = readConfigArg(args);
        return ok();
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        const index = args.indexOf('--message');
        uploadedMessages.push(index === -1 ? undefined : args[index + 1]);
      }
      return base(args);
    });
    const desired = triggersWith({
      preserveRoutes: true,
      preserveWorkersDev: true,
      preservePreviewUrls: true,
      crons: ['0 * * * *'],
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        previousTrafficConfig: {
          workers_dev: false,
          preview_urls: true,
          routes: [{ pattern: 'app.example.com', custom_domain: true }],
        },
        message: encodeCloudflareVersionMessage([], desired, { source: { branch: 'main' } }),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(applied).toMatchObject({
      workers_dev: false,
      preview_urls: true,
      routes: [{ pattern: 'app.example.com', custom_domain: true }],
      triggers: { crons: ['0 * * * *'] },
    });
    // Resolving the preserved traffic re-encodes the message and keeps its source.
    expect(uploadedMessages).toHaveLength(1);
    expect(parseCloudflareVersionMessage(uploadedMessages[0])).toMatchObject({
      source: { branch: 'main' },
      triggerConfig: { workers_dev: false },
    });
  });

  it('continues an opaque handoff for a later code-only deployment', async () => {
    const preserved = triggersWith({
      preserve: true,
      preserveRoutes: true,
      preserveWorkersDev: true,
      preservePreviewUrls: true,
    });
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          {
            id: CURRENT,
            annotations: { 'workers/message': encodeCloudflareVersionMessage([], preserved) },
          },
        ]),
      ),
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        configPath: '/app/wrangler.json',
        verifyUploader: () => true,
        message: encodeCloudflareVersionMessage([], { ...preserved, preserve: undefined }),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, preservedTriggers: true });
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'triggers')).toBe(false);
  });

  it('continues an opaque handoff with unchanged explicit routes', async () => {
    const route = { pattern: 'app.example.com', custom_domain: true };
    const preserved = triggersWith({
      preserve: true,
      preserveWorkersDev: true,
      preservePreviewUrls: true,
      workers_dev: false,
      preview_urls: false,
      routes: [route],
    });
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          {
            id: CURRENT,
            annotations: { 'workers/message': encodeCloudflareVersionMessage([], preserved) },
          },
        ]),
      ),
    });
    const { preserve: _preserve, ...next } = preserved;
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        configPath: '/app/wrangler.json',
        verifyUploader: () => true,
        message: encodeCloudflareVersionMessage([], next),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, preservedTriggers: true });
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'triggers')).toBe(false);
  });

  it('does not silently suppress changed settings after an opaque handoff', async () => {
    const preserved = triggersWith({
      preserve: true,
      preserveRoutes: true,
      preserveWorkersDev: true,
      preservePreviewUrls: true,
      settingsHash: 'before',
    });
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          {
            id: CURRENT,
            annotations: { 'workers/message': encodeCloudflareVersionMessage([], preserved) },
          },
        ]),
      ),
    });
    const { preserve: _preserve, ...next } = preserved;
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        message: encodeCloudflareVersionMessage([], { ...next, settingsHash: 'after' }),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'traffic-preservation-unavailable' });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'upload')).toBe(false);
  });

  it('preserves Wrangler route-aware traffic defaults', () => {
    const directory = mkdtempSync(join(tmpdir(), 'void-version-route-defaults-'));
    const configPath = join(directory, 'wrangler.json');
    try {
      writeFileSync(
        configPath,
        JSON.stringify({ name: 'app', routes: [{ pattern: 'app.example.com', zone_name: 'x' }] }),
      );
      expect(readCloudflareTriggerConfig(configPath)).toMatchObject({
        workers_dev: false,
        preview_urls: false,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('can reconcile non-route triggers without publishing a stale route snapshot', async () => {
    let applied: Record<string, unknown> | undefined;
    await deployCloudflareVersionTriggers({
      manageRoutes: false,
      runWrangler: operationFixture(async (args) => {
        applied = readConfigArg(args);
        return ok();
      }),
      workerName: 'app',
      triggerConfig: triggersWith({
        workers_dev: false,
        preview_urls: false,
        routes: [{ pattern: 'apps.example.com/*', zone_name: 'example.com' }],
        crons: ['0 * * * *'],
      }),
    });

    expect(applied).not.toHaveProperty('routes');
    expect(applied).toMatchObject({ triggers: { crons: ['0 * * * *'] } });
  });

  it('removes queue consumers omitted from the desired trigger snapshot', async () => {
    const calls: Array<Array<string>> = [];
    const result = await deployCloudflareVersionTriggers({
      runWrangler: operationFixture(async (args) => {
        calls.push(args);
        return ok();
      }),
      workerName: 'app',
      triggerConfig: triggersWith(),
      previousTriggerConfig: triggersWith({ queueConsumers: [{ queue: 'jobs' }] }),
    });

    expect(result.status).toBe(0);
    expect(calls[1]).toEqual([
      'queues',
      'consumer',
      'remove',
      'jobs',
      'app',
      '-c',
      expect.any(String),
      '--env=',
    ]);
  });

  it('replays bound and export-only Workflow settings from version metadata', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'void-workflow-exports-'));
    const configPath = join(directory, 'wrangler.json');
    const bound = { binding: 'JOB', class_name: 'Job', name: 'app_job' };
    const settings = { schedules: ['0 0 * * *'], default_retention: { error_retention: '7 days' } };
    const daily = { type: 'workflow', name: 'daily', limits: { steps: 2000 } };
    try {
      writeFileSync(
        configPath,
        JSON.stringify({
          name: 'app',
          workflows: [bound],
          exports: {
            Job: { type: 'workflow', name: bound.name, ...settings },
            Daily: daily,
          },
        }),
      );
      const metadata = parseCloudflareVersionMessage(
        encodeCloudflareVersionMessage([], readCloudflareTriggerConfig(configPath)),
      );
      if (metadata?.schema !== 2) {
        throw new Error('Missing trigger snapshot');
      }
      const runWrangler = vi.fn(
        operationFixture((args) => {
          expect(readConfigArg(args)).toMatchObject({
            workflows: [{ ...bound, ...settings }],
            exports: { Daily: daily },
          });
          return ok();
        }),
      );
      await deployCloudflareVersionTriggers({
        runWrangler,
        workerName: 'app',
        configPath,
        triggerConfig: metadata.triggerConfig,
      });
      expect(runWrangler).toHaveBeenCalledOnce();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('authenticates a large recovery module from the exact Worker version', async () => {
    const routes = Array.from(
      { length: 64 },
      (_, i) =>
        createHash('sha256').update(String(i)).digest('hex').slice(0, 32) + '.example.com/*',
    );
    const triggers = triggersWith({ routes });
    const message = encodeCloudflareVersionMessage(['001.sql'], triggers);
    const reference = cloudflareVersionMessageReference(message)!;
    const module = {
      name: cloudflareVersionMessageModule(reference),
      content_type: 'text/plain',
      content_base64: btoa(message),
    };
    const source = { id: CURRENT, modules: [module] };
    const read = vi.fn(async () => source);
    expect(reference).toMatch(/^void:ref:[a-f0-9]{64}:1:[a-f0-9]{64}$/);
    expect(parseCloudflareVersionMessage(reference)?.migrationSummary).toEqual(
      summarizeCloudflareMigrations(['001.sql']),
    );
    expect(await resolveCloudflareVersionMessage(message, CURRENT, read)).toBe(message);
    expect(read).not.toHaveBeenCalled();
    expect(
      parseCloudflareVersionMessage(
        await resolveCloudflareVersionMessage(reference, CURRENT, read),
      ),
    ).toMatchObject({ triggerConfig: triggers });
    const legacyReference = reference.split(':').slice(0, 3).join(':');
    expect(await resolveCloudflareVersionMessage(legacyReference, CURRENT, read)).toBe(message);
    await expect(
      resolveCloudflareVersionMessage(reference.replace(':1:', ':2:'), CURRENT, read),
    ).rejects.toThrow('verify the recovery metadata');
    for (const bad of [
      { ...source, id: NEXT },
      { ...source, modules: [] },
      { ...source, modules: [module, module] },
      { ...source, modules: [{ ...module, content_base64: btoa(message + ' ') }] },
    ]) {
      await expect(
        resolveCloudflareVersionMessage(reference, CURRENT, async () => bad),
      ).rejects.toThrow('verify the recovery metadata');
    }
    const recovery = recoveryActivation({
      previous: { id: CURRENT, number: 1, annotations: { 'workers/message': reference } },
      previousSource: source,
      triggers: [TRIGGER_FAILURE],
    });
    const outcome = await activateCloudflareVersion({
      ...recovery.options,
      message: encodeCloudflareVersionMessage(['002.sql'], triggersWith({ preserveRoutes: true })),
    });
    const upload = recovery.options.runWrangler.mock.calls.find(
      ([op]) => op.type === 'versions.upload',
    )?.[0];
    expect(
      upload?.type === 'versions.upload' && parseCloudflareVersionMessage(upload.message),
    ).toMatchObject({
      migrations: ['002.sql'],
      triggerConfig: { routes },
    });
    expect(outcome).toMatchObject({
      ok: false,
      rollback: 'succeeded',
      triggersRestored: 'yes',
    });
    // Read earlier compressed records, including migration histories reduced to a digest.
    const previous = {
      schema: 2,
      migrations: null,
      migrationSummary: {
        count: 1,
        digest: createHash('sha256').update('["001.sql"]').digest('hex'),
      },
      triggerConfig: triggersWith(),
    };
    const compressed = 'void:z:' + deflateRawSync(JSON.stringify(previous)).toString('base64url');
    expect(parseCloudflareVersionMessage(compressed)).toEqual(previous);
  });

  it.each([false, true])(
    'rechecks the uploader after preparing migrations (atomic=%s)',
    async (atomic) => {
      const fixture = recoveryActivation({ previous: VOID_SCHEMA_2_PREVIOUS, atomic });
      let pinned = true;
      const beforeUpload = vi.fn(async () => {
        await Promise.resolve();
        pinned = false;
      });
      const result = await activateCloudflareVersion({
        ...fixture.options,
        verifyUploader: () => pinned,
        beforeUpload,
      });
      expect(beforeUpload).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ ok: false, reason: 'uploader-changed' });
      expect(
        fixture.options.runWrangler.mock.calls.map(([operation]) => operation.type),
      ).not.toContain(atomic ? 'worker.deploy' : 'versions.upload');
    },
  );

  it.each([false, true])(
    'refuses to upload when traffic changes during migrations (atomic=%s)',
    async (atomic) => {
      const { options } = recoveryActivation({ previous: VOID_SCHEMA_2_PREVIOUS, atomic });
      const activation = await activateCloudflareVersion({
        ...options,
        beforeUpload: async () => {
          await options.runWrangler({
            type: 'versions.deploy',
            workerName: 'app',
            versions: [{ versionId: NEXT, percentage: 100 }],
          });
        },
      });
      expect(activation).toMatchObject({
        ok: false,
        reason: 'deployment-changed',
        activeVersionId: NEXT,
      });
      expect(options.runWrangler.mock.calls.map(([operation]) => operation.type)).not.toContain(
        atomic ? 'worker.deploy' : 'versions.upload',
      );
    },
  );

  it('renames a scheduled Workflow at quota, retries a failed clear, and retires its recovery record', async () => {
    const old = {
      name: 'nightly',
      binding: 'JOB',
      class_name: 'Job',
      schedules: '0 0 * * *',
      concurrency: { limit: 2 },
    };
    const steady = { ...old, name: 'steady', binding: 'STEADY', class_name: 'Steady' };
    const previous = [
      old,
      old,
      steady,
      { ...old, name: 'external', script_name: 'other' },
      { ...old, name: 'off', schedules: [] },
    ];
    const replacement = { ...old, name: 'pinned' };
    const desired = encodeCloudflareVersionMessage(
      [],
      triggersWith({ workflows: [replacement, steady] }),
    );
    let activeMessage = encodeCloudflareVersionMessage([], triggersWith({ workflows: previous }));
    const installed = new Set(['nightly', 'steady']); // 98 other schedules fill the account's remaining slots.
    const operations: Array<string> = [];
    for (const attempt of [1, 2, 3]) {
      const fixture = recoveryActivation({
        atomic: true,
        previous: { id: CURRENT, number: 1, annotations: { 'workers/message': activeMessage } },
      });
      const result = await activateCloudflareVersion({
        ...fixture.options,
        message: desired,
        runWrangler: async (operation) => {
          if (operation.type === 'worker.deploy') {
            expect(operation.deferWorkflowSchedules).toEqual(attempt < 3 ? ['pinned'] : undefined);
            activeMessage = operation.message ?? '';
          }
          if (operation.type === 'triggers.clear-workflow-schedules') {
            expect(operation).toMatchObject({
              workflowName: 'nightly',
              className: 'Job',
              concurrency: old.concurrency,
            });
            operations.push(operation.inspectOnly ? 'inspect' : 'clear');
            if (operation.inspectOnly) {
              return { ...ok(), data: installed.has('nightly') };
            }
            if (attempt === 1) {
              return { ...ok(), status: 1, stderr: '503' };
            }
            installed.delete('nightly');
            return ok();
          }
          if (operation.type === 'triggers.deploy') {
            expect(JSON.parse(readFileSync(operation.configPath!, 'utf8')).workflows).toEqual([
              replacement,
              steady,
            ]);
            if (!installed.has('pinned') && installed.size >= 2) {
              return { ...ok(), status: 1, stderr: 'Schedule quota exceeded' };
            }
            installed.add('pinned');
          }
          return fixture.options.runWrangler(operation);
        },
      });
      expect(result.ok, JSON.stringify(result)).toBe(attempt !== 1);
      expect(activeMessage.includes('workflowScheduleCleanup')).toBe(attempt < 3);
    }
    expect([...installed]).toEqual(['steady', 'pinned']);
    expect(operations).toEqual(['clear', 'inspect', 'clear', 'inspect', 'clear']);
  });

  it('finishes pending schedule cleanup when rolling back to a version from before the Workflow', async () => {
    const cleanup = { workflowName: 'nightly', className: 'Job' };
    const cleared: Array<string> = [];
    const result = await stabilizeCloudflareVersionTriggers({
      workerName: 'app',
      targetVersionId: CURRENT,
      targetTriggerConfig: triggersWith(),
      previousTriggerConfig: triggersWith({ workflowScheduleCleanup: [cleanup] }),
      runWrangler: async (operation) => {
        if (operation.type === 'deployments.status') {
          return { ...ok(), data: { versions: [{ version_id: CURRENT, percentage: 100 }] } };
        }
        if (operation.type === 'triggers.clear-workflow-schedules') {
          cleared.push(operation.workflowName);
        }
        return ok();
      },
    });
    expect(result.ok).toBe(true);
    expect(cleared).toEqual(['nightly']);
  });

  describe('a deployment status that lags behind the activation', () => {
    const stagedStatus = {
      id: 'staging-deployment',
      versions: [
        { version_id: CURRENT, percentage: 100 },
        { version_id: NEXT, percentage: 0 },
      ],
    };
    const activatedStatus = {
      id: 'activation-deployment',
      versions: [{ version_id: NEXT, percentage: 100 }],
    };
    const stabilize = (
      statuses: Array<Record<string, unknown>>,
      extra: Partial<Parameters<typeof stabilizeCloudflareVersionTriggers>[0]> = {},
    ) => {
      let reads = 0;
      const triggerPublications: Array<string> = [];
      const sleep = vi.fn(async () => {});
      const result = stabilizeCloudflareVersionTriggers({
        workerName: 'app',
        targetVersionId: NEXT,
        targetTriggerConfig: triggersWith(),
        knownTriggerConfigs: { [NEXT]: triggersWith(), [CURRENT]: triggersWith() },
        staleDeploymentIds: ['staging-deployment'],
        statusRetryDelaysMs: [1, 1, 1],
        sleep,
        runWrangler: async (operation) => {
          if (operation.type === 'deployments.status') {
            const status = statuses[Math.min(reads++, statuses.length - 1)];
            return { ...ok(), data: status };
          }
          if (operation.type === 'triggers.deploy') {
            triggerPublications.push('triggers');
          }
          return ok();
        },
        ...extra,
      });
      return { result, sleep, triggerPublications };
    };

    it('waits for the status to show the activation before publishing triggers', async () => {
      const { result, sleep, triggerPublications } = stabilize([
        stagedStatus,
        stagedStatus,
        activatedStatus,
      ]);
      expect(await result).toEqual({ ok: true, activeVersionId: NEXT, targetOwnsTraffic: true });
      expect(sleep).toHaveBeenCalledTimes(2);
      expect(triggerPublications).toHaveLength(1);
    });

    it('waits when the read after the trigger publication still shows the old deployment', async () => {
      const { result, sleep } = stabilize([activatedStatus, stagedStatus, activatedStatus]);
      expect(await result).toEqual({ ok: true, activeVersionId: NEXT, targetOwnsTraffic: true });
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it.each([
      { phase: 'before', statuses: [stagedStatus], publications: 0 },
      { phase: 'after', statuses: [activatedStatus, stagedStatus], publications: 1 },
    ])(
      'fails closed when status stays stale $phase trigger publication',
      async ({ statuses, publications }) => {
        const { result, sleep, triggerPublications } = stabilize(statuses);
        expect(await result).toMatchObject({
          ok: false,
          reason: 'status-failed',
          diagnostic: expect.stringContaining(stagedStatus.id),
        });
        expect(sleep).toHaveBeenCalledTimes(3);
        expect(triggerPublications).toHaveLength(publications);
      },
    );

    it('does not wait out a deployment that another writer made', async () => {
      const rollback = { ...stagedStatus, id: 'someone-elses-rollback' };
      const { result, sleep } = stabilize([rollback, rollback, rollback], { attempts: 1 });
      // The previous version owns traffic under an unrelated deployment: no wait.
      expect(await result).toEqual({
        ok: true,
        activeVersionId: CURRENT,
        targetOwnsTraffic: false,
      });
      expect(sleep).not.toHaveBeenCalled();
    });
  });

  it('publishes an explicit empty set when removing the final custom domain', async () => {
    const publishEmptyCustomDomains = vi.fn(async () => ok());
    const result = await deployCloudflareVersionTriggers({
      runWrangler: operationFixture(async () => ok()),
      workerName: 'app',
      triggerConfig: triggersWith(),
      previousTriggerConfig: customDomainTriggers('app.example.com'),
      publishEmptyCustomDomains,
    });

    expect(result.status).toBe(0);
    expect(publishEmptyCustomDomains).toHaveBeenCalledOnce();
  });

  it('publishes an explicit empty Cron Trigger set and fails when Cloudflare rejects it', async () => {
    const publishEmptyCrons = operationFixture(async () => ({
      status: 1,
      stdout: '',
      stderr: 'rejected',
    }));
    const result = await deployCloudflareVersionTriggers({
      runWrangler: operationFixture(async () => ok()),
      workerName: 'app',
      triggerConfig: triggersWith(),
      previousTriggerConfig: triggersWith({ crons: ['0 * * * *'] }),
      publishEmptyCrons,
    });

    expect(publishEmptyCrons).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: 1, stderr: 'rejected' });
  });

  it('normalizes and extracts workers.dev account subdomains', () => {
    expect(normalizeWorkersDevSubdomain('Developer-Platform-Experience.workers.dev/')).toBe(
      'developer-platform-experience',
    );
    expect(normalizeWorkersDevSubdomain('not valid')).toBeUndefined();
    expect(normalizeWorkersDevSubdomain('My-Team.fed.workers.dev')).toBe('my-team.fed');
    expect(
      extractWorkersDevSubdomain(
        'https://void-ready-abc-my-worker.developer-platform-experience.workers.dev/path',
      ),
    ).toBe('developer-platform-experience');
    expect(
      extractWorkersDevSubdomain('https://void-ready-abc-my-worker.my-team.fed.workers.dev/path'),
    ).toBe('my-team.fed');
    expect(extractWorkersDevSubdomain('https://example.com')).toBeUndefined();
    expect(extractWorkersDevSubdomain('https://worker.my-team.other.workers.dev')).toBeUndefined();
  });

  it('round-trips migration metadata and rejects unrelated annotations', () => {
    const message = encodeCloudflareVersionMessage(['0001_init.sql', '0002_users.sql']);
    expect(parseCloudflareVersionMessage(message)).toEqual({
      schema: 1,
      migrations: ['0001_init.sql', '0002_users.sql'],
    });
    expect(parseCloudflareVersionMessage('manual deploy')).toBeNull();
    expect(parseCloudflareVersionMessage('void:{bad')).toBeNull();
  });

  it('preserves trigger snapshots when applied migration history is unknown', () => {
    const triggerConfig = triggersWith({ preview_urls: false });
    expect(
      parseCloudflareVersionMessage(encodeCloudflareVersionMessage(null, triggerConfig)),
    ).toEqual({ schema: 2, migrations: null, triggerConfig });
  });

  it('round-trips an upload digest only when it is a valid SHA-256 value', () => {
    const triggers = triggersWith({ preview_urls: false });
    const digest = 'a'.repeat(64);
    expect(
      parseCloudflareVersionMessage(encodeCloudflareVersionMessage([], triggers, digest)),
    ).toMatchObject({ contentHash: digest });
    expect(
      parseCloudflareVersionMessage(
        encodeCloudflareVersionMessage([], triggers, { contentHash: digest }),
      ),
    ).toMatchObject({ contentHash: digest });
    expect(
      parseCloudflareVersionMessage(
        `void:${JSON.stringify({ schema: 2, migrations: [], triggerConfig: triggers, contentHash: 'bad' })}`,
      ),
    ).not.toHaveProperty('contentHash');
  });

  it('round-trips the source commit and branch, dropping invalid values', () => {
    const triggers = triggersWith({ preview_urls: false });
    const commit = '0123456789abcdef0123456789abcdef01234567';
    expect(
      parseCloudflareVersionMessage(
        encodeCloudflareVersionMessage([], triggers, { source: { commit, branch: 'main' } }),
      ),
    ).toMatchObject({ source: { commit, branch: 'main' } });
    expect(
      parseCloudflareVersionMessage(
        encodeCloudflareVersionMessage([], triggers, { source: { commit: 'main' } }),
      ),
    ).not.toHaveProperty('source');
    expect(
      parseCloudflareVersionMessage(
        `void:${JSON.stringify({ schema: 2, migrations: [], triggerConfig: triggers, source: { commit: 'x', branch: 7 } })}`,
      ),
    ).not.toHaveProperty('source');
    expect(encodeCloudflareVersionMessage([], undefined, { source: { branch: 'main' } })).toBe(
      'void:{"schema":1,"migrations":[]}',
    );
  });

  it('keeps the source in a long message, which then needs a recovery reference', () => {
    const triggers = triggersWith({ preview_urls: false });
    const migrations = Array.from(
      { length: 30 },
      (_, index) => `${String(index).padStart(4, '0')}_create_table.sql`,
    );
    const branch = `feature/${'x'.repeat(240)}`;
    const message = encodeCloudflareVersionMessage(migrations, triggers, { source: { branch } });
    expect(new TextEncoder().encode(message).length).toBeGreaterThan(1000);
    expect(parseCloudflareVersionMessage(message)).toMatchObject({
      migrations,
      source: { branch },
    });
    expect(cloudflareVersionMessageReference(message)).toMatch(/^void:ref:[a-f0-9]{64}:30:/);
  });

  // The Cloudflare CLI applies its Email Routing plan inside `triggers deploy`, reading the
  // config's `addresses`. The trigger-only config Void hands it must therefore carry the
  // snapshot's addresses verbatim — and carry NOTHING when the snapshot has none, because an
  // absent key skips the plan while `[]` deletes every rule the Worker owns.
  it('snapshots explicit observability and restores it without borrowing local settings', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'void-version-observability-'));
    const configPath = join(directory, 'wrangler.json');
    const sourcePath = join(directory, 'source.json');
    const observability = {
      enabled: true,
      head_sampling_rate: 0.25,
      logs: { enabled: true, invocation_logs: false },
      traces: { enabled: true, head_sampling_rate: 0.1 },
    };
    try {
      writeFileSync(configPath, JSON.stringify({ name: 'app', observability }));
      const snapshot = readCloudflareTriggerConfig(configPath);
      expect(snapshot).toMatchObject({ observability });
      expect(parseCloudflareVersionMessage(encodeCloudflareVersionMessage([], snapshot))).toEqual({
        schema: 2,
        migrations: [],
        triggerConfig: snapshot,
      });

      writeFileSync(configPath, JSON.stringify({ name: 'app', observability: { enabled: false } }));
      let applied: Record<string, unknown> | undefined;
      const publish = async (triggerConfig: CloudflareTriggerConfig, preserveTriggers = false) =>
        deployCloudflareVersionTriggers({
          runWrangler: operationFixture(async (args) => {
            applied = readConfigArg(args);
            return ok();
          }),
          workerName: 'app',
          configPath,
          triggerConfig: preserveTriggers ? { ...triggerConfig, preserve: true } : triggerConfig,
        });
      await publish(snapshot);
      expect(applied).toMatchObject({ observability });
      const disabled = readCloudflareTriggerConfig(configPath);
      await publish(disabled);
      expect(applied).toMatchObject({ observability: { enabled: false } });

      // Generated defaults must not turn an omitted source setting into an update.
      writeFileSync(sourcePath, JSON.stringify({ name: 'app' }));
      const omitted = readCloudflareTriggerConfig(configPath, sourcePath);
      expect(omitted).not.toHaveProperty('observability');
      await publish(omitted);
      expect(applied).not.toHaveProperty('observability');
      applied = undefined;
      await publish(snapshot, true);
      expect(applied).toBeUndefined();
      expect(
        parseCloudflareVersionMessage(
          `void:${JSON.stringify({ schema: 2, migrations: [], triggerConfig: { ...snapshot, observability: null } })}`,
        ),
      ).toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'carries explicit Logpush through the version snapshot and trigger config: %s',
    async (logpush) => {
      const directory = mkdtempSync(join(tmpdir(), 'void-version-logpush-'));
      const configPath = join(directory, 'wrangler.json');
      const sourcePath = join(directory, 'source.json');
      try {
        writeFileSync(configPath, JSON.stringify({ name: 'app', logpush }));
        const snapshot = readCloudflareTriggerConfig(configPath);
        expect(snapshot.logpush).toBe(logpush);
        expect(
          parseCloudflareVersionMessage(encodeCloudflareVersionMessage([], snapshot)),
        ).toMatchObject({
          triggerConfig: { logpush },
        });
        let applied: Record<string, unknown> | undefined;
        const publish = (triggerConfig: CloudflareTriggerConfig) =>
          deployCloudflareVersionTriggers({
            runWrangler: operationFixture(async (args) => {
              applied = readConfigArg(args);
              return ok();
            }),
            workerName: 'app',
            configPath,
            triggerConfig,
          });
        await publish(snapshot);
        expect(applied?.logpush).toBe(logpush);
        writeFileSync(sourcePath, JSON.stringify({ name: 'app' }));
        const omitted = readCloudflareTriggerConfig(configPath, sourcePath);
        expect(omitted).not.toHaveProperty('logpush');
        await publish(omitted);
        expect(applied).not.toHaveProperty('logpush');
        writeFileSync(sourcePath, JSON.stringify({ name: 'app', logpush: !logpush }));
        expect(readCloudflareTriggerConfig(configPath, sourcePath).logpush).toBe(!logpush);
        applied = undefined;
        await publish({ ...snapshot, preserve: true });
        expect(applied).toBeUndefined();
        expect(
          parseCloudflareVersionMessage(
            `void:${JSON.stringify({ schema: 2, migrations: [], triggerConfig: { ...snapshot, logpush: 'false' } })}`,
          ),
        ).toBeNull();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('carries Email Routing addresses through the trigger snapshot and the trigger config', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'void-version-addresses-'));
    const configPath = join(directory, 'wrangler.json');
    const applied = async (
      triggerConfig: Parameters<typeof deployCloudflareVersionTriggers>[0]['triggerConfig'],
    ): Promise<Record<string, unknown>> => {
      let config: Record<string, unknown> | undefined;
      await deployCloudflareVersionTriggers({
        runWrangler: operationFixture(async (args) => {
          config = readConfigArg(args);
          return ok();
        }),
        workerName: 'app',
        configPath,
        triggerConfig,
      });
      return config!;
    };
    try {
      writeFileSync(
        configPath,
        JSON.stringify({
          name: 'app',
          account_id: 'account',
          send_email: [{ name: 'SEND_EMAIL' }],
          addresses: ['support@mail.acme.com', 'billing@mail.acme.com'],
        }),
      );
      const withAddresses = readCloudflareTriggerConfig(configPath);
      expect(withAddresses.addresses).toEqual(['support@mail.acme.com', 'billing@mail.acme.com']);
      expect(await applied(withAddresses)).toMatchObject({
        addresses: ['support@mail.acme.com', 'billing@mail.acme.com'],
      });
      // The annotation round-trips the addresses, so a rollback restores that version's rules.
      expect(
        parseCloudflareVersionMessage(encodeCloudflareVersionMessage([], withAddresses)),
      ).toEqual({ schema: 2, migrations: [], triggerConfig: withAddresses });

      // An explicit empty array is a destructive plan and must survive as `[]`, not vanish.
      writeFileSync(configPath, JSON.stringify({ name: 'app', addresses: [] }));
      const emptied = readCloudflareTriggerConfig(configPath);
      expect(emptied.addresses).toEqual([]);
      expect(await applied(emptied)).toMatchObject({ addresses: [] });

      // No `addresses` at all — the key must not reach Wrangler, or it would plan on it.
      writeFileSync(configPath, JSON.stringify({ name: 'app', account_id: 'account' }));
      const without = readCloudflareTriggerConfig(configPath);
      expect(without).not.toHaveProperty('addresses');
      expect(await applied(without)).not.toHaveProperty('addresses');
      // A rollback replays the target snapshot only; the version being left never lends its
      // addresses, so a target without `addresses` skips the plan instead of sending `[]`.
      let rollbackConfig: Record<string, unknown> | undefined;
      await deployCloudflareVersionTriggers({
        runWrangler: operationFixture(async (args) => {
          rollbackConfig = readConfigArg(args);
          return ok();
        }),
        workerName: 'app',
        configPath,
        triggerConfig: without,
        previousTriggerConfig: withAddresses,
      });
      expect(rollbackConfig).not.toHaveProperty('addresses');
      // A malformed array is not an address list; treat it as absent rather than planning on it.
      writeFileSync(configPath, JSON.stringify({ name: 'app', addresses: [{ bad: true }] }));
      expect(readCloudflareTriggerConfig(configPath)).not.toHaveProperty('addresses');
      expect(
        parseCloudflareVersionMessage(
          `void:${JSON.stringify({ schema: 2, migrations: [], triggerConfig: { ...without, addresses: 'support@mail.acme.com' } })}`,
        ),
      ).toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uploads, probes, activates, and applies triggers in order', async () => {
    const runWrangler = runner();
    const fetcher = vi.fn(async () => Response.json({ ready: true }));
    const phases: Array<string> = [];
    const result = await activateCloudflareVersion({
      runWrangler,
      onProgress: (phase) => phases.push(phase),
      verifyUploader: () => true,
      workerName: 'my-worker',
      configPath: '/app/wrangler.jsonc',
      assetsDirectoryOverride: '/app/.void/deploy/cloudflare/assets',
      message: encodeCloudflareVersionMessage(['0001_init.sql']),
      fetch: fetcher,
      sleep: async () => {},
    });

    expect(result).toEqual({
      ok: true,
      versionId: NEXT,
      previewUrl: 'https://my-worker.example.workers.dev',
      previousVersionId: CURRENT,
      trafficConfig: {
        workers_dev: true,
        preview_urls: true,
        routes: [],
      },
      workersDevSubdomain: 'example',
    });
    expect(phases).toEqual([
      'Checking the current Worker deployment...',
      'Uploading the Worker and assets...',
      'Verifying the uploaded Worker...',
      'Waiting for the Worker to become ready...',
      'Activating the Worker...',
      'Updating routes and triggers...',
    ]);
    expect(fetcher).toHaveBeenCalledWith(
      'https://ready.example.workers.dev/__void/ready',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(runWrangler.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
      ['deployments', 'status'],
      ['versions', 'upload'],
      ['deployments', 'status'],
      ['versions', 'deploy'],
      ['deployments', 'status'],
      ['triggers', 'deploy'],
      ['deployments', 'status'],
    ]);
    expect(runWrangler.mock.calls[1][0]).toContain('--assets');
    expect(runWrangler.mock.calls[1][0]).toContain('/app/.void/deploy/cloudflare/assets');
    expect(runWrangler.mock.calls[3][0]).toContain(`${NEXT}@100`);
    expect(runWrangler.mock.calls[5][0]).toEqual([
      'triggers',
      'deploy',
      '-c',
      expect.stringContaining('void-version-triggers-'),
      '--env=',
      '--name',
      'my-worker',
    ]);
  });

  it('repairs triggers for a rollback that wins while deployment activation is in flight', async () => {
    const activation = deferred<CloudflareCommandResult>();
    const activationStarted = deferred<void>();
    let activeVersionId = CURRENT;
    let appliedTriggerConfig: Record<string, unknown> | undefined;
    const concurrentTriggerConfig = triggersWith({
      crons: ['concurrent'],
      queueConsumers: [{ queue: 'concurrent-jobs' }],
    });
    const runWrangler = operationFixture(async (args: Array<string>) => {
      if (args[0] === 'deployments') {
        return ok(JSON.stringify({ versions: [{ version_id: activeVersionId, percentage: 100 }] }));
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        return ok(
          `Worker Version ID: ${NEXT}\nVersion Preview URL: https://ready.example.workers.dev`,
        );
      }
      if (args[0] === 'versions' && args[1] === 'deploy') {
        activeVersionId = NEXT;
        activationStarted.resolve(undefined);
        return activation.promise;
      }
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(
          JSON.stringify([
            {
              id: CONCURRENT,
              annotations: {
                'workers/message': encodeCloudflareVersionMessage([], concurrentTriggerConfig),
              },
            },
          ]),
        );
      }
      if (args[0] === 'triggers') {
        appliedTriggerConfig = readConfigArg(args);
        return ok();
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });

    const pending = activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'my-worker',
      message: encodeCloudflareVersionMessage([], triggersWith({ crons: ['deploy'] })),
      fetch: async () => Response.json({ ready: true }),
    });
    await activationStarted.promise;
    activeVersionId = CONCURRENT;
    activation.resolve(ok());

    await expect(pending).resolves.toMatchObject({
      ok: false,
      reason: 'deployment-changed',
      activeVersionId: CONCURRENT,
      triggerRepair: 'succeeded',
    });
    expect(appliedTriggerConfig).toMatchObject({
      triggers: { crons: ['concurrent'] },
      queues: { consumers: [{ queue: 'concurrent-jobs' }] },
    });
  });

  it('removes explicitly owned legacy consumers when the previous metadata is schema 1', async () => {
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          {
            id: CURRENT,
            annotations: { 'workers/message': encodeCloudflareVersionMessage([]) },
          },
        ]),
      ),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([], triggersWith()),
        queueConsumerCleanup: ['legacy-jobs'],
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(
      runWrangler.mock.calls.find(
        ([args]) => args[0] === 'queues' && args[1] === 'consumer' && args[2] === 'remove',
      )?.[0],
    ).toEqual([
      'queues',
      'consumer',
      'remove',
      'legacy-jobs',
      'my-worker',
      '-c',
      expect.any(String),
      '--env=',
    ]);
  });

  it('replays the previous snapshot addresses when managed-queue cleanup rebuilds it', async () => {
    // `queueConsumerCleanup` is non-empty on EVERY deploy of a project with Void-managed
    // consumers (`readWranglerManagedQueueCleanupCandidates` includes the current consumers
    // for schema-1 upgrades), so the rebuilt previous config is what `stabilize…` replays when
    // a concurrent rollback returns traffic to the previous version. Wrangler's Email Routing
    // plan takes no "previous" list — it reconciles to exactly the replayed `addresses`, and
    // skips the plan when the key is absent — so the copy must keep that version's own value:
    // absent, `[]`, and a list are three different plans.
    const replayed = async (
      previousAddresses: ReadonlyArray<string> | undefined,
    ): Promise<Record<string, unknown>> => {
      const activation = deferred<CloudflareCommandResult>();
      const activationStarted = deferred<void>();
      let activeVersionId = CURRENT;
      let appliedTriggerConfig: Record<string, unknown> | undefined;
      const previousTriggerConfig = triggersWith(
        previousAddresses === undefined ? {} : { addresses: previousAddresses },
      );
      const runWrangler = operationFixture(async (args: Array<string>) => {
        if (args[0] === 'deployments') {
          return ok(
            JSON.stringify({ versions: [{ version_id: activeVersionId, percentage: 100 }] }),
          );
        }
        if (args[0] === 'versions' && args[1] === 'upload') {
          return ok(
            `Worker Version ID: ${NEXT}\nVersion Preview URL: https://ready.example.workers.dev`,
          );
        }
        if (args[0] === 'versions' && args[1] === 'deploy') {
          activeVersionId = NEXT;
          activationStarted.resolve(undefined);
          return activation.promise;
        }
        if (args[0] === 'versions' && args[1] === 'list') {
          return ok(
            JSON.stringify([
              {
                id: CURRENT,
                annotations: {
                  'workers/message': encodeCloudflareVersionMessage([], previousTriggerConfig),
                },
              },
            ]),
          );
        }
        if (args[0] === 'triggers') {
          appliedTriggerConfig = readConfigArg(args);
          return ok();
        }
        if (args[0] === 'queues') {
          return ok();
        }
        throw new Error(`Unexpected command: ${args.join(' ')}`);
      });

      const pending = activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage(
          [],
          triggersWith({ addresses: ['billing@mail.acme.com'] }),
        ),
        queueConsumerCleanup: ['jobs'],
        fetch: async () => Response.json({ ready: true }),
      });
      await activationStarted.promise;
      // A concurrent rollback to the previous version wins before triggers are published.
      activeVersionId = CURRENT;
      activation.resolve(ok());

      await expect(pending).resolves.toMatchObject({
        ok: false,
        reason: 'deployment-changed',
        activeVersionId: CURRENT,
        triggerRepair: 'succeeded',
      });
      return appliedTriggerConfig!;
    };

    expect(await replayed(['support@mail.acme.com'])).toMatchObject({
      addresses: ['support@mail.acme.com'],
      queues: { consumers: [{ queue: 'jobs' }] },
    });
    expect(await replayed([])).toMatchObject({ addresses: [] });
    expect(await replayed(undefined)).not.toHaveProperty('addresses');
  });

  it('does not compensate over a concurrent owner after trigger failure', async () => {
    const failedTriggers = deferred<CloudflareCommandResult>();
    const triggerStarted = deferred<void>();
    let activeVersionId = CURRENT;
    let triggerCalls = 0;
    let repairedConfig: Record<string, unknown> | undefined;
    const configFor = (cron: string) => triggersWith({ crons: [cron] });
    const runWrangler = operationFixture(async (args: Array<string>) => {
      if (args[0] === 'deployments') {
        return ok(JSON.stringify({ versions: [{ version_id: activeVersionId, percentage: 100 }] }));
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        return ok(
          `Worker Version ID: ${NEXT}\nVersion Preview URL: https://ready.example.workers.dev`,
        );
      }
      if (args[0] === 'versions' && args[1] === 'deploy') {
        activeVersionId = NEXT;
        return ok();
      }
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(
          JSON.stringify(
            [
              [CURRENT, configFor('current')],
              [CONCURRENT, configFor('concurrent')],
            ].map(([id, triggerConfig]) => ({
              id,
              annotations: {
                'workers/message': encodeCloudflareVersionMessage(
                  [],
                  triggerConfig as ReturnType<typeof configFor>,
                ),
              },
            })),
          ),
        );
      }
      if (args[0] === 'triggers') {
        triggerCalls++;
        if (triggerCalls === 1) {
          triggerStarted.resolve(undefined);
          return failedTriggers.promise;
        }
        repairedConfig = readConfigArg(args);
        return ok();
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });

    const pending = activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'my-worker',
      message: encodeCloudflareVersionMessage([], configFor('next')),
      fetch: async () => Response.json({ ready: true }),
    });
    await triggerStarted.promise;
    activeVersionId = CONCURRENT;
    failedTriggers.resolve({ ...ok(), status: 1 });

    await expect(pending).resolves.toMatchObject({
      ok: false,
      reason: 'deployment-changed',
      activeVersionId: CONCURRENT,
      rollback: 'not-needed',
      triggerRepair: 'succeeded',
    });
    expect(repairedConfig).toMatchObject({ triggers: { crons: ['concurrent'] } });
    expect(
      runWrangler.mock.calls.filter(([args]) => args[0] === 'versions' && args[1] === 'deploy'),
    ).toHaveLength(1);
  });

  it('uses newer published traffic provenance instead of a stale version annotation', async () => {
    const staleTriggerConfig = customDomainTriggers('old.example.com');
    const desiredTriggerConfig = {
      ...staleTriggerConfig,
      workers_dev: true,
      preview_urls: true,
      routes: [],
    };
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          {
            id: CURRENT,
            annotations: {
              'workers/message': encodeCloudflareVersionMessage([], staleTriggerConfig),
            },
          },
        ]),
      ),
    });
    const publishEmptyCustomDomains = vi.fn(async () => ok());

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([], desiredTriggerConfig),
        previousTrafficConfig: {
          workers_dev: true,
          preview_urls: true,
          routes: [],
        },
        publishEmptyCustomDomains,
        fetch: async () => Response.json({ ready: true }),
        sleep: async () => {},
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(publishEmptyCustomDomains).not.toHaveBeenCalled();
  });

  it('does not activate a version whose preview never becomes ready', async () => {
    const base = runner();
    let secretsPath: string | undefined;
    let uploadedSecrets: unknown;
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'upload') {
        secretsPath = args[args.indexOf('--secrets-file') + 1];
        uploadedSecrets = JSON.parse(readFileSync(secretsPath, 'utf8'));
        if (process.platform !== 'win32') {
          expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
        }
      }
      return base(args);
    });
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'my-worker',
      message: encodeCloudflareVersionMessage([]),
      candidateSecrets: { API_TOKEN: 'next-secret' },
      fetch: async () => new Response('not ready', { status: 503 }),
      sleep: async () => {},
      readinessAttempts: 2,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'readiness-failed',
      versionId: NEXT,
      rollback: 'not-needed',
      diagnostic: expect.stringContaining('1. HTTP 503\n  2. HTTP 503'),
    });
    expect(uploadedSecrets).toEqual({ API_TOKEN: 'next-secret' });
    expect(runWrangler.mock.calls.flatMap(([args]) => args)).not.toContain('next-secret');
    expect(secretsPath && existsSync(secretsPath)).toBe(false);
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'deploy')).toBe(false);
  });

  it('sends Access service-token headers only to the matching Workers preview host', async () => {
    const runWrangler = runner({
      upload: ok(
        `Worker Version ID: ${NEXT}\nVersion Preview Alias URL: https://void-ready-abc-my-worker.developer-platform-experience.workers.dev`,
      ),
    });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'attacker-account',
        message: encodeCloudflareVersionMessage([]),
        readinessHeaders: {
          'CF-Access-Client-Id': 'service-id',
          'CF-Access-Client-Secret': 'service-secret',
        },
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(fetcher).toHaveBeenCalledWith(
      'https://void-ready-abc-my-worker.developer-platform-experience.workers.dev/__void/ready',
      expect.objectContaining({
        headers: expect.objectContaining({
          'CF-Access-Client-Id': 'service-id',
          'CF-Access-Client-Secret': 'service-secret',
        }),
        redirect: 'manual',
      }),
    );
  });

  it('never forwards Access service-token headers to an unrelated readiness host', async () => {
    const runWrangler = runner({
      upload: ok(`Worker Version ID: ${NEXT}\nVersion Preview Alias URL: https://attacker.example`),
    });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([]),
        readinessHeaders: {
          'CF-Access-Client-Id': 'service-id',
          'CF-Access-Client-Secret': 'service-secret',
        },
        fetch: fetcher,
        sleep: async () => {},
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'readiness-failed' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('falls back from an Access-blocked preview alias to the stable Worker hostname', async () => {
    const runWrangler = runner({
      upload: ok(
        `Worker Version ID: ${NEXT}\nVersion Preview Alias URL: https://void-ready-abc-my-worker.developer-platform-experience.workers.dev`,
      ),
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('error code: 1050', { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ready: true }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([]),
        fetch: fetcher,
        sleep: async () => {},
      }),
    ).resolves.toMatchObject({
      ok: true,
      versionId: NEXT,
      previewUrl: 'https://my-worker.developer-platform-experience.workers.dev',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith(
      'https://my-worker.developer-platform-experience.workers.dev/__void/ready',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Cloudflare-Workers-Version-Overrides': `my-worker="${NEXT}"`,
        }),
      }),
    );
    const deployCalls = runWrangler.mock.calls.filter(
      ([args]) => args[0] === 'versions' && args[1] === 'deploy',
    );
    expect(deployCalls[0][0]).toEqual(expect.arrayContaining([`${CURRENT}@100`, `${NEXT}@0`]));
    expect(deployCalls[1][0]).toContain(`${NEXT}@100`);
  });

  it('never sends Access headers to an unverified cached workers.dev subdomain', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'stale-or-attacker',
        message: encodeCloudflareVersionMessage([]),
        readinessHeaders: { 'CF-Access-Token': 'secret' },
        fetch: fetcher,
        readinessAttempts: 1,
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'readiness-failed' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sends Access headers to an explicitly trusted workers.dev fallback', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'developer-platform-experience',
        readinessHeadersWorkersDevSubdomain: 'developer-platform-experience',
        message: encodeCloudflareVersionMessage([]),
        readinessHeaders: { 'cf-access-token': 'short-lived-user-jwt' },
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT });
    expect(fetcher).toHaveBeenCalledWith(
      'https://my-worker.developer-platform-experience.workers.dev/__void/ready',
      expect.objectContaining({
        headers: expect.objectContaining({
          'cf-access-token': 'short-lived-user-jwt',
          'Cloudflare-Workers-Version-Overrides': `my-worker="${NEXT}"`,
        }),
      }),
    );
  });

  it('restores the prior deployment when Access blocks both readiness hostnames', async () => {
    const runWrangler = runner({
      upload: ok(
        `Worker Version ID: ${NEXT}\nVersion Preview Alias URL: https://void-ready-abc-my-worker.developer-platform-experience.workers.dev`,
      ),
    });
    const fetcher = vi.fn(async () => new Response('error code: 1050', { status: 403 }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([]),
        fetch: fetcher,
        sleep: async () => {},
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'readiness-access-denied',
      rollback: 'succeeded',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const deployCalls = runWrangler.mock.calls.filter(
      ([args]) => args[0] === 'versions' && args[1] === 'deploy',
    );
    expect(deployCalls[0][0]).toEqual(expect.arrayContaining([`${CURRENT}@100`, `${NEXT}@0`]));
    expect(deployCalls[1][0]).toContain(`${CURRENT}@100`);
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'triggers')).toBe(false);
  });

  it('leaves a first uploaded version inactive when its preview alias is Access-blocked', async () => {
    const runWrangler = runner({
      status: { stdout: '', stderr: 'The Worker first has no deployments.', status: 1 },
      upload: ok(
        `Worker Version ID: ${NEXT}\nVersion Preview Alias URL: https://void-ready-abc-first.developer-platform-experience.workers.dev`,
      ),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => new Response('error code: 1050', { status: 403 }),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'readiness-access-denied',
      rollback: 'not-needed',
    });
    expect(runWrangler.mock.calls.some(([args]) => args[1] === 'deploy')).toBe(false);
  });

  it('refuses to flatten an existing gradual traffic split', async () => {
    const runWrangler = runner({
      status: ok(
        JSON.stringify({
          versions: [
            { version_id: CURRENT, percentage: 90 },
            { version_id: NEXT, percentage: 10 },
          ],
        }),
      ),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toEqual({ ok: false, reason: 'traffic-split-unsupported' });
    expect(runWrangler).toHaveBeenCalledTimes(1);
  });

  it('verifies the uploader before reading credentialed deployment status', async () => {
    const runWrangler = runner();

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => false,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toEqual({ ok: false, reason: 'uploader-changed' });
    expect(runWrangler).not.toHaveBeenCalled();
  });

  it('fails closed when Wrangler does not return a preview URL', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'preview-unavailable',
      versionId: NEXT,
      workersDev: true,
    });
    expect(
      runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'deploy'),
    ).toBe(false);
  });

  it('activates a later deploy without a readiness probe when the Worker has no entry URL', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'my-worker',
      workersDevSubdomain: 'example',
      message: noWorkersDevMessage(),
      fetch: fetcher,
    });
    expect(result).toMatchObject({
      ok: true,
      versionId: NEXT,
      previousVersionId: CURRENT,
    });
    expect(result.ok ? result.previewUrl : 'failed').toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    const deployCalls = runWrangler.mock.calls.filter(
      ([args]) => args[0] === 'versions' && args[1] === 'deploy',
    );
    expect(deployCalls).toHaveLength(1);
    expect(deployCalls[0][0]).toContain(`${NEXT}@100`);
    expect(deployCalls[0][0].join(' ')).not.toContain(`${NEXT}@0`);
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'triggers')).toBe(true);
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(false);
  });

  it.each(['*.example.com/*', 'app.example.com/api/*'])(
    'refuses a later deploy when %s has HTTP traffic but no probe URL',
    async (pattern) => {
      const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
      const fetcher = vi.fn(async () => Response.json({ ready: true }));
      await expect(
        activateCloudflareVersion({
          runWrangler,
          verifyUploader: () => true,
          workerName: 'my-worker',
          workersDevSubdomain: 'example',
          message: encodeCloudflareVersionMessage(
            [],
            triggersWith({
              workers_dev: false,
              preview_urls: false,
              routes: [{ pattern }],
            }),
          ),
          fetch: fetcher,
        }),
      ).resolves.toMatchObject({
        ok: false,
        reason: 'preview-unavailable',
        versionId: NEXT,
        workersDev: false,
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(
        runWrangler.mock.calls.some(
          ([args]) => (args[0] === 'versions' && args[1] === 'deploy') || args[0] === 'deploy',
        ),
      ).toBe(false);
    },
  );

  it('refuses a later deploy when preserveRoutes leaves remote HTTP routes unknown', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));
    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'example',
        message: encodeCloudflareVersionMessage(
          [],
          triggersWith({
            workers_dev: false,
            preview_urls: false,
            routes: [],
            preserveRoutes: true,
          }),
        ),
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'preview-unavailable',
      versionId: NEXT,
      workersDev: false,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      runWrangler.mock.calls.some(
        ([args]) => (args[0] === 'versions' && args[1] === 'deploy') || args[0] === 'deploy',
      ),
    ).toBe(false);
  });

  it.each(['handoff', 'continued handoff'] as const)(
    'refuses an unprobed %s with explicit empty local routes and preserved live triggers',
    async (kind) => {
      const preserved = triggersWith({
        preserve: true,
        workers_dev: false,
        preview_urls: false,
        routes: [],
        ...(kind === 'continued handoff' ? { preservePreviewUrls: true } : {}),
      });
      const previous = kind === 'handoff' ? customDomainTriggers('app.example.com') : preserved;
      const runWrangler = runner({
        upload: ok(`Worker Version ID: ${NEXT}`),
        versions: ok(
          JSON.stringify([
            {
              id: CURRENT,
              number: 1,
              annotations: { 'workers/message': encodeCloudflareVersionMessage([], previous) },
            },
          ]),
        ),
      });
      const { preserve: _preserve, ...next } = preserved;
      const fetcher = vi.fn(async () => Response.json({ ready: true }));
      const result = await activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        preserveTriggers: kind === 'handoff',
        requireVersionMetadata: true,
        message: encodeCloudflareVersionMessage([], next),
        fetch: fetcher,
      });
      expect.soft(result).toMatchObject({
        ok: false,
        reason: 'preview-unavailable',
        versionId: NEXT,
        previousVersionId: CURRENT,
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(
        runWrangler.mock.calls.some(
          ([args]) => (args[0] === 'versions' && args[1] === 'deploy') || args[0] === 'deploy',
        ),
      ).toBe(false);
      expect(runWrangler.mock.calls.some(([args]) => args[0] === 'triggers')).toBe(false);
    },
  );

  it('keeps refusing a workers.dev deploy that has no preview URL and no account subdomain', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));
    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([], triggersWith({ preview_urls: false })),
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'preview-unavailable',
      versionId: NEXT,
      workersDev: true,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'deploy'),
    ).toBe(false);
  });

  it('probes and publishes a Durable Object candidate when only the first status read shows the split', async () => {
    const runWrangler = runner({
      status: ok(JSON.stringify(STAGING_PAIR)),
      upload: ok(`Worker Version ID: ${NEXT}`),
    });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        accountId: 'test-account',
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'developer-platform-experience',
        message: encodeCloudflareVersionMessage([]),
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({
      ok: true,
      versionId: NEXT,
      previewUrl: 'https://my-worker.developer-platform-experience.workers.dev',
    });

    expect(runWrangler.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
      ['deployments', 'status'],
      ['versions', 'upload'],
      ['versions', 'list'],
      ['deployments', 'status'],
      ['versions', 'deploy'],
      ['deployments', 'status'],
      ['versions', 'deploy'],
      ['deployments', 'status'],
      ['triggers', 'deploy'],
      ['deployments', 'status'],
    ]);
    const deployCalls = runWrangler.mock.calls.filter(
      ([args]) => args[0] === 'versions' && args[1] === 'deploy',
    );
    expect(deployCalls[0][0]).toEqual(expect.arrayContaining([`${CURRENT}@100`, `${NEXT}@0`]));
    expect(deployCalls[1][0]).toContain(`${NEXT}@100`);
    expect(fetcher).toHaveBeenCalledWith(
      'https://my-worker.developer-platform-experience.workers.dev/__void/ready',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Cloudflare-Workers-Version-Overrides': `my-worker="${NEXT}"`,
        }),
      }),
    );
  });

  describe('staged deployment status', () => {
    const status = (id: string | undefined, ...versions: Array<VersionTraffic>) => ({
      ...ok(),
      data: { id, versions },
    });
    const beforeUpload = status('before-upload', { version_id: CURRENT, percentage: 100 });
    const previous = status('before-staging', { version_id: CURRENT, percentage: 100 });
    const concurrent = status('concurrent', { version_id: CONCURRENT, percentage: 100 });
    const staging = [`${CURRENT}@100`, `${NEXT}@0`];
    const staged = status(
      'deployment-1',
      { version_id: CURRENT, percentage: 100 },
      { version_id: NEXT, percentage: 0 },
    );

    function stagedActivation(...statusReads: Array<CloudflareCommandResult>) {
      const base = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
      let staged = false;
      let readBeforeUpload = false;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'deployments') {
          if (!staged) {
            const read = readBeforeUpload ? previous : beforeUpload;
            readBeforeUpload = true;
            return read;
          }
          const read = statusReads.shift();
          if (read) {
            return read;
          }
        }
        staged ||= args.includes(`${NEXT}@0`);
        return base(args);
      });
      const sleep = vi.fn(async (_milliseconds: number) => {});
      return {
        runWrangler,
        sleep,
        options: {
          runWrangler,
          verifyUploader: () => true,
          workerName: 'my-worker',
          workersDevSubdomain: 'example',
          message: encodeCloudflareVersionMessage([]),
          fetch: async () => Response.json({ ready: true }),
          versionHistoryRetryDelaysMs: [17, 29],
          sleep,
        },
      };
    }

    it.each([false, true])(
      'waits out known older deployments after activation (preserveTriggers: %s)',
      async (preserveTriggers) => {
        const { options, runWrangler, sleep } = stagedActivation(staged, previous, staged);
        const result = await activateCloudflareVersion({ ...options, preserveTriggers });

        expect(result).toMatchObject({ ok: true, versionId: NEXT });
        expect(sleep.mock.calls).toEqual([[17], [29]]);
        expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'triggers')).toHaveLength(
          preserveTriggers ? 0 : 1,
        );
        expect(deployRequests(runWrangler)).toEqual([staging, [`${NEXT}@100`]]);
      },
    );

    it.each([false, true])(
      'leaves ownership unconfirmed on stale status timeout (preserveTriggers: %s)',
      async (preserveTriggers) => {
        const { options, runWrangler, sleep } = stagedActivation(staged, staged, staged, staged);
        const result = await activateCloudflareVersion({ ...options, preserveTriggers });

        expect(result).toMatchObject({
          ok: false,
          versionId: NEXT,
          activeVersionId: null,
          diagnostic: expect.stringContaining('deployment-1'),
        });
        expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'triggers')).toHaveLength(0);
        expect(deployRequests(runWrangler)).toEqual([staging, [`${NEXT}@100`]]);
        expect(sleep.mock.calls).toEqual([[17], [29]]);
      },
    );

    it('skips staging cleanup when failed status reads are followed by a different deployment ID', async () => {
      const { options, runWrangler } = stagedActivation(
        { ...ok(), status: 1 },
        { ...ok(), status: 1 },
        { ...ok(), status: 1 },
        status(
          'other-staging',
          { version_id: CURRENT, percentage: 100 },
          { version_id: NEXT, percentage: 0 },
        ),
      );

      const result = await activateCloudflareVersion(options);

      expect(deployRequests(runWrangler)).toEqual([staging]);
      expect(result).toMatchObject({
        ok: false,
        reason: 'status-failed',
        beforeActivation: true,
        rollback: 'unsafe',
      });
    });

    it('stops when the staging write does not report its deployment ID', async () => {
      const { options, runWrangler } = stagedActivation();

      const result = await activateCloudflareVersion({
        ...options,
        runWrangler: (operation, command) => {
          const result = runWrangler(operation, command);
          return operation.type === 'versions.deploy' ? ok() : result;
        },
      });

      expect(deployRequests(runWrangler)).toEqual([staging]);
      expect(result).toMatchObject({
        ok: false,
        reason: 'status-failed',
        beforeActivation: true,
        diagnostic:
          "Cloudflare accepted Void's 0% staging deployment but did not return its ID, so Void stopped and left it in place.",
      });
      expect(result).not.toHaveProperty('rollback');
    });

    it('explains how to clear the pair when the staging write does not report its ID', async () => {
      const { options, runWrangler } = stagedActivation();

      const result = await activateCloudflareVersion({
        ...options,
        accountId: 'account-1',
        runWrangler: (operation, command) => {
          const result = runWrangler(operation, command);
          return operation.type === 'versions.deploy' ? ok() : result;
        },
      });

      expect(result).toMatchObject({ ok: false, reason: 'status-failed' });
      expect(result.ok ? '' : result.diagnostic).toContain(
        `has ${CURRENT} at 100% and ${NEXT} at 0%`,
      );
    });

    it('waits for Cloudflare to show its 0% staging deployment before activating', async () => {
      const { options, runWrangler, sleep } = stagedActivation(previous);

      await expect(activateCloudflareVersion(options)).resolves.toMatchObject({
        ok: true,
        versionId: NEXT,
      });
      expect(sleep.mock.calls).toEqual([[17]]);
      expect(deployRequests(runWrangler)).toEqual([staging, [`${NEXT}@100`]]);
    });

    it.each([
      ['a different active version', concurrent, CONCURRENT],
      [
        'a different staged version',
        status(
          'concurrent',
          { version_id: CURRENT, percentage: 100 },
          { version_id: CONCURRENT, percentage: 0 },
        ),
        CURRENT,
      ],
    ] as const)(
      'stops at %s during the wait without another traffic write',
      async (_kind, read, activeVersionId) => {
        const { options, runWrangler, sleep } = stagedActivation(previous, read);

        await expect(activateCloudflareVersion(options)).resolves.toEqual({
          ok: false,
          reason: 'deployment-changed',
          beforeActivation: true,
          versionId: NEXT,
          previousVersionId: CURRENT,
          activeVersionId,
          rollback: 'not-needed',
        });
        expect(sleep.mock.calls).toEqual([[17]]);
        expect(deployRequests(runWrangler)).toEqual([staging]);
        expect(runWrangler.mock.calls.some(([args]) => args[0] === 'triggers')).toBe(false);
      },
    );

    it.each([
      ['a different deployment ID', 'concurrent'],
      ['no deployment ID', undefined],
    ] as const)(
      'stops at once when the previous version shows under %s during the wait',
      async (_kind, id) => {
        // Another deployment of the previous version can be someone's rollback, so it is not lag.
        const { options, runWrangler, sleep } = stagedActivation(
          previous,
          status(id, { version_id: CURRENT, percentage: 100 }),
        );

        const result = await activateCloudflareVersion({ ...options, accountId: 'account-1' });

        expect(result).toMatchObject({
          ok: false,
          reason: 'deployment-changed',
          activeVersionId: CURRENT,
          // An earlier stale read could also hide the real previous deployment, so Void doesn't
          // claim that nothing was left behind.
          rollback: 'unsafe',
        });
        expect(result).not.toHaveProperty('diagnostic');
        expect(sleep.mock.calls).toEqual([[17]]);
        expect(deployRequests(runWrangler)).toEqual([staging]);
      },
    );

    it('does not activate over a rollback that shows before its staging deployment', async () => {
      const { options, runWrangler, sleep } = stagedActivation(
        status('rollback', { version_id: CURRENT, percentage: 100 }),
        status(
          'deployment-1',
          { version_id: CURRENT, percentage: 100 },
          { version_id: NEXT, percentage: 0 },
        ),
      );

      await expect(activateCloudflareVersion(options)).resolves.toMatchObject({
        ok: false,
        reason: 'deployment-changed',
      });
      expect(sleep).not.toHaveBeenCalled();
      expect(deployRequests(runWrangler)).toEqual([staging]);
    });

    it('stops without a write when another staging deployment shows during the wait', async () => {
      const { options, runWrangler } = stagedActivation(
        previous,
        status(
          'staged',
          { version_id: CURRENT, percentage: 100 },
          { version_id: NEXT, percentage: 0 },
        ),
      );

      await expect(activateCloudflareVersion(options)).resolves.toMatchObject({
        ok: false,
        reason: 'deployment-changed',
        activeVersionId: CURRENT,
        rollback: 'not-needed',
      });
      expect(deployRequests(runWrangler)).toEqual([staging]);
    });

    it('clears its staging deployment if the status only catches up during the final ownership check', async () => {
      const { options, runWrangler, sleep } = stagedActivation(previous, previous, previous);

      await expect(activateCloudflareVersion(options)).resolves.toEqual({
        ok: false,
        reason: 'deployment-changed',
        beforeActivation: true,
        versionId: NEXT,
        previousVersionId: CURRENT,
        activeVersionId: CURRENT,
        rollback: 'succeeded',
      });
      expect(sleep.mock.calls).toEqual([[17], [29]]);
      expect(deployRequests(runWrangler)).toEqual([staging, [`${CURRENT}@100`]]);
    });

    it.each([
      ['another deployment', concurrent, CONCURRENT],
      ['the pre-staging deployment', previous, CURRENT],
    ] as const)(
      'leaves production alone when the final ownership check sees %s',
      async (_kind, read, activeVersionId) => {
        const { options, runWrangler, sleep } = stagedActivation(
          previous,
          previous,
          previous,
          read,
        );

        await expect(activateCloudflareVersion(options)).resolves.toEqual({
          ok: false,
          reason: 'deployment-changed',
          beforeActivation: true,
          versionId: NEXT,
          previousVersionId: CURRENT,
          activeVersionId,
          rollback: 'unsafe',
        });
        expect(sleep.mock.calls).toEqual([[17], [29]]);
        expect(deployRequests(runWrangler)).toEqual([staging]);
      },
    );

    it('keeps waiting after a failed read and activates once the staging deployment shows', async () => {
      const { options, runWrangler, sleep } = stagedActivation(previous, { ...ok(), status: 1 });

      await expect(activateCloudflareVersion(options)).resolves.toMatchObject({
        ok: true,
        versionId: NEXT,
      });
      expect(sleep.mock.calls).toEqual([[17], [29]]);
      expect(deployRequests(runWrangler)).toEqual([staging, [`${NEXT}@100`]]);
    });

    it('clears its staging deployment after failed reads if the ownership check confirms it', async () => {
      const { options, runWrangler, sleep } = stagedActivation(
        previous,
        { ...ok(), status: 1 },
        { ...ok(), status: 1 },
      );

      await expect(activateCloudflareVersion(options)).resolves.toEqual({
        ok: false,
        reason: 'status-failed',
        beforeActivation: true,
        status: 1,
        versionId: NEXT,
        previousVersionId: CURRENT,
        activeVersionId: CURRENT,
        rollback: 'succeeded',
      });
      expect(sleep.mock.calls).toEqual([[17], [29]]);
      expect(deployRequests(runWrangler)).toEqual([staging, [`${CURRENT}@100`]]);
    });

    it('explains how to clear the pair when it cannot confirm its staging deployment', async () => {
      const { options } = stagedActivation(previous, previous, previous, previous);

      const result = await activateCloudflareVersion({ ...options, accountId: 'account-1' });

      expect(result).toMatchObject({ ok: false, rollback: 'unsafe' });
      expect(result.ok ? '' : result.diagnostic).toContain(
        `has ${CURRENT} at 100% and ${NEXT} at 0%`,
      );
    });

    it.each([
      [
        'a different deployment with the staged split',
        status(
          'other-staging',
          { version_id: CURRENT, percentage: 100 },
          { version_id: NEXT, percentage: 0 },
        ),
        [],
      ],
      ['its own staging deployment', undefined, [[`${CURRENT}@100`]]],
      [
        'the new version at 100% after a write that returned no ID',
        status('unknown-activation', { version_id: NEXT, percentage: 100 }),
        [[`${CURRENT}@100`]],
      ],
    ] as const)(
      'after a failed activation, cleans up only when it sees %s',
      async (_kind, cleanupRead, cleanupWrites) => {
        const staged = status(
          'deployment-1',
          { version_id: CURRENT, percentage: 100 },
          { version_id: NEXT, percentage: 0 },
        );
        // The cleanup read sees the staging deployment unless the case gives another one.
        const { options, runWrangler } = stagedActivation(staged, cleanupRead ?? staged);

        const result = await activateCloudflareVersion({
          ...options,
          runWrangler: (operation, command) => {
            const result = runWrangler(operation, command);
            return operation.type === 'versions.deploy' &&
              operation.versions.some(
                (version) => version.versionId === NEXT && version.percentage === 100,
              )
              ? { ...ok(), status: 1 }
              : result;
          },
        });

        expect(result).toMatchObject({
          ok: false,
          reason: 'activation-failed',
          rollback: cleanupWrites.length ? 'succeeded' : 'unsafe',
        });
        expect(deployRequests(runWrangler)).toEqual([staging, [`${NEXT}@100`], ...cleanupWrites]);
      },
    );

    it('after a failed activation that returned an ID, cleans up only that deployment', async () => {
      const staged = status(
        'deployment-1',
        { version_id: CURRENT, percentage: 100 },
        { version_id: NEXT, percentage: 0 },
      );
      const { options, runWrangler } = stagedActivation(
        staged,
        status('other', { version_id: NEXT, percentage: 100 }),
      );

      const result = await activateCloudflareVersion({
        ...options,
        runWrangler: (operation, command) => {
          const result = runWrangler(operation, command);
          return operation.type === 'versions.deploy' &&
            operation.versions.some(
              (version) => version.versionId === NEXT && version.percentage === 100,
            )
            ? { ...ok(), status: 1, data: { id: 'activation-1' } }
            : result;
        },
      });

      expect(result).toMatchObject({ ok: false, reason: 'activation-failed', rollback: 'unsafe' });
      expect(deployRequests(runWrangler)).toEqual([staging, [`${NEXT}@100`]]);
    });

    it('stops at a split during the wait without writing traffic', async () => {
      const { options, runWrangler, sleep } = stagedActivation(
        previous,
        status(
          'concurrent',
          { version_id: CURRENT, percentage: 50 },
          { version_id: CONCURRENT, percentage: 50 },
        ),
      );

      await expect(activateCloudflareVersion(options)).resolves.toEqual({
        ok: false,
        reason: 'traffic-split-unsupported',
        versionId: NEXT,
        previousVersionId: CURRENT,
      });
      expect(sleep.mock.calls).toEqual([[17]]);
      expect(deployRequests(runWrangler)).toEqual([staging]);
    });

    it('does not read or write through an uploader that changes during the wait', async () => {
      const { options, runWrangler, sleep } = stagedActivation(previous);
      let trusted = true;
      sleep.mockImplementation(async () => {
        trusted = false;
      });

      await expect(
        activateCloudflareVersion({ ...options, verifyUploader: () => trusted }),
      ).resolves.toMatchObject({
        ok: false,
        reason: 'uploader-changed',
        beforeActivation: true,
        rollback: 'unsafe',
      });
      expect(sleep.mock.calls).toEqual([[17]]);
      expect(runWrangler.mock.invocationCallOrder.at(-1)).toBeLessThan(
        sleep.mock.invocationCallOrder[0],
      );
      expect(deployRequests(runWrangler)).toEqual([staging]);
    });
  });

  it.each([
    [
      'adds beforeActivation when the final status read fails',
      { ...ok(), status: 7 },
      { reason: 'status-failed', status: 7, beforeActivation: true },
    ],
    [
      'adds beforeActivation when the final status read reports a different deployment',
      ok(JSON.stringify({ versions: [{ version_id: CONCURRENT, percentage: 100 }] })),
      {
        reason: 'deployment-changed',
        activeVersionId: CONCURRENT,
        rollback: 'not-needed',
        beforeActivation: true,
      },
    ],
    [
      'reports the traffic split from the final status read',
      ok(
        JSON.stringify({
          versions: [
            { version_id: CURRENT, percentage: 50 },
            { version_id: CONCURRENT, percentage: 50 },
          ],
        }),
      ),
      { reason: 'traffic-split-unsupported' },
    ],
  ] as const)(
    '%s after readiness succeeds on the path without a staging deployment',
    async (_title, read, expected) => {
      const base = runner();
      let statusReads = 0;
      const runWrangler = operationFixture((args: Array<string>) => {
        if (args[0] === 'deployments' && ++statusReads === 2) {
          return read;
        }
        return base(args);
      });

      await expect(
        activateCloudflareVersion({
          runWrangler,
          verifyUploader: () => true,
          workerName: 'my-worker',
          message: encodeCloudflareVersionMessage([]),
          fetch: async () => Response.json({ ready: true }),
        }),
      ).resolves.toEqual({
        ok: false,
        versionId: NEXT,
        previousVersionId: CURRENT,
        ...expected,
      });
      expect(deployRequests(runWrangler)).toEqual([]);
    },
  );

  it('does not stage over a production owner that changed after upload', async () => {
    let statusCalls = 0;
    const runWrangler = operationFixture(async (args: Array<string>) => {
      if (args[0] === 'deployments') {
        statusCalls++;
        const versionId = statusCalls === 1 ? CURRENT : CONCURRENT;
        return ok(JSON.stringify({ versions: [{ version_id: versionId, percentage: 100 }] }));
      }
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(JSON.stringify([{ id: CURRENT, annotations: {} }]));
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        return ok(`Worker Version ID: ${NEXT}`);
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'developer-platform-experience',
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'deployment-changed',
      activeVersionId: CONCURRENT,
      rollback: 'not-needed',
    });
    expect(
      runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'deploy'),
    ).toBe(false);
  });

  it('does not use Access fallback staging after a concurrent activation', async () => {
    let statusCalls = 0;
    const runWrangler = operationFixture(async (args: Array<string>) => {
      if (args[0] === 'deployments') {
        statusCalls++;
        const versionId = statusCalls === 1 ? CURRENT : CONCURRENT;
        return ok(JSON.stringify({ versions: [{ version_id: versionId, percentage: 100 }] }));
      }
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(JSON.stringify([{ id: CURRENT, annotations: {} }]));
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        return ok(
          `Worker Version ID: ${NEXT}\nVersion Preview Alias URL: https://void-ready-abc-my-worker.developer-platform-experience.workers.dev`,
        );
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => new Response('error code: 1050', { status: 403 }),
        readinessAttempts: 1,
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'deployment-changed',
      activeVersionId: CONCURRENT,
      rollback: 'not-needed',
    });
    expect(
      runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'deploy'),
    ).toBe(false);
  });

  it('restores the prior deployment when a zero-percent version is not ready', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'developer-platform-experience',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => new Response('not ready', { status: 503 }),
        sleep: async () => {},
        readinessAttempts: 1,
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'readiness-failed',
      rollback: 'succeeded',
    });

    const deployCalls = runWrangler.mock.calls.filter(
      ([args]) => args[0] === 'versions' && args[1] === 'deploy',
    );
    expect(deployCalls[0][0]).toEqual(expect.arrayContaining([`${CURRENT}@100`, `${NEXT}@0`]));
    expect(deployCalls[1][0]).toContain(`${CURRENT}@100`);
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'triggers')).toBe(false);
  });

  it('does not restore failed readiness staging over a concurrent candidate', async () => {
    let deploymentVersions = [{ version_id: CURRENT, percentage: 100 }];
    let deploymentId = 'initial';
    let deployCalls = 0;
    const runWrangler = operationFixture(async (args: Array<string>) => {
      if (args[0] === 'deployments') {
        return ok(JSON.stringify({ id: deploymentId, versions: deploymentVersions }));
      }
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(JSON.stringify([{ id: CURRENT, annotations: {} }]));
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        return ok(`Worker Version ID: ${NEXT}`);
      }
      if (args[0] === 'versions' && args[1] === 'deploy') {
        deployCalls++;
        deploymentId = 'staged';
        deploymentVersions = [
          { version_id: CURRENT, percentage: 100 },
          { version_id: NEXT, percentage: 0 },
        ];
        return { ...ok(), data: { id: deploymentId } };
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        workersDevSubdomain: 'developer-platform-experience',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => {
          deploymentId = 'concurrent';
          deploymentVersions = [
            { version_id: CURRENT, percentage: 100 },
            { version_id: CONCURRENT, percentage: 0 },
          ];
          return new Response('not ready', { status: 503 });
        },
        sleep: async () => {},
        readinessAttempts: 1,
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'readiness-failed',
      rollback: 'unsafe',
    });
    expect(deployCalls).toBe(1);
    expect(deploymentVersions).toEqual([
      { version_id: CURRENT, percentage: 100 },
      { version_id: CONCURRENT, percentage: 0 },
    ]);
  });

  it('does not invoke a changed uploader to restore zero-percent staging', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    let verification = 0;

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => ++verification < 4,
        workerName: 'my-worker',
        workersDevSubdomain: 'developer-platform-experience',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => new Response('not ready', { status: 503 }),
        sleep: async () => {},
        readinessAttempts: 1,
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'readiness-failed',
      rollback: 'unsafe',
    });

    expect(runWrangler.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
      ['deployments', 'status'],
      ['versions', 'upload'],
      ['versions', 'list'],
      ['deployments', 'status'],
      ['versions', 'deploy'],
    ]);
  });

  it('bootstraps a proven first deploy when account preview URLs are disabled', async () => {
    const runWrangler = runner({
      upload: ok(`Worker Version ID: ${NEXT}`),
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://first.example.workers.dev`),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first-with-secret',
        message: encodeCloudflareVersionMessage([]),
        allowFirstDeploymentBootstrap: true,
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({
      ok: true,
      previewUrl: 'https://first-with-secret.example.workers.dev',
    });
    expect(runWrangler.mock.calls.map(([args]) => args[0])).toEqual([
      'deployments',
      'versions',
      'deployments',
      'deploy',
      'deployments',
      'deployments',
      'triggers',
      'deployments',
      'deployments',
    ]);
  });

  it('waits for a new Worker to propagate beyond the normal preview retry window', async () => {
    const runWrangler = runner({
      upload: ok(`Worker Version ID: ${NEXT}`),
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://first.example.workers.dev`),
    });
    let probes = 0;
    const cancel = vi.fn();
    const sleep = vi.fn(async () => {});
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'first',
      message: encodeCloudflareVersionMessage([]),
      allowFirstDeploymentBootstrap: true,
      sleep,
      fetch: async () => {
        probes++;
        return probes <= 8
          ? new Response(new ReadableStream({ cancel }), { status: 404 })
          : Response.json({ ready: true });
      },
    });
    expect(result).toMatchObject({ ok: true, versionId: NEXT });
    expect(probes).toBe(9);
    expect(cancel).toHaveBeenCalledTimes(8);
    expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'deploy')).toHaveLength(1);
  });

  it('bounds a first-deploy readiness wait by elapsed time and fails closed', async () => {
    const runWrangler = runner({
      upload: ok(`Worker Version ID: ${NEXT}`),
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://first.example.workers.dev`),
    });
    let time = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    let probes = 0;
    try {
      const result = await activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first',
        message: encodeCloudflareVersionMessage([]),
        allowFirstDeploymentBootstrap: true,
        readinessAttempts: 100,
        sleep: async (milliseconds) => {
          time += milliseconds;
        },
        fetch: async () => {
          probes++;
          time += 10_000;
          return new Response(null, { status: 503 });
        },
      });
      expect(result).toMatchObject({ ok: false, reason: 'bootstrap-readiness-failed' });
      expect(probes).toBeLessThanOrEqual(6);
      expect(time).toBeLessThanOrEqual(70_000);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { atomic: false, becomesReady: true, timeout: 300_000 },
    { atomic: false, becomesReady: false, timeout: 300_000 },
    { atomic: true, becomesReady: false, timeout: 60_000 },
  ])(
    'bounds Custom Domain propagation to $timeout ms (atomic=$atomic, ready=$becomesReady)',
    async ({ atomic, becomesReady, timeout }) => {
      const runWrangler = runner({
        ...(atomic
          ? {}
          : {
              status: { stdout: '', stderr: 'Worker not found. [code: 10007]', status: 1 },
              upload: { stdout: '', stderr: LOCAL_DURABLE_MIGRATION_ERROR, status: 1 },
            }),
        bootstrap: ok(`Current Version ID: ${NEXT}`),
      });
      let time = 0;
      let probes = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
      try {
        const result = await activateCloudflareVersion({
          runWrangler,
          verifyUploader: () => true,
          workerName: 'custom-app',
          atomic,
          message: encodeCloudflareVersionMessage([], customDomainTriggers('app.example.com')),
          sleep: async (milliseconds) => {
            time += milliseconds;
          },
          fetch: async (url, options) => {
            expect(url).toBe('https://app.example.com/__void/ready');
            expect(options?.headers).toEqual({ 'user-agent': 'void-deploy-readiness/1' });
            probes++;
            time += 2000;
            if (becomesReady && probes > 30) {
              return Response.json({ ready: true });
            }
            throw new Error('getaddrinfo ENOTFOUND app.example.com');
          },
        });
        if (becomesReady) {
          expect(result).toMatchObject({ ok: true, versionId: NEXT });
          expect(probes).toBe(31);
          expect(time).toBeGreaterThan(60_000);
        } else {
          expect(result).toMatchObject({
            ok: false,
            reason: atomic ? 'atomic-readiness-failed' : 'bootstrap-readiness-failed',
            diagnostic: expect.stringContaining('retry `void deploy --platform cloudflare`'),
          });
        }
        expect(time).toBeLessThanOrEqual(timeout + 2000);
        expect(probes).toBeLessThanOrEqual(Math.ceil(timeout / 2000));
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('rolls traffic back when trigger activation fails', async () => {
    const runWrangler = runner({ triggers: { ...ok(), status: 1 } });
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'my-worker',
      message: encodeCloudflareVersionMessage([]),
      fetch: async () => Response.json({ ready: true }),
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'triggers-failed',
      rollback: 'succeeded',
      previousVersionId: CURRENT,
      activeVersionId: CURRENT,
      triggersRestored: 'yes',
    });
    expect(deployRequests(runWrangler)).toEqual([[`${NEXT}@100`], [`${CURRENT}@100`]]);
    expect(await productionTraffic(runWrangler)).toEqual([
      { version_id: CURRENT, percentage: 100 },
    ]);
    expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'triggers')).toHaveLength(2);
  });

  it('restores live traffic changes made after the previous version upload', async () => {
    const immutable = triggersWith({
      routes: [{ pattern: 'old.example.com', custom_domain: true }],
      crons: ['0 * * * *'],
      observability: { enabled: false },
      logpush: true,
    });
    const liveTraffic = {
      workers_dev: false,
      preview_urls: false,
      routes: [...immutable.routes, { pattern: 'production.example.com', custom_domain: true }],
    };
    const base = runner({
      versions: ok(
        JSON.stringify([
          {
            id: CURRENT,
            number: 1,
            annotations: {
              'workers/message': encodeCloudflareVersionMessage([], immutable),
            },
          },
        ]),
      ),
      triggers: { ...ok(), status: 1 },
    });
    const publications: Array<Record<string, unknown>> = [];
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'triggers') {
        publications.push(readConfigArg(args));
      }
      return base(args);
    });
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'my-worker',
      previousTrafficConfig: liveTraffic,
      queueConsumerCleanup: ['orphaned-queue'],
      message: encodeCloudflareVersionMessage([], {
        ...immutable,
        preserveRoutes: true,
        preserveWorkersDev: true,
        preservePreviewUrls: true,
        crons: ['*/10 * * * *'],
        observability: { enabled: true, traces: { enabled: true } },
        logpush: false,
      }),
      fetch: async () => Response.json({ ready: true }),
    });
    expect(result).toMatchObject({ ok: false, reason: 'triggers-failed', rollback: 'succeeded' });
    expect(publications).toHaveLength(2);
    expect(publications[0]).toMatchObject({
      ...liveTraffic,
      triggers: { crons: ['*/10 * * * *'] },
      observability: { enabled: true, traces: { enabled: true } },
      logpush: false,
    });
    expect(publications[1]).toMatchObject({
      ...liveTraffic,
      triggers: { crons: ['0 * * * *'] },
      observability: { enabled: false },
      logpush: true,
    });
    expect(publications[1].queues).toEqual({ consumers: [] });
  });

  it('keeps the new version live when the previous version has only opaque triggers', async () => {
    const opaque = triggersWith({
      preserve: true,
      preserveRoutes: true,
      preserveWorkersDev: true,
      preservePreviewUrls: true,
    });
    const liveTraffic = {
      workers_dev: false,
      preview_urls: false,
      routes: [{ pattern: 'production.example.com', custom_domain: true }],
    };
    const runWrangler = runner({
      versions: ok(
        JSON.stringify([
          {
            id: CURRENT,
            number: 1,
            annotations: {
              'workers/message': encodeCloudflareVersionMessage([], opaque),
            },
          },
        ]),
      ),
      triggers: { ...ok(), status: 1 },
    });

    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'my-worker',
      previousTrafficConfig: liveTraffic,
      message: encodeCloudflareVersionMessage([], {
        ...opaque,
        preserve: undefined,
        crons: ['*/10 * * * *'],
      }),
      fetch: async () => Response.json({ ready: true }),
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'triggers-failed',
      rollback: 'unavailable',
      previousVersionId: CURRENT,
      activeVersionId: NEXT,
      triggersRestored: 'no',
      restoreSkipped: 'no-trigger-snapshot',
    });
    // Readiness staging, then activation; no switch back to the opaque version.
    expect(deployRequests(runWrangler)).toEqual([[`${CURRENT}@100`, `${NEXT}@0`], [`${NEXT}@100`]]);
    expect(await productionTraffic(runWrangler)).toEqual([{ version_id: NEXT, percentage: 100 }]);
    expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'triggers')).toHaveLength(1);
  });

  it('keeps the new version live when the previous version has no trigger snapshot', async () => {
    const runWrangler = runner({
      triggers: { ...ok(), status: 1 },
      versions: ok(
        JSON.stringify([
          {
            id: CURRENT,
            annotations: { 'workers/message': encodeCloudflareVersionMessage([]) },
          },
        ]),
      ),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'my-worker',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'triggers-failed',
      rollback: 'unavailable',
      activeVersionId: NEXT,
      triggersRestored: 'no',
      restoreSkipped: 'no-trigger-snapshot',
    });
    expect(deployRequests(runWrangler)).toEqual([[`${NEXT}@100`]]);
    expect(await productionTraffic(runWrangler)).toEqual([{ version_id: NEXT, percentage: 100 }]);
    expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'triggers')).toHaveLength(1);
  });

  it('does not invoke a changed uploader to roll traffic back after activation', async () => {
    const runWrangler = runner();
    let verification = 0;
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => ++verification < 4,
      workerName: 'my-worker',
      message: encodeCloudflareVersionMessage([]),
      fetch: async () => Response.json({ ready: true }),
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'uploader-changed',
      rollback: 'unsafe',
      previousVersionId: CURRENT,
    });
    expect(runWrangler.mock.calls.at(-1)![0]).toContain(`${NEXT}@100`);
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'triggers')).toBe(false);
  });

  it('accepts the first deployment when status reports no deployments', async () => {
    const runWrangler = runner({
      status: { stdout: '', stderr: 'The Worker first has no deployments.', status: 1 },
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, previousVersionId: null });
  });

  it('treats a missing Worker version list as an empty inheritance baseline', async () => {
    const base = runner({
      status: {
        stdout: '',
        stderr: 'This Worker does not exist on your account. [code: 10007]',
        status: 1,
      },
    });
    let uploaded = false;
    const runWrangler = operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'list') {
        return uploaded
          ? ok(JSON.stringify([{ id: NEXT, number: 1 }]))
          : { stdout: '', stderr: 'Worker not found. [code: 10007]', status: 1 };
      }
      if (args[0] === 'versions' && args[1] === 'upload') {
        uploaded = true;
      }
      return base(args);
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        workerName: 'first',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, previousVersionId: null });
  });

  it.each([undefined, CURRENT, CONCURRENT])(
    'rejects a stale custom-route readiness version %s before candidate activation',
    async (versionId) => {
      const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
      const result = await activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'private-app',
        requireVersionMetadata: true,
        readinessAttempts: 1,
        message: encodeCloudflareVersionMessage([], customDomainTriggers('app.example.com')),
        fetch: async () => Response.json({ ready: true, versionId }),
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'readiness-failed',
        rollback: 'succeeded',
      });
      const deployments = runWrangler.mock.calls.filter(
        ([args]) => args[0] === 'versions' && args[1] === 'deploy',
      );
      expect(deployments.some(([args]) => args.includes(`${NEXT}@100`))).toBe(false);
      expect(deployments[0]?.[0]).toContain(`${NEXT}@0`);
      expect(deployments.at(-1)?.[0]).toContain(`${CURRENT}@100`);
    },
  );

  it('waits for the actual candidate on a private custom route and ignores disabled previews', async () => {
    const runWrangler = runner();
    const sleep = vi.fn(async () => {});
    const fetcher = vi.fn(async () =>
      Response.json({ ready: true, versionId: fetcher.mock.calls.length === 1 ? CURRENT : NEXT }),
    );
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'private-app',
      requireVersionMetadata: true,
      readinessAttempts: 2,
      readinessHeaders: { 'CF-Access-Client-Secret': 'must-not-leak' },
      message: encodeCloudflareVersionMessage([], customDomainTriggers('app.example.com')),
      fetch: fetcher,
      sleep,
    });
    expect(result).toMatchObject({ ok: true, versionId: NEXT });
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetcher.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(url).toBe('https://app.example.com/__void/ready');
      expect(init.headers).not.toHaveProperty('CF-Access-Client-Secret');
      expect(init.headers).toHaveProperty(
        'Cloudflare-Workers-Version-Overrides',
        `private-app="${NEXT}"`,
      );
    }
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('keeps probing a staged candidate while the version override still reaches the previous version', async () => {
    const runWrangler = runner();
    const fetcher = vi.fn(async () =>
      Response.json({ ready: true, versionId: fetcher.mock.calls.length <= 8 ? CURRENT : NEXT }),
    );
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'private-app',
      requireVersionMetadata: true,
      message: encodeCloudflareVersionMessage([], customDomainTriggers('app.example.com')),
      fetch: fetcher,
      sleep: async () => {},
    });
    expect(result).toMatchObject({ ok: true, versionId: NEXT });
    expect(fetcher).toHaveBeenCalledTimes(9);
    const deployments = runWrangler.mock.calls.filter(
      ([args]) => args[0] === 'versions' && args[1] === 'deploy',
    );
    expect(deployments.at(-1)?.[0]).toContain(`${NEXT}@100`);
  });

  it('honors an explicit staged readiness attempt count past the default deadline', async () => {
    let elapsed = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => elapsed);
    try {
      const result = await activateCloudflareVersion({
        runWrangler: runner(),
        verifyUploader: () => true,
        workerName: 'private-app',
        requireVersionMetadata: true,
        message: encodeCloudflareVersionMessage([], customDomainTriggers('app.example.com')),
        readinessAttempts: 45,
        sleep: async (milliseconds) => {
          elapsed += milliseconds;
        },
        fetch: async () =>
          Response.json({ ready: true, versionId: elapsed >= 65_000 ? NEXT : CURRENT }),
      });
      expect(result).toMatchObject({ ok: true, versionId: NEXT });
    } finally {
      clock.mockRestore();
    }
  });

  it('retains a version mismatch when the final readiness probe returns 503', async () => {
    let attempts = 0;
    const result = await activateCloudflareVersion({
      runWrangler: runner(),
      verifyUploader: () => true,
      workerName: 'private-app',
      requireVersionMetadata: true,
      message: encodeCloudflareVersionMessage([], customDomainTriggers('app.example.com')),
      readinessAttempts: 12,
      sleep: async () => {},
      fetch: async () =>
        ++attempts === 12
          ? new Response(null, { status: 503 })
          : Response.json({ ready: true, versionId: CURRENT }),
    });
    expect(result).toMatchObject({
      reason: 'readiness-failed',
      diagnostic: expect.stringContaining(`expected versionId ${NEXT}`),
    });
    expect(result).toMatchObject({
      diagnostic: expect.stringContaining(
        `11. HTTP 200 (ready=true, versionId="${CURRENT}")\n  12. HTTP 503`,
      ),
    });
    expect(result).toMatchObject({ diagnostic: expect.not.stringContaining('  1. ') });
  });

  it('bounds a staged readiness wait by elapsed time and restores the previous version', async () => {
    const runWrangler = runner();
    let time = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    let probes = 0;
    try {
      const result = await activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'private-app',
        requireVersionMetadata: true,
        message: encodeCloudflareVersionMessage([], customDomainTriggers('app.example.com')),
        sleep: async (milliseconds) => {
          time += milliseconds;
        },
        fetch: async () => {
          probes++;
          time += 10_000;
          return Response.json({ ready: true, versionId: CURRENT });
        },
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'readiness-failed',
        diagnostic: expect.stringContaining(`HTTP 200 (ready=true, versionId="${CURRENT}")`),
      });
      expect(probes).toBeLessThanOrEqual(6);
      expect(time).toBeLessThanOrEqual(70_000);
      const deployments = runWrangler.mock.calls.filter(
        ([args]) => args[0] === 'versions' && args[1] === 'deploy',
      );
      expect(deployments.some(([args]) => args.includes(`${NEXT}@100`))).toBe(false);
      expect(deployments.at(-1)?.[0]).toContain(`${CURRENT}@100`);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['missing', 'stable', 'wrong-version', 'access-denied', 'atomic'])(
    'fails closed for a binding-preserving handoff without a usable preview (%s)',
    async (scenario) => {
      const url =
        scenario === 'stable'
          ? 'https://handoff.example.workers.dev'
          : scenario === 'wrong-version'
            ? `https://${CURRENT.slice(0, 8)}-handoff.example.workers.dev`
            : `https://${NEXT.slice(0, 8)}-handoff.example.workers.dev`;
      const runWrangler = runner({
        upload: ok(
          `Worker Version ID: ${NEXT}${scenario === 'missing' ? '' : `\nVersion Preview URL: ${url}`}`,
        ),
      });
      const fetcher = vi.fn(async () => new Response('error code: 1050', { status: 403 }));
      const result = await activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'handoff',
        preserveTriggers: true,
        requirePreviewForReadiness: true,
        atomic: scenario === 'atomic',
        readinessAttempts: 1,
        message: encodeCloudflareVersionMessage([]),
        fetch: fetcher,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: scenario === 'access-denied' ? 'readiness-access-denied' : 'preview-unavailable',
      });
      expect(
        runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'deploy'),
      ).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(scenario === 'access-denied' ? 1 : 0);
    },
  );

  it('accepts a genuine immutable candidate preview without changing handoff bindings', async () => {
    const url = `https://${NEXT.slice(0, 8)}-handoff.example.workers.dev`;
    const runWrangler = runner({
      upload: ok(`Worker Version ID: ${NEXT}\nVersion Preview URL: ${url}`),
    });
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'handoff',
      preserveTriggers: true,
      requirePreviewForReadiness: true,
      message: encodeCloudflareVersionMessage([]),
      fetch: async (value) => {
        expect(value).toBe(`${url}/__void/ready`);
        return Response.json({ ready: true });
      },
    });
    expect(result).toMatchObject({ ok: true, versionId: NEXT });
  });

  it('probes a custom route when workers.dev and preview URLs are disabled', async () => {
    const runWrangler = runner({
      upload: ok(`Worker Version ID: ${NEXT}`),
    });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));
    const triggerConfig = triggersWith({
      workers_dev: false,
      preview_urls: false,
      routes: [{ pattern: 'app.example.com/*', zone_name: 'example.com' }],
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'private-app',
        workersDevSubdomain: 'account',
        readinessHeaders: { 'CF-Access-Client-Secret': 'must-not-leak' },
        message: encodeCloudflareVersionMessage([], triggerConfig),
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({ ok: true, previewUrl: 'https://app.example.com' });
    expect(fetcher).toHaveBeenCalledWith(
      'https://app.example.com/__void/ready',
      expect.objectContaining({
        headers: {
          'user-agent': 'void-deploy-readiness/1',
          'Cloudflare-Workers-Version-Overrides': `private-app="${NEXT}"`,
        },
      }),
    );
  });

  describe('custom-route readiness Access origin', () => {
    const accessHeaders = {
      'CF-Access-Client-Id': 'service-id',
      'CF-Access-Client-Secret': 'service-secret',
    };
    const routeTriggers = () =>
      triggersWith({
        workers_dev: false,
        preview_urls: false,
        routes: [{ pattern: 'app.example.com/*', zone_name: 'example.com' }],
      });
    const firstDeployRunner = () =>
      runner({
        status: { stdout: '', stderr: 'This Worker does not exist. [code: 10007]', status: 1 },
        upload: { stdout: '', stderr: LOCAL_DURABLE_MIGRATION_ERROR, status: 1 },
        bootstrap: ok(`Current Version ID: ${NEXT}`),
      });
    const probeCalls = (fetcher: { mock: { calls: Array<unknown> } }) =>
      fetcher.mock.calls as unknown as Array<[string, RequestInit]>;

    it.each([
      ['https://App.Example.com/', 'https://app.example.com'],
      ['https://app.example.com:443', 'https://app.example.com'],
      ['https://app.example.com:8443', 'https://app.example.com:8443'],
      ['https://*.example.com', undefined],
      ['https://app*.example.com', undefined],
      ['http://app.example.com', undefined],
      ['https://app.example.com/path', undefined],
      [undefined, undefined],
    ])('normalizes the readiness Access origin %s to %s', (value, expected) => {
      expect(normalizeReadinessAccessOrigin(value)).toBe(expected);
    });

    it('does not let the opt-in origin bypass the workers.dev guard', async () => {
      const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
      const fetcher = vi.fn(async () => Response.json({ ready: true }));

      await expect(
        activateCloudflareVersion({
          runWrangler,
          verifyUploader: () => true,
          workerName: 'private-app',
          workersDevSubdomain: 'cached',
          readinessHeaders: accessHeaders,
          readinessHeadersOrigin: 'https://private-app.cached.workers.dev',
          readinessAttempts: 1,
          message: encodeCloudflareVersionMessage(
            [],
            triggersWith({ workers_dev: true, preview_urls: false }),
          ),
          fetch: fetcher,
        }),
      ).resolves.toMatchObject({ ok: false, reason: 'readiness-failed' });
      expect(fetcher).not.toHaveBeenCalled();
    });

    it.each(['https://app.example.com', 'https://App.Example.com/'])(
      'sends Access headers to a staged custom route whose origin is opted in (%s)',
      async (origin) => {
        const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
        const fetcher = vi.fn(async () => Response.json({ ready: true }));

        await expect(
          activateCloudflareVersion({
            runWrangler,
            verifyUploader: () => true,
            workerName: 'private-app',
            readinessHeaders: accessHeaders,
            readinessHeadersOrigin: origin,
            message: encodeCloudflareVersionMessage([], routeTriggers()),
            fetch: fetcher,
          }),
        ).resolves.toMatchObject({ ok: true, previewUrl: 'https://app.example.com' });
        expect(fetcher).toHaveBeenCalledWith(
          'https://app.example.com/__void/ready',
          expect.objectContaining({
            headers: {
              'user-agent': 'void-deploy-readiness/1',
              ...accessHeaders,
              'Cloudflare-Workers-Version-Overrides': `private-app="${NEXT}"`,
            },
          }),
        );
      },
    );

    it.each([
      ['no opt-in', undefined],
      ['another origin', 'https://other.example.com'],
      ['another port', 'https://app.example.com:8443'],
      ['an http origin', 'http://app.example.com'],
      ['a path', 'https://app.example.com/__void'],
      ['a query', 'https://app.example.com/?token=1'],
      ['credentials', 'https://user:pass@app.example.com'],
      ['a bare hostname', 'app.example.com'],
    ])(
      'withholds Access headers from a staged custom route with %s and reports its origin',
      async (_case, origin) => {
        const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
        const fetcher = vi.fn(async () => new Response('error code: 1050', { status: 403 }));

        const result = await activateCloudflareVersion({
          runWrangler,
          verifyUploader: () => true,
          workerName: 'private-app',
          readinessHeaders: { 'CF-Access-Client-Secret': 'must-not-leak' },
          readinessHeadersOrigin: origin,
          readinessAttempts: 1,
          message: encodeCloudflareVersionMessage([], routeTriggers()),
          fetch: fetcher,
        });
        expect(result).toMatchObject({
          ok: false,
          reason: 'readiness-access-denied',
          rollback: 'succeeded',
          customRouteReadinessOrigin: 'https://app.example.com',
        });
        expect(fetcher).toHaveBeenCalledTimes(1);
        const [url, init] = probeCalls(fetcher)[0];
        expect(url).toBe('https://app.example.com/__void/ready');
        expect(init.headers).not.toHaveProperty('CF-Access-Client-Secret');
      },
    );

    it('keeps the generic Access denial after credentials reach the opted-in origin', async () => {
      const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
      const fetcher = vi.fn(async () => new Response('error code: 1050', { status: 403 }));

      const result = await activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'private-app',
        readinessHeaders: accessHeaders,
        readinessHeadersOrigin: 'https://app.example.com',
        readinessAttempts: 1,
        message: encodeCloudflareVersionMessage([], routeTriggers()),
        fetch: fetcher,
      });
      expect(result).toMatchObject({ ok: false, reason: 'readiness-access-denied' });
      expect(result).not.toHaveProperty('customRouteReadinessOrigin');
      expect(probeCalls(fetcher)[0][1].headers).toMatchObject(accessHeaders);
    });

    it('sends Access headers when a denied preview alias falls back to the opted-in custom route', async () => {
      const alias = 'https://void-ready-abc-private-app.developer-platform-experience.workers.dev';
      const runWrangler = runner({
        upload: ok(`Worker Version ID: ${NEXT}\nVersion Preview Alias URL: ${alias}`),
      });
      const fetcher = vi.fn(async (input: string | URL | Request) =>
        String(input).startsWith(alias)
          ? new Response('error code: 1050', { status: 403 })
          : Response.json({ ready: true }),
      );

      await expect(
        activateCloudflareVersion({
          runWrangler,
          verifyUploader: () => true,
          workerName: 'private-app',
          readinessHeaders: accessHeaders,
          readinessHeadersOrigin: 'https://app.example.com',
          message: encodeCloudflareVersionMessage(
            [],
            triggersWith({
              workers_dev: false,
              preview_urls: true,
              routes: [{ pattern: 'app.example.com', custom_domain: true }],
            }),
          ),
          fetch: fetcher,
          sleep: async () => {},
        }),
      ).resolves.toMatchObject({ ok: true, previewUrl: 'https://app.example.com' });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenLastCalledWith(
        'https://app.example.com/__void/ready',
        expect.objectContaining({
          headers: expect.objectContaining({
            ...accessHeaders,
            'Cloudflare-Workers-Version-Overrides': `private-app="${NEXT}"`,
          }),
        }),
      );
    });

    it.each([false, true])(
      'sends Access headers to a custom domain whose origin is opted in after bootstrap publication (atomic=%s)',
      async (atomic) => {
        const fetcher = vi.fn(async () => Response.json({ ready: true }));

        await expect(
          activateCloudflareVersion({
            runWrangler: atomic
              ? runner({ bootstrap: ok(`Current Version ID: ${NEXT}`) })
              : firstDeployRunner(),
            verifyUploader: () => true,
            workerName: 'bootstrap-private',
            atomic,
            readinessHeaders: accessHeaders,
            readinessHeadersOrigin: 'https://bootstrap.example.com',
            message: encodeCloudflareVersionMessage(
              [],
              customDomainTriggers('bootstrap.example.com'),
            ),
            fetch: fetcher,
          }),
        ).resolves.toMatchObject({ ok: true, previewUrl: 'https://bootstrap.example.com' });
        const [url, init] = probeCalls(fetcher)[0];
        expect(url).toBe('https://bootstrap.example.com/__void/ready');
        expect(init.headers).toMatchObject(accessHeaders);
      },
    );

    it.each([
      ['bootstrap', false, undefined],
      ['bootstrap', false, 'https://other.example.com'],
      ['bootstrap', false, 'http://bootstrap.example.com'],
      ['atomic', true, undefined],
      ['atomic', true, 'https://bootstrap.example.com/path'],
    ])(
      'withholds Access headers from a custom domain after %s publication (atomic=%s, opt-in %s) and reports its origin',
      async (kind, atomic, origin) => {
        const fetcher = vi.fn(async () => new Response('error code: 1050', { status: 403 }));

        const result = await activateCloudflareVersion({
          runWrangler: atomic
            ? runner({ bootstrap: ok(`Current Version ID: ${NEXT}`) })
            : firstDeployRunner(),
          verifyUploader: () => true,
          workerName: 'bootstrap-private',
          atomic,
          readinessHeaders: { 'CF-Access-Client-Secret': 'must-not-leak' },
          readinessHeadersOrigin: origin,
          readinessAttempts: 1,
          message: encodeCloudflareVersionMessage(
            [],
            customDomainTriggers('bootstrap.example.com'),
          ),
          fetch: fetcher,
        });
        expect(result).toMatchObject({
          ok: false,
          reason: `${kind}-readiness-access-denied`,
          customRouteReadinessOrigin: 'https://bootstrap.example.com',
        });
        const [url, init] = probeCalls(fetcher)[0];
        expect(url).toBe('https://bootstrap.example.com/__void/ready');
        expect(init.headers).not.toHaveProperty('CF-Access-Client-Secret');
      },
    );
  });

  it.each([false, true])('requires the served UUID after bootstrap (atomic=%s)', async (atomic) => {
    const runWrangler = runner({
      ...(atomic
        ? {}
        : {
            status: { stdout: '', stderr: 'Worker not found. [code: 10007]', status: 1 },
            upload: { stdout: '', stderr: LOCAL_DURABLE_MIGRATION_ERROR, status: 1 },
          }),
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://bootstrap.example.workers.dev`),
    });
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'bootstrap',
      atomic,
      requireVersionMetadata: true,
      readinessAttempts: 1,
      message: encodeCloudflareVersionMessage([]),
      fetch: async () => Response.json({ ready: true, versionId: CURRENT }),
    });
    expect(result).toMatchObject({
      ok: false,
      reason: atomic ? 'atomic-readiness-failed' : 'bootstrap-readiness-failed',
      versionId: NEXT,
    });
  });

  it('probes a custom route after first-deployment bootstrap', async () => {
    const triggerConfig = customDomainTriggers('bootstrap.example.com');
    const runWrangler = runner({
      status: { stdout: '', stderr: 'This Worker does not exist. [code: 10007]', status: 1 },
      upload: {
        stdout: '',
        stderr: 'Durable Object migrations require deploy. [code: 10211]',
        status: 1,
      },
      bootstrap: ok(`Current Version ID: ${NEXT}`),
    });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'bootstrap-private',
        message: encodeCloudflareVersionMessage([], triggerConfig),
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({
      ok: true,
      previewUrl: 'https://bootstrap.example.com',
      previousVersionId: null,
    });
    expect(fetcher).toHaveBeenCalledWith(
      'https://bootstrap.example.com/__void/ready',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('stops bootstrap before readiness when its custom domain cannot be published', async () => {
    const runWrangler = runner({
      status: { stdout: '', stderr: 'Worker not found. [code: 10007]', status: 1 },
      upload: { stdout: '', stderr: LOCAL_DURABLE_MIGRATION_ERROR, status: 1 },
      bootstrap: ok(`Current Version ID: ${NEXT}`),
      triggers: { stdout: '', stderr: 'Domain publication failed.', status: 1 },
    });
    const fetcher = vi.fn();
    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'first-private',
      message: encodeCloudflareVersionMessage([], customDomainTriggers('app.example.com')),
      fetch: fetcher,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'triggers-failed',
      versionId: NEXT,
      activeVersionId: NEXT,
      rollback: 'unavailable',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'repairs a concurrent bootstrap owner (during readiness=%s)',
    async (duringReadiness) => {
      const concurrentConfig = customDomainTriggers('other.example.com');
      const base = runner({
        status: { stdout: '', stderr: 'Worker not found. [code: 10007]', status: 1 },
        upload: { stdout: '', stderr: LOCAL_DURABLE_MIGRATION_ERROR, status: 1 },
        bootstrap: ok(`Current Version ID: ${NEXT}`),
      });
      let bootstrapped = false;
      let superseded = false;
      const published: Array<unknown> = [];
      const runWrangler = operationFixture((args: Array<string>) => {
        if (superseded && args[0] === 'deployments') {
          return ok(JSON.stringify({ versions: [{ version_id: CONCURRENT, percentage: 100 }] }));
        }
        if (bootstrapped && args[0] === 'versions' && args[1] === 'list') {
          return ok(
            JSON.stringify([
              {
                id: CONCURRENT,
                annotations: {
                  'workers/message': encodeCloudflareVersionMessage([], concurrentConfig),
                },
              },
            ]),
          );
        }
        if (args[0] === 'triggers') {
          published.push(readConfigArg(args));
        }
        const result = base(args);
        if (args[0] === 'deploy') {
          bootstrapped = true;
          superseded = !duringReadiness;
        }
        return result;
      });
      const fetcher = vi.fn(async () => {
        superseded = true;
        return Response.json({ ready: true });
      });
      const result = await activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first-private',
        message: encodeCloudflareVersionMessage([], {
          ...concurrentConfig,
          routes: [{ pattern: 'superseded.example.com', custom_domain: true }],
        }),
        fetch: fetcher,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'deployment-changed',
        activeVersionId: CONCURRENT,
        rollback: 'not-needed',
        triggerRepair: 'succeeded',
      });
      expect(published).toEqual([
        ...(duringReadiness
          ? [
              expect.objectContaining({
                routes: [{ pattern: 'superseded.example.com', custom_domain: true }],
                workers_dev: false,
                preview_urls: false,
              }),
            ]
          : []),
        expect.objectContaining({
          routes: concurrentConfig.routes,
          workers_dev: false,
          preview_urls: false,
        }),
      ]);
      expect(fetcher).toHaveBeenCalledTimes(duringReadiness ? 1 : 0);
    },
  );

  it('bootstraps first-deploy Durable Object migrations after Cloudflare error 10211', async () => {
    const base = runner({
      status: { stdout: '', stderr: 'The Worker first has no deployments.', status: 1 },
      upload: { stdout: '', stderr: '', status: 1, errorCode: 10_211 },
      bootstrap: ok(
        `Current Version ID: ${NEXT}\nVersion Preview URL: https://2e209d56-first.example.workers.dev`,
      ),
    });
    const secretPayloads: Array<unknown> = [];
    const secretPaths: Array<string> = [];
    const runWrangler = operationFixture((args: Array<string>) => {
      if (
        (args[0] === 'deploy' || (args[0] === 'versions' && args[1] === 'upload')) &&
        args.includes('--secrets-file')
      ) {
        const path = args[args.indexOf('--secrets-file') + 1];
        secretPaths.push(path);
        secretPayloads.push(JSON.parse(readFileSync(path, 'utf8')));
      }
      return base(args);
    });
    const fetcher = vi.fn(async () => Response.json({ ready: true }));

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first',
        configPath: '/app/wrangler.jsonc',
        assetsDirectoryOverride: '/app/.void/deploy/cloudflare/assets',
        message: encodeCloudflareVersionMessage(['0001_init.sql']),
        candidateSecrets: { API_TOKEN: 'first-secret' },
        fetch: fetcher,
      }),
    ).resolves.toEqual({
      ok: true,
      versionId: NEXT,
      previewUrl: 'https://first.example.workers.dev',
      previousVersionId: null,
      workersDevSubdomain: 'example',
    });
    expect(runWrangler.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
      ['deployments', 'status'],
      ['versions', 'upload'],
      ['deployments', 'status'],
      ['deploy', '-c'],
      ['deployments', 'status'],
      ['deployments', 'status'],
      ['triggers', 'deploy'],
      ['deployments', 'status'],
      ['deployments', 'status'],
    ]);
    const deployArgs = runWrangler.mock.calls.find(([args]) => args[0] === 'deploy')![0];
    expect(deployArgs).toContain('--assets');
    expect(deployArgs).toContain('/app/.void/deploy/cloudflare/assets');
    expect(secretPayloads).toEqual([{ API_TOKEN: 'first-secret' }, { API_TOKEN: 'first-secret' }]);
    expect(new Set(secretPaths).size).toBe(1);
    expect(secretPaths.every((path) => !existsSync(path))).toBe(true);
    expect(fetcher).toHaveBeenCalledWith(
      'https://first.example.workers.dev/__void/ready',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('reports Access blocking the already-active first Worker bootstrap', async () => {
    const runWrangler = runner({
      status: { stdout: '', stderr: 'The Worker first has no deployments.', status: 1 },
      upload: {
        stdout: '',
        stderr: 'Durable Object migrations require deploy. [code: 10211]',
        status: 1,
      },
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://first.example.workers.dev`),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => new Response('error code: 1050', { status: 403 }),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'bootstrap-readiness-access-denied',
      rollback: 'unavailable',
    });
  });

  it('bootstraps a Worker that the Versions API cannot create', async () => {
    const runWrangler = runner({
      status: { stdout: '', stderr: 'This Worker does not exist. [code: 10007]', status: 1 },
      upload: {
        stdout: '',
        stderr:
          'You cannot upload a new version of a Worker that does not yet exist. Please run the `deploy` command first.',
        status: 1,
      },
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://first.example.workers.dev`),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first-static',
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, previousVersionId: null });
    expect(runWrangler.mock.calls.map(([args]) => args[0])).toEqual([
      'deployments',
      'versions',
      'deployments',
      'deploy',
      'deployments',
      'deployments',
      'triggers',
      'deployments',
      'deployments',
    ]);
  });

  it('never falls back to non-versioned deployment for an existing Worker', async () => {
    const runWrangler = runner({
      upload: {
        stdout: '',
        stderr: 'Durable Object migrations require deploy. [code: 10211]',
        status: 1,
      },
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'existing',
        message: encodeCloudflareVersionMessage(['0002_state.sql']),
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'upload-failed',
      status: 1,
      cloudflareErrorCode: 10_211,
      diagnostic: 'Durable Object migrations require deploy. [code: 10211]',
    });
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(false);
  });

  it('returns the validation diagnostic when uploading an existing Worker fails', async () => {
    const runWrangler = runner({
      upload: {
        stdout: 'Your Worker has access to these bindings:\nenv.PRIVATE_VALUE: "do-not-echo"',
        stderr:
          '\u001b[31m✘ [ERROR]\u001b[0m A request to the Cloudflare API failed.\n\n  Uncaught TypeError: Cannot read properties of undefined (reading "fetch")\n    at index.js:42:1\n  [code: 10021]\n',
        status: 1,
      },
    });

    const result = await activateCloudflareVersion({
      runWrangler,
      verifyUploader: () => true,
      workerName: 'existing',
      message: encodeCloudflareVersionMessage([]),
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'upload-failed',
      cloudflareErrorCode: 10_021,
      diagnostic: expect.stringContaining('Uncaught TypeError:'),
    });
    expect(JSON.stringify(result)).not.toContain('do-not-echo');
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(false);
    expect(runWrangler.mock.calls.some(([args]) => args.includes('--yes'))).toBe(false);
  });

  it('returns the validation diagnostic when a first-deployment bootstrap fails', async () => {
    const runWrangler = runner({
      status: { stdout: '', stderr: 'This Worker does not exist. [code: 10007]', status: 1 },
      upload: {
        stdout: '',
        stderr: 'You cannot upload a new version of a Worker that does not yet exist.',
        status: 1,
      },
      bootstrap: {
        stdout: '',
        stderr: '✘ [ERROR] Script startup exceeded CPU time limit. [code: 10021]',
        status: 1,
      },
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'new-worker',
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'bootstrap-failed',
      cloudflareErrorCode: 10_021,
      diagnostic: 'Script startup exceeded CPU time limit. [code: 10021]',
    });
  });

  it('classifies a Containers entitlement failure during version upload', async () => {
    const runWrangler = runner({
      upload: {
        stdout: '',
        stderr:
          'Authentication error [GET https://api.cloudflare.com/client/v4/accounts/acc/containers/me] status: 403',
        status: 1,
      },
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'sandbox-app',
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'upload-failed',
      status: 1,
      containersUnavailable: true,
      diagnostic:
        'Authentication error [GET https://api.cloudflare.com/client/v4/accounts/acc/containers/me] status: 403',
    });
  });

  it('classifies a Containers entitlement failure during first-deploy bootstrap', async () => {
    const runWrangler = runner({
      status: { stdout: '', stderr: 'This Worker does not exist. [code: 10007]', status: 1 },
      upload: {
        stdout: '',
        stderr: 'Durable Object migrations require deploy. [code: 10211]',
        status: 1,
      },
      bootstrap: {
        stdout: '',
        stderr:
          'Authentication error [GET https://api.cloudflare.com/client/v4/accounts/acc/containers/me] status: 403',
        status: 1,
      },
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'sandbox-app',
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'bootstrap-failed',
      status: 1,
      containersUnavailable: true,
      diagnostic:
        'Authentication error [GET https://api.cloudflare.com/client/v4/accounts/acc/containers/me] status: 403',
    });
  });

  it('bootstraps over the placeholder version created while provisioning a first secret', async () => {
    const runWrangler = runner({
      upload: {
        stdout: '',
        stderr: 'Durable Object migrations require deploy. [code: 10211]',
        status: 1,
      },
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://first.example.workers.dev`),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first-with-secret',
        message: encodeCloudflareVersionMessage(['0001_state.sql']),
        allowFirstDeploymentBootstrap: true,
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, previousVersionId: CURRENT });
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(true);
  });

  it("recognizes Wrangler's active secret-only draft without same-process provisioning proof", async () => {
    const runWrangler = runner({
      versions: ok(JSON.stringify([secretOnlyDraftVersion()])),
      upload: {
        stdout: '',
        stderr: 'Durable Object migrations require deploy. [code: 10211]',
        status: 1,
      },
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://first.example.workers.dev`),
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'first-with-existing-secret',
        message: encodeCloudflareVersionMessage(['0001_state.sql']),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, previousVersionId: CURRENT });
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(true);
  });

  it('rejects a secret-triggered version that also contains application configuration', async () => {
    const draft = secretOnlyDraftVersion();
    const version = {
      ...draft,
      annotations: {
        ...draft.annotations,
        'workers/message': 'deployed application',
      },
      resources: {
        ...draft.resources,
        bindings: [...draft.resources.bindings, { name: 'PUBLIC_VALUE', type: 'plain_text' }],
        script_runtime: {
          ...draft.resources.script_runtime,
          compatibility_date: '2026-09-01',
        },
      },
    };
    const runWrangler = runner({
      versions: ok(JSON.stringify([version])),
      upload: {
        stdout: '',
        stderr: 'Durable Object migrations require deploy. [code: 10211]',
        status: 1,
      },
    });

    await expect(
      activateCloudflareVersion({
        runWrangler,
        verifyUploader: () => true,
        workerName: 'existing-with-secret',
        message: encodeCloudflareVersionMessage(['0002_state.sql']),
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'upload-failed',
      status: 1,
      cloudflareErrorCode: 10_211,
      diagnostic: 'Durable Object migrations require deploy. [code: 10211]',
    });
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(false);
  });

  const firstSecretTriggers = triggersWith({
    preserveRoutes: true,
    preserveWorkersDev: true,
    preservePreviewUrls: true,
  });

  function firstSecretRunner(
    inspection: CloudflareCommandResult,
    upload: CloudflareCommandResult = {
      stdout: '',
      stderr: 'Durable Object migrations require deploy. [code: 10211]',
      status: 1,
    },
  ) {
    const base = runner({
      // Cloudflare's list response has annotations but no resources, unlike versions view.
      versions: ok(
        JSON.stringify([
          { id: CONCURRENT, number: 1, annotations: { 'workers/triggered_by': 'upload' } },
          { id: CURRENT, number: 2, annotations: { 'workers/triggered_by': 'secret' } },
        ]),
      ),
      upload,
      bootstrap: ok(`Current Version ID: ${NEXT}\nhttps://first.example.workers.dev`),
    });
    return operationFixture((args: Array<string>) => {
      if (args[0] === 'versions' && args[1] === 'view') {
        expect(args[2]).toBe(CURRENT);
        return inspection;
      }
      return base(args);
    });
  }

  it.each([{}, { limits: {} }])(
    'passes lifecycle preflight and retries a first secret-only deploy for runtime %j',
    async (limits) => {
      const draft = secretOnlyDraftVersion();
      const runWrangler = firstSecretRunner(
        ok(
          JSON.stringify({
            ...draft,
            resources: {
              ...draft.resources,
              script_runtime: { usage_model: 'standard', ...limits },
            },
          }),
        ),
      );
      const root = mkdtempSync(join(tmpdir(), 'void-secret-lifecycle-retry-'));
      const configPath = join(root, 'wrangler.jsonc');
      writeFileSync(
        configPath,
        JSON.stringify({
          migrations: [{ tag: 'live-v1', new_sqlite_classes: ['VoidLiveStreamDurableObject'] }],
        }),
      );
      const readMigrationTag = vi.fn(async () => null);
      try {
        await assertCloudflareDurableObjectLifecycleSupported({
          runWrangler,
          configPath,
          workerName: 'first-with-existing-secret',
          accountId: 'account',
          apiBaseUrl: 'https://api.cloudflare.test/client/v4',
          readMigrationTag,
        });
        expect(readMigrationTag).toHaveBeenCalledTimes(2);
        expect(
          runWrangler.mock.calls.some(([args]) => args[0] === 'deploy' || args[1] === 'upload'),
        ).toBe(false);
        await expect(
          activateCloudflareVersion({
            runWrangler,
            configPath,
            verifyUploader: () => true,
            verifyInheritedSecrets: true,
            workerName: 'first-with-existing-secret',
            message: encodeCloudflareVersionMessage(['0001_state.sql'], firstSecretTriggers),
            fetch: async () => Response.json({ ready: true }),
          }),
        ).resolves.toMatchObject({ ok: true, previousVersionId: CURRENT });
        expect(runWrangler.mock.calls.some(([args]) => args[1] === 'view')).toBe(true);
        expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'does not bootstrap an existing app for the local migration error (preserve triggers: %s)',
    async (preserveTriggers) => {
      const runWrangler = runner({
        upload: { stdout: '', stderr: LOCAL_DURABLE_MIGRATION_ERROR, status: 1 },
      });
      await expect(
        activateCloudflareVersion({
          runWrangler,
          workerName: 'existing',
          verifyUploader: () => true,
          preserveTriggers,
          message: encodeCloudflareVersionMessage([]),
        }),
      ).resolves.toMatchObject({
        ok: false,
        reason: 'upload-failed',
        diagnostic: LOCAL_DURABLE_MIGRATION_ERROR,
      });
      expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(false);
    },
  );

  it('does not bootstrap a secret-only draft after an unrelated upload failure', async () => {
    const runWrangler = firstSecretRunner(ok(JSON.stringify(secretOnlyDraftVersion())), {
      stdout: '',
      stderr: 'Authentication failed. [code: 10000]',
      status: 1,
    });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'first-with-secret',
        verifyUploader: () => true,
        message: encodeCloudflareVersionMessage([]),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'upload-failed', cloudflareErrorCode: 10_000 });
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(false);
  });

  it.each([{ limits: { cpu_ms: 100 } }, { limits: null }, { compatibility_date: '2026-09-01' }])(
    'preserves existing traffic when the secret-triggered version has runtime settings %j',
    async (runtime) => {
      const draft = secretOnlyDraftVersion();
      const runWrangler = firstSecretRunner(
        ok(
          JSON.stringify({
            ...draft,
            resources: {
              ...draft.resources,
              script_runtime: { usage_model: 'standard', ...runtime },
            },
          }),
        ),
      );
      await expect(
        activateCloudflareVersion({
          runWrangler,
          verifyUploader: () => true,
          workerName: 'existing-with-secret',
          message: encodeCloudflareVersionMessage([], firstSecretTriggers),
        }),
      ).resolves.toMatchObject({ ok: false, reason: 'traffic-preservation-unavailable' });
      expect(
        runWrangler.mock.calls.some(([args]) => args[1] === 'upload' || args[0] === 'deploy'),
      ).toBe(false);
    },
  );

  it.each([
    { stdout: '', stderr: 'Permission denied', status: 1 },
    ok('invalid JSON'),
    ok(JSON.stringify({ ...secretOnlyDraftVersion(), id: CONCURRENT })),
  ])(
    'does not bypass traffic preservation when inspection fails or returns another version',
    async (inspection) => {
      const runWrangler = firstSecretRunner(inspection);
      await expect(
        activateCloudflareVersion({
          runWrangler,
          verifyUploader: () => true,
          workerName: 'existing-with-secret',
          message: encodeCloudflareVersionMessage([], firstSecretTriggers),
        }),
      ).resolves.toMatchObject({ ok: false, reason: 'traffic-preservation-unavailable' });
      expect(
        runWrangler.mock.calls.some(([args]) => args[1] === 'upload' || args[0] === 'deploy'),
      ).toBe(false);
    },
  );
});

describe('Cloudflare trigger synchronization recovery', () => {
  const keptNew = {
    ok: false,
    reason: 'triggers-failed',
    versionId: NEXT,
    previousVersionId: CURRENT,
    activeVersionId: NEXT,
    rollback: 'unavailable',
    triggersRestored: 'no',
  };

  it('switches back to a Void version with a trigger snapshot and replays its triggers', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE],
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      ok: false,
      reason: 'triggers-failed',
      activeVersionId: CURRENT,
      rollback: 'succeeded',
      triggersRestored: 'yes',
    });
    expect(result).not.toHaveProperty('restoreSkipped');
    expect(fixture.deploys).toEqual([[`${NEXT}@100`], [`${CURRENT}@100`]]);
    expect(fixture.owner()).toEqual([{ version_id: CURRENT, percentage: 100 }]);
    expect(fixture.triggerCalls()).toBe(2);
  });

  it.each([
    {
      kind: 'a version deployed without Void',
      previous: { id: CURRENT, number: 1, annotations: { 'workers/triggered_by': 'upload' } },
      restoreSkipped: 'no-trigger-snapshot',
    },
    {
      kind: 'a Wrangler secret-only draft',
      previous: { ...secretOnlyDraftVersion(), number: 1 },
      restoreSkipped: 'placeholder',
    },
    {
      kind: "Void's zero-binding secret placeholder",
      previous: {
        id: CURRENT,
        number: 1,
        annotations: {
          'workers/message': 'void:secret-draft',
          'workers/triggered_by': 'deployment',
        },
      },
      previousSource: voidZeroBindingPlaceholder(),
      restoreSkipped: 'placeholder',
    },
    {
      kind: 'a version that only reuses the placeholder marker',
      previous: {
        id: CURRENT,
        number: 1,
        annotations: {
          'workers/message': 'void:secret-draft',
          'workers/triggered_by': 'deployment',
        },
      },
      previousSource: {
        ...voidZeroBindingPlaceholder(),
        modules: [
          {
            name: 'index.js',
            content_type: 'application/javascript+module',
            content_base64: (Buffer as BufferConstructor)
              .from('export default { fetch() { return app(); } };\n')
              .toString('base64'),
          },
        ],
      },
      restoreSkipped: 'no-trigger-snapshot',
    },
  ])('keeps this deploy live when the previous version is $kind', async (setup) => {
    const fixture = recoveryActivation({ ...setup, triggers: [TRIGGER_FAILURE] });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toEqual({
      ...keptNew,
      status: 1,
      diagnostic: 'Queue "jobs" already has a consumer. [code: 11004]',
      restoreSkipped: setup.restoreSkipped,
    });
    expect(fixture.deploys).toEqual([[`${NEXT}@100`]]);
    expect(fixture.owner()).toEqual([{ version_id: NEXT, percentage: 100 }]);
    expect(fixture.triggerCalls()).toBe(1);
  });

  it.each(
    [
      {
        kind: 'Void placeholder marker',
        annotations: {
          'workers/message': 'void:secret-draft',
          'workers/triggered_by': 'deployment',
        },
      },
      { kind: 'Wrangler secret version', annotations: { 'workers/triggered_by': 'secret' } },
    ].flatMap((setup) => [false, true].map((atomic) => ({ ...setup, atomic }))),
  )(
    'does not offer a rollback to a $kind it could not read (atomic: $atomic)',
    async ({ annotations, atomic }) => {
      // No previousSource: the fixture's `versions.view` fails.
      const fixture = recoveryActivation({
        previous: { id: CURRENT, number: 1, annotations },
        triggers: [TRIGGER_FAILURE],
        atomic,
      });
      const result = await activateCloudflareVersion(fixture.options);
      expect(result).toMatchObject({ ...keptNew, rollback: 'unavailable' });
      expect(result).not.toHaveProperty('restoreSkipped');
      expect(fixture.owner()).toEqual([{ version_id: NEXT, percentage: 100 }]);
    },
  );

  it("keeps this deploy live over Void's secret draft through the bootstrap path", async () => {
    const fixture = sdkDraftActivation();
    const original = fixture.runWrangler.getMockImplementation()!;
    fixture.runWrangler.mockImplementation(async (operation) =>
      operation.type === 'triggers.deploy' ? TRIGGER_FAILURE : original(operation),
    );
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      ...keptNew,
      diagnostic: 'Queue "jobs" already has a consumer. [code: 11004]',
      restoreSkipped: 'placeholder',
    });
    expect(fixture.operations.filter((op) => op.type === 'versions.deploy')).toEqual([]);
    expect(
      await fixture.runWrangler({ type: 'deployments.status', workerName: 'app' }),
    ).toMatchObject({
      data: { versions: [{ version_id: NEXT, percentage: 100 }] },
    });
  });

  it('keeps an atomic publish live when its triggers fail', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE],
      atomic: true,
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      ...keptNew,
      diagnostic: 'Queue "jobs" already has a consumer. [code: 11004]',
      restoreSkipped: 'atomic',
    });
    expect(fixture.deploys).toEqual([]);
    expect(fixture.owner()).toEqual([{ version_id: NEXT, percentage: 100 }]);
    expect(fixture.triggerCalls()).toBe(1);
  });

  it('reports this deploy live when the switch back is refused', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE],
      deploys: [ok(), { stdout: '', stderr: 'Cloudflare refused the deployment.', status: 1 }],
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      reason: 'triggers-failed',
      activeVersionId: NEXT,
      rollback: 'failed',
      triggersRestored: 'no',
    });
    expect(fixture.deploys).toEqual([[`${NEXT}@100`], [`${CURRENT}@100`]]);
    expect(fixture.owner()).toEqual([{ version_id: NEXT, percentage: 100 }]);
    expect(fixture.triggerCalls()).toBe(1);
  });

  it('reads the owner again when the switch back was applied but its command was killed', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE],
      deploys: [ok(), { stdout: '', stderr: '', status: 1, signal: 'SIGTERM', applied: true }],
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      reason: 'triggers-failed',
      activeVersionId: CURRENT,
      rollback: 'failed',
      triggersRestored: 'no',
    });
    expect(fixture.owner()).toEqual([{ version_id: CURRENT, percentage: 100 }]);
    expect(fixture.triggerCalls()).toBe(1);
  });

  it('reads the owner again after a forced switch back fails', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE],
      deploys: [
        ok(),
        { stdout: '', stderr: 'Secrets changed. [code: 10220]', status: 1, errorCode: 10_220 },
        { stdout: '', stderr: '', status: 1, error: 'socket hang up', applied: true },
      ],
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      reason: 'triggers-failed',
      activeVersionId: CURRENT,
      rollback: 'failed',
      triggersRestored: 'no',
    });
    expect(fixture.deploys).toEqual([[`${NEXT}@100`], [`${CURRENT}@100`], [`${CURRENT}@100`]]);
    expect(fixture.owner()).toEqual([{ version_id: CURRENT, percentage: 100 }]);
  });

  it('reports the previous version live when the uploader changes after the switch back', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE],
      verifyUploaderAfterRestore: false,
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      reason: 'triggers-failed',
      activeVersionId: CURRENT,
      rollback: 'unsafe',
      triggersRestored: 'no',
    });
    expect(fixture.deploys).toEqual([[`${NEXT}@100`], [`${CURRENT}@100`]]);
    expect(fixture.owner()).toEqual([{ version_id: CURRENT, percentage: 100 }]);
    expect(fixture.triggerCalls()).toBe(1);
  });

  it('reports the previous version live without its triggers when the replay fails', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE, TRIGGER_FAILURE],
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      reason: 'triggers-failed',
      activeVersionId: CURRENT,
      rollback: 'failed',
      triggersRestored: 'no',
    });
    expect(fixture.deploys).toEqual([[`${NEXT}@100`], [`${CURRENT}@100`]]);
    expect(fixture.owner()).toEqual([{ version_id: CURRENT, percentage: 100 }]);
    expect(fixture.triggerCalls()).toBe(2);
  });

  it('reports an unknown owner when status cannot be read after the trigger failure', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE],
      statusFailsAfter: 'first-trigger-failure',
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      reason: 'triggers-failed',
      activeVersionId: null,
      rollback: 'unsafe',
      triggersRestored: 'no',
      diagnostic: 'Queue "jobs" already has a consumer. [code: 11004]',
    });
    expect(result).not.toHaveProperty('restoreSkipped');
    expect(fixture.deploys).toEqual([[`${NEXT}@100`]]);
    expect(fixture.owner()).toEqual([{ version_id: NEXT, percentage: 100 }]);
  });

  it('reports an unknown owner and trigger state when status fails during the replay', async () => {
    const fixture = recoveryActivation({
      previous: VOID_SCHEMA_2_PREVIOUS,
      triggers: [TRIGGER_FAILURE],
      statusFailsAfter: 'restore',
    });
    const result = await activateCloudflareVersion(fixture.options);
    expect(result).toMatchObject({
      reason: 'triggers-failed',
      activeVersionId: null,
      rollback: 'failed',
      triggersRestored: 'unknown',
    });
    expect(fixture.deploys).toEqual([[`${NEXT}@100`], [`${CURRENT}@100`]]);
    expect(fixture.triggerCalls()).toBe(1);
  });
});

describe('Workers Builds placeholder adoption', () => {
  const omittedTraffic = triggersWith({
    preserveRoutes: true,
    preserveWorkersDev: true,
    preservePreviewUrls: true,
  });
  const placeholderVersions = ok(
    JSON.stringify([{ id: CURRENT, number: 1, annotations: { 'workers/triggered_by': 'upload' } }]),
  );

  it('publishes over the placeholder as a first deployment despite omitted traffic settings', async () => {
    const runWrangler = runner({
      versions: placeholderVersions,
      bootstrap: ok(`Worker Version ID: ${NEXT}\nhttps://my-worker.example.workers.dev`),
    });
    const result = await activateCloudflareVersion({
      runWrangler,
      workerName: 'my-worker',
      verifyUploader: () => true,
      verifyInheritedSecrets: true,
      adoptPlaceholderVersionId: CURRENT,
      message: encodeCloudflareVersionMessage([], omittedTraffic),
      fetch: async () => Response.json({ ready: true }),
    });
    expect(result).toMatchObject({
      ok: true,
      versionId: NEXT,
      previousVersionId: CURRENT,
    });
    expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'deploy')).toHaveLength(1);
    expect(
      runWrangler.mock.calls.some(([args]) => args[0] === 'versions' && args[1] === 'upload'),
    ).toBe(false);
  });

  it.each([false, true])(
    'prepares migrations before publishing over the placeholder (atomic=%s)',
    async (atomic) => {
      const order: Array<string> = [];
      const runWrangler = runner({
        versions: placeholderVersions,
        bootstrap: ok(`Worker Version ID: ${NEXT}\nhttps://my-worker.example.workers.dev`),
      });
      const beforeUpload = vi.fn(async () => {
        order.push('migrations');
      });
      const result = await activateCloudflareVersion({
        runWrangler: async (operation, options) => {
          if (operation.type === 'worker.deploy') {
            order.push('deploy');
          }
          return runWrangler(operation, options);
        },
        workerName: 'my-worker',
        verifyUploader: () => true,
        adoptPlaceholderVersionId: CURRENT,
        ...(atomic ? { atomic: true } : {}),
        beforeUpload,
        message: encodeCloudflareVersionMessage([], omittedTraffic),
        fetch: async () => Response.json({ ready: true }),
      });
      expect(result).toMatchObject({ ok: true, versionId: NEXT, previousVersionId: CURRENT });
      expect(beforeUpload).toHaveBeenCalledOnce();
      expect(order).toEqual(['migrations', 'deploy']);
    },
  );

  it('does not prepare migrations once the uploader changed', async () => {
    const runWrangler = runner({ versions: placeholderVersions });
    const beforeUpload = vi.fn(async () => {});
    let checks = 0;
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => ++checks === 1,
        adoptPlaceholderVersionId: CURRENT,
        beforeUpload,
        message: encodeCloudflareVersionMessage([], omittedTraffic),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'uploader-changed' });
    expect(beforeUpload).not.toHaveBeenCalled();
    expect(runWrangler.mock.calls.some(([args]) => args[0] === 'deploy')).toBe(false);
  });

  it('stops when another version replaced the placeholder', async () => {
    const runWrangler = runner({ versions: placeholderVersions });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        adoptPlaceholderVersionId: CONCURRENT,
        message: encodeCloudflareVersionMessage([], omittedTraffic),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'deployment-changed',
      beforeActivation: true,
      previousVersionId: CONCURRENT,
      activeVersionId: CURRENT,
      rollback: 'not-needed',
    });
    expect(
      runWrangler.mock.calls.some(([args]) => args[1] === 'upload' || args[0] === 'deploy'),
    ).toBe(false);
  });

  it('does not adopt when triggers are preserved', async () => {
    const runWrangler = runner({ versions: placeholderVersions });
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        adoptPlaceholderVersionId: CONCURRENT,
        preserveTriggers: true,
        message: encodeCloudflareVersionMessage([], omittedTraffic),
        fetch: async () => Response.json({ ready: true }),
        sleep: async () => {},
        readinessAttempts: 1,
      }),
    ).resolves.not.toMatchObject({ reason: 'deployment-changed' });
  });

  it('publishes over the placeholder atomically when the deploy is atomic', async () => {
    const runWrangler = runner({
      versions: placeholderVersions,
      bootstrap: ok(`Worker Version ID: ${NEXT}\nhttps://my-worker.example.workers.dev`),
    });
    const onProgress = vi.fn();
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        adoptPlaceholderVersionId: CURRENT,
        atomic: true,
        onProgress,
        message: encodeCloudflareVersionMessage([], omittedTraffic),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT, previousVersionId: CURRENT });
    expect(onProgress).toHaveBeenCalledWith('Publishing the Worker atomically...');
    expect(runWrangler.mock.calls.filter(([args]) => args[0] === 'deploy')).toHaveLength(1);
  });

  it('looks up the workers.dev subdomain for a staged candidate without a preview URL', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    const resolveWorkersDevSubdomain = vi.fn(async () => ({
      ok: true as const,
      subdomain: 'example',
    }));
    const fetcher = vi.fn(async () => Response.json({ ready: true }));
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        resolveWorkersDevSubdomain,
        message: encodeCloudflareVersionMessage([]),
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({ ok: true, versionId: NEXT });
    expect(resolveWorkersDevSubdomain).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(
      'https://my-worker.example.workers.dev/__void/ready',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Cloudflare-Workers-Version-Overrides': `my-worker="${NEXT}"`,
        }),
      }),
    );
  });

  it('stops before the subdomain lookup when the uploader changed', async () => {
    const runWrangler = runner({ upload: ok(`Worker Version ID: ${NEXT}`) });
    const resolveWorkersDevSubdomain = vi.fn(async () => ({
      ok: false as const,
      reason: 'uploader-changed' as const,
    }));
    await expect(
      activateCloudflareVersion({
        runWrangler,
        workerName: 'my-worker',
        verifyUploader: () => true,
        resolveWorkersDevSubdomain,
        message: encodeCloudflareVersionMessage([]),
        fetch: async () => Response.json({ ready: true }),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'uploader-changed',
      versionId: NEXT,
      rollback: 'not-needed',
    });
    expect(deployRequests(runWrangler)).toEqual([]);
  });
});

describe('traffic preservation precheck', () => {
  function configs(source: Record<string, unknown>) {
    const directory = mkdtempSync(join(tmpdir(), 'void-traffic-precheck-'));
    const sourceConfigPath = join(directory, 'wrangler.json');
    const configPath = join(directory, 'generated.json');
    writeFileSync(sourceConfigPath, JSON.stringify({ name: 'my-worker', ...source }));
    writeFileSync(configPath, JSON.stringify({ name: 'my-worker', ...source }));
    return { directory, sourceConfigPath, configPath };
  }

  function activeVersion(version: Record<string, unknown> | null) {
    return operationFixture((args: Array<string>) => {
      if (args[0] === 'deployments') {
        return version
          ? ok(JSON.stringify({ versions: [{ version_id: CURRENT, percentage: 100 }] }))
          : {
              stdout: '',
              stderr: 'This Worker does not exist on your account. [code: 10007]',
              status: 1,
            };
      }
      if (args[0] === 'versions' && args[1] === 'list') {
        return ok(JSON.stringify([{ number: 1, ...version }]));
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
  }

  const foreignVersion = {
    id: CURRENT,
    annotations: { 'workers/triggered_by': 'upload' },
    resources: { bindings: [], script: { last_deployed_from: 'dash' } },
  };

  it('refuses a foreign Worker whose traffic settings the config omits', async () => {
    const paths = configs({});
    try {
      await expect(
        canPreserveCloudflareTraffic({
          ...paths,
          runWrangler: activeVersion(foreignVersion),
          workerName: 'my-worker',
        }),
      ).resolves.toBe(false);
    } finally {
      rmSync(paths.directory, { recursive: true, force: true });
    }
  });

  it('allows declared traffic, recorded values, Void versions, placeholders and new Workers', async () => {
    const declared = configs({ workers_dev: true, preview_urls: false, routes: [] });
    const omitted = configs({});
    try {
      const runWrangler = activeVersion(foreignVersion);
      const check = (options: Partial<Parameters<typeof canPreserveCloudflareTraffic>[0]>) =>
        canPreserveCloudflareTraffic({
          ...omitted,
          runWrangler,
          workerName: 'my-worker',
          ...options,
        });
      await expect(check(declared)).resolves.toBe(true);
      await expect(
        check({ previousTrafficConfig: { workers_dev: true, preview_urls: true, routes: [] } }),
      ).resolves.toBe(true);
      await expect(check({ adoptPlaceholderVersionId: CURRENT })).resolves.toBe(true);
      await expect(
        check({
          runWrangler: activeVersion({
            ...foreignVersion,
            annotations: {
              'workers/message': encodeCloudflareVersionMessage([], triggersWith()),
            },
          }),
        }),
      ).resolves.toBe(true);
      await expect(check({ runWrangler: activeVersion(null) })).resolves.toBe(true);
    } finally {
      rmSync(declared.directory, { recursive: true, force: true });
      rmSync(omitted.directory, { recursive: true, force: true });
    }
  });
});
