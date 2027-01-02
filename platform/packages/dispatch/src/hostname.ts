import { SITE_DOMAIN } from './constants.ts';

/** Lowercase alphanumeric with dashes, no leading or trailing dash. */
const PROJECT_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/**
 * Extract the project slug from a hostname.
 * Returns null if the hostname doesn't match the expected pattern.
 *
 * Examples:
 *   "my-app.void.app" → "my-app"
 *   "void.app" → null
 *   "foo.bar.void.app" → null (no subdomains)
 *   "example.com" → null
 */
export function extractSlug(hostname: string, baseHostname: string = SITE_DOMAIN): string | null {
  const suffix = `.${baseHostname}`;
  if (!hostname.endsWith(suffix)) {
    return null;
  }

  const slug = hostname.slice(0, -suffix.length);

  // Must be non-empty and contain no dots (no nested subdomains)
  if (!slug || slug.includes('.')) {
    return null;
  }

  if (!PROJECT_LABEL.test(slug)) {
    return null;
  }

  return slug;
}

/**
 * Extract the project slug from a name one level below a project's own hostname.
 * Returns null for any other shape, including a deeper name.
 *
 * Examples:
 *   "x.my-app.void.app" → "my-app"
 *   "my-app.void.app" → null
 *   "a.b.my-app.void.app" → null
 */
export function extractSubdomainSlug(
  hostname: string,
  baseHostname: string = SITE_DOMAIN,
): string | null {
  const name = splitName(hostname);
  return name ? extractSlug(name.parent, baseHostname) : null;
}

/**
 * The first label of a hostname and what it is below, or null when that label can't be a name.
 *
 * Example: "x.my-app.void.app" → { label: "x", parent: "my-app.void.app" }
 */
export function splitName(hostname: string): { label: string; parent: string } | null {
  const dot = hostname.indexOf('.');
  const label = hostname.slice(0, Math.max(dot, 0));
  return PROJECT_LABEL.test(label) ? { label, parent: hostname.slice(dot + 1) } : null;
}
