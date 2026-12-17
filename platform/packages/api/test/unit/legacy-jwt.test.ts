import { PlatformKey } from '@void/platform/platform-key';
import { describe, expect, it } from 'vite-plus/test';
import { readLegacyBearer, verifyInstallerSignature } from '../../src/auth/legacy-jwt.ts';
import { base64Url, signLegacyJwt } from '../helpers/legacy-jwt.ts';

const ROOT = 'legacy-root-key';

describe('readLegacyBearer', () => {
  it('reads a session bearer that names its session', async () => {
    const token = await signLegacyJwt({ sub: 'user_1', aud: 'api', sid: 'session_1' }, ROOT);
    expect(await readLegacyBearer(token, ROOT)).toEqual({
      kind: 'session',
      sub: 'user_1',
      aud: 'api',
      sid: 'session_1',
      adminSessionGeneration: null,
    });
  });

  it('reads a CI credential bearer, including the secrets audience', async () => {
    for (const aud of ['deploy', 'project-secrets']) {
      const token = await signLegacyJwt(
        { sub: 'user_1', aud, project: 'proj_1', credential: 'cred_1' },
        ROOT,
      );
      expect(await readLegacyBearer(token, ROOT)).toEqual({
        kind: 'credential',
        sub: 'user_1',
        project: 'proj_1',
        credential: 'cred_1',
      });
    }
  });

  it('refuses sign-ins without a session id', async () => {
    for (const aud of ['api', 'admin']) {
      const token = await signLegacyJwt({ sub: 'user_1', aud }, ROOT);
      expect(await readLegacyBearer(token, ROOT)).toBeNull();
    }
  });

  it('refuses audiences without a revocable row', async () => {
    for (const claims of [
      { sub: 'user_1', aud: 'deploy', project: 'proj_1', build: 'build_1' },
      { sub: 'user_1', aud: 'prerender', project: 'proj_1' },
      { sub: 'user_1', aud: 'operator', jti: 'op_1' },
      { sub: 'user_1', aud: 'oauth-deploy', project: 'proj_1' },
    ]) {
      expect(await readLegacyBearer(await signLegacyJwt(claims, ROOT), ROOT)).toBeNull();
    }
  });

  it('refuses expired, foreign-keyed and non-HS256 bearers', async () => {
    const claims = { sub: 'user_1', aud: 'api', sid: 'session_1' };
    expect(
      await readLegacyBearer(await signLegacyJwt(claims, ROOT, { ttlSeconds: -1 }), ROOT),
    ).toBeNull();
    expect(await readLegacyBearer(await signLegacyJwt(claims, 'other-root'), ROOT)).toBeNull();
    expect(
      await readLegacyBearer(await signLegacyJwt(claims, ROOT, { alg: 'none' }), ROOT),
    ).toBeNull();
    expect(await readLegacyBearer('void_s_not-a-jwt', ROOT)).toBeNull();
  });
});

describe('verifyInstallerSignature', () => {
  it('accepts the derived key and, for one release, the raw root', async () => {
    const derived = await PlatformKey.sign(ROOT, 'auth-recovery', 'message');
    expect(await verifyInstallerSignature(ROOT, 'auth-recovery', 'message', derived)).toBe(true);
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(ROOT),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const raw = base64Url(
      new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('message'))),
    );
    expect(await verifyInstallerSignature(ROOT, 'auth-recovery', 'message', raw)).toBe(true);
  });

  it('refuses a signature made for another purpose', async () => {
    const protection = await PlatformKey.sign(ROOT, 'protection-authority', 'message');
    expect(await verifyInstallerSignature(ROOT, 'auth-recovery', 'message', protection)).toBe(
      false,
    );
  });
});
