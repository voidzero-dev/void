import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import worker from '../../src/index.ts';

const JWT_SECRET = 'test-secret-key';
const PROJECT_ID = 'proj_000000000001';

async function signAiToken(projectId: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(projectId)));
  return btoa(String.fromCharCode(...sig))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function createEnv() {
  const getUrl = vi.fn(
    async (provider?: string) => `https://gateway.test/v1/account/void/${provider ?? ''}`,
  );
  return {
    getUrl,
    env: {
      AI: { gateway: vi.fn(() => ({ getUrl })) },
      JWT_SECRET,
      ROUTING: { get: vi.fn(async () => null) },
      API: { fetch: vi.fn() },
      DISPATCH: { get: vi.fn() },
      CF_ACCOUNT_ID: 'test-account',
      CF_API_TOKEN: 'test-token',
    },
  };
}

describe('POST /ai/provider', () => {
  let aiToken: string;

  beforeAll(async () => {
    aiToken = await signAiToken(PROJECT_ID);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function send(fields: Record<string, unknown>) {
    const gateway = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', gateway);
    const { env, getUrl } = createEnv();
    const res = await worker.fetch(
      new Request('https://proxy/ai/provider', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          path: 'models',
          providerKey: 'sk-test',
          body: { type: 'none' },
          projectId: PROJECT_ID,
          aiToken,
          ...fields,
        }),
      }),
      env,
    );
    return { res, gateway, getUrl };
  }

  // The provider becomes a path segment of the gateway URL, so `..` or a
  // slash would send the request, with the app's provider key, to another
  // gateway or endpoint in the installation's account.
  it.each([
    '../other-gateway/openai',
    'openai/../../x',
    '..',
    '.',
    'my.llm',
    'open ai',
    'open\tai',
    'openai?x',
  ])('rejects the provider %j before resolving a gateway URL', async (provider) => {
    const { res, gateway, getUrl } = await send({ provider });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'provider must be an AI Gateway provider name' });
    expect(getUrl).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(['TRACE', 'CONNECT', 'OPTIONS', 'FOO', 'GET /x'])(
    'rejects the method %j before calling the gateway',
    async (method) => {
      const { res, gateway } = await send({ method });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'method must be one of GET, HEAD, POST, PUT, PATCH, DELETE',
      });
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it.each([
    { provider: 'openai', method: undefined, expected: 'POST' },
    { provider: 'google-ai-studio', method: 'get', expected: 'GET' },
    { provider: 'custom-My_LLM-2', method: 'DELETE', expected: 'DELETE' },
    { provider: 'workers-ai', method: 'patch', expected: 'PATCH' },
  ])('forwards $provider with method $method', async ({ provider, method, expected }) => {
    const { res, gateway, getUrl } = await send({ provider, method });

    expect(res.status).toBe(200);
    expect(getUrl).toHaveBeenCalledExactlyOnceWith(provider);
    expect(gateway).toHaveBeenCalledOnce();
    const [url, init] = gateway.mock.calls[0];
    expect(url).toBe(`https://gateway.test/v1/account/void/${provider}/models`);
    expect(init?.method).toBe(expected);
  });

  // URL parsing drops tab, LF and CR before it resolves dot segments, so a
  // path can spell `..` in ways a per-segment check doesn't see.
  it.each([
    '.\t./.\t./other-gateway/openai/chat',
    '.\n./x',
    '.\r./x',
    '%2e\t./%2E\n./other-gateway/openai/chat',
    'x/../../other-gateway/openai/chat',
    // An encoded slash keeps `..` inside one segment here, but a gateway that
    // decodes it before routing would resolve it.
    '..%2f..%2fother-gateway%2fopenai%2fchat',
    '%2e%2e%2F%2E%2E%2Fx',
    'a%5c..%5C..%5cx',
  ])('rejects the path %j that resolves outside the provider', async (path) => {
    const { res, gateway } = await send({ path });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'path must be relative' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('forwards a path that resolves inside the provider', async () => {
    const { res, gateway } = await send({ path: '/v1/x/../models?limit=2' });

    expect(res.status).toBe(200);
    expect(gateway.mock.calls[0][0]).toBe(
      'https://gateway.test/v1/account/void/openai/v1/models?limit=2',
    );
  });
});
