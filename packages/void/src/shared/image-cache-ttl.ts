/**
 * Default image cache settings, shared with the `image-optim` branch.
 * Kept as pure constants here until the `image` config key lands on `main`.
 */
export const DEFAULT_IMAGE_CACHE_TTL = 14_400;
export const DEFAULT_MINIMUM_REMOTE_CACHE_TTL = 14_400;

export type ImageCacheTtlSettings = {
  defaultCacheTtl: number;
  minimumRemoteCacheTtl: number;
};

export type ParsedCacheControl = {
  noStore: boolean;
  noCache: boolean;
  isPrivate: boolean;
  immutable: boolean;
  sMaxAge: number | null;
  maxAge: number | null;
};

function parseNonNegativeSeconds(raw: string | undefined): number | null {
  if (raw === undefined) {
    return null;
  }
  const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (!/^\d+$/.test(unquoted)) {
    return null;
  }
  const value = Number(unquoted);
  return Number.isSafeInteger(value) ? value : null;
}

/** Parse relevant RFC 9111 `Cache-Control` directives without allocating external dependencies. */
export function parseCacheControl(cacheControl: string | null): ParsedCacheControl {
  const result: ParsedCacheControl = {
    noStore: false,
    noCache: false,
    isPrivate: false,
    immutable: false,
    sMaxAge: null,
    maxAge: null,
  };
  if (!cacheControl) {
    return result;
  }
  // Split directives on commas outside quoted-strings.
  const parts: Array<string> = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < cacheControl.length; i++) {
    const ch = cacheControl[i];
    if (ch === '\\' && inQuotes) {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      parts.push(cacheControl.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(cacheControl.slice(start));

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const eq = trimmed.indexOf('=');
    const name = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
    const rawValue = eq === -1 ? undefined : trimmed.slice(eq + 1).trim();

    if (name === 'no-store') {
      result.noStore = true;
    } else if (name === 'no-cache') {
      result.noCache = true;
    } else if (name === 'private') {
      result.isPrivate = true;
    } else if (name === 'immutable') {
      result.immutable = true;
    } else if (name === 's-maxage' && result.sMaxAge === null) {
      result.sMaxAge = parseNonNegativeSeconds(rawValue);
    } else if (name === 'max-age' && result.maxAge === null) {
      result.maxAge = parseNonNegativeSeconds(rawValue);
    }
  }
  return result;
}

/**
 * How long (in seconds) a result made from a remote response may be reused.
 *
 * - `no-store`, `no-cache`, or `private` gives the floor (`minimumRemoteCacheTtl`),
 *   even beside a `max-age`.
 * - Otherwise `s-maxage`, else `max-age`, raised to the floor.
 * - No usable header gives the larger of the two settings.
 */
export function remoteCacheTtl(
  cacheControl: string | null,
  settings: ImageCacheTtlSettings,
): number {
  const floor = Math.max(0, settings.minimumRemoteCacheTtl);
  const fallback = Math.max(0, settings.defaultCacheTtl);
  const parsed = parseCacheControl(cacheControl);

  if (parsed.noStore || parsed.noCache || parsed.isPrivate) {
    return floor;
  }
  const explicit = parsed.sMaxAge ?? parsed.maxAge;
  if (explicit !== null) {
    return Math.max(explicit, floor);
  }
  return Math.max(fallback, floor);
}
