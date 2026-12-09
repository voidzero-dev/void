// Number and time labels for the charts and the analytics page. Times are UTC,
// matching the bucket boundaries the API returns.

/** `1234567` as `1,234,567`. */
export function formatFull(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function oneDecimal(value: number): string {
  const text = (Math.round(value * 10) / 10).toFixed(1);
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

/** A short count: `950`, `12.3k`, `4.1M`. */
export function formatCount(value: number): string {
  const rounded = Math.round(value);
  const size = Math.abs(rounded);
  if (size < 1000) {
    return String(rounded);
  }
  // 999,950 would print as "1000k"; show it as "1M" instead.
  if (size < 999_950) {
    return `${oneDecimal(rounded / 1000)}k`;
  }
  if (size < 999_950_000) {
    return `${oneDecimal(rounded / 1_000_000)}M`;
  }
  return `${oneDecimal(rounded / 1_000_000_000)}B`;
}

const DAY_SECONDS = 86_400;

/** A bucket start such as `Nov 29` (daily buckets) or `Nov 29 12:00` (hourly ones), in UTC. */
export function formatBucket(iso: string, bucketSeconds: number): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) {
    return iso;
  }
  const date = new Date(time);
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  if (bucketSeconds >= DAY_SECONDS) {
    return day;
  }
  return `${day} ${String(date.getUTCHours()).padStart(2, '0')}:00`;
}
