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
import { join, resolve } from 'pathslash';
import { analyzeApplicationSync } from '../application-analysis.ts';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { resolveVoidAuthMigrationSchema } from '../auth/drizzle.ts';
import { loadVoidAuthRuntime } from '../auth/node.ts';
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

export type TestAppLog = {
  readonly level: string;
  readonly message: string;
};

export type TestApp = {
  /** Base URL for browsers and WebSocket clients. Read it again after reset(). */
  readonly url: URL;
  /** Dispatch through assets, middleware, routes and pages. Relative paths resolve against url. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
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

function analyzeTestApp(root: string): ApplicationAnalysis {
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
  if (!existsSync(getRootConfigPath(root)) || !existsSync(getWorkerConfigPath(root))) {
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

/** Give the test server a private default Worker and an empty env directory. */
async function prepareWorkers(
  app: ApplicationAnalysis,
  projectDir: string,
  vars: NonNullable<TestAppOptions['vars']>,
  d1: string | undefined,
) {
  const { root } = app;
  const worker = JSON.parse(readFileSync(getWorkerConfigPath(root), 'utf8')) as Pick<
    CloudflareConfig['worker'],
    'env'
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
  cpSync(getWorkerDir(root), getWorkerDir(projectDir), { recursive: true });
  copyFileSync(getRootConfigPath(root), getRootConfigPath(projectDir));
  writeFileSync(getWorkerConfigPath(projectDir), JSON.stringify(worker));
  return { workers, hyperdriveOverrides, workerVars };
}

/** Serve the default Worker from the app's most recent `vp build` with fresh local storage. */
export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const root = resolve(options.root ?? process.cwd());
  const app = analyzeTestApp(root);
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
    const { workers, hyperdriveOverrides, workerVars } = await prepareWorkers(
      app,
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
      async fetch(input, init) {
        assertOpen();
        dirty = true;
        // Miniflare uses its own Request class. Pass a Node Request as init to
        // preserve the method, headers, stream and duplex across implementations.
        if (input instanceof Request) {
          const request = init ? new Request(input, init) : input;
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
