import { join } from 'pathslash';
import { needsApplicationDatabase } from './application-features.ts';
import { findVoidAuthConfig } from './auth/config.ts';
import { findEnvFileForPaths } from './codegen/env-types.ts';
import { getDatabaseDialect, resolveBindingNames } from './config.ts';
import type { VoidConfig } from './config.ts';
import { scanJobsSync } from './crons/scan.ts';
import { scanDurableObjectModules } from './durable/scan.ts';
import type { InferredBindings } from './inference/walk.ts';
import { collectMigrations } from './migrations/collect.ts';
import { scanPages } from './pages/scan.ts';
import { detectFramework, FRAMEWORK_SCAN_DIRS, inferProjectBindings } from './plugin-inference.ts';
import { resolveProjectPaths } from './project-paths.ts';
import { scanQueuesSync } from './queues/scan.ts';
import { scanDirectoryMiddleware } from './router/directory-middleware.ts';
import type { DirectoryMiddlewareScan } from './router/directory-middleware.ts';
import { scanEmailHandlersSync } from './router/email.ts';
import { isRouteEnabledForEnvironment } from './router/parse-filename.ts';
import type { RouteEnvironment } from './router/parse-filename.ts';
import { scanMiddlewareSync, scanRoutePatternsSync } from './router/scan.ts';
import { scanWebSocketRoutesSync } from './router/websocket.ts';
import { isSandboxEnabled } from './sandbox/config.ts';
import { scanWorkflowModules } from './workflows/scan.ts';

type ApplicationReasons = {
  database: Array<string>;
  kv: Array<string>;
  r2: Array<string>;
};

export type ApplicationAnalysis = {
  root: string;
  config: VoidConfig;
  environment?: RouteEnvironment;
  paths: ReturnType<typeof resolveProjectPaths>;
  framework: ReturnType<typeof detectFramework>;
  bindings: InferredBindings;
  authConfigPath: string | null;
  authEnabled: boolean;
  dialect: ReturnType<typeof getDatabaseDialect>;
  bindingNames: ReturnType<typeof resolveBindingNames>;
  needsDatabase: boolean;
  migrations: ReturnType<typeof collectMigrations>;
  jobs: ReturnType<typeof scanJobsSync>;
  queues: ReturnType<typeof scanQueuesSync>;
  websockets: ReturnType<typeof scanWebSocketRoutesSync>;
  allWebsockets: ReturnType<typeof scanWebSocketRoutesSync>;
  durableObjects: ReturnType<typeof scanDurableObjectModules>;
  workflows: ReturnType<typeof scanWorkflowModules>;
  email: ReturnType<typeof scanEmailHandlersSync>;
  routes: ReturnType<typeof scanRoutePatternsSync>;
  middleware: ReturnType<typeof scanMiddlewareSync>;
  directoryMiddleware?: DirectoryMiddlewareScan;
  reasons: ApplicationReasons;
};

/** Source files the native Worker reaches through generated or virtual modules. */
export async function getNativeWorkerSourceFiles(
  analysis: ApplicationAnalysis,
): Promise<Array<string>> {
  const { paths } = analysis;
  const envFile = findEnvFileForPaths(analysis.root, paths);
  const { pages, boundaries = [] } = await scanPages(analysis.root, {
    paths,
    trailingSlash: analysis.config.routing?.trailingSlash,
    output: analysis.config.output,
    environment: 'dev',
  });
  const emailFiles = analysis.email.addresses.map(({ filePath }) => filePath);
  if (analysis.email.defaultHandler !== undefined) {
    emailFiles.push(analysis.email.defaultHandler);
  }
  const routes = [...analysis.routes, ...analysis.websockets].filter((route) =>
    isRouteEnabledForEnvironment(route, 'dev'),
  );
  const guards = analysis.framework ? undefined : scanDirectoryMiddleware(paths, routes);
  return [
    ...routes.map((route) => join(paths.routesDir, route.filePath)),
    ...Array.from(new Set(Object.values(guards?.chains ?? {}).flat()), (file) =>
      join(paths.routesDir, file),
    ),
    ...pages.flatMap(({ serverPath }) =>
      serverPath === null ? [] : [join(paths.pagesDir, serverPath)],
    ),
    ...boundaries.flatMap(({ serverPath }) =>
      serverPath === undefined ? [] : [join(paths.pagesDir, serverPath)],
    ),
    ...(analysis.authConfigPath === null ? [] : [analysis.authConfigPath]),
    ...analysis.middleware.map(({ filePath }) => join(paths.middlewareDir, filePath)),
    ...analysis.jobs.map(({ filePath }) => join(paths.cronsDir, filePath)),
    ...analysis.queues.map(({ filePath }) => join(paths.queuesDir, filePath)),
    ...emailFiles.map((filePath) => join(paths.emailDir, filePath)),
    ...analysis.durableObjects.map(({ filePath }) => filePath),
    ...analysis.workflows.map(({ filePath }) => filePath),
    ...(envFile !== null ? [envFile] : []),
  ];
}

/** Infer bindings from app sources without validating route handlers or collecting migrations. */
export function analyzeApplicationBindings(
  root: string,
  options: { config: VoidConfig; environment?: RouteEnvironment; hasWorkflows?: boolean },
  inventory?: Pick<ApplicationAnalysis, 'paths' | 'framework' | 'directoryMiddleware'>,
): Pick<
  ApplicationAnalysis,
  'paths' | 'framework' | 'bindings' | 'authConfigPath' | 'authEnabled'
> {
  const { config, environment } = options;
  const { paths, framework } = inventory ?? {
    paths: resolveProjectPaths(root, config),
    framework: detectFramework(root),
  };
  const scanDirs = config.inference?.scanDirs ?? (framework ? FRAMEWORK_SCAN_DIRS : undefined);
  const inferred = inferProjectBindings(
    root,
    {
      paths,
      environment,
      filterPages: !framework,
      activeDirectoryGuards:
        inventory && !framework
          ? new Set(Object.values(inventory.directoryMiddleware?.chains ?? {}).flat())
          : undefined,
      bindings: config.inference?.bindings,
      hasWorkflows: options.hasWorkflows,
    },
    scanDirs,
  );
  const authConfigPath = findVoidAuthConfig(root, paths);
  const authEnabled = inferred.needsAuth || authConfigPath !== null || config.auth !== undefined;
  const bindings = {
    ...inferred,
    needsAuth: authEnabled,
    needsSandbox: inferred.needsSandbox || isSandboxEnabled(config),
  };
  return { paths, framework, bindings, authConfigPath, authEnabled };
}

/**
 * Discover application source features once for a consumer's environment.
 * Resource ids, generated provider configuration and migration history remain
 * the responsibility of the target consuming this analysis.
 */
export function analyzeApplicationSync(
  root: string,
  options: { config: VoidConfig; environment?: RouteEnvironment },
): ApplicationAnalysis {
  const { config, environment } = options;
  const workflows = scanWorkflowModules(root);
  const paths = resolveProjectPaths(root, config);
  const framework = detectFramework(root);
  const dialect = getDatabaseDialect(config);
  const migrations = collectMigrations(paths.migrationsDir);
  const jobs = scanJobsSync(paths.cronsDir);
  const queues = scanQueuesSync(paths.queuesDir);
  const allWebsockets = scanWebSocketRoutesSync(root, paths);
  const websockets = allWebsockets.filter((route) =>
    isRouteEnabledForEnvironment(route, environment),
  );
  const routes = scanRoutePatternsSync(root, paths, environment);
  const directoryMiddleware = framework
    ? undefined
    : scanDirectoryMiddleware(paths, [...routes, ...websockets]);
  const { bindings, authConfigPath, authEnabled } = analyzeApplicationBindings(
    root,
    { ...options, hasWorkflows: workflows.length > 0 },
    { paths, framework, directoryMiddleware },
  );
  // Typed durable modules currently use the root convention on every target.
  const durableObjects = scanDurableObjectModules(root);
  const email = scanEmailHandlersSync(paths.sourceRoot);
  const overrides = config.inference?.bindings;
  const bindingReason = (
    key: 'db' | 'kv' | 'storage',
    label: string,
    inferredReason: string,
  ): string => (overrides?.[key] ? `inference.bindings.${key} enables ${label}` : inferredReason);
  const reasons: ApplicationReasons = {
    database: [],
    kv: bindings.needsKV ? [bindingReason('kv', 'KV', 'app uses env.KV')] : [],
    r2: bindings.needsR2 ? [bindingReason('storage', 'R2', 'app uses env.STORAGE (R2)')] : [],
  };
  const databaseName = dialect === 'sqlite' ? 'a D1 database' : 'a Hyperdrive database';
  if (bindings.needsD1) {
    reasons.database.push(
      bindingReason(
        'db',
        databaseName,
        dialect === 'sqlite' ? 'app uses env.DB (D1)' : 'app uses a database',
      ),
    );
  }
  if (authEnabled) {
    reasons.database.push(`auth requires ${databaseName}`);
  }
  if (migrations.length > 0) {
    reasons.database.push(`checked-in migrations need ${databaseName}`);
  }
  return {
    root,
    config,
    environment,
    paths,
    framework,
    bindings,
    authConfigPath,
    authEnabled,
    dialect,
    bindingNames: resolveBindingNames(config.inference?.bindings),
    needsDatabase: needsApplicationDatabase(bindings, migrations.length),
    migrations,
    jobs,
    queues,
    websockets,
    allWebsockets,
    durableObjects,
    workflows,
    email,
    routes,
    middleware: scanMiddlewareSync(root, paths),
    directoryMiddleware,
    reasons,
  };
}
