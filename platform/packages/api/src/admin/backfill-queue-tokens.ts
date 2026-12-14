import { hmacSignState } from '../auth/hmac.ts';
import { getDispatchWorkerProxyToken } from '../provisioning/cloudflare-api.ts';
import type { ProxyTokenLookup } from '../provisioning/cloudflare-api.ts';
import type { computeDispatchLimits } from '../routing-limits.ts';
import { serializeQueueRoute } from '../routing-records.ts';

type DispatchLimits = ReturnType<typeof computeDispatchLimits>;

export type BackfillQueueTokensOptions = Readonly<{
  accountId: string;
  apiToken: string;
  dispatchNamespace: string;
  jwtSecret: string;
  /**
   * The project's current plan limits, as `republishProjectOwnerState` computes
   * them; `undefined` when the project or its owner no longer exists.
   */
  resolveLimits: (projectId: string) => Promise<DispatchLimits | undefined>;
  /** Validate every candidate without writing to KV. */
  dryRun?: boolean;
  /** Continue after the keys an earlier run returned `nextCursor` for. */
  cursor?: string;
  /** Keys to examine in this run. Defaults to {@link QUEUE_TOKEN_KEYS_PER_RUN}. */
  maxKeys?: number;
  /**
   * Override for tests. When set, replaces the live CF API call that
   * reads `__VOID_PROXY_TOKEN` from the target worker's bindings.
   */
  fetchToken?: (workerName: string) => Promise<ProxyTokenLookup>;
}>;

export type BackfillQueueTokensResult = Readonly<{
  scanned: number;
  wouldUpdate?: number;
  updated: number;
  skipped: number;
  /**
   * Count of entries we skipped because a concurrent writer (deploy or
   * rollback) had modified the KV value between our initial read and
   * the final put. Operators can re-run the backfill to sweep these up
   * once the concurrent operation completes.
   */
  raced: number;
  /**
   * Count of entries we skipped because the CF bindings read threw a
   * transient/error response (rate limit, network, 5xx). Operators can
   * re-run the backfill once the underlying CF issue resolves.
   * Intentionally separated from `skipped` so a transient incident
   * cannot masquerade as a successful migration.
   */
  errored: number;
  /** Keys whose plan limits this run wrote, or would write with `dryRun`. */
  limitUpdates: ReadonlyArray<string>;
  /** Whether every `queue:` key has been examined. */
  complete: boolean;
  /** Pass as `cursor` to continue when the run is not complete. */
  nextCursor?: string;
}>;

/**
 * Keys one run examines. A key needing repair costs up to four subrequests
 * (two reads, a binding lookup and a write), so a run stays within the
 * per-invocation limit of 1,000.
 */
export const QUEUE_TOKEN_KEYS_PER_RUN = 200;

type QueueRoutingEntry = Readonly<{
  workerName?: string;
  projectId?: string;
  queueName?: string;
  proxyToken?: string;
  limits?: Record<string, number>;
  [key: string]: unknown;
}>;

/** A limit set in key order; no key and `null` both mean no limit. */
function canonicalLimits(limits: Record<string, number> | null | undefined): string {
  return JSON.stringify(Object.entries(limits ?? {}).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Iterate `queue:*` KV entries and repair the ones older platforms wrote:
 * stamp the plan `limits` the relay applies on any entry that lacks them or
 * carries a previous plan's, and stamp `proxyToken` on any entry written
 * before the dispatch relay started forwarding `x-void-internal`.
 * The stamped token is read from the target worker's
 * `__VOID_PROXY_TOKEN` binding so it survives `JWT_SECRET` rotation —
 * a freshly `hmacSignState(projectId, currentSecret)` value would 401
 * any worker deployed before the rotation.
 *
 * Concurrency-safe-ish: each entry is re-read immediately before the
 * put; if the value changed we skip the write so a concurrent deploy
 * cannot be clobbered. This is not a true compare-and-swap (KV has
 * no CAS primitive) but it shrinks the race window from the full
 * backfill duration to a single tick.
 */
export async function backfillQueueTokens(
  routing: KVNamespace,
  opts: BackfillQueueTokensOptions,
): Promise<BackfillQueueTokensResult> {
  const fetchToken =
    opts.fetchToken ??
    ((workerName: string) =>
      getDispatchWorkerProxyToken(
        opts.accountId,
        opts.apiToken,
        opts.dispatchNamespace,
        workerName,
      ));

  let scanned = 0;
  let updated = 0;
  let wouldUpdate = 0;
  let skipped = 0;
  let raced = 0;
  let errored = 0;
  const limitUpdates: Array<string> = [];

  // Each run examines a bounded number of keys and stops at a page boundary,
  // so the KV cursor it returns resumes exactly where it stopped.
  const maxKeys = opts.maxKeys ?? QUEUE_TOKEN_KEYS_PER_RUN;
  let cursor = opts.cursor;
  do {
    const page = await routing.list({
      prefix: 'queue:',
      limit: Math.min(1000, maxKeys - scanned),
      ...(cursor ? { cursor } : {}),
    });
    for (const { name } of page.keys) {
      scanned++;
      const snapshotRaw = await routing.get(name);
      if (!snapshotRaw) {
        skipped++;
        continue;
      }
      let entry: QueueRoutingEntry;
      try {
        entry = JSON.parse(snapshotRaw) as QueueRoutingEntry;
      } catch {
        skipped++;
        continue;
      }
      if (!entry.workerName) {
        // Without a workerName there is no Worker to relay to or read a token from.
        skipped++;
        continue;
      }
      // Older entries carry no project id; their limits come with the next deploy.
      const limits = entry.projectId ? await opts.resolveLimits(entry.projectId) : undefined;
      const limitsStale =
        limits !== undefined && canonicalLimits(entry.limits) !== canonicalLimits(limits);
      if (entry.proxyToken && !limitsStale) {
        skipped++;
        continue;
      }

      let proxyToken: string;
      const lookup = entry.proxyToken ? null : await fetchToken(entry.workerName);
      if (entry.proxyToken) {
        proxyToken = entry.proxyToken;
      } else if (lookup?.kind === 'found') {
        proxyToken = lookup.token;
      } else if (lookup?.kind === 'error') {
        // Transient CF failure. Do NOT silently fall back — that would
        // stamp a potentially wrong token, report the row as `updated`,
        // and permanently mask a control-plane incident as migrated.
        console.error(
          `[backfill-queue-tokens] CF API error reading bindings for "${entry.workerName}": ${lookup.error.message}. Skipping "${name}" — rerun when CF is healthy.`,
        );
        errored++;
        continue;
      } else if (entry.projectId) {
        // lookup.kind === 'missing' — legacy worker, no baked binding.
        // Fall back to re-derivation. Only safe while JWT_SECRET has
        // not rotated since this worker was deployed.
        proxyToken = await hmacSignState(entry.projectId, opts.jwtSecret);
      } else {
        skipped++;
        continue;
      }

      const currentRaw = await routing.get(name);
      if (currentRaw !== snapshotRaw) {
        raced++;
        continue;
      }

      if (limitsStale) {
        limitUpdates.push(name);
      }
      if (opts.dryRun) {
        wouldUpdate++;
        continue;
      }
      await routing.put(
        name,
        serializeQueueRoute({
          ...entry,
          workerName: entry.workerName,
          queueName: entry.queueName ?? '',
          proxyToken,
          limits: limitsStale ? limits : (entry.limits ?? null),
        }),
      );
      updated++;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && scanned < maxKeys);

  return {
    scanned,
    updated,
    skipped,
    raced,
    errored,
    limitUpdates,
    ...(opts.dryRun ? { wouldUpdate } : {}),
    complete: cursor === undefined,
    ...(cursor ? { nextCursor: cursor } : {}),
  };
}
