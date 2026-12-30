import { createElement } from 'react';

export function parseUtcDate(iso: string): Date {
  const normalized = iso.replace(' ', 'T');
  return new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : `${normalized}Z`);
}

export function formatAbsoluteDate(iso: string): string {
  return parseUtcDate(iso).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
  });
}

export function formatDateTime(iso: string, tz?: string) {
  const d = parseUtcDate(iso);
  if (Number.isNaN(d.getTime())) {
    return createElement('span', { suppressHydrationWarning: true }, iso);
  }
  const formatted = d.toLocaleString('en-US', {
    timeZone: tz || 'UTC',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const seconds = Math.floor((Date.now() - d.getTime()) / 1000);
  let ago: string;
  if (seconds < 60) {
    ago = `${seconds}s ago`;
  } else if (seconds < 3600) {
    ago = `${Math.floor(seconds / 60)}m ago`;
  } else if (seconds < 86_400) {
    ago = `${Math.floor(seconds / 3600)}h ago`;
  } else {
    ago = `${Math.floor(seconds / 86_400)}d ago`;
  }
  // The relative age may tick between SSR and hydration. Preserve the server
  // text until the next React render without treating that tick as a mismatch.
  return createElement(
    'span',
    { className: 'void-admin-date-time', suppressHydrationWarning: true },
    `${formatted} (${ago})`,
  );
}

/** `today`, `yesterday` or `3 days ago`, by the calendar and not by hours. */
export function formatDay(iso: string, tz = 'UTC'): string {
  const dayNumber = (date: Date) =>
    Date.parse(date.toLocaleDateString('en-CA', { timeZone: tz })) / 86_400_000;
  const days = dayNumber(new Date()) - dayNumber(parseUtcDate(iso));
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
}

/** `today, 06:00` */
export function formatDayAndTime(iso: string, tz = 'UTC'): string {
  const time = parseUtcDate(iso).toLocaleTimeString('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${formatDay(iso, tz)}, ${time}${tz === 'UTC' ? ' UTC' : ''}`;
}

export function formatBytes(n: number): string {
  if (n === 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(n) / Math.log(1024));
  const value = n / Math.pow(1024, i);
  return `${value % 1 === 0 ? value : value.toFixed(1)} ${units[i]}`;
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

export function formatLimit(value: number): string {
  return value === 0 ? 'Unlimited' : formatNumber(value);
}

type StatusColors = Record<'success' | 'failed' | 'pending' | 'skipped', string> & {
  [status: string]: string | undefined;
};

export const STATUS_COLORS: StatusColors = {
  success: 'var(--nkzw-success)',
  failed: 'var(--nkzw-danger)',
  pending: 'var(--nkzw-orange-text)',
  skipped: 'var(--nkzw-muted)',
};

type AiLoggingStatusDisplay = Readonly<{
  effective: string;
  source: string;
  planId: string;
  planKnown: boolean;
  planMode: string | null;
  defaultPlanId: string;
  published: string | null;
  publishedAt: string | null;
  state: string;
}>;

/** `14:03:20 UTC`, two minutes after the publish time, or null when it is not a time. */
function expectedBy(publishedAt: string | null): string | null {
  const time = publishedAt === null ? Number.NaN : Date.parse(publishedAt);
  return Number.isNaN(time) ? null : `${new Date(time + 120_000).toISOString().slice(11, 19)} UTC`;
}

interface AiLoggingLabels {
  [key: string]: (status: AiLoggingStatusDisplay) => string;
}

const aiLoggingStates: AiLoggingLabels = {
  applied: () => 'applied',
  pending: (status) => {
    const by = expectedBy(status.publishedAt);
    return by ? `pending (expected by ${by})` : 'pending (normally within 2 minutes)';
  },
  pending_plan_publish: () => 'pending (the plan default is still being published)',
  drift: (status) => `drift (published: ${status.published ?? 'unknown value'})`,
  unknown: () => 'state unknown (the published setting could not be read)',
};

/**
 * `metadata (from plan "pro") — applied`. Keep the wording in step with `project show`
 * (`aiLoggingStatusLine` in packages/void/src/cli/operator-ai-logging.ts).
 */
export function formatAiLoggingStatus(status: AiLoggingStatusDisplay | null): string {
  if (!status) {
    return '—';
  }
  const plan = status.planKnown
    ? `plan "${status.planId}"`
    : `plan "${status.planId}" (not in catalog; uses default plan "${status.defaultPlanId}")`;
  const planDefault = `${plan} default: ${status.planMode ?? 'inherit'}`;
  const source =
    status.source === 'project'
      ? `set on project; ${planDefault}`
      : status.source === 'plan'
        ? `from ${plan}`
        : `AI Gateway setting; ${planDefault}`;
  const state = Object.hasOwn(aiLoggingStates, status.state)
    ? aiLoggingStates[status.state](status)
    : status.state;
  return `${status.effective} (${source}) — ${state}`;
}
