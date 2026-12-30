import { sleep } from '@void/deploy-core/async';
import { PLATFORM_DISABLED_KEY } from '@void/platform';
import { signEmailReceipt } from '@void/platform/email-protocol';
import { ProxyKeyring } from '@void/platform/platform-key';
import {
  deriveAiUsageTag,
  deriveProxyToken,
  verifyProxyAuthorization,
} from '@voidcloud/api/proxy-token';
import type { ProxyAuthorizationRequest } from '@voidcloud/api/proxy-token';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vite-plus/test';
import worker from '../../src/index.ts';
import { clearProxyTokenStateCache } from '../../src/proxy-token.ts';
import { readRequestJson } from '../../src/request-body.ts';
import { clearResolveCache } from '../../src/resolve.ts';

// The proxy holds only the serialized keyring; the root stays with the API.
const ROOT = 'test-secret-key';
const KEYRING = ProxyKeyring.fromRoot(ROOT);
const PLATFORM_PROXY_KEY = await ProxyKeyring.serialize(ROOT);
const EMAIL_SIGNING_SECRET = 'test-email-signing-key-independent';

function base64urlEncode(data: Uint8Array): string {
  let binary = '';
  for (const byte of data) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** A generation-0 token: HMAC under the root key, which only the API can check. */
async function signGenerationZeroToken(projectId: string, secret = ROOT): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(projectId)));
  return base64urlEncode(sig);
}

function bearerToken(prefix: 'void_s_' | 'void_p_', fill: string): string {
  return `${prefix}${fill.repeat(43).slice(0, 43)}`;
}

// --- Mock env factory ---

type MockAi = {
  run: ReturnType<typeof vi.fn>;
  models: ReturnType<typeof vi.fn>;
  toMarkdown: ReturnType<typeof vi.fn>;
  gateway: ReturnType<typeof vi.fn>;
};

function createMockKv(data: Record<string, string> = {}) {
  return {
    get: vi.fn(async (key: string) => data[key] ?? null),
    put: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  };
}

/** User-to-project deploy-access map the mock authorization route checks. */
const DEFAULT_OWNERSHIP: Record<string, Array<string>> = {
  user_1: ['proj_000000000001', 'proj_000000000042', 'proj_000000000099', 'proj_000000000000'],
};

const SESSION_TOKEN = bearerToken('void_s_', 'A');
const COLLABORATOR_TOKEN = bearerToken('void_s_', 'C');
const PRERENDER_TOKEN = bearerToken('void_p_', 'P');

/** What the mock API knows about each bearer. A credential may carry its refusal. */
type MockPrincipals = Readonly<{
  sessions: Record<string, string>;
  credentials: Record<string, Readonly<{ projectId: string; refusal?: string }>>;
  generationZero: ReadonlySet<string>;
}>;

const DEFAULT_PRINCIPALS: MockPrincipals = {
  sessions: { [SESSION_TOKEN]: 'user_1', [COLLABORATOR_TOKEN]: 'user_2' },
  credentials: { [PRERENDER_TOKEN]: { projectId: 'proj_000000000001' } },
  generationZero: new Set(),
};

function refusal(error: string, status: 401 | 403 | 503 = 403) {
  return Response.json({ error, message: `${error} message` }, { status });
}

/**
 * The API's `/internal/authorize-proxy` contract: checks the proxy's signature
 * over the body, then answers from `principals` and `ownership`.
 */
async function authorizeResponse(
  init: RequestInit | undefined,
  ownership: Record<string, Array<string>> = DEFAULT_OWNERSHIP,
  principals: MockPrincipals = DEFAULT_PRINCIPALS,
): Promise<Response> {
  const body = String(init?.body);
  const mac = new Headers(init?.headers).get('x-void-proxy-internal') ?? '';
  if (!(await verifyProxyAuthorization(KEYRING, body, mac))) {
    return refusal('invalid_internal_auth');
  }
  const request = JSON.parse(body) as ProxyAuthorizationRequest;
  if (request.kind === 'generation-zero-token') {
    return principals.generationZero.has(`${request.projectId}:${request.token}`)
      ? Response.json({ principal: 'tenant' })
      : refusal('invalid_token', 401);
  }
  const userId = principals.sessions[request.bearer];
  if (userId) {
    if (request.projectId && !(ownership[userId] ?? []).includes(request.projectId)) {
      return refusal('forbidden');
    }
    return Response.json({ principal: 'session' });
  }
  const credential = principals.credentials[request.bearer];
  if (credential) {
    if (credential.refusal) {
      return refusal(credential.refusal);
    }
    return Response.json({ principal: 'credential', projectId: credential.projectId });
  }
  return refusal('invalid_token', 401);
}

function isAuthorizeCall(input: string | Request): boolean {
  return String(typeof input === 'string' ? input : input.url).endsWith(
    '/internal/authorize-proxy',
  );
}

type ApiFetchHandler = (input: string | Request, init?: RequestInit) => Promise<Response>;

/**
 * A mock API service binding. Authorization calls go to `authorizeResponse`;
 * everything else to `handler`.
 */
function createMockApi(
  handler?: ApiFetchHandler,
  ownership: Record<string, Array<string>> = DEFAULT_OWNERSHIP,
  principals: MockPrincipals = DEFAULT_PRINCIPALS,
) {
  return {
    fetch: vi.fn(async (input: string | Request, init?: RequestInit) => {
      if (isAuthorizeCall(input)) {
        return authorizeResponse(init, ownership, principals);
      }
      return handler
        ? handler(input, init)
        : new Response(JSON.stringify({ purged: 1 }), {
            headers: { 'content-type': 'application/json' },
          });
    }),
  };
}

/** The bodies of the authorization checks the proxy sent through `api`, in order. */
function authorizeChecks(api: ReturnType<typeof createMockApi>): Array<unknown> {
  return api.fetch.mock.calls
    .filter(([input]) => isAuthorizeCall(input))
    .map(([, init]): unknown => JSON.parse(String(init?.body)));
}

function createEnv(
  aiOverrides?: Partial<MockAi>,
  kvData?: Record<string, string>,
  apiOverride?: { fetch: ReturnType<typeof vi.fn> | ((req: Request) => Promise<Response>) },
  platformInstallationId?: string,
  healthProbeToken?: string,
  trafficState?: string,
) {
  return {
    AI: {
      run: vi.fn(async () => ({ response: 'hello' })),
      models: vi.fn(async () => [{ name: 'model-a' }]),
      toMarkdown: vi.fn(async () => ({ markdown: '# Hi' })),
      gateway: vi.fn(() => ({ run: vi.fn(async () => new Response('{}')) })),
      ...aiOverrides,
    },
    PLATFORM_PROXY_KEY,
    EMAIL_SIGNING_SECRET,
    ROUTING: createMockKv(kvData),
    CF_ACCOUNT_ID: 'test-account-id',
    CF_API_TOKEN: 'test-api-token',
    API: apiOverride ?? createMockApi(),
    DISPATCH: {
      get: vi.fn(() => {
        throw new Error('worker not found');
      }),
    },
    ...(platformInstallationId ? { PLATFORM_INSTALLATION_ID: platformInstallationId } : {}),
    ...(healthProbeToken ? { PLATFORM_HEALTH_PROBE_TOKEN: healthProbeToken } : {}),
    ...(trafficState ? { PLATFORM_TRAFFIC_STATE: trafficState } : {}),
  };
}

function post(path: string, body: unknown, headers?: Record<string, string>): Request {
  // Service-binding callers use bare hosts and no header; HTTPS callers send Bearer.
  const origin =
    headers?.authorization === undefined ? 'https://proxy' : 'https://proxy.void.cloud';
  return new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

// --- Tests ---

describe('proxy worker', () => {
  const validToken = SESSION_TOKEN;
  const aiTokens: Record<string, string> = {};
  const usageTags: Record<string, string> = {};

  beforeEach(clearProxyTokenStateCache);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  beforeAll(async () => {
    for (const pid of [
      'proj_000000000001',
      'proj_000000000042',
      'proj_000000000099',
      'proj_000000000000',
    ]) {
      aiTokens[pid] = await deriveProxyToken(KEYRING, pid, 1);
      usageTags[pid] = await deriveAiUsageTag(KEYRING, pid);
    }
  });

  describe('Flagship proxy', () => {
    beforeEach(clearResolveCache);

    it('Flagship proxy uses authorized project resolution and preserves JSON context', async () => {
      const projectId = 'proj_000000000001';
      const api = createMockApi(async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        expect(url).toBe(`https://api/internal/resolve-resource/${projectId}`);
        expect(JSON.parse(String(init?.body))).toEqual({ type: 'flagship', binding: 'FLAGS' });
        return Response.json({ cf_id: 'resolved-app' });
      });
      const context = { userId: '001', traits: { tags: ['a', 1] } };
      const provider = vi.fn(async (url: string, init: RequestInit) => {
        expect(url).toBe(
          'https://api.cloudflare.com/client/v4/accounts/test-account-id/flagship/apps/resolved-app/evaluate',
        );
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-api-token');
        expect(JSON.parse(String(init.body))).toEqual({ flagKey: 'probe', context });
        return Response.json({
          flagKey: 'probe',
          value: false,
          variant: 'off',
          reason: 'DISABLED',
        });
      });
      vi.stubGlobal('fetch', provider);
      const request = () =>
        post(
          '/flags/evaluate',
          { projectId, flagKey: 'probe', context },
          { authorization: `Bearer ${validToken}` },
        );
      const res = await worker.fetch(request(), {
        ...createEnv(undefined, undefined, api),
        PLATFORM_CAPABILITIES: '{"flagship":true}',
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ value: false });
      expect(provider).toHaveBeenCalledOnce();
      const disabled = await worker.fetch(request(), createEnv(undefined, undefined, api));
      expect(disabled.status).toBe(501);
      expect(provider).toHaveBeenCalledOnce();
    });

    it('distinguishes first deploy from resolver errors and rechecks prerender access', async () => {
      const projectId = 'proj_000000000042';
      const token = PRERENDER_TOKEN;
      const credential: { projectId: string; refusal?: string } = { projectId };
      let slot = 204;
      const api = createMockApi(
        async (input) => {
          const url = String(input);
          expect(url).toBe(`https://api/internal/resolve-resource/${projectId}`);
          return slot === 200
            ? Response.json({ cf_id: 'created-app' })
            : new Response(null, { status: slot });
        },
        DEFAULT_OWNERSHIP,
        { ...DEFAULT_PRINCIPALS, credentials: { [token]: credential } },
      );
      const resourceCalls = () => api.fetch.mock.calls.filter(([url]) => !isAuthorizeCall(url));
      const provider = vi
        .fn()
        .mockResolvedValue(
          Response.json({ flagKey: 'probe', value: true, reason: 'STATIC', variant: 'on' }),
        );
      vi.stubGlobal('fetch', provider);
      const env = {
        ...createEnv(undefined, undefined, api),
        PLATFORM_CAPABILITIES: '{"flagship":true}',
      };
      const evaluate = (project = projectId, auth = token) =>
        worker.fetch(
          post(
            '/flags/evaluate',
            { projectId: project, flagKey: 'probe' },
            { authorization: 'Bearer ' + auth },
          ),
          env,
        );

      expect((await evaluate(projectId, bearerToken('void_p_', 'X'))).status).toBe(401);
      expect((await evaluate('proj_000000000001')).status).toBe(403);
      expect(resourceCalls()).toEqual([]);
      expect(await (await evaluate()).json()).toEqual({ value: null });
      slot = 404;
      expect((await evaluate()).status).toBe(502);
      expect(provider).not.toHaveBeenCalled();
      slot = 200;
      expect(await (await evaluate()).json()).toEqual({ value: true });
      credential.refusal = 'parent_credential_inactive';
      expect((await evaluate()).status).toBe(403);
      expect(provider).toHaveBeenCalledOnce();
    });

    it('keeps provider auth and transport failures visible and returns documented fallback cases', async () => {
      const projectId = 'proj_000000000099';
      const api = createMockApi(async () => Response.json({ cf_id: 'evaluated-app' }));
      const env = {
        ...createEnv(undefined, undefined, api),
        PLATFORM_CAPABILITIES: '{"flagship":true}',
      };
      const evaluate = (details = false) =>
        worker.fetch(
          post(
            '/flags/evaluate',
            { projectId, flagKey: 'probe', details },
            { authorization: 'Bearer ' + validToken },
          ),
          env,
        );
      const provider = vi.fn();
      vi.stubGlobal('fetch', provider);
      for (const [status, errorCode] of [
        [404, 'FLAG_NOT_FOUND'],
        [400, 'INVALID_CONTEXT'],
        [500, 'TYPE_MISMATCH'],
      ] as const) {
        provider.mockResolvedValueOnce(Response.json({ success: false, errorCode }, { status }));
        expect(await (await evaluate()).json()).toEqual({ value: null });
      }
      provider.mockResolvedValueOnce(
        Response.json({
          flagKey: 'probe',
          value: 'not-boolean',
          reason: 'DEFAULT',
          variant: 'text',
        }),
      );
      expect(await (await evaluate()).json()).toEqual({ value: null });

      const detail = {
        flagKey: 'probe',
        value: { modes: ['a', 'b'] },
        metadata: { experiment: true },
        variant: 'v1',
        reason: 'TARGETING_MATCH',
      };
      provider.mockResolvedValueOnce(Response.json(detail));
      expect(await (await evaluate(true)).json()).toEqual(detail);
      provider.mockResolvedValueOnce(
        Response.json(
          { errorCode: 'FLAG_NOT_FOUND', errorMessage: 'Missing flag' },
          { status: 404 },
        ),
      );
      expect(await (await evaluate(true)).json()).toEqual({
        flagKey: 'probe',
        value: null,
        reason: 'ERROR',
        errorCode: 'FLAG_NOT_FOUND',
        errorMessage: 'Missing flag',
      });

      for (const status of [401, 403, 404, 429, 503]) {
        provider.mockResolvedValueOnce(new Response('unavailable', { status }));
        const failed = await evaluate();
        expect(failed.status).toBe(502);
        expect(await failed.json()).toMatchObject({ status });
      }
      provider.mockResolvedValueOnce(Response.json({ value: true }));
      expect((await evaluate()).status).toBe(502);
      provider.mockRejectedValueOnce(new Error('upstream transport'));
      expect((await evaluate()).status).toBe(502);
    });
  });

  it('rejects every request while the platform is disabled', async () => {
    const res = await worker.fetch(
      new Request('https://proxy.void.cloud/health'),
      createEnv(undefined, { [PLATFORM_DISABLED_KEY]: 'disabled' }, undefined, 'installation-id'),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Platform disabled' });
  });

  it('fails closed in staging even when routing KV is missing the disabled value', async () => {
    const res = await worker.fetch(
      new Request('https://proxy.void.cloud/health'),
      createEnv(undefined, undefined, undefined, 'installation-id', undefined, 'staging'),
    );
    expect(res.status).toBe(503);
  });

  it('fails closed during a sandbox drain even when routing KV is missing the disabled value', async () => {
    const res = await worker.fetch(
      new Request('https://proxy.void.cloud/health'),
      createEnv(undefined, undefined, undefined, 'installation-id', undefined, 'sandbox-drain'),
    );
    expect(res.status).toBe(503);
  });

  it('admits installer health checks during a sandbox drain', async () => {
    const res = await worker.fetch(
      new Request('https://proxy.void.cloud/health', {
        headers: { 'X-Void-Platform-Probe': 'probe-token' },
      }),
      createEnv(undefined, undefined, undefined, 'installation-id', 'probe-token', 'sandbox-drain'),
    );
    expect(res.status).toBe(200);
  });

  it('admits installer health checks while public traffic is disabled', async () => {
    const res = await worker.fetch(
      new Request('https://proxy.void.cloud/health', {
        headers: { 'X-Void-Platform-Probe': 'probe-token' },
      }),
      createEnv(
        undefined,
        { [PLATFORM_DISABLED_KEY]: 'disabled' },
        undefined,
        'installation-id',
        'probe-token',
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it('rejects the legacy public installer header while disabled', async () => {
    const res = await worker.fetch(
      new Request('https://proxy.void.cloud/health', {
        headers: { 'X-Health-Check': 'void-admin' },
      }),
      createEnv(
        undefined,
        { [PLATFORM_DISABLED_KEY]: 'disabled' },
        undefined,
        'installation-id',
        'probe-token',
      ),
    );
    expect(res.status).toBe(503);
  });

  it('does not read the lifecycle gate for hosted Void Cloud', async () => {
    const env = createEnv();
    const res = await worker.fetch(new Request('https://proxy.void.cloud/health'), env);
    expect(res.status).toBe(200);
    expect(env.ROUTING.get).not.toHaveBeenCalled();
  });

  describe('CORS', () => {
    it('returns 204 with CORS headers on OPTIONS', async () => {
      const req = new Request('https://proxy.void.cloud/ai/run', { method: 'OPTIONS' });
      const res = await worker.fetch(req, createEnv());

      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('access-control-allow-methods')).toContain('POST');
      expect(res.headers.get('access-control-allow-headers')).toContain('authorization');
    });
  });

  describe('method validation', () => {
    it('rejects non-POST requests with 405', async () => {
      const req = new Request('https://proxy.void.cloud/ai/run', { method: 'GET' });
      const res = await worker.fetch(req, createEnv());

      expect(res.status).toBe(405);
      expect(await res.json()).toEqual({ error: 'method not allowed' });
    });
  });

  describe('non-email request body bounds', () => {
    it('rejects an oversized declared body before reading or authenticating it', async () => {
      const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      });
      const cancel = vi.fn();
      const request = new Request('https://ai-proxy/ai/models', {
        method: 'POST',
        headers: { 'content-length': String(1024 * 1024 + 1) },
        body: new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
        duplex: 'half',
      } as RequestInit);

      const response = await worker.fetch(request, createEnv());
      expect(response.status).toBe(413);
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
    });

    it('enforces the byte cap when Content-Length is missing', async () => {
      const body = new TextEncoder().encode(JSON.stringify({ pad: 'x'.repeat(1024 * 1024) }));
      const request = new Request('https://ai-proxy/ai/models', {
        method: 'POST',
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
        duplex: 'half',
      } as RequestInit);
      expect(request.headers.get('content-length')).toBeNull();

      const response = await worker.fetch(request, createEnv());
      expect(response.status).toBe(413);
    });

    it('ends a stalled unauthenticated body at the read deadline', async () => {
      vi.useFakeTimers();
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let cancelled = false;
      const request = new Request('https://ai-proxy/ai/models', {
        method: 'POST',
        body: new ReadableStream({
          start(value) {
            controller = value;
          },
          cancel() {
            cancelled = true;
          },
        }),
        duplex: 'half',
      } as RequestInit);
      let status: number | undefined;
      const response = Promise.resolve(worker.fetch(request, createEnv())).then((value) => {
        status = value.status;
      });

      try {
        await vi.advanceTimersByTimeAsync(5000);
        expect(status).toBe(408);
      } finally {
        if (!cancelled) {
          controller?.close();
        }
        await response;
      }
    });

    describe('read deadline', () => {
      /**
       * Sends one of `chunks` every `everyMs`, then ends the body unless `ends` is false.
       * Returns the response's status and how long the proxy read the body.
       */
      async function timeSlowBody(
        origin: string,
        chunks: Array<string>,
        everyMs: number,
        ends = true,
      ) {
        const encoder = new TextEncoder();
        let onRead = () => {};
        const reading = new Promise<void>((resolve) => {
          onRead = resolve;
        });
        let next = 0;
        const body = new ReadableStream(
          {
            async pull(controller) {
              if (next === 0) {
                onRead();
              } else {
                await sleep(everyMs);
              }
              if (next < chunks.length) {
                controller.enqueue(encoder.encode(chunks[next++]));
              } else if (ends) {
                controller.close();
              } else {
                await new Promise(() => {});
              }
            },
          },
          { highWaterMark: 0 },
        );
        const request = new Request(`${origin}/ai/run`, {
          method: 'POST',
          headers: origin.includes('.') ? { authorization: `Bearer ${validToken}` } : {},
          body,
          duplex: 'half',
        } as RequestInit);
        let started = 0;
        let ms = 0;
        const response = Promise.resolve(worker.fetch(request, createEnv())).then((value) => {
          ms = Date.now() - started;
          return value;
        });
        // The token is checked first, which fake timers don't wait for.
        await reading;
        started = Date.now();
        await vi.advanceTimersByTimeAsync(120_000);
        return { status: (await response).status, ms };
      }

      const parts = () =>
        JSON.stringify({
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }).split('');

      beforeEach(() => {
        vi.useFakeTimers();
      });

      it('starts again when bytes arrive for a request with a checked token', async () => {
        const body = parts();
        const { status } = await timeSlowBody(
          'https://proxy.void.cloud',
          [body.slice(0, 9).join(''), ...body.slice(9, 14), body.slice(14).join('')],
          4000,
        );
        expect(status).toBe(200);
      });

      it('ends a body five seconds after its last bytes', async () => {
        expect(
          await timeSlowBody('https://proxy.void.cloud', parts().slice(0, 3), 4000, false),
        ).toEqual({ status: 408, ms: 13_000 });
      });

      it('ends a body that keeps arriving after 60 seconds', async () => {
        expect(await timeSlowBody('https://proxy.void.cloud', parts(), 1000)).toEqual({
          status: 408,
          ms: 60_000,
        });
      });

      it('ends a body after five seconds in all when it brings its own token', async () => {
        expect(await timeSlowBody('https://ai-proxy', parts(), 1000)).toEqual({
          status: 408,
          ms: 5000,
        });
      });
    });

    it('allows a larger remote write body through to authentication', async () => {
      const response = await worker.fetch(
        post('/r2/put', {
          projectId: 'proj_000000000001',
          aiToken: 'invalid',
          pad: 'x'.repeat(1024 * 1024),
        }),
        createEnv(),
      );
      expect(response.status).toBe(403);
    });
  });

  describe('email receipt verification', () => {
    it('initiates cancellation without awaiting an uncooperative request stream', async () => {
      vi.useFakeTimers();
      let cancelled = 0;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled++;
          return new Promise<void>(() => {});
        },
      });
      const request = new Request('https://proxy.void.cloud/email/verify-receipt', {
        method: 'POST',
        body,
        duplex: 'half',
      } as RequestInit);
      const outcome = readRequestJson(request, 2 * 1024).then(
        () => 'resolved',
        (error: unknown) => error,
      );

      await vi.advanceTimersByTimeAsync(5000);

      expect(await outcome).toBeInstanceOf(Error);
      expect(String(await outcome)).toContain('timeout');
      expect(cancelled).toBe(1);
    });

    it('ends a stalled unauthenticated request body at five seconds', async () => {
      vi.useFakeTimers();
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          return new Promise<void>(() => {});
        },
      });
      const request = new Request('https://proxy.void.cloud/email/verify-receipt', {
        method: 'POST',
        body,
        duplex: 'half',
      } as RequestInit);
      const response = worker.fetch(request, createEnv());

      await vi.advanceTimersByTimeAsync(5000);

      expect((await response).status).toBe(400);
    });

    it('rejects invalid UTF-8 before receipt authentication', async () => {
      const response = await worker.fetch(
        new Request('https://proxy.void.cloud/email/verify-receipt', {
          method: 'POST',
          headers: { 'content-length': '1' },
          body: new Uint8Array([0xff]),
        }),
        createEnv(),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ valid: false });
    });

    it('rejects a mismatched declared request length', async () => {
      const response = await worker.fetch(
        new Request('https://proxy.void.cloud/email/verify-receipt', {
          method: 'POST',
          headers: { 'content-length': '3' },
          body: '{}',
        }),
        createEnv(),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ valid: false });
    });
  });

  describe('email send request bounds', () => {
    it('allows a maximum-size MIME envelope through to authentication', async () => {
      const response = await worker.fetch(
        new Request('https://email-proxy/email/send', {
          method: 'POST',
          body: JSON.stringify({
            projectId: 'proj_000000000001',
            aiToken: 'invalid-project-token',
            mimeBase64: 'AAAA'.repeat(Math.ceil((5 * 1024 * 1024) / 3)),
          }),
        }),
        createEnv(),
      );
      expect(response.status).toBe(403);
    });

    it.each(['/email/send', '/email/unknown'])(
      'rejects an oversized declared body before reading %s',
      async (path) => {
        const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
          controller.enqueue(new TextEncoder().encode('{}'));
          controller.close();
        });
        const cancel = vi.fn();
        const request = new Request(`https://email-proxy${path}`, {
          method: 'POST',
          headers: { 'content-length': String(8 * 1024 * 1024 + 1) },
          body: new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
          duplex: 'half',
        } as RequestInit);
        const response = await worker.fetch(request, createEnv());
        expect(response.status).toBe(400);
        expect(pull).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledOnce();
      },
    );

    it('ends a stalled unauthenticated send body without waiting for cancellation', async () => {
      vi.useFakeTimers();
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const request = new Request('https://email-proxy/email/send', {
        method: 'POST',
        body: new ReadableStream({ cancel }),
        duplex: 'half',
      } as RequestInit);
      let status: number | undefined;
      const response = Promise.resolve(worker.fetch(request, createEnv())).then((value) => {
        status = value.status;
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(status).toBe(400);
      expect(cancel).toHaveBeenCalledOnce();
      await response;
    });
  });

  describe('authentication before the body is read', () => {
    function streamedPost(url: string, headers: Record<string, string> = {}) {
      const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      });
      const request = new Request(url, {
        method: 'POST',
        headers,
        body: new ReadableStream({ pull, cancel: vi.fn() }, { highWaterMark: 0 }),
        duplex: 'half',
      } as RequestInit);
      return { request, pull };
    }

    it.each(['https://proxy.void.cloud', 'https://void-proxy.example.workers.dev'])(
      'refuses a request to %s without a header before reading its body',
      async (host) => {
        const { request, pull } = streamedPost(`${host}/ai/run`);
        const response = await worker.fetch(request, createEnv());
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ error: 'authorization required' });
        expect(pull).not.toHaveBeenCalled();
      },
    );

    it('refuses an invalid bearer token before reading the body', async () => {
      const { request, pull } = streamedPost('https://proxy.void.cloud/ai/run', {
        authorization: 'Bearer junk',
      });
      const api = createMockApi();
      const response = await worker.fetch(request, createEnv(undefined, undefined, api));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: 'invalid_token',
        message: 'invalid_token message',
      });
      expect(pull).not.toHaveBeenCalled();
      // The proxy cannot check a bearer itself: the API is asked without a project.
      expect(api.fetch).toHaveBeenCalledOnce();
      expect(authorizeChecks(api)).toEqual([
        { kind: 'bearer', bearer: 'junk', proxyOrigin: 'https://proxy.void.cloud' },
      ]);
    });

    it('refuses a non-bearer header without asking the API', async () => {
      const env = createEnv();
      const response = await worker.fetch(
        post(
          '/ai/run',
          {
            model: 'm',
            inputs: {},
            projectId: 'proj_000000000001',
            aiToken: aiTokens['proj_000000000001'],
          },
          { authorization: 'Basic x' },
        ),
        env,
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: 'invalid_token' });
      expect(env.API.fetch).not.toHaveBeenCalled();
      expect(env.AI.run).not.toHaveBeenCalled();
    });

    it.each([
      'https://ai-proxy/ai/run',
      'https://proxy/revalidate',
      'https://email-proxy/email/send',
    ])('checks the body project token on the binding host %s', async (url) => {
      const response = await worker.fetch(
        new Request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectId: 'proj_000000000001', aiToken: 'invalid' }),
        }),
        createEnv(),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'invalid project token' });
    });
  });

  it.each([
    ['only the derived key', { PLATFORM_PROXY_KEY }, true],
    ['the existing root binding', { JWT_SECRET: ROOT }, false],
    [
      'the derived key in preference to the root',
      { PLATFORM_PROXY_KEY, JWT_SECRET: 'different' },
      true,
    ],
  ] as const)('handles tenant and session requests with %s', async (_, keys, proxyKey) => {
    const { PLATFORM_PROXY_KEY: _key, ...bindings } = createEnv();
    const env = { ...bindings, ...keys };
    const tenant = await worker.fetch(
      post('/ai/run', {
        model: 'test-model',
        inputs: {},
        projectId: 'proj_000000000001',
        aiToken: aiTokens['proj_000000000001'],
      }),
      env,
    );
    expect(tenant.status).toBe(200);
    const session = await worker.fetch(
      post(
        '/ai/run',
        { model: 'test-model', inputs: {}, projectId: 'proj_000000000001' },
        { authorization: `Bearer ${validToken}` },
      ),
      env,
    );
    expect(session.status).toBe(200);
    const health = await worker.fetch(new Request('https://proxy.void.cloud/health'), env);
    expect(await health.json()).toMatchObject({ bindings: { proxyKey } });
  });

  it.each([
    ['neither key', {}],
    ['an invalid derived key', { PLATFORM_PROXY_KEY: 'invalid', JWT_SECRET: ROOT }],
    ['an empty derived key', { PLATFORM_PROXY_KEY: '', JWT_SECRET: ROOT }],
  ] as const)('fails closed with %s', async (_, keys) => {
    const { PLATFORM_PROXY_KEY: _key, ...bindings } = createEnv();
    const env = { ...bindings, ...keys };
    const health = await worker.fetch(new Request('https://proxy.void.cloud/health'), env);
    expect(health.status).toBe(503);
    const response = await worker.fetch(
      post('/ai/run', {
        model: 'test-model',
        inputs: {},
        projectId: 'proj_000000000001',
        aiToken: aiTokens['proj_000000000001'],
      }),
      env,
    );
    expect(response.status).toBe(503);
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it('verifies email receipts independently of project login authentication', async () => {
    const claims = {
      version: 1 as const,
      receiptId: 'a'.repeat(64),
      projectId: 'proj_000000000001',
      deploymentId: 'deploy_1',
      recipient: 'support@example.com',
      expiresAt: Date.now() + 30_000,
    };
    const projectToken = aiTokens[claims.projectId];
    const call = async (receiptKey: string, auth = projectToken, env = createEnv()) =>
      worker.fetch(
        post(
          '/email/verify-receipt',
          { ...claims, receipt: await signEmailReceipt(claims, receiptKey) },
          { 'x-void-internal': auth },
        ),
        env,
      );
    expect(await (await call(EMAIL_SIGNING_SECRET)).json()).toEqual({
      valid: true,
      receiptId: claims.receiptId,
    });
    expect(await (await call(ROOT)).json()).toEqual({ valid: false });
    expect(
      (
        await call(
          EMAIL_SIGNING_SECRET,
          await deriveProxyToken(ProxyKeyring.fromRoot(EMAIL_SIGNING_SECRET), claims.projectId, 1),
        )
      ).status,
    ).toBe(403);
    const missing = { ...createEnv(), EMAIL_SIGNING_SECRET: '' };
    expect((await call(ROOT, projectToken, missing)).status).toBe(503);
  });

  it('rejects a receipt check for a non-project id even when its HMAC matches', async () => {
    for (const projectId of ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ', 'proj_1']) {
      const claims = {
        version: 1 as const,
        receiptId: 'a'.repeat(64),
        projectId,
        deploymentId: 'deploy_1',
        recipient: 'support@example.com',
        expiresAt: Date.now() + 30_000,
      };
      const env = createEnv();
      const res = await worker.fetch(
        post(
          '/email/verify-receipt',
          { ...claims, receipt: await signEmailReceipt(claims, EMAIL_SIGNING_SECRET) },
          { 'x-void-internal': await signGenerationZeroToken(projectId) },
        ),
        env,
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ valid: false });
      expect(env.API.fetch).not.toHaveBeenCalled();
    }
  });

  describe('session bearer (HTTPS path)', () => {
    it('accepts a session with deploy access to the project', async () => {
      const api = createMockApi();
      const env = createEnv(undefined, undefined, api);
      const res = await worker.fetch(
        post(
          '/ai/run',
          { model: 'test-model', inputs: {}, projectId: 'proj_000000000001' },
          { authorization: `Bearer ${validToken}` },
        ),
        env,
      );

      expect(res.status).toBe(200);
      expect(env.AI.run).toHaveBeenCalled();
      // One check of the bearer alone before the body, one with the project after it.
      expect(authorizeChecks(api)).toEqual([
        { kind: 'bearer', bearer: validToken, proxyOrigin: 'https://proxy.void.cloud' },
        {
          kind: 'bearer',
          bearer: validToken,
          proxyOrigin: 'https://proxy.void.cloud',
          projectId: 'proj_000000000001',
        },
      ]);
    });

    it('forwards the Access assertion to the API', async () => {
      const api = createMockApi();
      const env = createEnv(undefined, undefined, api);
      const res = await worker.fetch(
        post(
          '/ai/run',
          { model: 'test-model', inputs: {}, projectId: 'proj_000000000001' },
          { authorization: `Bearer ${validToken}`, 'Cf-Access-Jwt-Assertion': 'assertion' },
        ),
        env,
      );
      expect(res.status).toBe(200);
      const checks = authorizeChecks(api);
      expect(checks).toHaveLength(2);
      for (const check of checks) {
        expect(check).toMatchObject({ accessAssertion: 'assertion' });
      }
    });

    it('relays the API refusal for an ended session', async () => {
      const api = {
        fetch: vi.fn(async () =>
          Response.json(
            { error: 'session_revoked', message: 'Sign in to the connected platform again.' },
            { status: 401 },
          ),
        ),
      };
      const res = await worker.fetch(
        post(
          '/ai/run',
          { model: 'm', inputs: {}, projectId: 'proj_000000000000' },
          { authorization: `Bearer ${validToken}` },
        ),
        createEnv(undefined, undefined, api),
      );

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: 'session_revoked',
        message: 'Sign in to the connected platform again.',
      });
    });

    it('requires projectId with bearer auth', async () => {
      const res = await worker.fetch(
        post('/ai/run', { model: 'm', inputs: {} }, { authorization: `Bearer ${validToken}` }),
        createEnv(),
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'projectId required' });
    });

    it.each([404, 500, 'network-error', 'unreadable'] as const)(
      'fails closed with 503 when the authorization route answers %s',
      async (status) => {
        const api = {
          fetch: vi.fn(async () => {
            if (status === 'network-error') {
              throw new Error('private authority failure');
            }
            if (status === 'unreadable') {
              return new Response('<html>not json</html>', { status: 200 });
            }
            return Response.json({ error: 'private owner and project details' }, { status });
          }),
        };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const env = createEnv(undefined, undefined, api);
        const response = await worker.fetch(
          post(
            '/ai/run',
            { model: 'test-model', inputs: {}, projectId: 'proj_unknown' },
            { authorization: `Bearer ${validToken}` },
          ),
          env,
        );
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          error: 'authorization_unavailable',
          message: 'The platform could not authorize this request. Retry shortly.',
        });
        expect(env.AI.run).not.toHaveBeenCalled();
        expect(env.ROUTING.put).not.toHaveBeenCalled();
      },
    );

    it('rejects a session without deploy access to the project', async () => {
      const env = createEnv();
      const res = await worker.fetch(
        post(
          '/ai/run',
          { model: 'test-model', inputs: {}, projectId: 'proj_other' },
          { authorization: `Bearer ${validToken}` },
        ),
        env,
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden', message: 'forbidden message' });
      expect(env.AI.run).not.toHaveBeenCalled();
    });

    it("rejects cross-tenant access to another user's project", async () => {
      // user_2 owns proj_cross but user_1 (validToken) does not
      const ownership = { user_2: ['proj_cross'] };
      const env = createEnv(undefined, undefined, createMockApi(undefined, ownership));
      const res = await worker.fetch(
        post(
          '/ai/run',
          { model: 'test-model', inputs: {}, projectId: 'proj_cross' },
          { authorization: `Bearer ${validToken}` },
        ),
        env,
      );

      expect(res.status).toBe(403);
      expect(env.AI.run).not.toHaveBeenCalled();
    });

    it('allows a non-owner whose live role has deploy access', async () => {
      const access = { user_2: ['proj_shared'] };
      const env = createEnv(undefined, undefined, createMockApi(undefined, access));
      const res = await worker.fetch(
        post(
          '/ai/run',
          { model: 'test-model', inputs: {}, projectId: 'proj_shared' },
          { authorization: `Bearer ${COLLABORATOR_TOKEN}` },
        ),
        env,
      );

      expect(res.status).toBe(200);
    });

    it.each(['text/event-stream', 'application/json', 'image/png'])(
      'groups a burst of %s bytes behind the first AI delivery check',
      async (contentType) => {
        const api = createMockApi();
        const source = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < 128; i++) {
              controller.enqueue(Uint8Array.of(i));
            }
            controller.close();
          },
        });
        const env = createEnv(
          {
            run: vi.fn(
              async () => new Response(source, { headers: { 'content-type': contentType } }),
            ),
          },
          undefined,
          api,
        );
        const response = await worker.fetch(
          post(
            '/ai/run',
            { model: 'test-model', inputs: {}, projectId: 'proj_000000000001' },
            { authorization: `Bearer ${validToken}` },
          ),
          env,
        );
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect(bytes).toEqual(Uint8Array.from({ length: 128 }, (_, i) => i));
        const projectChecks = api.fetch.mock.calls.filter(
          ([url, init]) =>
            isAuthorizeCall(url) && 'projectId' in JSON.parse(String((init as RequestInit).body)),
        );
        expect(projectChecks.length).toBeLessThanOrEqual(3);
      },
    );

    it.each([
      [559_174, 8192, 2],
      [2_100_013, 129_013, 4],
    ])(
      'bounds access checks for a fragmented %i-byte R2 download',
      async (length, fragment, expected) => {
        let checks = 0;
        const api = createMockApi(async (input) => {
          const url = typeof input === 'string' ? input : input.url;
          if (url.includes('/internal/resolve-worker/')) {
            return new Response(null, { status: 404 });
          }
          return Response.json({ cf_id: 'bucket' });
        });
        const fetchApi = api.fetch.getMockImplementation()!;
        api.fetch.mockImplementation(async (input, init) => {
          if (isAuthorizeCall(input) && 'projectId' in JSON.parse(String(init?.body))) {
            checks++;
          }
          return fetchApi(input, init);
        });
        const bytes = new Uint8Array(length).map((_, index) => index % 251);
        const source = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < bytes.length; i += fragment) {
              controller.enqueue(bytes.subarray(i, i + fragment));
            }
            controller.close();
          },
        });
        vi.stubGlobal(
          'fetch',
          async () =>
            new Response(source, {
              headers: {
                'content-length': String(bytes.length),
                'content-type': 'application/json',
              },
            }),
        );
        const response = await worker.fetch(
          post(
            '/r2/get',
            { binding: 'FILES', key: 'report.json', projectId: 'proj_000000000001' },
            { authorization: `Bearer ${validToken}` },
          ),
          createEnv(undefined, undefined, api),
        );
        const received = new Uint8Array(await response.arrayBuffer());
        expect(received.length).toBe(bytes.length);
        expect(received.every((byte, i) => byte === bytes[i])).toBe(true);
        expect(checks).toBe(expected); // Request admission and one check per delivered block.
      },
    );

    it.each([1, 1024 * 1024])(
      'passes the proxy origin and revalidates each %i-byte R2 delivery',
      async (size) => {
        const ownership = { user_1: ['proj_000000000001'] };
        const projectChecks: Array<Record<string, unknown>> = [];
        const api = createMockApi(async (input) => {
          const url = typeof input === 'string' ? input : input.url;
          if (url.includes('/internal/resolve-worker/')) {
            return Response.json({ error: 'not found' }, { status: 404 });
          }
          if (url.includes('/internal/resolve-resource/')) {
            return Response.json({ cf_id: 'bucket' });
          }
          throw new Error(`unexpected API request: ${url}`);
        }, ownership);
        const fetchApi = api.fetch.getMockImplementation()!;
        api.fetch.mockImplementation(async (input, init) => {
          if (isAuthorizeCall(input)) {
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            if ('projectId' in body) {
              projectChecks.push(body);
            }
          }
          return fetchApi(input, init);
        });
        let chunk = 0;
        vi.stubGlobal(
          'fetch',
          vi.fn(
            async () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  pull(controller) {
                    controller.enqueue(new Uint8Array(size === 1 ? 1 : size / 2).fill(++chunk));
                  },
                }),
                {
                  headers: {
                    'content-type': 'application/octet-stream',
                    ...(size > 1 ? { etag: '"object"' } : {}),
                  },
                },
              ),
          ),
        );
        const response = await worker.fetch(
          post(
            '/r2/get',
            { binding: 'FILES', key: 'large.bin', projectId: 'proj_000000000001' },
            { authorization: `Bearer ${validToken}` },
          ),
          createEnv(undefined, undefined, api),
        );
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(first.value?.length).toBe(size);
        expect(first.value?.[0]).toBe(1);
        // Removing the user from the project ends the stream at its next check.
        ownership.user_1 = [];
        await expect(reader.read()).rejects.toThrow('revoked');
        expect(projectChecks.length).toBeGreaterThanOrEqual(3);
        expect(projectChecks.every((body) => body.proxyOrigin === 'https://proxy.void.cloud')).toBe(
          true,
        );
      },
    );
  });

  describe('credential bearer (HTTPS path)', () => {
    function prerenderEnv(credential: { projectId: string; refusal?: string }) {
      const api = createMockApi(undefined, DEFAULT_OWNERSHIP, {
        ...DEFAULT_PRINCIPALS,
        credentials: { [PRERENDER_TOKEN]: credential },
      });
      return createEnv(undefined, undefined, api);
    }

    function request(projectId = 'proj_000000000001') {
      return post(
        '/ai/run',
        { model: 'test-model', inputs: {}, projectId },
        { authorization: `Bearer ${PRERENDER_TOKEN}` },
      );
    }

    it('accepts a prerender credential only for its own project, with one API call', async () => {
      const env = prerenderEnv({ projectId: 'proj_000000000001' });

      const allowed = await worker.fetch(request(), env);
      expect(allowed.status).toBe(200);
      expect(env.API.fetch).toHaveBeenCalledOnce();

      const denied = await worker.fetch(request('proj_000000000042'), env);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({
        error: 'credential_project_mismatch',
        message: expect.stringMatching(/does not match.*Restart the build/),
      });
      expect(env.AI.run).toHaveBeenCalledTimes(1);
    });

    it.each([
      'parent_credential_inactive',
      'deploy_build_inactive',
      'credential_revoked',
      'credential_scope_missing',
    ])('relays the %s refusal before reading the body', async (code) => {
      const credential: { projectId: string; refusal?: string } = {
        projectId: 'proj_000000000001',
      };
      const env = prerenderEnv(credential);
      expect((await worker.fetch(request(), env)).status).toBe(200);
      credential.refusal = code;
      const revoked = await worker.fetch(request(), env);
      expect(revoked.status).toBe(403);
      expect(await revoked.json()).toEqual({ error: code, message: `${code} message` });
      expect(env.AI.run).toHaveBeenCalledTimes(1);
    });

    it('service binding tokens need no project access check', async () => {
      const env = createEnv(undefined, undefined, createMockApi(undefined, {}));
      const res = await worker.fetch(
        post('/ai/run', {
          model: 'test-model',
          inputs: {},
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(env.AI.run).toHaveBeenCalled();
      expect(env.API.fetch).not.toHaveBeenCalled();
    });
  });

  describe('service binding path (no auth header)', () => {
    it('accepts requests with valid aiToken', async () => {
      const env = createEnv();
      const res = await worker.fetch(
        post('/ai/run', {
          model: 'test-model',
          inputs: {},
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(env.AI.run).toHaveBeenCalled();
    });

    it('requires projectId and aiToken', async () => {
      const res = await worker.fetch(post('/ai/run', { model: 'm', inputs: {} }), createEnv());

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'projectId and aiToken required' });
    });

    it('rejects request with missing aiToken', async () => {
      const res = await worker.fetch(
        post('/ai/run', { model: 'm', inputs: {}, projectId: 'proj_000000000001' }),
        createEnv(),
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'projectId and aiToken required' });
    });

    it('rejects request with wrong aiToken', async () => {
      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000001',
          aiToken: 'invalid_token',
        }),
        createEnv(),
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'invalid project token' });
    });

    it('rejects request with aiToken for different projectId', async () => {
      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000042'],
        }),
        createEnv(),
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'invalid project token' });
    });

    it('rejects a project id outside the generated format even with a matching token', async () => {
      const env = createEnv();
      const res = await worker.fetch(
        post('/ai/run', {
          model: 'test-model',
          inputs: {},
          projectId: 'proj_1',
          aiToken: await signGenerationZeroToken('proj_1'),
        }),
        env,
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'invalid project token' });
      expect(env.AI.run).not.toHaveBeenCalled();
      expect(env.API.fetch).not.toHaveBeenCalled();
    });
  });

  describe('project token generations', () => {
    const projectId = 'proj_000000000001';
    const floorKey = `proxy-token:${projectId}`;

    function floorReads(env: ReturnType<typeof createEnv>): number {
      return env.ROUTING.get.mock.calls.filter((call) => String(call[0]).startsWith('proxy-token:'))
        .length;
    }

    function aiRun(env: ReturnType<typeof createEnv>, aiToken: string) {
      return worker.fetch(
        post('/ai/run', { model: 'test-model', inputs: {}, projectId, aiToken }),
        env,
      );
    }

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('accepts generation 1 while no floor is set without asking the API', async () => {
      const env = createEnv();
      const res = await aiRun(env, aiTokens[projectId]);
      expect(res.status).toBe(200);
      expect(env.AI.run).toHaveBeenCalledOnce();
      expect(env.API.fetch).not.toHaveBeenCalled();
    });

    it('asks the API about a generation-0 token, which it accepts only while a rotation is pending', async () => {
      const legacy = await signGenerationZeroToken(projectId);
      const api = createMockApi();
      const refused = createEnv(undefined, undefined, api);
      const res = await aiRun(refused, legacy);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'invalid project token' });
      expect(refused.AI.run).not.toHaveBeenCalled();
      expect(authorizeChecks(api)).toEqual([
        { kind: 'generation-zero-token', projectId, token: legacy },
      ]);

      clearProxyTokenStateCache();
      const pending = createEnv(
        undefined,
        undefined,
        createMockApi(undefined, DEFAULT_OWNERSHIP, {
          ...DEFAULT_PRINCIPALS,
          generationZero: new Set([`${projectId}:${legacy}`]),
        }),
      );
      expect((await aiRun(pending, legacy)).status).toBe(200);
      expect((await aiRun(pending, legacy)).status).toBe(200);
      // Accepted answers are kept like a floor, so the API is asked once per isolate.
      expect(pending.API.fetch).toHaveBeenCalledOnce();
    });

    it('fails closed with 503 when the API cannot check a generation-0 token', async () => {
      const env = createEnv(undefined, undefined, {
        fetch: vi.fn(async () => new Response('down', { status: 500 })),
      });
      const res = await aiRun(env, await signGenerationZeroToken(projectId));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'project token state unavailable' });
    });

    it('accepts generations at or above the floor and rejects older ones', async () => {
      for (const gen of [2, 3]) {
        clearProxyTokenStateCache();
        const res = await aiRun(
          createEnv({}, { [floorKey]: '{"gen":2}' }),
          await deriveProxyToken(KEYRING, projectId, gen),
        );
        expect(res.status).toBe(200);
      }

      clearProxyTokenStateCache();
      const env = createEnv({}, { [floorKey]: '{"gen":2}' });
      const res = await aiRun(env, aiTokens[projectId]);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'invalid project token' });
      expect(env.AI.run).not.toHaveBeenCalled();
    });

    it('rejects a wrong MAC without reading the floor', async () => {
      const other = await deriveProxyToken(KEYRING, 'proj_000000000042', 1);
      const env = createEnv();
      const res = await aiRun(env, other);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'invalid project token' });
      expect(floorReads(env)).toBe(0);
    });

    it('fails closed with 503 when the floor is malformed', async () => {
      const env = createEnv({}, { [floorKey]: 'not json' });
      const res = await aiRun(env, aiTokens[projectId]);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'project token state unavailable' });
      expect(env.AI.run).not.toHaveBeenCalled();
    });

    it('reads the floor once for repeated calls in the same isolate', async () => {
      const env = createEnv();
      expect((await aiRun(env, aiTokens[projectId])).status).toBe(200);
      expect((await aiRun(env, aiTokens[projectId])).status).toBe(200);
      expect(floorReads(env)).toBe(1);
    });

    describe('/email/verify-receipt', () => {
      const claims = {
        version: 1 as const,
        receiptId: 'a'.repeat(64),
        projectId,
        deploymentId: 'deploy_1',
        recipient: 'support@example.com',
        expiresAt: Date.now() + 60_000,
      };

      async function verifyReceipt(
        env: ReturnType<typeof createEnv>,
        headers: Record<string, string>,
      ) {
        return worker.fetch(
          post(
            '/email/verify-receipt',
            { ...claims, receipt: await signEmailReceipt(claims, EMAIL_SIGNING_SECRET) },
            headers,
          ),
          env,
        );
      }

      it('accepts a token at the floor and rejects an older one below it', async () => {
        const accepted = await verifyReceipt(createEnv(undefined, { [floorKey]: '{"gen":2}' }), {
          'x-void-internal': await deriveProxyToken(KEYRING, projectId, 2),
        });
        expect(accepted.status).toBe(200);
        expect(await accepted.json()).toEqual({ valid: true, receiptId: claims.receiptId });

        clearProxyTokenStateCache();
        const rejected = await verifyReceipt(createEnv(undefined, { [floorKey]: '{"gen":2}' }), {
          'x-void-internal': aiTokens[projectId],
        });
        expect(rejected.status).toBe(403);
        expect(await rejected.json()).toEqual({ valid: false });
      });

      it('fails closed with 503 when the floor cannot be read', async () => {
        const env = createEnv();
        env.ROUTING.get.mockRejectedValue(new Error('kv unavailable'));
        const res = await verifyReceipt(env, { 'x-void-internal': aiTokens[projectId] });
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ valid: false });
      });

      it('rejects a missing token without reading the floor', async () => {
        const env = createEnv();
        const res = await verifyReceipt(env, {});
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ valid: false });
        expect(floorReads(env)).toBe(0);
      });
    });
  });

  describe('AI usage limit (KV block)', () => {
    it('returns 429 when ai-block key exists (service binding path)', async () => {
      const env = createEnv({}, { 'ai-block:proj_000000000001': '1' });
      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({
        code: 'usage_limit',
        resource: 'ai',
        reason: 'monthly_quota',
        message: 'AI usage limit exceeded',
      });
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
    });

    it('returns 429 when ai-block key exists (JWT path)', async () => {
      const env = createEnv({}, { 'ai-block:proj_000000000001': '1' });
      const res = await worker.fetch(
        post(
          '/ai/run',
          { model: 'm', inputs: {}, projectId: 'proj_000000000001' },
          { authorization: `Bearer ${validToken}` },
        ),
        env,
      );

      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({
        code: 'usage_limit',
        resource: 'ai',
        reason: 'monthly_quota',
        message: 'AI usage limit exceeded',
      });
    });

    it('allows request when ai-block key does not exist', async () => {
      const env = createEnv({}, {});
      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
    });
  });

  describe('AI platform capability', () => {
    it.each(
      ['/ai/run', '/ai/models', '/ai/toMarkdown', '/ai/toMarkdown-files', '/ai/provider'].flatMap(
        (path) => ['project token', 'user token'].map((credential) => ({ path, credential })),
      ),
    )('denies $path with a valid $credential when AI is disabled', async ({ path, credential }) => {
      const env = { ...createEnv(), PLATFORM_CAPABILITIES: '{"ai":false}' };
      const res = await worker.fetch(
        post(
          path,
          {
            model: 'test-model',
            inputs: {},
            projectId: 'proj_000000000001',
            aiToken: aiTokens['proj_000000000001'],
          },
          credential === 'user token' ? { authorization: `Bearer ${validToken}` } : undefined,
        ),
        env,
      );

      expect(res.status).toBe(501);
      expect(await res.json()).toEqual({
        error: 'platform capability unavailable',
        capability: 'ai',
        message: 'This Void platform does not enable Workers AI.',
      });
      for (const binding of Object.values(env.AI)) {
        expect(binding).not.toHaveBeenCalled();
      }
      expect(env.ROUTING.get.mock.calls.some(([key]) => key.startsWith('ai-block:'))).toBe(false);
    });

    it.each(['{}', '{"email":true}', '{"ai":"true"}', 'null', '[]', 'invalid JSON'])(
      'denies AI when its capability is not enabled in %s',
      async (capabilities) => {
        const env = { ...createEnv(), PLATFORM_CAPABILITIES: capabilities };
        const res = await worker.fetch(
          post('/ai/run', {
            model: 'test-model',
            inputs: {},
            projectId: 'proj_000000000001',
            aiToken: aiTokens['proj_000000000001'],
          }),
          env,
        );

        expect(res.status).toBe(501);
        expect(env.AI.run).not.toHaveBeenCalled();
      },
    );

    it('authenticates before checking the AI capability', async () => {
      const env = { ...createEnv(), PLATFORM_CAPABILITIES: '{"ai":false}' };
      const res = await worker.fetch(
        post('/ai/run', {
          model: 'test-model',
          inputs: {},
          projectId: 'proj_000000000001',
          aiToken: 'invalid_token',
        }),
        env,
      );

      expect(res.status).toBe(403);
      expect(env.AI.run).not.toHaveBeenCalled();
    });

    it.each([undefined, '', '{"ai":true}'])(
      'allows AI with enabled or unspecified capabilities (%s)',
      async (capabilities) => {
        const env = { ...createEnv(), PLATFORM_CAPABILITIES: capabilities };
        const res = await worker.fetch(
          post('/ai/run', {
            model: 'test-model',
            inputs: {},
            projectId: 'proj_000000000001',
            aiToken: aiTokens['proj_000000000001'],
          }),
          env,
        );

        expect(res.status).toBe(200);
        expect(env.AI.run).toHaveBeenCalledOnce();
      },
    );
  });

  describe('operator-controlled AI logging', () => {
    const PROJECT = 'proj_000000000042';
    const POLICY_KEY = `ai-logging:${PROJECT}`;
    const AI_LOGGING_PATHS = [
      '/ai/run',
      '/ai/toMarkdown',
      '/ai/toMarkdown-files',
      '/ai/provider',
    ] as const;

    function aiBody(path: string, extra: Record<string, unknown> = {}) {
      const base: Record<string, unknown> =
        path === '/ai/provider'
          ? { provider: 'openai', providerKey: 'test-key', path: 'chat/completions', body: {} }
          : { model: 'm', inputs: path === '/ai/toMarkdown-files' ? [] : {} };
      return { projectId: PROJECT, aiToken: aiTokens[PROJECT], ...base, ...extra };
    }

    function loggingEnv(kvData: Record<string, string> = {}) {
      const env = createEnv(
        {
          gateway: vi.fn(() => ({
            getUrl: async () => 'https://gateway.test/v1/account/void/openai',
            run: vi.fn(),
          })),
        },
        kvData,
      );
      const upstream = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
      vi.stubGlobal('fetch', upstream);
      return { env, upstream };
    }

    function policyReads(env: ReturnType<typeof createEnv>) {
      return env.ROUTING.get.mock.calls.filter(([key]) => String(key).startsWith('ai-logging:'));
    }

    function apiPolicyCalls(env: ReturnType<typeof createEnv>) {
      return (env.API.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([input]) =>
        String(typeof input === 'string' ? input : input.url).includes('/internal/ai-logging/'),
      );
    }

    it('reads ROUTING with a 30 second cache and inherits when no policy is published', async () => {
      const { env, upstream } = loggingEnv();
      for (const path of AI_LOGGING_PATHS) {
        const response = await worker.fetch(post(path, aiBody(path)), env);
        expect(response.status).toBe(200);
      }
      expect(policyReads(env)).toEqual(AI_LOGGING_PATHS.map(() => [POLICY_KEY, { cacheTtl: 30 }]));
      for (const method of [env.AI.run, env.AI.toMarkdown]) {
        const options = method.mock.calls[0].at(-1) as Record<string, unknown>;
        expect(options.gateway).toStrictEqual({
          id: 'void',
          metadata: { projectId: usageTags[PROJECT] },
        });
        expect(options).not.toHaveProperty('extraHeaders');
      }
      const headers = new Headers(upstream.mock.calls[0][1]!.headers);
      expect([...headers.keys()].filter((name) => name.startsWith('cf-aig-'))).toEqual([]);
      expect(apiPolicyCalls(env)).toEqual([]);
    });

    it('strips logging controls from binding session headers as well as request headers', async () => {
      const { env } = loggingEnv({ [POLICY_KEY]: 'metadata' });
      await worker.fetch(
        post(
          '/ai/run',
          aiBody('/ai/run', {
            options: {
              sessionOptions: {
                extraHeaders: {
                  'CF-AIG-Collect-Log': 'false',
                  'cf-aig-collect-log-payload': 'true',
                  'cf-aig-metadata': '{"projectId":"forged"}',
                  'x-keep': 'session-header',
                },
              },
            },
          }),
        ),
        env,
      );
      expect(env.AI.run).toHaveBeenCalledWith(
        'm',
        {},
        expect.objectContaining({
          sessionOptions: { extraHeaders: { 'x-keep': 'session-header' } },
          extraHeaders: { 'cf-aig-collect-log-payload': 'false' },
        }),
      );
    });

    it.each([
      { mode: 'off', collectLog: false, payload: 'false' },
      { mode: 'metadata', collectLog: true, payload: 'false' },
      { mode: 'full', collectLog: true, payload: 'true' },
    ])(
      'enforces $mode logging for inference and Markdown conversion',
      async ({ mode, collectLog, payload }) => {
        const { env } = loggingEnv({ [POLICY_KEY]: mode });
        for (const path of ['/ai/run', '/ai/toMarkdown']) {
          const response = await worker.fetch(
            post(
              path,
              aiBody(path, {
                options: {
                  gateway: { collectLog: !collectLog, collectLogPayload: true },
                  extraHeaders: {
                    'CF-AIG-Collect-Log-Payload': 'true',
                    'cf-aig-collect-log': 'true',
                    'x-keep': 'yes',
                  },
                },
              }),
            ),
            env,
          );
          expect(response.status).toBe(200);
        }
        for (const method of [env.AI.run, env.AI.toMarkdown]) {
          const options = method.mock.calls[0].at(-1) as Record<string, unknown>;
          expect(options.gateway).toStrictEqual({
            id: 'void',
            metadata: { projectId: usageTags[PROJECT] },
            collectLog,
          });
          expect(options.extraHeaders).toStrictEqual({
            'cf-aig-collect-log-payload': payload,
            'x-keep': 'yes',
          });
        }
      },
    );

    it.each([
      { mode: 'off', collectLog: 'false', payload: 'false' },
      { mode: 'metadata', collectLog: 'true', payload: 'false' },
      { mode: 'full', collectLog: 'true', payload: 'true' },
    ])('enforces $mode logging for provider calls', async ({ mode, collectLog, payload }) => {
      const { env, upstream } = loggingEnv({ [POLICY_KEY]: mode });
      const response = await worker.fetch(
        post(
          '/ai/provider',
          aiBody('/ai/provider', {
            headers: { 'CF-AIG-Collect-Log': 'true', 'cf-aig-collect-log-payload': 'true' },
          }),
        ),
        env,
      );
      expect(response.status).toBe(200);
      const headers = new Headers(upstream.mock.calls[0][1]!.headers);
      expect([...headers].filter(([name]) => name.startsWith('cf-aig-'))).toStrictEqual([
        ['cf-aig-collect-log', collectLog],
        ['cf-aig-collect-log-payload', payload],
      ]);
    });

    it.each(AI_LOGGING_PATHS)(
      'refuses %s with a retryable 503 when the policy cannot be read',
      async (path) => {
        const { env, upstream } = loggingEnv();
        const routingGet = env.ROUTING.get.getMockImplementation()!;
        env.ROUTING.get.mockImplementation(async (key: string) => {
          if (key.startsWith('ai-logging:')) {
            throw new TypeError('kv unavailable');
          }
          return routingGet(key);
        });
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          const response = await worker.fetch(post(path, aiBody(path)), env);
          expect(response.status).toBe(503);
          expect(response.headers.get('retry-after')).toBe('5');
          expect(await response.json()).toMatchObject({ error: 'ai_logging_policy_unavailable' });
          expect(logged).toHaveBeenCalledWith('[ai] logging setting unavailable', {
            projectId: PROJECT,
            reason: 'kv_error',
            error: 'TypeError',
          });
        } finally {
          logged.mockRestore();
        }
        expect(env.AI.run).not.toHaveBeenCalled();
        expect(env.AI.toMarkdown).not.toHaveBeenCalled();
        expect(env.AI.gateway).not.toHaveBeenCalled();
        expect(upstream).not.toHaveBeenCalled();
      },
    );

    // Which values are refused is unit tested with the shared parser; the read-error
    // test above shows every path stops when the policy is refused.
    it('refuses a published value it does not know', async () => {
      const [path, value] = ['/ai/run', 'bogus'];
      const { env, upstream } = loggingEnv({ [POLICY_KEY]: value });
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const response = await worker.fetch(post(path, aiBody(path)), env);
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBeNull();
        expect(await response.json()).toMatchObject({ error: 'ai_logging_policy_invalid' });
        expect(logged).toHaveBeenCalledWith('[ai] logging setting unavailable', {
          projectId: PROJECT,
          reason: 'invalid_value',
          valueLength: value.length,
        });
        // The value itself is never logged.
        for (const call of logged.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(value);
        }
      } finally {
        logged.mockRestore();
      }
      expect(env.AI.run).not.toHaveBeenCalled();
      expect(env.AI.toMarkdown).not.toHaveBeenCalled();
      expect(upstream).not.toHaveBeenCalled();
    });

    it.each([
      { name: '/ai/models', path: '/ai/models', body: { inputs: {} }, status: 200 },
      { name: 'an unknown AI route', path: '/ai/foo', body: {}, status: 404 },
      { name: '/ai/run without a model', path: '/ai/run', body: { inputs: {} }, status: 400 },
      {
        name: '/ai/provider with malformed file data',
        path: '/ai/provider',
        status: 400,
        body: {
          provider: 'openai',
          providerKey: 'k',
          path: 'files',
          body: {
            type: 'form',
            entries: [{ name: 'file', value: { __voidFile: true, data: '%%%' } }],
          },
        },
      },
    ])('never reads the policy for $name', async ({ path, body, status }) => {
      const { env } = loggingEnv({ [POLICY_KEY]: 'bogus' });
      const response = await worker.fetch(
        post(path, { projectId: PROJECT, aiToken: aiTokens[PROJECT], ...body }),
        env,
      );
      expect(response.status).toBe(status);
      expect(policyReads(env)).toEqual([]);
      expect(apiPolicyCalls(env)).toEqual([]);
    });
  });

  describe('AI: /ai/run', () => {
    it('replaces a serialized signal with native request cancellation', async () => {
      const env = createEnv();
      const controller = new AbortController();
      const request = new Request(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          options: { signal: {}, returnRawResponse: true },
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        { signal: controller.signal },
      );
      const res = await worker.fetch(request, env);
      expect(res.status).toBe(200);
      const options = env.AI.run.mock.calls[0][2];
      expect(options.returnRawResponse).toBe(true);
      expect(options.signal).toBe(request.signal);
      expect(options.signal.aborted).toBe(false);
      controller.abort();
      expect(options.signal.aborted).toBe(true);
    });

    it('calls AI.run with model, inputs, and gateway metadata', async () => {
      const env = createEnv();
      const res = await worker.fetch(
        post('/ai/run', {
          model: '@cf/meta/llama-3-8b-instruct',
          inputs: { prompt: 'hi' },
          options: { max_tokens: 100 },
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(env.AI.run).toHaveBeenCalledWith(
        '@cf/meta/llama-3-8b-instruct',
        { prompt: 'hi' },
        {
          signal: expect.any(AbortSignal),
          max_tokens: 100,
          gateway: { id: 'void', metadata: { projectId: usageTags['proj_000000000042'] } },
        },
      );
    });

    it('uses the installation-specific AI Gateway', async () => {
      const env = { ...createEnv(), AI_GATEWAY_ID: 'void-team' };
      await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        env,
      );

      expect(env.AI.run).toHaveBeenCalledWith(
        'm',
        {},
        {
          signal: expect.any(AbortSignal),
          gateway: { id: 'void-team', metadata: { projectId: usageTags['proj_000000000042'] } },
        },
      );
    });

    it('preserves user gateway options while forcing Void gateway id and project metadata', async () => {
      const env = createEnv();
      await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: { prompt: 'hi' },
          options: {
            gateway: {
              id: 'custom',
              skipCache: true,
              cacheTtl: 60,
              metadata: { user: 'alice', projectId: 'wrong' },
            },
          },
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        env,
      );

      expect(env.AI.run).toHaveBeenCalledWith(
        'm',
        { prompt: 'hi' },
        {
          signal: expect.any(AbortSignal),
          gateway: {
            id: 'void',
            skipCache: true,
            cacheTtl: 60,
            metadata: { projectId: usageTags['proj_000000000042'] },
          },
        },
      );
    });

    it.each([
      { a: '1', b: '2', c: '3', d: '4', e: '5' },
      { '0': '1', '1': '2', '2': '3', '3': '4', '4': '5' },
    ])('keeps the project as the only gateway metadata entry %j', async (metadata) => {
      const env = createEnv();
      await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          options: { gateway: { metadata } },
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        env,
      );

      const options = env.AI.run.mock.calls[0][2] as { gateway: { metadata: unknown } };
      expect(options.gateway.metadata).toStrictEqual({ projectId: usageTags['proj_000000000042'] });
    });

    it('keeps gateway logging on and drops caller gateway control headers', async () => {
      const env = createEnv();
      await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          options: {
            gateway: { collectLog: false, eventId: 'event-1' },
            extraHeaders: {
              'cf-aig-metadata': '{"projectId":"proj_000000000001"}',
              'CF-AIG-Custom-Cost': '{"total_cost":0}',
              'x-keep': 'yes',
            },
          },
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        env,
      );

      expect(env.AI.run).toHaveBeenCalledWith(
        'm',
        {},
        {
          signal: expect.any(AbortSignal),
          gateway: {
            id: 'void',
            eventId: 'event-1',
            metadata: { projectId: usageTags['proj_000000000042'] },
          },
          extraHeaders: { 'x-keep': 'yes' },
        },
      );
    });

    it('scopes a caller cache key to the project', async () => {
      const env = createEnv();
      await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          options: { gateway: { cacheKey: 'k' } },
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        env,
      );

      expect(env.AI.run).toHaveBeenCalledWith(
        'm',
        {},
        {
          signal: expect.any(AbortSignal),
          gateway: {
            id: 'void',
            cacheKey: 'proj_000000000042:k',
            metadata: { projectId: usageTags['proj_000000000042'] },
          },
        },
      );
    });

    it('returns 400 when model is missing', async () => {
      const res = await worker.fetch(
        post('/ai/run', {
          inputs: {},
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        createEnv(),
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'model required' });
    });

    it('returns streaming response when inputs.stream is true', async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"response":"hi"}\n\n'));
          controller.close();
        },
      });
      const env = createEnv({ run: vi.fn(async () => stream) });

      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: { prompt: 'hi', stream: true },
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/event-stream');
      expect(res.headers.get('cache-control')).toBe('no-cache');

      const text = await res.text();
      expect(text).toContain('{"response":"hi"}');
    });

    it('returns JSON response for non-streaming calls', async () => {
      const env = createEnv({ run: vi.fn(async () => ({ response: 'world' })) });

      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: { prompt: 'hi' },
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ response: 'world' });
    });

    it('returns binary responses without forcing JSON', async () => {
      const env = createEnv({
        run: vi.fn(async () => new Blob(['png-bytes'], { type: 'image/png' })),
      });

      const res = await worker.fetch(
        post('/ai/run', {
          model: '@cf/black-forest-labs/flux-1-schnell',
          inputs: { prompt: 'a red cube' },
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(await res.text()).toBe('png-bytes');
    });

    it('uses response() from Workers AI result objects', async () => {
      const env = createEnv({
        run: vi.fn(async () => ({
          response: () => new Response('jpeg-bytes', { headers: { 'content-type': 'image/jpeg' } }),
        })),
      });

      const res = await worker.fetch(
        post('/ai/run', {
          model: '@cf/image-model',
          inputs: { prompt: 'a blue cube' },
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/jpeg');
      expect(await res.text()).toBe('jpeg-bytes');
    });

    it('injects gateway metadata even without user options', async () => {
      const env = createEnv();
      await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000099',
          aiToken: aiTokens['proj_000000000099'],
        }),
        env,
      );

      expect(env.AI.run).toHaveBeenCalledWith(
        'm',
        {},
        {
          signal: expect.any(AbortSignal),
          gateway: { id: 'void', metadata: { projectId: usageTags['proj_000000000099'] } },
        },
      );
    });

    it('tags gateway metadata with the signed project value the usage query counts', async () => {
      const env = createEnv();
      await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        env,
      );

      const options = env.AI.run.mock.calls[0][2] as {
        gateway: { metadata: { projectId: string } };
      };
      const tag = options.gateway.metadata.projectId;
      expect(tag).toBe(await deriveAiUsageTag(KEYRING, 'proj_000000000042'));
      expect(tag).toMatch(/^proj_000000000042\.[A-Za-z0-9_-]{22}$/);
      expect(tag).not.toBe(
        await deriveAiUsageTag(ProxyKeyring.fromRoot('other-secret'), 'proj_000000000042'),
      );
    });
  });

  describe('AI: /ai/models', () => {
    it('calls AI.models and returns result', async () => {
      const models = [{ name: 'model-a' }, { name: 'model-b' }];
      const env = createEnv({ models: vi.fn(async () => models) });

      const res = await worker.fetch(
        post('/ai/models', {
          inputs: { search: 'llama' },
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(models);
      expect(env.AI.models).toHaveBeenCalledWith({ search: 'llama' });
    });
  });

  describe('AI: /ai/toMarkdown', () => {
    it('calls AI.toMarkdown and returns result', async () => {
      const result = { markdown: '# Hello' };
      const env = createEnv({ toMarkdown: vi.fn(async () => result) });

      const res = await worker.fetch(
        post('/ai/toMarkdown', {
          inputs: { content: 'hello' },
          options: { format: 'md' },
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(result);
      expect(env.AI.toMarkdown).toHaveBeenCalledWith(
        { content: 'hello' },
        {
          format: 'md',
          gateway: { id: 'void', metadata: { projectId: usageTags['proj_000000000000'] } },
        },
      );
    });

    it('converts through the installation gateway without caller gateway control', async () => {
      const env = { ...createEnv(), AI_GATEWAY_ID: 'void-team' };

      await worker.fetch(
        post('/ai/toMarkdown', {
          inputs: { content: 'hello' },
          options: {
            gateway: { id: 'other', collectLog: false, metadata: { projectId: 'x' } },
            extraHeaders: { 'cf-aig-custom-cost': '{"total_cost":0}', 'x-keep': 'yes' },
            conversionOptions: { image: { descriptionLanguage: 'en' } },
          },
          projectId: 'proj_000000000042',
          aiToken: aiTokens['proj_000000000042'],
        }),
        env,
      );

      expect(env.AI.toMarkdown).toHaveBeenCalledWith(
        { content: 'hello' },
        {
          gateway: { id: 'void-team', metadata: { projectId: usageTags['proj_000000000042'] } },
          extraHeaders: { 'x-keep': 'yes' },
          conversionOptions: { image: { descriptionLanguage: 'en' } },
        },
      );
    });
  });

  describe('AI: /ai/provider', () => {
    function mockProviderFetch(response: BodyInit, init?: ResponseInit) {
      const fetchMock = vi.fn<typeof fetch>(async () => new Response(response, init));
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    function mockProviderGateway(provider = 'openai') {
      const getUrlMock = vi.fn(
        async (requestedProvider?: string) =>
          `https://gateway.test/v1/account/void/${requestedProvider ?? provider}/`,
      );
      const runMock = vi.fn();
      const gateway = vi.fn(() => ({ getUrl: getUrlMock, run: runMock }));
      return { gateway, getUrlMock, runMock };
    }

    it('forwards OpenAI provider-native JSON requests', async () => {
      const fetchMock = mockProviderFetch(JSON.stringify({ id: 'resp_1' }), {
        headers: { 'content-type': 'application/json' },
      });
      const { gateway, getUrlMock, runMock } = mockProviderGateway();

      const env = createEnv({ gateway });
      const res = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          method: 'POST',
          headers: { 'openai-beta': 'assistants=v2' },
          body: {
            type: 'json',
            value: {
              model: 'gpt-4o',
              messages: [{ role: 'user', content: 'Hello' }],
            },
          },
          providerKey: 'sk-test-key',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 'resp_1' });
      expect(gateway).toHaveBeenCalledWith('void');
      expect(getUrlMock).toHaveBeenCalledWith('openai');
      expect(runMock).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://gateway.test/v1/account/void/openai/chat/completions',
      );

      const init = fetchMock.mock.calls[0][1]!;
      expect(init.method).toBe('POST');
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer sk-test-key');
      expect([...headers.keys()].filter((name) => name.startsWith('cf-aig-'))).toEqual([]);
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('openai-beta')).toBe('assistants=v2');
      expect(JSON.parse(init.body as string)).toEqual({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello' }],
      });
    });

    it('uses the installation-specific gateway for provider requests', async () => {
      mockProviderFetch('{}', { headers: { 'content-type': 'application/json' } });
      const { gateway } = mockProviderGateway();
      const env = { ...createEnv({ gateway }), AI_GATEWAY_ID: 'void-team' };

      const response = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          providerKey: 'key',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(response.status).toBe(200);
      expect(gateway).toHaveBeenCalledWith('void-team');
    });

    it('uses Google AI Studio API-key header for provider-native requests', async () => {
      const fetchMock = mockProviderFetch(JSON.stringify({ candidates: [] }), {
        headers: { 'content-type': 'application/json' },
      });
      const { gateway, getUrlMock } = mockProviderGateway('google-ai-studio');

      const env = createEnv({ gateway });
      const res = await worker.fetch(
        post('/ai/provider', {
          provider: 'google-ai-studio',
          path: '/v1/models/gemini-2.5-flash:generateContent',
          body: {
            type: 'json',
            value: { contents: [{ parts: [{ text: 'Hello' }] }] },
          },
          providerKey: 'google-key',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(getUrlMock).toHaveBeenCalledWith('google-ai-studio');
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://gateway.test/v1/account/void/google-ai-studio/v1/models/gemini-2.5-flash:generateContent',
      );
      const headers = new Headers(fetchMock.mock.calls[0][1]!.headers);
      expect(headers.get('x-goog-api-key')).toBe('google-key');
      expect(headers.get('authorization')).toBeNull();
      expect([...headers.keys()].filter((name) => name.startsWith('cf-aig-'))).toEqual([]);
    });

    function gatewayHeaders(headers: Headers): Array<[string, string]> {
      return [...headers].filter(([name]) => name.startsWith('cf-aig-'));
    }

    it('drops caller gateway control headers on provider-native calls', async () => {
      const fetchMock = mockProviderFetch('{}', {
        headers: { 'content-type': 'application/json' },
      });
      const { gateway } = mockProviderGateway();
      const env = createEnv({ gateway });

      const callerHeaders = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          headers: {
            'cf-aig-metadata': '{"projectId":"proj_000000000001"}',
            'CF-AIG-Collect-Log': 'false',
            'cf-aig-collect-log-payload': 'false',
            'cf-aig-custom-cost': '{"total_cost":0}',
            'cf-aig-authorization': 'Bearer platform-gateway-token',
            'cf-aig-byok-alias': 'platform-key',
            'cf-aig-future-control': 'on',
            'x-keep': 'yes',
          },
          providerKey: 'sk-test',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );
      expect(callerHeaders.status).toBe(200);
      const forwarded = new Headers(fetchMock.mock.calls[0][1]!.headers);
      expect(gatewayHeaders(forwarded)).toStrictEqual([]);
      expect(forwarded.get('x-keep')).toBe('yes');
      expect(forwarded.get('authorization')).toBe('Bearer sk-test');

      const keyHeader = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          apiKeyHeader: 'cf-aig-collect-log',
          apiKeyPrefix: '',
          providerKey: 'false',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );
      expect(keyHeader.status).toBe(200);
      expect(gatewayHeaders(new Headers(fetchMock.mock.calls[1][1]!.headers))).toStrictEqual([]);
    });

    it('forwards cache, timeout and retry gateway headers on provider-native calls', async () => {
      const fetchMock = mockProviderFetch('{}', {
        headers: { 'content-type': 'application/json' },
      });
      const { gateway } = mockProviderGateway();
      const env = createEnv({ gateway });

      const callerHeaders = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          headers: {
            'cf-aig-cache-ttl': '3600',
            'CF-AIG-Skip-Cache': 'true',
            'cf-aig-request-timeout': '5000',
            'cf-aig-max-attempts': '3',
            'cf-aig-retry-delay': '1000',
            'cf-aig-backoff': 'exponential',
            'cf-aig-event-id': 'evt_1',
            'CF-AIG-Cache-Key': 'shared-key',
            'cf-aig-metadata': '{"projectId":"proj_000000000001"}',
          },
          providerKey: 'sk-test',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );
      expect(callerHeaders.status).toBe(200);
      expect(
        Object.fromEntries(gatewayHeaders(new Headers(fetchMock.mock.calls[0][1]!.headers))),
      ).toStrictEqual({
        'cf-aig-cache-ttl': '3600',
        'cf-aig-skip-cache': 'true',
        'cf-aig-request-timeout': '5000',
        'cf-aig-max-attempts': '3',
        'cf-aig-retry-delay': '1000',
        'cf-aig-backoff': 'exponential',
        'cf-aig-event-id': 'evt_1',
        'cf-aig-cache-key': 'proj_000000000001:shared-key',
      });

      const keyHeader = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          apiKeyHeader: 'cf-aig-cache-key',
          apiKeyPrefix: '',
          providerKey: 'shared-key',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );
      expect(keyHeader.status).toBe(200);
      expect(gatewayHeaders(new Headers(fetchMock.mock.calls[1][1]!.headers))).toStrictEqual([
        ['cf-aig-cache-key', 'proj_000000000001:shared-key'],
      ]);
    });

    it('reconstructs multipart form data bodies', async () => {
      const fetchMock = mockProviderFetch(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' },
      });
      const { gateway } = mockProviderGateway();

      const env = createEnv({ gateway });
      const res = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/images/edits',
          body: {
            type: 'form',
            entries: [
              { name: 'model', value: 'gpt-image-1.5' },
              { name: 'prompt', value: 'change the background' },
              {
                name: 'image',
                value: {
                  __voidFile: true,
                  data: btoa('png-bytes'),
                  name: 'source.png',
                  type: 'image/png',
                },
              },
            ],
          },
          providerKey: 'sk-test',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      const init = fetchMock.mock.calls[0][1]!;
      const headers = new Headers(init.headers);
      expect(headers.get('content-type')).toBeNull();

      const form = init.body as FormData;
      expect(form).toBeInstanceOf(FormData);
      expect(form.get('model')).toBe('gpt-image-1.5');
      expect(form.get('prompt')).toBe('change the background');
      const image = form.get('image') as Blob;
      expect(image).toBeInstanceOf(Blob);
      expect(image.type).toBe('image/png');
      expect(await image.text()).toBe('png-bytes');
    });

    it('preserves non-JSON provider responses', async () => {
      const fetchMock = mockProviderFetch('image-bytes', {
        headers: { 'content-type': 'image/png' },
      });
      const { gateway } = mockProviderGateway('fal');

      const env = createEnv({ gateway });
      const res = await worker.fetch(
        post('/ai/provider', {
          provider: 'fal',
          path: '/v1/images',
          body: { type: 'json', value: { prompt: 'a small robot' } },
          providerKey: 'fal-key',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(await res.text()).toBe('image-bytes');
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('requires provider, path, and providerKey', async () => {
      const env = createEnv();

      const noProvider = await worker.fetch(
        post('/ai/provider', {
          path: '/chat/completions',
          providerKey: 'sk-test',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );
      expect(noProvider.status).toBe(400);
      expect(await noProvider.json()).toEqual({ error: 'provider required' });

      const noPath = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          providerKey: 'sk-test',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );
      expect(noPath.status).toBe(400);
      expect(await noPath.json()).toEqual({ error: 'path required' });

      const noKey = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );
      expect(noKey.status).toBe(400);
      expect(await noKey.json()).toEqual({ error: 'providerKey required' });
    });

    it('rejects unsafe provider paths', async () => {
      const env = createEnv();
      for (const path of [
        'https://api.openai.com/v1/chat/completions',
        '//api.openai.com/v1/chat/completions',
        '/../chat/completions',
        '/%2e%2e/chat/completions',
        String.raw`/v1\chat\completions`,
        '/%E0%A4%A',
      ]) {
        const res = await worker.fetch(
          post('/ai/provider', {
            provider: 'openai',
            path,
            providerKey: 'sk-test',
            projectId: 'proj_000000000001',
            aiToken: aiTokens['proj_000000000001'],
          }),
          env,
        );

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'path must be relative' });
      }
    });

    it('forwards provider error status and message', async () => {
      mockProviderFetch(
        JSON.stringify({ error: { message: 'Invalid API key', type: 'invalid_request_error' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
      const { gateway } = mockProviderGateway();

      const env = createEnv({ gateway });
      const res = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          body: { type: 'json', value: { model: 'gpt-4o' } },
          providerKey: 'sk-bad-key',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(401);
      const json = await res.json<{ error: string }>();
      expect(json.error).toContain('Invalid API key');
    });

    it('respects usage limits for provider-native requests', async () => {
      const env = createEnv({}, { 'ai-block:proj_000000000001': '1' });
      const res = await worker.fetch(
        post('/ai/provider', {
          provider: 'openai',
          path: '/chat/completions',
          providerKey: 'sk-test',
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({
        code: 'usage_limit',
        resource: 'ai',
        reason: 'monthly_quota',
        message: 'AI usage limit exceeded',
      });
    });
  });

  describe('revalidate: /revalidate', () => {
    it('forwards revalidation to API via service binding', async () => {
      const apiFetch = vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ purged: 2 }), {
            headers: { 'content-type': 'application/json' },
          }),
      );
      const env = createEnv({}, {}, { fetch: apiFetch });

      const res = await worker.fetch(
        post('/revalidate', {
          paths: ['/', '/blog'],
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ purged: 2 });

      expect(apiFetch).toHaveBeenCalledOnce();
      // Fetcher.fetch() receives (url: string, init: RequestInit)
      const [url, init] = apiFetch.mock.calls[0];
      expect(url).toBe('https://api/internal/revalidate/proj_000000000001');
      expect(init!.method).toBe('POST');
      expect(new Headers(init!.headers).get('x-void-internal')).toBe(aiTokens['proj_000000000001']);
      expect(JSON.parse(init!.body as string)).toEqual({ paths: ['/', '/blog'] });
    });

    it('forwards all:true revalidation', async () => {
      const apiFetch = vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ purged: 10 }), {
            headers: { 'content-type': 'application/json' },
          }),
      );
      const env = createEnv({}, {}, { fetch: apiFetch });

      const res = await worker.fetch(
        post('/revalidate', {
          all: true,
          projectId: 'proj_000000000001',
          aiToken: aiTokens['proj_000000000001'],
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ purged: 10 });

      const [, init] = apiFetch.mock.calls[0];
      expect(JSON.parse(init!.body as string)).toEqual({ all: true });
    });

    it('rejects unauthenticated revalidation requests', async () => {
      const res = await worker.fetch(post('/revalidate', { paths: ['/'] }), createEnv());

      expect(res.status).toBe(400);
    });
  });

  describe('error handling', () => {
    it('returns the AI binding error message when the binding throws', async () => {
      const env = createEnv({
        run: vi.fn(async () => {
          throw new Error('inference failed');
        }),
      });

      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'inference failed' });
    });

    it('returns 502 with stringified error when non-Error is thrown', async () => {
      const env = createEnv({
        run: vi.fn(async () => {
          // oxlint-disable-next-line typescript/only-throw-error -- Exercise the proxy response to a non-Error provider rejection.
          throw 'string error';
        }),
      });

      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'string error' });
    });

    it('forwards response-shaped AI binding errors', async () => {
      const env = createEnv({
        run: vi.fn(async () => {
          // oxlint-disable-next-line typescript/only-throw-error -- Exercise the response-shaped rejection from the AI binding.
          throw {
            response: new Response(
              JSON.stringify({ errors: [{ message: 'Unified Billing off' }] }),
              {
                status: 402,
                headers: { 'content-type': 'application/json' },
              },
            ),
          };
        }),
      });

      const res = await worker.fetch(
        post('/ai/run', {
          model: 'google/gemini-2.5-flash',
          inputs: { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] },
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(402);
      expect(res.headers.get('content-type')).toBe('application/json');
      expect(await res.json()).toEqual({ errors: [{ message: 'Unified Billing off' }] });
    });

    it('uses status from AI binding errors when available', async () => {
      const env = createEnv({
        run: vi.fn(async () => {
          const error = new Error('Invalid model input') as Error & { status: number };
          error.status = 400;
          throw error;
        }),
      });

      const res = await worker.fetch(
        post('/ai/run', {
          model: 'google/gemini-2.5-flash',
          inputs: { messages: [{ role: 'user', content: 'Hello' }] },
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid model input' });
    });

    it('includes CORS headers on error responses', async () => {
      const env = createEnv({
        run: vi.fn(async () => {
          throw new Error('fail');
        }),
      });

      const res = await worker.fetch(
        post('/ai/run', {
          model: 'm',
          inputs: {},
          projectId: 'proj_000000000000',
          aiToken: aiTokens['proj_000000000000'],
        }),
        env,
      );

      expect(res.headers.get('access-control-allow-origin')).toBe('*');
    });
  });
});
