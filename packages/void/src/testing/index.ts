/**
 * void/testing: run app code against local bindings or serve the built Worker in Vitest.
 *
 * Node-only. Bindings come from Miniflare outside the Worker, and `run()` enters the
 * same request and auth scope as a Void route, room or queue handler. With `rooms`,
 * the app's rooms run as Durable Objects in the same Miniflare. The public types stay
 * free of Miniflare so another runtime could implement them.
 */
import { appCallBindingName, isRecord } from '@void/deploy-core';
import type { DeliveredAppCall } from '@void/edge/app-call';
import type { Miniflare } from 'miniflare';
import type { WebSocketRouteMap } from 'void/routes';
import type { AppName } from '../app-names.ts';
import { analyzeApplicationSync } from '../application-analysis.ts';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { resolveLocalVoidAuthMigration } from '../auth/node.ts';
import { readRootWranglerConfig } from '../cli/wrangler.ts';
import { readConfig } from '../config.ts';
import { recordAppCallScope } from '../runtime/app-call/state.ts';
import type { AuthState, AuthUser } from '../runtime/auth/index.ts';
import { withAuthState } from '../runtime/auth/state.ts';
import type { MigrationEntry } from '../runtime/db/migrations/d1-handler.ts';
import { withRuntimeRequest } from '../runtime/env/runtime.ts';
import type { ActionHandle } from '../runtime/ws/action-handle.ts';
import { DEFAULT_WORKER_COMPAT_DATE } from '../shared/browser-compat.ts';
import { publicRoutePattern } from '../shared/route-segment.ts';
import { clearRows, emptyD1, migrate, readBaseline } from './d1.ts';
import type { D1Baseline } from './d1.ts';
import { buildRoomWorker } from './room-build.ts';
import { createRoomDriver, testEnvMiniflare } from './rooms.ts';
import type { TestConnectOptions } from './rooms.ts';

export { createTestApp } from './app.ts';
export type {
  TestApp,
  TestAppCaller,
  TestAppFetchInit,
  TestAppLog,
  TestAppOptions,
} from './app.ts';
import type { TestAppCaller } from './app.ts';
export type { TestConnectOptions } from './rooms.ts';
export { testLiveApp } from './live-app.ts';
export type { TestLiveApp } from './live-app.ts';

export type TestEnvOptions = {
  /** Project root. Defaults to `process.cwd()`. */
  root?: string | undefined;
  /**
   * Plain values or bindings to add to the env. Void doesn't create or migrate a detected binding
   * of the same name, and starts Miniflare only if the app has other D1, KV or R2 bindings.
   */
  vars?: Record<string, unknown> | undefined;
  /**
   * Build the app's rooms so `room()` can connect to them. Off by default because the first
   * test file after a change to the rooms waits for the build. The build is cached.
   */
  rooms?: boolean | undefined;
  /**
   * Stand-ins for the apps this app calls, by their name in `apps`: `callApp(name, ...)` inside
   * `run()` gets the handler's response, as it would the other app's.
   */
  apps?: Partial<Record<AppName, TestAppHandler>> | undefined;
};

/** A stand-in app for `callApp()`. A response with `Void-App-Error` makes it throw `AppCallError`. */
export type TestAppHandler = (request: Request) => Response | Promise<Response>;

/** WebSocket route patterns from `.void/routes.d.ts`, or any string before types are generated. */
export type TestRoomPath = [keyof WebSocketRouteMap] extends [never]
  ? string
  : keyof WebSocketRouteMap & string;

type UntypedRoute = {
  params: Record<string, string>;
  client: unknown;
  server: unknown;
  // oxlint-disable-next-line quality/no-unknown-returns -- Without generated types, an action returns whatever the room returns.
  actions: Record<string, (context: never, ...args: Array<never>) => unknown>;
};
type RouteOf<P> = P extends keyof WebSocketRouteMap ? WebSocketRouteMap[P] : UntypedRoute;

type ParamsOf<P> = RouteOf<P> extends { params: infer T } ? T : Record<never, never>;
// A typed route with parameters needs them, as `getRoom()` does.
type NeedsParams<P> = P extends keyof WebSocketRouteMap
  ? [keyof ParamsOf<P>] extends [never]
    ? false
    : true
  : false;

export type TestRoomOptions<P extends TestRoomPath> =
  NeedsParams<P> extends true
    ? {
        /** Route parameters. They pick the room instance, as in `getRoom()`. */
        params: ParamsOf<P>;
      }
    : { params?: (P extends keyof WebSocketRouteMap ? never : Record<string, string>) | undefined };

export type TestConnection<P extends TestRoomPath> = {
  /** Events the room sent to this connection, including broadcasts, in order. */
  readonly received: Array<RouteOf<P>['server']>;
  /** The response when `onBeforeConnect` turned the connection away. */
  readonly response: Response | null;
  /** The close code and reason once either side closed the connection. */
  readonly closed: { code: number; reason: string } | null;
  /** Send an event and wait until the room has handled it and its replies have arrived. */
  send(event: RouteOf<P>['client']): Promise<void>;
  /** Close from the client side and wait for `onClose`. Does nothing once closed. */
  close(code?: number, reason?: string): Promise<void>;
};

export type TestRoom<P extends TestRoomPath> = {
  /** The room's actions, called the way `getRoom()` calls them. */
  readonly actions: RouteOf<P> extends { actions: infer A }
    ? { [K in keyof A]: ActionHandle<A[K]> }
    : Record<never, never>;
  /** Connect a client and wait for `onConnect`. */
  connect(options?: TestConnectOptions): Promise<TestConnection<P>>;
};

export type TestRunOptions = {
  /** The user that `getUser()` returns. Defaults to the session's user. */
  user?: AuthUser | null | undefined;
  /** The state that `getSession()` returns. */
  session?: AuthState | null | undefined;
  /** Run as a call from another app: `getCaller()` and `getAccessIdentity()` return it. */
  caller?: TestAppCaller | undefined;
};

export type TestEnv = {
  /** The app's D1, KV and R2 bindings under their binding names, plus `vars`. */
  readonly env: Record<string, unknown>;
  /**
   * Run `fn` in its own request scope, as one route or room callback would run. A nested
   * `run()` starts a new scope too.
   */
  run<T>(fn: () => T | Promise<T>, options?: TestRunOptions): Promise<T>;
  /** A room from `routes/`, running as it does in `vp dev`. Needs `createTestEnv({ rooms: true })`. */
  room<P extends TestRoomPath>(
    path: P,
    ...options: NeedsParams<P> extends true ? [TestRoomOptions<P>] : [TestRoomOptions<P>?]
  ): TestRoom<P>;
  /**
   * Empty every binding and room, and apply migrations again. Open room connections are
   * closed with code 1012 without running `onClose`. The binding objects stay the same.
   * Await binding work, such as a multipart upload, before resetting: work still in flight
   * can write after the reset.
   */
  reset(): Promise<void>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};

type Resources = {
  /** Void's own D1 binding, which gets the app's migrations and auth tables. */
  migratedD1?: string;
  d1: Array<string>;
  kv: Array<string>;
  r2: Array<string>;
  migrations: Array<MigrationEntry>;
  auth?: { root: string; configPath: string | null };
  emailFrom?: string | undefined;
};

type Bindings = {
  d1: Map<string, D1Database>;
  kv: Array<Awaited<ReturnType<Miniflare['getKVNamespace']>>>;
  r2: Array<Awaited<ReturnType<Miniflare['getR2Bucket']>>>;
};

function declaredBindings(config: unknown, field: string): Array<string> {
  const entries = isRecord(config) ? config[field] : undefined;
  return Array.isArray(entries)
    ? entries.flatMap((entry) =>
        isRecord(entry) && typeof entry.binding === 'string' && entry.binding !== ''
          ? [entry.binding]
          : [],
      )
    : [];
}

function detectResources(
  root: string,
): Resources & { app: ApplicationAnalysis; worker: Array<unknown> } {
  const config = readConfig(root);
  const app = analyzeApplicationSync(root, { config });
  const sqlite = app.dialect === 'sqlite';
  // `vp dev` also keeps bindings declared in a Wrangler config or in `worker`.
  const declared = [readRootWranglerConfig(root)?.config, config.worker];
  const names = (field: string, inferred: string | undefined) => [
    ...new Set([
      ...(inferred ? [inferred] : []),
      ...declared.flatMap((source) => declaredBindings(source, field)),
    ]),
  ];
  // PostgreSQL and MySQL apps pass their own DATABASE_URL in `vars`.
  const migratedD1 = sqlite && app.needsDatabase ? (app.bindingNames?.d1 ?? 'DB') : undefined;
  return {
    app,
    worker: declared,
    migratedD1,
    d1: names('d1_databases', migratedD1),
    kv: names('kv_namespaces', app.bindings.needsKV ? (app.bindingNames?.kv ?? 'KV') : undefined),
    r2: names('r2_buckets', app.bindings.needsR2 ? (app.bindingNames?.r2 ?? 'STORAGE') : undefined),
    migrations: sqlite ? app.migrations : [],
    auth: migratedD1 && app.authEnabled ? { root, configPath: app.authConfigPath } : undefined,
    emailFrom: config.email?.from,
  };
}

/** Leave out the bindings that `vars` replaces, with the migrations and auth tables of Void's D1. */
function omitReplacedBindings(
  resources: ReturnType<typeof detectResources>,
  isReplaced: (name: string) => boolean,
): ReturnType<typeof detectResources> {
  const { migratedD1, d1, kv, r2 } = resources;
  return {
    ...resources,
    ...(migratedD1 && isReplaced(migratedD1) ? { migratedD1: undefined, auth: undefined } : {}),
    d1: d1.filter((name) => !isReplaced(name)),
    kv: kv.filter((name) => !isReplaced(name)),
    r2: r2.filter((name) => !isReplaced(name)),
  };
}

/** Plain values reach room code as bindings; other values stay in Node. */
const isPlainVar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

async function createMiniflare(
  resources: ReturnType<typeof detectResources>,
  rooms: boolean,
  vars: Record<string, unknown>,
): Promise<Miniflare | undefined> {
  if (!rooms && resources.d1.length + resources.kv.length + resources.r2.length === 0) {
    return undefined;
  }
  const { convertV4MiniflareOptions, Miniflare } = await import('miniflare');
  const options = {
    modules: true,
    d1Databases: resources.d1,
    kvNamespaces: resources.kv,
    r2Buckets: resources.r2,
  };
  if (rooms) {
    const { scriptPath, modulesRoot } = await buildRoomWorker(resources.app);
    const date = resources.worker
      .map((source) => (isRecord(source) ? source.compatibility_date : undefined))
      .find((value) => typeof value === 'string');
    const flags = resources.worker.flatMap((source) =>
      isRecord(source) && Array.isArray(source.compatibility_flags)
        ? source.compatibility_flags.filter((flag): flag is string => typeof flag === 'string')
        : [],
    );
    return new Miniflare(
      convertV4MiniflareOptions({
        ...options,
        scriptPath,
        modulesRoot,
        compatibilityDate: date ?? DEFAULT_WORKER_COMPAT_DATE,
        compatibilityFlags: [...new Set([...flags, 'nodejs_compat'])],
        bindings: Object.fromEntries(
          Object.entries(vars).flatMap(([name, value]) =>
            isPlainVar(value) ? [[name, value]] : [],
          ),
        ),
        durableObjects: Object.fromEntries(
          resources.app.websockets.map((route) => [
            route.bindingName,
            { className: route.className, useSQLite: true },
          ]),
        ),
      }),
    );
  }
  return new Miniflare(
    convertV4MiniflareOptions({
      ...options,
      script: 'export default {}',
      compatibilityDate: DEFAULT_WORKER_COMPAT_DATE,
    }),
  );
}

/**
 * A stand-in app behind a binding that behaves like a Worker service binding: the call rejects
 * with the signal's reason once its signal aborts, whether or not the handler ever answers.
 */
function standInBinding(handler: TestAppHandler) {
  return {
    fetch: (request: Request) =>
      new Promise<Response>((resolve, reject) => {
        const { signal } = request;
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        (async () => await handler(request))()
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', abort));
      }),
  };
}

/** The call a test caller stands for, as the hop in front of the app would deliver it. */
function testAppCall(caller: TestAppCaller): DeliveredAppCall {
  const { person } = caller;
  return {
    target: '',
    app: caller.app,
    depth: 1,
    person: person
      ? { email: person.email, name: person.name ?? null, sub: person.sub ?? null }
      : null,
  };
}

/** Create local bindings for the resources the app uses, with migrations applied. */
export async function createTestEnv(options: TestEnvOptions = {}): Promise<TestEnv> {
  const detected = detectResources(options.root ?? process.cwd());
  const isReplaced = (name: string) => Object.hasOwn(options.vars ?? {}, name);
  const resources = omitReplacedBindings(detected, isReplaced);
  const replacedNames = [...detected.d1, ...detected.kv, ...detected.r2].filter(isReplaced);
  if (options.rooms && replacedNames.length > 0) {
    const replaced = new Intl.ListFormat('en').format(replacedNames);
    throw new Error(
      `testing: vars replaces ${replaced}, but rooms run in a separate Worker that cannot use a fake binding. Remove ${replaced} from vars, or test the code that uses the fake in a test env without rooms.`,
    );
  }
  const authSchema = resources.auth
    ? (
        await resolveLocalVoidAuthMigration(
          resources.auth.root,
          'sqlite',
          resources.auth.configPath,
        )
      ).migrationSchema
    : undefined;
  const bindings: Bindings = { d1: new Map(), kv: [], r2: [] };
  const env: Record<string, unknown> = {};
  const vars = {
    ...(resources.emailFrom ? { __VOID_EMAIL_FROM: resources.emailFrom } : {}),
    ...options.vars,
  };
  const miniflare = await createMiniflare(resources, options.rooms === true, vars);
  let rooms: Awaited<ReturnType<typeof createRoomDriver>> | undefined;
  let baseline: D1Baseline | undefined;
  const migrateD1 = async (database: D1Database) => {
    await migrate(database, resources.migrations, authSchema);
    baseline = await readBaseline(database);
  };
  if (miniflare) {
    try {
      if (options.rooms) {
        rooms = await createRoomDriver(miniflare, { auth: resources.app.authEnabled });
      }
      for (const name of resources.d1) {
        const database = await miniflare.getD1Database(name);
        bindings.d1.set(name, database);
        env[name] = database;
      }
      for (const name of resources.kv) {
        const namespace = await miniflare.getKVNamespace(name);
        bindings.kv.push(namespace);
        env[name] = namespace;
      }
      for (const name of resources.r2) {
        const bucket = await miniflare.getR2Bucket(name);
        bindings.r2.push(bucket);
        env[name] = bucket;
      }
      const database = resources.migratedD1 && bindings.d1.get(resources.migratedD1);
      if (database) {
        await migrateD1(database);
      }
    } catch (error) {
      await miniflare.dispose();
      throw error;
    }
  }
  Object.assign(env, vars);
  // Hidden from `env` like the platform's `__VOID_APP_*` bindings; `callApp()` reads them.
  const runtimeEnv = Object.create(env) as Record<string, unknown>;
  for (const [name, handler] of Object.entries(options.apps ?? {})) {
    if (handler) {
      runtimeEnv[appCallBindingName(name)] = standInBinding(handler);
    }
  }

  let disposed = false;
  const assertOpen = () => {
    if (disposed) {
      throw new Error('testing: This test env has been disposed.');
    }
  };
  const dispose = async () => {
    if (!disposed) {
      disposed = true;
      rooms?.dispose();
      await miniflare?.dispose();
    }
  };

  const testEnv: TestEnv = {
    env,
    async run(fn, runOptions = {}) {
      assertOpen();
      const session = runOptions.session ?? null;
      const user = runOptions.user === undefined ? (session?.user ?? null) : runOptions.user;
      const { caller } = runOptions;
      return withRuntimeRequest(runtimeEnv, () => {
        if (caller) {
          recordAppCallScope({ incoming: testAppCall(caller), outgoing: null });
        }
        return withAuthState({ user, state: session }, fn);
      });
    },
    room(path, ...[roomOptions]) {
      assertOpen();
      if (!rooms) {
        throw new Error('testing: Pass { rooms: true } to createTestEnv() to use room().');
      }
      const driver = rooms;
      const patterns = resources.app.websockets.map((route) => publicRoutePattern(route.pattern));
      if (!patterns.includes(publicRoutePattern(path))) {
        throw new Error(
          patterns.length === 0
            ? `testing: No room matches "${path}". This app has no rooms in routes/.`
            : `testing: No room matches "${path}". The app's rooms are ${patterns.join(', ')}.`,
        );
      }
      const params = (roomOptions?.params ?? {}) as Record<string, string>;
      const actions = new Proxy(
        {},
        {
          get(_target, name) {
            // `await` reads `then`; returning a function would call an action named "then".
            if (typeof name !== 'string' || name === 'then') {
              return undefined;
            }
            return (...args: Array<unknown>) => driver.action(path, params, name, args);
          },
        },
      );
      return {
        actions: actions as TestRoom<typeof path>['actions'],
        connect: async (connectOptions = {}) => await driver.connect(path, params, connectOptions),
      };
    },
    async reset() {
      assertOpen();
      await rooms?.reset();
      for (const [name, database] of bindings.d1) {
        // Void's database keeps its migrated schema; other D1 bindings start empty.
        if (name !== resources.migratedD1) {
          await emptyD1(database);
        } else if (!(baseline && (await clearRows(database, baseline)))) {
          await emptyD1(database);
          await migrateD1(database);
        }
      }
      for (const namespace of bindings.kv) {
        for (
          let page = await namespace.list();
          page.keys.length > 0;
          page = await namespace.list()
        ) {
          await Promise.all(page.keys.map((key) => namespace.delete(key.name)));
        }
      }
      for (const bucket of bindings.r2) {
        for (let page = await bucket.list(); page.objects.length > 0; page = await bucket.list()) {
          await bucket.delete(page.objects.map((object) => object.key));
        }
      }
    },
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
  if (miniflare) {
    testEnvMiniflare.set(testEnv, miniflare);
  }
  return testEnv;
}
