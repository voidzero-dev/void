import { isRecord } from '@void/deploy-core';
import type { PrerenderBrowserCache } from './prerender-browser-cache.ts';
import type { PrerenderThrottleController } from './prerender-render.ts';
import { cfAccessHeaders } from './shared/cf-access.ts';

export const DEFAULT_CLOUDFLARE_API_BASE_URL = 'https://api.cloudflare.com/client/v4';
export const BROWSER_SHIM_WORKER_NAME = '__void_browser_shim';
export const BROWSER_SHIM_ENTRYPOINT = 'BrowserRunShim';

const DEFAULT_RATE_LIMIT_WAIT_MS = 10_000;
const MIN_RATE_LIMIT_WAIT_MS = 1000;
const MAX_RATE_LIMIT_WAIT_MS = 65_000;
const RATE_LIMIT_JITTER_MS = 250;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 6;

export type PrerenderBrowserBackend =
  | {
      kind: 'cloudflare';
      accountId: string;
      apiToken: string;
      apiBaseUrl?: string;
      authType?: 'oauth' | 'api_token';
    }
  | {
      kind: 'void-proxy';
      proxyUrl: string;
      token: string;
      projectId: string;
      accessEnv?: Record<string, unknown>;
    }
  | {
      kind: 'local';
    };

export type BrowserShimMode = 'local' | 'remote' | 'lazy';

export type BrowserHostBridgeOptions = {
  backend:
    | PrerenderBrowserBackend
    | (() => PrerenderBrowserBackend | Promise<PrerenderBrowserBackend>);
  cache?: PrerenderBrowserCache;
  throttle?: PrerenderThrottleController;
  onWarning?: (message: string) => void;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxRateLimitRetries?: number;
};

function cacheBackendKey(backend: PrerenderBrowserBackend): string {
  switch (backend.kind) {
    case 'cloudflare':
      return 'remote-cloudflare';
    case 'void-proxy':
      return 'remote-void';
    case 'local':
      return 'local-chromium';
  }
}

export type CloudflareBrowserRestRequest = {
  url: string;
  body: Record<string, unknown>;
};

export type PrerenderBrowserBridgeStats = {
  cacheHits: number;
  cacheMisses: number;
  rateLimitRetries: number;
};

export type PrerenderBrowserHostHandler = {
  handle: (request: Request) => Promise<Response>;
  stats: PrerenderBrowserBridgeStats;
};

/**
 * Build the Cloudflare Browser Rendering REST API URL and body from Quick Action
 * arguments, lifting `cacheTTL` and `browser` to query parameters as required
 * by `POST /accounts/{accountId}/browser-rendering/{action}`.
 */
export function buildCloudflareBrowserRestRequest(
  accountId: string,
  action: string,
  options: Record<string, unknown>,
  apiBaseUrl: string = DEFAULT_CLOUDFLARE_API_BASE_URL,
): CloudflareBrowserRestRequest {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const url = new URL(
    `${base}/accounts/${encodeURIComponent(accountId)}/browser-rendering/${encodeURIComponent(action)}`,
  );
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined) {
      continue;
    }
    if (key === 'cacheTTL' || key === 'browser') {
      url.searchParams.set(key, String(value));
    } else {
      body[key] = value;
    }
  }
  return { url: url.toString(), body };
}

function browserJsonError(status: number, message: string): Response {
  return Response.json({ success: false, errors: [{ message }] }, { status });
}

function decodedResponseHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  return headers;
}

function parseJsonBody(text: string): Record<string, unknown> | null {
  if (!text) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const QUOTA_EXHAUSTION_PATTERN =
  /\b(?:daily|monthly)\s+(?:quota|limit)\b|\bbrowser\s+time\s+limit\s+exceeded\b|\blimit\s+exceeded\s+for\s+today\b/i;

function isQuotaExhaustionError(body: unknown): boolean {
  if (!isRecord(body)) {
    return false;
  }
  if (body.code === 'usage_limit' && body.reason === 'monthly_quota') {
    return true;
  }
  if (typeof body.message === 'string' && QUOTA_EXHAUSTION_PATTERN.test(body.message)) {
    return true;
  }
  if (Array.isArray(body.errors)) {
    for (const item of body.errors) {
      if (
        isRecord(item) &&
        typeof item.message === 'string' &&
        QUOTA_EXHAUSTION_PATTERN.test(item.message)
      ) {
        return true;
      }
    }
  }
  return false;
}

function computeRateLimitWaitMs(response: Response, body: unknown, nowMs: number): number {
  if (isRecord(body) && typeof body.retryAt === 'string') {
    const targetMs = Date.parse(body.retryAt);
    if (Number.isFinite(targetMs)) {
      const delta = targetMs - nowMs + RATE_LIMIT_JITTER_MS;
      return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(MIN_RATE_LIMIT_WAIT_MS, delta));
    }
  }
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    if (/^\d+$/.test(trimmed)) {
      const delta = Number(trimmed) * 1000 + RATE_LIMIT_JITTER_MS;
      return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(MIN_RATE_LIMIT_WAIT_MS, delta));
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      const delta = parsedDate - nowMs + RATE_LIMIT_JITTER_MS;
      return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(MIN_RATE_LIMIT_WAIT_MS, delta));
    }
  }
  return DEFAULT_RATE_LIMIT_WAIT_MS;
}

const LOCAL_FALLBACK_HEADER = 'x-void-browser-fallback';
const REMOTE_SESSION_MESSAGE =
  'Browser Sessions (Puppeteer/Playwright) are not available during remote Browser Run prerendering. Use quickAction() / void/image, or set VOID_BROWSER_REMOTE=never to prerender with local Chromium.';
const BROWSER_SESSION_METHODS = [
  'acquire',
  'launch',
  'connectSession',
  'getLiveView',
  'listSessions',
  'history',
  'limits',
  'getSession',
  'closeSession',
  'script',
  'sessions',
] as const;

/**
 * Create the tiny Miniflare `WorkerEntrypoint` module that exposes `.quickAction()`
 * on the app Worker's `BROWSER` binding and delegates to the Node host handler.
 */
export function createBrowserShimWorkerScript(
  mode: BrowserShimMode,
  options?: { maxLocalConcurrency?: number },
): string {
  const maxLocalConcurrency = Math.max(1, Math.floor(options?.maxLocalConcurrency ?? 4));
  const remoteSessionErrorLines = [
    '    return Response.json(',
    '      {',
    '        success: false,',
    `        errors: [{ message: ${JSON.stringify(REMOTE_SESSION_MESSAGE)} }],`,
    '      },',
    '      { status: 501 },',
    '    );',
  ];

  const localSemaphoreLines = [
    `const MAX_LOCAL_CONCURRENCY = ${maxLocalConcurrency};`,
    'let activeLocal = 0;',
    'const localWaiters = [];',
    'async function withLocalSlot(fn) {',
    '  if (activeLocal >= MAX_LOCAL_CONCURRENCY) {',
    '    await new Promise((resolve) => { localWaiters.push(resolve); });',
    '  }',
    '  activeLocal++;',
    '  try {',
    '    return await fn();',
    '  } finally {',
    '    activeLocal--;',
    '    const next = localWaiters.shift();',
    '    if (next) next();',
    '  }',
    '}',
  ];

  const runLocalQuickActionLines = [
    '    const localResult = await withLocalSlot(async () => {',
    '      const response = await this.env.LOCAL_BROWSER.quickAction(action, options);',
    '      if (!response.ok) {',
    '        return { response };',
    '      }',
    '      const bytes = new Uint8Array(await response.arrayBuffer());',
    '      return { response, bytes };',
    '    });',
    '    if (localResult.bytes) {',
    '      const { response, bytes } = localResult;',
    '      const contentType = response.headers.get("content-type") ?? "";',
    '      const metaBytes = new TextEncoder().encode(JSON.stringify({ action, options, contentType }));',
    '      const framed = new Uint8Array(4 + metaBytes.byteLength + bytes.byteLength);',
    '      new DataView(framed.buffer).setUint32(0, metaBytes.byteLength, false);',
    '      framed.set(metaBytes, 4);',
    '      framed.set(bytes, 4 + metaBytes.byteLength);',
    '      await this.env.HOST.fetch("http://void-browser-host/cache-set", {',
    '        method: "POST",',
    '        headers: { "content-type": "application/octet-stream" },',
    '        body: framed,',
    '      }).catch(() => {});',
    '      const headers = new Headers(response.headers);',
    '      headers.delete("content-encoding");',
    '      headers.delete("content-length");',
    '      headers.delete("transfer-encoding");',
    '      return new Response(bytes, { status: response.status, headers });',
    '    }',
    '    return localResult.response;',
  ];

  if (mode === 'remote') {
    const remoteSessionMethodLines = BROWSER_SESSION_METHODS.flatMap((method) => [
      `  async ${method}() {`,
      `    throw new Error(${JSON.stringify(REMOTE_SESSION_MESSAGE)});`,
      '  }',
    ]);
    return [
      'import { WorkerEntrypoint } from "cloudflare:workers";',
      'export class BrowserRunShim extends WorkerEntrypoint {',
      '  async quickAction(action, options) {',
      '    return this.env.HOST.fetch("http://void-browser-host/quick-action", {',
      '      method: "POST",',
      '      headers: { "content-type": "application/json" },',
      '      body: JSON.stringify({ action, options }),',
      '    });',
      '  }',
      '  async fetch() {',
      ...remoteSessionErrorLines,
      '  }',
      ...remoteSessionMethodLines,
      '}',
      'export default { fetch() { return new Response("Not Found", { status: 404 }); } };',
    ].join('\n');
  }

  if (mode === 'local') {
    const localSessionMethodLines = BROWSER_SESSION_METHODS.flatMap((method) => [
      `  async ${method}(...args) {`,
      `    return this.env.LOCAL_BROWSER.${method}(...args);`,
      '  }',
    ]);
    return [
      'import { WorkerEntrypoint } from "cloudflare:workers";',
      ...localSemaphoreLines,
      'export class BrowserRunShim extends WorkerEntrypoint {',
      '  async quickAction(action, options) {',
      '    const cached = await this.env.HOST.fetch("http://void-browser-host/cache-get", {',
      '      method: "POST",',
      '      headers: { "content-type": "application/json" },',
      '      body: JSON.stringify({ action, options }),',
      '    });',
      '    if (cached.status === 200) {',
      '      return cached;',
      '    }',
      ...runLocalQuickActionLines,
      '  }',
      '  async fetch(request) {',
      '    return this.env.LOCAL_BROWSER.fetch(request);',
      '  }',
      ...localSessionMethodLines,
      '}',
      'export default { fetch() { return new Response("Not Found", { status: 404 }); } };',
    ].join('\n');
  }

  const lazySessionMethodLines = BROWSER_SESSION_METHODS.flatMap((method) => [
    `  async ${method}(...args) {`,
    '    if (this.env.LOCAL_BROWSER) {',
    '      const modeRes = await this.env.HOST.fetch("http://void-browser-host/session-mode");',
    '      const resolved = await modeRes.json();',
    '      if (resolved.local) {',
    `        return this.env.LOCAL_BROWSER.${method}(...args);`,
    '      }',
    '    }',
    `    throw new Error(${JSON.stringify(REMOTE_SESSION_MESSAGE)});`,
    '  }',
  ]);

  return [
    'import { WorkerEntrypoint } from "cloudflare:workers";',
    ...localSemaphoreLines,
    'export class BrowserRunShim extends WorkerEntrypoint {',
    '  async quickAction(action, options) {',
    '    const hostResponse = await this.env.HOST.fetch("http://void-browser-host/quick-action", {',
    '      method: "POST",',
    '      headers: { "content-type": "application/json" },',
    '      body: JSON.stringify({ action, options }),',
    '    });',
    `    if (hostResponse.status === 204 && hostResponse.headers.get(${JSON.stringify(LOCAL_FALLBACK_HEADER)}) === "local" && this.env.LOCAL_BROWSER) {`,
    ...runLocalQuickActionLines.map((line) => `  ${line}`),
    '    }',
    '    return hostResponse;',
    '  }',
    '  async fetch(request) {',
    '    if (this.env.LOCAL_BROWSER) {',
    '      const modeRes = await this.env.HOST.fetch("http://void-browser-host/session-mode");',
    '      const resolved = await modeRes.json();',
    '      if (resolved.local) {',
    '        return this.env.LOCAL_BROWSER.fetch(request);',
    '      }',
    '    }',
    ...remoteSessionErrorLines,
    '  }',
    ...lazySessionMethodLines,
    '}',
    'export default { fetch() { return new Response("Not Found", { status: 404 }); } };',
  ].join('\n');
}

/**
 * Host-side handler backing `BrowserRunShim` inside Miniflare prerendering.
 * Handles cross-build disk caching, direct Cloudflare Browser Rendering REST API
 * calls, Void Platform Proxy `/browser/quick-action` calls, and adaptive `429`
 * rate-limit throttling.
 */
export function createPrerenderBrowserHostHandler(
  options: BrowserHostBridgeOptions,
): PrerenderBrowserHostHandler {
  const { cache, throttle, onWarning } = options;
  const fetchImpl = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const now = options.now ?? (() => Date.now());
  const maxRetries = options.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES;
  const stats = { cacheHits: 0, cacheMisses: 0, rateLimitRetries: 0 };

  let backendPromise: Promise<PrerenderBrowserBackend> | null = null;
  function getBackend(): Promise<PrerenderBrowserBackend> {
    if (!backendPromise) {
      backendPromise = Promise.resolve(
        typeof options.backend === 'function' ? options.backend() : options.backend,
      ).catch((error: unknown) => {
        backendPromise = null;
        throw error;
      });
    }
    return backendPromise;
  }

  let warnedRateLimit = false;
  let rateLimited = false;
  let nextAllowedAt = 0;
  let learnedSpacingMs = 0;
  let lastSerializedSuccessStartedAt: number | null = null;
  // Once a 429 triggers throttling, serialize remote calls (including their
  // backoff sleep and retries) so queued workers never wake up together,
  // burst into another 429, or starve behind newer requests.
  let serialChain: Promise<void> = Promise.resolve();

  async function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const previous = serialChain;
    let release!: () => void;
    serialChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function invokeRemoteOnce(
    backend: PrerenderBrowserBackend,
    action: string,
    actionOptions: Record<string, unknown>,
  ): Promise<Response> {
    if (backend.kind === 'cloudflare') {
      const { url, body } = buildCloudflareBrowserRestRequest(
        backend.accountId,
        action,
        actionOptions,
        backend.apiBaseUrl,
      );
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${backend.apiToken}`,
        },
        body: JSON.stringify(body),
      });
      if (response.status === 403) {
        await response.body?.cancel().catch(() => {});
        const hint =
          backend.authType === 'oauth'
            ? 'Your Cloudflare session lacks Browser Run permission. Run `void cloudflare login` again, or set CLOUDFLARE_API_TOKEN with Account → Browser Run - Edit (formerly Browser Rendering: Edit), or set VOID_BROWSER_REMOTE=never to render locally with Chromium.'
            : 'CLOUDFLARE_API_TOKEN is missing Account → Browser Run - Edit (formerly Browser Rendering: Edit) permission. Add that permission to the token, run `void cloudflare login`, or set VOID_BROWSER_REMOTE=never to render locally with Chromium.';
        return browserJsonError(403, hint);
      }
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {});
        return browserJsonError(
          401,
          'Cloudflare authentication failed for remote Browser Run (HTTP 401). Run `void cloudflare login`, check CLOUDFLARE_API_TOKEN, or set VOID_BROWSER_REMOTE=never to render locally with Chromium.',
        );
      }
      return response;
    }

    if (backend.kind === 'void-proxy') {
      const endpoint = `${backend.proxyUrl.replace(/\/+$/, '')}/browser/quick-action`;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${backend.token}`,
          ...cfAccessHeaders(backend.accessEnv ?? {}, endpoint),
        },
        body: JSON.stringify({
          projectId: backend.projectId,
          action,
          options: actionOptions,
        }),
      });
      if (response.status === 404 || response.status === 405) {
        await response.body?.cancel().catch(() => {});
        return browserJsonError(
          501,
          'The connected Void platform does not support remote Browser Run prerendering yet (`POST /browser/quick-action` returned ' +
            `HTTP ${response.status}). Upgrade your Void platform installation, or set VOID_BROWSER_REMOTE=never to prerender with local Chromium.`,
        );
      }
      if (response.status === 408) {
        await response.body?.cancel().catch(() => {});
        return browserJsonError(
          408,
          'The remote Browser Run request body timed out before finishing upload (HTTP 408). Reduce inline payload size, or set VOID_BROWSER_REMOTE=never to render locally with Chromium.',
        );
      }
      return response;
    }

    return browserJsonError(500, 'Local Browser Run backend cannot handle /quick-action directly.');
  }

  async function invokeRemoteWithRetry(
    backend: PrerenderBrowserBackend,
    action: string,
    actionOptions: Record<string, unknown>,
  ): Promise<Response> {
    let attempt = 0;

    const runAttempt = async (
      serialized: boolean,
    ): Promise<{ kind: 'done'; response: Response } | { kind: 'retry' }> => {
      if (serialized) {
        while (nextAllowedAt > 0) {
          const target = nextAllowedAt;
          const waitForSlot = target - now();
          if (waitForSlot > 0) {
            await sleep(waitForSlot);
          }
          if (nextAllowedAt <= target) {
            nextAllowedAt = 0;
            break;
          }
        }
      }

      const requestStartedAt = now();
      const response = await invokeRemoteOnce(backend, action, actionOptions);
      if (response.status !== 429) {
        if (serialized) {
          if (response.ok) {
            lastSerializedSuccessStartedAt = requestStartedAt;
          }
          if (learnedSpacingMs > 0) {
            nextAllowedAt = Math.max(nextAllowedAt, requestStartedAt + learnedSpacingMs);
          }
        }
        return { kind: 'done', response };
      }

      const text = await response.text().catch(() => '');
      const parsedBody = parseJsonBody(text);
      const headers = decodedResponseHeaders(response.headers);

      // Monthly/daily quota exhaustion will not clear on a short retry — fail immediately.
      if (isQuotaExhaustionError(parsedBody)) {
        return {
          kind: 'done',
          response: new Response(text, { status: 429, headers }),
        };
      }

      rateLimited = true;
      throttle?.throttleToSerial();
      if (!warnedRateLimit) {
        warnedRateLimit = true;
        onWarning?.(
          'prerender: Remote Browser Run rate limit reached (HTTP 429) — lowering concurrency to 1 and waiting to retry. Tip: set VOID_BROWSER_REMOTE=never (or browser.remote: "never") to render locally with Chromium.',
        );
      }

      const waitMs = computeRateLimitWaitMs(response, parsedBody, now());
      const currentTime = now();
      nextAllowedAt = Math.max(nextAllowedAt, currentTime + waitMs);
      if (serialized && lastSerializedSuccessStartedAt !== null) {
        // Retry-After reports only the remaining cooldown after the prior render
        // finished, so add the elapsed time since that render started to learn
        // the full start-to-start spacing and converge upward on early wakeups.
        const elapsedSinceLastSuccess = Math.max(0, currentTime - lastSerializedSuccessStartedAt);
        const observedSpacing =
          elapsedSinceLastSuccess < MAX_RATE_LIMIT_WAIT_MS
            ? Math.min(MAX_RATE_LIMIT_WAIT_MS, elapsedSinceLastSuccess + waitMs)
            : waitMs;
        learnedSpacingMs = Math.max(learnedSpacingMs, observedSpacing);
      }

      if (attempt >= maxRetries) {
        return {
          kind: 'done',
          response: new Response(text, { status: 429, headers }),
        };
      }

      attempt++;
      stats.rateLimitRetries++;
      return { kind: 'retry' };
    };

    while (true) {
      if (rateLimited || Boolean(throttle?.throttled)) {
        // Keep retries in-place within the current serialized turn so a retrying
        // request cannot starve behind newer work at the tail of serialChain.
        return await runSerialized(async () => {
          while (true) {
            const outcome = await runAttempt(true);
            if (outcome.kind === 'done') {
              return outcome.response;
            }
          }
        });
      }
      const outcome = await runAttempt(false);
      if (outcome.kind === 'done') {
        return outcome.response;
      }
    }
  }

  async function handle(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;

    if (pathname === '/session-mode') {
      const backend = await getBackend();
      return Response.json({ local: backend.kind === 'local' });
    }

    if (pathname === '/cache-get') {
      const backend = await getBackend();
      const backendKey = cacheBackendKey(backend);
      const payload = await request.json<{
        action: string;
        options: Record<string, unknown>;
      }>();
      const cached = await cache?.get(backendKey, payload.action, payload.options);
      if (cached) {
        stats.cacheHits++;
        return new Response(new Uint8Array(cached.bytes), {
          status: 200,
          headers: cached.contentType ? { 'content-type': cached.contentType } : undefined,
        });
      }
      stats.cacheMisses++;
      return new Response(null, { status: 204 });
    }

    if (pathname === '/cache-set') {
      if (cache) {
        const backend = await getBackend();
        const backendKey = cacheBackendKey(backend);
        const buf = new Uint8Array(await request.arrayBuffer());
        if (buf.byteLength >= 4) {
          const metaLen = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(
            0,
            false,
          );
          if (4 + metaLen <= buf.byteLength) {
            const meta = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + metaLen))) as {
              action: string;
              options: Record<string, unknown>;
              contentType?: string;
            };
            const bytes = buf.subarray(4 + metaLen);
            await cache.set(backendKey, meta.action, meta.options, {
              bytes,
              contentType: meta.contentType || null,
            });
          }
        }
      }
      return new Response(null, { status: 204 });
    }

    if (pathname === '/quick-action') {
      const payload = await request.json<{
        action: unknown;
        options: unknown;
      }>();
      if (typeof payload.action !== 'string' || !isRecord(payload.options)) {
        return browserJsonError(
          400,
          'Browser Run quickAction requires an action name and options object.',
        );
      }

      const backend = await getBackend();
      const backendKey = cacheBackendKey(backend);
      const cached = await cache?.get(backendKey, payload.action, payload.options);
      if (cached) {
        stats.cacheHits++;
        return new Response(new Uint8Array(cached.bytes), {
          status: 200,
          headers: cached.contentType ? { 'content-type': cached.contentType } : undefined,
        });
      }
      stats.cacheMisses++;

      if (backend.kind === 'local') {
        return new Response(null, {
          status: 204,
          headers: { [LOCAL_FALLBACK_HEADER]: 'local' },
        });
      }

      const response = await invokeRemoteWithRetry(backend, payload.action, payload.options);
      let body: BodyInit | null = response.body;
      if (response.ok && cache && response.body !== null) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        const contentType = response.headers.get('content-type');
        await cache.set(backendKey, payload.action, payload.options, {
          bytes,
          contentType,
        });
        body = bytes;
      }
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: decodedResponseHeaders(response.headers),
      });
    }

    return new Response('Not Found', { status: 404 });
  }

  return { handle, stats };
}
