import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'pathslash';
import { Buffer } from './cli/node-buffer.ts';
import type { VoidConfig } from './config.ts';
import { voidWarn } from './log.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import { cfAccessHeaders } from './shared/cf-access.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV } from './shared/env.ts';

type BrowserRemoteMode = NonNullable<NonNullable<VoidConfig['browser']>['remote']>;
const BROWSER_REMOTE_MODES: ReadonlyArray<BrowserRemoteMode> = ['build', 'deploy', 'never'];
const BROWSER_REMOTE_ENV = 'VOID_BROWSER_REMOTE';
const PRERENDER_CACHE_ENV = 'VOID_PRERENDER_CACHE';

/**
 * Loopback Cloudflare API base, account and one-time token that
 * `void deploy --platform cloudflare` gives its credential-free build.
 */
export const CLOUDFLARE_BROWSER_BRIDGE_BUILD_ENV = 'VOID_CLOUDFLARE_BROWSER_BRIDGE';

const BROWSER_SHIM_WORKER = '__void_browser_run';
const BROWSER_SHIM_ENTRYPOINT = 'BrowserRunShim';

export type BrowserRunBackend =
  | { kind: 'cloudflare'; apiBaseUrl: string; accountId: string; token: string }
  | { kind: 'void'; proxyUrl: string; projectId: string; token: string };

type BrowserRunHost = (request: Request) => Promise<Response>;
type CloudflareTarget = Omit<Extract<BrowserRunBackend, { kind: 'cloudflare' }>, 'kind'>;

/** The Miniflare Worker options of the Browser Run stand-in. */
export type BrowserRunShimWorker = {
  name: string;
  modules: Array<{ type: 'ESModule'; path: string; contents: string }>;
  modulesRoot: string;
  compatibilityDate: string;
  serviceBindings: { HOST: BrowserRunHost };
};

/** A Miniflare service binding to a named Worker entrypoint. */
export type EntrypointBinding = { name: string; entrypoint: string };

export const BROWSER_RUN_UNAVAILABLE =
  'prerender: Remote Browser Run is unavailable, so images render with local Chromium. Sign in with `void auth login`, or set `browser.remote: "never"` in void.config.ts to always render locally.';
const SESSIONS_UNAVAILABLE =
  'Browser Sessions are not available during remote prerendering. Use quickAction(), or set `browser.remote: "never"` in void.config.ts to prerender with local Chromium.';
const LOCAL_HINT = 'or set VOID_BROWSER_REMOTE=never to render with local Chromium';

const MAX_RETRY_WAIT_MS = 60_000;
const MAX_RETRIES = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_AGE_MS = 30 * DAY_MS;
const CACHE_REMOTE_ASSET_MAX_AGE_MS = DAY_MS;

/** Whether this phase renders with remote Browser Run. `VOID_BROWSER_REMOTE` overrides the config. */
export function remoteBrowserEnabled(
  config: VoidConfig['browser'],
  phase: 'build' | 'deploy',
): boolean {
  const override = process.env[BROWSER_REMOTE_ENV]?.trim();
  if (override && !BROWSER_REMOTE_MODES.includes(override as BrowserRemoteMode)) {
    throw new Error(`${BROWSER_REMOTE_ENV} must be one of: ${BROWSER_REMOTE_MODES.join(', ')}.`);
  }
  const mode = (override as BrowserRemoteMode | undefined) || config?.remote || 'build';
  return mode === 'build' || (mode === 'deploy' && phase === 'deploy');
}

type BrowserRunTarget = {
  root: string;
  phase: 'build' | 'deploy';
  config: VoidConfig;
  platform: 'cloudflare' | 'void' | 'none' | null;
  accountId: string | undefined;
  complianceRegion: string | undefined;
  voidPlatform: { proxyUrl: string; projectId: string; token: string } | undefined;
};

/**
 * The Miniflare Worker and binding that send prerendered Browser Run calls to
 * the remote backend, or `undefined` to keep local Chromium.
 */
export async function createBrowserRunShim(
  input: BrowserRunTarget & { modulesRoot: string; compatibilityDate: string; cacheDir: string },
): Promise<{ worker: BrowserRunShimWorker; binding: EntrypointBinding } | undefined> {
  const backend = await resolveBrowserRunBackend(input);
  if (!backend) {
    return undefined;
  }
  const host = createBrowserRunHost(backend, { cacheDir: input.cacheDir });
  return {
    worker: browserRunShimWorker(input.modulesRoot, input.compatibilityDate, host),
    binding: { name: BROWSER_SHIM_WORKER, entrypoint: BROWSER_SHIM_ENTRYPOINT },
  };
}

/**
 * Choose where prerendered Browser Run calls go. Unlinked projects and local
 * modes return `undefined` and keep local Chromium.
 */
export async function resolveBrowserRunBackend(
  input: BrowserRunTarget,
): Promise<BrowserRunBackend | undefined> {
  if (!remoteBrowserEnabled(input.config.browser, input.phase)) {
    return undefined;
  }
  // The deploy CLI holds the credentials and has already reported a missing session.
  if (process.env[CLOUDFLARE_DEPLOY_BUILD_ENV] === '1') {
    const bridge = process.env[CLOUDFLARE_BROWSER_BRIDGE_BUILD_ENV];
    return bridge ? { kind: 'cloudflare', ...(JSON.parse(bridge) as CloudflareTarget) } : undefined;
  }
  if (input.platform === 'void') {
    if (input.voidPlatform) {
      return { kind: 'void', ...input.voidPlatform };
    }
  } else if (input.platform === 'cloudflare') {
    const accountId = input.accountId || process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    const token = accountId ? await readCloudflareToken(input.root) : null;
    if (accountId && token) {
      const { resolvePinnedApiBaseUrl } = await import('./cli/provision.ts');
      return {
        kind: 'cloudflare',
        apiBaseUrl: resolvePinnedApiBaseUrl(process.env, input.complianceRegion),
        accountId,
        token,
      };
    }
  } else {
    return undefined;
  }
  voidWarn(BROWSER_RUN_UNAVAILABLE);
  return undefined;
}

async function readCloudflareToken(root: string): Promise<string | null> {
  const { createCloudflareProcessRunner, isCleanCloudflareExit } =
    await import('./cli/cloudflare-process.ts');
  const result = createCloudflareProcessRunner({ root })({ type: 'auth.token' }, { capture: true });
  const data = result.data as { type?: unknown; token?: unknown } | undefined;
  return isCleanCloudflareExit(result) &&
    (data?.type === 'oauth' || data?.type === 'api_token') &&
    typeof data.token === 'string' &&
    data.token
    ? data.token
    : null;
}

/**
 * Miniflare Worker that stands in for the app's Browser Run binding and sends
 * each Quick Action to the Node host, which holds the credentials.
 */
function browserRunShimWorker(
  modulesRoot: string,
  compatibilityDate: string,
  host: BrowserRunHost,
): BrowserRunShimWorker {
  const sessionError = `Response.json({ success: false, errors: [{ message: ${JSON.stringify(SESSIONS_UNAVAILABLE)} }] }, { status: 501 })`;
  const contents = `import { WorkerEntrypoint } from "cloudflare:workers";
export class ${BROWSER_SHIM_ENTRYPOINT} extends WorkerEntrypoint {
  quickAction(action, options) {
    return this.env.HOST.fetch("http://browser-run/", { method: "POST", body: JSON.stringify({ action, options }) });
  }
  fetch() {
    return ${sessionError};
  }
}
export default { fetch() { return new Response(null, { status: 404 }); } };`;
  return {
    name: BROWSER_SHIM_WORKER,
    modules: [
      { type: 'ESModule', path: join(modulesRoot, `${BROWSER_SHIM_WORKER}.mjs`), contents },
    ],
    modulesRoot,
    compatibilityDate,
    serviceBindings: { HOST: host },
  };
}

type BrowserRunHostOptions = {
  cacheDir?: string;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * Run Quick Actions on remote Browser Run. Identical inputs reuse an earlier
 * build's result; a rate-limited call waits for `Retry-After` and makes the
 * remaining calls run one at a time.
 */
export function createBrowserRunHost(
  backend: BrowserRunBackend,
  options: BrowserRunHostOptions = {},
): BrowserRunHost {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const sleep =
    options.sleep ??
    ((ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }));
  const now = options.now ?? Date.now;
  const cache =
    options.cacheDir && process.env[PRERENDER_CACHE_ENV] !== '0'
      ? openCache(options.cacheDir, now)
      : undefined;
  let active = 0;
  let maxActive = Number.POSITIVE_INFINITY;
  let pausedUntil = 0;
  const waiting: Array<() => void> = [];

  async function invoke(action: string, actionOptions: Record<string, unknown>) {
    while (active >= maxActive) {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    }
    active++;
    try {
      for (let attempt = 0; ; attempt++) {
        const delay = pausedUntil - now();
        if (delay > 0) {
          await sleep(delay);
        }
        const response = await send(backend, action, actionOptions, fetchImpl);
        const wait = response.status === 429 ? retryDelay(response, now()) : undefined;
        if (wait === undefined || attempt >= MAX_RETRIES) {
          return response;
        }
        await response.body?.cancel();
        maxActive = 1;
        pausedUntil = Math.max(pausedUntil, now() + wait);
      }
    } finally {
      active--;
      waiting.shift()?.();
    }
  }

  return async (request) => {
    const { action, options: actionOptions } = await request.json<{
      action: string;
      options: Record<string, unknown>;
    }>();
    const key = createHash('sha256')
      .update(JSON.stringify([action, actionOptions]))
      .digest('hex');
    const cached = cache?.get(key);
    if (cached) {
      return cached;
    }
    const response = await invoke(action, actionOptions);
    if (!response.ok) {
      return explainFailure(backend, response);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    cache?.set(key, bytes, contentType, referencesRemoteAssets(actionOptions));
    return new Response(bytes, { headers: { 'content-type': contentType } });
  };
}

function send(
  backend: BrowserRunBackend,
  action: string,
  options: Record<string, unknown>,
  fetchImpl: typeof globalThis.fetch,
): Promise<Response> {
  if (backend.kind === 'void') {
    const url = `${backend.proxyUrl.replace(/\/+$/, '')}/browser/quick-action`;
    return fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${backend.token}`,
        ...cfAccessHeaders(process.env, url),
      },
      body: JSON.stringify({ projectId: backend.projectId, action, options }),
    });
  }
  // The REST API takes `cacheTTL` and `browser` as query parameters.
  const url = new URL(
    `${backend.apiBaseUrl.replace(/\/+$/, '')}/accounts/${encodeURIComponent(backend.accountId)}/browser-run/${encodeURIComponent(action)}`,
  );
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if ((key === 'cacheTTL' || key === 'browser') && value !== undefined) {
      url.searchParams.set(key, String(value));
    } else {
      body[key] = value;
    }
  }
  return fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${backend.token}` },
    body: JSON.stringify(body),
  });
}

/** Milliseconds to wait before retrying, or `undefined` when the limit lasts longer than a build should wait. */
function retryDelay(response: Response, nowMs: number): number | undefined {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) {
    return undefined;
  }
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - nowMs;
  if (!Number.isFinite(ms) || ms > MAX_RETRY_WAIT_MS) {
    return undefined;
  }
  return Math.max(ms, 0) + 250;
}

function explainFailure(backend: BrowserRunBackend, response: Response): Response {
  let message: string | undefined;
  if (backend.kind === 'cloudflare' && (response.status === 401 || response.status === 403)) {
    message = `Cloudflare refused remote Browser Run (HTTP ${response.status}). Run \`void cloudflare login\`, or give CLOUDFLARE_API_TOKEN the Account → Browser Run - Edit permission, ${LOCAL_HINT}.`;
  } else if (backend.kind === 'void' && (response.status === 404 || response.status === 405)) {
    message = `This Void platform does not support remote Browser Run prerendering (HTTP ${response.status}). Ask its administrator to upgrade with \`void platform upgrade\`, ${LOCAL_HINT}.`;
  }
  if (!message) {
    return response;
  }
  void response.body?.cancel();
  return Response.json({ success: false, errors: [{ message }] }, { status: response.status });
}

/** A page URL, or HTML and CSS that load from the network. */
function referencesRemoteAssets(options: Record<string, unknown>): boolean {
  return (
    typeof options.url === 'string' ||
    /(?:src=|href=|url\()\\?["']?\s*https?:\/\//i.test(JSON.stringify(options))
  );
}

function openCache(dir: string, now: () => number) {
  try {
    mkdirSync(dir, { recursive: true });
    for (const name of readdirSync(dir)) {
      if (now() - statSync(join(dir, name)).mtimeMs > CACHE_MAX_AGE_MS) {
        rmSync(join(dir, name), { force: true });
      }
    }
  } catch {
    // The cache only saves work; a build never fails because of it.
  }
  return {
    get(key: string): Response | undefined {
      try {
        const meta = JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8')) as {
          contentType: string;
          expiresAt: number;
        };
        if (meta.expiresAt <= now()) {
          return undefined;
        }
        const bytes = readFileSync(join(dir, `${key}.bin`));
        return new Response(bytes, { headers: { 'content-type': meta.contentType } });
      } catch {
        return undefined;
      }
    },
    set(key: string, bytes: Uint8Array, contentType: string, remoteAssets: boolean): void {
      // A remote font or image can change without changing the input.
      const expiresAt = now() + (remoteAssets ? CACHE_REMOTE_ASSET_MAX_AGE_MS : CACHE_MAX_AGE_MS);
      try {
        writeFileAtomic(join(dir, `${key}.bin`), bytes);
        writeFileAtomic(join(dir, `${key}.json`), JSON.stringify({ contentType, expiresAt }));
      } catch {
        // Best effort, as above.
      }
    },
  };
}

/**
 * Serve Browser Run REST calls for one account on loopback, adding the deploy's
 * Cloudflare token, so the credential-free build can prerender remotely.
 */
export async function startCloudflareBrowserBridge(
  target: CloudflareTarget,
): Promise<{ env: string; close: () => Promise<void> }> {
  const secret = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${secret}`);
  const prefix = `/accounts/${encodeURIComponent(target.accountId)}/browser-run/`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const authorization = Buffer.from(request.headers.authorization ?? '');
    if (
      request.method !== 'POST' ||
      !url.pathname.startsWith(prefix) ||
      !/^[A-Za-z]+$/.test(url.pathname.slice(prefix.length)) ||
      authorization.length !== expected.length ||
      !timingSafeEqual(authorization, expected)
    ) {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) {
        chunks.push(chunk as Buffer);
      }
      const upstream = await fetch(
        `${target.apiBaseUrl.replace(/\/+$/, '')}${url.pathname}${url.search}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${target.token}` },
          body: Buffer.concat(chunks),
        },
      );
      const headers: Record<string, string> = {};
      for (const name of ['content-type', 'retry-after']) {
        const value = upstream.headers.get(name);
        if (value !== null) {
          headers[name] = value;
        }
      }
      response.writeHead(upstream.status, headers).end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      response.writeHead(502).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    env: JSON.stringify({
      apiBaseUrl: `http://127.0.0.1:${port}`,
      accountId: target.accountId,
      token: secret,
    }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
