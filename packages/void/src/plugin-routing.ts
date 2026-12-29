import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { appCallDevUrlVariable } from '@void/deploy-core';
import type { SandboxInstanceType } from '@void/deploy-core';
import {
  decodeFilePath,
  EVERY_PATH,
  findDeployFile,
  headerPatternMatcher,
  matchHeaderPattern,
  patternMatcher,
  segmentPatternMatcher,
} from '@void/edge';
import MagicString from 'magic-string';
import { basename, dirname, join, relative } from 'pathslash';
import pc from 'picocolors';
import {
  createRunnableDevEnvironment,
  isRunnableDevEnvironment,
  normalizePath,
  parseSync,
} from 'vite';
import type {
  DevEnvironment,
  Plugin,
  ResolvedConfig,
  Rolldown,
  RunnableDevEnvironment,
} from 'vite';
import {
  createAppFileList,
  FILE_LIST_MODULE,
  FILE_LIST_OUTPUT,
  findPathConflict,
  findSocketFiles,
  findUncheckedFiles,
  findBuildFolder,
  listPublicFiles,
  renderFileListModule,
} from './app-files.ts';
import type { AppFile, FileOwner } from './app-files.ts';
import type { ApplicationAnalysis } from './application-analysis.ts';
import { completeApplicationAnalysis } from './application-routing.ts';
import { hasApiRoutes, hasDocumentRoutes, resolveAssetRoutingPolicy } from './asset-routing.ts';
import type { AssetRoutingPolicy } from './asset-routing.ts';
import {
  AUTH_CONFIG_ENVIRONMENT,
  loadVoidAuthConfig,
  viteAuthConfigImporter,
} from './auth/config.ts';
import { lintRoutingPhases, mergeRoutingRules, writeCloudflareHeaders } from './cli/headers.ts';
import { readProjectConfig } from './cli/project.ts';
import type { AssetConfig } from './cli/types.ts';
import {
  listFingerprintedFiles,
  markFingerprintedFiles,
  readMarkedFiles,
  recordClientBuildFiles,
} from './client-asset-manifest.ts';
import { planCloudflareFiles } from './cloudflare-files.ts';
import { removeAuthTypesIfPresent, syncAuthTypesFile } from './codegen/auth-types.ts';
import { findEnvFileForPaths } from './codegen/env-types.ts';
import { syncAuthTypesInProjectTsconfig } from './codegen/project-tsconfig.ts';
import { generateQueueTypes } from './codegen/queue-types.ts';
import { generateRouteTypes } from './codegen/route-types.ts';
import { writeFileIfChanged } from './codegen/write-if-changed.ts';
import { getDatabaseAuthDateType, getDatabaseDialect, readConfig } from './config.ts';
import type { VoidConfig } from './config.ts';
import { scanDurableObjectModules } from './durable/scan.ts';
import { collectPages, collectRevalidate, hasRevalidate } from './isr-config.ts';
import { computePagesBuildId, endPagesBuild } from './pages/build-id-source.ts';
import type { VoidMdPlugin } from './pages/islands-plugin.ts';
import { buildIdExcludes, clientBuildInputs, sortedEntries } from './pages/plugin.ts';
import { scanMisplacedPageMiddleware } from './pages/scan.ts';
import { realPathThroughMissing } from './path-inside.ts';
import type { DevAppPaths } from './plugin-dev-requests.ts';
import { readProjectPaths } from './project-paths.ts';
import { onProjectChange } from './project/index.ts';
import { readDeployBuildQueueNames } from './queues/cloudflare-names.ts';
import { appCallers, appCallGate, appCallTargets } from './router/app-callers.ts';
import {
  compileRouteTable,
  compileBrowserClient,
  compileWorkerEntry,
  compileWorkerClient,
  compileNodeApp,
  compileNodeServer,
} from './router/compile.ts';
import type {
  CompileOptions,
  SsrCompileOptions,
  PagesCompileOptions,
  WorkerEntryOptions,
} from './router/compile.ts';
import { stampIsrBuildId } from './router/isr-build-id.ts';
import type { RouteEnvironment } from './router/parse-filename.ts';
import type { ScanResult } from './router/scan.ts';
import { isWebSocketPatternFile } from './router/websocket.ts';
import type { DevAppCallTargets } from './runtime/app-call/apps.ts';
import type { VoidAuthRuntimeOptions } from './runtime/auth/better-auth-shared.ts';
import type { AppFileList } from './runtime/routing/files.ts';
import { namedPathMatcher } from './runtime/routing/vite-module.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import type { BuiltAppCalls } from './shared/built-app-calls.ts';
import { withTrailingSlash } from './shared/built-middleware.ts';
import type { BuiltMiddleware } from './shared/built-middleware.ts';
import { cloudflareAssetIgnore } from './shared/cloudflare-asset-ignore.ts';
import { DIRECTORY_MIDDLEWARE_FILES } from './shared/convention-files.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV, loadLocalEnv } from './shared/env.ts';
import { isDeclarationFile } from './shared/file-extensions.ts';
import { readModuleExports } from './shared/module-exports.ts';
import { readPortableFileName } from './shared/portable-file-name.ts';
import { invalidateSourceAnalysis } from './shared/source-analysis-cache.ts';
import {
  validateSsrEntries,
  SSR_SERVER_ENTRY_RELATIVE_PATHS,
  SSR_CLIENT_ENTRY_RELATIVE_PATHS,
} from './ssr/entry.ts';
import { scanWorkflowModules } from './workflows/scan.ts';

const VIRTUAL_ROUTES_ID = 'virtual:void-routes';
const VIRTUAL_CLIENT_WORKER_ID = 'virtual:void-client-worker';
const VIRTUAL_CLIENT_BROWSER_ID = 'virtual:void-client-browser';
const AUTH_CLIENT_FRAMEWORKS = ['react', 'vue', 'svelte', 'solid'] as const;
type AuthClientFramework = (typeof AUTH_CLIENT_FRAMEWORKS)[number];
const CLIENT_IMPORT_RE = /^void\/client(?:\/(react|vue|svelte|solid))?$/;
const VIRTUAL_CLIENT_RE = /^virtual:void-client-(browser|worker)(?::(react|vue|svelte|solid))?$/;
const PAGE_VIRTUAL_MODULE_IDS = [
  '\0virtual:void-pages-renderer',
  '\0virtual:void-pages-client',
  '\0virtual:void-islands-renderer',
  '\0virtual:void-islands-client',
];
// Rolldown resolveId hook filters currently require RegExp for `id`.
const RESOLVE_ID_FILTER =
  /^(virtual:void-(routes|files|client-worker(?::(react|vue|svelte|solid))?|client-browser(?::(react|vue|svelte|solid))?)|void(\/client(\/(react|vue|svelte|solid))?|\/(apps|handler|queues))?)$/;
const LOAD_ID_FILTER =
  /^virtual:void-(routes|files|client-worker(?::(react|vue|svelte|solid))?|client-browser(?::(react|vue|svelte|solid))?)$/;

export type RoutingPluginApi = {
  /** Which apps the compiled route table lets call this one. */
  appCallGate(): BuiltAppCalls | undefined;
  /** The middleware in the compiled route table. */
  builtMiddleware(): BuiltMiddleware | undefined;
  /**
   * Writes the complete file list into each folder with a copy of the built server. A native
   * Cloudflare build also passes the Worker's asset settings, which get the rules made from it.
   */
  finalizeFileList(clientDir: string, serverDirs: Array<string>, assets?: AssetConfig): void;
  /** What the app has at each path now, on a dev server. */
  devAppPaths(this: void): DevAppPaths;
};

type RoutingPluginOptions = {
  getApplicationAnalysis: (environment: RouteEnvironment, refresh?: boolean) => ApplicationAnalysis;
  isAuthEnabled: () => boolean;
  getVersionMetadataBinding?: () => string | undefined;
  devTriggerToken?: string;
  headConfig?: import('./pages/head.ts').HeadConfig;
  /** `csp` from void.config.ts. */
  csp?: boolean | import('./runtime/csp/policy.ts').CspConfig;
  prerenderPaths?: Array<string>;
  remoteMode?: boolean;
  bindingNames?: { d1?: string; kv?: string; r2?: string };
  target?: 'node' | 'bun' | 'deno';
  /** Serve the compressed asset variants from the Node.js or Bun server build. */
  precompress?: boolean;
  /** Merged with `_redirects` / `_headers` under Vite's `publicDir`; config rules take precedence. */
  routing?: import('./config.ts').RoutingConfig;
  hasSandbox?: boolean;
  sandboxBindingName?: string;
  sandboxClassName?: string;
  sandboxInstanceType?: SandboxInstanceType;
  live?: { bindingName: string; className: string };
  durableObjects?: Array<{
    bindingName: string;
    className: string;
    filePath: string;
    name?: string;
  }>;
  workflows?: ApplicationAnalysis['workflows'];
  /** Data-preserving exports for removed WebSocket routes and `durable-objects/` definitions. */
  durableObjectTombstones?: Array<string>;
  /** `apps` and `callers` from void.config.ts (record 0105). */
  appCalls?: Pick<VoidConfig, 'apps' | 'callers'>;
};

/**
 * The email `getAccessIdentity()` returns on the dev server. Only the dev route module reads it,
 * so a production build or a Void platform never sees it.
 */
function readDevAccessEmail(): string | undefined {
  const value = process.env.VOID_DEV_ACCESS_EMAIL?.trim();
  if (!value) {
    return undefined;
  }
  if (!/^[!-?A-~]+@[!-?A-~]+$/.test(value)) {
    throw new Error(
      `VOID_DEV_ACCESS_EMAIL must be an email address, such as dev@example.com. Received ${JSON.stringify(value)}.`,
    );
  }
  return value;
}

/**
 * The other apps' dev servers `callApp()` reaches on `void dev`, from `VOID_APP_<NAME>_URL`, and
 * this app's own project, which their `callers` name: `VOID_PROJECT` or the linked project, as
 * `void deploy` resolves it. Only the dev route module reads it.
 */
function readDevAppCallTargets(
  root: string,
  apps: VoidConfig['apps'],
): DevAppCallTargets | undefined {
  const urls: Record<string, string> = {};
  for (const name of Object.keys(apps ?? {})) {
    const url = process.env[appCallDevUrlVariable(name)]?.trim();
    if (url) {
      urls[name] = new URL(url).href;
    }
  }
  if (Object.keys(urls).length === 0) {
    return undefined;
  }
  const project = process.env.VOID_PROJECT?.trim() || readProjectConfig(root)?.slug;
  if (!project) {
    throw new Error(
      `${Object.keys(urls).map(appCallDevUrlVariable).join(', ')} sends calls to another dev server, which checks this app against its callers. Set VOID_PROJECT to the project its callers names, or link this app with \`void project link\`.`,
    );
  }
  return { project, urls };
}

function resolveAuthClientFramework(config: import('vite').ResolvedConfig) {
  return (['react', 'vue', 'svelte', 'solid'] as const).find((framework) =>
    config.plugins.some((plugin) => plugin.name === `void-${framework}:pages`),
  );
}

// Pre-resolve all runtime module paths so generated code uses absolute paths.
// This is necessary because:
// 1. "void" bare import would pull in the entire plugin
// 2. "hono" is a dep of void, not the user's project
// 3. Virtual modules have no filesystem location for relative resolution
const resolveFile = (specifier: string) => fileURLToPath(import.meta.resolve(specifier));

function isInDirectory(path: string, directory: string): boolean {
  return path === directory || path.startsWith(directory + '/');
}

/**
 * Makes the next request load the route table again.
 *
 * This also invalidates the Worker entry, which imports the table and which every request asks
 * for. Don't send the Worker a `full-reload`: it evaluates every module again, dependencies
 * included, while requests are still running. A page render that then imports its layout gets a
 * second React, and fails with "Cannot read properties of null (reading 'useContext')".
 */
function invalidateRouteModule(environment: DevEnvironment): void {
  for (const id of [VIRTUAL_ROUTES_ID, FILE_LIST_MODULE]) {
    const module = environment.moduleGraph.getModuleById(id);
    if (module) {
      environment.moduleGraph.invalidateModule(module);
    }
  }
}

/** Whether a route file answers GET. Without a list of its methods, it answers all of them. */
const answersGet = (methods: ReadonlyArray<string>): boolean =>
  methods.length === 0 || methods.includes('GET');

/**
 * Vite plugin that provides file-based routing.
 * - Scans routes/ and middleware/ directories
 * - Generates virtual modules for the route table and worker entry
 * - Watches for file changes and triggers HMR
 */
/** Mirrors the D1, KV and R2 bindings the managed deploy manifest declares. */
function usesPlatformDataBindings(analysis: ApplicationAnalysis): boolean {
  return (
    (analysis.needsDatabase && analysis.dialect === 'sqlite') ||
    analysis.bindings.needsKV ||
    analysis.bindings.needsR2
  );
}

export function routingPlugin(
  root: string,
  options: RoutingPluginOptions,
): Plugin<RoutingPluginApi> & { api: RoutingPluginApi } {
  let scan: ScanResult | null = null;
  /** Read again after a change to the scan, the routing rules or the public files. */
  let devAppPaths: DevAppPaths | undefined;
  /** Apart from those, because a save of a page or route scans the app again. */
  let devPublicFiles: Record<string, number> | undefined;
  const webSocketBindings = () => (scan?.websockets ?? []).map((route) => route.bindingName).sort();
  /** The dev Worker gets its bindings when it starts. */
  let startedWebSocketBindings: Array<string> | undefined;
  let directoryMiddleware: ScanResult['directoryMiddleware'];
  let routeEnvironment: RouteEnvironment = 'prod';
  let platformBuild = false;
  let previewing = false;
  let ssr: SsrCompileOptions | null = null;
  let authConfigPath: string | null = null;
  let output: VoidConfig['output'];

  // Inputs to the last successful route table and generated entries, including
  // authored auth settings that can change without changing the source scan.
  const routeInputsKey = () => JSON.stringify([scan, authConfigPath, ssr, compileOptions.auth]);
  let generatedRouteInputs: string | undefined;
  // Size and mtime of the generated files that checkpoint wrote.
  let generatedFiles: string | undefined;
  let pendingRegeneration = Promise.resolve();

  // Startup and watcher callbacks share the scan and compile options. Keep their
  // writes and successful-input checkpoint together, even across async auth work.
  function regenerateInOrder<T>(regenerate: () => Promise<T>): Promise<T> {
    const result = pendingRegeneration.then(regenerate);
    pendingRegeneration = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  const paths = readProjectPaths(root);
  const routesDir = paths.routesDir;
  const middlewareDir = paths.middlewareDir;
  const jobsDir = paths.cronsDir;
  const queuesDir = paths.queuesDir;
  const emailDir = paths.emailDir;
  const pagesDir = paths.pagesDir;
  const ssrDir = paths.ssrDir;
  const authConfigPaths = new Set(paths.authConfigCandidates.map((path) => normalizePath(path)));
  let authConfigEnvironment: RunnableDevEnvironment | undefined;
  // Set when a file the auth config loaded changes, or a load fails, so the
  // next load starts from an empty module graph.
  let authConfigStale = false;
  const envFilePaths = new Set(paths.envFileCandidates.map((path) => normalizePath(path)));
  const normalizedRoutesDir = normalizePath(routesDir);
  const normalizedMiddlewareDir = normalizePath(middlewareDir);
  const normalizedJobsDir = normalizePath(jobsDir);
  const normalizedQueuesDir = normalizePath(queuesDir);
  const normalizedWorkflowsDir = normalizePath(join(root, 'workflows'));
  const normalizedDurableObjectsDir = normalizePath(join(root, 'durable-objects'));
  const normalizedEmailDir = normalizePath(emailDir);
  const normalizedPagesDir = normalizePath(pagesDir);
  const ssrEntryAbsPaths = new Set(
    [...SSR_SERVER_ENTRY_RELATIVE_PATHS, ...SSR_CLIENT_ENTRY_RELATIVE_PATHS].map((path) =>
      normalizePath(join(ssrDir, path.slice(path.lastIndexOf('/') + 1))),
    ),
  );

  function pageMiddlewareMessage(
    files = scanMisplacedPageMiddleware(pagesDir),
  ): string | undefined {
    if (files.length > 0) {
      const locations = files
        .map((file) => `"${paths.sourceRelative(`pages/${file}`)}"`)
        .join(', ');
      return `pages: Directory middleware is unsupported in Void Pages (${locations}). Use global middleware in ${paths.sourceRelative('middleware/')} or a shared guard in page loaders and actions.`;
    }
  }

  function hasEmailHandlers(): boolean {
    const email = scan?.email;
    return Boolean(email && (email.addresses.length > 0 || email.defaultHandler));
  }

  function writeRouteTypes() {
    if (!scan) {
      return;
    }
    const { dts } = generateRouteTypes(scan, routesDir, outDir, pagesDir, {
      typedRoutes: options.routing?.typedRoutes,
      rewrites: options.routing?.rewrites,
    });
    writeFileIfChanged(join(outDir, 'routes.d.ts'), dts);
  }

  function writeQueueTypes() {
    if (!scan) {
      return;
    }
    const dts = generateQueueTypes(scan.queues, queuesDir, outDir);
    writeFileIfChanged(join(outDir, 'queues.d.ts'), dts);
  }

  async function rescan(refresh = false) {
    const analysis = options.getApplicationAnalysis(routeEnvironment, refresh);
    directoryMiddleware = analysis.directoryMiddleware;
    const nextScan = (await completeApplicationAnalysis(analysis)).scan;
    const entries = validateSsrEntries(root, paths);
    scan = nextScan;
    devAppPaths = undefined;
    authConfigPath = analysis.authConfigPath;
    output = analysis.config.output;
    // The platform dispatches only to the D1, KV and R2 bindings in the deploy manifest.
    compileOptions.bindingHandlerPath =
      platformBuild && usesPlatformDataBindings(analysis)
        ? resolveFile('#self/remote/binding-handler')
        : undefined;
    ssr = entries
      ? {
          serverEntryPath: entries.server.absolutePath,
          clientEntryRelativePath: entries.client.relativePath,
        }
      : null;
  }

  const handlerFile = resolveFile('#self/handler');
  const authRuntimeDir = dirname(resolveFile('void/auth'));
  const fetchPath = resolveFile('#self/runtime/fetch');
  const fetchStreamPath = resolveFile('#self/runtime/fetch-stream');
  const sandboxRuntimePath = resolveFile('#self/sandbox');
  const drizzleAdapterPath = resolveFile('better-auth/adapters/drizzle');
  let authClientPath = join(authRuntimeDir, 'client.mjs');
  const explicitAuthClientPaths: Record<AuthClientFramework, string> = {
    react: join(authRuntimeDir, 'client-react.mjs'),
    vue: join(authRuntimeDir, 'client-vue.mjs'),
    svelte: join(authRuntimeDir, 'client-svelte.mjs'),
    solid: join(authRuntimeDir, 'client-solid.mjs'),
  };
  const remote = options.remoteMode
    ? {
        bindingNames: options.bindingNames,
        remotePath: resolveFile('#self/remote'),
      }
    : undefined;
  // If the project has env.ts, splice boot-time validation into the worker
  // entry. The user file path is absolute so generated entry's import resolves
  // regardless of bundler cwd; the validator helper resolves to void/env.
  function getEnvSchemaModule(): { importPath: string; helperPath: string } | undefined {
    const envFile = findEnvFileForPaths(root, paths);
    if (!envFile) {
      return undefined;
    }
    return {
      importPath: envFile,
      helperPath: resolveFile('#self/env'),
    };
  }
  const runtimeEmailPath = resolveFile('#self/email');
  let cspBuildWarned = false;
  const authoredHtmlHandling = readConfig(root).cloudflare?.assets?.html_handling;
  /** The setting that the build is deployed with. Only a Worker of the user's own account has it. */
  const htmlHandling = (): AssetConfig['html_handling'] =>
    options.target || compileOptions.managedDispatch ? undefined : authoredHtmlHandling;
  const compileOptions: CompileOptions = {
    trailingSlash: options.routing?.trailingSlash,
    runtimeEnvPath: resolveFile('#self/_env'),
    emailDir,
    projectRoot: root,
    homeDir: homedir(),
    webSocketRuntimePath: resolveFile('#self/runtime/ws-server'),
    liveRuntimePath: resolveFile('#self/runtime/live-server'),
    hasLive: options.live !== undefined,
    durableObjectTombstones: options.durableObjectTombstones,
    reactRefresh: false,
    dev: false,
    devTriggerToken: options.devTriggerToken,
    auth: null,
    nodeTarget: !!options.target,
    managedDispatch: false,
    explicitPrerenderPaths: options.prerenderPaths,
    bindingNames: options.bindingNames,
    csp: options.csp || undefined,
    fileListModule: FILE_LIST_MODULE,
  };

  // Vite's defaults until `configResolved` reads the real values; null when `publicDir: false`.
  let assetsDir = 'assets';
  let publicDir: string | null = join(root, 'public');
  function reloadFileRules(): void {
    // Config rules still apply without a public dir, and stale preload rules are cleared.
    const merged = mergeRoutingRules({ dir: publicDir, routing: options.routing });
    lintRoutingPhases(merged);
    compileOptions.headerRules = merged.headerRules.length > 0 ? merged.headerRules : undefined;
    compileOptions.redirectRules =
      merged.redirectRules.length > 0 ? merged.redirectRules : undefined;
    compileOptions.fallbackRules = merged.fallbackRules;
    devAppPaths = undefined;
  }
  reloadFileRules();

  // Resolve auth after config hooks have run and the auth config path is known.
  function resolveAuthCompileOptions(): void {
    if (!options.isAuthEnabled() && !authConfigPath) {
      compileOptions.auth = null;
      return;
    }
    const config = readConfig(root);
    const dialect = getDatabaseDialect(config);
    compileOptions.auth = {
      authRuntimePath:
        dialect === 'postgresql'
          ? join(authRuntimeDir, 'better-auth-postgres.mjs')
          : dialect === 'mysql'
            ? join(authRuntimeDir, 'better-auth-mysql.mjs')
            : join(authRuntimeDir, 'better-auth-d1.mjs'),
      authConfigPath,
      authDatabasePath: join(outDir, 'better-auth-db.ts'),
      authSchemaPath: join(outDir, 'better-auth-schema.ts'),
      dialect,
      authDateType: getDatabaseAuthDateType(config),
      providers: config.auth?.providers ?? null,
    };
  }

  /**
   * Size and mtime of every generated file, or undefined when one is missing.
   * Another void process in the same root (a build, `void db generate`) can
   * rewrite them, and the dev watcher ignores `.void/`.
   */
  function generatedFilesSignature(): string | undefined {
    const files = [
      'routes.d.ts',
      'queues.d.ts',
      ...(options.target ? ['app.ts', 'index.ts'] : ['entry.ts']),
      ...(compileOptions.auth
        ? [
            'better-auth-db.ts',
            'better-auth-schema.ts',
            ...(compileOptions.auth.authConfigPath ? ['auth.d.ts'] : []),
          ]
        : []),
    ];
    const parts: Array<string> = [];
    for (const file of files) {
      const stat = statSync(join(outDir, file), { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        return undefined;
      }
      parts.push(`${file}:${stat.size}:${stat.mtimeMs}`);
    }
    return parts.join('|');
  }

  async function loadAuthConfig(configPath: string | null) {
    const environment = authConfigEnvironment;
    if (authConfigStale && environment) {
      // The runner checks each import against the graph. Invalidate all of
      // it: a failed import stays in it under the specifier it could not
      // resolve, not under a file path.
      environment.moduleGraph.invalidateAll();
    }
    authConfigStale = false;
    try {
      return await loadVoidAuthConfig(
        configPath,
        environment
          ? (path) => environment.runner.import(path)
          : viteAuthConfigImporter(root, resolvedConfig?.mode, resolvedConfig?.resolve),
      );
    } catch (error) {
      authConfigStale = true;
      throw error;
    }
  }

  async function writeAuthDatabaseFiles(): Promise<void> {
    if (!compileOptions.auth) {
      if (removeAuthTypesIfPresent(outDir)) {
        syncAuthTypesInProjectTsconfig(root);
      }
      return;
    }

    // Better Auth's schema helpers load zod and most of better-auth; only auth apps need them.
    const { generateVoidAuthDatabaseModule, generateVoidAuthDrizzleSchema } =
      await import('./auth/drizzle.ts');
    const authRuntime: VoidAuthRuntimeOptions = {
      dialect: compileOptions.auth.dialect,
      authDateType: compileOptions.auth.authDateType,
      providers: compileOptions.auth.providers,
      userConfig: await loadAuthConfig(compileOptions.auth.authConfigPath),
    };
    const local = resolvedConfig?.command === 'serve' ? loadLocalEnv(root) : {};
    const env = { ...local, ...process.env };
    const { authSchemaPath, authDatabasePath } = compileOptions.auth;

    writeFileIfChanged(authSchemaPath, generateVoidAuthDrizzleSchema(authRuntime, env));
    writeFileIfChanged(
      authDatabasePath,
      generateVoidAuthDatabaseModule({
        dialect: compileOptions.auth.dialect,
        schemaImportPath: authSchemaPath,
        drizzleAdapterPath,
        d1BindingName: options.bindingNames?.d1,
      }),
    );

    syncAuthTypesFile(compileOptions.auth.authConfigPath, outDir);
    syncAuthTypesInProjectTsconfig(root);
  }

  let resolvedConfig: import('vite').ResolvedConfig | null = null;

  // ISR policy for the CURRENT build, gated by `emitIsr` (see buildStart). The
  // ordered page table is the same 3-state policy shipped to managed dispatch:
  // positive TTL, explicit 0 opt-out, or absent to inherit path config.
  let isrRevalidate: number | Record<string, number> | undefined;
  let isrPages: Array<{ pattern: string; revalidate?: number }> | undefined;
  let isrPathRevalidate: Record<string, number> | undefined;
  // A hash of the client sources, for the fallback ISR namespace.
  let clientBuildId: (() => string) | undefined;

  function getClientAuthPath(id: string): string {
    const framework = VIRTUAL_CLIENT_RE.exec(id)?.[2] as AuthClientFramework | undefined;
    return framework ? explicitAuthClientPaths[framework] : authClientPath;
  }

  function resolveVirtualClientId(
    id: string,
    environmentName: string | undefined,
  ): string | undefined {
    const framework = CLIENT_IMPORT_RE.exec(id)?.[1] as AuthClientFramework | undefined;
    const base =
      environmentName === 'client' ? VIRTUAL_CLIENT_BROWSER_ID : VIRTUAL_CLIENT_WORKER_ID;
    return framework ? `${base}:${framework}` : base;
  }

  function isPotentialAuthConfigPath(path: string): boolean {
    const normalized = normalizePath(path);
    return (
      authConfigPaths.has(normalized) ||
      (authConfigEnvironment?.moduleGraph.getModulesByFile(normalized)?.size ?? 0) > 0
    );
  }

  function isPotentialEnvFilePath(path: string): boolean {
    return envFilePaths.has(normalizePath(path));
  }

  function getPagesCompileOptions(): PagesCompileOptions | null {
    if (
      !scan ||
      (scan.pages.pages.length === 0 &&
        !scan.pages.boundaries?.some(
          (boundary) => boundary.kind === 'not-found' && !boundary.directory,
        ))
    ) {
      return null;
    }
    const hasIslandPages = scan.pages.pages.some((p) => p.island);
    const mdPlugin = resolvedConfig?.plugins?.find((plugin) => plugin.name === 'void-md') as
      | VoidMdPlugin
      | undefined;
    const mdClientEntryId =
      hasIslandPages && mdPlugin?.api?.clientEntryId ? mdPlugin.api.clientEntryId : undefined;
    return {
      pagesDir,
      pagesDirRelative: relative(root, pagesDir).replaceAll('\\', '/'),
      clientEntryId: 'virtual:void-pages-client',
      islandClientEntryId: hasIslandPages ? 'virtual:void-islands-client' : undefined,
      mdClientEntryId,
      headConfig: options.headConfig,
    };
  }

  /** The Markdown copy button's hash, only for an app with `csp` and Markdown pages. */
  function markdownCspHashes(): Array<string> | undefined {
    if (
      !compileOptions.csp ||
      !scan?.pages.pages.some((page) => page.componentPath.endsWith('.md'))
    ) {
      return undefined;
    }
    const mdPlugin = resolvedConfig?.plugins?.find((plugin) => plugin.name === 'void-md') as
      | VoidMdPlugin
      | undefined;
    return mdPlugin?.api?.cspScriptHashes;
  }

  /**
   * What `void build` says about `csp`: pages that can't be cached under a nonce, and
   * middleware that sends Hono's own policy beside it.
   */
  function warnCspBuild(): void {
    if (!compileOptions.csp || compileOptions.dev || cspBuildWarned) {
      return;
    }
    cspBuildWarned = true;
    const logger = resolvedConfig?.logger ?? console;
    const { pages, middleware } = completedScan();
    const routing = readConfig(root).routing;
    const configured = routing?.revalidate;
    const live =
      // Node.js, Bun and Deno have no ISR, so nothing there is cached to begin with.
      options.target || routing?.isr === false
        ? []
        : [
            ...pages.pages
              .filter((page) => {
                const ttl = page.revalidate ?? (typeof configured === 'number' ? configured : 0);
                return page.shouldPrerender || ttl > 0;
              })
              .map((page) => page.pattern),
            ...(configured && typeof configured === 'object' ? Object.keys(configured) : []),
          ];
    if (live.length > 0) {
      logger.warn(
        `[void] csp: a nonce changes on every request, so these pages render on every request instead of from the ISR cache: ${[...new Set(live)].join(', ')}. https://void.cloud/guide/pages-routing/content-security-policy#cached-and-static-pages`,
      );
    }
    for (const entry of middleware) {
      const file = join(middlewareDir, entry.filePath);
      if (existsSync(file) && /\bcontentSecurityPolicy\b/.test(readFileSync(file, 'utf8'))) {
        logger.warn(
          `[void] csp: ${relative(root, file)} sets secureHeaders' contentSecurityPolicy while csp is set in void.config.ts. Use one. https://void.cloud/guide/pages-routing/content-security-policy#use-hono-s-secureheaders-instead`,
        );
      }
    }
  }

  function completedScan(): ScanResult {
    if (!scan) {
      throw new Error('Expected route analysis to complete before generating routes.');
    }
    return scan;
  }

  function compiledAppCallGate(): BuiltAppCalls | undefined {
    if (!scan) {
      return undefined;
    }
    const webSockets = scan.websockets ?? [];
    const gate = appCallGate(options.appCalls ?? {}, scan.routes, {
      auth: compileOptions.auth !== null,
      webSockets,
    });
    return { ...(gate ?? { callers: {}, appCallRoutes: [] }), webSockets };
  }

  function compiledMiddleware(): BuiltMiddleware | undefined {
    if (!scan) {
      return undefined;
    }
    return {
      files: scan.middleware.map(({ filePath, paths: covered }) => ({
        file: paths.sourceRelative(`middleware/${filePath}`),
        ...(covered && { paths: covered }),
      })),
      guarded: fileOwners().flatMap(({ pattern, ownMiddleware }) =>
        ownMiddleware ? [pattern] : [],
      ),
    };
  }

  function resolveCurrentAssetRoutingPolicy(): AssetRoutingPolicy {
    const { pages, routes, websockets = [], middleware } = completedScan();
    return resolveAssetRoutingPolicy({
      isSsr: Boolean(ssr),
      hasPages:
        pages.pages.length > 0 ||
        !!pages.boundaries?.some(
          (boundary) => boundary.kind === 'not-found' && !boundary.directory,
        ),
      hasApiRoutes:
        hasApiRoutes(routes) || hasApiRoutes(websockets) || compileOptions.auth !== null,
      hasDocumentRoutes: hasDocumentRoutes(routes),
      hasMiddleware: middleware.length > 0,
      hasWebSockets: hasDocumentRoutes(websockets),
      authEnabled: compileOptions.auth !== null,
      liveEnabled: options.live !== undefined,
      notFound: options.routing?.notFound,
      native: !compileOptions.managedDispatch,
    });
  }

  // Immutable files stamped into the current client build's manifest.
  let clientAssets: Array<string> = [];
  let clientManifestPath: string | undefined;
  let bundleFiles = new Set<string>();
  /** Vite builds each Web Worker apart. The client build gets its files without the marks. */
  const fingerprintedWorkerFiles = new Set<string>();

  const routeSource = (filePath: string) => paths.sourceRelative(`routes/${filePath}`);
  const pageSource = (filePath: string) => paths.sourceRelative(`pages/${filePath}`);

  /** The routes and pages in the order that the app tries them. */
  function fileOwners(): Array<FileOwner> {
    const { routes, websockets = [], pages } = completedScan();
    return [
      ...websockets.map(({ pattern, filePath, allowApps }) => ({
        pattern,
        source: routeSource(filePath),
        // With `allowApps`, the route turns away everyone but those apps, whatever they ask for.
        ...(allowApps
          ? { answersGet: true, ownMiddleware: 'named' as const }
          : { answersGet: false }),
      })),
      ...routes.map(({ pattern, filePath, methods, ownMiddleware }) => ({
        pattern,
        source: routeSource(filePath),
        answersGet: answersGet(methods),
        // A `_middleware` file is sure to run. A helper that makes the handler can still hide a check.
        ownMiddleware:
          ownMiddleware ??
          ((directoryMiddleware?.chains[filePath]?.length ?? 0) > 0 ? 'named' : undefined),
      })),
      ...pages.pages.map(({ pattern, componentPath, ownMiddleware }) => ({
        pattern,
        source: pageSource(componentPath),
        answersGet: true,
        ownMiddleware,
      })),
    ];
  }

  /** The files in `public/` that a deploy sends. */
  function publicFiles(): Array<AppFile> {
    const dir = publicDir;
    // A Node.js build of an app without pages has no client output to copy them to.
    const isCopied =
      compileOptions.dev ||
      (resolvedConfig?.environments?.client?.build.copyPublicDir !== false &&
        (!options.target || existsSync(pagesDir)));
    if (!dir || !isCopied || !existsSync(dir)) {
      return [];
    }
    const ignored = cloudflareAssetIgnore(dir);
    return listPublicFiles(dir)
      .filter((path) => !ignored.ignores(path.slice(1)))
      .map((path) => ({
        path,
        source: relative(root, dir) + path,
        fingerprinted: false,
        built: false,
      }));
  }

  /** The rules for files. `dir` has the `_headers` file that counts: a build command can change it. */
  function fileRules(dir: string | null) {
    const { headerRules, revalidatedPatterns } = mergeRoutingRules({
      dir,
      routing: options.routing,
    });
    return {
      headerRules,
      isRevalidated: (path: string) =>
        revalidatedPatterns.some((pattern) => matchHeaderPattern(pattern, path)),
    };
  }

  function appFileList(
    files: Array<AppFile>,
    buildFolder: string | undefined,
    { headerRules, isRevalidated }: ReturnType<typeof fileRules>,
    internal: ReadonlyArray<string> = [],
  ): AppFileList {
    const list = createAppFileList({
      files,
      buildFolder,
      owners: fileOwners(),
      // A platform applies the rules itself.
      headerRules: compileOptions.managedDispatch ? [] : headerRules,
      htmlHandling: htmlHandling(),
      revalidated: isRevalidated,
      omitFingerprinted: !options.target,
    });
    const notFoundPages = [...files.map(({ path }) => path), ...internal].filter((path) =>
      path.endsWith('/404.html'),
    );
    return options.routing?.notFound === '404-page' ? { ...list, notFoundPages } : list;
  }

  /** The folder of the files that the build makes, which is `/` when `build.assetsDir` is empty. */
  const buildFolder = (): string => join('/', assetsDir, '/');

  /** What the route table knows before the client build, and all it needs in dev. */
  function initialFileList(): AppFileList {
    const folder = buildFolder();
    return appFileList(publicFiles(), folder === '/' ? undefined : folder, fileRules(publicDir));
  }

  function readDevAppPaths(): DevAppPaths {
    const files = (devPublicFiles ??= Object.fromEntries(
      publicFiles().map(({ path }) => [path, 0]),
    ));
    const { redirectRules = [], fallbackRules = [], headerRules = [] } = compileOptions;
    const { routes: routeFiles, websockets = [], pages } = completedScan();
    const routes = [
      ...routeFiles
        .filter(({ methods }) => answersGet(methods))
        .map(({ pattern }) => segmentPatternMatcher(pattern)),
      ...(compileOptions.auth ? [segmentPatternMatcher('/api/auth/*')] : []),
    ];
    const routed = [
      ...routes,
      ...[...routeFiles, ...websockets].map(({ pattern }) => segmentPatternMatcher(pattern)),
      ...pages.pages.map(({ pattern }) => segmentPatternMatcher(pattern)),
      ...fallbackRules.map(({ source }) => patternMatcher(source)),
    ];
    const redirects = redirectRules.map(({ source, host }) => ({
      host,
      matches: patternMatcher(source),
    }));
    const headers = headerRules.map(({ pattern }) => headerPatternMatcher(pattern));
    const isNamed = completedScan().middleware.map(({ paths = [] }) => namedPathMatcher(paths));
    return {
      publicDir: publicDir && realPathThroughMissing(publicDir),
      isPublicFile: (path) => findDeployFile(files, path, htmlHandling()) !== undefined,
      isRedirected: ({ hostname, pathname }) =>
        redirects.some(({ host, matches }) => (!host || host === hostname) && matches(pathname)),
      isRouted: (path) => routed.some((matches) => matches(path)),
      isRoute: (path) => routes.some((matches) => matches(path)),
      hasHeaderRule: (path) => headers.some((matches) => matches(decodeFilePath(path))),
      isNamedByMiddleware: (path) => isNamed.some((matches) => matches(path)),
    };
  }

  function assertPublicFilesFit(): void {
    const conflict = findPathConflict(publicFiles(), fileOwners(), htmlHandling());
    if (conflict) {
      throw new Error(conflict);
    }
  }

  const warnedFiles = new Set<string>();
  /** A build that renders pages lists its files again after that, so a line is printed once. */
  function warnUncheckedFiles(files: ReadonlyArray<AppFile>, buildFolder?: string): void {
    for (const line of findUncheckedFiles(files, fileOwners(), buildFolder, htmlHandling())) {
      if (!warnedFiles.has(line)) {
        warnedFiles.add(line);
        (resolvedConfig?.logger ?? console).warn(`[void] ${line}`);
      }
    }
  }

  function finalizeFileList(
    clientDir: string,
    serverDirs: Array<string>,
    assets?: AssetConfig,
  ): void {
    if (!scan || resolvedConfig?.command !== 'build') {
      return;
    }
    const ignored = cloudflareAssetIgnore(clientDir);
    const isDeployed = (file: string) => !ignored.ignores(file);
    const copied = new Map(publicFiles().map((file) => [file.path, file]));
    // A `writeBundle` hook can change the manifest or a file after the build marked it.
    const marked = clientManifestPath && readMarkedFiles(clientDir, clientManifestPath);
    const fingerprinted = new Set([
      ...clientAssets.map((file) => `/${file}`).filter((path) => !marked || marked.has(path)),
      ...[...fingerprintedWorkerFiles].map((file) => `/${file}`),
    ]);
    const ownsRoot = fileOwners().some(({ pattern }) => pattern === '/');
    const files: Array<AppFile> = [];
    const internal: Array<string> = [];
    const leftOut: Array<string> = [];
    const portableNames: Record<string, string> = {};
    for (const name of existsSync(clientDir) ? listPublicFiles(clientDir) : []) {
      if (!isDeployed(name.slice(1))) {
        leftOut.push(name);
        continue;
      }
      const built = bundleFiles.has(name.slice(1));
      // Prerendered files for Node.js, Bun and Deno are written with `portableFileName()`.
      const path =
        options.target && !built && !copied.has(name) ? readPortableFileName(name) : name;
      if (path !== name) {
        portableNames[path] = name;
      }
      if (
        !copied.has(path) &&
        // The build's records are for the app. HTML that no build step emitted was rendered from a
        // page. An SPA's `index.html` is its shell, which answers where nothing else does.
        (path.startsWith('/.vite/') ||
          (!built && path.endsWith('.html')) ||
          (ownsRoot && path === '/index.html'))
      ) {
        internal.push(path);
        continue;
      }
      files.push(
        copied.get(path) ?? {
          path,
          source: `${relative(root, clientDir)}${path}, which a build plugin wrote`,
          fingerprinted: fingerprinted.has(path),
          built,
        },
      );
    }
    const conflict = findPathConflict(files, fileOwners(), htmlHandling());
    if (conflict) {
      throw new Error(conflict);
    }
    const buildFolder = findBuildFolder(files, assetsDir);
    warnUncheckedFiles(files, buildFolder);
    recordClientBuildFiles(clientDir, {
      fingerprinted: new Set(files.flatMap((file) => (file.fingerprinted ? [file.path] : []))),
      buildFolder,
    });
    const rules = fileRules(clientDir);
    const list: AppFileList = {
      ...appFileList(files, buildFolder, rules, internal),
      // Only Node.js, Bun and Deno read the folder themselves.
      ...(options.target && { internal, ignored: leftOut }),
      ...(Object.keys(portableNames).length > 0 && { portableNames }),
    };
    for (const dir of serverDirs) {
      const output = join(dir, FILE_LIST_OUTPUT);
      if (existsSync(output)) {
        writeFileSync(output, renderFileListModule(list));
      }
    }
    if (assets) {
      const managed = compileOptions.managedDispatch === true;
      // A deploy can use this build again, and then has to send files as the build expects.
      assets.html_handling = htmlHandling();
      const paths = appFirstPatterns(internal);
      const plan = planCloudflareFiles({
        files: [
          ...files.map(({ path, fingerprinted }) => ({
            path,
            fingerprinted: fingerprinted && !rules.isRevalidated(path),
          })),
          ...internal.flatMap((path) =>
            path.endsWith('.html') ? [{ path, fingerprinted: false }] : [],
          ),
        ],
        // A platform has the header rules, redirects and rewrites itself.
        headerRules: managed ? [] : rules.headerRules,
        htmlHandling: htmlHandling(),
        middleware: paths.middleware,
        appFirst: [
          ...paths.appFirst,
          // A platform answers a missing file of the build itself. `void deploy --skip-build` can also
          // use a build for Cloudflare, so every build says which routes and pages are in the folder.
          ...(list.buildFolder?.patterns ?? []),
          ...(managed
            ? assets.not_found_handling === 'none'
              ? []
              : ['/api', '/api/*']
            : (compileOptions.redirectRules ?? []).map(({ source }) => source)),
        ],
        routed: [
          ...(list.routed ?? []),
          // Cloudflare and a platform would answer a WebSocket request with the file.
          ...findSocketFiles(files, completedScan().websockets ?? [], htmlHandling()),
        ],
        buildFolder: list.buildFolder?.path,
        httpFolder:
          options.routing?.alwaysUseHttps && !managed ? (list.buildFolder?.path ?? '') : undefined,
      });
      if (plan.problem) {
        (resolvedConfig?.logger ?? console).warn(`[void] ${plan.problem}`);
      }
      if (managed) {
        assets.run_worker_first = [...plan.runWorkerFirst];
        return;
      }
      const sendsHeaders = !cloudflareAssetIgnore(clientDir, { keepRoutingFiles: true }).ignores(
        '_headers',
      );
      assets.run_worker_first = plan.headers && !sendsHeaders ? ['/**'] : [...plan.runWorkerFirst];
      writeCloudflareHeaders(clientDir, plan.headers);
    }
  }

  /** The paths that the app must see before Cloudflare looks for their file. */
  function appFirstPatterns(internal: Array<string>) {
    const { middleware, pages, routes, websockets = [] } = completedScan();
    // Sign-in and live updates change what a page renders, so its prerendered HTML can't answer.
    const rendersForVisitor = compileOptions.auth !== null || options.live !== undefined;
    const needsApp = (page: (typeof pages.pages)[number]) =>
      rendersForVisitor ||
      page.serverPath !== null ||
      !page.shouldPrerender ||
      page.params.length > 0 ||
      page.catchAll;
    return {
      middleware: middleware.map(({ paths = EVERY_PATH }) => paths),
      appFirst: [
        // Only a prerendered page has a file. Routes come before pages, and `/proxy/*` also answers
        // `/proxy`.
        ...(output === 'static'
          ? [
              ...[...routes, ...websockets].map(({ pattern }) => pattern.replace(/\/\*$/, '/**')),
              ...pages.pages
                .filter(needsApp)
                .flatMap(({ pattern }) =>
                  options.routing?.trailingSlash ? withTrailingSlash(pattern) : [pattern],
                ),
            ]
          : []),
        // The app answers these with its own page, although the build has a file for them.
        ...(internal.includes('/404.html') ? ['/404', '/404.html'] : []),
        ...(bundleFiles.has('index.html') && internal.includes('/index.html') ? ['/'] : []),
      ],
    };
  }

  const sandboxEntry = options.hasSandbox
    ? {
        bindingName: options.sandboxBindingName,
        className: options.sandboxClassName,
        instanceType: options.sandboxInstanceType,
        runtimePath: sandboxRuntimePath,
      }
    : false;

  function writeNodeEntries(target: NonNullable<RoutingPluginOptions['target']>): void {
    writeFileIfChanged(
      join(outDir, 'app.ts'),
      compileNodeApp(target, {
        precompress: options.precompress === true,
        envSchemaModule: getEnvSchemaModule(),
      }),
    );
    writeFileIfChanged(join(outDir, 'index.ts'), compileNodeServer(target));
  }

  /**
   * Whether this build checks calls from other apps itself: on the dev server, and in a native
   * Cloudflare build through the `VoidAppCall` entrypoint. Dispatch checks them on a platform.
   */
  function acceptsAppCalls(): boolean {
    const callers = Object.values(options.appCalls?.callers ?? {});
    return (
      callers.some((project) => project !== undefined) &&
      (compileOptions.dev === true || (!options.target && !compileOptions.managedDispatch))
    );
  }

  /**
   * Whether the app calls other apps or takes their calls, so its entry handles app calls. On the
   * dev server an app in `apps` can have a URL to call while its `project` is unset.
   */
  function hasAppCalls(): boolean {
    const config = options.appCalls ?? {};
    return (
      Object.keys(appCallTargets(config)).length > 0 ||
      appCallers(config) !== undefined ||
      compileOptions.devAppCalls !== undefined
    );
  }

  /** Write the Cloudflare worker entry from the completed scan. */
  function writeWorkerEntry(isr: WorkerEntryOptions['isr']): void {
    const { queues, websockets = [] } = completedScan();
    const policy = resolveCurrentAssetRoutingPolicy();
    writeFileIfChanged(
      join(outDir, 'entry.ts'),
      compileWorkerEntry({
        versionMetadataBinding: options.getVersionMetadataBinding?.(),
        // Managed dispatch enforces HTTPS before the app Worker runs.
        alwaysUseHttps:
          options.routing?.alwaysUseHttps === true &&
          resolvedConfig?.command === 'build' &&
          !compileOptions.managedDispatch,
        hasQueues: queues.length > 0,
        workerExports: paths.workerExports,
        remote,
        webSocketClasses: websockets.map((route) => route.className),
        durableObjectTombstones: options.durableObjectTombstones,
        runtimeEnvPath: compileOptions.runtimeEnvPath,
        runtimeEmailPath,
        envSchemaModule: getEnvSchemaModule(),
        sandbox: sandboxEntry,
        hasEmail: hasEmailHandlers(),
        serveSpaFallback: policy.workerSpaFallback,
        live: options.live,
        dev: compileOptions.dev,
        acceptsAppCalls: acceptsAppCalls(),
        appCalls: hasAppCalls(),
        isr,
        notFound: policy.assetConfig.not_found_handling ?? 'none',
        durableObjects: options.durableObjects,
        workflows: options.workflows,
      }),
      // Replace the inode even if another process still has the initial entry open for writing.
      writeFileAtomic,
    );
  }

  // Generate the entry file and tsconfig eagerly (at plugin creation time,
  // during voidPlugin()). The CF plugin needs the `main` file to exist at
  // config resolution time, which is before any hooks like buildStart fire.
  // The tsconfig.json allows users to extend it from their root tsconfig
  // so generated types (.void/routes.d.ts) are discovered automatically.
  const outDir = join(root, '.void');
  mkdirSync(outDir, { recursive: true });
  // Write an initial entry only when none exists; buildStart writes the complete one from the
  // scan. Every dev server, editor integration and `void prepare` in the project creates a plugin
  // and shares this file. Replacing a complete entry here would drop its WebSocket exports while
  // another dev server reads the Worker's exports at startup.
  const entryPath = join(outDir, 'entry.ts');
  if (options.target) {
    writeNodeEntries(options.target);
  } else if (!existsSync(entryPath)) {
    const initialEntry = compileWorkerEntry({
      versionMetadataBinding: options.getVersionMetadataBinding?.(),
      remote,
      durableObjectTombstones: options.durableObjectTombstones,
      workerExports: paths.workerExports,
      runtimeEnvPath: compileOptions.runtimeEnvPath,
      runtimeEmailPath,
      envSchemaModule: getEnvSchemaModule(),
      sandbox: sandboxEntry,
      live: options.live,
      durableObjects: options.durableObjects,
      workflows: options.workflows,
    });
    try {
      writeFileSync(entryPath, initialEntry, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
    }
  }

  /** Scan the app and write the generated files. `build` is the build's context, if there is one. */
  function generate(build?: Rolldown.PluginContext): Promise<void> {
    return regenerateInOrder(async () => {
      generatedRouteInputs = undefined;
      if (build?.meta.watchMode && existsSync(routesDir)) {
        // A new directory guard is not in the previous build's module graph.
        build.addWatchFile(routesDir);
      }
      await rescan(build?.meta.watchMode);
      warnCspBuild();
      if (build) {
        assertPublicFilesFit();
        const misplacedMiddleware = completedScan().pages.misplacedMiddleware ?? [];
        if (build.meta.watchMode && existsSync(pagesDir)) {
          build.addWatchFile(pagesDir);
          for (const file of misplacedMiddleware) {
            build.addWatchFile(join(pagesDir, file));
          }
        }
        const middlewareDiagnostic =
          directoryMiddleware?.diagnostic ?? completedScan().middlewareDiagnostic;
        if (middlewareDiagnostic) {
          throw new Error(middlewareDiagnostic);
        }
        const diagnostic = pageMiddlewareMessage(misplacedMiddleware);
        if (diagnostic) {
          build.warn(diagnostic);
        }
      }
      if (options.target && (scan?.websockets?.length ?? 0) > 0) {
        throw new Error('routing: WebSocket routes require the default Cloudflare target.');
      }
      startedWebSocketBindings ??= webSocketBindings();
      resolveAuthCompileOptions();
      const nextRouteInputs = routeInputsKey();
      await writeAuthDatabaseFiles();
      writeRouteTypes();
      writeQueueTypes();

      // Bundle migrations into the worker for CF targets (in-worker migration runner)
      if (!options.target) {
        const migrationsDir = paths.migrationsDir;
        if (existsSync(migrationsDir) || compileOptions.auth) {
          const { collectMigrations } = await import('./migrations/collect.ts');
          const { buildMigrationPlanBundle } = await import('./migrations/plan.ts');
          const migrations = existsSync(migrationsDir) ? collectMigrations(migrationsDir) : [];
          const dialect = getDatabaseDialect(readConfig(root));
          compileOptions.migrationHandlerPath = resolveFile(
            dialect === 'postgresql'
              ? '#self/runtime/migration-handler-pg'
              : dialect === 'mysql'
                ? '#self/runtime/migration-handler-mysql'
                : '#self/runtime/migration-handler',
          );
          compileOptions.migrations = migrations;
          compileOptions.migrationPlanBundle =
            dialect === 'sqlite' ? buildMigrationPlanBundle(migrations) : undefined;
        }
      }
      // Re-write entries from the completed scan.
      if (options.target) {
        writeNodeEntries(options.target);
      } else {
        // Only a non-managed production build bakes ISR in; managed deploys leave it to the platform.
        const buildConfig = readConfig(root);
        const { pages } = completedScan();
        const merged = collectRevalidate(buildConfig, pages);
        const configuredRevalidate = buildConfig.routing?.revalidate;
        const emitIsr =
          resolvedConfig?.command === 'build' &&
          !process.env.VOID_DEPLOY_PROJECT_ID &&
          hasRevalidate(merged);
        // Route table + worker entry must agree within one build. All constants
        // derive from `emitIsr` so they are present or absent together.
        isrRevalidate = emitIsr ? merged : undefined;
        isrPages = emitIsr ? collectPages(pages, configuredRevalidate) : undefined;
        isrPathRevalidate =
          emitIsr && configuredRevalidate && typeof configuredRevalidate === 'object'
            ? configuredRevalidate
            : undefined;
        // Resolve the ISR runtime path LAZILY — only when ISR is actually emitted
        // — so non-ISR/managed/dev builds never depend on it.
        const isr = emitIsr
          ? {
              runtimePath: resolveFile('@void/isr/runtime'),
              queryAllowlist: buildConfig.routing?.revalidateQueryAllowlist,
            }
          : undefined;
        writeWorkerEntry(isr);
      }

      generatedRouteInputs = nextRouteInputs;
      generatedFiles = generatedFilesSignature();
    });
  }

  return {
    name: 'void:routing',
    api: {
      appCallGate: compiledAppCallGate,
      builtMiddleware: compiledMiddleware,
      finalizeFileList,
      devAppPaths: () => (devAppPaths ??= readDevAppPaths()),
    },
    enforce: 'pre',
    configResolved(config) {
      resolvedConfig = config;
      const authClientFramework = resolveAuthClientFramework(config);
      authClientPath = authClientFramework
        ? explicitAuthClientPaths[authClientFramework]
        : join(authRuntimeDir, 'client.mjs');
      // `vite preview` reports `command: 'serve'` but runs the built bundle,
      // so it never compiles the route table as dev.
      compileOptions.dev = config.command === 'serve' && !previewing;
      compileOptions.devAccessEmail = compileOptions.dev ? readDevAccessEmail() : undefined;
      compileOptions.devAppCalls = compileOptions.dev
        ? readDevAppCallTargets(root, options.appCalls?.apps)
        : undefined;
      const clientOptimizer = config.environments?.client?.optimizeDeps;
      if (compileOptions.dev && options.isAuthEnabled() && clientOptimizer) {
        const specifier = `better-auth/${authClientFramework ?? 'client'}`;
        const excluded = clientOptimizer.exclude?.some(
          (dependency) => specifier === dependency || specifier.startsWith(`${dependency}/`),
        );
        if (!excluded) {
          // Virtual auth imports are invisible to the initial dependency scan.
          clientOptimizer.include ??= [];
          clientOptimizer.include.push(specifier);
        }
      }
      assetsDir = (config.environments?.client ?? config).build.assetsDir;
      compileOptions.cloudflareQueueNames =
        config.command === 'build' ? readDeployBuildQueueNames() : undefined;
      compileOptions.reactRefresh = config.plugins.some(
        (plugin) =>
          plugin.name === 'vite:react-babel' ||
          plugin.name === 'vite:react-refresh' ||
          plugin.name === 'vite:react-swc',
      );
      // Vite resolves `publicDir: false` to ''.
      const resolvedPublicDir =
        config.publicDir && config.publicDir.length > 0 ? config.publicDir : null;
      devPublicFiles = undefined;
      if (resolvedPublicDir !== publicDir) {
        publicDir = resolvedPublicDir;
        reloadFileRules();
      }
    },
    config(userConfig, env) {
      previewing = env.isPreview === true;
      clientBuildId = () => {
        const id = computePagesBuildId(
          root,
          buildIdExcludes(root, userConfig),
          clientBuildInputs(root, userConfig, env.mode),
        );
        // Every environment has resolved its config by now. Ending the build keeps the
        // id out of the next build in this process.
        endPagesBuild(root);
        // Pages may already have cached its source ID before other plugins configured the client.
        const defines = resolvedConfig?.environments.client?.define ?? resolvedConfig?.define ?? {};
        return `${id}\0${JSON.stringify(sortedEntries(defines))}`;
      };
      routeEnvironment = env.command === 'serve' && !env.isPreview ? 'dev' : 'prod';
      // Dev only, so builds never see the environment.
      const authConfigEnvironmentConfig =
        routeEnvironment === 'dev'
          ? {
              environments: {
                [AUTH_CONFIG_ENVIRONMENT]: {
                  consumer: 'server' as const,
                  dev: {
                    createEnvironment: (name: string, config: ResolvedConfig) =>
                      // Void invalidates it on saves; no HMR client to run.
                      createRunnableDevEnvironment(name, config, {
                        hot: false,
                        runnerOptions: { hmr: false },
                      }),
                  },
                },
              },
            }
          : {};
      compileOptions.hasLive = options.live !== undefined;
      compileOptions.managedDispatch =
        !options.target && env.command === 'build' && Boolean(process.env.VOID_DEPLOY_PROJECT_ID);
      // Only platform dispatch calls the `/__void/*` binding handler, with a platform-issued
      // `__VOID_PROXY_TOKEN`. Dev servers and native Cloudflare deploys never receive one.
      platformBuild =
        !options.target &&
        env.command === 'build' &&
        process.env[CLOUDFLARE_DEPLOY_BUILD_ENV] !== '1';

      if (env.command === 'serve' && options.isAuthEnabled()) {
        // Alias better-auth client subpaths to absolute file paths so
        // Vite can resolve them during SSR without the bare specifiers
        // needing to be hoisted into the user's node_modules (pnpm
        // strict mode). Without this, Vite discovers them lazily on
        // first auth page load, triggering a disruptive program reload.
        const betterAuthSubpaths = ['client', 'react', 'vue', 'svelte', 'solid'];
        const resolvedAliases = betterAuthSubpaths.flatMap((sub) => {
          try {
            return [
              {
                find: new RegExp(`^better-auth/${sub}$`),
                replacement: resolveFile(`better-auth/${sub}`),
              },
            ];
          } catch {
            return [];
          }
        });

        return { ...authConfigEnvironmentConfig, resolve: { alias: resolvedAliases } };
      }

      const entries = validateSsrEntries(root, paths);
      if (env.command !== 'build') {
        return authConfigEnvironmentConfig;
      }

      return {
        worker: {
          plugins: () => [
            {
              name: 'void:web-worker-files',
              generateBundle: {
                order: 'post',
                handler(_output, bundle) {
                  for (const file of listFingerprintedFiles(bundle)) {
                    fingerprintedWorkerFiles.add(file);
                  }
                },
              },
            },
          ],
        },
        build: {
          manifest: entries ? true : (userConfig.build?.manifest ?? true),
          ...(entries
            ? {
                rollupOptions: {
                  input: entries.client.absolutePath,
                },
              }
            : {}),
        },
      };
    },

    renderChunk: {
      filter: { code: FILE_LIST_MODULE },
      handler(code, chunk) {
        const output = new MagicString(code);
        const path = relative(dirname(chunk.fileName), FILE_LIST_OUTPUT);
        output.replaceAll(FILE_LIST_MODULE, path.startsWith('../') ? path : `./${path}`);
        return {
          code: output.toString(),
          map: this.environment.config.build.sourcemap
            ? output.generateMap({ hires: 'boundary' })
            : null,
        };
      },
    },

    generateBundle: {
      order: 'post',
      handler(_output, bundle) {
        const manifest = this.environment.config.build.manifest;
        if (this.environment.name !== 'client') {
          if (
            Object.values(bundle).some(
              (output) => output.type === 'chunk' && output.imports.includes(FILE_LIST_MODULE),
            )
          ) {
            this.emitFile({
              type: 'asset',
              fileName: FILE_LIST_OUTPUT,
              source: renderFileListModule(initialFileList()),
            });
          }
          // Only a Worker that bakes ISR in reads the fallback id.
          stampIsrBuildId(bundle, isrRevalidate === undefined ? '' : (clientBuildId?.() ?? ''));
        }
        if (this.environment.name === 'client') {
          bundleFiles = new Set(Object.keys(bundle));
          clientManifestPath = manifest === true ? '.vite/manifest.json' : manifest || undefined;
          clientAssets = clientManifestPath
            ? markFingerprintedFiles(bundle, clientManifestPath).map(({ file }) => file)
            : listFingerprintedFiles(bundle);
        }
      },
    },

    async buildStart() {
      // In dev, configureServer generates the files for the Cloudflare target.
      if (!compileOptions.dev) {
        await generate(this);
      } else if (options.target) {
        await generate();
      }
    },

    // `vite build --watch` reruns buildStart without the dev watcher below, so
    // forget the analysis of each changed file here as well.
    watchChange(id) {
      invalidateSourceAnalysis(id);
    },

    transform: {
      filter: { id: /\.c[jt]s$/, code: /\b(?:exports|require)\b/ },
      handler(code, id) {
        if (
          options.workflows?.length &&
          this.environment.mode === 'dev' &&
          this.environment.config.resolve.conditions.includes('workerd') &&
          isInDirectory(id, normalizedWorkflowsDir) &&
          !relative(normalizedWorkflowsDir, id).split('/').includes('node_modules') &&
          !parseSync(id, code).module.hasModuleSyntax
        ) {
          this.error(
            `workflows: ${relative(root, id)} is a CommonJS helper. Use an ES module (.mjs or .mts) with import and export for local Workflow development.`,
          );
        }
      },
    },

    resolveId: {
      filter: { id: RESOLVE_ID_FILTER },
      handler(id) {
        if (id === VIRTUAL_ROUTES_ID) {
          return id;
        }
        if (id === FILE_LIST_MODULE) {
          // Its own file in a build, which completes the list once the client output is final.
          return this.environment?.mode === 'build' ? { id, external: true } : id;
        }
        if (id === VIRTUAL_CLIENT_WORKER_ID) {
          return VIRTUAL_CLIENT_WORKER_ID;
        }
        if (id === VIRTUAL_CLIENT_BROWSER_ID) {
          return VIRTUAL_CLIENT_BROWSER_ID;
        }
        // Redirect bare "void" imports to the lightweight handler
        // subpath to avoid pulling the entire plugin into the Worker bundle.
        if (id === 'void' || id === 'void/handler') {
          return handlerFile;
        }
        // A dependency's older SDK must use the same caller, depth and deadline as the entry.
        if (id === 'void/apps' && this.environment?.config.consumer !== 'client') {
          return resolveFile('void/apps');
        }
        // Redirect void/queues to the built runtime module
        if (id === 'void/queues') {
          return resolveFile('#self/queues');
        }
        if (CLIENT_IMPORT_RE.test(id)) {
          return resolveVirtualClientId(id, this.environment?.name);
        }
      },
    },

    load: {
      filter: { id: LOAD_ID_FILTER },
      async handler(id) {
        const virtualClient = VIRTUAL_CLIENT_RE.exec(id);
        if (virtualClient?.[1] === 'browser') {
          return compileBrowserClient(getClientAuthPath(id), fetchPath, fetchStreamPath);
        }
        if (virtualClient?.[1] === 'worker') {
          return compileWorkerClient(getClientAuthPath(id), Boolean(options.target));
        }
        if (id !== VIRTUAL_ROUTES_ID && id !== FILE_LIST_MODULE) {
          return;
        }
        // The route table embeds the dev-trigger token. Only server environments import
        // it; refusing the client environment keeps `/@id/virtual:void-routes` from
        // returning it, either as the module or as code on Vite's error page.
        if (this?.environment?.name === 'client') {
          throw new Error(`${id} is server-only and cannot be loaded by client code.`);
        }
        if (!scan) {
          await regenerateInOrder(() => rescan());
        }
        if (id === FILE_LIST_MODULE) {
          return renderFileListModule(initialFileList());
        }
        if (compileOptions.dev) {
          assertPublicFilesFit();
        }
        compileOptions.cspScriptHashes = markdownCspHashes();
        compileOptions.buildFolder = buildFolder();
        compileOptions.appCallers = appCallers(options.appCalls ?? {});
        compileOptions.appCalls = hasAppCalls();
        compileOptions.missingPath = options.target && {
          // Vite has the shell in dev.
          serveSpaFallback:
            !compileOptions.dev && resolveCurrentAssetRoutingPolicy().workerSpaFallback,
        };
        return compileRouteTable(
          { ...completedScan(), directoryMiddleware },
          routesDir,
          middlewareDir,
          jobsDir,
          queuesDir,
          ssr,
          compileOptions,
          getPagesCompileOptions(),
          isrRevalidate,
          isrPages,
          isrPathRevalidate,
        );
      },
    },

    hotUpdate() {
      // Void invalidates this environment itself; Vite's update pass would
      // only log a page reload that nothing receives.
      if (this.environment.name === AUTH_CONFIG_ENVIRONMENT) {
        return [];
      }
    },

    async configureServer(devServer) {
      const csp = compileOptions.csp;
      if (csp) {
        // Under Vite's URLs, so the policy's mode is in view while you click through reports.
        const printUrls = devServer.printUrls.bind(devServer);
        devServer.printUrls = () => {
          printUrls();
          const own = csp === true ? {} : csp;
          const reports =
            own.report === false
              ? 'no reports'
              : typeof own.report === 'string'
                ? `reports → ${own.report}`
                : 'reports → terminal';
          devServer.config.logger.info(
            `  ${pc.green('➜')}  ${pc.bold('CSP')}:     ${own.reportOnly ? 'report-only' : 'enforced'} · nonce on · ${reports}`,
          );
        };
      }
      const authEnvironment = devServer.environments[AUTH_CONFIG_ENVIRONMENT];
      authConfigEnvironment =
        authEnvironment && isRunnableDevEnvironment(authEnvironment) ? authEnvironment : undefined;

      let previousPageMiddlewareWarning: string | undefined;
      function refreshPageMiddlewareDiagnostic() {
        const diagnostic = pageMiddlewareMessage();
        if (diagnostic !== previousPageMiddlewareWarning) {
          previousPageMiddlewareWarning = diagnostic;
          if (diagnostic) {
            devServer.config.logger.warn(diagnostic, { timestamp: true });
          }
        }
      }

      let restartFailed = false;
      const handleFileChange = async (
        normalizedPath: string,
        event: 'add' | 'change' | 'unlink',
      ) => {
        // workerd discovers the named entrypoints when the Worker starts.
        if (!options.target && paths.workerExportCandidates.includes(normalizedPath)) {
          await devServer.restart();
          return;
        }
        const authConfigChanged = isPotentialAuthConfigPath(normalizedPath);
        if (authConfigChanged) {
          authConfigStale = true;
        }
        // After a failed load, a new file may be the import that was missing.
        const authImportCreated =
          event === 'add' && authConfigStale && compileOptions.auth !== null;

        const workflowChanged =
          options.workflows && isInDirectory(normalizedPath, normalizedWorkflowsDir);
        const durableObjectChanged =
          options.durableObjects &&
          isInDirectory(normalizedPath, normalizedDurableObjectsDir) &&
          !isDeclarationFile(normalizedPath);
        const sourceConventionChanged =
          isInDirectory(normalizedPath, normalizedRoutesDir) ||
          isInDirectory(normalizedPath, normalizedMiddlewareDir) ||
          isInDirectory(normalizedPath, normalizedJobsDir) ||
          isInDirectory(normalizedPath, normalizedQueuesDir) ||
          isInDirectory(normalizedPath, normalizedEmailDir) ||
          isInDirectory(normalizedPath, normalizedPagesDir) ||
          authConfigChanged ||
          authImportCreated ||
          isPotentialEnvFilePath(normalizedPath);
        const rescanRoutes = sourceConventionChanged || ssrEntryAbsPaths.has(normalizedPath);
        if (!workflowChanged && !durableObjectChanged && !rescanRoutes) {
          return;
        }

        const shouldRestart = await regenerateInOrder(async () => {
          // The Worker may have stopped, and the file that broke it can be fixed without a new class.
          if (
            restartFailed &&
            (workflowChanged || durableObjectChanged || isWebSocketPatternFile(normalizedPath))
          ) {
            return true;
          }
          if (
            isInDirectory(normalizedPath, normalizedPagesDir) &&
            event !== 'change' &&
            DIRECTORY_MIDDLEWARE_FILES.has(basename(normalizedPath))
          ) {
            refreshPageMiddlewareDiagnostic();
          }
          if (workflowChanged && !isDeepStrictEqual(options.workflows, scanWorkflowModules(root))) {
            return true;
          }
          if (durableObjectChanged) {
            const modules = scanDurableObjectModules(root);
            // The Worker can't start until every file has the default export it imports.
            const ready = modules.every(({ filePath }) =>
              readModuleExports(filePath).exports.some(({ name }) => name === 'default'),
            );
            if (ready && !isDeepStrictEqual(options.durableObjects, modules)) {
              return true;
            }
          }
          // A custom sourceDir can put routes inside workflows/. Step-only edits use Vite HMR.
          if (!rescanRoutes) {
            return;
          }
          // Re-scan and invalidate the virtual module in ALL environments.
          // The route table virtual module lives in the workerd environment,
          // not the client — so we must iterate all environments.
          const guardChanged =
            isInDirectory(normalizedPath, normalizedRoutesDir) &&
            basename(normalizedPath).startsWith('_middleware.') &&
            Object.values(directoryMiddleware?.chains ?? {}).some((chain) =>
              chain.includes(relative(normalizedRoutesDir, normalizedPath)),
            );
          const forceRegeneration =
            event !== 'change' ||
            guardChanged ||
            authConfigChanged ||
            isPotentialEnvFilePath(normalizedPath) ||
            ssrEntryAbsPaths.has(normalizedPath);

          if (forceRegeneration) {
            generatedRouteInputs = undefined;
          }

          const previousDirectoryMiddleware = directoryMiddleware;
          try {
            await rescan(true);
          } catch (error) {
            if (
              guardChanged ||
              !isDeepStrictEqual(previousDirectoryMiddleware, directoryMiddleware)
            ) {
              for (const environment of Object.values(devServer.environments)) {
                invalidateRouteModule(environment);
              }
            }
            // Keep the last good route table; the next change rescans.
            const message = error instanceof Error ? error.message : String(error);
            // An adapter's pages plugin rescans page adds, removals and .md saves
            // and logs the same page error, so log it once.
            const adapterLogs =
              message.startsWith('pages:') &&
              isInDirectory(normalizedPath, normalizedPagesDir) &&
              (event !== 'change' || normalizedPath.endsWith('.md')) &&
              resolvedConfig?.plugins?.some((plugin) => plugin.name.endsWith(':pages')) === true;
            if (!adapterLogs) {
              devServer.config.logger.error(message, {
                error: error instanceof Error ? error : undefined,
                timestamp: true,
              });
            }
            return;
          }
          if (
            startedWebSocketBindings &&
            !isDeepStrictEqual(startedWebSocketBindings, webSocketBindings())
          ) {
            return true;
          }
          resolveAuthCompileOptions();
          const nextRouteInputs = routeInputsKey();

          // Saving a page body or handler usually changes nothing the scan reports.
          // Vite already invalidates the saved module, so the route table only needs
          // regenerating when the scan moved: it re-transforms and re-runs a module
          // that grows with the number of pages.
          const currentFiles = generatedFilesSignature();
          const routeInputsChanged =
            nextRouteInputs !== generatedRouteInputs ||
            currentFiles === undefined ||
            currentFiles !== generatedFiles;

          if (routeInputsChanged) {
            // A failed forced update must also retry when the scan itself is unchanged.
            generatedRouteInputs = undefined;
            await writeAuthDatabaseFiles();
            writeRouteTypes();
            writeQueueTypes();

            if (options.target) {
              writeNodeEntries(options.target);
            } else {
              writeWorkerEntry(undefined);
            }
          }

          const pageManifestChanged =
            isInDirectory(normalizedPath, normalizedPagesDir) &&
            (event !== 'change' || normalizedPath.endsWith('.md'));
          for (const env of Object.values(devServer.environments)) {
            if (pageManifestChanged) {
              for (const id of PAGE_VIRTUAL_MODULE_IDS) {
                const pageMod = env.moduleGraph.getModuleById(id);
                if (pageMod) {
                  env.moduleGraph.invalidateModule(pageMod);
                }
              }
            }
            if (routeInputsChanged) {
              invalidateRouteModule(env);
            }
          }

          // Reload the browser for island page changes — islands are
          // server-rendered only, so there's no client HMR to handle updates.
          // .md pages are implicit islands (no client JS), so reload those too.
          if (/\.island\./.test(normalizedPath) || normalizedPath.endsWith('.md')) {
            devServer.environments.client?.hot.send({ type: 'full-reload' });
          }

          if (routeInputsChanged) {
            generatedRouteInputs = nextRouteInputs;
            generatedFiles = generatedFilesSignature();
          }
        });

        // Restart runs buildStart again, so release the generation queue first.
        if (shouldRestart) {
          await devServer.restart();
          // A successful restart closes this server, so later events mean this one failed.
          restartFailed = true;
        }
      };

      const onFileChange = (path: string, event: 'add' | 'change' | 'unlink') =>
        handleFileChange(path, event).catch((error: unknown) => {
          devServer.config.logger.error(error instanceof Error ? error.message : String(error), {
            error: error instanceof Error ? error : undefined,
            timestamp: true,
          });
        });
      onProjectChange(devServer, ({ event, path }) => onFileChange(path, event));
      // Seed before later plugins import the routes. Vite ignores initial add
      // events, so reconcile again once the watcher has finished its scan.
      devServer.watcher.on('ready', refreshPageMiddlewareDiagnostic);
      refreshPageMiddlewareDiagnostic();

      // File-based routing rule HMR: `public/_redirects` / `public/_headers`
      // changes re-merge + invalidate the route module so rules take effect
      // without restarting the dev server. Runs on every target because
      // `vite dev` bakes rules into the compiled Hono app on all of them.
      if (publicDir) {
        const redirectsPath = join(publicDir, '_redirects');
        const headersPath = join(publicDir, '_headers');
        const publicFolder = normalizePath(publicDir);
        onProjectChange(devServer, ({ event, path }) => {
          const isRules = path === redirectsPath || path === headersPath;
          const isListed = event !== 'change' || path === `${publicFolder}/.assetsignore`;
          if (!isRules && !(isListed && isInDirectory(path, publicFolder))) {
            return;
          }
          devAppPaths = undefined;
          devPublicFiles = undefined;
          if (isRules) {
            try {
              reloadFileRules();
            } catch (error) {
              devServer.config.logger.error(error instanceof Error ? error.message : String(error));
              return;
            }
          }
          for (const env of Object.values(devServer.environments)) {
            invalidateRouteModule(env);
          }
        });
      }

      // Later configureServer hooks start the Worker and can load app modules before buildStart.
      // During a restart, the new Worker also gets the old server's requests. If one of them loads
      // an entry with the previous name of a renamed Workflow, the restart fails.
      if (!options.target) {
        await generate();
      }
    },
  };
}
