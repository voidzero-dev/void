import { ProxyKeyring } from '@void/platform/platform-key';
import { deriveProxyInternalAuth } from '@voidcloud/api/proxy-token';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { resolveResource, clearResolveCache } from '../../src/resolve.ts';

const ROOT = 'test-secret-key';
const PLATFORM_PROXY_KEY = await ProxyKeyring.serialize(ROOT);

function createMockApi(resources: Record<string, string>) {
  return {
    fetch: vi.fn(async (url: string, init?: RequestInit) => {
      const projectId = new URL(url).pathname.split('/').pop()!;
      const body = JSON.parse(init?.body as string);
      const key = `${projectId}:${body.type}:${body.binding}`;
      const cfId = resources[key];
      if (cfId) {
        return Response.json({ cf_id: cfId });
      }
      return Response.json({ error: `unknown binding "${body.binding}"` }, { status: 404 });
    }),
  } as unknown as Fetcher;
}

describe('resolveResource', () => {
  beforeEach(() => {
    clearResolveCache();
  });

  it('returns cf_id for a known resource', async () => {
    const api = createMockApi({ 'proj_000000000001:d1:DB': 'd1-uuid-123' });
    const result = await resolveResource(
      { API: api, PLATFORM_PROXY_KEY },
      'proj_000000000001',
      'd1',
      'DB',
    );
    expect(result).toBe('d1-uuid-123');
  });

  it('throws for an unknown resource', async () => {
    const api = createMockApi({});
    await expect(
      resolveResource({ API: api, PLATFORM_PROXY_KEY }, 'proj_000000000001', 'kv', 'MISSING'),
    ).rejects.toThrow('Resource resolution failed (404)');
  });

  it('calls API with correct URL and body', async () => {
    const api = createMockApi({ 'proj_000000000042:r2:STORAGE': 'r2-uuid-456' });
    await resolveResource({ API: api, PLATFORM_PROXY_KEY }, 'proj_000000000042', 'r2', 'STORAGE');

    expect(api.fetch).toHaveBeenCalledWith(
      'https://api/internal/resolve-resource/proj_000000000042',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ type: 'r2', binding: 'STORAGE' }),
      }),
    );
  });

  it('caches resolved resource IDs', async () => {
    const api = createMockApi({ 'proj_000000000001:d1:DB': 'd1-uuid-123' });
    await resolveResource({ API: api, PLATFORM_PROXY_KEY }, 'proj_000000000001', 'd1', 'DB');
    await resolveResource({ API: api, PLATFORM_PROXY_KEY }, 'proj_000000000001', 'd1', 'DB');
    await resolveResource({ API: api, PLATFORM_PROXY_KEY }, 'proj_000000000001', 'd1', 'DB');

    expect((api.fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it('asks again for a missing flags binding without evicting resolved ones', async () => {
    const resolved = createMockApi({ 'proj_000000000001:d1:DB': 'd1-uuid-123' });
    const missing = { fetch: vi.fn(async () => new Response(null, { status: 204 })) };
    await resolveResource({ API: resolved, PLATFORM_PROXY_KEY }, 'proj_000000000001', 'd1', 'DB');
    for (let read = 0; read < 3; read++) {
      expect(
        await resolveResource(
          { API: missing as unknown as Fetcher, PLATFORM_PROXY_KEY },
          'proj_000000000001',
          'flagship',
          'FLAGS',
        ),
      ).toBeNull();
    }
    await resolveResource({ API: resolved, PLATFORM_PROXY_KEY }, 'proj_000000000001', 'd1', 'DB');
    expect(missing.fetch).toHaveBeenCalledTimes(3);
    expect(resolved.fetch).toHaveBeenCalledTimes(1);
  });

  it('authenticates with the proxy credential only', async () => {
    const api = createMockApi({ 'proj_000000000001:d1:DB': 'd1-uuid-123' });
    await resolveResource({ API: api, PLATFORM_PROXY_KEY }, 'proj_000000000001', 'd1', 'DB');

    const [, init] = (api.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers['x-void-proxy-internal']).toBe(
      await deriveProxyInternalAuth(
        ProxyKeyring.fromRoot(ROOT),
        'resolve-resource',
        'proj_000000000001',
      ),
    );
    expect(headers['x-void-internal']).toBeUndefined();
  });
});
