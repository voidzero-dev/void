/**
 * Pure logic for the shared Cloudflare read budget (see
 * `cloudflare-read-budget.ts` for who must take it). It holds:
 *
 * - a sliding window of user-triggered Cloudflare reads (10 s slots, counted
 *   for 310 s, so a unit is counted for at least 300 s),
 * - a GraphQL sub-cap inside that window, and a custom report preview share
 *   of 100, so previews never use the whole window,
 * - a separate window of `scheduled` units (150 per 300 s by default) for the
 *   Insights scheduler. It is counted on its own, so scheduled reads never
 *   reduce the 300 user units, and the same 429 block stops both,
 * - a block after Cloudflare rate limited the token: an HTTP 429 stops every
 *   capped read, a GraphQL `budget` error stops only GraphQL reads,
 * - the analytics response cache: fresh for 60 s, kept for 24 h as a stale
 *   copy, at most 256 entries, bodies over 96 KiB are not stored,
 * - one refresh lease per cache key: a cache miss that is granted holds the
 *   key for 30 s, so concurrent misses for one report spend its units once.
 *
 * Storage is a small get/put/delete interface and time is passed in, so the
 * Durable Object and the tests run the same code.
 */

/**
 * `rest`, `graphql` and `preview` (a custom report preview) are user-triggered
 * reads in the 300-unit window. `scheduled` is the Insights scheduler's own
 * window (`scheduledLimit`): it never takes user units, and a token block stops
 * it like every read.
 */
export type ReadKind = 'rest' | 'graphql' | 'preview' | 'scheduled';

/**
 * What a Cloudflare rate limit stops. `all`: an HTTP 429, which could be the
 * general 1,200-call limit. `graphql`: a GraphQL `budget` error, which is
 * GraphQL's own limit, so REST reads keep going.
 */
export type RateLimitScope = 'all' | 'graphql';

export type ReadBudgetLimits = Readonly<{
  /** Units of every kind per window. */
  limit: number;
  /** GraphQL units per window (also counted in `limit`). */
  graphqlLimit: number;
  /** Preview units per window (also counted in `limit`). 100 when missing. */
  previewLimit?: number;
  /** Scheduled units per window, counted apart from `limit`. 150 when missing. */
  scheduledLimit?: number;
}>;

const SCHEDULED_READ_LIMIT = 150;
const PREVIEW_READ_LIMIT = 100;

export const READ_BUDGET_LIMITS: ReadBudgetLimits = {
  limit: 300,
  graphqlLimit: 30,
  previewLimit: PREVIEW_READ_LIMIT,
  scheduledLimit: SCHEDULED_READ_LIMIT,
};
/** The range an administrator may set for the scheduled window (`insights:capacity`). */
export const SCHEDULED_LIMIT_RANGE = { min: 50, max: 300 } as const;

const READ_WINDOW_MS = 300_000;
const SLOT_MS = 10_000;
/** One extra slot so a unit taken late in its slot is still counted for 300 s. */
export const COUNTED_SPAN_MS = READ_WINDOW_MS + SLOT_MS;
export const DEFAULT_RATE_LIMIT_SECONDS = 300;
const MAX_RATE_LIMIT_SECONDS = 600;

export const CACHE_FRESH_MS = 60_000;
export const CACHE_STALE_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 256;
export const CACHE_MAX_BODY_BYTES = 96 * 1024;
const MAX_CACHE_KEY_LENGTH = 128;

/**
 * How long a granted cache miss holds its key. Storing the result ends it
 * sooner. It uses the platform's bound for one Cloudflare read (the D1
 * request timeout, 30 s): a visit read is two rounds of three queries and
 * normally stores within a few seconds, and it gives up after 25 s
 * (`VISIT_QUERIES_TIMEOUT_MS` in `routes/project-analytics.ts`), before its
 * lease ends. A read that fails without a 429 is not reported, so its lease
 * runs out here. At most one refresh starts per key per 30 s.
 */
export const REFRESH_LEASE_MS = 30_000;
/**
 * The wait sent to a caller turned away by another caller's refresh. A
 * refresh normally stores within a few seconds, and the retry then gets the
 * fresh copy for free, so the wait stays short.
 */
export const REFRESH_RETRY_SECONDS = 5;

export const BUDGET_STATE_KEY = 'cf-read-budget-v1';
export const CACHE_INDEX_KEY = 'cf-read-cache-index-v1';
/** Cache key -> epoch ms its refresh lease ends. At most 256 entries. */
export const REFRESH_LEASES_KEY = 'cf-read-refresh-v1';
const CACHE_ENTRY_PREFIX = 'cf-read-cache-v1:';

export interface ReadBudgetStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
}

/**
 * `[slot start ms, user units, graphql units]`, plus scheduled units as a 4th
 * entry when there are any, plus preview units (also in user units) as a 5th
 * when there are any. Slots stored before scheduled reads have 3 entries. An
 * older build drops the 5th entry when it rewrites a slot, which undercounts
 * previews for one window only.
 */
type Slot =
  | [number, number, number]
  | [number, number, number, number]
  | [number, number, number, number, number];

function scheduledUnits(slot: Slot): number {
  return slot[3] ?? 0;
}

function previewUnits(slot: Slot): number {
  return slot[4] ?? 0;
}

function makeSlot(
  start: number,
  user: number,
  graphql: number,
  scheduled: number,
  preview: number,
): Slot {
  if (preview > 0) {
    return [start, user, graphql, scheduled, preview];
  }
  return scheduled > 0 ? [start, user, graphql, scheduled] : [start, user, graphql];
}

type WindowState = {
  slots: Array<Slot>;
  /** Epoch ms until which every read is refused after a Cloudflare 429. */
  blockedUntil: number;
  /**
   * Epoch ms until which GraphQL reads are refused after a GraphQL `budget`
   * error. Missing in state stored before it existed; read as 0.
   */
  graphqlBlockedUntil: number;
};

export type CachedCopy = Readonly<{ body: string; cachedAt: number }>;

export type BeginReadInput = Readonly<{
  units: number;
  kind: ReadKind;
  cacheKey?: string;
  /** Take no units: return a fresh copy, or a refusal with any stale copy. */
  staleOnly?: boolean;
  /**
   * `scheduled` reads only: the window size an administrator set (50..300).
   * Missing or out of range uses the default.
   */
  scheduledLimit?: number;
}>;

export type BeginReadResult =
  | { status: 'granted' }
  | { status: 'fresh'; copy: CachedCopy }
  | {
      status: 'refused';
      retryAfterSeconds: number;
      /** True while a Cloudflare rate-limit block stops this read. */
      blocked: boolean;
      /**
       * Set with `blocked`: what the block stops. A counter from before
       * GraphQL-only blocks omits it, and it then means `all`.
       */
      blockScope?: RateLimitScope;
      stale?: CachedCopy;
    };

export type RateLimitResult = { retryAfterSeconds: number; stale?: CachedCopy };

function emptyWindow(): WindowState {
  return { slots: [], blockedUntil: 0, graphqlBlockedUntil: 0 };
}

/** The block that stops a read of `kind`, if any is active. */
function activeBlock(
  state: WindowState,
  kind: ReadKind,
  now: number,
): { until: number; scope: RateLimitScope } | undefined {
  if (state.blockedUntil > now) {
    const graphqlLonger = kind === 'graphql' && state.graphqlBlockedUntil > state.blockedUntil;
    return graphqlLonger
      ? { until: state.graphqlBlockedUntil, scope: 'graphql' }
      : { until: state.blockedUntil, scope: 'all' };
  }
  if (kind === 'graphql' && state.graphqlBlockedUntil > now) {
    return { until: state.graphqlBlockedUntil, scope: 'graphql' };
  }
  return undefined;
}

function secondsUntil(time: number, now: number): number {
  return Math.max(1, Math.ceil((time - now) / 1000));
}

function liveSlots(state: WindowState, now: number): Array<Slot> {
  return state.slots.filter(([start]) => start + COUNTED_SPAN_MS > now);
}

/**
 * Seconds until `needed` units of the chosen column have expired. Slots are
 * walked oldest first; a request larger than the limit waits a full window.
 */
function retryAfterFor(
  slots: ReadonlyArray<Slot>,
  column: 1 | 2 | 3 | 4,
  needed: number,
  now: number,
) {
  let freed = 0;
  for (const slot of slots) {
    freed += slot[column] ?? 0;
    if (freed >= needed) {
      return secondsUntil(slot[0] + COUNTED_SPAN_MS, now);
    }
  }
  return Math.ceil(COUNTED_SPAN_MS / 1000);
}

type TakeResult =
  | { ok: true; state: WindowState }
  | { ok: false; retryAfterSeconds: number; blocked: boolean; blockScope?: RateLimitScope };

/** Take `units` from the window, or say how long to wait. Never mutates `state`. */
function takeUnits(
  state: WindowState,
  units: number,
  kind: ReadKind,
  now: number,
  limits: ReadBudgetLimits = READ_BUDGET_LIMITS,
): TakeResult {
  const block = activeBlock(state, kind, now);
  if (block) {
    return {
      ok: false,
      retryAfterSeconds: secondsUntil(block.until, now),
      blocked: true,
      blockScope: block.scope,
    };
  }
  const slots = liveSlots(state, now).sort((left, right) => left[0] - right[0]);
  let used = 0;
  let graphqlUsed = 0;
  let scheduledUsed = 0;
  let previewUsed = 0;
  for (const slot of slots) {
    used += slot[1];
    graphqlUsed += slot[2];
    scheduledUsed += scheduledUnits(slot);
    previewUsed += previewUnits(slot);
  }
  if (kind === 'scheduled') {
    // Its own window: the 300 user units are neither read nor taken.
    const scheduledLimit = limits.scheduledLimit ?? SCHEDULED_READ_LIMIT;
    if (scheduledUsed + units > scheduledLimit) {
      return {
        ok: false,
        retryAfterSeconds: retryAfterFor(slots, 3, scheduledUsed + units - scheduledLimit, now),
        blocked: false,
      };
    }
    return { ok: true, state: { ...state, slots: addToSlots(slots, now, 0, 0, units) } };
  }
  const preview = kind === 'preview' ? units : 0;
  const previewLimit = limits.previewLimit ?? PREVIEW_READ_LIMIT;
  const previewWait =
    preview > 0 && previewUsed + preview > previewLimit
      ? retryAfterFor(slots, 4, previewUsed + preview - previewLimit, now)
      : null;
  if (used + units > limits.limit) {
    // When the preview share is full too, wait for whichever frees last.
    const wait = retryAfterFor(slots, 1, used + units - limits.limit, now);
    return { ok: false, retryAfterSeconds: Math.max(wait, previewWait ?? 0), blocked: false };
  }
  const graphqlUnits = kind === 'graphql' ? units : 0;
  if (graphqlUsed + graphqlUnits > limits.graphqlLimit) {
    return {
      ok: false,
      retryAfterSeconds: retryAfterFor(
        slots,
        2,
        graphqlUsed + graphqlUnits - limits.graphqlLimit,
        now,
      ),
      blocked: false,
    };
  }
  if (previewWait !== null) {
    return { ok: false, retryAfterSeconds: previewWait, blocked: false };
  }
  return {
    ok: true,
    state: { ...state, slots: addToSlots(slots, now, units, graphqlUnits, 0, preview) },
  };
}

/** A copy of `slots` (sorted, live) with the units added to the slot that holds `now`. */
function addToSlots(
  slots: ReadonlyArray<Slot>,
  now: number,
  user: number,
  graphql: number,
  scheduled: number,
  preview = 0,
): Array<Slot> {
  const start = Math.floor(now / SLOT_MS) * SLOT_MS;
  const next = slots.map((slot) =>
    makeSlot(slot[0], slot[1], slot[2], scheduledUnits(slot), previewUnits(slot)),
  );
  const last = next.at(-1);
  if (last && last[0] === start) {
    next[next.length - 1] = makeSlot(
      start,
      last[1] + user,
      last[2] + graphql,
      scheduledUnits(last) + scheduled,
      previewUnits(last) + preview,
    );
  } else {
    next.push(makeSlot(start, user, graphql, scheduled, preview));
  }
  return next;
}

function validScheduledLimit(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= SCHEDULED_LIMIT_RANGE.min &&
    value <= SCHEDULED_LIMIT_RANGE.max
  );
}

/** Clamp a Cloudflare `Retry-After` to 1..600 s; a missing value means 300 s. */
export function clampRetryAfter(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) {
    return DEFAULT_RATE_LIMIT_SECONDS;
  }
  return Math.min(MAX_RATE_LIMIT_SECONDS, Math.max(1, Math.ceil(seconds)));
}

/**
 * Block the reads `scope` names until `now + retryAfter`. Never shortens a
 * longer block. Any scope other than `graphql` blocks every read.
 */
function blockWindow(
  state: WindowState,
  retryAfterSeconds: number,
  now: number,
  scope: RateLimitScope = 'all',
): WindowState {
  const until = now + clampRetryAfter(retryAfterSeconds) * 1000;
  if (scope === 'graphql') {
    return { ...state, graphqlBlockedUntil: Math.max(state.graphqlBlockedUntil, until) };
  }
  return { ...state, blockedUntil: Math.max(state.blockedUntil, until) };
}

function validUnits(units: unknown): units is number {
  return typeof units === 'number' && Number.isInteger(units) && units >= 1 && units <= 1000;
}

function validCacheKey(key: string | undefined): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_CACHE_KEY_LENGTH;
}

/**
 * Bytes the body takes in storage. V8 stores a string with any character
 * above U+00FF as UTF-16, so count the larger of that and its UTF-8 size.
 */
export function storedSize(body: string): number {
  let wide = false;
  for (let index = 0; index < body.length; index++) {
    if (body.charCodeAt(index) > 0xff) {
      wide = true;
      break;
    }
  }
  return Math.max(new TextEncoder().encode(body).length, wide ? body.length * 2 : body.length);
}

async function readWindow(storage: ReadBudgetStorage): Promise<WindowState> {
  const stored = await storage.get<WindowState>(BUDGET_STATE_KEY);
  if (!stored || !Array.isArray(stored.slots) || typeof stored.blockedUntil !== 'number') {
    return emptyWindow();
  }
  const graphqlBlockedUntil =
    typeof stored.graphqlBlockedUntil === 'number' ? stored.graphqlBlockedUntil : 0;
  return { slots: stored.slots, blockedUntil: stored.blockedUntil, graphqlBlockedUntil };
}

async function readCopy(
  storage: ReadBudgetStorage,
  cacheKey: string | undefined,
  now: number,
): Promise<CachedCopy | undefined> {
  if (!validCacheKey(cacheKey)) {
    return undefined;
  }
  const copy = await storage.get<CachedCopy>(CACHE_ENTRY_PREFIX + cacheKey);
  if (
    !copy ||
    typeof copy.body !== 'string' ||
    typeof copy.cachedAt !== 'number' ||
    now - copy.cachedAt >= CACHE_STALE_MS
  ) {
    return undefined;
  }
  return { body: copy.body, cachedAt: copy.cachedAt };
}

type Leases = Record<string, number>;

/** Live leases only; anything malformed or past its end is dropped. */
async function readLeases(storage: ReadBudgetStorage, now: number): Promise<Leases> {
  const stored = await storage.get<Leases>(REFRESH_LEASES_KEY);
  const leases: Leases = {};
  if (!stored || typeof stored !== 'object') {
    return leases;
  }
  for (const [key, until] of Object.entries(stored)) {
    if (typeof until === 'number' && until > now) {
      leases[key] = until;
    }
  }
  return leases;
}

/** Writes the live leases, keeping the 256 that end last. */
async function writeLeases(storage: ReadBudgetStorage, leases: Leases): Promise<void> {
  const ordered = Object.entries(leases).sort((left, right) => left[1] - right[1]);
  const kept = ordered.slice(Math.max(0, ordered.length - CACHE_MAX_ENTRIES));
  if (kept.length === 0) {
    await storage.delete(REFRESH_LEASES_KEY);
    return;
  }
  await storage.put(REFRESH_LEASES_KEY, Object.fromEntries(kept));
}

/** Ends the refresh lease on `cacheKey`, if it holds one. */
async function releaseLease(storage: ReadBudgetStorage, cacheKey: string, now: number) {
  const leases = await readLeases(storage, now);
  if (!(cacheKey in leases)) {
    return;
  }
  delete leases[cacheKey];
  await writeLeases(storage, leases);
}

function isFresh(copy: CachedCopy, now: number): boolean {
  const age = now - copy.cachedAt;
  return age >= 0 && age < CACHE_FRESH_MS;
}

function refusal(
  retryAfterSeconds: number,
  blockScope: RateLimitScope | undefined,
  stale: CachedCopy | undefined,
): BeginReadResult {
  const result: BeginReadResult = blockScope
    ? { status: 'refused', retryAfterSeconds, blocked: true, blockScope }
    : { status: 'refused', retryAfterSeconds, blocked: false };
  return stale ? { ...result, stale } : result;
}

/**
 * A fresh cached copy costs nothing. Otherwise take the units, or refuse with
 * how long to wait and any copy younger than 24 h. A granted read with a
 * cache key takes that key's refresh lease. While another caller holds it,
 * the read is refused (not blocked) with any stale copy and a short wait, and
 * takes no units.
 */
export async function beginRead(
  storage: ReadBudgetStorage,
  input: BeginReadInput,
  now: number,
  limits: ReadBudgetLimits = READ_BUDGET_LIMITS,
): Promise<BeginReadResult> {
  if (
    !validUnits(input.units) ||
    !['rest', 'graphql', 'preview', 'scheduled'].includes(input.kind)
  ) {
    throw new TypeError('invalid Cloudflare read request');
  }
  const windowLimits =
    input.kind === 'scheduled' && validScheduledLimit(input.scheduledLimit)
      ? { ...limits, scheduledLimit: input.scheduledLimit }
      : limits;
  const copy = await readCopy(storage, input.cacheKey, now);
  if (copy && isFresh(copy, now)) {
    return { status: 'fresh', copy };
  }
  const state = await readWindow(storage);
  if (input.staleOnly) {
    const block = activeBlock(state, input.kind, now);
    return refusal(block ? secondsUntil(block.until, now) : 1, block?.scope, copy);
  }
  const leaseKey = validCacheKey(input.cacheKey) ? input.cacheKey : undefined;
  const leases = leaseKey === undefined ? undefined : await readLeases(storage, now);
  const leaseUntil = leaseKey === undefined ? undefined : leases?.[leaseKey];
  // An active block wins: its wait is longer and the Worker remembers it.
  if (leaseUntil !== undefined && !activeBlock(state, input.kind, now)) {
    return refusal(Math.min(REFRESH_RETRY_SECONDS, secondsUntil(leaseUntil, now)), undefined, copy);
  }
  const taken = takeUnits(state, input.units, input.kind, now, windowLimits);
  if (!taken.ok) {
    return refusal(taken.retryAfterSeconds, taken.blocked ? taken.blockScope : undefined, copy);
  }
  await storage.put(BUDGET_STATE_KEY, taken.state);
  if (leaseKey !== undefined && leases) {
    leases[leaseKey] = now + REFRESH_LEASE_MS;
    await writeLeases(storage, leases);
  }
  return { status: 'granted' };
}

/**
 * Cloudflare rate limited the token: block the reads `scope` names (every
 * capped read by default) and return any stale copy. The read for
 * `cacheKey` has ended, so its refresh lease is released.
 */
export async function recordRateLimit(
  storage: ReadBudgetStorage,
  retryAfterSeconds: number | undefined,
  cacheKey: string | undefined,
  now: number,
  scope: RateLimitScope = 'all',
): Promise<RateLimitResult> {
  const state = blockWindow(
    await readWindow(storage),
    clampRetryAfter(retryAfterSeconds),
    now,
    scope === 'graphql' ? 'graphql' : 'all',
  );
  await storage.put(BUDGET_STATE_KEY, state);
  const block = activeBlock(state, scope === 'graphql' ? 'graphql' : 'rest', now);
  const result: RateLimitResult = { retryAfterSeconds: secondsUntil(block?.until ?? now, now) };
  if (validCacheKey(cacheKey)) {
    await releaseLease(storage, cacheKey, now);
  }
  const stale = await readCopy(storage, cacheKey, now);
  return stale ? { ...result, stale } : result;
}

/**
 * Store a response body and release the key's refresh lease. Returns false
 * when it is not stored (bad key, or the body is over 96 KiB); the lease of
 * a valid key is released either way. Drops copies older than 24 h, then the
 * oldest past 256.
 */
export async function storeCache(
  storage: ReadBudgetStorage,
  cacheKey: string,
  body: string,
  now: number,
): Promise<boolean> {
  if (!validCacheKey(cacheKey)) {
    return false;
  }
  await releaseLease(storage, cacheKey, now);
  if (typeof body !== 'string' || storedSize(body) > CACHE_MAX_BODY_BYTES) {
    return false;
  }
  const index = { ...(await storage.get<Record<string, number>>(CACHE_INDEX_KEY)) };
  index[cacheKey] = now;
  const ordered = Object.entries(index).sort((left, right) => left[1] - right[1]);
  const dropped = new Set<string>();
  for (const [key, cachedAt] of ordered) {
    if (typeof cachedAt !== 'number' || now - cachedAt >= CACHE_STALE_MS) {
      dropped.add(key);
    }
  }
  const kept = ordered.filter(([key]) => !dropped.has(key));
  for (const [key] of kept.slice(0, Math.max(0, kept.length - CACHE_MAX_ENTRIES))) {
    dropped.add(key);
  }
  await storage.put(CACHE_ENTRY_PREFIX + cacheKey, { body, cachedAt: now } satisfies CachedCopy);
  for (const key of dropped) {
    delete index[key];
    await storage.delete(CACHE_ENTRY_PREFIX + key);
  }
  await storage.put(CACHE_INDEX_KEY, index);
  return true;
}
