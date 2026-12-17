import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { ensureSecurityScannerImage } from '../../src/provisioning/security-scanner-images.ts';
import type { SecurityScannerImagePin } from '../../src/security/scanner-images.ts';

const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const config = '{"os":"linux","architecture":"amd64"}';
const layer = 'layer-bytes';
const manifest = JSON.stringify({
  schemaVersion: 2,
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: { digest: sha(config), size: config.length },
  layers: [{ digest: sha(layer), size: layer.length }],
});
const pin: SecurityScannerImagePin = {
  engine: 'agent_sdk',
  repository: 'ghcr.io/void/scanner',
  digest: sha(manifest),
};
const ref = `registry.cloudflare.com/acct/scanner@${sha(manifest)}`;
const envelope = (result: unknown) => Response.json({ success: true, errors: [], result });

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubCloudflareAndRegistries(registryHas: Set<string>) {
  const calls: Array<string> = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url.endsWith('/containers/registries/registry.cloudflare.com/credentials')) {
      return envelope({ username: 'u', password: 'p' });
    }
    if (url.endsWith('/containers/image-preparations')) {
      return envelope({ image: ref, status: 'ready' });
    }
    if (url.startsWith('https://ghcr.io/token')) {
      return Response.json({ token: 'pull' });
    }
    if (url.startsWith('https://ghcr.io/v2/void/scanner/manifests/')) {
      return new Response(manifest);
    }
    if (url.startsWith('https://ghcr.io/v2/void/scanner/blobs/')) {
      return new Response(url.endsWith(sha(config)) ? config : layer);
    }
    const target = url.slice(url.lastIndexOf('/') + 1);
    if (method === 'HEAD') {
      return new Response(null, { status: registryHas.has(target) ? 200 : 404 });
    }
    if (method === 'POST') {
      return new Response(null, {
        status: 202,
        headers: { Location: '/v2/acct/scanner/blobs/uploads/u1' },
      });
    }
    if (url.includes('/manifests/')) {
      return new Response(null, {
        status: 201,
        headers: { 'docker-content-digest': sha(manifest) },
      });
    }
    await new Response(init?.body).arrayBuffer();
    return new Response(null, { status: 201 });
  });
  return calls;
}

describe('ensureSecurityScannerImage', () => {
  const target = { accountId: 'acct', apiToken: 'token' };
  const deadline = () => ({ deadline: Date.now() + 60_000 });

  it('copies the missing blobs and manifest from ghcr.io, then prepares the image', async () => {
    const calls = stubCloudflareAndRegistries(new Set([sha(config)]));
    expect(await ensureSecurityScannerImage(target, pin, 'scanner', deadline())).toEqual({
      ok: true,
      ref,
      copied: true,
    });
    const registry = calls.filter((call) => call.includes('registry.cloudflare.com/v2/'));
    expect(registry).toEqual([
      `HEAD https://registry.cloudflare.com/v2/acct/scanner/manifests/${sha(manifest)}`,
      `HEAD https://registry.cloudflare.com/v2/acct/scanner/blobs/${sha(config)}`,
      `HEAD https://registry.cloudflare.com/v2/acct/scanner/blobs/${sha(layer)}`,
      'POST https://registry.cloudflare.com/v2/acct/scanner/blobs/uploads/',
      `PUT https://registry.cloudflare.com/v2/acct/scanner/blobs/uploads/u1?digest=${encodeURIComponent(sha(layer))}`,
      `PUT https://registry.cloudflare.com/v2/acct/scanner/manifests/${sha(manifest).replace(':', '-')}`,
    ]);
  });

  it('skips the copy when the account registry already holds the manifest', async () => {
    const calls = stubCloudflareAndRegistries(new Set([sha(manifest)]));
    expect(await ensureSecurityScannerImage(target, pin, 'scanner', deadline())).toEqual({
      ok: true,
      ref,
      copied: false,
    });
    expect(calls.some((call) => call.includes('ghcr.io'))).toBe(false);
  });

  it('reports the credentials step when the token cannot get registry credentials', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { success: false, errors: [{ code: 10_000, message: 'denied' }] },
        { status: 403 },
      ),
    );
    expect(await ensureSecurityScannerImage(target, pin, 'scanner', deadline())).toMatchObject({
      ok: false,
      step: 'credentials',
      detail: expect.stringContaining('HTTP 403'),
    });
  });
});
