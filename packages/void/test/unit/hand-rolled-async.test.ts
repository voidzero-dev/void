import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vite-plus/test';
import { findHandRolledAsync, scanHandRolledAsync } from '../helpers/hand-rolled-async.ts';
import type { HandRolledKind } from '../helpers/hand-rolled-async.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * Copies that stay, with why. Keyed by file and kind, with how many; a new copy
 * in any file fails until it uses `@void/deploy-core/async` or is listed here.
 */
const KEPT: ReadonlyArray<{ file: string; kind: HandRolledKind; count: number; reason: string }> = [
  {
    file: 'packages/deploy-cloudflare/src/version.ts',
    kind: 'epoch-deadline',
    count: 3,
    reason: 'owned by the native Cloudflare deploy session; adopts the module after this lands',
  },
  {
    file: 'packages/deploy-cloudflare/src/version.ts',
    kind: 'retry-loop',
    count: 4,
    reason: 'owned by the native Cloudflare deploy session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/cf-version-api.ts',
    kind: 'epoch-deadline',
    count: 5,
    reason: 'owned by the native Cloudflare deploy session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/client.ts',
    kind: 'byte-loop',
    count: 1,
    reason:
      'NDJSON deploy event stream: caps each line, not the whole body, and yields events as they arrive',
  },
  {
    file: 'packages/void/src/cli/client.ts',
    kind: 'epoch-deadline',
    count: 5,
    reason:
      'one observation budget spans the event stream and the polling fallback, and each poll and backoff takes what is left of it',
  },
  {
    file: 'packages/void/src/cli/platform-app-access.ts',
    kind: 'retry-loop',
    count: 1,
    reason:
      'polls until the platform reports app access ready; a successful answer that is not ready repeats too',
  },
  {
    file: 'packages/void/src/cli/platform-installer-health.ts',
    kind: 'epoch-deadline',
    count: 3,
    reason: 'owned by the platform installer session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/platform-installer-health.ts',
    kind: 'local-sleep',
    count: 1,
    reason: 'owned by the platform installer session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/platform-installer-health.ts',
    kind: 'retry-loop',
    count: 1,
    reason: 'owned by the platform installer session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/platform-installer-outside-changes.ts',
    kind: 'retry-loop',
    count: 1,
    reason: 'owned by the platform installer session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/platform-management.ts',
    kind: 'retry-loop',
    count: 1,
    reason:
      'polls the KV checkpoint until it carries every resource proof; a read that succeeds without them repeats too',
  },
  {
    file: 'packages/void/src/cli/provision.ts',
    kind: 'epoch-deadline',
    count: 1,
    reason: 'owned by the native Cloudflare deploy session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/provision.ts',
    kind: 'retry-loop',
    count: 1,
    reason: 'owned by the native Cloudflare deploy session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/provision.ts',
    kind: 'timer-abort',
    count: 1,
    reason: 'owned by the native Cloudflare deploy session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/cli/wrangler.ts',
    kind: 'retry-loop',
    count: 1,
    reason: 'owned by the native Cloudflare deploy session; adopts the module after this lands',
  },
  {
    file: 'packages/void/src/pages/dev-css-assets.ts',
    kind: 'timer-abort',
    count: 1,
    reason:
      'source of a virtual module emitted as a string into the dev Worker, which cannot import the module',
  },
  {
    file: 'packages/void/src/runtime/sandbox/container.ts',
    kind: 'timer-abort',
    count: 1,
    reason:
      'the timer is cleared when the process exits, so a finished process never sees an abort; deadline() can only stop by aborting',
  },
  {
    file: 'platform/packages/api/src/admin/react/views/PlatformStatusPage.tsx',
    kind: 'timer-abort',
    count: 1,
    reason: 'React polling effect: reschedules after each poll and aborts on unmount',
  },
  {
    file: 'platform/packages/api/src/auth/identity-network.ts',
    kind: 'byte-loop',
    count: 1,
    reason: 'owned by the auth session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/build-manager.ts',
    kind: 'epoch-deadline',
    count: 5,
    reason:
      'log drains hand the remaining milliseconds to per-request timeouts and are written around a Worker clock that stops during CPU work',
  },
  {
    file: 'platform/packages/api/src/cf-api.ts',
    kind: 'local-sleep',
    count: 1,
    reason: 'owned by the Cloudflare API session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/cf-api.ts',
    kind: 'retry-loop',
    count: 1,
    reason: 'owned by the Cloudflare API session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/cloudflare-read-budget.ts',
    kind: 'byte-loop',
    count: 1,
    reason: 'owned by the Cloudflare API session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/cloudflare-read-budget.ts',
    kind: 'timer-race',
    count: 1,
    reason: 'owned by the Cloudflare API session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/deploy/compensate.ts',
    kind: 'retry-loop',
    count: 1,
    reason:
      'rereads the deployment until its status settles; a read that succeeds with another status repeats too',
  },
  {
    file: 'platform/packages/api/src/email/relay-worker.ts',
    kind: 'epoch-deadline',
    count: 2,
    reason: 'embedded source of a separately deployed Worker, which cannot import the module',
  },
  {
    file: 'platform/packages/api/src/email/relay-worker.ts',
    kind: 'timer-abort',
    count: 1,
    reason: 'embedded source of a separately deployed Worker, which cannot import the module',
  },
  {
    file: 'platform/packages/api/src/operator/proxy-token-operations.ts',
    kind: 'epoch-deadline',
    count: 1,
    reason: 'owned by the proxy token session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/provisioning/cloudflare-api.ts',
    kind: 'timer-abort',
    count: 1,
    reason: 'owned by the Cloudflare API session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/provisioning/durable-objects.ts',
    kind: 'retry-loop',
    count: 1,
    reason:
      'moves hosts again before each retry and clamps each wait to the invocation budget left when it starts',
  },
  {
    file: 'platform/packages/api/src/provisioning/reconcile.ts',
    kind: 'epoch-deadline',
    count: 1,
    reason: 'owned by the provisioning session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/provisioning/workflows.ts',
    kind: 'epoch-deadline',
    count: 1,
    reason: 'owned by the provisioning session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/proxy-token-rotation-cloudflare.ts',
    kind: 'epoch-deadline',
    count: 1,
    reason: 'owned by the proxy token session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/proxy-token-rotation.ts',
    kind: 'epoch-deadline',
    count: 1,
    reason: 'owned by the proxy token session; adopts the module after this lands',
  },
  {
    file: 'platform/packages/api/src/routes/email.ts',
    kind: 'retry-loop',
    count: 1,
    reason: 'repeats an insert that lost a race and came back empty; errors are not retried',
  },
  {
    file: 'platform/packages/api/src/routes/projects.ts',
    kind: 'retry-loop',
    count: 1,
    reason:
      'rereads the rollback lease until it names this owner; a read that succeeds without it repeats too',
  },
  {
    file: 'platform/packages/api/src/security/probe.ts',
    kind: 'epoch-deadline',
    count: 1,
    reason:
      'the image budget is handed to each engine as an end time shared by its copy and prepare steps',
  },
  {
    file: 'platform/packages/api/src/worker-modules.ts',
    kind: 'worker-pool',
    count: 1,
    reason: 'pages through one R2 listing run inside mapPool; the loop is a cursor, not a pool',
  },
  {
    file: 'platform/packages/api/src/worker-upload.ts',
    kind: 'worker-pool',
    count: 1,
    reason: 'ordered read-ahead window feeding one upload stream, bounded by modules and bytes',
  },
  {
    file: 'platform/packages/security-scanner/src/runner/engines/void-loop.ts',
    kind: 'retry-loop',
    count: 1,
    reason: 'retries on a result flag, not an error, and a stop during the call returns ABORTED',
  },
  {
    file: 'platform/packages/security-scanner/src/runner/runtime/copy.ts',
    kind: 'byte-loop',
    count: 1,
    reason: 'readCapped truncates at the cap instead of throwing',
  },
  {
    file: 'platform/packages/security-scanner/src/runner/util.ts',
    kind: 'local-sleep',
    count: 1,
    reason: 'the scanner images build the runner alone, without building workspace packages',
  },
];

describe('findHandRolledAsync', () => {
  it.each<[HandRolledKind, string]>([
    ['timer-abort', 'const timer = setTimeout(() => {\n  controller.abort();\n}, ms);'],
    [
      'timer-race',
      'await Promise.race([work, new Promise((_, reject) => setTimeout(reject, ms))]);',
    ],
    ['local-sleep', 'await new Promise((resolve) => setTimeout(resolve, 250));'],
    ['local-sleep', 'function sleep(ms: number) {}'],
    [
      'local-sleep',
      'const sleep = (ms: number) => new Promise<void>((done) => queueMicrotask(done));',
    ],
    [
      'worker-pool',
      'await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker));',
    ],
    ['worker-pool', 'while (!failed && nextIndex < items.length) {'],
    [
      'byte-loop',
      'const reader = body.getReader();\nfor (;;) {\n  size += chunk.byteLength;\n  if (size > maxBytes) throw new Error();\n}',
    ],
    ['retry-loop', 'for (let attempt = 0; attempt <= RETRIES; attempt++) {'],
    ['epoch-deadline', 'const deadline = Date.now() + 5000;'],
  ])('finds a %s', (kind, source) => {
    expect(findHandRolledAsync('example.ts', source).map((copy) => copy.kind)).toContain(kind);
  });

  it.each([
    'const delay = reconnectDelay(options.delay, attempt);',
    'const wait = await this.waitReady(stop, starting);',
    'const wait = async (step: Promise<unknown>) => {',
  ])('does not take a value named like a sleep for one: %s', (source) => {
    expect(findHandRolledAsync('example.ts', source)).toEqual([]);
  });

  it('leaves the shared primitives alone', () => {
    const source = [
      "import { deadline, mapPool, readBytes, retry, sleep, within } from '@void/deploy-core/async';",
      'await within(deadline(5000), (signal) => fetch(url, { signal }));',
      'await mapPool(items, upload, { concurrency: 6 });',
      'await readBytes(request, { limit: 1024 });',
    ].join('\n');
    expect(findHandRolledAsync('example.ts', source)).toEqual([]);
  });
});

describe('hand-rolled async plumbing', () => {
  /** How many copies of each kind every file has, read once for both checks. */
  const counts = new Map<string, number>();
  beforeAll(async () => {
    for (const copy of await scanHandRolledAsync(REPO_ROOT)) {
      const key = `${copy.file} ${copy.kind}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }, 30_000);

  it('uses @void/deploy-core/async instead of a local timer, pool, retry, sleep or byte loop', () => {
    const unexpected: Array<string> = [];
    for (const [key, count] of counts) {
      const kept = KEPT.find((entry) => `${entry.file} ${entry.kind}` === key);
      if (!kept || count > kept.count) {
        unexpected.push(`${key} (${count}${kept ? `, ${kept.count} kept` : ''})`);
      }
    }
    expect(
      unexpected,
      'Use deadline/within, mapPool, retry, sleep or readBytes from @void/deploy-core/async. ' +
        'If a copy has to stay, add it to KEPT with the reason.',
    ).toEqual([]);
  });

  it('keeps no stale allowlist entries', () => {
    const stale: Array<string> = [];
    for (const entry of KEPT) {
      const count = counts.get(`${entry.file} ${entry.kind}`) ?? 0;
      if (count < entry.count) {
        stale.push(`${entry.file} ${entry.kind} (${count} found, ${entry.count} kept)`);
      }
    }
    expect(stale, 'Lower or remove these KEPT entries.').toEqual([]);
  });
});
