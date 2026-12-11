import { sql } from 'drizzle-orm';
import {
  getDomainsByProjectIds,
  getOpenProjectOwnershipPeriodsByProjectIds,
  getProject,
  getUsageRolloverBatch,
  unsuspendUserIfReason,
} from './db.ts';
import type { Db } from './db.ts';
import type { ApiEnv } from './env.ts';
import { getPlatformSetting, setPlatformSetting } from './platform-settings.ts';
import { setProjectsRoutingSuspension } from './routing.ts';
import type { RoutingTextStore } from './routing.ts';
import { platformSettings } from './schema.ts';
import { REASON_REQUESTS_EXCEEDED, REASON_SANDBOX_RUNTIME_EXCEEDED } from './suspension.ts';
import { getCurrentBillingPeriodStart } from './tiers.ts';
import {
  resolveProjectZeroTrustRoutingForPublication,
  withProjectZeroTrustRouting,
} from './zero-trust/routing.ts';

/**
 * KV operations one rollover slice may use. A Worker invocation may make 1000,
 * and the hourly jobs before it already reserve up to 400 (AI logging sweep) and
 * 300 (Zero Trust and public gate routing), so the rollover takes 200 and leaves
 * room for the smaller jobs and the fast-tier marker.
 */
export const USAGE_ROLLOVER_KV_BUDGET = 200;

/**
 * Subrequests one rollover slice may use: counter calls plus its KV operations,
 * which Cloudflare also counts as subrequests. The pending-domain reconcile and
 * proxy token rotation spend most of the other 1000 on Cloudflare API calls.
 */
export const USAGE_ROLLOVER_SUBREQUEST_BUDGET = 300;

/**
 * How often every user is visited: counter repair (`/init`), stale suspension
 * markers, and the one-time owner backfill. A pass that does not fit one hourly
 * slice continues on the two-minute tier until it is done.
 */
export const USAGE_ROLLOVER_FULL_PASS_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * How often users suspended for a usage limit are visited, so a request
 * suspension is lifted within about an hour of their billing period resetting.
 */
export const USAGE_ROLLOVER_SUSPENDED_PASS_INTERVAL_MS = 60 * 60 * 1000;

// Hourly crons start a little later each time the jobs before them take longer.
const PASS_START_TOLERANCE_MS = 10 * 60 * 1000;
// Longer than one slice can run: an abandoned slice's lease expires by then.
const LEASE_MS = 15 * 60 * 1000;
const PAGE_SIZE = 50;
const STATE_KEY = 'usage_rollover';
const USAGE_REASONS = [REASON_REQUESTS_EXCEEDED, REASON_SANDBOX_RUNTIME_EXCEEDED];

type PassName = 'suspended' | 'full';

type PassState = {
  /** When the current or last pass started. */
  startedAt: string | null;
  /** The last user id the pass finished; `null` before the first. */
  cursor: string | null;
  done: boolean;
};

type RolloverState = {
  leaseUntil: string | null;
  suspended: PassState;
  full: PassState & {
    /** The current full pass wrote or failed an owner backfill. */
    backfillDirty: boolean;
  };
  /** A clean full pass found every route with its owner: skip the backfill. */
  backfillComplete: boolean;
};

type Budget = { kv: number; subrequests: number };

type RolloverUser = Awaited<ReturnType<typeof getUsageRolloverBatch>>[number];

export type UsageRolloverResult = Readonly<{
  /** False when another invocation holds the lease. */
  ran: boolean;
  visited: number;
  /** A pass is still running, so the next tick should continue it. */
  unfinished: boolean;
}>;

function initialState(): RolloverState {
  return {
    leaseUntil: null,
    suspended: { startedAt: null, cursor: null, done: true },
    full: { startedAt: null, cursor: null, done: true, backfillDirty: false },
    backfillComplete: false,
  };
}

function parseState(value: unknown): RolloverState {
  const state = initialState();
  if (value === null || typeof value !== 'object') {
    return state;
  }
  const stored = value as Partial<RolloverState>;
  return {
    leaseUntil: typeof stored.leaseUntil === 'string' ? stored.leaseUntil : null,
    suspended: { ...state.suspended, ...stored.suspended },
    full: { ...state.full, ...stored.full },
    backfillComplete: stored.backfillComplete === true,
  };
}

async function saveState(db: Db, state: RolloverState): Promise<void> {
  await setPlatformSetting(db, STATE_KEY, state);
}

/** Take the slice lease, or `null` while another invocation holds it. */
async function claim(db: Db, now: number): Promise<RolloverState | null> {
  await db
    .insert(platformSettings)
    .values({ key: STATE_KEY, value: initialState() })
    .onConflictDoNothing();
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT key FROM platform_settings WHERE key = ${STATE_KEY} FOR UPDATE`);
    const state = parseState(await getPlatformSetting(tx, STATE_KEY));
    if (state.leaseUntil !== null && Date.parse(state.leaseUntil) > now) {
      return null;
    }
    state.leaseUntil = new Date(now + LEASE_MS).toISOString();
    await setPlatformSetting(tx, STATE_KEY, state);
    return state;
  });
}

function passDue(pass: PassState, intervalMs: number, now: number): boolean {
  if (!pass.done) {
    return false;
  }
  const startedAt = pass.startedAt === null ? Number.NaN : Date.parse(pass.startedAt);
  return !Number.isFinite(startedAt) || now - startedAt >= intervalMs - PASS_START_TOLERANCE_MS;
}

function startPassIfDue(pass: PassState, intervalMs: number, now: number): boolean {
  if (!passDue(pass, intervalMs, now)) {
    return false;
  }
  pass.startedAt = new Date(now).toISOString();
  pass.cursor = null;
  pass.done = false;
  return true;
}

/** Whether a slice has anything to do; idle ticks skip the lease writes. */
function hasWork(state: RolloverState, now: number): boolean {
  return (
    !state.suspended.done ||
    !state.full.done ||
    passDue(state.suspended, USAGE_ROLLOVER_SUSPENDED_PASS_INTERVAL_MS, now) ||
    passDue(state.full, USAGE_ROLLOVER_FULL_PASS_INTERVAL_MS, now)
  );
}

/**
 * Count every KV operation against `spent`.
 */
function meteredRouting(routing: RoutingTextStore, spent: Budget): RoutingTextStore {
  const spend = () => {
    spent.kv++;
    spent.subrequests++;
  };
  return {
    get: async (key: string): Promise<string | null> => {
      spend();
      return routing.get(key);
    },
    put: async (key: string, value: string): Promise<void> => {
      spend();
      await routing.put(key, value);
    },
    delete: async (key: string): Promise<void> => {
      spend();
      await routing.delete(key);
    },
  };
}

/**
 * The most a visit can spend: a read and a write for each routing key it
 * reconciles (slug plus every domain) and backfills (slug plus active
 * domains), and two counter calls.
 */
function worstCase(entry: RolloverUser, backfill: boolean): Budget {
  let kv = 0;
  for (const project of entry.projects) {
    kv += 2 * (1 + project.domains);
    if (backfill) {
      kv += 2 * (1 + project.activeDomains);
    }
  }
  return { kv, subrequests: kv + 2 };
}

/**
 * Advance the usage rollover by one slice within the KV and subrequest budgets.
 * The suspended pass goes first, hourly, so a request suspension is lifted
 * soon after its period resets however many users come before it. The full
 * pass visits everyone from a saved cursor, daily. Both persist their cursor,
 * so each slice continues where the last one stopped.
 */
export async function runUsageRolloverSlice(
  env: ApiEnv['Bindings'],
  db: Db,
  options: Readonly<{ now?: number; budget?: Readonly<Budget> }> = {},
): Promise<UsageRolloverResult> {
  const now = options.now ?? Date.now();
  if (!hasWork(parseState(await getPlatformSetting(db, STATE_KEY)), now)) {
    return { ran: true, visited: 0, unfinished: false };
  }
  const state = await claim(db, now);
  if (!state) {
    return { ran: false, visited: 0, unfinished: true };
  }
  const budget: Budget = { ...(options.budget ?? defaultBudget()) };
  let visited = 0;
  try {
    startPassIfDue(state.suspended, USAGE_ROLLOVER_SUSPENDED_PASS_INTERVAL_MS, now);
    if (startPassIfDue(state.full, USAGE_ROLLOVER_FULL_PASS_INTERVAL_MS, now)) {
      state.full.backfillDirty = false;
    }

    let exhausted = false;
    for (const name of ['suspended', 'full'] as const satisfies ReadonlyArray<PassName>) {
      const pass = state[name];
      const backfill = name === 'full' && !state.backfillComplete;
      while (!pass.done && !exhausted) {
        const page = await getUsageRolloverBatch(db, {
          after: pass.cursor,
          limit: PAGE_SIZE,
          reasons: name === 'suspended' ? USAGE_REASONS : undefined,
        });
        if (page.length === 0) {
          pass.done = true;
          if (name === 'full' && backfill && !state.full.backfillDirty) {
            state.backfillComplete = true;
          }
          break;
        }
        for (const entry of page) {
          const cost = worstCase(entry, backfill);
          if (cost.kv > budget.kv || cost.subrequests > budget.subrequests) {
            if (visited > 0) {
              exhausted = true;
              break;
            }
            // Larger than a whole slice: visit it alone rather than never.
            console.warn('[usage-rollover] user exceeds the slice budget', {
              userId: entry.user.id,
              projects: entry.projects.length,
            });
          }
          const spent: Budget = { kv: 0, subrequests: 0 };
          const outcome = await visitUser(env, db, meteredRouting(env.ROUTING, spent), entry, {
            backfill,
            countSubrequest: () => spent.subrequests++,
          });
          if (name === 'full' && outcome.backfillDirty) {
            state.full.backfillDirty = true;
          }
          budget.kv -= spent.kv;
          budget.subrequests -= spent.subrequests;
          pass.cursor = entry.user.id;
          visited++;
        }
        await saveState(db, state);
      }
    }
  } finally {
    state.leaseUntil = null;
    await saveState(db, state);
  }
  const unfinished = !state.suspended.done || !state.full.done;
  if (visited > 0 || unfinished) {
    console.info('[usage-rollover] slice', {
      visited,
      suspendedCursor: state.suspended.done ? null : state.suspended.cursor,
      fullCursor: state.full.done ? null : state.full.cursor,
      backfillComplete: state.backfillComplete,
    });
  }
  return { ran: true, visited, unfinished };
}

function defaultBudget(): Budget {
  return { kv: USAGE_ROLLOVER_KV_BUDGET, subrequests: USAGE_ROLLOVER_SUBREQUEST_BUDGET };
}

/**
 * Add the owner to routing entries written before routes carried it. Writes
 * only entries that lack it. Returns whether it wrote or failed, so a pass
 * that needed neither can retire the backfill.
 */
async function backfillRouteOwners(
  db: Db,
  routing: RoutingTextStore,
  userId: string,
  projects: RolloverUser['projects'],
): Promise<boolean> {
  let dirty = false;
  for (const project of projects) {
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${project.id} FOR UPDATE`);
        const current = await getProject(tx, project.id);
        if (!current || current.user_id !== userId || current.status === 'deleting') {
          return;
        }
        // Resolve both route keys and values behind the same fence as deploy,
        // protection changes, domain activation, transfer, and deletion.
        const domainMap = await getDomainsByProjectIds(tx, [current.id]);
        const keys = [
          current.slug,
          ...(domainMap.get(current.id) ?? [])
            .filter((domain) => domain.status === 'active')
            .map((domain) => `domain:${domain.hostname}`),
        ];
        let protection: Awaited<
          ReturnType<typeof resolveProjectZeroTrustRoutingForPublication>
        > | null = null;
        for (const key of keys) {
          const raw = await routing.get(key);
          if (!raw) {
            continue;
          }
          let routingEntry: { userId?: string };
          try {
            routingEntry = JSON.parse(raw) as { userId?: string };
          } catch {
            // A malformed entry is not the backfill's to repair; the next deploy replaces it.
            console.error(`[backfill] skipping malformed routing entry ${key}`);
            continue;
          }
          if (routingEntry.userId) {
            continue;
          }
          dirty = true;
          routingEntry.userId = current.user_id;
          protection ??= await resolveProjectZeroTrustRoutingForPublication(tx, current.id);
          await routing.put(
            key,
            withProjectZeroTrustRouting(JSON.stringify(routingEntry), protection, current.id),
          );
        }
      });
    } catch (error) {
      dirty = true;
      console.error(`[backfill] userId backfill failed for user ${userId}:`, error);
    }
  }
  return dirty;
}

/**
 * One user's rollover: advance the counter's billing period, lift an expired
 * request suspension, and refresh the counter's project set. Failures are
 * logged; the cursor moves on and the next pass retries.
 */
async function visitUser(
  env: ApiEnv['Bindings'],
  db: Db,
  routing: RoutingTextStore,
  { user, projects }: RolloverUser,
  options: Readonly<{ backfill: boolean; countSubrequest: () => void }>,
): Promise<Readonly<{ backfillDirty: boolean }>> {
  const backfillDirty = options.backfill
    ? await backfillRouteOwners(db, routing, user.id, projects)
    : false;
  try {
    await reconcileCounter(env, db, routing, user, projects, options.countSubrequest);
  } catch (error) {
    console.error(`[usage-rollover] rollover failed for user ${user.id}:`, error);
  }
  return { backfillDirty };
}

async function reconcileCounter(
  env: ApiEnv['Bindings'],
  db: Db,
  routing: RoutingTextStore,
  user: RolloverUser['user'],
  projects: RolloverUser['projects'],
  countSubrequest: () => void,
): Promise<void> {
  const billingPeriodStart = getCurrentBillingPeriodStart(user.billing_cycle_start).toISOString();
  const projectSlugs: Record<string, string> = {};
  const projectOwnershipStarts: Record<string, string> = {};
  const ownershipPeriods = await getOpenProjectOwnershipPeriodsByProjectIds(
    db,
    projects.map((project) => project.id),
  );
  const ownershipStarts = new Map(
    ownershipPeriods.map((period) => [period.project_id, period.starts_at]),
  );
  for (const project of projects) {
    projectSlugs[project.id] = project.slug;
    projectOwnershipStarts[project.id] = ownershipStarts.get(project.id) ?? project.created_at;
  }

  const stub = env.USAGE_COUNTER.get(env.USAGE_COUNTER.idFromName(user.id));

  // Send rollover check (DO only resets if period actually changed).
  // The DO does the sandbox-block KV delete + sandbox_runtime DB unsuspend
  // inline because it owns that state; request-suspension cleanup stays here
  // because the DO doesn't know which project slugs were marked suspended.
  countSubrequest();
  const rolloverRes = await stub.fetch(
    new Request('https://do/rollover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ billingPeriodStart, plan: user.plan, userId: user.id }),
    }),
  );

  if (rolloverRes.ok) {
    const result = await rolloverRes.json<{
      rolled: boolean;
      unsuspendRequests?: boolean;
      requestsSuspended?: boolean;
    }>();

    // DB side of the request-cap unsuspend. Match-guarded, so it's a no-op if
    // a later sandbox suspension overwrote `suspended_reason`. A latch that is
    // already clear also lifts a reason left by an earlier failed write, which
    // would otherwise keep the user in the hourly suspended pass.
    if (
      (result.rolled && result.unsuspendRequests) ||
      (result.requestsSuspended === false && user.suspended_reason === REASON_REQUESTS_EXCEEDED)
    ) {
      await unsuspendUserIfReason(db, user.id, REASON_REQUESTS_EXCEEDED);
    }

    // KV side, every visit: reconcile the `suspended` marker on slug and
    // domain routes against the DO's authoritative request latch. When the
    // user is not request-suspended, clear any lingering `requests_exceeded`
    // marker (reason-scoped — never lifts an admin suspension). The DO resets
    // its latch on rollover but cannot clear KV (it lacks the domain list).
    // Doing this on every visit makes a partial KV failure self-healing.
    // `applyRoutingSuspension` writes only routes that carry the marker.
    // (`undefined` from an old DO during a deploy: skipped until the next visit.)
    if (result.requestsSuspended === false) {
      await setProjectsRoutingSuspension(
        routing,
        db,
        projects.map((project) => ({ ...project, user_id: user.id })),
        { op: 'unsuspend', matchReason: REASON_REQUESTS_EXCEEDED },
      );
    }
  }

  // Refresh the DO's project set from PostgreSQL. It re-stamps a request
  // suspension that is still latched, which also undoes an unsuspend that
  // raced a new suspension above.
  countSubrequest();
  await stub.fetch(
    new Request('https://do/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plan: user.plan,
        billingPeriodStart,
        projectSlugs,
        projectOwnershipStarts,
        userId: user.id,
      }),
    }),
  );
}
