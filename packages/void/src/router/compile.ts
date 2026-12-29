import { fileURLToPath } from 'node:url';
import type { AppCallGate, SandboxInstanceType } from '@void/deploy-core';
import { basename, relative } from 'pathslash';
import { normalizePath } from 'vite';
import type { VoidAuthProvider } from '../auth/providers.ts';
import type { DevRedirectRule, HeaderRule } from '../cli/types.ts';
import type { MySqlAuthDateType, NotFoundHandling } from '../config.ts';
import type { MigrationPlanBundle } from '../migrations/plan.ts';
import { createBoundaryManifest } from '../pages/boundary-plans.ts';
import { resolveLayoutIds } from '../pages/layout-resolution.ts';
import { patternToRegex } from '../pages/manifest.ts';
import { cloudflareQueueName } from '../queues/cloudflare-names.ts';
import type { CloudflareQueueNames } from '../queues/cloudflare-names.ts';
import { generateQueueResolverSource } from '../queues/dispatch.ts';
import type { DevAppCallTargets } from '../runtime/app-call/apps.ts';
import { INTERNAL_BINDING_EXACT_NAMES, INTERNAL_BINDING_PREFIXES } from '../runtime/env/raw.ts';
import { ASSET_EXTENSIONS } from '../runtime/routing/assets.ts';
import type { SegmentParams } from '../runtime/routing/segment-params.ts';
import { DEFAULT_SANDBOX_CLASS_NAME } from '../sandbox/config.ts';
import { readModuleExports } from '../shared/module-exports.ts';
import { parseRouteSegment } from '../shared/route-segment.ts';
import { grantedAppCalls, webSocketRouteMeta } from './app-callers.ts';
import { ISR_BUILD_ID_PLACEHOLDER } from './isr-build-id.ts';
import type { ScanResult } from './scan.ts';

const FETCH_SERVER_PATH = fileURLToPath(import.meta.resolve('#self/runtime/fetch-server'));
const ROUTING_RUNTIME_PATH = fileURLToPath(import.meta.resolve('#self/runtime/routing'));
const CSP_RUNTIME_PATH = fileURLToPath(import.meta.resolve('#self/runtime/csp'));

/** Hex escapes keep Hono's own checks for `{`, `}` and `(` away from fixed text. */
function honoRegexText(text: string): string {
  let escaped = '';
  for (const char of text) {
    escaped +=
      /[\w~-]/.test(char) || char > '\u007f'
        ? char
        : `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
  }
  return escaped;
}

/**
 * The path Hono registers for a route pattern. Hono only reads a param at the start of
 * a segment, so `~[username]` becomes `:username{~[^/]+}`, which captures `~ada`. The
 * routing runtime removes the fixed text again (see `stripSegmentParams`).
 */
export function honoRoutePath(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => {
      const parsed = parseRouteSegment(segment);
      return parsed.kind === 'mixed'
        ? `:${parsed.name}{${honoRegexText(parsed.prefix)}[^/]+${honoRegexText(parsed.suffix)}}`
        : segment;
    })
    .join('/');
}

/** Record the fixed text around each param of `pattern` under the path Hono registers. */
export function addSegmentParams(segmentParams: SegmentParams, pattern: string): void {
  const path = honoRoutePath(pattern);
  for (const segment of pattern.split('/')) {
    const parsed = parseRouteSegment(segment);
    if (parsed.kind === 'mixed') {
      (segmentParams[path] ??= {})[parsed.name] = [parsed.prefix, parsed.suffix];
    }
  }
}

/** The pattern a page is registered with: Hono can't match a named catch-all followed by `/`. */
function pageRoutePattern(page: { pattern: string; catchAll: boolean }, options: CompileOptions) {
  return options.trailingSlash && page.catchAll ? page.pattern.slice(0, -1) : page.pattern;
}

function pushDefaultErrorPageHelpers(
  lines: Array<string>,
  options: CompileOptions,
  pages = true,
): void {
  lines.push(
    `const __errorRenderer = __createErrorRenderer(${JSON.stringify({ dev: options.dev === true, projectRoot: options.projectRoot, homeDir: options.homeDir })});`,
  );
  if (pages) {
    lines.push(
      '__routingRuntime.onError(__createPageErrorHandler(__matchedRoutes, __errorRenderer.onError));',
    );
  }
}

export type AuthCompileOptions = {
  authRuntimePath: string;
  authConfigPath: string | null;
  authDatabasePath: string;
  authSchemaPath: string;
  authDateType?: MySqlAuthDateType;
  dialect: 'sqlite' | 'postgresql' | 'mysql';
  providers: Array<VoidAuthProvider> | null;
};

export type CompileOptions = {
  trailingSlash?: boolean;
  /** Absolute path to the void/_env module */
  runtimeEnvPath: string;
  /** Absolute path to the project's `email/` directory; enables `__emailHandler`. */
  emailDir?: string;
  /** Absolute path to the project root */
  projectRoot: string;
  /** Absolute path to the current user's home directory */
  homeDir: string;
  /** Whether to inject React Fast Refresh preamble in dev SSR HTML. */
  reactRefresh: boolean;
  /**
   * Whether the generated route module is being compiled for the Vite dev
   * server. Also picks the manual trigger auth rule: dev accepts only
   * `x-void-dev-trigger`; every build requires the platform proxy token.
   */
  dev?: boolean;
  /**
   * Token for local dev manual trigger endpoints (`x-void-dev-trigger`).
   * Stable for a dev-server process so tooling can print paste-ready curl
   * commands.
   */
  devTriggerToken?: string;
  /**
   * The Access identity `getAccessIdentity()` returns on the dev server, from
   * `VOID_DEV_ACCESS_EMAIL`. Only emitted when `dev` is true.
   */
  devAccessEmail?: string;
  /**
   * The projects allowed to call this app, by their `callers` name (`appCallers`). Mounts the
   * route gate, which refuses an app call unless the route file that answers it grants the caller.
   * Exported as `__voidAppCallers`, which the dev server and the native `VoidAppCall` entrypoint
   * check the calling project against. Unset without `callers`.
   */
  appCallers?: AppCallGate['callers'];
  /** The other apps' dev servers that `callApp()` reaches. Only emitted when `dev` is true. */
  devAppCalls?: DevAppCallTargets;
  /** Whether the app has `apps` or `callers`, so its Node entry takes app calls into account. */
  appCalls?: boolean;
  /** Auth configuration (null = disabled) */
  auth: AuthCompileOptions | null;
  /** `node`/`bun`/`deno` target — omits executionCtx from ALS context */
  nodeTarget?: boolean;
  /** Managed Cloudflare build whose dispatch worker owns edge routing. */
  managedDispatch?: boolean;
  /** Absolute path to the binding handler module (for /__void/* native binding access) */
  bindingHandlerPath?: string;
  /** Absolute path to the migration handler module */
  migrationHandlerPath?: string;
  /** Bundled migration SQL entries */
  migrations?: Array<{ name: string; sql: string }>;
  /** Build-time migration execution plans for protocol v2 workers */
  migrationPlanBundle?: MigrationPlanBundle;
  /** Custom binding names configured through inference.bindings. */
  bindingNames?: { d1?: string; kv?: string; r2?: string };
  /** Header rules from routing.headers config. */
  headerRules?: Array<HeaderRule>;
  /** Pre-route redirects and rewrites. */
  redirectRules?: Array<DevRedirectRule>;
  /**
   * Post-asset fallback rules (plain `_redirects` 200 + `routing.fallbacks`).
   * Only fire when no route/SSR handler matched — emitted inside Hono's
   * `notFound` hook on runtimes without managed dispatch. Empty/undefined
   * skips the fallback middleware entirely.
   */
  fallbackRules?: Array<DevRedirectRule>;
  /** Resolved Vite build directory for hashed client assets. */
  assetsDir?: string;
  /** Explicit prerender paths from void.json routing.prerender */
  explicitPrerenderPaths?: Array<string>;
  /** Absolute path to the internal WebSocket runtime module */
  webSocketRuntimePath?: string;
  /** Absolute path to the internal Live runtime module */
  liveRuntimePath?: string;
  /** Whether the app uses void/live. */
  hasLive?: boolean;
  /** Removed WebSocket and `durable-objects/` classes retained to preserve their storage. */
  durableObjectTombstones?: Array<string>;
  /** Cloudflare queue names chosen by `void deploy --platform cloudflare`. */
  cloudflareQueueNames?: CloudflareQueueNames;
  /** `csp` from void.config.ts. Unset mounts no CSP step, report route or nonce. */
  csp?: true | import('../runtime/csp/policy.ts').CspConfig;
  /** `'sha256-…'` sources for inline scripts Void builds into pages, such as the Markdown copy button. */
  cspScriptHashes?: Array<string>;
};

export type SsrCompileOptions = {
  /** Absolute path to src/main.ssr.ts(x) */
  serverEntryPath: string;
  /** Relative project path for src/main.client.ts(x), e.g. src/main.client.tsx */
  clientEntryRelativePath: string;
};

export type PagesCompileOptions = {
  /** Absolute path to pages/ directory */
  pagesDir: string;
  /** Pages directory relative to Vite root, e.g. "pages" — used for manifest key lookup */
  pagesDirRelative: string;
  /** Virtual module ID for the client entry (used for asset tags) */
  clientEntryId: string;
  /** Virtual module ID for the islands client entry (used for island asset tags) */
  islandClientEntryId?: string;
  /** Virtual module ID for the md plugin's client entry (script execution) */
  mdClientEntryId?: string;
  /** Head config from void.json */
  headConfig?: import('../pages/head.ts').HeadConfig;
};

/**
 * Returns a lookup that gives each key its own identifier suffix. The suffix
 * keeps the key's ASCII letters and digits; keys that clean up to the same
 * text (user-list.ts and user_list.ts, or two CJK names of one length) get a
 * counter so the generated consts never clash.
 */
function createIdentifierNames(): (key: string) => string {
  const byKey = new Map<string, string>();
  const used = new Set<string>();
  return (key) => {
    const known = byKey.get(key);
    if (known !== undefined) {
      return known;
    }
    let base = '';
    for (const char of key.split('')) {
      const alphanumeric =
        (char >= '0' && char <= '9') ||
        (char >= 'a' && char <= 'z') ||
        (char >= 'A' && char <= 'Z');
      base += alphanumeric ? char : '_';
    }
    let name = base;
    for (let n = 2; used.has(name); n++) {
      name = `${base}_${n}`;
    }
    used.add(name);
    byKey.set(key, name);
    return name;
  };
}

/**
 * Generate the code for the virtual route table module (virtual:void-routes).
 * This module creates a Hono app with:
 * - Middleware registered via app.use()
 * - Routes registered with lazy-loaded handlers and auto-conversion
 */
export function compileRouteTable(
  scan: ScanResult,
  routesDir: string,
  middlewareDir: string,
  jobsDir: string,
  queuesDir: string,
  ssr: SsrCompileOptions | null,
  options: CompileOptions,
  pages: PagesCompileOptions | null = null,
  /**
   * Merged ISR revalidate config (number | Record<string, number>) baked into
   * the route table as `__VOID_ISR_REVALIDATE`. `undefined` (the default)
   * emits `= undefined;` so non-ISR builds are unaffected — the const is only
   * imported/used when the entry wires ISR.
   */
  mergedRevalidate?: number | Record<string, number>,
  /** Ordered page TTL policy used by native ISR before the flat fallback map. */
  isrPages?: ReadonlyArray<{ pattern: string; revalidate?: number }>,
  /** Raw object-form routing.revalidate config for inherit-eligible pages. */
  isrPathRevalidate?: Record<string, number>,
): string {
  const lines: Array<string> = [];
  const auth = options.auth;
  const middleware = scan.middlewareDiagnostic ? [] : scan.middleware;
  const webSockets = scan.websockets ?? [];
  const directoryDiagnostic = scan.directoryMiddleware?.diagnostic;
  const middlewareDiagnostic = directoryDiagnostic ?? scan.middlewareDiagnostic;
  if (middlewareDiagnostic && !options.dev) {
    throw new Error(middlewareDiagnostic);
  }
  const directory = directoryDiagnostic ? undefined : scan.directoryMiddleware;
  const guardFiles = new Set(Object.values(directory?.chains ?? {}).flat());
  const guardNames = new Map(Array.from(guardFiles, (file, i) => [file, `__directoryGuard${i}`]));
  const wrapWithDirectoryMiddleware = (file: string, handler: string): string => {
    const chain = directory?.chains[file];
    if (!chain) {
      return handler;
    }
    const guards = chain.map(
      (guard) =>
        `[${JSON.stringify(relative(options.projectRoot, `${routesDir}/${guard}`))}, ${guardNames.get(guard)}${options.dev ? '.default' : ''}]`,
    );
    return `__routingRuntime.directoryMiddleware([${guards.join(', ')}], ${handler}, __directoryNotFound)`;
  };
  const managedDispatch =
    options.nodeTarget !== true && options.dev !== true && options.managedDispatch === true;

  lines.push(
    `import { AsyncLocalStorage } from "node:async_hooks";`,
    `import { Hono, createRoutingRuntime as __createRoutingRuntime, createHttpRouteHandler as __createHttpRouteHandler, createErrorRenderer as __createErrorRenderer, createPageGetHandler as __createPageGetHandler, createStaticNotFound as __createStaticNotFound, createPageMutationHandler as __createPageMutationHandler, createPageRouteMarker as __createPageRouteMarker, markRouteHandler as __markRouteHandler, createPagesFallback as __createPagesFallback, createModuleLoader as __createModuleLoader, createClientAssetTags as __createClientAssetTags, createManifestLoader as __createManifestLoader, createSsrFallback as __createSsrFallback, createAssetNotFound as __createAssetNotFound, buildPrerenderPath as __buildPrerenderPath, hasRuntimeCredential as __hasRuntimeCredential, scopeMiddleware as __scopeMiddleware } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
  );
  if (pages) {
    lines.push(
      `import { createPageErrorHandler as __createPageErrorHandler } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
    );
  }
  if (options.nodeTarget) {
    lines.push(
      `import { withNodeRequest as __withNodeRequest, serveNodeRequest as __serveNodeRequest } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
      `const withRuntimeEnv = (_env, fn) => __withNodeRequest(fn);`,
      // The built Node server and the Node dev server both enter through here.
      ...(options.appCalls
        ? [
            `import { appCallEntry as __appCallEntry } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
          ]
        : []),
      `export function __voidServeNode(request, env) { return __serveNodeRequest(app, request, env, __voidDevAuth${options.appCalls ? ', __appCallEntry' : ''}${options.dev === true && options.appCallers ? ', __voidDevAppCall' : ''}); }`,
    );
  } else {
    lines.push(`import { withRuntimeEnv } from ${JSON.stringify(options.runtimeEnvPath)};`);
  }
  if (options.dev === true && options.devAccessEmail) {
    lines.push(
      `globalThis[Symbol.for("void.devAccessEmail.v1")] = ${JSON.stringify(options.devAccessEmail)};`,
    );
  }
  if (options.dev === true && options.devAppCalls) {
    lines.push(
      `globalThis[Symbol.for("void.devAppCalls.v1")] = ${JSON.stringify(options.devAppCalls)};`,
    );
  }
  if (options.appCallers) {
    lines.push(
      `export const __voidAppCallers = ${JSON.stringify(options.appCallers)};`,
      `import { appCallRouteGate as __appCallRouteGate, grantAppCalls as __grantAppCalls, grantAppSockets as __grantAppSockets } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
    );
  }
  // The dev server's check of calls from other dev servers. A production build never emits it.
  if (options.dev === true && options.appCallers) {
    lines.push(
      `import { enterDevAppCall as __enterDevAppCall } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
      'export const __voidDevAppCall = (request) => __enterDevAppCall(request, __voidAppCallers);',
    );
  }

  if (auth) {
    const authImports = ['runVoidAuthMiddleware', 'handleVoidAuthRequest', 'runVoidAuthMigrations'];
    if (webSockets.length > 0) {
      authImports.push('resolveVoidAuthState as __resolveVoidAuthStateRuntime');
    }
    lines.push(
      `import { ${authImports.join(', ')} } from ${JSON.stringify(auth.authRuntimePath)};`,
      `import { __voidAuthDatabase } from ${JSON.stringify(auth.authDatabasePath)};`,
      `import { migrationSchema as __voidAuthMigrationSchema } from ${JSON.stringify(auth.authSchemaPath)};`,
    );
    if (auth.authConfigPath) {
      lines.push(`import __voidAuthConfig from ${JSON.stringify(auth.authConfigPath)};`);
    }
  }
  if (
    (webSockets.length > 0 || options.durableObjectTombstones?.length) &&
    options.webSocketRuntimePath
  ) {
    lines.push(
      `import { createWebSocketDurableObject as __createWebSocketDurableObject, createTombstoneDurableObject as __createTombstoneDurableObject, forwardWebSocketRequest as __forwardWebSocketRequest, __registerWebSocketRoutes } from ${JSON.stringify(options.webSocketRuntimePath)};`,
    );
  }
  if (options.hasLive && options.liveRuntimePath) {
    lines.push(
      `import { createLiveDurableObject as __createLiveDurableObject } from ${JSON.stringify(options.liveRuntimePath)};`,
    );
  }
  lines.push('');

  for (const [i, mw] of middleware.entries()) {
    lines.push(`import middleware${i} from ${JSON.stringify(`${middlewareDir}/${mw.filePath}`)};`);
  }
  for (const [file, name] of guardNames) {
    lines.push(
      `import ${options.dev ? '* as ' : ''}${name} from ${JSON.stringify(`${routesDir}/${file}`)};`,
    );
  }
  for (let i = 0; i < webSockets.length; i++) {
    const route = webSockets[i];
    lines.push(`import websocket${i} from ${JSON.stringify(`${routesDir}/${route.filePath}`)};`);
  }
  lines.push('');

  if (auth) {
    lines.push(
      `const __voidAuthOptions = { dialect: ${JSON.stringify(auth.dialect)}, providers: ${JSON.stringify(auth.providers)}, userConfig: ${auth.authConfigPath ? '__voidAuthConfig' : 'undefined'}, dev: ${JSON.stringify(options.dev === true)} };`,
    );
    if (webSockets.length > 0) {
      lines.push(
        'const __resolveVoidAuthState = (request, env, runtime) => __resolveVoidAuthStateRuntime(request, env, runtime, __voidAuthDatabase);',
      );
    }
    lines.push('');
  }

  lines.push(`const app = new Hono();`);
  // Route files may use dotted names (`feed.xml.ts`), so `c.rewrite()` must still reach them.
  const routePatterns: Array<string> = [];
  for (const r of scan.routes) {
    routePatterns.push(r.pattern);
  }
  if (
    pages &&
    (scan.pages.pages.length > 0 ||
      scan.pages.boundaries?.some(
        (boundary) => boundary.kind === 'not-found' && !boundary.directory,
      ))
  ) {
    for (const p of scan.pages.pages) {
      routePatterns.push(p.pattern);
    }
  }
  const segmentParams: SegmentParams = {};
  for (const route of scan.routes) {
    addSegmentParams(segmentParams, route.pattern);
  }
  if (pages) {
    for (const page of scan.pages.pages) {
      addSegmentParams(segmentParams, pageRoutePattern(page, options));
    }
  }
  const usedExts = new Set<string>();
  for (const p of routePatterns) {
    const m = /\.([A-Za-z0-9]+)$/.exec(p);
    if (m) {
      usedExts.add(m[1].toLowerCase());
    }
  }
  const blockedExts = ASSET_EXTENSIONS.filter((e) => !usedExts.has(e));
  lines.push(
    `const __routingRuntime = __createRoutingRuntime(app, ${JSON.stringify({ dev: options.dev === true, nodeTarget: options.nodeTarget === true, managedDispatch, blockedAssetExtensions: blockedExts, middlewareDiagnostic, ...(Object.keys(segmentParams).length > 0 && { segmentParams }) })});`,
    'export const requestContext = __routingRuntime.requestContext;',
    'app.use(__routingRuntime.contextMiddleware);',
    'app.use(__routingRuntime.requestMiddleware);',
    '',
  );
  // First, so it refuses an app call before CSP, routing rules, Better Auth or app middleware runs.
  if (options.appCallers) {
    lines.push('app.use(__appCallRouteGate);', '');
  }
  // Before routing rules, auth and app middleware: they read and replace `c.get('csp')`,
  // and the report endpoint must answer signed-out pages too.
  if (options.csp) {
    const cspOptions = {
      config: options.csp,
      dev: options.dev === true,
      pages: pages !== null,
      ...(options.cspScriptHashes?.length && { scriptHashes: options.cspScriptHashes }),
    };
    lines.push(
      `import { createCspMiddleware as __createCspMiddleware } from ${JSON.stringify(CSP_RUNTIME_PATH)};`,
      `app.use(__createCspMiddleware(${JSON.stringify(cspOptions)}));`,
      '',
    );
  }

  // Edge routing middleware. Every target without managed platform dispatch
  // owns routing end-to-end, including native Cloudflare production builds.
  // Managed bundles omit it because dispatch applies the same rules first.
  const emitEdgeRules = !managedDispatch;
  const fallbackRulesJson = JSON.stringify(
    emitEdgeRules && options.fallbackRules?.length
      ? options.dev
        ? options.fallbackRules
        : stripOriginForProd(options.fallbackRules)
      : undefined,
  );
  if (emitEdgeRules && options.redirectRules?.length) {
    compileRoutingRulesMiddleware(lines, options.redirectRules, options.dev === true);
  }

  // After routing rules, which ignore the action key as platform dispatch does,
  // and before auth and user middleware, so their c.redirect() drops it too and
  // they can ask `c.isPageRequest()`.
  if (pages) {
    const pagePatterns = options.trailingSlash
      ? `[${scan.pages.pages.map((page) => patternToRegex(page.pattern)).join(', ')}]`
      : 'undefined';
    // The marker and the Pages fallback read the same routing, so
    // c.isPageRequest() expects the not-found page exactly where it renders.
    lines.push(
      `import { matchedRoutes as __matchedRoutes } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
      `const __pagesFallbackRouting = { routing: __routingRuntime, fallbackRules: ${fallbackRulesJson}, trailingSlash: ${options.trailingSlash === true}, pagePatterns: ${pagePatterns} };`,
      `app.use(__createPageRouteMarker(__matchedRoutes, { notFoundPage: ${createBoundaryManifest(scan.pages).root ? '__pagesFallbackRouting' : 'false'} }));`,
    );
  }

  const headerRules = emitEdgeRules ? options.headerRules : undefined;
  if (headerRules?.length) {
    lines.push(`const __headerRules = ${JSON.stringify(headerRules)};`);
  }
  if (auth) {
    if (headerRules?.length) {
      lines.push('app.use("*", __routingRuntime.headerMiddleware(__headerRules, "auth-error"));');
    }
    lines.push(
      'app.use(async (c, next) => {',
      '  return runVoidAuthMiddleware(c, next, __voidAuthOptions, __voidAuthDatabase);',
      '});',
      '',
    );
  }

  if (headerRules?.length) {
    lines.push('app.use("*", __routingRuntime.headerMiddleware(__headerRules));');
  }

  for (const [i, { paths }] of middleware.entries()) {
    const handler = paths
      ? `__scopeMiddleware(middleware${i}, ${JSON.stringify(paths)})`
      : `middleware${i}`;
    lines.push(`app.use(${handler});`);
  }
  if (middleware.length > 0) {
    lines.push('');
  }

  // WebSocket upgrades must enter the Hono app so global auth and user
  // middleware run before the Durable Object receives the request. Register
  // them before HTTP routes to preserve WebSocket priority when both route
  // kinds share a path, while non-upgrade requests continue through normally.
  if (webSockets.length > 0) {
    lines.push(
      'const __isWebSocketUpgrade = (c) => c.req.raw.headers.get("upgrade")?.toLowerCase() === "websocket";',
    );
  }
  for (let i = 0; i < webSockets.length; i++) {
    const route = webSockets[i];
    const forward = `(c) => __forwardWebSocketRequest(c.req.raw, c.env, __voidWebSocketRoutes[${i}])`;
    const apps = options.appCallers ? grantedAppCalls(options.appCallers, route) : [];
    lines.push(
      `const __wsHandler${i} = ${wrapWithDirectoryMiddleware(route.filePath, forward)};`,
      `app.all(${JSON.stringify(route.pattern)}, ${apps.length > 0 ? '__grantAppSockets(' : ''}__markRouteHandler((c, next) => {`,
      '  if (!__isWebSocketUpgrade(c)) return next();',
      `  return __wsHandler${i}(c);`,
      `}, __isWebSocketUpgrade)${apps.length > 0 ? `, ${JSON.stringify(apps)})` : ''});`,
    );
  }
  if (webSockets.length > 0) {
    lines.push('');
  }

  if (auth) {
    lines.push(
      'app.all("/api/auth", __markRouteHandler(async (c) => {',
      '  return handleVoidAuthRequest(c, __voidAuthOptions, __voidAuthDatabase);',
      '}));',
      '',
      'app.all("/api/auth/*", __markRouteHandler(async (c) => {',
      '  return handleVoidAuthRequest(c, __voidAuthOptions, __voidAuthDatabase);',
      '}));',
      '',
    );
  }

  // Register routes with lazy-loaded handlers (shared loader per file)
  const seenFiles = new Set<string>();
  const routeNames = createIdentifierNames();
  for (const route of scan.routes) {
    const filePath = `${routesDir}/${route.filePath}`;
    const loaderName = `_load_${routeNames(route.filePath)}`;

    if (!seenFiles.has(route.filePath)) {
      seenFiles.add(route.filePath);
      lines.push(
        `const ${loaderName} = __createModuleLoader(() => import(${JSON.stringify(filePath)}), ${JSON.stringify(options.dev !== true)});`,
      );
    }

    const apps = options.appCallers ? grantedAppCalls(options.appCallers, route) : [];
    const handler = (method: string) => {
      const unguarded = `__createHttpRouteHandler(${loaderName}, ${JSON.stringify(method)})`;
      const guarded = wrapWithDirectoryMiddleware(route.filePath, unguarded);
      const marked = guarded === unguarded ? unguarded : `__markRouteHandler(${guarded})`;
      return apps.length > 0 ? `__grantAppCalls(${marked}, ${JSON.stringify(apps)})` : marked;
    };
    if (route.methods.length === 0) {
      // No recognized HTTP exports — register as all()
      lines.push(
        `app.all(${JSON.stringify(honoRoutePath(route.pattern))}, ${handler('default')});`,
      );
    } else {
      for (const method of route.methods) {
        const honoMethod = method.toLowerCase();
        lines.push(
          `app.${honoMethod}(${JSON.stringify(honoRoutePath(route.pattern))}, ${handler(method)});`,
        );
      }
    }
  }
  lines.push('');

  if (webSockets.length > 0) {
    const roomRoute = (route: (typeof webSockets)[number]) =>
      webSocketRouteMeta(route, options.appCallers);
    for (let i = 0; i < webSockets.length; i++) {
      const route = webSockets[i];
      lines.push(
        `export const ${route.className} = __createWebSocketDurableObject(websocket${i}, ${JSON.stringify(
          roomRoute(route),
        )}, ${auth ? '__voidAuthOptions' : 'undefined'}, ${auth ? '__resolveVoidAuthState' : 'undefined'});`,
      );
    }
    lines.push(
      '',
      `const __voidWebSocketRoutes = ${JSON.stringify(webSockets.map(roomRoute))};`,
      '',
    );
  }
  for (let i = 0; i < webSockets.length; i++) {
    lines.push(`__voidWebSocketRoutes[${i}].key = websocket${i}.key;`);
  }
  if (webSockets.length > 0 && options.webSocketRuntimePath) {
    // Register after `key` is attached so getRoom() shares the client's addressing.
    lines.push('__registerWebSocketRoutes(__voidWebSocketRoutes);');
  }
  for (const className of options.durableObjectTombstones ?? []) {
    lines.push(
      `export const ${className} = __createTombstoneDurableObject(${JSON.stringify(className)});`,
    );
  }
  if (options.durableObjectTombstones?.length) {
    lines.push('');
  }

  if (options.hasLive) {
    lines.push('export const VoidLiveStreamDurableObject = __createLiveDurableObject();', '');
  }

  // Pages mode — generate page route handlers
  const pageNames = createIdentifierNames();
  const rootNotFound = pages && createBoundaryManifest(scan.pages).root;
  const hasPageRoutes = pages && (scan.pages.pages.length > 0 || rootNotFound);
  if (
    pages &&
    (scan.pages.pages.length > 0 ||
      scan.pages.boundaries?.some(
        (boundary) => boundary.kind === 'not-found' && !boundary.directory,
      ))
  ) {
    compilePageRoutes(lines, scan, pages, options, pageNames);
  }
  if (guardFiles.size) {
    if (!hasPageRoutes) {
      pushDefaultErrorPageHelpers(lines, options, false);
    }
    lines.push(
      `import { renderDirectoryNotFound as __renderDirectoryNotFound } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
      `function __directoryNotFound(c) { return __renderDirectoryNotFound(c, __errorRenderer${rootNotFound ? ', __voidRootNotFound' : ''}); }`,
    );
  }
  if (options.nodeTarget) {
    lines.push(
      // The name stays, so that preview also reads it from an app that an older Void built.
      `export { isIntentionalNotFound as __voidIsDirectoryDenial } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};`,
    );
  }

  if (!pages || !createBoundaryManifest(scan.pages).root) {
    lines.push(
      'export async function __voidRenderStaticNotFound() { return new Response(null, { status: 204 }); }',
    );
  }

  // Ordinary HTTP hooks are fallbacks for WebSocket paths. Explicit API and
  // Pages handlers win for their methods; upgrades were forwarded above.
  for (let i = 0; i < webSockets.length; i++) {
    lines.push(
      `app.all(${JSON.stringify(webSockets[i].pattern)}, __markRouteHandler(__wsHandler${i}));`,
    );
  }
  if (webSockets.length > 0) {
    lines.push('');
  }

  const trackAssetMisses = !options.nodeTarget && (!managedDispatch || Boolean(pages || ssr));
  const registerNotFound = (handler: string): void => {
    const tracked = trackAssetMisses ? `__routingRuntime.trackNotFound(${handler})` : handler;
    lines.push(`app.notFound(${tracked});`);
  };
  if (trackAssetMisses) {
    lines.push('app.notFound(__routingRuntime.trackNotFound());');
  }
  if (
    pages &&
    (scan.pages.pages.length > 0 ||
      scan.pages.boundaries?.some(
        (boundary) => boundary.kind === 'not-found' && !boundary.directory,
      ))
  ) {
    registerNotFound(
      `__createPagesFallback({ ...__pagesFallbackRouting, ${createBoundaryManifest(scan.pages).root ? 'pageNotFound: __voidRootNotFound, ' : ''}errors: __errorRenderer, assetsDir: ${JSON.stringify(options.assetsDir)} })`,
    );
  }

  compilePrerenderCollector(lines, scan, ssr, options, pageNames, pages?.pagesDirRelative);

  if (ssr) {
    lines.push(
      `const getClientAssetTags = __createClientAssetTags(${JSON.stringify({ entryId: ssr.clientEntryRelativePath, entryUrl: '/' + ssr.clientEntryRelativePath, kind: 'ssr', dev: options.dev === true, reactRefresh: options.reactRefresh })});`,
    );
    registerNotFound(
      `__createSsrFallback({ routing: __routingRuntime, nodeTarget: ${JSON.stringify(options.nodeTarget === true)}, assetsDir: ${JSON.stringify(options.assetsDir)}, fallbackRules: ${fallbackRulesJson}, load: () => import(${JSON.stringify(ssr.serverEntryPath)}), assets: getClientAssetTags })`,
    );
  } else if (
    emitEdgeRules &&
    (options.fallbackRules?.length ||
      options.redirectRules?.some((rule) => rule.status === 200) ||
      (!options.nodeTarget && options.headerRules?.length)) &&
    !(
      pages &&
      (scan.pages.pages.length > 0 ||
        scan.pages.boundaries?.some(
          (boundary) => boundary.kind === 'not-found' && !boundary.directory,
        ))
    )
  ) {
    registerNotFound(
      `__createAssetNotFound({ routing: __routingRuntime, nodeTarget: ${JSON.stringify(options.nodeTarget === true)}, assetsDir: ${JSON.stringify(options.assetsDir)}, fallbackRules: ${fallbackRulesJson} })`,
    );
  }

  if (scan.jobs.length > 0) {
    for (let i = 0; i < scan.jobs.length; i++) {
      const job = scan.jobs[i];
      lines.push(`const job${i}Crons = ${JSON.stringify(job.crons)};`);
    }
    lines.push(
      '',
      // Workers log capture keeps only an error's own name, message and stack (not
      // AggregateError.errors or cause), so each job logs its own error, with the job file
      // and cron, as soon as it fails.
      'export async function scheduled(controller, env, ctx) {',
      '  const run = async (job, loadJob) => {',
      '    try {',
      '      const mod = await loadJob();',
      "      if (typeof mod.default !== 'function') {",
      '        throw new Error(`Cron handler at ${job} requires a callable default export`);',
      '      }',
      '      await mod.default(controller, env, ctx);',
      '    } catch (error) {',
      '      console.error(`[void] Scheduled job ${job} failed for cron "${controller.cron}":`, error);',
      '      return { job, error };',
      '    }',
      '  };',
      '  const tasks = [];',
    );
    for (let i = 0; i < scan.jobs.length; i++) {
      const job = scan.jobs[i];
      const filePath = JSON.stringify(`${jobsDir}/${job.filePath}`);
      const label = JSON.stringify(relative(options.projectRoot, `${jobsDir}/${job.filePath}`));
      lines.push(
        `  if (job${i}Crons.includes(controller.cron)) tasks.push(run(${label}, () => import(${filePath})));`,
      );
    }
    lines.push(
      '  const failures = (await Promise.all(tasks)).filter(Boolean);',
      '  if (failures.length) {',
      '    throw new AggregateError(failures.map((failure) => failure.error), `Scheduled jobs failed: ${failures.map((failure) => failure.job).join(", ")}`);',
      '  }',
      '}',
      '',
    );
  } else {
    lines.push('export async function scheduled() {}', '');
  }

  const triggers: Array<string> = [];

  if (scan.jobs.length > 0 || scan.queues.length > 0) {
    // Builds embed no per-build secret: one would change the Worker on every rebuild.
    // Without the platform proxy token, nobody may call these endpoints.
    // The runtime's entry took the credential before app middleware ran (record 0103).
    lines.push(
      'function __voidTriggerUnauthorized() {',
      `  return !__hasRuntimeCredential(${JSON.stringify(options.dev === true ? 'dev' : 'project')});`,
      '}',
      '',
    );
  }

  if (scan.jobs.length > 0) {
    const crons = [...new Set(scan.jobs.flatMap((job) => job.crons))];
    lines.push(
      `const __jobCrons = ${JSON.stringify(crons)};`,
      'const __scheduledHandler = async (request, env, ctx) => {',
      '  if (__voidTriggerUnauthorized()) return Response.json({ error: "unauthorized" }, { status: 401 });',
      '  const { cron, scheduledTime } = await request.json();',
      // In dev, report a cron that no job exports, as the framework dev trigger does.
      // Deployed Workers keep answering 200: the platform relay treats 404 as a legacy Worker.
      '  if (__VOID_SERVE && !__jobCrons.includes(cron)) {',
      '    return Response.json({ error: `No cron handler matches "${cron}"` }, { status: 404 });',
      '  }',
      '  const controller = { cron, scheduledTime, noRetry() {} };',
      '  await scheduled(controller, env, ctx);',
      '  return Response.json({ ok: true });',
      '};',
      '',
    );
    triggers.push('"/__void/scheduled": __scheduledHandler');
  }

  if (scan.queues.length > 0) {
    const queueNames = scan.queues.map((queue) => queue.name);
    const cloudflareNames = options.cloudflareQueueNames;
    lines.push(
      generateQueueResolverSource(
        queueNames,
        cloudflareNames && queueNames.map((name) => cloudflareQueueName(name, cloudflareNames)),
      ),
      '',
    );
    const queueLabels = scan.queues.map((queue) =>
      relative(options.projectRoot, `${queuesDir}/${queue.filePath}`),
    );
    lines.push(
      `const __queueLabels = ${JSON.stringify(queueLabels)};`,
      // Queue dispatch as a standalone function — called directly by native queue handler
      // and via the authenticated HTTP route. No global mutable state needed.
      // It logs why a batch failed: the native handler throws only "queue: Handler failed.",
      // the HTTP route returns no handler error, and the Void Cloud relay ignores `error`.
      'export async function __processQueue(payload, env) {',
      '  const queueSuffix = payload.queue;',
      '  const __queueIndex = __resolveQueueIndex(queueSuffix);',
      '  if (__queueIndex === -1) {',
      '    const __error = `No unambiguous queue handler matches "${String(queueSuffix)}"`;',
      '    console.error(`[void] ${__error}`);',
      '    return { ok: false, error: __error };',
      '  }',
      '  const __decisions = new Map();',
      '  function __wrapMsg(m) {',
      '    let decided = false;',
      '    return {',
      '      id: m.id, timestamp: new Date(m.timestamp), body: m.body, attempts: m.attempts,',
      '      ack() { if (!decided) { decided = true; __decisions.set(m.id, { action: "ack" }); } },',
      '      retry(opts) { if (!decided) { decided = true; __decisions.set(m.id, { action: "retry", ...(opts?.delaySeconds != null ? { delaySeconds: opts.delaySeconds } : {}) }); } },',
      '    };',
      '  }',
      '  const __msgs = payload.messages.map(__wrapMsg);',
      '  const batch = {',
      '    queue: queueSuffix,',
      '    messages: __msgs,',
      '    ackAll() { for (const m of __msgs) m.ack(); },',
      '    retryAll(opts) { for (const m of __msgs) m.retry(opts); },',
      '  };',
      '  let __ok = true;',
      '  try {',
      '    switch (__queueIndex) {',
    );
    for (let i = 0; i < scan.queues.length; i++) {
      const q = scan.queues[i];
      lines.push(
        `      case ${i}: {`,
        `        const mod = await import(${JSON.stringify(`${queuesDir}/${q.filePath}`)});`,
        "        if (typeof mod.default !== 'function') {",
        '          throw new Error("queue handler at " + __queueLabels[__queueIndex] + " has no default export");',
        '        }',
        '        await mod.default(batch, env);',
        '        break;',
        '      }',
      );
    }
    lines.push(
      '    }',
      '  } catch (error) {',
      '    console.error(`[void] Queue handler ${__queueLabels[__queueIndex]} failed for queue "${String(queueSuffix)}":`, error);',
      '    __ok = false;',
      '  }',
      '  return { ok: __ok, ...(__decisions.size > 0 ? { decisions: Object.fromEntries(__decisions) } : {}) };',
      '}',
      '',
      'const __queueHandler = async (request, env) => {',
      '  if (__voidTriggerUnauthorized()) return Response.json({ error: "unauthorized" }, { status: 401 });',
      '  const payload = await request.json();',
      '  const result = await __processQueue(payload, env);',
      // In dev, report a queue that no handler exports with 404, as the framework dev trigger does.
      // Deployed Workers keep answering 200: the platform relay treats 404 as a legacy Worker.
      '  if (__VOID_SERVE && __resolveQueueIndex(payload.queue) === -1) return Response.json(result, { status: 404 });',
      '  return Response.json(result);',
      '};',
      '',
    );
    triggers.push('"/__void/queue": __queueHandler');
  }

  // Inbound email: the first recipient pattern in scanner order wins, then `_default`.
  const email = scan.email;
  const emailDir = options.emailDir;
  if (emailDir && email && (email.addresses.length > 0 || email.defaultHandler)) {
    if (email.defaultHandler) {
      lines.push(
        `const __emailDefault = () => import(${JSON.stringify(`${emailDir}/${email.defaultHandler}`)});`,
      );
    }
    for (let i = 0; i < email.addresses.length; i++) {
      const def = email.addresses[i];
      lines.push(
        `const __emailAddr${i} = () => import(${JSON.stringify(`${emailDir}/${def.filePath}`)});`,
      );
    }
    if (email.addresses.length > 0) {
      lines.push('const __emailPatterns = [');
      for (let i = 0; i < email.addresses.length; i++) {
        const def = email.addresses[i];
        const path = `${emailDir}/${def.filePath}`;
        lines.push(
          `  { re: new RegExp(${JSON.stringify(def.pattern.regexSource)}, "i"), params: ${JSON.stringify(def.pattern.paramNames)}, path: ${JSON.stringify(path)}, load: __emailAddr${i} },`,
        );
      }
      lines.push('];');
    }
    lines.push(
      '',
      'export async function __emailHandler(message, env, ctx, __opts) {',
      // Match the wire recipient: `createMessageProxy` already stripped the slug from `message.to`.
      // Keep the case; patterns use the `i` flag so captured tags stay intact.
      '  const __platformTo = message ? message.__voidPlatformTo : undefined;',
      '  const __to = String((__platformTo ?? (message && message.to)) || "");',
      '  const __localFull = __to.split("@")[0] || "";',
      // With a slug configured, `<slug>[+<tag>]` routes on the tag; a bare `<slug>@` has an empty tag.
      '  let __local = __localFull;',
      '  if (__opts && __opts.slug) {',
      '    const __plus = __localFull.indexOf("+");',
      '    __local = __plus === -1 ? "" : __localFull.slice(__plus + 1);',
      '  }',
    );
    if (email.addresses.length > 0) {
      lines.push(
        '  for (const __p of __emailPatterns) {',
        '    const __m = __p.re.exec(__local);',
        '    if (!__m) continue;',
        '    const __params = {};',
        '    for (let __i = 0; __i < __p.params.length; __i++) {',
        '      __params[__p.params[__i]] = __m[__i + 1];',
        '    }',
        '    const __mod = await __p.load();',
        '    if (typeof __mod.default !== "function") {',
        '      throw new Error("email handler at " + __p.path + " has no default export");',
        '    }',
        '    return await __mod.default(message, env, ctx, { params: __params });',
        '  }',
      );
    }
    if (email.defaultHandler) {
      const defaultPath = `${emailDir}/${email.defaultHandler}`;
      lines.push(
        '  const __dmod = await __emailDefault();',
        '  if (typeof __dmod.default !== "function") {',
        `    throw new Error("email handler at " + ${JSON.stringify(defaultPath)} + " has no default export");`,
        '  }',
        '  return await __dmod.default(message, env, ctx, { params: {} });',
      );
    } else {
      // Reject unmatched mail so the sender gets a bounce instead of silent loss.
      lines.push(
        '  if (typeof message.setReject === "function") {',
        String.raw`    message.setReject("no handler matched recipient \"" + __to + "\" — add email/_default.ts to handle unmatched mail");`,
        '  }',
      );
    }
    lines.push('}', '');
  }

  // Void answers its whole namespace before the app. App middleware or a catch-all route that
  // answered one of these calls first would lose the queue batch, cron run or binding call.
  const internalRoutes = [
    ...(triggers.length > 0
      ? [
          `  const trigger = request.method === "POST" ? { ${triggers.join(', ')} }[pathname] : undefined;`,
          '  if (trigger) {',
          // The scope a server-side `fetch` in a handler reads.
          '    return requestContext.run({ request, executionCtx: ctx }, async () => {',
          '      try {',
          '        return await trigger(request, env, ctx);',
          '      } catch (error) {',
          '        return Response.json({ error: String(error) }, { status: 500 });',
          '      }',
          '    });',
          '  }',
        ]
      : []),
    options.bindingHandlerPath
      ? '  return __voidHandleBindingCall(request);'
      : '  return new Response(null, { status: 404 });',
  ];

  // /__void/migrate handler — runs bundled DB + auth migrations in-worker
  if (options.migrationHandlerPath && (options.migrations?.length || auth)) {
    const d1BindingName = options.bindingNames?.d1;
    lines.push(
      `import { createMigrationHandler as __createMigrationHandler } from ${JSON.stringify(options.migrationHandlerPath)};`,
      `const __migrations = ${JSON.stringify(options.migrations)};`,
      `const __migrationPlanBundle = ${JSON.stringify(options.migrationPlanBundle)};`,
    );
    if (d1BindingName) {
      lines.push(
        `function __voidGetMigrationEnv() {
  const env = __getRawEnv();
  if (!env || env[${JSON.stringify(d1BindingName)}] == null) return env;
  return { ...env, DB: env[${JSON.stringify(d1BindingName)}] };
}`,
      );
    } else {
      lines.push('function __voidGetMigrationEnv() { return __getRawEnv(); }');
    }
    lines.push(
      // Answers with the verdict the runtime's entry recorded for this request.
      'function __voidCreateMigrationRequestHandler(includeAuthMigrations, includePlanBundle) {',
      '  const handler = __createMigrationHandler(',
      '    __voidGetMigrationEnv(),',
      '    __migrations,',
    );
    if (auth) {
      lines.push(
        '    includeAuthMigrations ? () => runVoidAuthMigrations(__voidGetMigrationEnv(), __voidAuthOptions, __voidAuthMigrationSchema) : undefined,',
      );
    } else {
      lines.push('    undefined,');
    }
    lines.push(
      '    includePlanBundle ? __migrationPlanBundle : undefined,',
      '  );',
      '  return (request) => handler(request, __hasRuntimeCredential("project"));',
      '}',
      'export async function __voidHandleInternalRoute(request, pathname, env, ctx) {',
      '  if (request.method === "POST" && pathname === "/__void/migrate") {',
      `    return __voidCreateMigrationRequestHandler(${auth ? 'true' : 'false'}, false)(request);`,
      '  }',
      '  if (request.method === "GET" && pathname === "/__void/migrate/capabilities") {',
      `    return __voidCreateMigrationRequestHandler(${auth ? 'true' : 'false'}, true)(request);`,
      '  }',
      '  if (request.method === "POST" && pathname === "/__void/migrate/app") {',
      '    return __voidCreateMigrationRequestHandler(false, true)(request);',
      '  }',
      '  if (request.method === "GET" && pathname.startsWith("/__void/migrate/app/attempt/")) {',
      '    return __voidCreateMigrationRequestHandler(false, true)(request);',
      '  }',
    );
    if (auth) {
      lines.push(
        '  if (request.method === "POST" && pathname === "/__void/migrate/auth") {',
        '    return __voidCreateMigrationRequestHandler(true, true)(request);',
        '  }',
      );
    }
    lines.push(...internalRoutes, '}', '');
  } else {
    lines.push(
      'export async function __voidHandleInternalRoute(request, pathname, env, ctx) {',
      ...internalRoutes,
      '}',
      '',
    );
  }

  // /__void/* handler — native binding access via WfP dispatch (platform-deployable builds only)
  if (options.bindingHandlerPath) {
    lines.push(
      `import { createBindingHandler as __createBindingHandler } from ${JSON.stringify(options.bindingHandlerPath)};`,
      'let __voidBindingApp;',
      'function __voidHandleBindingCall(request) {',
      '  if (!__hasRuntimeCredential("project")) return Response.json({ error: "unauthorized" }, { status: 403 });',
      '  if (!__voidBindingApp) __voidBindingApp = __createBindingHandler(__getRawEnv());',
      '  const url = new URL(request.url);',
      '  url.pathname = url.pathname.slice(7);',
      '  return __voidBindingApp.fetch(new Request(url.toString(), request));',
      '}',
      '',
    );
  }

  // Request-scoped raw env — safe for concurrent requests (uses ALS, not a module global).
  // The worker entry wraps each request in __withRawEnv(env, fn). Internal route handlers
  // read it via __getRawEnv() which returns the per-request value from AsyncLocalStorage.
  lines.push(
    'const __rawEnvStore = new AsyncLocalStorage();',
    'export function __withRawEnv(env, fn) { return __rawEnvStore.run(env, fn); }',
    'function __getRawEnv() { return __rawEnvStore.getStore(); }',
    // Manual trigger auth (`/__void/scheduled`, `/__void/queue`) is fixed when the
    // module is compiled, not read from `import.meta.env.DEV`: a build with
    // NODE_ENV=development still has DEV=true, and must keep the proxy-token
    // rule. Only the Vite dev server compiles with `dev: true`.
    `const __VOID_SERVE = ${JSON.stringify(options.dev === true)};`,
    // The token the Worker entry checks for dev triggers. Builds have none.
    `export const __voidDevAuth = ${options.dev === true ? JSON.stringify(options.devTriggerToken ?? crypto.randomUUID()) : 'undefined'};`,
    // Baked ISR policy. The ordered page table preserves explicit opt-outs and
    // object-config inheritance before the flat fallback map is consulted.
    // `__VOID_ISR_DEPLOYMENT_ID` is the fallback ISR cache namespace, used when the
    // Worker has no version metadata binding. It MUST be a COMPILE-TIME LITERAL so every
    // isolate shares one id (edge-cache keys, KV keys, and the `revalidate()` purge path
    // must all agree). Builds emit a fixed placeholder that the routing plugin replaces
    // with a digest of the bundle, so an unchanged app rebuilds byte for byte.
    `export const __VOID_ISR_REVALIDATE = ${JSON.stringify(mergedRevalidate)};`,
    `export const __VOID_ISR_PAGES = ${JSON.stringify(isrPages)};`,
    `export const __VOID_ISR_PATH_REVALIDATE = ${JSON.stringify(isrPathRevalidate)};`,
    `export const __VOID_ISR_DEPLOYMENT_ID = ${JSON.stringify(ISR_BUILD_ID_PLACEHOLDER)};`,
    '',
    `export default app;`,
  );

  return lines.join('\n');
}

function compilePrerenderCollector(
  lines: Array<string>,
  scan: ScanResult,
  ssr: SsrCompileOptions | null,
  options: CompileOptions,
  pageNames: (componentId: string) => string,
  pagesDirRelative: string | undefined,
): void {
  const staticPaths = scan.pages.pages
    .filter((page) => page.shouldPrerender && page.params.length === 0 && !page.catchAll)
    .map((page) => page.pattern);
  const dynamicPages = scan.pages.pages.filter(
    (page) =>
      page.shouldPrerender &&
      page.hasGetPrerenderPaths &&
      (page.params.length > 0 || page.catchAll),
  );
  const explicitPaths = options.explicitPrerenderPaths ?? [];

  lines.push(
    `export async function __voidCollectPrerenderPaths(request, env, ctx) {`,
    `  return withRuntimeEnv(env, async () => {`,
  );
  if (options.nodeTarget) {
    lines.push(`    return requestContext.run({ request }, async () => {`);
  } else {
    lines.push(`    return requestContext.run({ request, executionCtx: ctx }, async () => {`);
  }
  lines.push(`      const paths = [];`);

  for (const path of staticPaths) {
    lines.push(`      paths.push(${JSON.stringify(path)});`);
  }

  for (const page of dynamicPages) {
    const loaderName = `_pload_${pageNames(page.componentId)}`;
    lines.push(
      `      {`,
      `        const mod = await ${loaderName}();`,
      `        if (typeof mod.getPrerenderPaths === "function") {`,
      `          const paramSets = await mod.getPrerenderPaths();`,
      `          if (Array.isArray(paramSets)) {`,
    );
    // Name the file that defines getPrerenderPaths() in build errors.
    const file = [pagesDirRelative, page.serverPath ?? page.componentPath]
      .filter(Boolean)
      .join('/');
    lines.push(
      `            for (let index = 0; index < paramSets.length; index++) {`,
      `              paths.push(__buildPrerenderPath(${JSON.stringify(page.pattern)}, paramSets[index], ${JSON.stringify(file)}, index));`,
      `            }`,
      `          }`,
      `        }`,
      `      }`,
    );
  }

  if (ssr) {
    lines.push(
      `      {`,
      `        const mod = await import(${JSON.stringify(ssr.serverEntryPath)});`,
      `        if (typeof mod.getPrerenderPaths === "function") {`,
      `          const ssrPaths = await mod.getPrerenderPaths();`,
      `          if (Array.isArray(ssrPaths)) {`,
      `            for (const path of ssrPaths) {`,
      `              if (typeof path === "string") paths.push(path);`,
      `            }`,
      `          }`,
      `        }`,
      `      }`,
    );
  }

  for (const path of explicitPaths) {
    lines.push(`      paths.push(${JSON.stringify(path)});`);
  }

  lines.push(
    options.trailingSlash
      ? `      return [...new Set(paths.map((path) => path.endsWith("/") ? path : path + "/"))];`
      : `      return [...new Set(paths)];`,
    `    });`,
    `  }, ctx);`,
    `}`,
    '',
  );
}

const virtualDevUrl = (id: string): string => '/@id/__x00__' + id;

function compilePageRoutes(
  lines: Array<string>,
  scan: ScanResult,
  pages: PagesCompileOptions,
  options: CompileOptions,
  pageNames: (componentId: string) => string,
): void {
  lines.push(`import { renderPage } from "virtual:void-pages-renderer";`);
  if (options.dev) {
    lines.push(`import { getVoidPagesDevCss } from "virtual:void-pages-dev-assets";`);
  }

  const hasIslandPages = scan.pages.pages.some((p) => p.renderMode === 'island');
  if (hasIslandPages) {
    lines.push(`import { renderIslandPage } from "virtual:void-islands-renderer";`);
  }
  lines.push('', `const __voidHeadConfig = ${JSON.stringify(pages.headConfig ?? null)};`, '');
  pushDefaultErrorPageHelpers(lines, options);

  // Build manifest-key mapping for each page and its layout chain
  // so CSS collection can be scoped to the active route only
  const relPagesDir = pages.pagesDirRelative;
  const pageCssKeys: Record<string, Array<string>> = {};
  const pageDevRootPhases: Record<string, Array<Array<string>>> = {};
  const boundaryManifest = createBoundaryManifest(scan.pages);
  const projectRoot = options.projectRoot;
  const toDevRootUrl = (absolutePath: string): string =>
    '/' + absolutePath.replaceAll('\\', '/').slice(projectRoot.replaceAll('\\', '/').length + 1);
  for (const page of scan.pages.pages) {
    const keys: Array<string> = [];
    const routeRootPhases: Array<Array<string>> = [
      [
        virtualDevUrl(
          page.island ? (pages.islandClientEntryId ?? pages.clientEntryId) : pages.clientEntryId,
        ),
      ],
    ];
    if (page.island && pages.mdClientEntryId) {
      routeRootPhases[0].push(virtualDevUrl(pages.mdClientEntryId));
    }
    const layoutIds = resolveLayoutIds(page, scan.pages.layouts, scan.pages.namedLayouts);
    const layoutRoots: Array<string> = [];
    for (const layoutId of layoutIds) {
      const layout = scan.pages.layouts.find(
        (l) => (l.directory ? `${l.directory}/layout` : 'layout') === layoutId,
      );
      if (layout) {
        keys.push(`${relPagesDir}/${layout.filePath}`);
        layoutRoots.push(toDevRootUrl(`${pages.pagesDir}/${layout.filePath}`));
        continue;
      }
      const named = scan.pages.namedLayouts.find((nl) => {
        const id = nl.directory ? `${nl.directory}/_layouts/${nl.name}` : `_layouts/${nl.name}`;
        return id === layoutId;
      });
      if (named) {
        keys.push(`${relPagesDir}/${named.filePath}`);
        layoutRoots.push(toDevRootUrl(`${pages.pagesDir}/${named.filePath}`));
      }
    }
    keys.push(`${relPagesDir}/${page.componentPath}`);
    routeRootPhases.push(layoutRoots, [toDevRootUrl(`${pages.pagesDir}/${page.componentPath}`)]);
    pageCssKeys[page.componentId] = keys;
    pageDevRootPhases[page.componentId] = routeRootPhases.filter((phase) => phase.length > 0);
  }
  for (const plan of Object.values(boundaryManifest.plans)) {
    const files = [...scan.pages.layouts, ...scan.pages.namedLayouts].flatMap((layout) => {
      const id =
        'name' in layout
          ? layout.directory
            ? layout.directory + '/_layouts/' + layout.name
            : '_layouts/' + layout.name
          : layout.directory
            ? layout.directory + '/layout'
            : 'layout';
      const key = scan.pages.pages.some((page) => page.componentId === id)
        ? id.replace(/(^|\/)([^/]+)$/, '$1_$2')
        : id;
      return plan.layouts.includes(key) ? [layout.filePath] : [];
    });
    files.push(plan.filePath);
    pageCssKeys[plan.id] = files.map((file) => `${relPagesDir}/${file}`);
    pageDevRootPhases[plan.id] = [
      [virtualDevUrl(pages.clientEntryId)],
      files.map((file) => toDevRootUrl(`${pages.pagesDir}/${file}`)),
    ];
  }
  lines.push('const __loadPagesManifest = __createManifestLoader();');
  // A boundary's optional `.server` companion supplies head(); its module loads only when that boundary renders.
  const boundaryHeadLoaders: Record<string, string> = {};
  const boundaryHeadModules = new Map<string, string>();
  for (const plan of Object.values(boundaryManifest.plans)) {
    const serverPath = scan.pages.boundaries?.find(
      (boundary) => boundary.filePath === plan.filePath,
    )?.serverPath;
    if (!serverPath) {
      continue;
    }
    let loader = boundaryHeadModules.get(serverPath);
    if (!loader) {
      loader = `__boundaryHead${boundaryHeadModules.size}`;
      boundaryHeadModules.set(serverPath, loader);
      lines.push(
        `const ${loader} = __createModuleLoader(() => import(${JSON.stringify(`${pages.pagesDir}/${serverPath}`)}));`,
      );
    }
    boundaryHeadLoaders[plan.id] = loader;
  }
  // Emitted once and shared by reference, so route count doesn't multiply its size.
  if (boundaryHeadModules.size) {
    lines.push(
      `const __voidBoundaryHeads = { ${Object.entries(boundaryHeadLoaders)
        .map(([id, loader]) => `${JSON.stringify(id)}: ${loader}`)
        .join(', ')} };`,
    );
  }
  const boundaryHeadsOption = boundaryHeadModules.size
    ? 'boundaryHeads: __voidBoundaryHeads, '
    : '';
  const assetMetadata = {
    pageCssKeys,
    devRootPhases: options.dev ? pageDevRootPhases : undefined,
    dev: options.dev === true,
  };
  const devCssOption = options.dev ? ', devCss: getVoidPagesDevCss' : '';
  lines.push(
    `const getPagesAssetTags = __createClientAssetTags({ ...${JSON.stringify({ ...assetMetadata, entryId: pages.clientEntryId, entryUrl: '/@id/__x00__' + pages.clientEntryId, kind: 'pages' })}${devCssOption} }, __loadPagesManifest);`,
  );
  if (hasIslandPages && pages.islandClientEntryId) {
    lines.push(
      `const getIslandsAssetTags = __createClientAssetTags({ ...${JSON.stringify({ ...assetMetadata, entryId: pages.islandClientEntryId, entryUrl: '/@id/__x00__' + pages.islandClientEntryId, extraEntryId: pages.mdClientEntryId, extraEntryUrl: pages.mdClientEntryId ? '/@id/__x00__' + pages.mdClientEntryId : undefined, kind: 'islands' })}${devCssOption} }, __loadPagesManifest);`,
    );
  }

  // Pages with clientProps render without a request and reset the head to the defaults,
  // so every page payload says what they are.
  const hasClientPropsPages = scan.pages.pages.some((page) => page.clientProps);
  if (boundaryManifest.root) {
    const island = scan.pages.pages.length > 0 && scan.pages.pages.every((page) => page.island);
    lines.push(
      `const __voidRootNotFoundOptions = { ${boundaryHeadsOption}componentId: ${JSON.stringify(boundaryManifest.root)}, load: async () => ({ loader: () => new Response(null, { status: 404 }) }), render: ${island ? 'renderIslandPage' : 'renderPage'}, assets: ${island && pages.islandClientEntryId ? 'getIslandsAssetTags' : 'getPagesAssetTags'}, headConfig: __voidHeadConfig, renderOptions: ${JSON.stringify({ renderMode: island ? 'island' : 'server', dev: options.dev === true, ...(hasClientPropsPages && { defaultHead: true }), boundaries: { notFound: boundaryManifest.root, errors: boundaryManifest.rootErrors ?? [] } })} }; const __voidRootNotFound = __createPageGetHandler(__voidRootNotFoundOptions); export const __voidRenderStaticNotFound = __createStaticNotFound({ ...__voidRootNotFoundOptions, render: renderPage, assets: getPagesAssetTags });`,
    );
  }

  const seenServerFiles = new Set<string>();
  for (const page of scan.pages.pages) {
    const safeId = pageNames(page.componentId);

    let serverImportPath: string | null = null;
    if (page.serverPath) {
      serverImportPath = `${pages.pagesDir}/${page.serverPath}`;
    }

    if (serverImportPath && !seenServerFiles.has(serverImportPath)) {
      seenServerFiles.add(serverImportPath);
      const loaderName = `_pload_${safeId}`;
      lines.push(
        `const ${loaderName} = __createModuleLoader(() => import(${JSON.stringify(serverImportPath)}));`,
      );
    }

    // Generate inline head function for markdown pages without .server.ts
    let mdHeadRef: string | null = null;
    if (!serverImportPath && page.metadata && (page.metadata.title || page.metadata.description)) {
      const headObj: Record<string, unknown> = {};
      if (page.metadata.title) {
        headObj.title = page.metadata.title;
      }
      if (page.metadata.description) {
        headObj.meta = [{ name: 'description', content: page.metadata.description }];
      }
      const headVarName = `__mdHead_${safeId}`;
      lines.push(`const ${headVarName} = () => (${JSON.stringify(headObj)});`);
      mdHeadRef = headVarName;
    }

    // Choose renderer and asset tags based on normalized render mode
    const renderer = page.renderMode === 'island' ? 'renderIslandPage' : 'renderPage';
    const assetTags =
      page.renderMode === 'island' && pages.islandClientEntryId
        ? 'getIslandsAssetTags'
        : 'getPagesAssetTags';
    const trailingCatchAll = options.trailingSlash && page.catchAll;
    const pattern = honoRoutePath(pageRoutePattern(page, options));
    const catchAllParam = page.pattern.match(/:([^/{}]+)\{\.\+\}\/$/)?.[1];
    const middlewareBoundaries = `middlewareBoundaries: ${JSON.stringify({ notFound: boundaryManifest.root, errors: (boundaryManifest.pages[page.componentId]?.errors ?? []).filter((id) => !boundaryManifest.plans[id].directory) })}, `;
    const routeOptions = `{ ${boundaryHeadsOption}${serverImportPath ? 'load: _pload_' + safeId + ', ' : ''}${mdHeadRef ? 'head: ' + mdHeadRef + ', ' : ''}${trailingCatchAll ? `trailingSlash: true, catchAllParam: ${JSON.stringify(catchAllParam)}, ` : ''}${middlewareBoundaries}componentId: ${JSON.stringify(page.componentId)}, render: ${renderer}, assets: ${assetTags}, headConfig: __voidHeadConfig, renderOptions: ${JSON.stringify({ renderMode: page.renderMode, ...(options.dev === true ? { dev: true } : {}), ...(hasClientPropsPages && { defaultHead: true }), ...(boundaryManifest.pages[page.componentId] && { boundaries: boundaryManifest.pages[page.componentId] }) })} }`;
    lines.push(`app.get(${JSON.stringify(pattern)}, __createPageGetHandler(${routeOptions}));`);
    if (page.methods.includes('action') || page.methods.includes('actions')) {
      lines.push(
        `app.on(["POST", "PUT", "PATCH", "DELETE"], ${JSON.stringify(pattern)}, __createPageMutationHandler({ ...${routeOptions}, namedActions: ${JSON.stringify(page.methods.includes('actions'))} }));`,
      );
    }
  }
  lines.push('');
}

/** Asset fallthrough shared by native Void workers and Class A framework wrappers. */
export function compileAssetFallbackHelper(
  assetsDir = 'assets',
  serveSpaFallback = false,
  notFound: NotFoundHandling = 'none',
): string {
  return `import { createAssetFallback as __createAssetFallback } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};
const serveWithAssets = __createAssetFallback(${JSON.stringify({ assetsDir, serveSpaFallback, notFound })});
`;
}

export interface WorkerEntryOptions {
  workerExports?: string;
  /** Native readiness proves the actual served Worker version through this binding. */
  versionMetadataBinding?: string;
  /**
   * Redirect public HTTP requests to HTTPS before ISR and the app. Native
   * Cloudflare production builds only: managed dispatch enforces it there.
   */
  alwaysUseHttps?: boolean;
  hasQueues?: boolean;
  remote?: {
    remotePath: string;
    bindingNames?: { d1?: string; kv?: string; r2?: string };
  };
  assetsDir?: string;
  webSocketClasses?: Array<string>;
  /** Removed Durable Object classes, exported unless `worker.exports.ts` provides them. */
  durableObjectTombstones?: Array<string>;
  runtimeEnvPath?: string;
  /** Path to the `void/email` runtime used by the generated email handlers. */
  runtimeEmailPath?: string;
  envSchemaModule?: { importPath: string; helperPath: string };
  sandbox?:
    | boolean
    | {
        bindingName?: string;
        className?: string;
        instanceType?: SandboxInstanceType;
        runtimePath?: string;
      };
  /**
   * Emit an SPA-style fallback in the asset-fallthrough path: when
   * `assetConfig.not_found_handling = "none"`, the worker returns
   * `/index.html` for HTML navigations after user routes have run. Pages
   * and SSR apps leave this disabled so their 404s stay 404, unless they
   * set `routing.notFound` to `single-page-application`.
   */
  serveSpaFallback?: boolean;
  /** Emit native email and authenticated receipt handlers. Requires `__emailHandler`. */
  hasEmail?: boolean;
  live?: boolean | { bindingName?: string; className?: string };
  /**
   * Whether the entry is compiled for the Vite dev server. Dev lets void/live
   * send the real internal error message to the client. Built and preview
   * entries check that each live stream id is defined once.
   */
  dev?: boolean;
  /**
   * Whether this entry delivers calls from other apps itself, with `__voidAppCallers` from the route
   * module (`CompileOptions.appCallers`). The dev
   * entry passes the route module's `__voidDevAppCall` to the runtime to check calls from other dev
   * servers; a built entry exports the `VoidAppCall` entrypoint that other Workers'
   * `__VOID_APP_*` service bindings reach. Without it, neither check is in the Worker.
   */
  acceptsAppCalls?: boolean;
  /** Whether the app has `apps` or `callers`, so its entry takes app calls into account. */
  appCalls?: boolean;
  /**
   * When present, wraps the render path with the self-host ISR cache ladder.
   * `runtimePath` is the import specifier for `handleIsr`. The deployment id is
   * NOT passed here: it is the Worker version id when the build has a version
   * metadata binding, else the compile-time `__VOID_ISR_DEPLOYMENT_ID` const
   * imported from the route table. Absent for managed, dev, and non-ISR builds.
   */
  isr?: { runtimePath: string; queryAllowlist?: Record<string, Array<string>> };
  /**
   * Resolved `assetConfig.not_found_handling` for this build. Threaded to
   * `compileAssetFallbackHelper` so `routing.notFound: '404-page'` is honored
   * on the worker-first path. Defaults to `'none'`.
   */
  notFound?: NotFoundHandling;
  /**
   * User-defined Durable Object classes (`durable/` directory). Each entry is
   * imported from `filePath`, bound to `bindingName`, and re-exported as
   * `className` so wrangler's `durable_objects.bindings` can find it.
   */
  durableObjects?: Array<ResourceModuleEntry>;
  /**
   * Workflow definitions (`workflows/` directory). Each entry is imported from
   * `filePath`, bound to `bindingName`, and re-exported as `className` so
   * the Cloudflare `workflows` config can find it.
   */
  workflows?: Array<ResourceModuleEntry>;
  /**
   * The server env values that standalone workerd passes to the Worker as Secrets Store
   * bindings (`workerdServerEnvKeys`). Every entry point then replaces those bindings with
   * their values before it validates the env or runs app code, and fails while a `required`
   * one has no value. Set for a `target: "workerd"` build only: Cloudflare and the dev server
   * put the values themselves in `env`.
   */
  workerdServerEnv?: ReadonlyArray<{ key: string; required: boolean }>;
  /**
   * Take the scheme of each request from `X-Forwarded-Proto` (`withForwardedProto`). Set for a
   * `target: "workerd"` build only: standalone workerd gives the Worker an `http:` URL behind a
   * proxy that serves HTTPS, where Cloudflare and the dev server give it the scheme of the client.
   */
  forwardedProto?: boolean;
}

type ResourceModuleEntry = {
  bindingName: string;
  className: string;
  filePath: string;
  /** Path relative to the convention directory, for error messages. Defaults to the file name. */
  relativePath?: string;
  name?: string;
};

/**
 * Generate the Worker entry module code.
 * Re-exports the Hono app from the virtual module with an asset-serving
 * fallthrough: when the app returns 404, the entry tries env.ASSETS.fetch()
 * and adds proper Cache-Control headers (immutable for Vite-hashed /assets/*).
 *
 * When `hasQueues` is true, also exports a `queue()` method that passes the
 * native MessageBatch to `__processQueue` and applies its ack/retry
 * decisions. Managed delivery uses the `/__void/queue` route instead.
 *
 * When `remote` is provided, wraps the fetch handler to detect
 * remote mode (`__VOID_REMOTE`) and replace local bindings with
 * proxy-backed versions.
 */
export function compileWorkerEntry(options: WorkerEntryOptions = {}): string {
  const {
    hasQueues = false,
    versionMetadataBinding,
    alwaysUseHttps = false,
    remote,
    assetsDir = 'assets',
    webSocketClasses = [],
    durableObjectTombstones = [],
    runtimeEnvPath = 'void/_env',
    runtimeEmailPath = 'void/email',
    envSchemaModule,
    sandbox,
    serveSpaFallback = false,
    hasEmail = false,
    live,
    dev = false,
    acceptsAppCalls = false,
    appCalls = false,
    isr,
    notFound = 'none',
    durableObjects = [],
    workflows = [],
    workerdServerEnv = [],
    forwardedProto = false,
  } = options;
  const remotePath = remote?.remotePath;
  const remoteBindingNames = JSON.stringify(remote?.bindingNames);
  const createRemoteEnvCall = `createRemoteEnv(env${
    remote?.bindingNames ? `, ${remoteBindingNames}` : ''
  })`;
  const hasSandbox = sandbox === true || typeof sandbox === 'object';
  const sandboxClassName =
    typeof sandbox === 'object'
      ? (sandbox.className ?? DEFAULT_SANDBOX_CLASS_NAME)
      : DEFAULT_SANDBOX_CLASS_NAME;
  const sandboxBindingName =
    typeof sandbox === 'object' ? (sandbox.bindingName ?? 'SANDBOX') : 'SANDBOX';
  const sandboxRuntimePath =
    typeof sandbox === 'object' ? (sandbox.runtimePath ?? 'void/sandbox') : 'void/sandbox';
  const sandboxImport = hasSandbox
    ? `import { VoidPlatformSandbox as __VoidSandbox, __setSandboxBindingName } from ${JSON.stringify(sandboxRuntimePath)};\n`
    : '';
  const sandboxInstanceType = typeof sandbox === 'object' ? sandbox.instanceType : undefined;
  const sandboxExport = hasSandbox
    ? sandboxClassName === DEFAULT_SANDBOX_CLASS_NAME && !sandboxInstanceType
      ? `export { __VoidSandbox as SandboxV1 };\n__setSandboxBindingName(${JSON.stringify(sandboxBindingName)});\n`
      : `export class ${sandboxClassName} extends __VoidSandbox {${sandboxInstanceType ? ` protected override instanceType = ${JSON.stringify(sandboxInstanceType)} as const; ` : ''}}\n__setSandboxBindingName(${JSON.stringify(sandboxBindingName)});\n`
    : '';
  const hasLive = live === true || typeof live === 'object';
  const liveBindingName =
    typeof live === 'object' ? (live.bindingName ?? 'VOID_LIVE') : 'VOID_LIVE';
  const liveClassName =
    typeof live === 'object'
      ? (live.className ?? 'VoidLiveStreamDurableObject')
      : 'VoidLiveStreamDurableObject';
  const liveRouteImport = hasLive ? ', VoidLiveStreamDurableObject' : '';
  const liveDev = hasLive && dev === true;
  const liveRuntimeImport = hasLive
    ? `import { __setLiveBindingName, ${liveDev ? '__setLiveDev' : '__checkLiveStreamIds'} } from "void/live";\n`
    : '';
  // Route modules load lazily, after this runs, so a repeat defined later throws too.
  const liveModeCall = liveDev ? '__setLiveDev(true);\n' : '__checkLiveStreamIds();\n';
  // A workerd build loads the server env values at every entry point: each request and event
  // ahead of validation, and each Durable Object class of the app that the entry exports. The
  // Sandbox class and the app's `worker.exports.ts` are left out, since a build for workerd has
  // neither. Keep both for a new entry point or exported class. Without the load nothing fails:
  // `string()` turns a binding into the text `[object Fetcher]`, and `void/env` keeps that
  // result for the `env` object, which workerd shares between all requests and Durable Objects
  // of the process.
  const loadsServerEnv = workerdServerEnv.length > 0;
  const validateEnv = loadsServerEnv
    ? '__voidPrepareEnv'
    : envSchemaModule
      ? '_validateEnvOnce'
      : undefined;
  /** Export the Durable Object class `local`, a name in scope, as `exported`. */
  function exportDurableClass(local: string, exported: string, wrapper: string): string {
    if (!loadsServerEnv) {
      return local === exported ? `export { ${local} };` : `export { ${local} as ${exported} };`;
    }
    return `const ${wrapper} = __loadServerEnvFirst(${local}, __voidLoadServerEnv);\nexport { ${wrapper} as ${exported} };`;
  }
  const liveExport = hasLive
    ? `${exportDurableClass('VoidLiveStreamDurableObject', liveClassName, '__voidLive')}\n__setLiveBindingName(${JSON.stringify(liveBindingName)});\n${liveModeCall}`
    : '';
  // An explicit export shadows a star re-export in ESM. Reject collisions before
  // a user-supplied class silently disappears from the Worker.
  const file = options.workerExports;
  const workerExportNames = new Set<string>();
  if (file) {
    const reserved = new Set([
      ...webSocketClasses,
      ...durableObjects.map(({ className }) => className),
      ...workflows.map(({ className }) => className),
      ...(hasLive ? [liveClassName] : []),
      ...(hasSandbox ? [sandboxClassName] : []),
    ]);
    for (const { entries } of readModuleExports(file).module.staticExports) {
      for (const { isType, exportName } of entries) {
        if (isType) {
          continue;
        }
        if (exportName.kind === 'Default' || exportName.name === 'default') {
          throw new Error(
            basename(file) + ': Void provides the default Worker export. Use named exports.',
          );
        }
        if (!exportName.name) {
          throw new Error(
            basename(file) + ': list each named export explicitly instead of using export *.',
          );
        }
        if (reserved.has(exportName.name)) {
          throw new Error(
            basename(file) +
              ': Void already exports ' +
              exportName.name +
              '. Use a different name.',
          );
        }
        workerExportNames.add(exportName.name);
      }
    }
  }
  const routeClasses = [
    ...webSocketClasses,
    ...durableObjectTombstones.filter((className) => !workerExportNames.has(className)),
  ];
  const workflowOptions = [
    isr && 'isrDeploymentId: __voidIsrDeploymentId',
    validateEnv && `validateEnv: ${validateEnv}`,
    remotePath && `remoteEnv: (env) => ${createRemoteEnvCall}`,
  ]
    .filter(Boolean)
    .join(', ');
  const workflowEntryImport = workflows.length
    ? `import { createWorkflowEntrypoint as __createWorkflowEntrypoint } from ${JSON.stringify(fileURLToPath(import.meta.resolve('#self/runtime/workflow-entry')))};\n`
    : '';
  function resourceExports(
    entries: Array<ResourceModuleEntry>,
    directory: 'workflows' | 'durable-objects',
  ) {
    const workflow = directory === 'workflows';
    const prefix = workflow ? 'workflows' : 'durable';
    const helpers = workflow
      ? 'defineWorkflow() or defineWorkflowEntrypoint()'
      : 'defineDurableState() or defineDurableObject()';
    return entries
      .map(({ bindingName, className, filePath, relativePath, name }, index) => {
        const local = (workflow ? '__voidWorkflow' : '__voidDurableObject') + index;
        const file = relativePath ?? basename(filePath.replaceAll('\\', '/'));
        const message = `${prefix}: ${directory}/${file} must default-export ${helpers}.`;
        const resourceClass = `${local}.class`;
        // Namespace imports let the startup guard diagnose a missing default export.
        return `import * as ${local}Module from ${JSON.stringify(filePath)};
const ${local} = ${local}Module.default;
if (typeof ${local}?.__bind !== "function") throw new Error(${JSON.stringify(message)});
${local}.__bind(${JSON.stringify(bindingName)}${name === undefined ? '' : ', ' + JSON.stringify(name)});
export const ${className} = ${workflow ? `__createWorkflowEntrypoint(${resourceClass}, { ${workflowOptions} })` : loadsServerEnv ? `__loadServerEnvFirst(${resourceClass}, __voidLoadServerEnv)` : resourceClass};`;
      })
      .join('\n');
  }
  const runtimeEnvImport = `import { withRuntimeEnv } from ${JSON.stringify(runtimeEnvPath)};\n`;
  const remoteImport = remote
    ? `import { createRemoteEnv } from ${JSON.stringify(remote.remotePath)};\n`
    : '';
  // Importing env.ts registers the schema that `_validateEnvOnce` checks.
  const envSchemaImport = envSchemaModule
    ? `import ${JSON.stringify(envSchemaModule.importPath)};\nimport { _validateEnvOnce } from ${JSON.stringify(envSchemaModule.helperPath)};\n`
    : '';
  const envValidateCall = validateEnv ? `  await ${validateEnv}(env);\n` : '';
  const serverEnvHelper = loadsServerEnv
    ? `import { createServerEnvLoader as __createServerEnvLoader, loadServerEnvFirst as __loadServerEnvFirst } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};
const __voidLoadServerEnv = __createServerEnvLoader(${JSON.stringify(workerdServerEnv.map(({ key, required }) => ({ key, required })))});
const __voidPrepareEnv = (env) => __voidLoadServerEnv(env${envSchemaModule ? ', _validateEnvOnce' : ''});
`
    : '';
  // Discovery reads route metadata in a build-time worker without remote
  // secrets. Readiness and application requests must still validate at boot.
  const exactNames = isr ? INTERNAL_BINDING_EXACT_NAMES : [];
  const filterBindingsHelper = `import { createBindingFilter as __createBindingFilter, createWorkerFetch as __createWorkerFetch${appCalls ? ', appCallEntry as __appCallEntry' : ''} } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};
const __filterInternalBindings = __createBindingFilter(${JSON.stringify(INTERNAL_BINDING_PREFIXES)}, ${JSON.stringify(exactNames)});
`;

  const assetHelper = compileAssetFallbackHelper(assetsDir, serveSpaFallback, notFound);

  // ISR wiring (self-host only, non-managed builds). When `isr` is absent
  // every fragment below is an empty string.
  // Each deploy gets a fresh cache: a native Cloudflare deploy keys it by the Worker
  // version id, read at runtime so the uploaded modules stay the same across rebuilds.
  const isrVersionId = versionMetadataBinding
    ? `env[${JSON.stringify(versionMetadataBinding)}]?.id ?? `
    : '';
  const isrImport = isr
    ? `import { handleIsr } from ${JSON.stringify(isr.runtimePath)};\nimport { __VOID_ISR_REVALIDATE, __VOID_ISR_PAGES, __VOID_ISR_PATH_REVALIDATE, __VOID_ISR_DEPLOYMENT_ID } from 'virtual:void-routes';\nconst __voidIsrDeploymentId = (env) => ${isrVersionId}__VOID_ISR_DEPLOYMENT_ID;\n`
    : '';
  const isrDeploymentStamp = isr
    ? `  env.__VOID_ISR_DEPLOYMENT_ID ??= __voidIsrDeploymentId(env);\n`
    : '';
  const fetchHandler = `__createWorkerFetch({
    app, assets: serveWithAssets, withRawEnv: __withRawEnv, withRuntimeEnv,
    staticNotFound: __voidRenderStaticNotFound,
    filterBindings: __filterInternalBindings,
    internalRoute: __voidHandleInternalRoute, devAuth: __voidDevAuth,${appCalls ? ' appCalls: __appCallEntry,' : ''}${acceptsAppCalls && dev ? ' devAppCall: __voidDevAppCall,' : ''}
    collectPrerenderPaths: __voidCollectPrerenderPaths${alwaysUseHttps ? ', alwaysUseHttps: true' : ''}${forwardedProto ? ', forwardedProto: true' : ''}${versionMetadataBinding ? ', versionMetadataBinding: ' + JSON.stringify(versionMetadataBinding) : ''}${validateEnv ? ', validateEnv: ' + validateEnv : ''}${remotePath ? ', remoteEnv: (env) => ' + createRemoteEnvCall : ''}${hasEmail ? ', emailReceipt: __handleEmailReceipt' : ''}${isr ? ', isr: { deploymentId: __voidIsrDeploymentId, handle: (request, env, ctx, render) => handleIsr(request, env, ctx, { revalidate: __VOID_ISR_REVALIDATE, pages: __VOID_ISR_PAGES, pathRevalidate: __VOID_ISR_PATH_REVALIDATE, deploymentId: __voidIsrDeploymentId(env), queryAllowlist: ' + JSON.stringify(isr.queryAllowlist) + ' }, render) }' : ''}
  })`;
  const remoteEnvSwap = remotePath
    ? `  if (env.__VOID_REMOTE === "1") env = ${createRemoteEnvCall};\n`
    : '';
  const scheduledHandler = `async function handleScheduled(controller, env, ctx) {
${envValidateCall}${remoteEnvSwap}${isrDeploymentStamp}  const userEnv = __filterInternalBindings(env);
  return withRuntimeEnv(env, () => scheduled(controller, userEnv, ctx), ctx);
}`;

  // Both the authenticated receipt endpoint and native Cloudflare email event
  // run the same handler. Native events replay recorded actions on the real
  // message; receipts return bounded action frames to the platform.
  const emailImport = hasEmail ? ', __emailHandler' : '';
  const emailProxyImport = hasEmail
    ? `import { createMessageProxy as __createMessageProxy, enactEmailActions as __enactEmailActions, isForwardableEmailMessage as __isForwardableEmailMessage } from ${JSON.stringify(runtimeEmailPath)};\nimport { EMAIL_PROTOCOL_VERSION as __EMAIL_PROTOCOL_VERSION, encodeEmailActions as __encodeEmailActions, readEmailEnvelope as __readEmailEnvelope, verifyEmailReceiptThroughProxy as __verifyEmailReceiptThroughProxy } from "void/_email-protocol";\n`
    : '';
  // Custom-domain receipts (`viaDomain`) carry no `<slug>+` prefix, so they get no slug.
  // On the shared domain the prefix is the slug or the project's email alias. The
  // platform router already matched it to this project, so strip the name the
  // recipient actually used.
  const emailHandler = hasEmail
    ? `async function handleEmail(envelope, env, ctx) {
${envValidateCall}${remoteEnvSwap}  const userEnv = __filterInternalBindings(env);
  const __relayed = typeof envelope.viaDomain === "string" && envelope.viaDomain.length > 0;
  const __slug = __relayed || typeof env.__VOID_PROJECT_SLUG !== "string" || env.__VOID_PROJECT_SLUG.length === 0 ? undefined : (String(envelope.to || "").split("@")[0].split("+")[0] || env.__VOID_PROJECT_SLUG);
  const { message, getActions } = __createMessageProxy(envelope, { slug: __slug });
  await __withRawEnv(env, () => withRuntimeEnv(env, () => __emailHandler(message, userEnv, ctx, { slug: __slug }), ctx));
  const __actions = getActions();
  if (__isForwardableEmailMessage(envelope)) await __enactEmailActions(envelope, __actions);
  return __actions;
}`
    : '';

  const emailReceiptHandler = hasEmail
    ? `async function __handleEmailReceipt(request, env, ctx) {
  if (request.method !== "POST" || request.headers.get("content-encoding")) return new Response(null, { status: 404 });
  const __token = request.headers.get("x-void-email-receipt");
  const __recipient = request.headers.get("x-void-email-recipient");
  if (!__token || __token.length > 1536 || !__recipient || __recipient.length > 320 ||
      !env.__VOID_PROXY_TOKEN || !env.__PROJECT_ID || !env.__VOID_EMAIL_DEPLOYMENT_ID || !env.__VOID_PROXY) {
    return new Response(null, { status: 404 });
  }
  const __verified = await __verifyEmailReceiptThroughProxy(env.__VOID_PROXY, env.__VOID_PROXY_TOKEN, {
    receipt: __token, projectId: env.__PROJECT_ID,
    deploymentId: env.__VOID_EMAIL_DEPLOYMENT_ID, recipient: __recipient,
  });
  if (!__verified) return new Response(null, { status: 404 });
  let __envelope;
  try { __envelope = await __readEmailEnvelope(request.body); }
  catch { return new Response(null, { status: 400 }); }
  if (__envelope.to !== __recipient) return new Response(null, { status: 400 });
  const __actions = await handleEmail(__envelope, env, ctx);
  return new Response(__encodeEmailActions(__actions), {
    headers: { "content-type": "application/vnd.void.email-actions; version=" + __EMAIL_PROTOCOL_VERSION,
      "cache-control": "no-store" },
  });
}`
    : '';

  // The default export remains a WorkerEntrypoint for platform fetch dispatch.
  // Its email method accepts only native events on direct Cloudflare deploys;
  // platform mail enters through the authenticated receipt fetch endpoint.
  const entryImport = `import { WorkerEntrypoint } from "cloudflare:workers";\n`;
  const fetchDeclaration = `const __voidFetch = ${fetchHandler};`;
  // Another Worker's `__VOID_APP_<NAME>` service binding (record 0105). The binding's props name the
  // caller, which `serveAppCall` checks against `callers` before the route gate checks the route.
  const appCallEntrypoint =
    acceptsAppCalls && !dev
      ? `import { serveAppCall as __serveAppCall } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};
export class VoidAppCall extends WorkerEntrypoint {
  fetch(request) {
    return __serveAppCall(__voidAppCallers, this.ctx.props.caller, request, (delivered) => __voidFetch(delivered, this.env, this.ctx));
  }
}
`
      : '';
  const queueMethodBody = hasQueues
    ? `  async queue(batch) { return __voidQueue(batch, this.env, this.ctx); }\n`
    : '';
  const emailMethodBody = hasEmail
    ? `  async email(message) {
    if (this.env.__VOID_EMAIL_DEPLOYMENT_ID || !__isForwardableEmailMessage(message)) {
      throw new TypeError("Native email event required");
    }
    await handleEmail(message, this.env, this.ctx);
  }\n`
    : '';
  const workflowMethod = workflows.length
    ? `  runVoidWorkflow(className, event, step) {
    switch (className) {
      ${workflows.map(({ className }) => `case ${JSON.stringify(className)}: return new ${className}(this.ctx, this.env).run(event, step);`).join('\n      ')}
      default: throw new Error('Unknown Workflow class.');
    }
  }\n`
    : '';
  const entryClass = `export default class extends WorkerEntrypoint {
  async fetch(request) { return __voidFetch(request, this.env, this.ctx); }
  async scheduled(controller) { return handleScheduled(controller, this.env, this.ctx); }
${queueMethodBody}${emailMethodBody}${workflowMethod}}`;

  const queueImport = hasQueues ? ', __processQueue' : '';
  const queueFunction = hasQueues
    ? `async function __voidQueue(batch, env, ctx) {
${envValidateCall}${remoteEnvSwap}${isrDeploymentStamp}  const userEnv = __filterInternalBindings(env);
  const messages = [...batch.messages].map(m => ({
    id: m.id, timestamp: m.timestamp.toISOString(),
    body: m.body, attempts: m.attempts,
  }));
  const payload = { queue: batch.queue, messages };
  const __qr = await __withRawEnv(env, () => withRuntimeEnv(env, () => __processQueue(payload, userEnv), ctx));
  if (__qr.decisions) {
    const __msgMap = new Map();
    for (const m of batch.messages) __msgMap.set(m.id, m);
    for (const [id, d] of Object.entries(__qr.decisions)) {
      const m = __msgMap.get(id);
      if (!m) continue;
      if (d.action === "ack") m.ack();
      else if (d.action === "retry") m.retry(d.delaySeconds != null ? { delaySeconds: d.delaySeconds } : undefined);
    }
  }
  if (!__qr.ok) throw new Error("queue: Handler failed.");
}

`
    : '';
  return `${sandboxImport}${entryImport}${liveRuntimeImport}import app, { scheduled, __voidCollectPrerenderPaths, __voidRenderStaticNotFound, __voidHandleInternalRoute, __voidDevAuth, __withRawEnv${acceptsAppCalls ? (dev ? ', __voidDevAppCall' : ', __voidAppCallers') : ''}${queueImport}${emailImport}${routeClasses.length > 0 ? `, ${routeClasses.join(', ')}` : ''}${liveRouteImport} } from 'virtual:void-routes';
${workflowEntryImport}${runtimeEnvImport}${emailProxyImport}${envSchemaImport}${remoteImport}${isrImport}${filterBindingsHelper}${serverEnvHelper}${assetHelper}
${fetchDeclaration}
${scheduledHandler}
${emailHandler}
${emailReceiptHandler}
${queueFunction}${routeClasses.map((name, index) => exportDurableClass(name, name, `__voidRouteClass${index}`)).join('\n')}
${liveExport}
${sandboxExport}
${resourceExports(durableObjects, 'durable-objects')}
${resourceExports(workflows, 'workflows')}
${appCallEntrypoint}${file ? `export * from ${JSON.stringify(normalizePath(file))};` : ''}
${entryClass}`;
}

/**
 * Generate the app module — exports the Hono app with static asset serving.
 * This is the entry imported by `vite preview` and can be used programmatically.
 */
export function compileNodeApp(
  target: 'node' | 'bun' | 'deno',
  options: {
    /** Serve the compressed variants in the Node.js or Bun server output. */
    precompress: boolean;
    envSchemaModule?: { importPath: string; helperPath: string };
  },
): string {
  const { envSchemaModule } = options;
  // Hono 5 has no `hono/bun` or `hono/deno`. The adapter packages are dependencies of Void,
  // so the app imports them by path. A Node.js app installs `@hono/node-server` itself.
  const adapter =
    target === 'bun'
      ? import.meta.resolve('@hono/bun')
      : target === 'deno'
        ? import.meta.resolve('@hono/deno')
        : undefined;
  const staticImport = `import { serveStatic } from ${JSON.stringify(adapter ? normalizePath(fileURLToPath(adapter)) : '@hono/node-server/serve-static')};`;

  const envSchemaImport = envSchemaModule
    ? `import ${JSON.stringify(envSchemaModule.importPath)};\nimport { _validateEnvOnce } from ${JSON.stringify(envSchemaModule.helperPath)};\n`
    : '';
  const envSource = target === 'deno' ? 'Deno.env.toObject()' : 'process.env';
  // Path discovery answers only the build-time prerender runner, which passes
  // `{ __VOID_PRERENDER: "1" }` as the Hono env. HTTP servers never do: Node
  // passes `{ incoming, outgoing }`, Bun its Server and Deno its handler info.
  const discoveryRequest = `((c.req.method === "POST" && c.req.path === "/__void/prerender-paths") || (c.req.method === "GET" && c.req.path === "/__void/static-not-found")) && c.env?.__VOID_PRERENDER === "1"`;
  const envMiddleware = envSchemaModule
    ? `app.use("*", async (c, next) => { if (!(${discoveryRequest})) await _validateEnvOnce(${envSource}); return next(); });\n`
    : '';

  const precompressedImport = options.precompress
    ? `import { existsSync } from "node:fs";
import { parseAccept } from ${JSON.stringify(fileURLToPath(import.meta.resolve('hono/utils/accept')))};
`
    : '';
  const precompressedMiddleware = options.precompress
    ? `    const variants = new Map();
    for (const encoding of ["br", "gzip"]) {
      const root = fileURLToPath(new URL(encoding + "/", import.meta.voidPrecompressedDirectory));
      if (existsSync(root)) variants.set(encoding, serveStatic({ ...options, root }));
    }
    if (variants.size) {
      assetApp.get("/assets/*", async (c, next) => {
        c.header("Vary", "Accept-Encoding", { append: true });
        if (c.req.header("Range")) return next();
        const accepted = new Map(parseAccept(c.req.header("Accept-Encoding") ?? "")
          .map(({ type, q }) => [type.toLowerCase(), q]));
        const preferred = [...variants].map(([encoding, serve]) => ({
          encoding, serve, q: accepted.get(encoding) ?? accepted.get("*") ?? 0,
        })).sort((a, b) => b.q - a.q);
        for (const { encoding, serve, q } of preferred) {
          if (q <= 0 || q < (accepted.get("identity") ?? 0)) break;
          const response = await serve(c, async () => {});
          if (response) {
            response.headers.set("Content-Encoding", encoding);
            return response;
          }
        }
        return next();
      });
    }
`
    : '';

  return `${staticImport}
${precompressedImport}import { fileURLToPath } from "node:url";
import { __voidCollectPrerenderPaths, __voidRenderStaticNotFound, __voidServeNode } from "virtual:void-routes";
export { __voidIsDirectoryDenial } from "virtual:void-routes";
import { Hono, prerenderPathsResponse as __prerenderPathsResponse } from ${JSON.stringify(ROUTING_RUNTIME_PATH)};
${envSchemaImport}
// dist/client, created on first use so a server that supplies its own ASSETS
// (a single executable, for one) never looks for a directory it doesn't have.
let fileAssets;
const clientAssets = () => {
  if (!fileAssets) {
    // Resolved by nodeTargetPlugin for this emitted chunk, including shared chunks.
    const clientRoot = fileURLToPath(import.meta.voidClientDirectory);
    const options = {
      root: clientRoot,
      allowPercentInPath: true,
      // Windows permits a trailing separator when opening a regular file.
      // Directory URLs must look up an index so they cannot alias those files.
      rewriteRequestPath: (path) => path.endsWith("/") ? path + "index.html" : path,
    };
    const assetApp = new Hono();
${precompressedMiddleware}    assetApp.get("*", serveStatic(options));
    fileAssets = { fetch: (request) => assetApp.fetch(request) };
  }
  return fileAssets;
};
const assetsFor = (c) => (typeof c.env?.ASSETS?.fetch === "function" ? c.env.ASSETS : clientAssets());
const app = new Hono();
${envMiddleware}app.post("/__void/prerender-paths", async (c) => {
  if (c.env?.__VOID_PRERENDER !== "1") return c.notFound();
  return __prerenderPathsResponse(() => __voidCollectPrerenderPaths(c.req.raw));
});
app.get("/__void/static-not-found", (c) => c.env?.__VOID_PRERENDER === "1" ? __voidRenderStaticNotFound(c.req.raw, { ...c.env, ASSETS: assetsFor(c) }) : c.notFound());
app.get("/assets/*", (c) => assetsFor(c).fetch(c.req.raw));
app.all("*", (c) => __voidServeNode(c.req.raw, { ...c.env, ASSETS: assetsFor(c) }));
export default app;`;
}

/**
 * Generate the server entry — imports the app and starts an HTTP server.
 * This is what users run with `node dist/ssr/index.js`.
 */
export function compileNodeServer(target: 'node' | 'bun' | 'deno'): string {
  if (target === 'bun') {
    return `import app from "./app.js";

const port = Number(process.env.PORT || 3000);
Bun.serve({ fetch: app.fetch, port });
console.log("Listening on http://localhost:" + port);`;
  }

  if (target === 'deno') {
    return `import app from "./app.js";

const port = Number(Deno.env.get("PORT") || 3000);
Deno.serve({ port }, app.fetch);`;
  }

  // Node.js (default)
  return `import { serve } from "@hono/node-server";
import app from "./app.js";

const port = Number(process.env.PORT || 3000);
serve({ fetch: app.fetch, port }, (info) => {
  console.log("Listening on http://localhost:" + info.port);
});`;
}

/** Generate the browser client module: re-exports the HTTP fetch, stream, and auth clients. */
export function compileBrowserClient(
  authClientPath: string,
  fetchPath: string,
  fetchStreamPath: string,
): string {
  return `export { fetch, FetchError } from ${JSON.stringify(fetchPath)};
export { fetchStream, StreamError } from ${JSON.stringify(fetchStreamPath)};
export { auth, createAuthClient } from ${JSON.stringify(authClientPath)};`;
}

function stripOriginForProd(rules: Array<DevRedirectRule>): Array<DevRedirectRule> {
  return rules.map(({ origin: _origin, ...rest }) => rest);
}

function compileRoutingRulesMiddleware(
  lines: Array<string>,
  rules: Array<DevRedirectRule>,
  dev: boolean,
): void {
  lines.push(
    '// Routing rules: redirects + rewrites (applied before route handlers)',
    `const __routingRules = ${JSON.stringify(dev ? rules : stripOriginForProd(rules))};`,
    'app.use("*", __routingRuntime.routingMiddleware(__routingRules));',
  );
}

/** Generate the server-side fetch client, which calls `app.fetch()` with the current request's credentials. */
export function compileWorkerClient(authClientPath: string, nodeTarget = false): string {
  const envImport = nodeTarget ? '' : 'import { env } from "cloudflare:workers";\n';
  const dispatch = nodeTarget
    ? 'app.fetch(request)'
    : 'app.fetch(request, env, store?.executionCtx ?? { waitUntil() {}, passThroughOnException() {} })';
  return `import app, { requestContext } from "virtual:void-routes";
import { createServerFetch } from ${JSON.stringify(FETCH_SERVER_PATH)};
export { FetchError } from ${JSON.stringify(FETCH_SERVER_PATH)};
${envImport}export { auth, createAuthClient } from ${JSON.stringify(authClientPath)};

export const fetch = createServerFetch(
  (request, store) => ${dispatch},
  () => requestContext.getStore(),
  "${nodeTarget ? 'http://localhost' : 'http://worker.local'}",
);
`;
}
