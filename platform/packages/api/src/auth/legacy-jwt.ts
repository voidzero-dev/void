/**
 * Signed bearers issued before opaque tokens, accepted until they expire.
 *
 * Remove this file on or after 2027-03-17: session bearers lasted at most 30 days and CI credentials
 * at most 90 days from the release that stopped minting them (2026-12-17). Nothing mints these any
 * more. A bearer passes only if its signature, audience and expiry hold and its database row is still
 * live; `authenticateBearer` does the row checks, exactly as for opaque bearers.
 */
import { PlatformKey } from '@void/platform/platform-key';

/** What an old bearer names: a session row, or a CI credential row. */
export type LegacyBearerClaim =
  | Readonly<{
      kind: 'session';
      sub: string;
      aud: 'api' | 'admin';
      sid: string;
      adminSessionGeneration: string | null;
    }>
  | Readonly<{ kind: 'credential'; sub: string; project: string; credential: string }>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const verifyKeys = new Map<string, Promise<CryptoKey>>();

function base64UrlBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function rootVerifyKey(root: string): Promise<CryptoKey> {
  let key = verifyKeys.get(root);
  if (!key) {
    key = crypto.subtle.importKey(
      'raw',
      encoder.encode(root),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    verifyKeys.set(root, key);
  }
  return key;
}

function stringClaim(payload: Record<string, unknown>, name: string): string | null {
  const value = payload[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The row an unexpired HS256 bearer names, or `null`. Requires `exp`, unlike the verifier it
 * replaces, and only the shapes that have a revocable row: a session with `sid`, or a CI
 * credential with `credential`. Sign-ins without a session id are refused.
 */
export async function readLegacyBearer(
  token: string,
  root: string,
): Promise<LegacyBearerClaim | null> {
  const parts = token.split('.');
  if (parts.length !== 3 || !root) {
    return null;
  }
  const [header, body, signature] = parts as [string, string, string];
  const headerBytes = base64UrlBytes(header);
  const bodyBytes = base64UrlBytes(body);
  const signatureBytes = base64UrlBytes(signature);
  if (!headerBytes || !bodyBytes || signatureBytes?.byteLength !== 32) {
    return null;
  }
  if (
    !(await crypto.subtle.verify(
      'HMAC',
      await rootVerifyKey(root),
      signatureBytes,
      encoder.encode(`${header}.${body}`),
    ))
  ) {
    return null;
  }
  let parsedHeader: unknown;
  let payload: unknown;
  try {
    parsedHeader = JSON.parse(decoder.decode(headerBytes));
    payload = JSON.parse(decoder.decode(bodyBytes));
  } catch {
    return null;
  }
  if (
    typeof parsedHeader !== 'object' ||
    parsedHeader === null ||
    (parsedHeader as Record<string, unknown>).alg !== 'HS256' ||
    typeof payload !== 'object' ||
    payload === null
  ) {
    return null;
  }
  const claims = payload as Record<string, unknown>;
  const sub = stringClaim(claims, 'sub');
  if (!sub || typeof claims.exp !== 'number' || claims.exp <= Date.now() / 1000) {
    return null;
  }
  const sid = stringClaim(claims, 'sid');
  if ((claims.aud === 'api' || claims.aud === 'admin') && sid) {
    return {
      kind: 'session',
      sub,
      aud: claims.aud,
      sid,
      adminSessionGeneration: stringClaim(claims, 'adminSessionGeneration'),
    };
  }
  const project = stringClaim(claims, 'project');
  const credential = stringClaim(claims, 'credential');
  // `project-secrets` is the audience of scoped CI credentials on platforms that had them.
  if ((claims.aud === 'deploy' || claims.aud === 'project-secrets') && project && credential) {
    return { kind: 'credential', sub, project, credential };
  }
  return null;
}

/**
 * Check a signature that the installer CLI makes over `message`. CLIs from before derived keys sign
 * with the raw root, so both are accepted for one release while installer and runtime versions can
 * differ; remove the raw branch with the rest of this file.
 */
export async function verifyInstallerSignature(
  root: string,
  purpose: 'auth-recovery' | 'protection-authority',
  message: string,
  signature: string,
): Promise<boolean> {
  if (!root) {
    return false;
  }
  if (await PlatformKey.verify(root, purpose, message, signature)) {
    return true;
  }
  const bytes = base64UrlBytes(signature);
  if (bytes?.byteLength !== 32) {
    return false;
  }
  return crypto.subtle.verify('HMAC', await rootVerifyKey(root), bytes, encoder.encode(message));
}
