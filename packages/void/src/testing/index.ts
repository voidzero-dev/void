/**
 * void/testing: run app code against local D1, KV and R2 in Vitest.
 *
 * Node-only. Bindings come from Miniflare outside the Worker, and `run()` enters the
 * same request and auth scope as a Void route, room or queue handler.
 */
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { analyzeApplicationSync } from '../application-analysis.ts';
import { readConfig } from '../config.ts';
import { authContext } from '../runtime/auth/index.ts';
import type { AuthState, AuthUser } from '../runtime/auth/index.ts';
import { runD1LegacyMigrations } from '../runtime/db/migrations/d1-handler.ts';
import type { MigrationEntry } from '../runtime/db/migrations/d1-handler.ts';
import { withRuntimeEnv } from '../runtime/env/runtime.ts';
import { DEFAULT_WORKER_COMPAT_DATE } from '../shared/browser-compat.ts';
import { createTestRoom } from './room.ts';
import type { TestRoom, TestRoomDefinition, TestRoomOptions } from './room.ts';

export type {
  TestConnectOptions,
  TestConnection,
  TestRoom,
  TestRoomDefinition,
  TestRoomOptions,
} from './room.ts';

export type TestEnvOptions = {
  /** Project root. Defaults to `process.cwd()`. */
  root?: string;
  /** Plain values or bindings to add to the env. They replace detected bindings of the same name. */
  vars?: Record<string, unknown>;
};

export type TestRunOptions = {
  /** The user that `getUser()` returns. Defaults to the session's user. */
  user?: AuthUser | null;
  /** The state that `getSession()` returns. */
  session?: AuthState | null;
};

export type TestEnv = {
  /** The detected D1, KV and R2 bindings under the app's binding names, plus `vars`. */
  readonly env: Record<string, unknown>;
  /** Run `fn` in its own request scope, as one route or room callback would run. */
  run<T>(fn: () => T | Promise<T>, options?: TestRunOptions): Promise<T>;
  /** Drive a room from `defineRoom()` with in-memory sockets and storage. */
  room<D extends TestRoomDefinition>(definition: D, options?: TestRoomOptions): TestRoom<D>;
  /** Replace every binding with an empty one and apply migrations again. */
  reset(): Promise<void>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};

type Resources = {
  d1?: string;
  kv?: string;
  r2?: string;
  migrations: Array<MigrationEntry>;
};

function detectResources(root: string): Resources {
  const config = readConfig(root);
  const app = analyzeApplicationSync(root, { config });
  const sqlite = app.dialect === 'sqlite';
  return {
    // PostgreSQL and MySQL apps pass their own DATABASE_URL in `vars`.
    d1: sqlite && app.needsDatabase ? (app.bindingNames?.d1 ?? 'DB') : undefined,
    kv: app.bindings.needsKV ? (app.bindingNames?.kv ?? 'KV') : undefined,
    r2: app.bindings.needsR2 ? (app.bindingNames?.r2 ?? 'STORAGE') : undefined,
    migrations: sqlite ? app.migrations : [],
  };
}

async function startBindings(
  resources: Resources,
): Promise<{ miniflare?: Miniflare; bindings: Record<string, unknown> }> {
  const { d1, kv, r2 } = resources;
  if (!d1 && !kv && !r2) {
    return { bindings: {} };
  }
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {}',
      compatibilityDate: DEFAULT_WORKER_COMPAT_DATE,
      d1Databases: d1 ? [d1] : [],
      kvNamespaces: kv ? [kv] : [],
      r2Buckets: r2 ? [r2] : [],
    }),
  );
  try {
    const bindings: Record<string, unknown> = {};
    if (d1) {
      const database = await miniflare.getD1Database(d1);
      const result = await runD1LegacyMigrations(database, resources.migrations);
      if (!result.ok) {
        const failed = result.migrations.find((migration) => migration.error);
        throw new Error(`testing: ${result.error}${failed ? `: ${failed.error}` : ''}`);
      }
      bindings[d1] = database;
    }
    if (kv) {
      bindings[kv] = await miniflare.getKVNamespace(kv);
    }
    if (r2) {
      bindings[r2] = await miniflare.getR2Bucket(r2);
    }
    return { miniflare, bindings };
  } catch (error) {
    await miniflare.dispose();
    throw error;
  }
}

/** Create local bindings for the resources the app uses, with migrations applied. */
export async function createTestEnv(options: TestEnvOptions = {}): Promise<TestEnv> {
  const resources = detectResources(options.root ?? process.cwd());
  const vars = options.vars ?? {};
  const env: Record<string, unknown> = {};
  let current = await startBindings(resources);
  let disposed = false;
  Object.assign(env, current.bindings, vars);

  const dispose = async () => {
    if (disposed) {
      return;
    }
    disposed = true;
    await current.miniflare?.dispose();
  };

  return {
    env,
    run(fn, runOptions = {}) {
      if (disposed) {
        return Promise.reject(new Error('testing: This test env has been disposed.'));
      }
      const session = runOptions.session ?? null;
      const user = runOptions.user === undefined ? (session?.user ?? null) : runOptions.user;
      return withRuntimeEnv(env, () => authContext.run({ user, state: session }, async () => fn()));
    },
    room(definition, roomOptions) {
      return createTestRoom(definition, env, roomOptions);
    },
    async reset() {
      if (disposed) {
        throw new Error('testing: This test env has been disposed.');
      }
      await current.miniflare?.dispose();
      for (const name of Object.keys(current.bindings)) {
        delete env[name];
      }
      current = await startBindings(resources);
      Object.assign(env, current.bindings, vars);
    },
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}
