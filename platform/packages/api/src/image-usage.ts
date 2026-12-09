/**
 * Unique image transformations, counted per account in its UsageCounter the
 * way Cloudflare Images bills them: a source and its transformation
 * parameters count once per UTC calendar month, whatever the output format
 * and quality. The proxy reserves a fingerprint before it calls Images,
 * commits it when the transformation succeeds and releases it when it fails.
 */

/** How long a reservation counts as in progress without a commit or release. */
export const IMAGE_RESERVATION_TTL_MS = 2 * 60_000;

const MONTH_KEY = 'image-usage:month';
const UNIT_PREFIX = 'image-usage:unit:';
/** Units of earlier months removed per reservation. */
const PRUNE_BATCH_SIZE = 128;

export type ImageUsageMonth = {
  /** UTC calendar month, `YYYY-MM`. */
  month: string;
  /** Committed unique transformations across the account's projects. */
  total: number;
  /** Committed units by the project that first used them. */
  projects: Record<string, number>;
};

/** A fingerprint seen this month: committed, or held by transformations in progress. */
type ImageUnit = {
  committed?: true;
  projectId?: string;
  /** Reservation ID → expiry (epoch ms) while uncommitted. */
  holders?: Record<string, number>;
};

export type ImageReservation =
  /** Already counted this month: transform without a new unit. */
  | { status: 'counted'; month: string }
  /** Commit or release this reservation after the transformation. */
  | { status: 'reserved'; month: string }
  /** A new unit would exceed the plan limit. */
  | { status: 'limited'; month: string; retryAt: string };

export function imageUsageMonth(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** The first instant of the UTC month after `month`. */
export function nextImageUsageMonth(month: string): Date {
  const [year, monthIndex] = month.split('-').map(Number);
  return new Date(Date.UTC(year, monthIndex, 1));
}

export function isImageFingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function isImageUsageMonthValue(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(value);
}

function unitKey(month: string, fingerprint: string): string {
  return `${UNIT_PREFIX}${month}:${fingerprint}`;
}

function liveHolders(unit: ImageUnit | undefined, now: number): Record<string, number> {
  return Object.fromEntries(
    Object.entries(unit?.holders ?? {}).filter(([, expiresAt]) => expiresAt > now),
  );
}

/** The current record for `month`, a new one, or `null` once a later month has started. */
async function loadMonth(
  storage: DurableObjectTransaction,
  month: string,
): Promise<ImageUsageMonth | null> {
  const record = await storage.get<ImageUsageMonth>(MONTH_KEY);
  if (record?.month === month) {
    return record;
  }
  if (record && record.month > month) {
    return null;
  }
  return { month, total: 0, projects: {} };
}

/** The committed units of the current month, or zeros when none were recorded. */
export async function readImageUsage(
  storage: DurableObjectStorage,
  now = Date.now(),
): Promise<ImageUsageMonth> {
  const month = imageUsageMonth(now);
  const record = await storage.get<ImageUsageMonth>(MONTH_KEY);
  return record?.month === month ? record : { month, total: 0, projects: {} };
}

/** Read an account's committed units for the current month from its UsageCounter. */
export async function fetchImageUsage(
  namespace: DurableObjectNamespace,
  userId: string,
): Promise<ImageUsageMonth> {
  const response = await namespace
    .get(namespace.idFromName(userId))
    .fetch(new Request('https://do/images/usage', { signal: AbortSignal.timeout(5000) }));
  if (!response.ok) {
    throw new Error(`Image usage query failed with HTTP ${response.status}`);
  }
  const usage = await response.json<Partial<ImageUsageMonth> | null>();
  if (
    !usage ||
    !isImageUsageMonthValue(usage.month) ||
    typeof usage.total !== 'number' ||
    typeof usage.projects !== 'object' ||
    usage.projects === null
  ) {
    throw new Error('Image usage query returned an invalid response');
  }
  return { month: usage.month, total: usage.total, projects: usage.projects };
}

/** Usage fields for an account without readings, for example in development. */
export function emptyImageUsage(now = Date.now()): ImageUsageMonth {
  return { month: imageUsageMonth(now), total: 0, projects: {} };
}

/**
 * Reserve one transformation. A fingerprint that is already committed or in
 * progress takes no new unit, so repeats stay allowed at the limit. Several
 * new fingerprints in progress when the limit is reached can each commit.
 */
export function reserveImageTransformation(
  storage: DurableObjectStorage,
  input: { fingerprint: string; reservationId: string; limit: number; now?: number },
): Promise<ImageReservation> {
  const now = input.now ?? Date.now();
  const month = imageUsageMonth(now);
  return storage.transaction(async (transaction) => {
    const record = (await loadMonth(transaction, month)) ?? { month, total: 0, projects: {} };
    const key = unitKey(month, input.fingerprint);
    const unit = await transaction.get<ImageUnit>(key);
    let result: ImageReservation;
    if (unit?.committed) {
      result = { status: 'counted', month };
    } else {
      const holders = liveHolders(unit, now);
      if (Object.keys(holders).length === 0 && input.limit > 0 && record.total >= input.limit) {
        result = {
          status: 'limited',
          month,
          retryAt: nextImageUsageMonth(month).toISOString(),
        };
      } else {
        holders[input.reservationId] = now + IMAGE_RESERVATION_TTL_MS;
        await transaction.put(key, { holders } satisfies ImageUnit);
        result = { status: 'reserved', month };
      }
    }
    await transaction.put(MONTH_KEY, record);
    const expired = await transaction.list({
      prefix: UNIT_PREFIX,
      end: `${UNIT_PREFIX}${month}:`,
      limit: PRUNE_BATCH_SIZE,
    });
    if (expired.size > 0) {
      await transaction.delete([...expired.keys()]);
    }
    return result;
  });
}

/**
 * Count a successful transformation once, for the project that committed it
 * first. Repeated commits of the same reservation or fingerprint, and commits
 * for a month that has ended, add nothing.
 */
export function commitImageTransformation(
  storage: DurableObjectStorage,
  input: { month: string; fingerprint: string; reservationId: string; projectId: string },
): Promise<{ counted: boolean }> {
  return storage.transaction(async (transaction) => {
    const record = await loadMonth(transaction, input.month);
    if (!record) {
      return { counted: false };
    }
    const key = unitKey(input.month, input.fingerprint);
    const unit = await transaction.get<ImageUnit>(key);
    if (unit?.committed) {
      return { counted: false };
    }
    await transaction.put(key, { committed: true, projectId: input.projectId } satisfies ImageUnit);
    record.total += 1;
    record.projects[input.projectId] = (record.projects[input.projectId] ?? 0) + 1;
    await transaction.put(MONTH_KEY, record);
    return { counted: true };
  });
}

/** Drop a reservation whose transformation failed. Its fingerprint is free again once no other holds it. */
export function releaseImageTransformation(
  storage: DurableObjectStorage,
  input: { month: string; fingerprint: string; reservationId: string; now?: number },
): Promise<void> {
  const now = input.now ?? Date.now();
  return storage.transaction(async (transaction) => {
    const key = unitKey(input.month, input.fingerprint);
    const unit = await transaction.get<ImageUnit>(key);
    if (!unit || unit.committed) {
      return;
    }
    const holders = liveHolders(unit, now);
    delete holders[input.reservationId];
    if (Object.keys(holders).length === 0) {
      await transaction.delete(key);
    } else {
      await transaction.put(key, { holders } satisfies ImageUnit);
    }
  });
}
