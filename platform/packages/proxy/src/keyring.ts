import { ProxyKeyring } from '@void/platform/platform-key';
import type { Env } from './types.ts';

// Parsing imports three HMAC keys; the secret never changes within an isolate.
let parsed: Readonly<{ serialized: string; keyring: ProxyKeyring }> | undefined;

/** The keyring from `PLATFORM_PROXY_KEY`. Throws when the secret is missing or malformed. */
export function proxyKeyring(env: Pick<Env, 'PLATFORM_PROXY_KEY'>): ProxyKeyring {
  if (parsed?.serialized !== env.PLATFORM_PROXY_KEY) {
    parsed = {
      serialized: env.PLATFORM_PROXY_KEY,
      keyring: ProxyKeyring.parse(env.PLATFORM_PROXY_KEY),
    };
  }
  return parsed.keyring;
}
