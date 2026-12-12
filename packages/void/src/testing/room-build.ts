/**
 * Builds the app's WebSocket routes into a Worker for `createTestEnv({ rooms: true })`, and
 * caches the build under `node_modules/.cache/void/testing` so only the first test file after a
 * change pays for it.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve as resolvePath } from 'pathslash';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { findEnvFileForPaths } from '../codegen/env-types.ts';
import { getDatabaseCasing } from '../config.ts';
import { bindingRuntimePlugin } from '../plugin-binding-runtime.ts';
import { drizzlePlugin } from '../plugin-drizzle.ts';
import { createBareVoidRedirectPlugin } from '../plugin-worker-environment.ts';

export const CONNECTION_HEADER = 'x-void-test-connection';
export const ROUTE_HEADER = 'x-void-test-route';
export const AUTH_HEADER = 'x-void-test-auth';
export const ERROR_HEADER = 'x-void-test-error';
export const SETTLE_TIMEOUT_MS = 5000;

const resolve = (specifier: string) =>
  JSON.stringify(fileURLToPath(import.meta.resolve(specifier)));

/** The generated Worker: the app's room classes, instrumented so tests can wait for them. */
function compileRoomWorker(app: ApplicationAnalysis): string {
  const routes = app.websockets;
  const envFile = findEnvFileForPaths(app.root, app.paths);
  const lines = [
    // Importing env.ts registers the schema. Preparing the env applies defaults and conversions,
    // as a framework Worker does; only a read of a value the test left out fails, so a test
    // needn't supply every production secret.
    ...(envFile
      ? [
          `import ${JSON.stringify(envFile)};`,
          `import { _prepareEnv as prepareEnv } from ${resolve('#self/env')};`,
        ]
      : ['const prepareEnv = async () => {};']),
    "import { WorkerEntrypoint } from 'cloudflare:workers';",
    `import { __getWebSocketRoute, __registerWebSocketRoutes, __separateUser, buildWebSocketInstanceId, createWebSocketDurableObject, forwardWebSocketRequest } from ${resolve('#self/runtime/ws-server')};`,
    `import { getRoom } from ${resolve('void/ws/server')};`,
    ...routes.map(
      (route, index) =>
        `import route${index} from ${JSON.stringify(join(app.paths.routesDir, route.filePath))};`,
    ),
    `
const instances = new Map();
// The test names each connection. The name rides in the attachment, which hibernation keeps.
const tokenOf = (webSocket) => webSocket.deserializeAttachment()?.__voidTestToken;
const reviveDates = (_key, value) =>
  value && typeof value === 'object' && typeof value.$date === 'string' ? new Date(value.$date) : value;
// Stands in for Better Auth: the test names the user and session. The room never sees the
// test's headers, so the user travels beside the request.
const authOf = new WeakMap();
const resolveAuthState = async (request) => {
  const auth = authOf.get(request);
  return auth ? __separateUser(auth.user, auth.state) : null;
};

function instrument(Base, binding) {
  return class extends Base {
    #inFlight = 0;
    #received = new Map();
    #closed = new Map();
    #errors = [];
    constructor(state, env) {
      super(state, env);
      instances.set(state.id.toString(), { binding, id: state.id });
    }
    async fetch(request) {
      const token = request.headers.get(${JSON.stringify(CONNECTION_HEADER)});
      const auth = request.headers.get(${JSON.stringify(AUTH_HEADER)});
      const headers = new Headers(request.headers);
      for (const name of [...headers.keys()]) {
        if (name.startsWith('x-void-test-')) headers.delete(name);
      }
      const forwarded = new Request(request, { headers });
      if (auth) authOf.set(forwarded, JSON.parse(decodeURIComponent(auth), reviveDates));
      const before = new Set(this.state.getWebSockets().map((webSocket) => webSocket.deserializeAttachment()?.id));
      const response = await super.fetch(forwarded);
      for (const webSocket of this.state.getWebSockets()) {
        const attachment = webSocket.deserializeAttachment();
        if (attachment && !before.has(attachment.id)) {
          webSocket.serializeAttachment({ ...attachment, __voidTestToken: token });
        }
      }
      return response;
    }
    async #track(fn) {
      this.#inFlight++;
      try {
        return await fn();
      } catch (error) {
        this.#errors.push(error);
        throw error;
      } finally {
        this.#inFlight--;
      }
    }
    // The count lives on the socket too: hibernation drops this object's fields but keeps the
    // attachment. The field covers sockets the room closed while handling the message.
    webSocketMessage(webSocket, message) {
      const token = tokenOf(webSocket);
      return this.#track(() => super.webSocketMessage(webSocket, message)).finally(() => {
        this.#received.set(token, (this.#received.get(token) ?? 0) + 1);
        try {
          const attachment = webSocket.deserializeAttachment();
          webSocket.serializeAttachment({ ...attachment, __voidTestReceived: (attachment.__voidTestReceived ?? 0) + 1 });
        } catch {}
      });
    }
    #receivedBy(token) {
      const counts = this.state
        .getWebSockets()
        .filter((webSocket) => tokenOf(webSocket) === token)
        .map((webSocket) => webSocket.deserializeAttachment()?.__voidTestReceived ?? 0);
      return Math.max(this.#received.get(token) ?? 0, ...counts);
    }
    webSocketClose(webSocket, code, reason, wasClean) {
      const token = tokenOf(webSocket);
      const attachment = webSocket.deserializeAttachment();
      if (attachment?.__voidTestReset) return;
      // A closed socket leaves getWebSockets(), so keep its count from before hibernating.
      this.#received.set(token, Math.max(this.#received.get(token) ?? 0, attachment?.__voidTestReceived ?? 0));
      return this.#track(() => super.webSocketClose(webSocket, code, reason, wasClean)).finally(() => {
        this.#closed.set(token, { code, reason });
      });
    }
    // Report whether the callbacks the test caused have finished. When they have, send each open
    // test socket a marker, so the test knows every earlier message has reached it. The test polls:
    // workerd holds back WebSocket events while a call to the object is running.
    async __voidTestSettle(expected, marker) {
      const ready =
        this.#inFlight === 0 &&
        Object.entries(expected.received).every(([token, count]) => this.#receivedBy(token) >= count) &&
        expected.closed.every((token) => this.#closed.has(token));
      if (!ready) return { value: null };
      const errors = this.#errors.splice(0);
      if (errors.length > 0) throw errors[0];
      // A socket the room closed waits for the client's answer before onClose runs.
      const open = [];
      const closing = [];
      for (const webSocket of this.state.getWebSockets()) {
        const token = tokenOf(webSocket);
        if (!token || this.#closed.has(token)) continue;
        try {
          webSocket.send(JSON.stringify({ __voidTestSettled: marker }));
          open.push(token);
        } catch {
          closing.push(token);
        }
      }
      return { value: { open, closing, closed: Object.fromEntries(this.#closed) } };
    }
    async __voidTestReset() {
      for (const webSocket of this.state.getWebSockets()) {
        webSocket.serializeAttachment({ ...webSocket.deserializeAttachment(), __voidTestReset: true });
        webSocket.close(1012, 'Test env reset');
      }
      this.#received.clear();
      this.#closed.clear();
      this.#errors = [];
      await this.state.storage.deleteAlarm();
      await this.state.storage.deleteAll();
    }
  };
}
`,
    ...routes.map(
      (route, index) =>
        `export const ${route.className} = instrument(createWebSocketDurableObject(route${index}, ${JSON.stringify(
          {
            pattern: route.pattern,
            params: route.params,
            className: route.className,
            bindingName: route.bindingName,
            mode: route.mode,
            ...(route.name !== undefined && { name: route.name }),
          },
        )}, ${app.authEnabled ? '{}, resolveAuthState' : 'undefined, undefined'}), ${JSON.stringify(route.bindingName)});`,
    ),
    `const routes = [${routes
      .map(
        (route, index) =>
          `{ ...${JSON.stringify({
            pattern: route.pattern,
            params: route.params,
            className: route.className,
            bindingName: route.bindingName,
            mode: route.mode,
          })}, key: route${index}.key }`,
      )
      .join(', ')}];
__registerWebSocketRoutes(routes);

function stubFor(env, path, params) {
  const route = __getWebSocketRoute(path);
  const namespace = env[route.bindingName];
  return namespace.get(namespace.idFromName(buildWebSocketInstanceId(route, params)));
}

export default class extends WorkerEntrypoint {
  async fetch(request) {
    try {
      await prepareEnv(this.env);
      return await forwardWebSocketRequest(request, this.env, __getWebSocketRoute(request.headers.get(${JSON.stringify(ROUTE_HEADER)})));
    } catch (error) {
      // Tell the test the room threw, rather than turned the connection away.
      const message = error instanceof Error ? error.message : String(error);
      return new Response(null, { status: 500, headers: { ${JSON.stringify(ERROR_HEADER)}: encodeURIComponent(message) } });
    }
  }
  async action(path, params, name, args) {
    await prepareEnv(this.env);
    return { value: await getRoom(path, { params, env: this.env }).actions[name](...args) };
  }
  room(path, params) {
    const route = __getWebSocketRoute(path);
    return JSON.stringify([route.bindingName, buildWebSocketInstanceId(route, params)]);
  }
  settle(path, params, expected, marker) {
    return stubFor(this.env, path, params).__voidTestSettle(expected, marker);
  }
  async reset() {
    await Promise.all([...instances.values()].map(({ binding, id }) => this.env[binding].get(id).__voidTestReset()));
  }
}
`,
  ];
  return lines.join('\n');
}

// Bump when the generated Worker or the build options change in ways the key can't see.
const CACHE_VERSION = 2;
const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb'];

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function findLockfile(root: string): string | undefined {
  for (let directory = root; ; directory = dirname(directory)) {
    const lockfile = LOCKFILES.map((name) => join(directory, name)).find((path) =>
      existsSync(path),
    );
    if (lockfile || dirname(directory) === directory) {
      return lockfile;
    }
  }
}

/**
 * App files count by content. Installed packages count by size and modification time, which
 * changes when they are reinstalled or rebuilt, so a hit needn't read them.
 */
function fingerprint(files: Array<string>): string | undefined {
  const parts: Array<string> = [];
  for (const file of files) {
    try {
      parts.push(
        file,
        file.includes('/node_modules/')
          ? `${statSync(file).size}:${statSync(file).mtimeMs}`
          : hash(readFileSync(file)),
      );
    } catch {
      return undefined;
    }
  }
  return hash(parts.join('\n'));
}

/**
 * The `package.json` nearest each file: its `imports` and `exports` decide what the file's
 * imports resolve to, but the build doesn't report reading it. Dependencies are covered by the
 * lockfile.
 */
function packageManifests(files: Array<string>): Array<string> {
  const found = new Map<string, string | undefined>();
  const nearest = (directory: string): string | undefined => {
    if (found.has(directory)) {
      return found.get(directory);
    }
    const candidate = join(directory, 'package.json');
    const parent = dirname(directory);
    const manifest = existsSync(candidate)
      ? candidate
      : parent === directory
        ? undefined
        : nearest(parent);
    found.set(directory, manifest);
    return manifest;
  };
  return files.flatMap((file) => {
    const manifest = file.includes('/node_modules/') ? undefined : nearest(dirname(file));
    return manifest ? [manifest] : [];
  });
}

/** Write through a temporary file, so a test file running in parallel never reads half of it. */
function writeAtomically(path: string, contents: string): void {
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}`;
  writeFileSync(temporary, contents);
  renameSync(temporary, path);
}

/**
 * Remove older builds, so edits don't pile up Workers in the cache. Recently used ones stay: a
 * test file running in parallel may still be starting Miniflare from one.
 */
function prune(directory: string, keep: string): void {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    // A build in progress gets longer, in case the machine is busy.
    const age = name.startsWith('tmp-') ? 600_000 : 60_000;
    try {
      if (name !== keep && name !== 'manifest.json' && statSync(path).mtimeMs < Date.now() - age) {
        rmSync(path, { recursive: true, force: true });
      }
    } catch {
      // Another process removed it first.
    }
  }
}

/** JSON for the key: aliases can hold regular expressions and functions. */
const settingsJson = (value: unknown) =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry instanceof RegExp || typeof entry === 'function' ? String(entry) : entry,
  );

export type RoomWorker = { scriptPath: string; modulesRoot: string };

/**
 * Build the app's WebSocket routes into a Worker with the app's Vite `resolve` and `define`
 * settings and Void's server plugins. Other plugins, including framework plugins, are left out:
 * rooms are server modules, and a framework plugin would set up a client build.
 *
 * The build is cached. The key covers the generated entry, Void's version, the lockfile, the
 * resolved Vite settings (so a `define` that reads `process.env` counts) and the env values Vite
 * exposes. Each entry lists the files the build read, including `?raw` imports and the
 * `package.json` files that resolve their imports, and a change to any of them builds again.
 */
export async function buildRoomWorker(app: ApplicationAnalysis): Promise<RoomWorker> {
  const code = compileRoomWorker(app);
  // Loading the config is part of every lookup: its settings can depend on the environment.
  const { build, loadConfigFromFile, loadEnv } = await import('vite');
  const loaded = await loadConfigFromFile(
    { command: 'build', mode: 'test' },
    undefined,
    app.root,
    'silent',
  );
  const config = loaded?.config ?? {};
  const settings = {
    mode: 'test',
    resolve: config.resolve,
    define: config.define,
    envDir: config.envDir,
    envPrefix: config.envPrefix,
  };
  // The values the build exposes, as Vite loads them: env files expanded against the shell, with
  // prefixed shell variables on top. Keying on files alone misses a `${VAR}` reference.
  const env = Object.entries(
    loadEnv(
      'test',
      config.envDir === false
        ? false
        : typeof config.envDir === 'string'
          ? resolvePath(app.root, config.envDir)
          : app.root,
      config.envPrefix,
    ),
  ).sort(([a], [b]) => a.localeCompare(b));
  // `import.meta.env.PROD`, as Vite decides it: a build is for production unless NODE_ENV says
  // otherwise or an env file, read just above, asks for development.
  const production =
    (process.env.NODE_ENV ||
      (process.env.VITE_USER_NODE_ENV === 'development' ? 'development' : 'production')) ===
    'production';
  const lockfile = findLockfile(app.root);
  const version = (
    JSON.parse(
      readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'),
    ) as {
      version: string;
    }
  ).version;
  const plugins = {
    bindingNames: app.bindingNames,
    dialect: app.dialect,
    authEnabled: app.authEnabled,
    casing: getDatabaseCasing(app.config),
  };
  const key = hash(
    JSON.stringify([
      CACHE_VERSION,
      version,
      code,
      plugins,
      settingsJson(settings),
      env,
      production,
      lockfile && hash(readFileSync(lockfile)),
    ]),
  ).slice(0, 16);
  const cacheRoot = join(app.root, 'node_modules', '.cache', 'void', 'testing');
  const cacheDir = join(cacheRoot, key);
  const manifestPath = join(cacheDir, 'manifest.json');
  const cached = (files: Array<string>) => {
    const id = fingerprint(files);
    const modulesRoot = id && join(cacheDir, id);
    if (!modulesRoot || !existsSync(join(modulesRoot, 'worker.mjs'))) {
      return undefined;
    }
    const now = new Date();
    utimesSync(modulesRoot, now, now);
    return { scriptPath: join(modulesRoot, 'worker.mjs'), modulesRoot };
  };
  if (existsSync(manifestPath)) {
    const hit = cached(JSON.parse(readFileSync(manifestPath, 'utf8')) as Array<string>);
    if (hit) {
      return hit;
    }
  }

  const staging = join(cacheDir, `tmp-${process.pid}-${crypto.randomUUID()}`);
  mkdirSync(staging, { recursive: true });
  try {
    const entry = join(staging, 'entry.mjs');
    writeFileSync(entry, code);
    const output = await build({
      root: app.root,
      configFile: false,
      logLevel: 'silent',
      ...settings,
      plugins: [
        createBareVoidRedirectPlugin(),
        bindingRuntimePlugin(plugins.bindingNames),
        drizzlePlugin(app.root, false, plugins.dialect, {
          d1BindingName: plugins.bindingNames?.d1,
          forceVirtualDb: plugins.authEnabled || plugins.bindingNames?.d1 !== undefined,
          casing: plugins.casing,
        }),
      ],
      ssr: {
        noExternal: true,
        target: 'webworker',
        resolve: { conditions: ['workerd', 'worker', 'module', 'import'] },
      },
      build: {
        outDir: join(staging, 'worker'),
        ssr: entry,
        target: 'esnext',
        minify: false,
        rollupOptions: {
          external: [/^cloudflare:/, /^node:/],
          output: { entryFileNames: 'worker.mjs', codeSplitting: false },
        },
      },
    });
    // The build reports the entry by its real path when node_modules is a symlink.
    const generated = new Set([entry, realpathSync(entry)]);
    const read = [
      ...new Set([
        ...(loaded ? [loaded.path, ...loaded.dependencies] : []),
        ...(Array.isArray(output) ? output : [output]).flatMap((result) =>
          'output' in result
            ? result.output.flatMap((chunk) => (chunk.type === 'chunk' ? chunk.moduleIds : []))
            : [],
        ),
      ]),
    ].flatMap((id) => {
      // `?raw` and `?url` imports read the file without the query.
      const file = id.replaceAll('\\', '/').replace(/\?.*$/, '');
      // Virtual modules have ids that aren't paths.
      const absolute = file.startsWith('/') || /^[A-Za-z]:\//.test(file);
      return absolute && !generated.has(file) && existsSync(file) ? [file] : [];
    });
    const files = [...new Set([...read, ...packageManifests(read)])].sort();
    const id = fingerprint(files);
    if (!id) {
      throw new Error('testing: A file the room build read disappeared during the build.');
    }
    const modulesRoot = join(cacheDir, id);
    try {
      renameSync(join(staging, 'worker'), modulesRoot);
    } catch (error) {
      // Another test file built the same Worker first.
      if (!existsSync(join(modulesRoot, 'worker.mjs'))) {
        throw error;
      }
    }
    writeAtomically(manifestPath, JSON.stringify(files));
    prune(cacheDir, id);
    prune(cacheRoot, key);
    return { scriptPath: join(modulesRoot, 'worker.mjs'), modulesRoot };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
