import { bytesToBase64 } from '../../../../shared/base64.ts';
import { getImageExtension } from './content-type.ts';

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

/**
 * Seconds from an upstream `Cache-Control`: `s-maxage`, else `max-age`, else
 * `0`.
 */
export function getMaxAge(cacheControl: string | null | undefined): number {
  return explicitMaxAge(parseCacheControl(cacheControl)) ?? 0;
}

/**
 * Seconds a shared cache may keep a response, or `0` when it may not: only
 * `Cache-Control: public` with a positive `s-maxage` or `max-age` counts,
 * without `private`, `no-store`, `no-cache` or a `Set-Cookie` header.
 */
export function getSharedMaxAge(headers: Headers): number {
  const directives = parseCacheControl(headers.get('cache-control'));
  if (!directives.has('public') || hasCacheOptOut(directives) || headers.has('set-cookie')) {
    return 0;
  }
  return explicitMaxAge(directives) ?? 0;
}

const toBase64Url = (bytes: Uint8Array): string =>
  bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** SHA-256 of `bytes`, base64url without padding (Next.js `getImageEtag`). */
export async function getImageEtag(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/**
 * The upstream `ETag` header encoded as base64url (so weak validators stay
 * opaque), or the SHA-256 of the body when the upstream sent none.
 */
export async function extractEtag(
  etag: string | null | undefined,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  return etag ? toBase64Url(new TextEncoder().encode(etag)) : getImageEtag(bytes);
}

/**
 * Whether a conditional request can be answered with `304` for the opaque
 * entity tag `etag` (the `fresh` rules Next.js uses). Void sends the tag
 * quoted, so a quoted, unquoted or weak `If-None-Match` member matches;
 * `*` matches anything and `Cache-Control: no-cache` never does. The endpoint
 * sends no `Last-Modified`, so `If-Modified-Since` never makes a request fresh.
 */
export function isFreshRequest(headers: Headers, etag: string): boolean {
  const modifiedSince = headers.get('if-modified-since');
  const noneMatch = headers.get('if-none-match');
  if (!modifiedSince && !noneMatch) {
    return false;
  }
  const cacheControl = headers.get('cache-control');
  if (cacheControl && /(?:^|,)\s*?no-cache\s*?(?:,|$)/.test(cacheControl)) {
    return false;
  }
  if (noneMatch && noneMatch.trim() !== '*') {
    const matches = noneMatch.split(',').some((member) => {
      let tag = member.trim();
      if (tag.startsWith('W/')) {
        tag = tag.slice(2);
      }
      if (tag.length >= 2 && tag.startsWith('"') && tag.endsWith('"')) {
        tag = tag.slice(1, -1);
      }
      return tag === etag;
    });
    if (!matches) {
      return false;
    }
  }
  return !modifiedSince;
}

/**
 * The download name for a response: the last path segment of the source URL
 * up to its first dot, plus the served type's extension (`my.photo.png` as
 * WebP is `my.webp`). `image.bin` when the URL ends in `/`.
 */
export function getFileNameWithExtension(url: string, contentType: string): string {
  const [path = ''] = url.split('?', 1);
  const name = path.split('/').pop();
  if (!contentType || !name) {
    return 'image.bin';
  }
  const [base] = name.split('.', 1);
  return `${base}.${getImageExtension(contentType)}`;
}

const NON_LATIN1 = /[^\u0020-\u007e\u00a0-\u00ff]/g;
const QUOTED_TEXT = /^[\u0020-\u007e\u0080-\u00ff]+$/;
const HEX_ESCAPE = /%[0-9A-Fa-f]{2}/;
// oxlint-disable-next-line no-control-regex -- RFC 8187 percent-encodes control characters
const ATTRIBUTE_ESCAPES = /[\u0000-\u0020"'()*,/:;<=>?@[\\\]{}\u007f]/g;

/** `Cache-Tag` shared by every cached image entry for whole-cache purging. */
export const IMAGE_CACHE_TAG = 'void:image';
const MAX_CACHE_TAG_LENGTH = 1024;
const MAX_CACHE_TAG_HEADER_BYTES = 16_384;
const MAX_CACHE_TAGS = 1000;
/** Printable ASCII (`0x21`–`0x7E`) excluding comma (`0x2C`, the header delimiter). */
const VALID_CACHE_TAG = /^[\u0021-\u002b\u002d-\u007e]+$/;

function encodeCacheTagSource(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let encoded = '';
  for (const byte of bytes) {
    if (byte >= 0x21 && byte <= 0x7e && byte !== 0x2c) {
      encoded += String.fromCharCode(byte);
    } else {
      encoded += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return encoded;
}

/**
 * Valid Cloudflare `Cache-Tag` tokens parsed from a header value: printable
 * ASCII without spaces or commas, case-insensitively deduplicated, and at most
 * 1,024 bytes per tag (Cloudflare's purge API limit).
 */
export function parseCacheTags(header: string | null | undefined): Array<string> {
  if (!header) {
    return [];
  }
  const tags: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of header.split(',')) {
    const tag = raw.trim();
    if (!tag || tag.length > MAX_CACHE_TAG_LENGTH || !VALID_CACHE_TAG.test(tag)) {
      continue;
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

/**
 * Build the `Cache-Tag` header stored on a cached image variant or cached
 * local route source:
 * - `void:image` (all optimized images)
 * - `void:image:<path>` when `href` has a query or fragment (all query variants)
 * - `void:image:<href>` (exact source URL)
 * - any valid `Cache-Tag` tokens forwarded from a local source (`extraTags`)
 */
export function getImageCacheTags(href: string, extraTags?: string | null): string {
  const tags: Array<string> = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  const add = (tag: string): void => {
    if (!tag || tag.length > MAX_CACHE_TAG_LENGTH || tags.length >= MAX_CACHE_TAGS) {
      return;
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    const nextBytes = totalBytes + (tags.length > 0 ? 1 : 0) + tag.length;
    if (nextBytes > MAX_CACHE_TAG_HEADER_BYTES) {
      return;
    }
    seen.add(key);
    tags.push(tag);
    totalBytes = nextBytes;
  };

  add(IMAGE_CACHE_TAG);
  const queryOrHash = href.search(/[?#]/);
  if (queryOrHash > 0) {
    add(`${IMAGE_CACHE_TAG}:${encodeCacheTagSource(href.slice(0, queryOrHash))}`);
  }
  add(`${IMAGE_CACHE_TAG}:${encodeCacheTagSource(href)}`);
  for (const tag of parseCacheTags(extraTags)) {
    add(tag);
  }
  return tags.join(',');
}

/**
 * `Content-Disposition` for `fileName`, formatted like the `content-disposition`
 * package Next.js uses: a quoted `filename` with non-Latin-1 characters
 * replaced by `?`, plus an RFC 8187 `filename*` when that fallback differs,
 * the name is not plain text, or it contains `%XX` sequences.
 */
export function getContentDisposition(fileName: string, type: 'inline' | 'attachment'): string {
  const fallback = fileName.replaceAll(NON_LATIN1, '?');
  const hasFallback = fallback !== fileName;
  const quotable = QUOTED_TEXT.test(fileName);
  let header = type;
  if (quotable || hasFallback) {
    header += `; filename="${(hasFallback ? fallback : fileName).replaceAll(/([\\"])/g, String.raw`\$1`)}"`;
  }
  if (hasFallback || !quotable || HEX_ESCAPE.test(fileName)) {
    // A lone surrogate cannot be percent-encoded; its fallback still can.
    const encoded = encodeURIComponent(fileName.replaceAll(/[\ud800-\udfff]/gu, '?')).replaceAll(
      ATTRIBUTE_ESCAPES,
      (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase(),
    );
    header += `; filename*=UTF-8''${encoded}`;
  }
  return header;
}
