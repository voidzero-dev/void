/**
 * Unique image transformations, counted per account in its UsageCounter the
 * way Cloudflare Images bills them: a source and its transformation
 * parameters count once per UTC calendar month, whatever the output format
 * and quality. The proxy checks a fingerprint before it calls Images and
 * commits it after a successful transformation.
 */

const MONTH_KEY = 'image-usage:month';
const UNIT_PREFIX = 'image-usage:unit:';
/** Units of earlier months removed per commit. */
const PRUNE_BATCH_SIZE = 128;

export type ImageUsageMonth = {
  /** UTC calendar month, `YYYY-MM`. */
  month: string;
  /** Unique transformations across the account's projects. */
  total: number;
  /** Units by the project that first used them. */
  projects: Record<string, number>;
};

/**
 * `counted`: already counted this month, transform without a new unit.
 * `ok`: new and under the plan limit. `limited`: new and at the limit.
 */
export type ImageUsageCheck = { status: 'counted' | 'ok' | 'limited' };

export function isImageUsageCheck(value: unknown): value is ImageUsageCheck {
  if (typeof value !== 'object' || value === null || !('status' in value)) {
    return false;
  }
  return value.status === 'counted' || value.status === 'ok' || value.status === 'limited';
}

export function isImageFingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function imageUsageMonth(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** Usage of an account without units this month. */
export function emptyImageUsage(now = Date.now()): ImageUsageMonth {
  return { month: imageUsageMonth(now), total: 0, projects: {} };
}

function unitKey(month: string, fingerprint: string): string {
  return `${UNIT_PREFIX}${month}:${fingerprint}`;
}

/** The units of the current month, or zeros when none were recorded. */
export async function readImageUsage(
  storage: DurableObjectStorage | DurableObjectTransaction,
  now = Date.now(),
): Promise<ImageUsageMonth> {
  const record = await storage.get<ImageUsageMonth>(MONTH_KEY);
  return record?.month === imageUsageMonth(now) ? record : emptyImageUsage(now);
}

/**
 * Read an account's units for the current month from its UsageCounter, or
 * `null` when they are unavailable. Callers report unknown usage, never zero.
 */
export async function fetchImageUsage(
  namespace: DurableObjectNamespace,
  userId: string,
): Promise<ImageUsageMonth | null> {
  try {
    const response = await namespace
      .get(namespace.idFromName(userId))
      .fetch(new Request('https://do/images/usage', { signal: AbortSignal.timeout(5000) }));
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const usage = await response.json<Partial<ImageUsageMonth> | null>();
    if (
      typeof usage?.month !== 'string' ||
      typeof usage.total !== 'number' ||
      typeof usage.projects !== 'object' ||
      usage.projects === null
    ) {
      throw new Error('invalid response');
    }
    return { month: usage.month, total: usage.total, projects: usage.projects };
  } catch (error) {
    console.error(JSON.stringify({ event: 'image_usage_unavailable', userId }), error);
    return null;
  }
}

/** Whether a transformation may run, and whether it adds a unit. Reads only. */
export async function checkImageTransformation(
  storage: DurableObjectStorage,
  input: { fingerprint: string; limit: number; now?: number },
): Promise<ImageUsageCheck> {
  const now = input.now ?? Date.now();
  if ((await storage.get(unitKey(imageUsageMonth(now), input.fingerprint))) !== undefined) {
    return { status: 'counted' };
  }
  const { total } = await readImageUsage(storage, now);
  return { status: input.limit > 0 && total >= input.limit ? 'limited' : 'ok' };
}

/**
 * Count a successful transformation once per month, for the project that
 * committed it first. Check and commit are separate calls, so concurrent first
 * transformations of new fingerprints can each pass the check and overshoot
 * the limit slightly; that is accepted.
 */
export function commitImageTransformation(
  storage: DurableObjectStorage,
  input: { fingerprint: string; projectId: string; now?: number },
): Promise<{ counted: boolean }> {
  const now = input.now ?? Date.now();
  return storage.transaction(async (transaction) => {
    const record = await readImageUsage(transaction, now);
    const key = unitKey(record.month, input.fingerprint);
    if ((await transaction.get(key)) !== undefined) {
      return { counted: false };
    }
    await transaction.put(key, input.projectId);
    record.total += 1;
    record.projects[input.projectId] = (record.projects[input.projectId] ?? 0) + 1;
    await transaction.put(MONTH_KEY, record);
    const expired = await transaction.list({
      prefix: UNIT_PREFIX,
      end: `${UNIT_PREFIX}${record.month}:`,
      limit: PRUNE_BATCH_SIZE,
    });
    if (expired.size > 0) {
      await transaction.delete([...expired.keys()]);
    }
    return { counted: true };
  });
}
