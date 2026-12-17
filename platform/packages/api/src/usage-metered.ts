import type { PlanLimits } from '@void/platform';
import type { UsageEventSource } from './usage-auth.ts';
import type { UsageEvent } from './usage-counter.ts';

/**
 * Usage the proxy bills per call; the counter blocks every owned project at the plan limit.
 * `source` is the source of its signed usage envelopes, and `total` and `suspended` name the
 * counter's persisted state fields, so none of them may change.
 */
export type MeteredUsage = Readonly<{
  source: `proxy-${string}`;
  fields: ReadonlyArray<keyof UsageEvent>;
  callId(event: Readonly<Record<string, unknown>>): string | null;
  /** `null` rejects the event. */
  amount(event: Readonly<Record<string, unknown>>): number | null;
  limitKey: keyof PlanLimits;
  /** Units of `amount` per unit of the plan limit. */
  limitScale: number;
  total: `total${string}`;
  suspended: `${string}Suspended`;
}>;

function validCallId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null;
}

function positiveSafeInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : null;
}

export const METERED_USAGE = {
  browser: {
    source: 'proxy-browser',
    fields: ['browserCallId', 'browserMs'],
    callId: (event) => validCallId(event.browserCallId),
    amount: (event) => positiveSafeInteger(event.browserMs),
    limitKey: 'browserRuntimeSecondsPerMonth',
    limitScale: 1000,
    total: 'totalBrowserMs',
    suspended: 'browserSuspended',
  },
  // Each output() counts once, so the total runs above Cloudflare's unique-transformation billing.
  images: {
    source: 'proxy-images',
    fields: ['imagesCallId'],
    callId: (event) => validCallId(event.imagesCallId),
    amount: () => 1,
    limitKey: 'imageTransformationsPerMonth',
    limitScale: 1,
    total: 'totalImageTransformations',
    suspended: 'imagesSuspended',
  },
} as const satisfies Record<string, MeteredUsage>;

export type MeteredUsageKind = keyof typeof METERED_USAGE;

export const METERED_USAGE_KINDS = Object.keys(METERED_USAGE) as Array<MeteredUsageKind>;

export type MeteredUsageSource = (typeof METERED_USAGE)[MeteredUsageKind]['source'];

/**
 * Each kind's usage this billing period, across every project. Enforcement only: usage
 * pages read the requests dataset.
 */
export type MeteredTotals = {
  [K in MeteredUsageKind as (typeof METERED_USAGE)[K]['total']]: number;
};
/** Each kind's latch for the per-project block keys the proxy checks. */
export type MeteredLatches = {
  [K in MeteredUsageKind as (typeof METERED_USAGE)[K]['suspended']]: boolean;
};

export function meteredUsageKindForSource(source: UsageEventSource): MeteredUsageKind | undefined {
  return METERED_USAGE_KINDS.find((kind) => METERED_USAGE[kind].source === source);
}

export function hasNoMeteredFields(
  event: Readonly<Record<string, unknown>>,
  except?: MeteredUsageKind,
): boolean {
  return METERED_USAGE_KINDS.every(
    (kind) =>
      kind === except || METERED_USAGE[kind].fields.every((field) => event[field] === undefined),
  );
}
