/** `base64url` of bytes, as JWTs encode their parts. */
export function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * Sign an HS256 bearer under `root`, as platforms before opaque tokens did. Only for tests of the
 * compatibility path and of what it refuses.
 */
export async function signLegacyJwt(
  claims: Readonly<Record<string, unknown>>,
  root: string,
  options: Readonly<{ ttlSeconds?: number; alg?: string }> = {},
): Promise<string> {
  const encode = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));
  const iat = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: options.alg ?? 'HS256', typ: 'JWT' })}.${encode({
    ...claims,
    iat,
    exp: iat + (options.ttlSeconds ?? 3600),
  })}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(root),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return `${body}.${base64Url(new Uint8Array(signature))}`;
}
