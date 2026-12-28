import { DurableObject } from 'cloudflare:workers';
import { armAlarmBy } from './alarm.ts';
import { beginRead, recordRateLimit, storeCache } from './cloudflare-read-budget-store.ts';
import type {
  BeginReadInput,
  BeginReadResult,
  RateLimitResult,
  RateLimitScope,
  ReadBudgetStorage,
} from './cloudflare-read-budget-store.ts';
import type { ApiEnv } from './env.ts';
import { ensureUsageSigningKey, signUsageEvent } from './usage-auth.ts';
import type { UsageEvent } from './usage-auth.ts';

export const RECONCILE_INTERVAL_MS = 60_000;

export type SandboxUsageAttribution = Readonly<{
  projectId: string;
  userId: string;
  slug: string;
}>;

/** What the platform answers a Sandbox controller: admission and snapshot checks alike. */
export type SandboxControlResult =
  | { ok: true }
  | { ok: false; reason: 'instance_type' | 'snapshots'; message: string }
  | {
      ok: false;
      reason:
        | 'concurrency'
        | 'runtime_budget'
        | 'unavailable'
        | 'snapshot_unavailable'
        | 'internet_disabled'
        | 'redeploy';
    };

/** One start of a run's container. A container can stop and start again within a run. */
export type SandboxBoot = {
  /** Tells which of two starts is the later one. */
  startedAt: number;
  /** The snapshot it started from. Null for an image. */
  snapshot: string | null;
};

type Entry = {
  generation: string;
  attribution: SandboxUsageAttribution;
  /** Only a confirmed container start begins billing. Reservations are unbilled. */
  startedAt?: number;
  meteredThrough?: number;
  /** The container that runs. Its snapshot must stay until it stops. */
  boot?: SandboxBoot | undefined;
  /** Persist before publishing, so a queue outage cannot bill time after stop. */
  stoppedAt?: number;
};

type EntriesMap = Record<string, Entry>;
// The previous tenant-controlled lease namespace is deliberately never adopted.
// The upgrade drain removes its containers before this protocol is admitted.
const STORAGE_KEY = 'controlled-entries-v1';
/**
 * A receipt per completed run fences a reserve that arrives after its stop.
 * Keys group receipts by UTC day, `controlled-receipt-v2:<day>:<[id, generation]>`,
 * so a lookup reads two keys and expired days are deleted as one key range.
 * A receipt lives through the day after its own: at least 24 hours.
 */
const RECEIPT_PREFIX = 'controlled-receipt-v2:';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Earlier releases kept every receipt in this one value, which outgrew the value limit. */
const LEGACY_COMPLETIONS_KEY = 'controlled-completions-v1';
/** Durable Object storage reads, writes and deletes at most this many keys per call. */
const BATCH_KEYS = 128;
const unavailable: SandboxControlResult = { ok: false, reason: 'unavailable' };

const dayOf = (time: number) => Math.floor(time / DAY_MS);
const receiptDay = (day: number) => `${RECEIPT_PREFIX}${String(day).padStart(8, '0')}:`;
const runKey = (id: string, generation: string) => JSON.stringify([id, generation]);
/** A report can arrive after a later one. Controllers from 1.21 don't say which container runs. */
const latestBoot = (known?: SandboxBoot, reported?: SandboxBoot) =>
  known && (!reported || reported.startedAt < known.startedAt) ? known : reported;
/** When the receipts of `day` expire. */
const sweepTime = (day: number) => (day + 2) * DAY_MS;

/**
 * Two unrelated jobs share this class so neither needs a new Durable Object
 * migration:
 *
 * - `account:<userId>` instances hold account-wide Sandbox capacity and usage.
 *   Only the private SandboxControl entrypoint and the API's teardown paths
 *   call those methods.
 * - The one `platform:cloudflare-read-budget` instance holds the shared
 *   Cloudflare read budget and analytics cache (`cloudflare-read-budget.ts`).
 *   Its methods use only their own `cf-read-*` keys, never set an alarm and
 *   never touch the `controlled-*` keys.
 */
/** Entries of one controller's runs, whose ids start with its project and deployment. */
function deploymentEntryIds(entries: EntriesMap, projectId: string, deploymentId: string) {
  return Object.keys(entries).filter((id) => {
    try {
      const identity = JSON.parse(id) as unknown;
      return Array.isArray(identity) && identity[0] === projectId && identity[1] === deploymentId;
    } catch {
      return false;
    }
  });
}

export class SandboxConcurrencyCounter extends DurableObject<ApiEnv['Bindings']> {
  private entries: EntriesMap | null = null;
  private operationTail: Promise<void> = Promise.resolve();
  private readBudgetTail: Promise<void> = Promise.resolve();

  /** Ordered separately from the Sandbox queue, so neither waits on the other. */
  private serializeReadBudget<T>(
    operation: (storage: ReadBudgetStorage) => Promise<T>,
  ): Promise<T> {
    const storage: ReadBudgetStorage = {
      get: async <V>(key: string) => this.ctx.storage.get<V>(key),
      put: async (key, value) => this.ctx.storage.put(key, value),
      delete: async (key) => this.ctx.storage.delete(key),
    };
    const result = this.readBudgetTail.then(async () => operation(storage));
    this.readBudgetTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /** Take units from the shared Cloudflare read budget, or serve a cached copy. */
  async beginCloudflareRead(input: BeginReadInput): Promise<BeginReadResult> {
    return this.serializeReadBudget(async (storage) => beginRead(storage, input, Date.now()));
  }

  /**
   * Cloudflare rate limited the token: refuse every capped read (`all`, the
   * default) or only GraphQL reads (`graphql`) until it has passed. A Worker
   * from before `scope` existed sends none and gets a full block, as before.
   */
  async recordCloudflareRateLimit(
    retryAfterSeconds: number,
    cacheKey?: string,
    scope?: RateLimitScope,
  ): Promise<RateLimitResult> {
    return this.serializeReadBudget(async (storage) =>
      recordRateLimit(
        storage,
        retryAfterSeconds,
        cacheKey,
        Date.now(),
        scope === 'graphql' ? 'graphql' : 'all',
      ),
    );
  }

  /** Cache a response body (JSON text) for 60 s fresh and 24 h stale. */
  async storeAnalyticsCache(cacheKey: string, body: string): Promise<boolean> {
    return this.serializeReadBudget(async (storage) =>
      storeCache(storage, cacheKey, body, Date.now()),
    );
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    // Queue/network I/O releases the DO input gate. Hold application ordering
    // through persistence so delayed heartbeats cannot resurrect released runs.
    const result = this.operationTail.then(operation);
    this.operationTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async getEntries(): Promise<EntriesMap> {
    if (!this.entries) {
      const stored = await this.ctx.storage.get<unknown>([STORAGE_KEY, LEGACY_COMPLETIONS_KEY]);
      const legacy = stored.get(LEGACY_COMPLETIONS_KEY) as Record<string, number> | undefined;
      if (legacy) {
        await this.migrateCompletions(legacy);
      }
      this.entries = (stored.get(STORAGE_KEY) as EntriesMap | undefined) ?? {};
    }
    return { ...this.entries };
  }

  /** Durable Object state cannot wait for an operator, so the first touch moves it. */
  private async migrateCompletions(legacy: Record<string, number>): Promise<void> {
    const oldestDay = dayOf(Date.now()) - 1;
    // Arm first: an interrupted attempt may already have written receipts
    // that a retry on a later day no longer selects.
    await armAlarmBy(this.ctx.storage, sweepTime(oldestDay));
    const receipts = Object.entries(legacy)
      .filter(([, completedAt]) => dayOf(completedAt) >= oldestDay)
      .map(([run, completedAt]) => [receiptDay(dayOf(completedAt)) + run, completedAt] as const);
    for (let index = 0; index < receipts.length; index += BATCH_KEYS) {
      await this.ctx.storage.put(Object.fromEntries(receipts.slice(index, index + BATCH_KEYS)));
    }
    await this.ctx.storage.delete(LEGACY_COMPLETIONS_KEY);
  }

  private async saveEntries(entries: EntriesMap): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEY, entries);
    this.entries = { ...entries };
  }

  private async hasCompletion(id: string, generation: string): Promise<boolean> {
    const today = dayOf(Date.now());
    const run = runKey(id, generation);
    const found = await this.ctx.storage.get([
      receiptDay(today) + run,
      receiptDay(today - 1) + run,
    ]);
    return found.size > 0;
  }

  private async recordCompletion(id: string, generation: string): Promise<void> {
    const completedAt = Date.now();
    await this.ctx.storage.put(
      receiptDay(dayOf(completedAt)) + runKey(id, generation),
      completedAt,
    );
    await armAlarmBy(this.ctx.storage, sweepTime(dayOf(completedAt)));
  }

  /** Delete expired receipts and return the day of the oldest one left. */
  private async sweepCompletions(): Promise<number | undefined> {
    const end = receiptDay(dayOf(Date.now()) - 1);
    for (;;) {
      const expired = await this.ctx.storage.list({
        prefix: RECEIPT_PREFIX,
        end,
        limit: BATCH_KEYS,
      });
      if (expired.size === 0) {
        break;
      }
      await this.ctx.storage.delete([...expired.keys()]);
    }
    const [oldest] = (await this.ctx.storage.list({ prefix: RECEIPT_PREFIX, limit: 1 })).keys();
    return oldest === undefined
      ? undefined
      : Number(oldest.slice(RECEIPT_PREFIX.length, oldest.indexOf(':', RECEIPT_PREFIX.length)));
  }

  private withinLimit(entries: EntriesMap, id: string, limit: number): boolean {
    // A plan downgrade deterministically preserves at most the new capacity.
    // Stopping reservations still consume capacity until their receipt commits.
    return limit === 0 || Object.keys(entries).sort().indexOf(id) < limit;
  }

  private async meterThrough(id: string, entry: Entry, through: number): Promise<Entry> {
    if (entry.startedAt === undefined) {
      return entry;
    }
    const from = entry.startedAt;
    const seconds = Math.floor(Math.max(0, through - from) / 1000);
    const meteredThrough = from + seconds * 1000;
    if (meteredThrough <= (entry.meteredThrough ?? from)) {
      return entry;
    }
    // Include the random run generation, not just its millisecond start time.
    const instance = JSON.stringify([id, entry.generation]);
    const event: UsageEvent = {
      ...entry.attribution,
      requests: 0,
      responseBytes: 0,
      sandboxInstanceId: instance,
      sandboxMeteredFrom: from,
      sandboxMeteredThrough: meteredThrough,
    };
    if (!this.env.USAGE_EVENTS_QUEUE) {
      throw new Error('trusted usage queue binding is unavailable');
    }
    const key = await ensureUsageSigningKey(this.env.ROUTING, this.env.JWT_SECRET);
    await this.env.USAGE_EVENTS_QUEUE.send(
      await signUsageEvent(
        key,
        'sandbox-counter',
        `sandbox:${instance}:${from}:${meteredThrough}`,
        event,
      ),
    );
    return { ...entry, meteredThrough };
  }

  async reserve(
    id: string,
    generation: string,
    limit: number,
    attribution: SandboxUsageAttribution,
  ): Promise<SandboxControlResult> {
    return this.serialize(async () => {
      const entries = await this.getEntries();
      const current = entries[id];
      if (current) {
        if (current.generation !== generation || current.stoppedAt !== undefined) {
          return unavailable;
        }
        return this.withinLimit(entries, id, limit)
          ? { ok: true }
          : { ok: false, reason: 'concurrency' };
      }
      // A timed-out reserve can finish after stop. Never admit that run again.
      if (await this.hasCompletion(id, generation)) {
        return unavailable;
      }
      if (limit !== 0 && Object.keys(entries).length >= limit) {
        return { ok: false, reason: 'concurrency' };
      }
      entries[id] = { generation, attribution };
      await this.saveEntries(entries);
      return { ok: true };
    });
  }

  async started(
    id: string,
    generation: string,
    limit: number,
    boot?: SandboxBoot,
  ): Promise<SandboxControlResult> {
    return this.serialize(async () => {
      const entries = await this.getEntries();
      const current = entries[id];
      if (!current || current.generation !== generation || current.stoppedAt !== undefined) {
        return unavailable;
      }
      if (!this.withinLimit(entries, id, limit)) {
        return { ok: false, reason: 'concurrency' };
      }
      entries[id] = {
        ...current,
        startedAt: current.startedAt ?? Date.now(),
        boot: latestBoot(current.boot, boot),
      };
      await this.saveEntries(entries);
      return { ok: true };
    });
  }

  /**
   * The snapshots this account's running Sandboxes run from. Reads what was last saved instead of
   * waiting for its turn: a heartbeat can hold up the queue while it sends a usage event.
   */
  async snapshotsInUse(): Promise<Array<string>> {
    const entries = this.entries ?? (await this.ctx.storage.get<EntriesMap>(STORAGE_KEY)) ?? {};
    return Object.values(entries).flatMap(({ boot, stoppedAt }) =>
      boot?.snapshot && stoppedAt === undefined ? [boot.snapshot] : [],
    );
  }

  /** Each one says again which container runs, which a restart changes. */
  async heartbeat(
    id: string,
    generation: string,
    limit: number,
    boot?: SandboxBoot,
  ): Promise<SandboxControlResult> {
    return this.serialize(async () => {
      const entries = await this.getEntries();
      const current = entries[id];
      if (!current || current.generation !== generation || current.stoppedAt !== undefined) {
        return unavailable;
      }
      if (!this.withinLimit(entries, id, limit)) {
        return { ok: false, reason: 'concurrency' };
      }
      entries[id] = await this.meterThrough(
        id,
        { ...current, boot: latestBoot(current.boot, boot) },
        Date.now(),
      );
      await this.saveEntries(entries);
      return { ok: true };
    });
  }

  /** The trusted controller calls this only after confirming the container stopped. */
  async stopped(id: string, generation: string): Promise<void> {
    const stoppedAt = Date.now();
    return this.serialize(async () => {
      const entries = await this.getEntries();
      const current = entries[id];
      if (!current || current.generation !== generation) {
        // Stop may overtake a reserve request whose transport timed out.
        await this.recordCompletion(id, generation);
        return;
      }
      if (current.stoppedAt === undefined) {
        entries[id] = { ...current, stoppedAt };
        await this.saveEntries(entries);
      }
      // Retry final usage even if the controller is subsequently deleted.
      await armAlarmBy(this.ctx.storage, Date.now() + RECONCILE_INTERVAL_MS);
      const failures = await this.finishStopped(entries, [id]);
      if (failures.length > 0) {
        throw failures[0];
      }
    });
  }

  /**
   * Called only after the API confirms every container for a deployment is
   * gone, or before it rebinds the deployment's controller to another owner.
   */
  async revokeDeployment(projectId: string, deploymentId: string): Promise<void> {
    const stoppedAt = Date.now();
    return this.serialize(async () => {
      const entries = await this.getEntries();
      const matching = deploymentEntryIds(entries, projectId, deploymentId);
      if (matching.length === 0) {
        return;
      }
      for (const id of matching) {
        const entry = entries[id];
        if (entry.stoppedAt === undefined) {
          entries[id] = { ...entry, stoppedAt };
        }
      }
      await this.saveEntries(entries);
      await armAlarmBy(this.ctx.storage, Date.now() + RECONCILE_INTERVAL_MS);
      const failures = await this.finishStopped(entries, matching);
      if (failures.length > 0) {
        throw failures[0];
      }
    });
  }

  /**
   * Settle each stopped run on its own, so one that keeps failing cannot hold
   * the others' capacity. Returns the failures; the alarm retries them.
   */
  private async finishStopped(entries: EntriesMap, ids: Array<string>): Promise<Array<unknown>> {
    const failures: Array<unknown> = [];
    for (const id of ids) {
      const entry = entries[id];
      if (entry.stoppedAt === undefined) {
        throw new Error('Cannot finalize a sandbox lease before it has stopped.');
      }
      try {
        await this.meterThrough(id, entry, entry.stoppedAt);
        // Receipt precedes capacity release; any partial failure is safe to retry.
        await this.recordCompletion(id, entry.generation);
        delete entries[id];
        await this.saveEntries(entries);
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  async alarm(): Promise<void> {
    return this.serialize(async () => {
      const entries = await this.getEntries();
      const stopped = Object.keys(entries).filter((id) => entries[id].stoppedAt !== undefined);
      const failures = await this.finishStopped(entries, stopped);
      if (failures.length > 0) {
        console.error(
          `[void/sandbox] final usage for ${failures.length} stopped Sandbox runs failed; retrying`,
          failures[0],
        );
      }
      // Never infer stop from age or meter unverified time. The controller's
      // own alarm verifies liveness and destroys denied containers.
      const oldestDay = await this.sweepCompletions();
      const next = Math.min(
        failures.length > 0 ? Date.now() + RECONCILE_INTERVAL_MS : Infinity,
        oldestDay === undefined ? Infinity : sweepTime(oldestDay),
      );
      if (next !== Infinity) {
        await this.ctx.storage.setAlarm(next);
      }
    });
  }
}
