import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'pathslash';
import { writeFileAtomic } from './shared/atomic-write.ts';
import {
  DEFAULT_IMAGE_CACHE_TTL,
  DEFAULT_MINIMUM_REMOTE_CACHE_TTL,
  parseCacheControl,
  remoteCacheTtl,
} from './shared/image-cache-ttl.ts';
import type { ImageCacheTtlSettings } from './shared/image-cache-ttl.ts';

export type RemoteAssetCacheMeta = {
  url: string;
  etag: string | null;
  lastModified: string | null;
  cacheControl: string | null;
  lastCheckedAt: number;
};

export type BrowserRunCacheEntryMeta = {
  version: 1;
  renderedAt: number;
  contentType: string | null;
  remoteAssets: Array<RemoteAssetCacheMeta>;
};

export type CachedBrowserRunResult = {
  bytes: Uint8Array;
  contentType: string | null;
};

type HeadProbeResult = {
  ok: boolean;
  etag: string | null;
  lastModified: string | null;
  cacheControl: string | null;
  checkedAt: number;
};

export type PrerenderBrowserCacheOptions = {
  cacheDir: string;
  enabled?: boolean;
  ttlSettings?: ImageCacheTtlSettings;
  now?: () => number;
  headFetch?: (url: string) => Promise<Response>;
  /** Maximum cached entries to keep during best-effort pruning. Defaults to 200. */
  maxEntries?: number;
  /** Maximum total bytes to keep during best-effort pruning. Defaults to 100 MiB. */
  maxBytes?: number;
  /** Maximum entry age in ms before best-effort pruning evicts it. Defaults to 30 days. */
  maxAgeMs?: number;
};

const DEFAULT_MAX_CACHE_ENTRIES = 200;
const DEFAULT_MAX_CACHE_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_CACHE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_TMP_AGE_MS = 60 * 60 * 1000;

const EXTERNAL_ATTR_URL_RE =
  /\b(?:src|href|poster)\s*=\s*(?:"(https?:\/\/[^"\s<>]+)"|'(https?:\/\/[^'\s<>]+)'|(https?:\/\/[^\s"'<>`]+))/gi;
const EXTERNAL_SRCSET_RE = /\bsrcset\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
const EXTERNAL_CSS_URL_RE =
  /(?:url\(\s*(?:"(https?:\/\/[^"\s)]+)"|'(https?:\/\/[^'\s)]+)'|(https?:\/\/[^"'\s)]+))\s*\)|@import\s+(?:"(https?:\/\/[^"\s;)]+)"|'(https?:\/\/[^'\s;)]+)'))/gi;

type CanonicalJsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Array<CanonicalJsonValue>
  | { [key: string]: CanonicalJsonValue };

/** Canonical JSON serialization with sorted object keys so equivalent payloads hash identically. */
function canonicalize(value: unknown): CanonicalJsonValue {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const sorted: { [key: string]: CanonicalJsonValue } = {};
  for (const key of Object.keys(value).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      sorted[key] = canonicalize(entry);
    }
  }
  return sorted;
}

export function browserRunCacheKey(backend: string, action: string, options: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify([backend, action, canonicalize(options)]))
    .digest('hex');
}

/**
 * Extract unique external `http(s)://` URLs referenced by a Browser Run payload
 * (inline HTML `<img src>`, `<image href>`, CSS `url(...)`, `@font-face` URLs,
 * `addStyleTag` / `addScriptTag` URLs, or top-level `url`).
 */
export function extractRemoteAssetUrls(options: unknown): Array<string> {
  if (typeof options !== 'object' || options === null) {
    return [];
  }
  const record = options as Record<string, unknown>;
  const urls = new Set<string>();
  const addUrl = (raw: string | undefined) => {
    if (!raw) {
      return;
    }
    const decoded = raw.replaceAll('&amp;', '&');
    try {
      const parsed = new URL(decoded);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        urls.add(parsed.href);
      }
    } catch {
      // Ignore invalid URL strings.
    }
  };

  const scanCss = (css: string) => {
    EXTERNAL_CSS_URL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = EXTERNAL_CSS_URL_RE.exec(css)) !== null) {
      addUrl(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]);
    }
  };

  if (typeof record.url === 'string') {
    addUrl(record.url);
  }
  if (typeof record.html === 'string') {
    EXTERNAL_ATTR_URL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = EXTERNAL_ATTR_URL_RE.exec(record.html)) !== null) {
      addUrl(match[1] ?? match[2] ?? match[3]);
    }
    EXTERNAL_SRCSET_RE.lastIndex = 0;
    while ((match = EXTERNAL_SRCSET_RE.exec(record.html)) !== null) {
      const srcset = match[1] ?? match[2] ?? '';
      for (const candidate of srcset.split(/(?:,\s+|\s*,\s*(?=https?:\/\/))/i)) {
        const token = candidate.trim().split(/\s+/)[0]?.replace(/,+$/, '');
        addUrl(token);
      }
    }
    scanCss(record.html);
  }
  for (const field of ['addStyleTag', 'addScriptTag']) {
    const list = record[field];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'object' && item !== null) {
          const entry = item as { url?: unknown; content?: unknown };
          if (typeof entry.url === 'string') {
            addUrl(entry.url);
          }
          if (field === 'addStyleTag' && typeof entry.content === 'string') {
            scanCss(entry.content);
          }
        }
      }
    }
  }
  return [...urls].sort();
}

function isAssetFreshByHeader(asset: RemoteAssetCacheMeta, nowMs: number): boolean {
  const parsed = parseCacheControl(asset.cacheControl);
  if (parsed.noStore || parsed.noCache || parsed.isPrivate) {
    return false;
  }
  if (parsed.immutable) {
    return true;
  }
  const maxAge = parsed.sMaxAge ?? parsed.maxAge;
  if (maxAge === null || maxAge <= 0) {
    return false;
  }
  return nowMs - asset.lastCheckedAt < maxAge * 1000;
}

export function isPrerenderCacheDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.VOID_PRERENDER_CACHE?.trim().toLowerCase();
  return raw === '0' || raw === 'false' || raw === 'off';
}

export class PrerenderBrowserCache {
  private readonly cacheDir: string;
  private readonly enabled: boolean;
  private readonly ttlSettings: ImageCacheTtlSettings;
  private readonly now: () => number;
  private readonly headFetch: (url: string) => Promise<Response>;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private prunedOnce = false;
  /** Deduplicated per-build `HEAD` requests so 100 cards sharing 1 logo send 1 `HEAD`. */
  private readonly headCache = new Map<string, Promise<HeadProbeResult>>();

  constructor(options: PrerenderBrowserCacheOptions) {
    this.cacheDir = options.cacheDir;
    this.enabled = options.enabled ?? !isPrerenderCacheDisabled();
    this.ttlSettings = options.ttlSettings ?? {
      defaultCacheTtl: DEFAULT_IMAGE_CACHE_TTL,
      minimumRemoteCacheTtl: DEFAULT_MINIMUM_REMOTE_CACHE_TTL,
    };
    this.now = options.now ?? (() => Date.now());
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_CACHE_AGE_MS;
    this.headFetch =
      options.headFetch ??
      ((url) =>
        globalThis.fetch(url, {
          method: 'HEAD',
          signal: AbortSignal.timeout(10_000),
        }));
  }

  private probeHead(url: string): Promise<HeadProbeResult> {
    let pending = this.headCache.get(url);
    if (!pending) {
      pending = (async () => {
        const checkedAt = this.now();
        try {
          const response = await this.headFetch(url);
          await response.body?.cancel().catch(() => {});
          if (!response.ok) {
            return {
              ok: false,
              etag: null,
              lastModified: null,
              cacheControl: null,
              checkedAt,
            };
          }
          return {
            ok: true,
            etag: response.headers.get('etag'),
            lastModified: response.headers.get('last-modified'),
            cacheControl: response.headers.get('cache-control'),
            checkedAt,
          };
        } catch {
          return {
            ok: false,
            etag: null,
            lastModified: null,
            cacheControl: null,
            checkedAt,
          };
        }
      })();
      this.headCache.set(url, pending);
    }
    return pending;
  }

  private entryPaths(key: string) {
    return {
      binPath: join(this.cacheDir, `${key}.bin`),
      metaPath: join(this.cacheDir, `${key}.json`),
    };
  }

  /**
   * Look up a cached Browser Run result, validating any external remote assets
   * using the 3-step algorithm:
   *   1. Fresh by `max-age`, `s-maxage`, or `immutable` (unless `no-store`/`no-cache`/`private`) → hit.
   *   2. Has `ETag` or `Last-Modified` → one deduplicated `HEAD`; same value → hit, different → miss.
   *   3. No validator or `HEAD` failed → reuse while younger than `remoteCacheTtl(...)`, else miss.
   */
  async get(
    backend: string,
    action: string,
    options: unknown,
  ): Promise<CachedBrowserRunResult | null> {
    if (!this.enabled) {
      return null;
    }
    const key = browserRunCacheKey(backend, action, options);
    const { binPath, metaPath } = this.entryPaths(key);
    if (!existsSync(binPath) || !existsSync(metaPath)) {
      return null;
    }

    let meta: BrowserRunCacheEntryMeta;
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8')) as BrowserRunCacheEntryMeta;
      if (meta.version !== 1 || !Array.isArray(meta.remoteAssets)) {
        return null;
      }
    } catch {
      return null;
    }

    const nowMs = this.now();
    let metaUpdated = false;

    for (const asset of meta.remoteAssets) {
      // Step 1: Freshness by own Cache-Control (`max-age` / `s-maxage` / `immutable`).
      if (isAssetFreshByHeader(asset, nowMs)) {
        continue;
      }

      // Step 2: Revalidate via deduplicated `HEAD` when a validator was recorded.
      if (asset.etag !== null || asset.lastModified !== null) {
        const probe = await this.probeHead(asset.url);
        if (probe.ok) {
          const sameEtag = asset.etag !== null && probe.etag !== null && asset.etag === probe.etag;
          const sameLastModified =
            asset.etag === null &&
            asset.lastModified !== null &&
            probe.lastModified !== null &&
            asset.lastModified === probe.lastModified;
          if (sameEtag || sameLastModified) {
            asset.lastCheckedAt = probe.checkedAt;
            if (probe.cacheControl !== null) {
              asset.cacheControl = probe.cacheControl;
            }
            metaUpdated = true;
            continue;
          }
          // Validator changed (or server stopped returning it).
          if (probe.etag !== null || probe.lastModified !== null) {
            return null;
          }
        }
        // HEAD failed or returned no validator — fall through to Step 3.
      }

      // Step 3: Cannot validate — reuse if render is younger than remoteCacheTtl(...).
      const ttlSeconds = remoteCacheTtl(asset.cacheControl, this.ttlSettings);
      if (ttlSeconds <= 0 || nowMs - meta.renderedAt >= ttlSeconds * 1000) {
        return null;
      }
    }

    if (metaUpdated) {
      try {
        writeFileAtomic(metaPath, JSON.stringify(meta));
      } catch {
        // Best-effort metadata refresh.
      }
    }

    try {
      const bytes = new Uint8Array(readFileSync(binPath));
      return { bytes, contentType: meta.contentType };
    } catch {
      return null;
    }
  }

  /** Store a successful Browser Run response and record remote asset metadata via deduplicated `HEAD`. */
  async set(
    backend: string,
    action: string,
    options: unknown,
    result: CachedBrowserRunResult,
  ): Promise<void> {
    if (!this.enabled) {
      return;
    }
    const key = browserRunCacheKey(backend, action, options);
    const { binPath, metaPath } = this.entryPaths(key);
    const remoteUrls = extractRemoteAssetUrls(options);
    const remoteAssets: Array<RemoteAssetCacheMeta> = await Promise.all(
      remoteUrls.map(async (url) => {
        const probe = await this.probeHead(url);
        return {
          url,
          etag: probe.ok ? probe.etag : null,
          lastModified: probe.ok ? probe.lastModified : null,
          cacheControl: probe.ok ? probe.cacheControl : null,
          lastCheckedAt: probe.checkedAt,
        };
      }),
    );

    const meta: BrowserRunCacheEntryMeta = {
      version: 1,
      renderedAt: this.now(),
      contentType: result.contentType,
      remoteAssets,
    };

    mkdirSync(this.cacheDir, { recursive: true });
    // Write binary payload atomically before metadata so concurrent readers
    // never observe a metadata file pointing at a missing or truncated .bin.
    writeFileAtomic(binPath, result.bytes);
    writeFileAtomic(metaPath, JSON.stringify(meta));
    if (!this.prunedOnce) {
      this.prunedOnce = true;
      this.prune(key);
    }
  }

  /**
   * Best-effort eviction of expired, orphaned, or oldest cache entries beyond
   * `maxAgeMs`, `maxEntries`, and `maxBytes`. Never throws on filesystem errors.
   */
  prune(protectedKey?: string): void {
    try {
      if (!existsSync(this.cacheDir)) {
        return;
      }
      const nowMs = this.now();
      const files = readdirSync(this.cacheDir);
      const bins = new Map<string, { path: string; size: number; mtimeMs: number }>();
      const metas = new Map<string, { path: string; size: number; mtimeMs: number }>();

      for (const name of files) {
        const fullPath = join(this.cacheDir, name);
        let stat;
        try {
          stat = statSync(fullPath);
        } catch {
          continue;
        }
        if (!stat.isFile()) {
          continue;
        }
        if (name.endsWith('.tmp')) {
          if (nowMs - stat.mtimeMs > STALE_TMP_AGE_MS) {
            rmSync(fullPath, { force: true });
          }
          continue;
        }
        if (name.endsWith('.bin')) {
          bins.set(name.slice(0, -4), { path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
        } else if (name.endsWith('.json')) {
          metas.set(name.slice(0, -5), { path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
        }
      }

      // Remove orphan .bin or .json files missing their partner.
      for (const [key, bin] of bins) {
        if (!metas.has(key) && key !== protectedKey) {
          rmSync(bin.path, { force: true });
        }
      }
      for (const [key, meta] of metas) {
        if (!bins.has(key) && key !== protectedKey) {
          rmSync(meta.path, { force: true });
        }
      }

      const entries: Array<{
        key: string;
        binPath: string;
        metaPath: string;
        bytes: number;
        mtimeMs: number;
      }> = [];
      for (const [key, bin] of bins) {
        const meta = metas.get(key);
        if (!meta) {
          continue;
        }
        const mtimeMs = Math.max(bin.mtimeMs, meta.mtimeMs);
        if (key !== protectedKey && this.maxAgeMs >= 0 && nowMs - mtimeMs > this.maxAgeMs) {
          rmSync(bin.path, { force: true });
          rmSync(meta.path, { force: true });
          continue;
        }
        entries.push({
          key,
          binPath: bin.path,
          metaPath: meta.path,
          bytes: bin.size + meta.size,
          mtimeMs,
        });
      }

      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      let remainingCount = entries.length;

      for (const entry of entries) {
        if (remainingCount <= this.maxEntries && totalBytes <= this.maxBytes) {
          break;
        }
        if (entry.key === protectedKey) {
          continue;
        }
        rmSync(entry.binPath, { force: true });
        rmSync(entry.metaPath, { force: true });
        remainingCount--;
        totalBytes -= entry.bytes;
      }
    } catch {
      // Cache pruning is strictly best-effort and must never break a build.
    }
  }
}
