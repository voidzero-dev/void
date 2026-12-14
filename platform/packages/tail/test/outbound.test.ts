import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import worker from '../src/index.ts';

const env = (deny?: ReadonlyArray<string>) =>
  ({
    ANALYTICS: { writeDataPoint: () => {} },
    ...(deny ? { PLATFORM_OUTBOUND_DENY: deny.join(',') } : {}),
  }) as never;

describe('outbound fetch handler', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refuses a denied host without sending the request', async () => {
    const upstream = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    const response = await worker.fetch(
      new Request('https://API.example.com/v1/projects'),
      env(['api.example.com', '10.0.0.0/8']),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('outbound network policy');
    expect((await worker.fetch(new Request('http://10.2.3.4/'), env(['10.0.0.0/8']))).status).toBe(
      403,
    );
    expect(upstream).not.toHaveBeenCalled();
  });

  it('sends any other request unchanged', async () => {
    const upstream = vi.fn(async (_request: Request) => new Response('ok', { status: 201 }));
    vi.stubGlobal('fetch', upstream);
    const request = new Request('https://registry.example.net/pkg', {
      method: 'POST',
      body: 'data',
    });
    const response = await worker.fetch(request, env(['api.example.com']));
    expect(response.status).toBe(201);
    expect(upstream).toHaveBeenCalledWith(request);
  });

  it('passes requests through while the deny list is being removed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok')),
    );
    expect((await worker.fetch(new Request('https://api.example.com/'), env())).status).toBe(200);
  });
});
