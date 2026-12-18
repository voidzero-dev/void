import { describe, expect, it } from 'vite-plus/test';
import {
  PlatformKey,
  ProxyKeyring,
  signWithProxyKey,
  verifyWithProxyKey,
} from '../../src/platform-key.ts';

const ROOT = 'test-root-key-with-at-least-32-bytes!!';

function base64Url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

async function legacyHkdfSign(salt: string, info: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', encoder.encode(ROOT), 'HKDF', false, [
    'deriveKey',
  ]);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(salt), info: encoder.encode(info) },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
  return base64Url(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

async function rawRootSign(message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(ROOT),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return base64Url(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

describe('PlatformKey', () => {
  it('keeps the inputs of keys that shipped before it', async () => {
    // Tenant Workers hold proxy tokens signed under these keys.
    for (const [purpose, salt, info] of [
      ['proxy-token', 'void-proxy-token', 'proxy-token'],
      ['proxy-internal', 'void-proxy-internal', 'proxy-internal'],
      ['ai-usage', 'void-ai-usage', 'ai-usage'],
      ['security-scan', 'void-security-scan', 'security-scan'],
    ] as const) {
      expect(await PlatformKey.sign(ROOT, purpose, 'message')).toBe(
        await legacyHkdfSign(salt, info, 'message'),
      );
    }
  });

  it('never verifies a value signed for another purpose or with the root key', async () => {
    const message = 'void:security-page:v1.eyJ2IjoxfQ';
    const signature = await PlatformKey.sign(ROOT, 'security-page', message);
    expect(await PlatformKey.verify(ROOT, 'security-page', message, signature)).toBe(true);
    for (const purpose of ['github-link', 'github-join', 'auth-recovery', 'proxy-token'] as const) {
      expect(await PlatformKey.verify(ROOT, purpose, message, signature)).toBe(false);
    }
    expect(signature).not.toBe(await rawRootSign(message));
    expect(
      await PlatformKey.verify(ROOT, 'security-page', message, await rawRootSign(message)),
    ).toBe(false);
  });

  it('rejects malformed signatures without throwing', async () => {
    for (const signature of ['', 'abc.*', '%%%', 'A'.repeat(44)]) {
      expect(await PlatformKey.verify(ROOT, 'security-page', 'message', signature)).toBe(false);
    }
  });
});

describe('ProxyKeyring', () => {
  it('gives the proxy the same keys as the root without the root', async () => {
    const serialized = await ProxyKeyring.serialize(ROOT);
    expect(serialized).not.toContain(ROOT);
    expect(serialized).toMatch(/^v1(\.[A-Za-z0-9_-]{43}){3}$/);
    const proxy = ProxyKeyring.parse(serialized);
    const api = ProxyKeyring.fromRoot(ROOT);
    for (const purpose of ['proxy-token', 'proxy-internal', 'ai-usage'] as const) {
      const signature = await signWithProxyKey(proxy, purpose, 'message');
      expect(signature).toBe(await PlatformKey.sign(ROOT, purpose, 'message'));
      expect(await verifyWithProxyKey(api, purpose, 'message', signature)).toBe(true);
    }
  });

  it('refuses a missing or malformed proxy key', () => {
    for (const value of ['', ROOT, 'v1.abc', 'v2.' + 'A'.repeat(43)]) {
      expect(() => ProxyKeyring.parse(value)).toThrow('PLATFORM_PROXY_KEY');
    }
  });
});
