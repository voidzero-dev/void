import { ProxyKeyring } from '@void/platform/platform-key';
import type { Env } from './types.ts';

// Worker secrets stay constant within an isolate.
let parsed: Readonly<{ serialized: string; keyring: ProxyKeyring }> | undefined;

export function proxyKeyring(env: Pick<Env, 'PLATFORM_PROXY_KEY' | 'JWT_SECRET'>): ProxyKeyring {
  const serialized = env.PLATFORM_PROXY_KEY;
  // Only an absent binding permits the upgrade fallback. Never mask an invalid keyring.
  if (serialized === undefined) {
    if (!env.JWT_SECRET) {
      throw new Error('PLATFORM_PROXY_KEY is missing.');
    }
    return ProxyKeyring.fromRoot(env.JWT_SECRET);
  }
  if (parsed?.serialized !== serialized) {
    parsed = { serialized, keyring: ProxyKeyring.parse(serialized) };
  }
  return parsed.keyring;
}
