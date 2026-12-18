/**
 * Signing keys derived from an installation's root key, the `JWT_SECRET` Worker secret.
 *
 * Nothing signs with the root key itself. Each kind of signed value has its own purpose, and its
 * key is HKDF-SHA256 over the root with that purpose's salt and info, so a value signed for one
 * purpose never verifies as another. Bearer credentials are not signed at all: they are random
 * tokens stored hashed in the platform database.
 */
export type PlatformKeyPurpose =
  | 'proxy-token'
  | 'proxy-internal'
  | 'ai-usage'
  | 'security-scan'
  | 'security-page'
  | 'github-install'
  | 'github-link'
  | 'github-join'
  | 'github-connect'
  | 'auth-recovery'
  | 'protection-authority'
  | 'usage-events';

/**
 * The purposes the proxy Worker signs or verifies. It receives these keys, serialized as its
 * `PLATFORM_PROXY_KEY` secret, and never the root key.
 */
export type ProxyKeyPurpose = 'proxy-token' | 'proxy-internal' | 'ai-usage';

const PROXY_KEY_PURPOSES: ReadonlyArray<ProxyKeyPurpose> = [
  'proxy-token',
  'proxy-internal',
  'ai-usage',
];

const HKDF_INPUTS: Readonly<Record<PlatformKeyPurpose, readonly [salt: string, info: string]>> = {
  // These four shipped with their own inputs before the others moved off the root key. Tenant
  // Workers hold tokens signed under `proxy-token`, so their inputs never change.
  'proxy-token': ['void-proxy-token', 'proxy-token'],
  'proxy-internal': ['void-proxy-internal', 'proxy-internal'],
  'ai-usage': ['void-ai-usage', 'ai-usage'],
  'security-scan': ['void-security-scan', 'security-scan'],
  'security-page': ['void-platform-key', 'security-page'],
  'github-install': ['void-platform-key', 'github-install'],
  'github-link': ['void-platform-key', 'github-link'],
  'github-join': ['void-platform-key', 'github-join'],
  'github-connect': ['void-platform-key', 'github-connect'],
  'auth-recovery': ['void-platform-key', 'auth-recovery'],
  'protection-authority': ['void-platform-key', 'protection-authority'],
  'usage-events': ['void-platform-key', 'usage-events'],
};

const encoder = new TextEncoder();
const PROXY_KEY_VERSION = 'v1';

/** Unpadded base64url, the encoding of every platform key, signature and bearer. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** Decode unpadded base64url, or `null` when `value` is not base64url. */
export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    return null;
  }
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function deriveBytes(
  root: string,
  purpose: PlatformKeyPurpose,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!root) {
    throw new Error('The platform root key is not configured.');
  }
  const [salt, info] = HKDF_INPUTS[purpose];
  const base = await crypto.subtle.importKey('raw', encoder.encode(root), 'HKDF', false, [
    'deriveBits',
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(salt), info: encoder.encode(info) },
      base,
      256,
    ),
  );
}

function importHmacKey(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

// importKey and deriveBits are slow and the root never changes within an isolate.
const rootKeys = new Map<string, Promise<CryptoKey>>();

function rootHmacKey(root: string, purpose: PlatformKeyPurpose): Promise<CryptoKey> {
  const cacheKey = `${purpose}\n${root}`;
  let key = rootKeys.get(cacheKey);
  if (!key) {
    key = deriveBytes(root, purpose).then(importHmacKey);
    rootKeys.set(cacheKey, key);
    key.catch(() => rootKeys.delete(cacheKey));
  }
  return key;
}

async function signWith(key: Promise<CryptoKey>, message: string): Promise<string> {
  return toBase64Url(
    new Uint8Array(await crypto.subtle.sign('HMAC', await key, encoder.encode(message))),
  );
}

async function verifyWith(
  key: Promise<CryptoKey>,
  message: string,
  signature: string,
): Promise<boolean> {
  const bytes = fromBase64Url(signature);
  if (!bytes || bytes.byteLength !== 32) {
    return false;
  }
  return crypto.subtle.verify('HMAC', await key, bytes, encoder.encode(message));
}

export const PlatformKey = {
  /** The 32-byte key for `purpose`. */
  derive(root: string, purpose: PlatformKeyPurpose): Promise<Uint8Array<ArrayBuffer>> {
    return deriveBytes(root, purpose);
  },
  /** An HMAC-SHA256 key for `purpose`, cached per isolate. */
  hmacKey(root: string, purpose: PlatformKeyPurpose): Promise<CryptoKey> {
    return rootHmacKey(root, purpose);
  },
  /** `base64url(HMAC-SHA256(key(purpose), message))`. */
  sign(root: string, purpose: PlatformKeyPurpose, message: string): Promise<string> {
    return signWith(rootHmacKey(root, purpose), message);
  },
  /** Constant-time check of a `sign` result. A malformed signature is `false`, never a throw. */
  verify(
    root: string,
    purpose: PlatformKeyPurpose,
    message: string,
    signature: string,
  ): Promise<boolean> {
    return verifyWith(rootHmacKey(root, purpose), message, signature);
  },
} as const;

/** HMAC keys for the purposes the proxy uses, from the root key or from `PLATFORM_PROXY_KEY`. */
export type ProxyKeyring = Readonly<{ hmacKey(purpose: ProxyKeyPurpose): Promise<CryptoKey> }>;

export const ProxyKeyring = {
  /** The API's view: every proxy key derived from the root key. */
  fromRoot(root: string): ProxyKeyring {
    return { hmacKey: (purpose) => rootHmacKey(root, purpose) };
  },
  /** The `PLATFORM_PROXY_KEY` value for an installation's proxy Worker. */
  async serialize(root: string): Promise<string> {
    const keys = await Promise.all(
      PROXY_KEY_PURPOSES.map(async (purpose) => toBase64Url(await deriveBytes(root, purpose))),
    );
    return [PROXY_KEY_VERSION, ...keys].join('.');
  },
  /** The proxy's view. Throws when `PLATFORM_PROXY_KEY` is missing or malformed. */
  parse(serialized: string): ProxyKeyring {
    const [version, ...encoded] = serialized.split('.');
    if (version !== PROXY_KEY_VERSION || encoded.length !== PROXY_KEY_PURPOSES.length) {
      throw new Error('PLATFORM_PROXY_KEY is missing or malformed.');
    }
    const keys = new Map<ProxyKeyPurpose, Promise<CryptoKey>>();
    for (const [index, purpose] of PROXY_KEY_PURPOSES.entries()) {
      const bytes = fromBase64Url(encoded[index] ?? '');
      if (bytes?.byteLength !== 32) {
        throw new Error('PLATFORM_PROXY_KEY is missing or malformed.');
      }
      keys.set(purpose, importHmacKey(bytes));
    }
    return {
      hmacKey(purpose) {
        const key = keys.get(purpose);
        if (!key) {
          throw new Error(`PLATFORM_PROXY_KEY has no ${purpose} key.`);
        }
        return key;
      },
    };
  },
} as const;

/** Sign with a keyring key; the proxy and API share this for proxy-internal values and tags. */
export function signWithProxyKey(
  keyring: ProxyKeyring,
  purpose: ProxyKeyPurpose,
  message: string,
): Promise<string> {
  return signWith(keyring.hmacKey(purpose), message);
}

export function verifyWithProxyKey(
  keyring: ProxyKeyring,
  purpose: ProxyKeyPurpose,
  message: string,
  signature: string,
): Promise<boolean> {
  return verifyWith(keyring.hmacKey(purpose), message, signature);
}
