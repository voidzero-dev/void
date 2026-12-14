import type { PlanLimits } from '@void/platform';
import type { UsageEventSource } from './usage-auth.ts';
import type { CounterState, UsageEvent } from './usage-counter.ts';

type StateKey<T> = {
  [K in keyof CounterState]-?: CounterState[K] extends T ? K : never;
}[keyof CounterState];

/** Usage the proxy bills per call; the counter blocks every owned project at the plan limit. */
export type MeteredUsage = Readonly<{
  source: Exclude<UsageEventSource, 'dispatch' | 'sandbox-counter'>;
  fields: ReadonlyArray<keyof UsageEvent>;
  callId(event: Readonly<Record<string, unknown>>): string | null;
  /** `null` rejects the event. */
  amount(event: Readonly<Record<string, unknown>>): number | null;
  limitKey: keyof PlanLimits;
  /** Units of `amount` per unit of the plan limit. */
  limitScale: number;
  total: StateKey<number>;
  suspended: StateKey<boolean>;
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
