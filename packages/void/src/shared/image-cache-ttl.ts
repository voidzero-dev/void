/**
 * Shared `Cache-Control` parsing and TTL calculation for image caching.
 * Pure (zero imports), so both the Worker optimizer runtime and Node build
 * steps can use it.
 */

export type RemoteImageCacheTtlSettings = {
  defaultCacheTtl: number;
  minimumRemoteCacheTtl: number;
};

/** Parse comma-separated `Cache-Control` directives into lowercased name → value. */
export function parseCacheControl(
  cacheControl: string | null | undefined,
): Map<string, string | undefined> {
  const directives = new Map<string, string | undefined>();
  for (const directive of cacheControl ? cacheControl.split(',') : []) {
    const trimmed = directive.trim();
    if (!trimmed) {
      continue;
    }
    const [key = '', value] = trimmed.split('=', 2);
    directives.set(key.toLowerCase(), value?.toLowerCase());
  }
  return directives;
}

function parseSeconds(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const age = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (!/^\d+$/.test(age)) {
    return undefined;
  }
  const seconds = Number.parseInt(age, 10);
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

/**
 * Explicit non-negative integer `s-maxage`, else `max-age`, from parsed
 * directives, or `undefined` when neither is present and valid.
 */
export function explicitMaxAge(directives: Map<string, string | undefined>): number | undefined {
  return parseSeconds(directives.get('s-maxage')) ?? parseSeconds(directives.get('max-age'));
}

/** Whether parsed directives opt out of shared/optimizer caching. */
export function hasCacheOptOut(directives: Map<string, string | undefined>): boolean {
  return directives.has('no-store') || directives.has('no-cache') || directives.has('private');
}

/**
 * Whether `Cache-Control` is Cloudflare's default static-asset policy
 * (`public, max-age=0, must-revalidate`, in any directive order).
 */
export function isProviderDefaultAssetCacheControl(
  cacheControl: string | null | undefined,
): boolean {
  if (!cacheControl) {
    return false;
  }
  const directives = cacheControl
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .sort();
  return directives.join(',') === 'max-age=0,must-revalidate,public';
}

/**
 * How long (in seconds) a result made from a remote response may be reused.
 *
 * - `no-store`, `no-cache`, or `private` returns `minimumRemoteCacheTtl`, even
 *   beside a `max-age`.
 * - Otherwise `s-maxage`, else `max-age`, raised to `minimumRemoteCacheTtl`.
 * - No usable header returns `Math.max(defaultCacheTtl, minimumRemoteCacheTtl)`.
 */
export function remoteCacheTtl(
  cacheControl: string | null | undefined,
  settings: RemoteImageCacheTtlSettings,
): number {
  const directives = parseCacheControl(cacheControl);
  if (hasCacheOptOut(directives)) {
    return settings.minimumRemoteCacheTtl;
  }
  const age = explicitMaxAge(directives);
  if (age !== undefined) {
    return Math.max(age, settings.minimumRemoteCacheTtl);
  }
  return Math.max(settings.defaultCacheTtl, settings.minimumRemoteCacheTtl);
}
