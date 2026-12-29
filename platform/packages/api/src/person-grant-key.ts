import { PlatformKey } from '@void/platform/platform-key';
import { encodeBase64Url } from './base64url.ts';

/**
 * The key dispatch signs and checks person grants with (record 0105). Like the usage signing key,
 * only this purpose-separated derivative of `JWT_SECRET` is stored in ROUTING, so dispatch never
 * holds the root key. Tenant Workers have no ROUTING binding. A new key takes a new name (`v2`),
 * which only breaks grants issued in the minute before the switch.
 */
export const PERSON_GRANT_KEY_KV_KEY = '__void:person-grant-key:v1';

/** Stores the grant key on first use and returns it. */
export async function ensurePersonGrantKey(routing: KVNamespace, root: string): Promise<string> {
  const existing = await routing.get(PERSON_GRANT_KEY_KV_KEY);
  if (existing) {
    return existing;
  }
  const derived = encodeBase64Url((await PlatformKey.derive(root, 'person-grant')).buffer);
  await routing.put(PERSON_GRANT_KEY_KV_KEY, derived);
  return derived;
}

export async function readPersonGrantKey(routing: KVNamespace): Promise<string | null> {
  return routing.get(PERSON_GRANT_KEY_KV_KEY, { cacheTtl: 60 });
}
