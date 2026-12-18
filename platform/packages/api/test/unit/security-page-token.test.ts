import { PlatformKey } from '@void/platform/platform-key';
import { describe, expect, it } from 'vite-plus/test';
import { mintSecurityPageToken, verifySecurityPageToken } from '../../src/security/page-token.ts';
import { base64Url } from '../helpers/legacy-jwt.ts';

const ROOT = 'security-page-root';
const PURPOSE_LABEL = 'void:security-page:v1';

async function rawRootSignature(message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(ROOT),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return base64Url(
    new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))),
  );
}

describe('security page token', () => {
  it('verifies a token it minted', async () => {
    const { token } = await mintSecurityPageToken({ userId: 'user_1', projectId: 'proj_1' }, ROOT);
    expect(await verifySecurityPageToken(token, ROOT)).toMatchObject({
      uid: 'user_1',
      pid: 'proj_1',
    });
  });

  it('refuses the same body signed with the raw root or under another purpose', async () => {
    const { token } = await mintSecurityPageToken({ userId: 'user_1', projectId: 'proj_1' }, ROOT);
    const [body] = token.split('.');
    const message = `${PURPOSE_LABEL}.${body}`;
    // The raw-root form is what every signed value used before derived keys.
    expect(
      await verifySecurityPageToken(`${body}.${await rawRootSignature(message)}`, ROOT),
    ).toBeNull();
    for (const purpose of ['github-link', 'auth-recovery', 'proxy-internal'] as const) {
      const signature = await PlatformKey.sign(ROOT, purpose, message);
      expect(await verifySecurityPageToken(`${body}.${signature}`, ROOT)).toBeNull();
    }
  });
});
