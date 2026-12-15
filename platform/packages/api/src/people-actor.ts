/**
 * People analytics codes (design doc 0103). Dispatch turns a verified Cloudflare Access `sub`
 * into a one-way code per project and generation, the actor. The raw `sub` never leaves
 * dispatch, and the actor only goes on usage queue messages into Postgres, never into
 * Analytics Engine or a log.
 *
 * The root is a fixed function of JWT_SECRET, made like the usage signing key but with its
 * own context, so a new usage key never changes the codes. A wiped root comes back the
 * same. Rotating JWT_SECRET starts new codes.
 */

export const PEOPLE_ROOT_KV_KEY = '__void:people-root:v1';
/** Characters in an actor: base64url of 16 bytes, no padding. */
export const PEOPLE_ACTOR_LENGTH = 22;

const ROOT_CONTEXT = 'void-platform:people-actor:v1';
const PROJECT_KEY_SALT = 'void-people-actor';
const ACTOR_BYTES = 16;
const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** A 32-byte HMAC-SHA256 key from `secret` by HKDF-SHA256 with `salt` and `info`. */
async function hkdfHmacKey(secret: string, salt: string, info: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(salt), info: encoder.encode(info) },
    base,
    // Without `length`, WebCrypto derives a 64-byte (block size) HMAC key.
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
}

async function deriveRoot(jwtSecret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(jwtSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return base64url(
    new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(ROOT_CONTEXT))),
  );
}

/** API only: the root, written to ROUTING on first use. A KV error throws. */
export async function ensurePeopleRoot(
  routing: Pick<KVNamespace, 'get' | 'put'>,
  jwtSecret: string,
): Promise<string> {
  const existing = await routing.get(PEOPLE_ROOT_KV_KEY);
  if (existing) {
    return existing;
  }
  const root = await deriveRoot(jwtSecret);
  await routing.put(PEOPLE_ROOT_KV_KEY, root);
  return root;
}

/** Dispatch: the root, or `null` before the API has written it. */
export async function readPeopleRoot(routing: Pick<KVNamespace, 'get'>): Promise<string | null> {
  return routing.get(PEOPLE_ROOT_KV_KEY, { cacheTtl: 60 });
}

/**
 * The HMAC key for one project and generation. The generation is a whole number at the end
 * of `info`, so no other project and generation give the same `info`.
 */
export function peopleProjectKey(
  root: string,
  projectId: string,
  generation: number,
): Promise<CryptoKey> {
  if (root.length === 0 || projectId.length === 0) {
    throw new Error('people key needs a root and a project id');
  }
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new RangeError(`invalid people generation: ${generation}`);
  }
  return hkdfHmacKey(root, PROJECT_KEY_SALT, `v1:${projectId}:${generation}`);
}

/** The actor for an Access `sub` under a project key: 22 base64url characters. */
export async function peopleActor(projectKey: CryptoKey, sub: string): Promise<string> {
  if (sub.length === 0) {
    // Service tokens carry an empty `sub`; they are not people.
    throw new Error('people actor needs a non-empty sub');
  }
  const mac = await crypto.subtle.sign('HMAC', projectKey, encoder.encode(`access:${sub}`));
  return base64url(new Uint8Array(mac, 0, ACTOR_BYTES));
}

/** Whether `value` has the shape `peopleActor` gives. No I/O. */
export function isPeopleActor(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== PEOPLE_ACTOR_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const ok =
      (code >= 48 && code <= 57) || // 0-9
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      code === 45 || // -
      code === 95; // _
    if (!ok) {
      return false;
    }
  }
  // 16 bytes use only the top 2 bits of the last character, so it is one of A, Q, g, w.
  const last = value[PEOPLE_ACTOR_LENGTH - 1];
  return last === 'A' || last === 'Q' || last === 'g' || last === 'w';
}
