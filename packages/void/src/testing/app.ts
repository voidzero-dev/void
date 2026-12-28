import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  getRootConfigPath,
  getWorkerConfigPath,
  getWorkerDir,
} from '@cloudflare/build-output-utils';
import type { TestServerOptions } from '@cloudflare/test-server';
import type { CloudflareConfig } from '@cloudflare/vite-plugin';
import { setAppCallPersonHeaders } from '@void/edge/app-call';
import { join, resolve } from 'pathslash';
import type { CallerName } from '../app-names.ts';
import { analyzeApplicationSync } from '../application-analysis.ts';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { resolveVoidAuthMigrationSchema } from '../auth/drizzle.ts';
import { loadVoidAuthRuntime } from '../auth/node.ts';
import { readBuildOutputDirs } from '../cli/build-output-dir.ts';
import { detectPreset, hasBackendFiles, isStaticAppType } from '../cli/preset.ts';
import { isNodeTarget, readConfig } from '../config.ts';
import { bindLocalAiSearch, localAiSearchEntry, localAiSearchWorker } from '../local-ai-search.ts';
import { addLocalQueueProducers } from '../plugin-cloudflare-config.ts';
import { DEFAULT_WORKER_COMPAT_DATE } from '../shared/browser-compat.ts';
import { migrate } from './d1.ts';

export type TestAppOptions = {
  /** Project root. Defaults to `process.cwd()`. */
  root?: string | undefined;
  /** Plain values to add to the Worker or replace declared vars and secrets. */
  vars?: Record<string, string | number | boolean> | undefined;
};

/** A call from another app, as `run(fn, { caller })` and `createTestApp().fetch()` send it. */
export type TestAppCaller = {
  /** The calling app's name in `callers`, which `getCaller()` returns. */
  app: CallerName;
  /** The person the call is for, which `getAccessIdentity()` returns. Omit for a call as the app alone. */
  person?: { email: string; name?: string | undefined; sub?: string | undefined } | undefined;
};

export type TestAppFetchInit = RequestInit & {
  /**
   * Send the request as a call from another app. It reaches the built Worker's `VoidAppCall`
   * entrypoint, which checks the caller against `callers` and the route's `allowApps`.
   */
  caller?: TestAppCaller | undefined;
};

export type TestAppLog = {
  readonly level: string;
  readonly message: string;
};

export type TestApp = {
  /** Base URL for browsers and WebSocket clients. Read it again after reset(). */
  readonly url: URL;
  /** Dispatch through assets, middleware, routes and pages. Relative paths resolve against url. */
  fetch(input: string | URL | Request, init?: TestAppFetchInit): Promise<Response>;
  /** Worker bindings. Read them again after reset(). */
  readonly env: Record<string, unknown>;
  /** Runtime logs and uncaught Worker errors since startup or the last reset. */
  readonly logs: ReadonlyArray<TestAppLog>;
  /** Recreate storage and reapply migrations. Does nothing until fetch, url or env is used. */
  reset(): Promise<void>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};

function unsupported(type: string): Error {
  return new Error(
    `testing: createTestApp() does not yet support ${type} apps. Use createTestEnv() to test bindings.`,
  );
}

function analyzeTestApp(root: string, viteRoot: string): ApplicationAnalysis {
  const config = readConfig(root);
  if (config.target && isNodeTarget(config.target)) {
    throw unsupported(config.target);
  }
  const app = analyzeApplicationSync(root, { config, environment: 'prod' });
  const { framework } = app;
  const appType = config.inference?.appType;
  // Class B and C frameworks build their own Worker output instead of Build Output.
  if (framework && framework.class !== 'a') {
    throw unsupported(framework.name);
  }
  if (isStaticAppType(appType)) {
    throw unsupported('static');
  }
  if (!existsSync(getRootConfigPath(viteRoot)) || !existsSync(getWorkerConfigPath(viteRoot))) {
    // Pages can prerender into a Worker. An SSG dependency may only build the docs.
    if (!framework && !appType && !hasBackendFiles(root) && detectPreset(root)) {
      throw unsupported('static');
    }
    throw new Error(
      `testing: No built Worker found in "${root}". Run "vp build" before running tests with createTestApp().`,
    );
  }
  return app;
}

// The test server starts a remote proxy at listen() and reset(), even for unused bindings.
// Match its BINDING_LOCAL_SUPPORT using the Build Output spellings of the binding types.
const alwaysRemote = new Set([
  'ai',
  'ai-search',
  'media',
  'vpc-service',
  'vpc-network',
  'agent-memory',
  'analytics-sql',
  'k2',
]);
const remoteWithoutSimulator = new Set([
  'vectorize',
  'mtls-certificate',
  'oidc-token',
  'federated-credential',
  'dispatch-namespace',
  'realtime-kit',
  'otlp',
]);
const stubName = '__void_test_stub';
const stubWorker = {
  name: stubName,
  compatibilityDate: DEFAULT_WORKER_COMPAT_DATE,
  manifest: {
    mainModule: 'index.js',
    modules: {
      'index.js': {
        type: 'esm',
        contents: `import { WorkerEntrypoint } from 'cloudflare:workers';
          export default class extends WorkerEntrypoint {
            fetch() { throw new Error('testing: Remote binding is stubbed in createTestApp().'); }
            run() { return this.fetch(); }
            models() { return this.fetch(); }
            toMarkdown() { return this.fetch(); }
            gateway() { return this.fetch(); }
            search() { return this.fetch(); }
            query() { return this.fetch(); }
            get() { return this.fetch(); }
            ingest() { return this.fetch(); }
          }`,
      },
    },
  },
} as const;

const callerName = '__void_test_caller';
/** Which of the caller Worker's bindings a request goes through. Only the test server sees it. */
const CALLER_BINDING_HEADER = 'x-test-app-caller';
/** A caller this app's `callers` doesn't list, for testing a refusal. */
const UNLISTED_CALLER = '__void_test_unlisted';

/**
 * A Worker that stands in for the other apps in `callers`: one service binding per caller to the
 * app's `VoidAppCall` entrypoint, with that caller's project in its props, as a native deploy of
 * that app would have.
 */
function callerWorker(appWorker: string, callers: Record<string, string | undefined>) {
  const env: Record<
    string,
    { type: 'worker'; worker: string; exportName: string; props: Record<string, string> }
  > = {};
  for (const [app, project] of [...Object.entries(callers), [UNLISTED_CALLER, UNLISTED_CALLER]]) {
    if (project !== undefined) {
      env[app] = {
        type: 'worker',
        worker: appWorker,
        exportName: 'VoidAppCall',
        props: { caller: project },
      };
    }
  }
  return {
    name: callerName,
    compatibilityDate: DEFAULT_WORKER_COMPAT_DATE,
    env,
    manifest: {
      mainModule: 'index.js',
      modules: {
        'index.js': {
          type: 'esm',
          contents: `export default {
            fetch(request, env) {
              const binding = env[request.headers.get(${JSON.stringify(CALLER_BINDING_HEADER)})];
              const headers = new Headers(request.headers);
              headers.delete(${JSON.stringify(CALLER_BINDING_HEADER)});
              return binding.fetch(new Request(request, { headers }));
            }
          }`,
        },
      },
    },
  } as const;
}

/** Give the test server a private default Worker and an empty env directory. */
async function prepareWorkers(
  app: ApplicationAnalysis,
  viteRoot: string,
  projectDir: string,
  vars: NonNullable<TestAppOptions['vars']>,
  d1: string | undefined,
) {
  const { root } = app;
  const worker = JSON.parse(readFileSync(getWorkerConfigPath(viteRoot), 'utf8')) as Pick<
    CloudflareConfig['worker'],
    'env' | 'name'
  >;
  // The sources can need a database that the last build didn't include.
  if (d1 && worker.env?.[d1]?.type !== 'd1') {
    throw new Error(
      `testing: The built Worker has no D1 binding "${d1}". Run "vp build" again before running tests with createTestApp().`,
    );
  }
  if (app.framework?.class === 'a' && app.queues.length) {
    // Match preview's reserved names without registering the app's schema in the test process.
    const { resolveEnvSchemaFactsViaSubprocess } = await import('../cli/env-schema-probe.ts');
    // Keep Windows and Node loader settings without passing shell credentials to env.ts.
    const schema = await resolveEnvSchemaFactsViaSubprocess(
      { root },
      {
        SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
        NODE_OPTIONS: process.env.NODE_OPTIONS,
        NODE_ENV: 'production',
      },
    );
    if (schema.kind === 'schema-error') {
      throw new Error('testing: Cannot read the env schema to infer local queue producers.');
    }
    addLocalQueueProducers(worker, () => ({
      queues: app.queues,
      reserved: schema.facts.serverKeys,
    }));
  }
  const env = (worker.env ??= {});
  // Check collisions before dropping unconfigured resources from the test copy.
  for (const [name, value] of Object.entries(vars)) {
    const binding = env[name];
    if (
      binding &&
      binding.type !== 'text' &&
      binding.type !== 'json' &&
      binding.type !== 'secret'
    ) {
      throw new Error(
        `testing: vars cannot replace resource binding "${name}" in createTestApp().`,
      );
    }
    env[name] = typeof value === 'string' ? { type: 'text', value } : { type: 'json', value };
  }
  const workers: TestServerOptions['workers'] = [{ projectDir }];
  const hyperdriveOverrides: Array<string> = [];
  // Tests never reach Cloudflare, so `remote: true` gets the local index too.
  for (const binding of Object.values(env)) {
    if (binding.type === 'ai-search-namespace') {
      delete binding.dev;
    }
  }
  const usesLocalAiSearch = bindLocalAiSearch(env);
  let stubbed = false;
  for (const [name, binding] of Object.entries(env)) {
    // Miniflare resolves omitted secrets and Hyperdrive connections from the shell.
    if (
      binding.type === 'secret' ||
      (binding.type === 'hyperdrive' && !binding.dev?.connectionString)
    ) {
      delete env[name];
      continue;
    }
    if (binding.type === 'hyperdrive') {
      hyperdriveOverrides.push(`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${name}`);
    }
    const dev =
      'dev' in binding && binding.dev && 'remote' in binding.dev ? binding.dev : undefined;
    if (
      alwaysRemote.has(binding.type) ||
      (dev?.remote && remoteWithoutSimulator.has(binding.type))
    ) {
      env[name] = { type: 'worker', worker: stubName };
      stubbed = true;
    } else if (dev?.remote) {
      delete dev.remote;
    }
  }
  if (stubbed) {
    workers.push({ miniflareConfig: stubWorker });
  }
  const callers = readConfig(root).callers ?? {};
  if (Object.keys(callers).length > 0 && worker.name) {
    workers.push({ miniflareConfig: callerWorker(worker.name, callers) });
  }
  if (usesLocalAiSearch) {
    workers.push({
      miniflareConfig: {
        ...localAiSearchWorker,
        manifest: {
          mainModule: 'index.js',
          modules: {
            'index.js': { type: 'esm', contents: readFileSync(localAiSearchEntry(), 'utf8') },
          },
        },
      },
    });
  }
  // Declared vars and the explicit ones that replace them, as the Worker reads them.
  const workerVars = Object.fromEntries(
    Object.entries(env).flatMap(([name, binding]) =>
      binding.type === 'text' || binding.type === 'json' ? [[name, binding.value] as const] : [],
    ),
  );

  // readBuildOutput rejects symlinks anywhere under the version directory.
  cpSync(getWorkerDir(viteRoot), getWorkerDir(projectDir), { recursive: true });
  copyFileSync(getRootConfigPath(viteRoot), getRootConfigPath(projectDir));
  writeFileSync(getWorkerConfigPath(projectDir), JSON.stringify(worker));
  return { workers, hyperdriveOverrides, workerVars, callers };
}

/** Serve the default Worker from the app's most recent `vp build` with fresh local storage. */
export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const root = resolve(options.root ?? process.cwd());
  const { viteRoot } = readBuildOutputDirs(root);
  const app = analyzeTestApp(root, viteRoot);
  const vars = { ...options.vars };
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`testing: vars.${key} must be a finite number in createTestApp().`);
    }
  }
  if (app.authEnabled) {
    vars.BETTER_AUTH_SECRET ??= 'void-test-better-auth-secret-0123456789abcdef';
  }
  const d1 =
    app.dialect === 'sqlite' && app.needsDatabase ? (app.bindingNames?.d1 ?? 'DB') : undefined;

  const { createTestServer } = await import('@cloudflare/test-server');
  const server = createTestServer();
  // oxlint-disable-next-line quality/no-chained-type-assertions -- Miniflare implements the Fetch API without the Workers-specific Response.cf type.
  const dispatch = server.fetch as unknown as TestApp['fetch'];
  const projectDir = mkdtempSync(join(tmpdir(), 'void-test-app-'));
  const cleanup = () => {
    process.removeListener('exit', cleanup);
    rmSync(projectDir, { recursive: true, force: true });
  };
  process.once('exit', cleanup);
  let disposed = false;
  const assertOpen = () => {
    if (disposed) {
      throw new Error('testing: This test app has been disposed.');
    }
  };
  const dispose = async () => {
    if (!disposed) {
      disposed = true;
      try {
        await server.close();
      } finally {
        cleanup();
      }
    }
  };
  try {
    const { workers, hyperdriveOverrides, workerVars, callers } = await prepareWorkers(
      app,
      viteRoot,
      projectDir,
      vars,
      d1,
    );
    // Resolve the auth tables from the vars the Worker's auth config reads, not local env files.
    const authSchema =
      d1 && app.authEnabled
        ? resolveVoidAuthMigrationSchema(
            await loadVoidAuthRuntime(root, 'sqlite', app.authConfigPath),
            workerVars,
          )
        : undefined;
    await server.update({ workers });
    const listen = async (reset = false) => {
      // Even an explicit dev.connectionString loses to the shell on each startup.
      for (const key of hyperdriveOverrides) {
        if (process.env[key]) {
          throw new Error(
            `testing: Unset ${key} before using createTestApp() to avoid overriding the configured Hyperdrive connection.`,
          );
        }
      }
      if (reset) {
        await server.reset();
      }
      const { url } = await server.listen();
      const env = await server.getWorker().getEnv<Record<string, unknown>>();
      if (d1) {
        await migrate(env[d1] as D1Database, app.migrations, authSchema);
      }
      return { url, env };
    };
    let session = await listen();
    let dirty = false;
    const fetchAsCaller = async (caller: TestAppCaller, request: Request): Promise<Response> => {
      const project = callers[caller.app];
      if (project === undefined && Object.keys(callers).length === 0) {
        throw new Error(
          `testing: fetch() with caller needs callers in void.config.ts, and a build after adding them. This app takes no app calls.`,
        );
      }
      const headers = new Headers(request.headers);
      headers.set(CALLER_BINDING_HEADER, project === undefined ? UNLISTED_CALLER : caller.app);
      if (caller.person) {
        setAppCallPersonHeaders(headers, {
          email: caller.person.email,
          name: caller.person.name ?? null,
          sub: caller.person.sub ?? null,
        });
      }
      // oxlint-disable-next-line quality/no-chained-type-assertions -- Miniflare implements the Fetch API without the Workers-specific Response.cf type.
      const callerFetch = server.getWorker(callerName).fetch as unknown as TestApp['fetch'];
      return await callerFetch(request.url, new Request(request, { headers }));
    };
    return {
      get url() {
        assertOpen();
        dirty = true;
        return session.url;
      },
      get env() {
        assertOpen();
        dirty = true;
        return session.env;
      },
      get logs() {
        assertOpen();
        return server.getLogs().map(({ level, message }) => ({ level, message }));
      },
      async fetch(input, fetchInit) {
        assertOpen();
        dirty = true;
        const { caller, ...init } = fetchInit ?? {};
        if (caller) {
          return await fetchAsCaller(
            caller,
            new Request(
              new URL(input instanceof Request ? input.url : input, session.url),
              input instanceof Request ? new Request(input, init) : init,
            ),
          );
        }
        // Miniflare uses its own Request class. Pass a Node Request as init to
        // preserve the method, headers, stream and duplex across implementations.
        if (input instanceof Request) {
          const request = fetchInit ? new Request(input, init) : input;
          return dispatch(request.url, request);
        }
        return dispatch(input, init);
      },
      async reset() {
        assertOpen();
        if (dirty) {
          session = await listen(true);
          dirty = false;
        }
      },
      dispose,
      [Symbol.asyncDispose]: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
