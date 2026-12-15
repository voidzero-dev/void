/**
 * Model call state in the `SecurityScanScheduler` DO storage (design doc 0095, M7): calls
 * per agent session (spec §6.3; the per-scan cap in Postgres is the hard bound), the `@cf`
 * rate bucket (10 a minute per model), and each attempt's last failed call (spec §8.4).
 */

/** The parts of `DurableObjectStorage` this uses. */
export type CallLedgerStorage = Pick<DurableObjectStorage, 'get' | 'put' | 'delete' | 'list'>;

/**
 * Calls per agent session, for the engines that send `x-void-scan-session` (A and C, whose
 * runner is baked into the pinned scanner images with its own 40-turn limit). Engine B sends
 * no session: its hunts run until the scan's caps, with a wrap-up warning (`model-proxy.ts`).
 * Revisit this in the change that updates the image pins in `scanner-images.json`: a rebuilt
 * image reads `TASK_LIMITS.maxTurns` (1000), and A and C do not read the wrap-up header.
 */
export const SECURITY_SESSION_CALL_LIMIT = 40;
/** Sessions in one scan: one hunt, at most ten verify sessions, with room to spare. */
export const SECURITY_MAX_SESSION_INDEX = 63;
export const SECURITY_CF_CALLS_PER_MINUTE = 10;
const MINUTE_MS = 60_000;

export type ModelCallFailureReason =
  | 'session_calls'
  | 'scan_calls'
  | 'tokens'
  | 'spend'
  | 'budget'
  | 'credits'
  | 'not_allowed'
  | 'upstream'
  /** The provider refused the request on policy grounds (`cyber_policy`). */
  | 'refused'
  | 'rate_wait';

export type ModelCallFailure = Readonly<{
  reason: ModelCallFailureReason;
  httpStatus: number;
  at: number;
}>;

export type AdmitModelCall = Readonly<{
  scanId: string;
  attempt: number;
  /** `null` when the runner sent no session; only the per-scan cap applies then. */
  session: number | null;
  /** The `@cf` model to take a rate token for, or `null` for third-party models. */
  rateModel: string | null;
  now: number;
}>;

export type AdmitModelCallResult =
  | Readonly<{ ok: true; sessionCalls: number | null }>
  | Readonly<{ ok: false; reason: 'session_calls' }>
  | Readonly<{ ok: false; reason: 'rate'; waitMs: number }>;

type Bucket = { tokens: number; at: number };

const attemptPrefix = (scanId: string, attempt: number) => `call:${scanId}:${attempt}:`;
const sessionKey = (scanId: string, attempt: number, session: number) =>
  `${attemptPrefix(scanId, attempt)}session:${session}`;
const failureKey = (scanId: string, attempt: number) => `${attemptPrefix(scanId, attempt)}failure`;
const rateKey = (model: string) => `rate:${model}`;

/** The bucket after refilling to `now`: 10 tokens a minute, at most 10 held. */
function refillRateBucket(bucket: Bucket | undefined, now: number): Bucket {
  if (!bucket) {
    return { tokens: SECURITY_CF_CALLS_PER_MINUTE, at: now };
  }
  const elapsed = Math.max(0, now - bucket.at);
  const tokens = Math.min(
    SECURITY_CF_CALLS_PER_MINUTE,
    bucket.tokens + (elapsed * SECURITY_CF_CALLS_PER_MINUTE) / MINUTE_MS,
  );
  return { tokens, at: now };
}

/** Counts one session call and takes one `@cf` rate token, or neither (DO calls do not race). */
export async function admitModelCall(
  storage: CallLedgerStorage,
  input: AdmitModelCall,
): Promise<AdmitModelCallResult> {
  let sessionCalls: number | null = null;
  if (input.session !== null) {
    const used =
      (await storage.get<number>(sessionKey(input.scanId, input.attempt, input.session))) ?? 0;
    if (used >= SECURITY_SESSION_CALL_LIMIT) {
      return { ok: false, reason: 'session_calls' };
    }
    sessionCalls = used + 1;
  }
  if (input.rateModel !== null) {
    const bucket = refillRateBucket(await storage.get<Bucket>(rateKey(input.rateModel)), input.now);
    if (bucket.tokens < 1) {
      return { ok: false, reason: 'rate', waitMs: rateWaitMs(bucket.tokens) };
    }
    await storage.put(rateKey(input.rateModel), { tokens: bucket.tokens - 1, at: input.now });
  }
  if (input.session !== null && sessionCalls !== null) {
    await storage.put(sessionKey(input.scanId, input.attempt, input.session), sessionCalls);
  }
  return { ok: true, sessionCalls };
}

/** A Workers AI 429 takes this many tokens from the bucket (30 s of calls) … */
const SECURITY_CF_BACKOFF_TOKENS = SECURITY_CF_CALLS_PER_MINUTE / 2;
/** … and the debt never grows past one minute, however many 429s come in. */
const MAX_RATE_DEBT = SECURITY_CF_CALLS_PER_MINUTE;

/** Workers AI answered 429: the bucket goes into debt, so every scan on the model waits. */
export async function backOffModelRate(
  storage: CallLedgerStorage,
  model: string,
  now: number,
): Promise<number> {
  const bucket = refillRateBucket(await storage.get<Bucket>(rateKey(model)), now);
  const tokens = Math.max(-MAX_RATE_DEBT, Math.min(0, bucket.tokens) - SECURITY_CF_BACKOFF_TOKENS);
  await storage.put(rateKey(model), { tokens, at: now });
  return rateWaitMs(tokens);
}

function rateWaitMs(tokens: number): number {
  return tokens >= 1 ? 0 : Math.ceil(((1 - tokens) * MINUTE_MS) / SECURITY_CF_CALLS_PER_MINUTE);
}

/** How long until `model` has a whole rate token again; 0 when it has one now. */
export async function modelRateWaitMs(
  storage: CallLedgerStorage,
  model: string,
  now: number,
): Promise<number> {
  return rateWaitMs(refillRateBucket(await storage.get<Bucket>(rateKey(model)), now).tokens);
}

/**
 * Stops on the scan's own limits (`spend` is sent to the runner as `tokens`). They end the
 * attempt with its confirmed findings, so a later transient failure (a 503 from another
 * call, a rate wait) must not hide them. Calls and tokens only grow, and spend only grows
 * by more than a settled call gives back. A `budget` or `credits` stop can pass (another
 * scan's hold settles, credits are added), so a later failure still replaces it.
 */
const LIMIT_STOPS: ReadonlySet<ModelCallFailureReason> = new Set([
  'session_calls',
  'scan_calls',
  'tokens',
  'spend',
]);
/** Every failure the runner reads as a stop. A newer stop always replaces an older one. */
const STOPS: ReadonlySet<ModelCallFailureReason> = new Set([...LIMIT_STOPS, 'budget', 'credits']);

/** Keeps the attempt's latest stop; a transient failure does not replace a limit stop. */
export async function recordModelCallFailure(
  storage: CallLedgerStorage,
  scanId: string,
  attempt: number,
  failure: ModelCallFailure,
): Promise<void> {
  const key = failureKey(scanId, attempt);
  if (!STOPS.has(failure.reason)) {
    const current = await storage.get<ModelCallFailure>(key);
    if (current && LIMIT_STOPS.has(current.reason)) {
      return;
    }
  }
  await storage.put(key, failure);
}

export async function readModelCallFailure(
  storage: CallLedgerStorage,
  scanId: string,
  attempt: number,
): Promise<ModelCallFailure | null> {
  return (await storage.get<ModelCallFailure>(failureKey(scanId, attempt))) ?? null;
}

/** Drops an attempt's counters and its last failure, when the scan has ended. */
export async function forgetModelCalls(
  storage: CallLedgerStorage,
  scanId: string,
  attempt: number,
): Promise<number> {
  const keys = [...(await storage.list({ prefix: attemptPrefix(scanId, attempt) })).keys()];
  if (keys.length === 0) {
    return 0;
  }
  return storage.delete(keys);
}
