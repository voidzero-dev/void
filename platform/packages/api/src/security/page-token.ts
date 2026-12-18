/**
 * The signed link to the project security page (spec §13.2, §13.5): 15 minutes, one
 * user, one project, `base64url(JSON) . HMAC(purpose . body)` under the root's
 * `security-page` key, so no value signed for another purpose verifies here.
 */
import { isRecord } from '@void/deploy-core';
import { PlatformKey } from '@void/platform/platform-key';

const SECURITY_PAGE_TOKEN_TTL_SECONDS = 15 * 60;

const PURPOSE = 'void:security-page:v1';

/** `uid`: the user the link was minted for; `pid`: the project it opens. */
export type SecurityPageTokenPayload = Readonly<{
  v: 1;
  uid: string;
  pid: string;
  iat: number;
  exp: number;
}>;

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): string | null {
  try {
    const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

export async function mintSecurityPageToken(
  input: Readonly<{ userId: string; projectId: string }>,
  secret: string,
  now = Date.now(),
): Promise<Readonly<{ token: string; expiresAt: string }>> {
  if (!secret) {
    throw new Error('The signing secret is not configured.');
  }
  const iat = Math.floor(now / 1000);
  const payload: SecurityPageTokenPayload = {
    v: 1,
    uid: input.userId,
    pid: input.projectId,
    iat,
    exp: iat + SECURITY_PAGE_TOKEN_TTL_SECONDS,
  };
  const body = toBase64Url(JSON.stringify(payload));
  const signature = await PlatformKey.sign(secret, 'security-page', `${PURPOSE}.${body}`);
  return { token: `${body}.${signature}`, expiresAt: new Date(payload.exp * 1000).toISOString() };
}

/** The payload of a valid, unexpired token; `null` for anything else (never throws). */
export async function verifySecurityPageToken(
  token: string,
  secret: string,
  now = Date.now(),
): Promise<SecurityPageTokenPayload | null> {
  if (!secret || typeof token !== 'string') {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  const [body, signature] = parts as [string, string];
  if (!(await PlatformKey.verify(secret, 'security-page', `${PURPOSE}.${body}`, signature))) {
    return null;
  }
  const json = fromBase64Url(body);
  if (json === null) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(payload)) {
    return null;
  }
  const record = payload;
  const seconds = Math.floor(now / 1000);
  if (
    record.v !== 1 ||
    typeof record.uid !== 'string' ||
    typeof record.pid !== 'string' ||
    typeof record.iat !== 'number' ||
    typeof record.exp !== 'number' ||
    record.exp <= seconds ||
    record.iat > seconds + 60
  ) {
    return null;
  }
  return record as SecurityPageTokenPayload;
}
