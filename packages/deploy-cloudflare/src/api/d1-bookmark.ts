/** Accept only Cloudflare's hex-segment D1 Time Travel bookmarks; Void prints them as commands to copy. */
export function isD1Bookmark(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]+(?:-[0-9a-f]+)+$/i.test(value);
}

/**
 * Read a restore time as a UTC ISO string. A time without a zone would depend on where it
 * is read, `new Date` rolls impossible dates over (Feb 30 becomes Mar 2), and it keeps only
 * milliseconds, so all three are rejected instead of restoring to a moment the user did not write.
 */
export function parseRestoreTime(value: string): string | undefined {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/i.exec(
      value,
    );
  const time = new Date(value);
  if (!match || Number.isNaN(time.getTime())) {
    return undefined;
  }
  const offsetMinutes = match[7]
    ? (match[7] === '-' ? -1 : 1) * (Number(match[8]) * 60 + Number(match[9]))
    : 0;
  const written = new Date(time.getTime() + offsetMinutes * 60_000);
  const fields = [
    written.getUTCFullYear(),
    written.getUTCMonth() + 1,
    written.getUTCDate(),
    written.getUTCHours(),
    written.getUTCMinutes(),
    written.getUTCSeconds(),
  ];
  return fields.every((field, index) => field === Number(match[index + 1] ?? 0))
    ? time.toISOString()
    : undefined;
}
