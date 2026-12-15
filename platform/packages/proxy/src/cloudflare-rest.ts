export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';

/** With the `u` flag, matches a surrogate only when it is not part of a pair. */
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

/** Error for a key {@link restObjectUrl} refuses. */
export const INVALID_REST_KEY =
  'key must be well-formed Unicode and not empty, "." or ".." when the project has no deployed Worker';

/**
 * The REST fallback URL of one KV value or R2 object, or null when the key
 * can't be a single path segment. `encodeURIComponent` keeps dots, so an
 * empty, `.` or `..` key would resolve to the namespace or bucket itself,
 * which the installation token can read, overwrite or delete. A key with an
 * unpaired surrogate can't be encoded at all. Every other key encodes to one
 * segment. The Worker binding path takes keys as data and never builds this URL.
 */
export function restObjectUrl(
  accountId: string,
  store: 'kv' | 'r2',
  resourceId: string,
  key: string,
): string | null {
  if (key === '' || key === '.' || key === '..' || UNPAIRED_SURROGATE.test(key)) {
    return null;
  }
  const objects =
    store === 'kv'
      ? `storage/kv/namespaces/${resourceId}/values`
      : `r2/buckets/${resourceId}/objects`;
  return `${CLOUDFLARE_API}/accounts/${accountId}/${objects}/${encodeURIComponent(key)}`;
}
