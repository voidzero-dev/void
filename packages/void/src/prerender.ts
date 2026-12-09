import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { PAGES_PROTOCOL_VERSION } from '@void/edge';
import type { V4WorkerOptionsShape } from 'miniflare';
import { dirname, join, relative } from 'pathslash';
import pc from 'picocolors';
import { getApiUrl, getProxyUrl, getToken } from './cli/auth.ts';
import { ensurePlatformProxyAccess } from './cli/cf-access.ts';
import { readDeploymentPlatform, readProjectIdField } from './cli/project.ts';
import { ensureWranglerCompat } from './cli/wrangler.ts';
import { readConfig } from './config.ts';
import type { VoidConfig } from './config.ts';
import { voidLog, voidWarn } from './log.ts';
import {
  BROWSER_SHIM_ENTRYPOINT,
  BROWSER_SHIM_WORKER_NAME,
  createBrowserShimWorkerScript,
  createPrerenderBrowserHostHandler,
} from './prerender-browser-bridge.ts';
import type { BrowserShimMode, PrerenderBrowserBackend } from './prerender-browser-bridge.ts';
import { PrerenderBrowserCache } from './prerender-browser-cache.ts';
import {
  cleanPrerenderedRoutesOutput,
  createPrerenderThrottleController,
  outputFileForPath,
  readPrerenderCollectionResponse,
  renderBoundary404,
  renderPrerenderPaths,
  renderPrerenderRoutes,
} from './prerender-render.ts';
import type { PrerenderCollection, PrerenderResult } from './prerender-render.ts';
export type { PrerenderResult } from './prerender-render.ts';
import { renderDefaultErrorPage } from './runtime/routing/error-pages/index.ts';
import { PRERENDER_ROUTE_REQUEST_HEADER } from './runtime/routing/prerender-route.ts';
import { resolveBrowserRemoteMode, shouldUseRemoteBrowser } from './shared/browser-remote.ts';
import type { BrowserRemotePhase } from './shared/browser-remote.ts';
import { scopedAccessCredentials } from './shared/cf-access.ts';
import { collectFiles } from './shared/collect-files.ts';
import { stripInternalEnvKeys } from './shared/env.ts';
import { buildEnv } from './shared/untrusted-env.ts';

const PRERENDER_PATHS_ENDPOINT = '/__void/prerender-paths';
const LOCAL_BROWSER_CONCURRENCY = 4;
const REMOTE_BROWSER_CONCURRENCY = 12;

const nodeRendererUrl = new URL(
  import.meta.url.endsWith('.ts') ? './prerender-render.ts' : './prerender-render.mjs',
  import.meta.url,
).href;

type PrerenderWorkerModuleType = 'ESModule' | 'CommonJS' | 'CompiledWasm' | 'Text' | 'Data';

export type PrerenderWorkerModule = {
  path: string;
  type: PrerenderWorkerModuleType;
  contents: string | Uint8Array;
};

export type PrerenderRunResult = PrerenderResult & {
  paths: Array<string>;
  routes: Array<string>;
  failedPages?: PrerenderResult['failed'];
  failedRoutes?: PrerenderResult['failed'];
};

export type CloudflareBrowserPrerenderAuth = {
  accountId: string;
  apiToken: string;
  apiBaseUrl?: string;
  authType?: 'oauth' | 'api_token';
};

function normalizeWorkerModulePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '');
}

function resolveWorkerModuleType(relativePath: string): PrerenderWorkerModuleType | null {
  const normalized = normalizeWorkerModulePath(relativePath);

  if (normalized.includes('/.vite/') || normalized.startsWith('.vite/')) {
    return null;
  }
  if (normalized === 'wrangler.json' || normalized === 'wrangler.jsonc') {
    return null;
  }
  if (normalized.endsWith('.mjs') || normalized.endsWith('.js')) {
    return 'ESModule';
  }
  if (normalized.endsWith('.cjs')) {
    return 'CommonJS';
  }
  if (normalized.endsWith('.wasm')) {
    return 'CompiledWasm';
  }
  if (normalized.endsWith('.txt')) {
    return 'Text';
  }
  if (normalized.endsWith('.bin')) {
    return 'Data';
  }

  return null;
}

export function collectPrerenderWorkerModules(
  workerDir: string,
  workerMain: string,
): Array<PrerenderWorkerModule> {
  const normalizedEntry = normalizeWorkerModulePath(workerMain);
  type CollectedPrerenderWorkerModule = PrerenderWorkerModule & {
    relativePath: string;
  };

  const modules: Array<CollectedPrerenderWorkerModule> = collectFiles(workerDir).flatMap(
    (filePath) => {
      const relativePath = normalizeWorkerModulePath(relative(workerDir, filePath));
      const type = resolveWorkerModuleType(relativePath);
      if (!type) {
        return [];
      }

      const file = readFileSync(filePath);
      const contents: PrerenderWorkerModule['contents'] =
        type === 'CompiledWasm' || type === 'Data' ? new Uint8Array(file) : file.toString('utf8');

      return [{ path: filePath, relativePath, type, contents }];
    },
  );

  modules.sort((a, b) => {
    if (a.relativePath === normalizedEntry) {
      return -1;
    }
    if (b.relativePath === normalizedEntry) {
      return 1;
    }
    return a.relativePath.localeCompare(b.relativePath);
  });

  if (!modules.some((module) => module.relativePath === normalizedEntry)) {
    throw new Error(`prerender: Worker entry '${normalizedEntry}' not found in '${workerDir}'.`);
  }

  return modules.map(({ relativePath: _relativePath, ...module }) => module);
}

type PrerenderPlatformBindings = {
  __VOID_TOKEN?: string;
  __VOID_PROJECT_ID?: string;
  __VOID_PROXY_URL?: string;
  __VOID_ACCESS_CREDENTIALS?: string;
  __VOID_REMOTE?: '1';
};

type PrerenderBindings = Record<string, unknown> & PrerenderPlatformBindings;

export type PrerenderBindingsInput = {
  wranglerVars: Record<string, unknown> | undefined;
  voidToken: string | null | undefined;
  voidProjectId: string | undefined;
  voidProxyUrl?: string;
  accessEnv?: Record<string, unknown>;
  remoteMode: boolean | undefined;
  needsAI?: boolean;
};

export function buildPrerenderBindings(input: PrerenderBindingsInput): PrerenderBindings {
  const { sanitized: wranglerVars, stripped } = stripInternalEnvKeys(input.wranglerVars);
  if (stripped.length > 0) {
    voidWarn(
      `Ignoring internal env keys in prerender inputs: ${stripped.join(', ')}. These are reserved for Void runtime use.`,
    );
  }

  const voidBindings: PrerenderPlatformBindings = {};
  if ((input.remoteMode || input.needsAI) && input.voidToken && input.voidProjectId) {
    voidBindings.__VOID_TOKEN = input.voidToken;
    voidBindings.__VOID_PROJECT_ID = input.voidProjectId;
    if (!input.voidProxyUrl) {
      throw new Error(
        'prerender: No connected platform proxy is available. Run `void connect <url>` first.',
      );
    }
    voidBindings.__VOID_PROXY_URL = input.voidProxyUrl;
    const access = scopedAccessCredentials(input.accessEnv ?? {}, voidBindings.__VOID_PROXY_URL);
    if (access) {
      voidBindings.__VOID_ACCESS_CREDENTIALS = access;
    }
    if (input.remoteMode) {
      voidBindings.__VOID_REMOTE = '1';
    }
  }
  return { ...wranglerVars, ...voidBindings };
}

type PrerenderServiceBinding =
  | ((request: Request) => Response | Promise<Response>)
  | { name: string; entrypoint?: string };

type PrerenderMiniflareOptions = Pick<
  V4WorkerOptionsShape,
  'd1Databases' | 'kvNamespaces' | 'r2Buckets' | 'browserRendering'
> & {
  name?: string;
  modules: Array<PrerenderWorkerModule>;
  modulesRoot: string;
  compatibilityDate: string;
  compatibilityFlags: Array<string>;
  bindings?: PrerenderBindings;
  serviceBindings?: Record<string, PrerenderServiceBinding>;
  resourcePersistencePath?: string;
};

async function resolveCloudflareSessionToken(
  root: string,
): Promise<{ token: string; authType: 'oauth' | 'api_token' } | null> {
  const envToken = process.env.CLOUDFLARE_API_TOKEN?.trim() || process.env.CF_API_TOKEN?.trim();
  if (envToken) {
    return { token: envToken, authType: 'api_token' };
  }
  try {
    const { createCloudflareProcessRunner, isCleanCloudflareExit } =
      await import('./cli/cloudflare-process.ts');
    const run = createCloudflareProcessRunner({ root });
    const result = run({ type: 'auth.token' }, { capture: true });
    if (isCleanCloudflareExit(result)) {
      const data = result.data as { type?: unknown; token?: unknown } | undefined;
      if (
        (data?.type === 'oauth' || data?.type === 'api_token') &&
        typeof data.token === 'string' &&
        data.token.length > 0
      ) {
        return { token: data.token, authType: data.type };
      }
    }
  } catch {
    // Fall back cleanly if bundled cf auth is unavailable.
  }
  return null;
}

export async function resolvePrerenderBrowserBackend(input: {
  root: string;
  phase: BrowserRemotePhase;
  wranglerAccountId: string | undefined;
  wranglerBrowserRemote: boolean | undefined;
  configBrowserRemote: VoidConfig['browser'];
  configAccountId: string | undefined;
  targetPlatform?: 'cloudflare' | 'void';
  explicitBackend?: PrerenderBrowserBackend;
  cloudflareBrowser?: CloudflareBrowserPrerenderAuth;
  resolveCloudflareBrowser?: () => Promise<CloudflareBrowserPrerenderAuth | undefined>;
  explicitVoidCredentials?: boolean;
  voidProjectId?: string;
  voidToken?: string | null;
  voidProxyUrl?: string;
  resolveVoidCredentials?: () => {
    voidProjectId?: string;
    voidToken: string | null;
    voidProxyUrl?: string;
  };
  resolveCloudflareToken?: (
    root: string,
  ) => Promise<{ token: string; authType: 'oauth' | 'api_token' } | null>;
  onWarning?: (message: string) => void;
}): Promise<PrerenderBrowserBackend> {
  if (input.explicitBackend) {
    return input.explicitBackend;
  }

  const mode = resolveBrowserRemoteMode(
    input.configBrowserRemote?.remote,
    input.wranglerBrowserRemote,
  );
  if (!shouldUseRemoteBrowser(mode, input.phase)) {
    return { kind: 'local' };
  }

  if (input.cloudflareBrowser) {
    return {
      kind: 'cloudflare',
      ...input.cloudflareBrowser,
    };
  }

  const warn = input.onWarning ?? voidWarn;

  if (input.resolveCloudflareBrowser) {
    const resolved = await input.resolveCloudflareBrowser();
    if (resolved) {
      return {
        kind: 'cloudflare',
        ...resolved,
      };
    }
    warn(
      'prerender: Remote Browser Run is unavailable (no connected Cloudflare account or Void platform session). Falling back to local Chromium. Run `void connect` to use remote Browser Run, or set `browser.remote: "never"` to silence this warning.',
    );
    return { kind: 'local' };
  }

  const getVoidCredentials = () =>
    input.resolveVoidCredentials
      ? input.resolveVoidCredentials()
      : {
          voidProjectId: input.voidProjectId,
          voidToken: input.voidToken ?? null,
          voidProxyUrl: input.voidProxyUrl,
        };

  const tryVoidProxy = (): PrerenderBrowserBackend | null => {
    const creds = getVoidCredentials();
    if (creds.voidProjectId && creds.voidToken && creds.voidProxyUrl) {
      return {
        kind: 'void-proxy',
        proxyUrl: creds.voidProxyUrl,
        token: creds.voidToken,
        projectId: creds.voidProjectId,
        accessEnv: process.env,
      };
    }
    return null;
  };

  // Explicit managed Void deploys (`void deploy --platform void` or explicit
  // projectId + voidToken) always route through the Void platform proxy even
  // when `.void/project.json` saves `platform: "cloudflare"`.
  const hasExplicitVoidTarget =
    input.targetPlatform === 'void' ||
    input.explicitVoidCredentials === true ||
    Boolean(input.voidProjectId && input.voidToken);
  if (hasExplicitVoidTarget) {
    const voidProxy = tryVoidProxy();
    if (voidProxy) {
      return voidProxy;
    }
    warn(
      'prerender: Remote Browser Run is unavailable (no connected Cloudflare account or Void platform session). Falling back to local Chromium. Run `void connect` to use remote Browser Run, or set `browser.remote: "never"` to silence this warning.',
    );
    return { kind: 'local' };
  }

  const platform = input.targetPlatform ?? readDeploymentPlatform(input.root);
  const accountId =
    input.wranglerAccountId ||
    input.configAccountId ||
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ||
    process.env.CF_ACCOUNT_ID?.trim();

  const tryCloudflare = async (): Promise<PrerenderBrowserBackend | null> => {
    if (!accountId) {
      return null;
    }
    const credential = await (input.resolveCloudflareToken ?? resolveCloudflareSessionToken)(
      input.root,
    );
    if (!credential) {
      return null;
    }
    return {
      kind: 'cloudflare',
      accountId,
      apiToken: credential.token,
      authType: credential.authType,
      apiBaseUrl: process.env.CLOUDFLARE_API_BASE_URL?.trim() || undefined,
    };
  };

  if (platform === 'cloudflare') {
    const cf = await tryCloudflare();
    if (cf) {
      return cf;
    }
  } else if (platform === 'void') {
    const voidProxy = tryVoidProxy();
    if (voidProxy) {
      return voidProxy;
    }
  } else {
    const voidProxy = tryVoidProxy();
    if (voidProxy) {
      return voidProxy;
    }
    const cf = await tryCloudflare();
    if (cf) {
      return cf;
    }
  }

  warn(
    'prerender: Remote Browser Run is unavailable (no connected Cloudflare account or Void platform session). Falling back to local Chromium. Run `void connect` to use remote Browser Run, or set `browser.remote: "never"` to silence this warning.',
  );
  return { kind: 'local' };
}

type CloudflarePrerenderOptions = {
  root: string;
  workerDir: string;
  persistDir: string;
  clientDir?: string;
  voidConfig?: VoidConfig;
  targetPlatform?: 'cloudflare' | 'void';
  needsAI?: boolean;
  remoteMode?: boolean;
  projectId?: string;
  voidToken?: string;
  phase?: BrowserRemotePhase;
  cloudflareBrowser?: CloudflareBrowserPrerenderAuth;
  resolveCloudflareBrowser?: () => Promise<CloudflareBrowserPrerenderAuth | undefined>;
  browserBackend?: PrerenderBrowserBackend;
  prerenderStaticPages?: boolean;
  /** Also collect page/SSR prerender paths (e.g. for ISR warming) even when not rendering static HTML. */
  collectPages?: boolean;
};

async function createCloudflarePrerenderRunner(
  options: CloudflarePrerenderOptions & { collectOnly?: boolean },
) {
  const { root, workerDir, persistDir, clientDir, remoteMode } = options;

  const wranglerPath = join(workerDir, 'wrangler.json');
  if (!existsSync(wranglerPath)) {
    throw new Error(`prerender: wrangler.json not found in '${workerDir}'.`);
  }
  const wranglerConfig = JSON.parse(readFileSync(wranglerPath, 'utf8')) as {
    main?: string;
    account_id?: string;
    vars?: Record<string, unknown>;
    assets?: { binding?: string };
    ai?: { binding?: string };
    d1_databases?: Array<{ binding: string; database_id: string }>;
    kv_namespaces?: Array<{ binding: string; id: string }>;
    r2_buckets?: Array<{ binding: string; bucket_name: string }>;
    browser?: { binding?: string; remote?: boolean };
  };
  // Deploy orchestrators pass the pre-build validated `voidConfig` so the
  // credential-bearing parent process never re-executes `void.config.ts`
  // after untrusted Vite build plugins have run.
  const voidConfig = options.voidConfig ?? readConfig(root);
  const wranglerCompat = ensureWranglerCompat(root, voidConfig, workerDir);
  const workerMain = wranglerConfig.main ?? 'index.js';

  const explicitVoidDeploy = Boolean(options.projectId && options.voidToken);
  const explicitCloudflareTarget =
    options.targetPlatform === 'cloudflare' ||
    Boolean(options.cloudflareBrowser) ||
    Boolean(options.resolveCloudflareBrowser);
  const savedPlatform = readDeploymentPlatform(root);
  const effectiveTargetPlatform: 'cloudflare' | 'void' | undefined =
    options.targetPlatform ??
    (explicitCloudflareTarget
      ? 'cloudflare'
      : explicitVoidDeploy
        ? 'void'
        : savedPlatform === 'cloudflare'
          ? 'cloudflare'
          : undefined);
  const isCloudflareTarget = effectiveTargetPlatform === 'cloudflare';
  const needsAI = options.needsAI ?? Boolean(wranglerConfig.ai);
  const needsVoidProxyInWorker = !isCloudflareTarget && Boolean(remoteMode || needsAI);

  let cachedVoidCredentials:
    | { voidProjectId?: string; voidToken: string | null; voidProxyUrl?: string }
    | undefined;
  const resolveVoidCredentials = () => {
    if (cachedVoidCredentials) {
      return cachedVoidCredentials;
    }
    if (isCloudflareTarget) {
      cachedVoidCredentials = {
        voidProjectId: undefined,
        voidToken: null,
        voidProxyUrl: undefined,
      };
      return cachedVoidCredentials;
    }
    // Resolve Void projectId via a three-level chain:
    //   1. explicit options.projectId — passed from runFullDeploy so the
    //      `void deploy --project <slug>` flow works even when the in-memory
    //      config hasn't been persisted to .void/project.json yet.
    //   2. VOID_DEPLOY_PROJECT_ID env var — only when the caller exports it.
    //      Managed builds skip plugin prerender (VOID_DEPLOY_BUILD=1) and
    //      runFullDeploy passes projectId instead.
    //   3. .void/project.json — existing on-disk fallback for linked projects.
    let voidProjectId: string | undefined = options.projectId;
    if (!voidProjectId) {
      voidProjectId = process.env.VOID_DEPLOY_PROJECT_ID || undefined;
    }
    if (!voidProjectId) {
      voidProjectId = readProjectIdField(root);
    }
    // A token is only useful alongside a project ID. Avoid touching the system
    // keychain for ordinary unlinked builds, which also keeps parallel prerenders
    // from contending on the platform credential store.
    // Managed deploy passes a dedicated, short-lived prerender token explicitly.
    // Self-hosted `vite build` keeps the existing linked-project credential
    // fallback because it has no parent deploy orchestrator to mint one.
    const voidToken = voidProjectId ? (options.voidToken ?? getToken(root)) : null;
    const voidProxyUrl = voidToken && voidProjectId ? getProxyUrl(root) : undefined;

    if (voidProxyUrl) {
      ensurePlatformProxyAccess(getApiUrl(root), voidProxyUrl);
    }
    cachedVoidCredentials = { voidProjectId, voidToken, voidProxyUrl };
    return cachedVoidCredentials;
  };

  // Only inject Void proxy credentials into the Worker isolate when the Worker
  // itself needs them (`remoteMode` or `void/ai`). Remote Browser Run executes
  // on the Node host via `BrowserRunShim` and never exposes tokens to the Worker.
  const workerVoidCreds = needsVoidProxyInWorker
    ? resolveVoidCredentials()
    : { voidProjectId: undefined, voidToken: null, voidProxyUrl: undefined };

  // Local `.env` values never enter a production prerender; production server
  // configuration is read at runtime from remote secrets.
  const bindings = buildPrerenderBindings({
    accessEnv: process.env,
    wranglerVars: wranglerConfig.vars,
    voidToken: workerVoidCreds.voidToken,
    voidProjectId: workerVoidCreds.voidProjectId,
    voidProxyUrl: workerVoidCreds.voidProxyUrl,
    remoteMode,
    needsAI,
  });

  // Miniflare 5 only accepts its new multi-worker
  // config shape; the flat single-worker options below are the v4 shape, which it
  // still exports a converter for. `@cloudflare/vite-plugin` 1.54 builds its own
  // Miniflare instances the same way (`new Miniflare(convertV4MiniflareOptions(...))`).
  // oxlint-disable-next-line quality/no-chained-type-assertions -- Miniflare dispatchFetch and the worker share the Fetch API at runtime.
  const { Miniflare, convertV4MiniflareOptions } = (await import('miniflare')) as unknown as {
    Miniflare: new (options: Record<string, unknown>) => {
      dispatchFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
      dispose(): Promise<void>;
    };
    convertV4MiniflareOptions: (options: PrerenderMiniflareOptions) => {
      workers: Array<Record<string, unknown>>;
    };
  };

  const serviceBindings: Record<string, PrerenderServiceBinding> = {};
  if (clientDir) {
    serviceBindings[wranglerConfig.assets?.binding ?? 'ASSETS'] = (request: Request) => {
      const url = new URL(request.url);
      const filePath = join(clientDir, url.pathname);
      try {
        const content = readFileSync(filePath);
        return new Response(content);
      } catch {
        return new Response('Not Found', { status: 404 });
      }
    };
  }

  const mfOptions: PrerenderMiniflareOptions = {
    modules: collectPrerenderWorkerModules(workerDir, workerMain),
    modulesRoot: workerDir,
    compatibilityDate: wranglerCompat.compatibilityDate,
    compatibilityFlags: wranglerCompat.compatibilityFlags ?? [],
    // Marks this Worker as the build-time prerender runner, the only place the
    // built app answers path discovery. Deployed Workers never carry it.
    bindings: { ...bindings, __VOID_PRERENDER: '1' },
  };

  const d1 = wranglerConfig.d1_databases;
  if (Array.isArray(d1) && d1.length > 0) {
    const databases: Record<string, string> = {};
    for (const db of d1) {
      databases[db.binding] = db.database_id;
    }
    mfOptions.d1Databases = databases;
  }

  const kv = wranglerConfig.kv_namespaces;
  if (Array.isArray(kv) && kv.length > 0) {
    const namespaces: Record<string, string> = {};
    for (const ns of kv) {
      namespaces[ns.binding] = ns.id;
    }
    mfOptions.kvNamespaces = namespaces;
  }

  const r2 = wranglerConfig.r2_buckets;
  if (Array.isArray(r2) && r2.length > 0) {
    const buckets: Record<string, string> = {};
    for (const bucket of r2) {
      buckets[bucket.binding] = bucket.bucket_name;
    }
    mfOptions.r2Buckets = buckets;
  }

  const throttle = createPrerenderThrottleController();
  const browserBinding = wranglerConfig.browser?.binding;
  let browserConcurrency = LOCAL_BROWSER_CONCURRENCY;
  let shimWorkerConfig: { workers: Array<Record<string, unknown>> } | undefined;

  if (typeof browserBinding === 'string') {
    const phase = options.phase ?? 'build';
    const wranglerBrowserRemote =
      typeof wranglerConfig.browser?.remote === 'boolean'
        ? wranglerConfig.browser.remote
        : undefined;
    const browserMode = resolveBrowserRemoteMode(voidConfig.browser?.remote, wranglerBrowserRemote);
    const useRemoteByConfig = shouldUseRemoteBrowser(browserMode, phase);
    const resolveBackendLazy = async () => {
      const backend = await resolvePrerenderBrowserBackend({
        root,
        phase,
        wranglerAccountId: wranglerConfig.account_id,
        wranglerBrowserRemote,
        configBrowserRemote: voidConfig.browser,
        configAccountId:
          typeof voidConfig.cloudflare?.account_id === 'string'
            ? voidConfig.cloudflare.account_id
            : undefined,
        targetPlatform: effectiveTargetPlatform,
        explicitBackend: options.browserBackend,
        cloudflareBrowser: options.cloudflareBrowser,
        resolveCloudflareBrowser: options.resolveCloudflareBrowser,
        explicitVoidCredentials: explicitVoidDeploy,
        resolveVoidCredentials,
      });
      if (backend.kind === 'local') {
        throttle.setMaxConcurrency(LOCAL_BROWSER_CONCURRENCY);
      }
      return backend;
    };

    let shimMode: BrowserShimMode;
    let backendOrResolver: PrerenderBrowserBackend | (() => Promise<PrerenderBrowserBackend>);

    if (options.collectOnly) {
      // Path discovery (`/__void/prerender-paths`) only inspects exports; keep
      // `env.BROWSER` bound without eagerly resolving credentials, spawning
      // `cf auth token`, or warning on unlinked projects.
      shimMode = 'lazy';
      backendOrResolver = resolveBackendLazy;
    } else if (options.browserBackend) {
      shimMode = options.browserBackend.kind === 'local' ? 'local' : 'remote';
      backendOrResolver = options.browserBackend;
      browserConcurrency =
        options.browserBackend.kind === 'local'
          ? LOCAL_BROWSER_CONCURRENCY
          : REMOTE_BROWSER_CONCURRENCY;
    } else if (!useRemoteByConfig) {
      shimMode = 'local';
      backendOrResolver = { kind: 'local' };
      browserConcurrency = LOCAL_BROWSER_CONCURRENCY;
    } else if (options.cloudflareBrowser) {
      shimMode = 'remote';
      backendOrResolver = {
        kind: 'cloudflare',
        ...options.cloudflareBrowser,
      };
      browserConcurrency = REMOTE_BROWSER_CONCURRENCY;
    } else {
      // Resolve remote Browser Run lazily on the first actual Browser Run call
      // so builds whose prerendered routes/pages never invoke `BROWSER` skip
      // auth subprocesses and avoid spurious local-Chromium fallback warnings.
      shimMode = 'lazy';
      backendOrResolver = resolveBackendLazy;
      browserConcurrency = REMOTE_BROWSER_CONCURRENCY;
    }

    const browserCache = options.collectOnly
      ? undefined
      : new PrerenderBrowserCache({
          cacheDir: join(persistDir, 'cache', 'browser-run'),
        });
    const hostBridge = createPrerenderBrowserHostHandler({
      backend: backendOrResolver,
      cache: browserCache,
      throttle,
      onWarning: voidWarn,
    });

    serviceBindings[browserBinding] = {
      name: BROWSER_SHIM_WORKER_NAME,
      entrypoint: BROWSER_SHIM_ENTRYPOINT,
    };

    const attachLocalBrowser =
      !options.collectOnly && (shimMode === 'local' || shimMode === 'lazy');
    shimWorkerConfig = convertV4MiniflareOptions({
      name: BROWSER_SHIM_WORKER_NAME,
      modules: [
        {
          type: 'ESModule',
          path: join(workerDir, '__void_browser_shim.mjs'),
          contents: createBrowserShimWorkerScript(shimMode, {
            maxLocalConcurrency: LOCAL_BROWSER_CONCURRENCY,
          }),
        },
      ],
      modulesRoot: workerDir,
      compatibilityDate: wranglerCompat.compatibilityDate,
      compatibilityFlags: wranglerCompat.compatibilityFlags ?? [],
      serviceBindings: {
        HOST: hostBridge.handle,
      },
      ...(attachLocalBrowser ? { browserRendering: { binding: 'LOCAL_BROWSER' } } : {}),
    });
  }

  if (Object.keys(serviceBindings).length > 0) {
    mfOptions.serviceBindings = serviceBindings;
  }

  // One persistence root for every local resource: miniflare 5 replaced the
  // per-product `d1Persist`/`kvPersist`/`r2Persist` with `resourcePersistencePath`,
  // which it splits into `<root>/d1`, `<root>/kv`, `<root>/r2`. The root is
  // `<persistDir>/v3`, the same one `@cloudflare/vite-plugin` derives from
  // `persistState: { path: '.void' }` for the dev server and the one
  // `getMiniflareDatabasePath` (migration runner, drizzle plugin, auth bootstrap)
  // addresses: `.void/v3/d1/miniflare-D1DatabaseObject/<hash>.sqlite`. Passing
  // `persistDir` itself would open a second, empty database under `.void/d1`.
  // Set only when a resource is bound, as the per-product options were.
  if (mfOptions.d1Databases || mfOptions.kvNamespaces || mfOptions.r2Buckets) {
    mfOptions.resourcePersistencePath = join(persistDir, 'v3');
  }

  const mainConfig = convertV4MiniflareOptions(mfOptions);
  if (shimWorkerConfig) {
    mainConfig.workers.push(...shimWorkerConfig.workers);
  }
  const mf = new Miniflare(mainConfig);

  return {
    throttle,
    routeConcurrency: browserConcurrency,
    async collect(scope?: { pages?: boolean; routes?: boolean }): Promise<PrerenderCollection> {
      return readPrerenderCollectionResponse(
        await mf.dispatchFetch(`http://localhost${PRERENDER_PATHS_ENDPOINT}`, {
          method: 'POST',
          ...(scope
            ? {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(scope),
              }
            : {}),
        }),
      );
    },
    async fetchPath(path: string, headers?: Record<string, string>): Promise<Response> {
      return mf.dispatchFetch(`http://localhost${path}`, {
        redirect: 'manual',
        headers: { 'Accept-Encoding': 'identity', ...headers },
      });
    },
    async fetchPageData(path: string): Promise<Response> {
      return mf.dispatchFetch(`http://localhost${path}`, {
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'identity',
          Purpose: 'prefetch',
          'X-VoidPages': 'true',
          'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        },
      });
    },
    async close() {
      await mf.dispose();
    },
  };
}

export async function collectPrerenderPaths(
  options: CloudflarePrerenderOptions,
): Promise<Array<string>> {
  const runner = await createCloudflarePrerenderRunner({ ...options, collectOnly: true });
  try {
    return (await runner.collect({ pages: true, routes: false })).paths;
  } finally {
    await runner.close();
  }
}

function ensureStatic404(clientDir: string): void {
  const file = join(clientDir, '404.html');
  if (existsSync(file)) {
    return;
  }
  mkdirSync(clientDir, { recursive: true });
  writeFileSync(file, renderDefaultErrorPage(404));
}

/**
 * Prerender static pages (`output: "static"`) and/or flagged `GET` routes
 * (`export const prerender = true`) by spinning up Miniflare with the built worker.
 */
export async function prerenderPages(
  options: CloudflarePrerenderOptions & { clientDir: string },
): Promise<PrerenderRunResult> {
  const prerenderStaticPages = options.prerenderStaticPages ?? true;
  const collectPages = options.collectPages ?? prerenderStaticPages;
  const runner = await createCloudflarePrerenderRunner(options);
  try {
    const collected = await runner.collect({ pages: collectPages, routes: true });
    const paths = collectPages ? collected.paths : [];
    const routes = collected.routes;

    let pageResult: PrerenderResult = { rendered: [], failed: [] };
    if (prerenderStaticPages) {
      if (paths.length === 0) {
        await renderBoundary404(options.clientDir, () =>
          runner.fetchPath('/__void/static-not-found'),
        );
      } else {
        pageResult = await renderPrerenderPaths(
          paths,
          options.clientDir,
          (path) => runner.fetchPath(path),
          (path) => runner.fetchPageData(path),
          (path, outputFile, error) => {
            if (error !== undefined) {
              voidWarn(`prerender ${path} failed: ${error}`);
            } else {
              voidLog(`prerender ${pc.blue(outputFile)}`);
            }
          },
          'cloudflare',
          {
            concurrency: runner.routeConcurrency,
            throttle: runner.throttle,
          },
        );
        await renderBoundary404(options.clientDir, () =>
          runner.fetchPath('/__void/static-not-found'),
        );
        ensureStatic404(options.clientDir);
      }
    }

    let routeResult: PrerenderResult = { rendered: [], failed: [] };
    if (routes.length > 0) {
      routeResult = await renderPrerenderRoutes(
        routes,
        options.clientDir,
        (path) => runner.fetchPath(path, { [PRERENDER_ROUTE_REQUEST_HEADER]: '1' }),
        (path, error) => {
          if (error !== undefined) {
            voidWarn(`prerender route ${path} failed: ${error}`);
          } else {
            voidLog(`prerender ${pc.blue(path)}`);
          }
        },
        {
          concurrency: runner.routeConcurrency,
          throttle: runner.throttle,
          onWarning: voidWarn,
        },
      );
    } else {
      cleanPrerenderedRoutesOutput(options.clientDir);
    }

    return {
      paths,
      routes,
      rendered: [...pageResult.rendered, ...routeResult.rendered],
      failed: [...pageResult.failed, ...routeResult.failed],
      ...(pageResult.failed.length > 0 ? { failedPages: pageResult.failed } : {}),
      ...(routeResult.failed.length > 0 ? { failedRoutes: routeResult.failed } : {}),
    };
  } finally {
    await runner.close();
  }
}

type NodeRunnerConfig =
  | { mode: 'collect'; ssrDir: string; clientDir?: string }
  | {
      mode: 'collect-and-render';
      ssrDir: string;
      clientDir: string;
      prerenderStaticPages: boolean;
      collectPages: boolean;
    };

async function runNodePrerenderRunner<T>(root: string, config: NodeRunnerConfig): Promise<T> {
  const runnerPath = join(root, '.void', 'prerender-runner.mjs');
  mkdirSync(dirname(runnerPath), { recursive: true });
  writeFileSync(
    runnerPath,
    `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import {
  cleanPrerenderedRoutesOutput,
  readPrerenderCollectionResponse,
  renderBoundary404,
  renderPrerenderPaths,
  renderPrerenderRoutes,
} from ${JSON.stringify(nodeRendererUrl)};

const config = JSON.parse(process.argv[2]);
const { mode, ssrDir, clientDir, prerenderStaticPages = true, collectPages = prerenderStaticPages } = config;

const appUrl = pathToFileURL(join(ssrDir, "app.js")).href;
const app = await import(appUrl);
const fetch = app.default?.fetch;
if (!fetch) {
  console.error("[void] No default export with fetch() found in app.js");
  process.exit(1);
}

// The second argument is the Hono env. Its marker is what lets the built app
// answer path discovery and bypass the prerendered-route manifest during builds;
// HTTP servers never pass it.
async function collect(scope) {
  return readPrerenderCollectionResponse(
    await fetch(
      new Request("http://localhost${PRERENDER_PATHS_ENDPOINT}", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(scope),
      }),
      { __VOID_PRERENDER: "1" },
    ),
  );
}

async function renderPaths(paths) {
  if (!clientDir || paths.length === 0) return { rendered: [], failed: [] };
  return renderPrerenderPaths(
    paths, clientDir,
    (path) => fetch(new Request("http://localhost" + path)),
    (path) => fetch(new Request("http://localhost" + path, {
      headers: { "Accept": "application/json", "Purpose": "prefetch", "X-VoidPages": "true", "X-VoidPages-Version": ${JSON.stringify(PAGES_PROTOCOL_VERSION)} },
    })),
    undefined,
    "node",
  );
}

async function renderRoutes(routes) {
  if (!clientDir) return { rendered: [], failed: [] };
  if (routes.length === 0) {
    cleanPrerenderedRoutesOutput(clientDir);
    return { rendered: [], failed: [] };
  }
  return renderPrerenderRoutes(
    routes,
    clientDir,
    (path) => fetch(new Request("http://localhost" + path, { headers: { ${JSON.stringify(PRERENDER_ROUTE_REQUEST_HEADER)}: "1" } }), { __VOID_PRERENDER: "1" }),
  );
}

if (mode === "collect") {
  const collected = await collect({ pages: true, routes: false });
  process.stdout.write(JSON.stringify(collected));
} else {
  const collected = await collect({ pages: collectPages, routes: true });
  const paths = collectPages ? collected.paths : [];
  const routes = collected.routes;
  const pageResult = prerenderStaticPages ? await renderPaths(paths) : { rendered: [], failed: [] };
  if (prerenderStaticPages && clientDir) {
    await renderBoundary404(clientDir, () => fetch(new Request("http://localhost/__void/static-not-found"), { __VOID_PRERENDER: "1" }));
  }
  const routeResult = await renderRoutes(routes);
  process.stdout.write(JSON.stringify({
    paths,
    routes,
    pageRendered: pageResult.rendered,
    routeRendered: routeResult.rendered,
    rendered: [...pageResult.rendered, ...routeResult.rendered],
    failed: [...pageResult.failed, ...routeResult.failed],
    failedPages: pageResult.failed,
    failedRoutes: routeResult.failed,
  }));
}
`,
  );

  try {
    return await new Promise<T>((resolve, reject) => {
      execFile(
        process.execPath,
        [runnerPath, JSON.stringify(config)],
        { env: buildEnv(), cwd: root, maxBuffer: 10 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (stderr) {
            process.stderr.write(stderr);
          }
          if (error) {
            reject(new Error(`Prerender child process failed: ${error.message}`));
            return;
          }
          try {
            // The generated child writes the result for this runner operation.
            resolve(JSON.parse(stdout) as T);
          } catch {
            reject(new Error(`Failed to parse prerender output: ${stdout}`));
          }
        },
      );
    });
  } finally {
    try {
      unlinkSync(runnerPath);
    } catch {
      // Ignore cleanup failures for the temporary prerender runner.
    }
  }
}

export async function collectPrerenderPathsNode(options: {
  root: string;
  ssrDir: string;
  clientDir?: string;
}): Promise<Array<string>> {
  const result = await runNodePrerenderRunner<PrerenderCollection>(options.root, {
    mode: 'collect',
    ssrDir: options.ssrDir,
    clientDir: options.clientDir,
  });
  return result.paths;
}

/**
 * Prerender pages and/or flagged routes for Node.js targets by spawning a child process.
 *
 * Uses a child process to avoid mutating `process.env` in the parent Vite
 * build process. The child imports the built app, collects prerender paths
 * from the internal endpoint, renders each page/route, and returns the result.
 */
export async function prerenderPagesNode(options: {
  root: string;
  ssrDir: string;
  clientDir: string;
  prerenderStaticPages?: boolean;
  collectPages?: boolean;
}): Promise<PrerenderRunResult> {
  const prerenderStaticPages = options.prerenderStaticPages ?? true;
  const collectPages = options.collectPages ?? prerenderStaticPages;
  const result = await runNodePrerenderRunner<
    PrerenderRunResult & { pageRendered: Array<string>; routeRendered: Array<string> }
  >(options.root, {
    mode: 'collect-and-render',
    ssrDir: options.ssrDir,
    clientDir: options.clientDir,
    prerenderStaticPages,
    collectPages,
  });
  if (prerenderStaticPages && result.paths.length > 0) {
    ensureStatic404(options.clientDir);
  }

  for (const path of result.pageRendered ?? []) {
    voidLog(`prerender ${pc.blue(outputFileForPath(path, 'node'))}`);
  }
  for (const path of result.routeRendered ?? []) {
    voidLog(`prerender ${pc.blue(path)}`);
  }
  for (const { path, error } of result.failed) {
    voidWarn(`prerender ${path} failed: ${error}`);
  }

  return {
    paths: result.paths,
    routes: result.routes,
    rendered: result.rendered,
    failed: result.failed,
    ...(result.failedPages && result.failedPages.length > 0
      ? { failedPages: result.failedPages }
      : {}),
    ...(result.failedRoutes && result.failedRoutes.length > 0
      ? { failedRoutes: result.failedRoutes }
      : {}),
  };
}
