/**
 * void/testing: run app code against local D1, KV and R2 in Vitest.
 *
 * Node-only. Bindings come from Miniflare outside the Worker, and `run()` enters the
 * same request and auth scope as a Void route, room or queue handler.
 */
import { isRecord } from '@void/deploy-core';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { analyzeApplicationSync } from '../application-analysis.ts';
import type { VoidAuthMigrationSchema } from '../auth/drizzle.ts';
import { resolveLocalVoidAuthMigration } from '../auth/node.ts';
import { readRootWranglerConfig } from '../cli/wrangler.ts';
import { readConfig } from '../config.ts';
import { authContext } from '../runtime/auth/index.ts';
import type { AuthState, AuthUser } from '../runtime/auth/index.ts';
import { applySqliteAuthMigrations } from '../runtime/auth/migrations.ts';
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
  /** The app's D1, KV and R2 bindings under their binding names, plus `vars`. */
  readonly env: Record<string, unknown>;
  /** Run `fn` in its own request scope, as one route or room callback would run. */
  run<T>(fn: () => T | Promise<T>, options?: TestRunOptions): Promise<T>;
  /** Drive a room from `defineRoom()` with in-memory sockets and storage. */
  room<D extends TestRoomDefinition>(definition: D, options?: TestRoomOptions): TestRoom<D>;
  /** Empty every binding and apply migrations again. The binding objects stay the same. */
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

function detectResources(root: string): Resources {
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
    migratedD1,
    d1: names('d1_databases', migratedD1),
    kv: names('kv_namespaces', app.bindings.needsKV ? (app.bindingNames?.kv ?? 'KV') : undefined),
    r2: names('r2_buckets', app.bindings.needsR2 ? (app.bindingNames?.r2 ?? 'STORAGE') : undefined),
    migrations: sqlite ? app.migrations : [],
    auth: migratedD1 && app.authEnabled ? { root, configPath: app.authConfigPath } : undefined,
  };
}

async function migrate(
  database: D1Database,
  migrations: Array<MigrationEntry>,
  authSchema: VoidAuthMigrationSchema | undefined,
): Promise<void> {
  const result = await runD1LegacyMigrations(database, migrations);
  if (!result.ok) {
    const failed = result.migrations.find((migration) => migration.error);
    throw new Error(`testing: ${result.error}${failed ? `: ${failed.error}` : ''}`);
  }
  if (authSchema) {
    await applySqliteAuthMigrations(
      {
        async all<T extends Record<string, unknown>>(sql: string) {
          return ((await database.prepare(sql).all()).results ?? []) as Array<T>;
        },
        async run(sql: string) {
          await database.prepare(sql).run();
        },
      },
      authSchema,
    );
  }
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Drop every app object, deferring foreign keys so parent tables can go first. */
async function emptyD1(database: D1Database): Promise<void> {
  for (const where of [
    "type = 'view'",
    "type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'",
    String.raw`type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE '\_cf\_%' ESCAPE '\'`,
  ]) {
    const { results } = await database
      .prepare(`SELECT type, name FROM sqlite_master WHERE ${where}`)
      .all<{ type: string; name: string }>();
    if (results.length > 0) {
      await database.batch([
        database.prepare('PRAGMA defer_foreign_keys = ON'),
        ...results.map((row) =>
          database.prepare(`DROP ${row.type === 'view' ? 'VIEW' : 'TABLE'} ${quote(row.name)}`),
        ),
      ]);
    }
  }
}

/** Create local bindings for the resources the app uses, with migrations applied. */
export async function createTestEnv(options: TestEnvOptions = {}): Promise<TestEnv> {
  const resources = detectResources(options.root ?? process.cwd());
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
  const miniflare =
    resources.d1.length + resources.kv.length + resources.r2.length > 0
      ? new Miniflare(
          convertV4MiniflareOptions({
            modules: true,
            script: 'export default {}',
            compatibilityDate: DEFAULT_WORKER_COMPAT_DATE,
            d1Databases: resources.d1,
            kvNamespaces: resources.kv,
            r2Buckets: resources.r2,
          }),
        )
      : undefined;
  const migrateD1 = async () => {
    const database = resources.migratedD1 && bindings.d1.get(resources.migratedD1);
    if (database) {
      await migrate(database, resources.migrations, authSchema);
    }
  };
  if (miniflare) {
    try {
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
      await migrateD1();
    } catch (error) {
      await miniflare.dispose();
      throw error;
    }
  }
  Object.assign(env, options.vars);

  let disposed = false;
  const assertOpen = () => {
    if (disposed) {
      throw new Error('testing: This test env has been disposed.');
    }
  };
  const dispose = async () => {
    if (!disposed) {
      disposed = true;
      await miniflare?.dispose();
    }
  };

  return {
    env,
    async run(fn, runOptions = {}) {
      assertOpen();
      const session = runOptions.session ?? null;
      const user = runOptions.user === undefined ? (session?.user ?? null) : runOptions.user;
      return withRuntimeEnv(env, () => authContext.run({ user, state: session }, async () => fn()));
    },
    room(definition, roomOptions) {
      assertOpen();
      return createTestRoom(definition, env, roomOptions);
    },
    async reset() {
      assertOpen();
      for (const database of bindings.d1.values()) {
        await emptyD1(database);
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
      await migrateD1();
    },
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}
