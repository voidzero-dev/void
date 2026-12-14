import { isApiPath } from './request-type.ts';

/**
 * What a request asked for, stored in double7 of the `void_requests` row.
 * 0 is never written: it is what rows from before row v2 read.
 */
export const CONTENT_CLASS = {
  page: 1,
  markdown: 2,
  llms: 3,
  /** robots.txt, sitemaps and feeds. */
  robots: 4,
  api: 5,
  data: 6,
  asset: 7,
  other: 8,
} as const;

export type ContentClass = (typeof CONTENT_CLASS)[keyof typeof CONTENT_CLASS];

const PAGE_EXTENSIONS = new Set(['html', 'htm', 'xhtml']);
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdx']);
const FEED_EXTENSIONS = new Set(['rss', 'atom']);
const FEED_NAMES = new Set(['feed.xml', 'rss.xml', 'atom.xml', 'feed.json']);
const SITEMAP_EXTENSIONS = new Set(['xml', 'gz', 'txt']);
const DATA_EXTENSIONS = new Set([
  'json',
  'jsonl',
  'ndjson',
  'geojson',
  'xml',
  'csv',
  'tsv',
  'txt',
  'yaml',
  'yml',
  'toml',
]);
const ASSET_EXTENSIONS = new Set([
  'js',
  'mjs',
  'cjs',
  'css',
  'map',
  'wasm',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'ico',
  'bmp',
  'tif',
  'tiff',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'mp3',
  'mp4',
  'm4a',
  'wav',
  'ogg',
  'flac',
  'webm',
  'mov',
  'pdf',
  'zip',
  'webmanifest',
]);

const PAGE_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const MARKDOWN_TYPES = new Set(['text/markdown', 'text/x-markdown']);
const FEED_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
]);
const DATA_TYPES = new Set([
  'application/json',
  'application/xml',
  'text/xml',
  'text/csv',
  'text/plain',
  'application/x-ndjson',
  'application/yaml',
]);
const ASSET_TYPES = new Set([
  'text/css',
  'text/javascript',
  'application/javascript',
  'application/wasm',
  'application/pdf',
  'application/zip',
  'application/octet-stream',
  'application/manifest+json',
]);
const ASSET_TYPE_PREFIXES = ['image/', 'font/', 'audio/', 'video/'];

/**
 * Class a request by the path the visitor asked for, then by the response
 * `Content-Type` when the last path segment has no extension this table knows.
 *
 * Plain string checks: the last segment and its extension are cut with
 * `lastIndexOf`, and the media type is the part before `;`.
 */
export function contentClass(pathname: string, contentType: string | null): ContentClass {
  if (isApiPath(pathname)) {
    return CONTENT_CLASS.api;
  }
  const name = pathname.slice(pathname.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot + 1) : '';
  if (extension !== '') {
    const byName = classByName(name, extension);
    if (byName !== null) {
      return byName;
    }
  }
  return classByType(contentType);
}

function classByName(name: string, extension: string): ContentClass | null {
  if (extension === 'txt' && name.startsWith('llms')) {
    return CONTENT_CLASS.llms;
  }
  if (
    name === 'robots.txt' ||
    FEED_NAMES.has(name) ||
    FEED_EXTENSIONS.has(extension) ||
    (name.startsWith('sitemap') && SITEMAP_EXTENSIONS.has(extension))
  ) {
    return CONTENT_CLASS.robots;
  }
  if (MARKDOWN_EXTENSIONS.has(extension)) {
    return CONTENT_CLASS.markdown;
  }
  if (PAGE_EXTENSIONS.has(extension)) {
    return CONTENT_CLASS.page;
  }
  if (DATA_EXTENSIONS.has(extension)) {
    return CONTENT_CLASS.data;
  }
  if (ASSET_EXTENSIONS.has(extension)) {
    return CONTENT_CLASS.asset;
  }
  // `/docs/v1.2` or `/wp-login.php`: let the response decide.
  return null;
}

function classByType(contentType: string | null): ContentClass {
  const type = (contentType ?? '').split(';', 1)[0].trim().toLowerCase();
  if (type === '') {
    return CONTENT_CLASS.other;
  }
  if (PAGE_TYPES.has(type)) {
    return CONTENT_CLASS.page;
  }
  if (MARKDOWN_TYPES.has(type)) {
    return CONTENT_CLASS.markdown;
  }
  if (FEED_TYPES.has(type)) {
    return CONTENT_CLASS.robots;
  }
  if (ASSET_TYPES.has(type) || ASSET_TYPE_PREFIXES.some((prefix) => type.startsWith(prefix))) {
    return CONTENT_CLASS.asset;
  }
  if (DATA_TYPES.has(type) || type.endsWith('+json') || type.endsWith('+xml')) {
    return CONTENT_CLASS.data;
  }
  return CONTENT_CLASS.other;
}
