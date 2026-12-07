/**
 * Whole seconds from a `Retry-After` header, or `defaultSeconds` when it is
 * missing or not a number. Kept in its own module with no imports: the shared
 * read budget uses it, and that budget is reachable from the proxy and email
 * gateway type checks, which must not pull in token rotation code.
 */
export function parseRetryAfter(value: string | null, defaultSeconds: number): number {
  const seconds = Number(value?.trim() || Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : defaultSeconds;
}
