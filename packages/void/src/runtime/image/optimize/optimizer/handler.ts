import type { ImageFormat, ResolvedImageConfig } from '../config.ts';
import { hasRemoteMatch } from '../patterns.ts';
import { warnOnce } from '../warn-once.ts';
import { getSupportedImageFormat } from './accept.ts';
import {
  ANIMATABLE_TYPES,
  AVIF,
  detectContentType,
  isAnimated,
  JPEG,
  PNG,
  SVG,
  WEBP,
} from './content-type.ts';
import {
  explicitMaxAge,
  getContentDisposition,
  getFileNameWithExtension,
  getImageCacheTags,
  getImageEtag,
  hasCacheOptOut,
  isFreshRequest,
  isProviderDefaultAssetCacheControl,
  parseCacheControl,
  parseCacheTags,
  remoteCacheTtl,
} from './headers.ts';
import { ImageError, NOT_AN_IMAGE, TYPE_NOT_ALLOWED } from './image-error.ts';
import { fetchRemoteImage, loadLocalImage } from './upstream.ts';
import type { ImageFetch, ImageUpstream, LocalImageLoader } from './upstream.ts';
import { validateImageParams } from './validate.ts';
import type { ImageParams } from './validate.ts';

/** Formats the Images binding can encode. Other output types serve the original. */
type OutputFormat = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/avif';
const OUTPUT_FORMATS: ReadonlySet<string> = new Set([JPEG, PNG, WEBP, AVIF]);

/**
 * The part of the Cloudflare Images binding the endpoint uses. On Void
 * Platform the binding is a service binding whose calls return promises.
 */
export type ImageTransformerLike = {
  transform(transform: { width: number; fit: 'scale-down' }): ImageTransformerLike;
  output(options: {
    format: OutputFormat;
    quality: number;
  }): Promise<{ image(): ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>> }>;
};
export type ImagesBindingLike = {
  input(stream: ReadableStream<Uint8Array>): ImageTransformerLike;
};

/** The part of the Workers Cache API the endpoint uses. */
export type ImageCacheLike = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};

export type ImageRequestOptions = {
  config: ResolvedImageConfig;
  /** Loads a local source through the application and the static assets. */
  loadLocal: LocalImageLoader;
  /** Images binding; without it, sources that need a transform are served unchanged. */
  binding?: ImagesBindingLike;
  /** Binding name for the missing-binding warning. */
  bindingName?: string;
  /** Response cache (`caches.default`, or a named cache on Void Platform). Ignored in development. */
  cache?: ImageCacheLike;
  /** Keeps cache writes alive after the response; nothing is cached without it. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Content digests of the `public/` files, keyed by URL path. A listed
   * file is cached by its content, so its cached images outlive deployments
   * until the file changes.
   */
  digests?: Readonly<Record<string, string>>;
  /** `fetch` for remote sources. */
  fetch?: ImageFetch;
  /** Source read timeout in milliseconds (default 7000, per remote redirect hop). */
  timeoutMs?: number;
};

type ImageResult = {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  /** Opaque validator, sent quoted. */
  etag: string;
  maxAge: number;
  /**
   * Exact `Cache-Control` forwarded to the browser when a local source opts
   * out of caching (`no-store`, `no-cache`, or `private`). Never cached.
   */
  cacheControl?: string;
  /**
   * The source is a fingerprinted static file (its asset response is
   * `immutable`), so the image is too.
   */
  immutable?: boolean;
  /**
   * The original served because the transform failed or the binding is
   * missing. It never gets the immutable or 1-year digest policy, so the next
   * request after `maxAge` tries the transform again.
   */
  fallback?: boolean;
};

type ImageCachePolicy = {
  maxAge: number;
  fallbackMaxAge: number;
  optOutCacheControl?: string;
};

/** Next.js's `Cache-Control` for statically imported (fingerprinted) images. */
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=315360000, immutable';
/** Bump when the stored entry format changes. */
const CACHE_VERSION = '2';
const CACHE_MAX_AGE_HEADER = 'X-Void-Image-Max-Age';
const CACHE_FALLBACK_HEADER = 'X-Void-Image-Fallback';
const CACHE_IMMUTABLE_HEADER = 'X-Void-Image-Immutable';
const CONTENT_SECURITY_POLICY = "script-src 'none'; frame-src 'none'; sandbox;";
/** When a stored source expires, in epoch milliseconds. */
const SOURCE_EXPIRES_HEADER = 'X-Void-Image-Source-Expires';
/** Local route `Cache-Tag` tokens kept beside a stored source (Cloudflare strips `Cache-Tag` on reads). */
const SOURCE_TAGS_HEADER = 'X-Void-Image-Source-Tags';
const IMMUTABLE_CACHE_TTL = 31_536_000;

const warnedSources = new Set<string>();
/**
 * One warning per source per isolate for request-derived keys (an animated
 * source, a refused redirect origin). Bounded, unlike `warnOnce`, so requests
 * cannot grow the set without limit.
 */
function warnSourceOnce(key: string, message: string): void {
  if (warnedSources.has(key) || warnedSources.size >= 256) {
    return;
  }
  warnedSources.add(key);
  console.warn(message);
}

function warnTransformFailure(error: unknown, path: string): void {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 9422) {
    warnOnce(
      `[void] The Cloudflare Images Free allowance is used up, so ${path} serves the original image for new sizes until next month (error 9422).`,
    );
    return;
  }
  const message = (error as { message?: unknown } | null)?.message;
  const detail = typeof message === 'string' ? message : String(error);
  warnOnce(
    typeof code === 'number'
      ? `[void] Cloudflare Images could not transform an image (error ${code}: ${detail}), so ${path} serves the original image.`
      : `[void] Image transformation failed (${detail}), so ${path} serves the original image.`,
    `code:${typeof code === 'number' ? code : 'unknown'}`,
  );
}

const text = (status: number, message: string): Response => new Response(message, { status });

function cacheKey(
  requestUrl: URL,
  path: string,
  params: ImageParams,
  format: ImageFormat | '',
  digest: string | undefined,
): Request {
  // Built only from validated values. The Cache API ignores `Vary`, so the
  // negotiated format is part of the key. A deployment never changes the key:
  // a file with a digest is keyed by its content, so only replacing it starts a new
  // entry, and every other source is keyed by its URL until the entry expires.
  const key = new URL(path, requestUrl.origin);
  key.searchParams.set('url', params.href);
  key.searchParams.set('w', String(params.width));
  key.searchParams.set('q', String(params.quality));
  key.searchParams.set('__void_img_fmt', format || 'auto');
  key.searchParams.set('__void_img_v', CACHE_VERSION);
  if (digest) {
    key.searchParams.set('__void_img_src', digest);
  }
  return new Request(key);
}

/**
 * The key of a stored source: the bytes a route answered a local source
 * request with. It has no `w`, so it is never a valid endpoint request.
 */
function sourceCacheKey(requestUrl: URL, path: string, href: string): Request {
  const key = new URL(path, requestUrl.origin);
  key.searchParams.set('url', href);
  key.searchParams.set('__void_img_source', CACHE_VERSION);
  return new Request(key);
}

type CacheEntry = {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  etag: string;
  headers: Headers;
};

async function readEntry(cache: ImageCacheLike, key: Request): Promise<CacheEntry | undefined> {
  // Fail open: any Cache API problem is a miss.
  try {
    const response = await cache.match(key);
    if (!response) {
      return undefined;
    }
    const contentType = response.headers.get('content-type');
    const etag = response.headers.get('etag');
    if (!response.ok || !contentType || !etag) {
      await response.body?.cancel();
      return undefined;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0) {
      return undefined;
    }
    return { bytes, contentType, etag: etag.replaceAll(/^"|"$/g, ''), headers: response.headers };
  } catch {
    return undefined;
  }
}

function writeEntry(
  options: ImageRequestOptions,
  key: Request,
  entry: { bytes: Uint8Array<ArrayBuffer>; contentType: string; etag: string },
  ttl: number,
  extra: Record<string, string>,
): void {
  if (!options.cache || !options.waitUntil || ttl <= 0) {
    return;
  }
  const headers = new Headers({
    'Content-Type': entry.contentType,
    'Cache-Control': `public, max-age=${ttl}`,
    ETag: `"${entry.etag}"`,
    ...extra,
  });
  let write: Promise<void>;
  try {
    write = options.cache.put(key, new Response(entry.bytes, { headers })).catch(() => {});
  } catch {
    return;
  }
  options.waitUntil(write);
}

async function readCache(cache: ImageCacheLike, key: Request): Promise<ImageResult | undefined> {
  const entry = await readEntry(cache, key);
  const maxAge = entry?.headers.get(CACHE_MAX_AGE_HEADER);
  if (!entry || !maxAge || !/^\d+$/.test(maxAge)) {
    return undefined;
  }
  return {
    bytes: entry.bytes,
    contentType: entry.contentType,
    etag: entry.etag,
    maxAge: Number(maxAge),
    fallback: entry.headers.get(CACHE_FALLBACK_HEADER) === '1',
    immutable: entry.headers.get(CACHE_IMMUTABLE_HEADER) === '1',
  };
}

function writeCache(
  options: ImageRequestOptions,
  key: Request,
  result: ImageResult,
  digest: string | undefined,
  cacheTags: string,
): void {
  if (result.cacheControl !== undefined) {
    return;
  }
  const ttl =
    (result.immutable || digest !== undefined) && !result.fallback
      ? IMMUTABLE_CACHE_TTL
      : result.maxAge;
  writeEntry(options, key, result, ttl, {
    'Cache-Tag': cacheTags,
    [CACHE_MAX_AGE_HEADER]: String(result.maxAge),
    ...(result.fallback && { [CACHE_FALLBACK_HEADER]: '1' }),
    ...(result.immutable && { [CACHE_IMMUTABLE_HEADER]: '1' }),
  });
}

/** A stored source and the seconds left of the time its route allowed. */
async function readSource(
  cache: ImageCacheLike,
  key: Request,
): Promise<{ upstream: ImageUpstream; maxAge: number } | undefined> {
  const entry = await readEntry(cache, key);
  if (!entry) {
    return undefined;
  }
  const expires = Number(entry.headers.get(SOURCE_EXPIRES_HEADER) ?? Number.NaN);
  const maxAge = Math.floor((expires - Date.now()) / 1000);
  if (!(maxAge > 0)) {
    return undefined;
  }
  const cacheTag = entry.headers.get(SOURCE_TAGS_HEADER);
  return {
    upstream: {
      bytes: entry.bytes,
      contentType: entry.contentType,
      cacheControl: null,
      etag: entry.etag,
      ...(cacheTag && { cacheTag }),
    },
    maxAge,
  };
}

/** Keeps a route's source for exactly the time its own `Cache-Control` allows. */
function writeSource(
  options: ImageRequestOptions,
  key: Request,
  upstream: ImageUpstream,
  ttl: number,
  cacheTags: string,
): void {
  const sourceTags = parseCacheTags(upstream.cacheTag).join(',');
  writeEntry(
    options,
    key,
    {
      bytes: upstream.bytes,
      contentType: upstream.contentType ?? 'application/octet-stream',
      etag: upstream.etag,
    },
    ttl,
    {
      'Cache-Tag': cacheTags,
      [SOURCE_EXPIRES_HEADER]: String(Date.now() + ttl * 1000),
      ...(sourceTags && { [SOURCE_TAGS_HEADER]: sourceTags }),
    },
  );
}

function resolveImageCachePolicy(
  upstream: ImageUpstream,
  storedMaxAge: number | undefined,
  params: ImageParams,
  digest: string | undefined,
  config: ResolvedImageConfig,
): ImageCachePolicy {
  if (params.isAbsolute) {
    const maxAge = remoteCacheTtl(upstream.cacheControl, {
      defaultCacheTtl: config.defaultCacheTtl,
      minimumRemoteCacheTtl: config.minimumRemoteCacheTtl,
    });
    return {
      maxAge,
      fallbackMaxAge: Math.min(maxAge, config.minimumRemoteCacheTtl),
    };
  }
  if (storedMaxAge !== undefined) {
    return {
      maxAge: storedMaxAge,
      fallbackMaxAge: Math.min(storedMaxAge, config.defaultCacheTtl),
    };
  }
  const ignoreProviderDefault = digest !== undefined || upstream.fromAssets === true;
  const cacheControl =
    ignoreProviderDefault && isProviderDefaultAssetCacheControl(upstream.cacheControl)
      ? null
      : upstream.cacheControl;
  const directives = parseCacheControl(cacheControl);
  if (cacheControl && hasCacheOptOut(directives)) {
    return {
      maxAge: 0,
      fallbackMaxAge: 0,
      optOutCacheControl: cacheControl,
    };
  }
  const maxAge = explicitMaxAge(directives) ?? config.defaultCacheTtl;
  return {
    maxAge,
    fallbackMaxAge: Math.min(maxAge, config.defaultCacheTtl),
  };
}

async function optimize(
  upstream: ImageUpstream,
  policy: ImageCachePolicy,
  params: ImageParams,
  format: ImageFormat | '',
  options: ImageRequestOptions,
): Promise<ImageResult> {
  const { config } = options;
  const type = detectContentType(upstream.bytes);
  if (!type) {
    throw new ImageError(400, NOT_AN_IMAGE);
  }
  if (type === SVG && !config.dangerouslyAllowSvg) {
    throw new ImageError(400, TYPE_NOT_ALLOWED);
  }
  const optOut =
    policy.optOutCacheControl !== undefined
      ? { cacheControl: policy.optOutCacheControl }
      : undefined;
  const immutable =
    upstream.fromAssets === true && parseCacheControl(upstream.cacheControl).has('immutable');
  const original: ImageResult = {
    bytes: upstream.bytes,
    contentType: type,
    etag: upstream.etag,
    maxAge: policy.maxAge,
    ...(immutable && { immutable }),
    ...optOut,
  };
  if (ANIMATABLE_TYPES.includes(type) && isAnimated(upstream.bytes)) {
    warnSourceOnce(
      `animated:${params.href}`,
      `[void] The requested resource "${params.href}" is an animated image so it will not be optimized. Consider adding the "unoptimized" property to the <Image>.`,
    );
    return original;
  }
  if (type === SVG) {
    return original;
  }
  // Without a negotiated format, keep the source type, except that WebP and
  // AVIF fall back to JPEG for clients that did not ask for them.
  const output = format || (type === WEBP || type === AVIF ? JPEG : type);
  if (!OUTPUT_FORMATS.has(output)) {
    // The binding cannot encode GIF.
    return original;
  }
  const fallback: ImageResult = {
    ...original,
    maxAge: policy.fallbackMaxAge,
    immutable: false,
    fallback: true,
  };
  if (!options.binding) {
    warnOnce(
      `[void] Image optimization is unavailable because the Worker has no Images binding (env.${options.bindingName ?? 'IMAGES'}), so ${config.path} serves original images.`,
    );
    return fallback;
  }
  try {
    // Quality is passed through unchanged: Next.js's AVIF quality scaling is
    // tuned for sharp's encoder, not Cloudflare's. `scale-down` never enlarges.
    const result = await options.binding
      .input(new Response(upstream.bytes).body as ReadableStream<Uint8Array>)
      .transform({ width: params.width, fit: 'scale-down' })
      .output({ format: output as OutputFormat, quality: params.quality });
    const bytes = new Uint8Array(await new Response(await result.image()).arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new Error('empty output');
    }
    return {
      bytes,
      contentType: output,
      etag: await getImageEtag(bytes),
      maxAge: policy.maxAge,
      ...(immutable && { immutable }),
      ...optOut,
    };
  } catch (error) {
    // Binding errors carry a numeric `code` (9422 when the Free allowance is
    // used up) but no global class to test against. The source stream is
    // spent, so the buffered bytes are served instead.
    warnTransformFailure(error, config.path);
    return fallback;
  }
}

/** The digest of the `public/` file at a path, as requested or percent-decoded. */
function sourceDigest(
  digests: Readonly<Record<string, string>> | undefined,
  pathname: string,
): string | undefined {
  if (!digests) {
    return undefined;
  }
  if (Object.hasOwn(digests, pathname)) {
    return digests[pathname];
  }
  try {
    const decoded = decodeURIComponent(pathname);
    return Object.hasOwn(digests, decoded) ? digests[decoded] : undefined;
  } catch {
    return undefined;
  }
}

function loadSource(
  request: Request,
  params: ImageParams,
  options: ImageRequestOptions,
): Promise<ImageUpstream> {
  const { config } = options;
  if (!params.isAbsolute) {
    return loadLocalImage(options.loadLocal, params.href, request.url, options.timeoutMs);
  }
  return fetchRemoteImage(params.href, {
    dangerouslyAllowLocalIp: config.dangerouslyAllowLocalIp,
    isAllowedRedirect: (target) => {
      if (hasRemoteMatch(config.remotePatterns, target)) {
        return true;
      }
      warnSourceOnce(
        `redirect:${target.origin}`,
        `[void] An image source redirected to ${target.origin}, which image.remotePatterns doesn't allow, so ${config.path} refused it. Add the redirect target to image.remotePatterns to optimize it.`,
      );
      return false;
    },
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });
}

function respond(
  request: Request,
  href: string,
  result: ImageResult,
  cacheStatus: 'HIT' | 'MISS',
  config: ResolvedImageConfig,
): Response {
  const headers = new Headers();
  headers.set('Vary', 'Accept');
  headers.set(
    'Cache-Control',
    result.cacheControl !== undefined
      ? result.cacheControl
      : result.immutable && !result.fallback
        ? IMMUTABLE_CACHE_CONTROL
        : `public, max-age=${config.dev ? 0 : result.maxAge}, must-revalidate`,
  );
  // Next.js sends the tag unquoted; Void quotes it as RFC 9110 requires.
  headers.set('ETag', `"${result.etag}"`);
  if (isFreshRequest(request.headers, result.etag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set('Content-Type', result.contentType);
  headers.set(
    'Content-Disposition',
    getContentDisposition(getFileNameWithExtension(href, result.contentType), 'attachment'),
  );
  headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Void-Image-Cache', cacheStatus);
  headers.set('Content-Length', String(result.bytes.byteLength));
  return new Response(request.method === 'HEAD' ? null : result.bytes, { status: 200, headers });
}

/**
 * Serve one `/_void/image` request with Next.js `/_next/image` semantics:
 * validate `url`/`w`/`q` (400 with Next's messages), negotiate the output
 * format from `Accept`, answer from the cache, load the source (static
 * assets or an allowed remote URL), sniff it, resize it with the Images
 * binding and respond with Next's caching headers.
 *
 * Void differences: `GET`/`HEAD` only (405 otherwise), a quoted `ETag`,
 * `X-Content-Type-Options: nosniff`, `X-Void-Image-Cache` instead of
 * `X-Nextjs-Cache`, no stale-while-revalidate (the Cache API has none), any
 * binding failure serves the original image (never marked immutable), and
 * remote redirect targets must match `image.remotePatterns`.
 */
export async function handleImageRequest(
  request: Request,
  options: ImageRequestOptions,
): Promise<Response> {
  const { config } = options;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  if (config.unoptimized || config.loader !== 'default' || config.loaderFile) {
    return text(404, 'Not Found');
  }
  const requestUrl = new URL(request.url);
  const params = validateImageParams(requestUrl.searchParams, config);
  if ('errorMessage' in params) {
    return text(400, params.errorMessage);
  }
  const format = getSupportedImageFormat(
    config.formats,
    request.headers.get('accept'),
    params.width,
  );
  try {
    const pathname = params.isAbsolute ? undefined : new URL(params.href, 'http://n').pathname;
    const digest = pathname === undefined ? undefined : sourceDigest(options.digests, pathname);
    const cache = config.dev ? undefined : options.cache;
    const key = cache ? cacheKey(requestUrl, config.path, params, format, digest) : undefined;
    const cached = cache && key ? await readCache(cache, key) : undefined;
    if (cached) {
      return respond(request, params.href, cached, 'HIT', config);
    }
    // A route's image is expensive to produce again (a generated image renders
    // once per request), so its bytes are kept while the route's own headers
    // allow, and every other width and format is made from that copy.
    const sourceKey =
      cache && pathname !== undefined && !digest
        ? sourceCacheKey(requestUrl, config.path, params.href)
        : undefined;
    const stored = cache && sourceKey ? await readSource(cache, sourceKey) : undefined;
    const upstream = stored?.upstream ?? (await loadSource(request, params, options));
    // An image made from a stored source gets the time that source has left,
    // so the copy never extends what the route allowed.
    const policy = resolveImageCachePolicy(upstream, stored?.maxAge, params, digest, config);
    const result = await optimize(upstream, policy, params, format, options);
    const cacheTags =
      key || sourceKey
        ? getImageCacheTags(params.href, params.isAbsolute ? undefined : upstream.cacheTag)
        : '';
    if (sourceKey && !stored && upstream.sharedMaxAge) {
      writeSource(options, sourceKey, upstream, upstream.sharedMaxAge, cacheTags);
    }
    if (key) {
      writeCache(options, key, result, digest, cacheTags);
    }
    return respond(request, params.href, result, 'MISS', config);
  } catch (error) {
    if (error instanceof ImageError) {
      return new Response(error.message, {
        status: error.statusCode,
        headers: error.retryAfter ? { 'Retry-After': error.retryAfter } : undefined,
      });
    }
    throw error;
  }
}
