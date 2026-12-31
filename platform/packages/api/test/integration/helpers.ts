import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { isRecord } from '@void/deploy-core';
import { desc, eq, sql } from 'drizzle-orm';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle } from 'drizzle-orm/pglite';
import pg from 'pg';
import { vi } from 'vite-plus/test';
import { legacyAssetKey, registerPendingSegments } from '../../src/asset-segments/store.ts';
// oxlint-disable-next-line import/no-namespace -- Tests replace the asset upload retry delay.
import * as assets from '../../src/assets.ts';
import { issueProjectCredential } from '../../src/auth/project-credentials.ts';
import type { ProjectCredential } from '../../src/auth/project-credentials.ts';
import { hashLoginProof } from '../../src/auth/proofs.ts';
import {
  createChildSession,
  createHumanSession,
  issueSessionToken,
} from '../../src/auth/sessions.ts';
import type { PlatformHumanSession } from '../../src/auth/sessions.ts';
import {
  beginRead,
  recordRateLimit,
  storeCache,
  READ_BUDGET_LIMITS,
} from '../../src/cloudflare-read-budget-store.ts';
import type {
  BeginReadInput,
  BeginReadResult,
  RateLimitResult,
  RateLimitScope,
} from '../../src/cloudflare-read-budget-store.ts';
import type { CronSyncState } from '../../src/cron-scheduler-client.ts';
import type { Db } from '../../src/db.ts';
import { generateId } from '../../src/id.ts';
import { encryptProjectSecret } from '../../src/project-secrets.ts';
import type { SandboxConcurrencyCounter } from '../../src/sandbox-concurrency-counter.ts';
// oxlint-disable-next-line import/no-namespace -- Drizzle consumes the full schema module with its relations.
import * as schema from '../../src/schema.ts';
import {
  users,
  oauthAccounts,
  projects,
  deployments,
  projectSecrets,
  resources,
  domains,
  invitations,
  oauthNonces,
  authCodes,
  operatorEvents,
  platformSettings,
  sandboxDrainCheckpoints,
  builds,
  githubConnections,
  githubInstallations,
  githubInstallationMembers,
  githubInstallationRevocations,
  githubWebhookRedeliveries,
} from '../../src/schema.ts';
import type { SecurityScanScheduler } from '../../src/security/scheduler.ts';
import type { PlanId } from '../../src/tiers.ts';
import type { Build, GitHubInstallationMember } from '../../src/types.ts';
import { signLegacyJwt } from '../helpers/legacy-jwt.ts';
import { loadPGliteTemplateBundle } from './db-template.ts';
import { setTestDb, clearTestDb } from './setup.ts';

export const JWT_SECRET = 'test-jwt-secret';
export const EMAIL_SIGNING_SECRET = 'test-email-signing-secret-independent';
const CF_API_TOKEN = 'test-cf-token';
export const CF_ACCOUNT_ID = 'test-account-id';
const CF_ZONE_ID = 'test-zone-id';
const PROJECT_SECRET_ACTIVE_KEY_VERSION = '1';
const PROJECT_SECRET_KEYS_JSON = JSON.stringify({
  [PROJECT_SECRET_ACTIVE_KEY_VERSION]: btoa('0123456789abcdef0123456789abcdef'),
});

/** Override transactions on one database view while forwarding all other reads. */
export function withTestTransaction(database: Db, transaction: Db['transaction']): Db {
  return new Proxy(database, {
    get(target, property, receiver): unknown {
      if (property === 'transaction') {
        return transaction;
      }
      // oxlint-disable-next-line quality/no-reflect-get -- Preserve the receiver for forwarded database properties.
      return Reflect.get(target, property, receiver);
    },
  });
}

export type TestEnv = {
  db: Db & { $client: pg.Pool | PGlite };
  HYPERDRIVE: { connectionString: string };
  ISR_CACHE: KVNamespace;
  ROUTING: KVNamespace;
  STATIC_ASSETS: KVNamespace;
  STATIC_ASSETS_R2: R2Bucket;
  DISPATCH: DispatchNamespace;
  CF_API_TOKEN: string;
  CF_ACCOUNT_ID: string;
  CF_ZONE_ID: string;
  JWT_SECRET: string;
  EMAIL_SIGNING_SECRET: string;
  PLATFORM_AUTH_DATABASE_UNCACHED?: string;
  PROJECT_SECRET_KEYS_JSON: string;
  PROJECT_SECRET_ACTIVE_KEY_VERSION: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_STATIC_ASSETS_BUCKET: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  DASHBOARD_URL?: string;
  AUTH_REDIRECT_URI?: string;
  PROXY_URL?: string;
  DEV_AUTH_BYPASS?: string;
  SITE_DOMAIN?: string;
  EMAIL?: SendEmail;
  EMAIL_GATEWAY_ORIGIN?: string;
  /**
   * Platform mail zone for the environment (`mail.void.cloud` in production,
   * `mail.voidcloud.dev` in staging). Left UNSET by `setupEnv` on
   * purpose: every reader fails closed without it, and a test that wants the
   * email paths must opt in with `{ ...env, EMAIL_SENDER_DOMAIN: '...' }` so
   * the fail-closed branch stays reachable. Verification-mail tests also set
   * `EMAIL_GATEWAY_ORIGIN` explicitly.
   */
  EMAIL_SENDER_DOMAIN?: string;
  EMAIL_SHARED_ACCOUNT_ID?: string;
  EMAIL_SHARED_ZONE_ID?: string;
  EMAIL_SHARED_INGRESS_NAME?: string;
  REQUESTS_DATASET?: string;
  TAIL_SERVICE_NAME?: string;
  PLATFORM_RUNTIME_LOGS?: 'minimal';
  PLATFORM_CAPABILITIES?: string;
  PLATFORM_DISPLAY_NAME?: string;
  PLATFORM_BOOTSTRAP_GITHUB_ID?: string;
  PLATFORM_PROJECT_BINDINGS?: string;
  PLATFORM_BINDING_SERVICE?: string;
  PLATFORM_INSTALLATION_ID?: string;
  PLATFORM_VERSION?: string;
  USAGE_COUNTER: DurableObjectNamespace;
  CRON_SCHEDULER: DurableObjectNamespace;
  ERROR_ALERT_MONITOR: DurableObjectNamespace;
  SANDBOX_CONCURRENCY_COUNTER: DurableObjectNamespace<SandboxConcurrencyCounter>;
  SECURITY_SCAN_SCHEDULER: DurableObjectNamespace<SecurityScanScheduler>;
  BUILD_SCHEDULER: DurableObjectNamespace;
  BUILD_MANAGER: DurableObjectNamespace;
  BUILD_MANAGER_LARGE: DurableObjectNamespace;
  /** Test-only override for the deploy handler's heartbeat interval. */
  DEPLOY_HEARTBEAT_INTERVAL_MS?: number;
};

export function createMockExecutionContext(): ExecutionContext {
  return {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
}

function createMockDoNamespace(): DurableObjectNamespace {
  return {
    idFromName: (name: string) => ({ toString: () => name }),
    get: (_id: unknown) => ({
      revokeDeployment: async () => {},
      // The shared Cloudflare read budget always grants and caches nothing.
      beginCloudflareRead: async (): Promise<BeginReadResult> => ({ status: 'granted' }),
      recordCloudflareRateLimit: async (retryAfterSeconds: number): Promise<RateLimitResult> => ({
        retryAfterSeconds,
      }),
      storeAnalyticsCache: async () => true,
      fetch: async (req: Request) => {
        const url = new URL(req.url);
        if (url.pathname === '/rollover') {
          return Response.json({ rolled: false });
        }
        if (url.pathname === '/init') {
          return Response.json({ ok: true });
        }
        if (url.pathname === '/state') {
          return Response.json({});
        }
        return Response.json({ totalRequests: 0, suspended: false });
      },
    }),
  } as unknown as DurableObjectNamespace;
}

export type ReadBudgetDouble = {
  namespace: DurableObjectNamespace<SandboxConcurrencyCounter>;
  /** The counter's storage, as `SandboxConcurrencyCounter` would hold it. */
  storage: Map<string, unknown>;
  /** Calls per read-budget RPC method. */
  calls: { begin: number; rateLimit: number; store: number };
  /** Make every read-budget RPC throw (or stop throwing). */
  setThrows(throws: boolean): void;
};

/**
 * A `SANDBOX_CONCURRENCY_COUNTER` double whose read-budget methods run the
 * real store module on in-memory storage. `limit` replaces the 300-unit cap;
 * `throws` makes every read-budget RPC fail, as during a rollout.
 */
export function readBudgetNamespace(
  options: Readonly<{ limit?: number; graphqlLimit?: number; throws?: boolean }> = {},
): ReadBudgetDouble {
  const storage = new Map<string, unknown>();
  const store = {
    get: async <T>(key: string) => structuredClone(storage.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => {
      storage.set(key, structuredClone(value));
    },
    delete: async (key: string) => storage.delete(key),
  };
  const limits = {
    limit: options.limit ?? READ_BUDGET_LIMITS.limit,
    graphqlLimit: options.graphqlLimit ?? options.limit ?? READ_BUDGET_LIMITS.graphqlLimit,
  };
  const calls = { begin: 0, rateLimit: 0, store: 0 };
  let throws = options.throws ?? false;
  // One operation at a time, as `SandboxConcurrencyCounter` runs them.
  let tail: Promise<unknown> = Promise.resolve();
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };
  const fail = () => {
    if (throws) {
      throw new Error('read budget counter unavailable');
    }
  };
  const base = createMockDoNamespace();
  const namespace = {
    idFromName: (name: string) => base.idFromName(name),
    get: (id: DurableObjectId) => ({
      ...(base.get(id) as object),
      beginCloudflareRead: async (input: BeginReadInput) => {
        calls.begin++;
        fail();
        return serialized(async () => beginRead(store, input, Date.now(), limits));
      },
      recordCloudflareRateLimit: async (
        retryAfterSeconds: number,
        cacheKey?: string,
        scope?: RateLimitScope,
      ) => {
        calls.rateLimit++;
        fail();
        return serialized(async () =>
          recordRateLimit(store, retryAfterSeconds, cacheKey, Date.now(), scope),
        );
      },
      storeAnalyticsCache: async (cacheKey: string, body: string) => {
        calls.store++;
        fail();
        return serialized(async () => storeCache(store, cacheKey, body, Date.now()));
      },
    }),
  } as unknown as DurableObjectNamespace<SandboxConcurrencyCounter>;
  return {
    namespace,
    storage,
    calls,
    setThrows: (value) => {
      throws = value;
    },
  };
}

export function recordingBuildManager(options: Readonly<{ recordFetchCancel?: boolean }> = {}): {
  namespace: DurableObjectNamespace;
  cancelledIds: ReadonlyArray<string>;
} {
  const cancelledIds: Array<string> = [];
  const namespace = {
    idFromName: (name: string) => ({ toString: () => name }) as unknown as DurableObjectId,
    get: (id: DurableObjectId) => ({
      cancelBuild: async (_reason?: string) => {
        cancelledIds.push(id.toString());
      },
      fetch: async (input: string | URL | Request) => {
        if (options.recordFetchCancel) {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (new URL(url).pathname === '/cancel') {
            cancelledIds.push(id.toString());
          }
        }
        return Response.json({ ok: true });
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { namespace, cancelledIds };
}

type StoredValue = {
  value: string | ArrayBuffer;
  metadata?: unknown;
};

function toArrayBuffer(value: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (value instanceof ArrayBuffer) {
    return value.slice(0);
  }

  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
}

export class MemoryKVNamespace {
  private readonly store = new Map<string, StoredValue>();

  async get(
    key: string,
    type?: 'text' | 'json' | 'arrayBuffer' | 'stream',
  ): Promise<string | ArrayBuffer | ReadableStream | unknown | null> {
    const entry = this.store.get(key);
    if (!entry) {
      return null;
    }

    if (type === 'arrayBuffer') {
      return entry.value instanceof ArrayBuffer
        ? entry.value.slice(0)
        : toArrayBuffer(new TextEncoder().encode(entry.value));
    }

    const text =
      typeof entry.value === 'string'
        ? entry.value
        : new TextDecoder().decode(new Uint8Array(entry.value));

    if (type === 'json') {
      return JSON.parse(text);
    }

    if (type === 'stream') {
      return new Blob([typeof entry.value === 'string' ? entry.value : entry.value]).stream();
    }

    return text;
  }

  async getWithMetadata<T>(
    key: string,
    type?: 'text' | 'json' | 'arrayBuffer' | 'stream',
  ): Promise<{
    value: string | ArrayBuffer | ReadableStream | unknown | null;
    metadata: T | null;
  }> {
    const entry = this.store.get(key);
    return {
      value: await this.get(key, type),
      metadata: (entry?.metadata as T | undefined) ?? null,
    };
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    options?: { metadata?: unknown; expirationTtl?: number },
  ): Promise<void> {
    const normalized = typeof value === 'string' ? value : toArrayBuffer(value);

    this.store.set(key, {
      value: normalized,
      metadata: options?.metadata === undefined ? undefined : structuredClone(options.metadata),
    });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  /** Like KV: sorted pages of up to `limit` (default 1000) keys, with metadata. */
  async list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string; metadata?: unknown }>;
    list_complete: boolean;
    cursor: string;
  }> {
    const prefix = options?.prefix ?? '';
    const offset = options?.cursor ? Number(options.cursor) : 0;
    const limit = options?.limit ?? 1000;
    const names = Array.from(this.store.keys())
      .filter((key) => key.startsWith(prefix))
      .sort();
    const keys = names.slice(offset, offset + limit).map((name) => {
      const metadata = this.store.get(name)?.metadata;
      return metadata === undefined ? { name } : { name, metadata: structuredClone(metadata) };
    });
    const complete = offset + limit >= names.length;
    return {
      keys,
      list_complete: complete,
      cursor: complete ? '' : String(offset + limit),
    };
  }
}

/** Replace reads of selected keys while forwarding other reads to the fixture. */
export function mockKvRead(
  namespace: KVNamespace,
  read: (key: string) => string | null | undefined,
) {
  if (!(namespace instanceof MemoryKVNamespace)) {
    throw new Error('Expected an in-memory KV namespace.');
  }
  const memory: MemoryKVNamespace = namespace;
  const get = memory.get.bind(memory);
  return vi.spyOn(memory, 'get').mockImplementation(async (...args) => {
    const replacement = read(args[0]);
    return replacement === undefined ? get(...args) : replacement;
  });
}

type MemoryR2Entry = {
  body: ArrayBuffer;
  httpMetadata?: unknown;
  customMetadata?: Record<string, string>;
  etag: string;
  uploaded: Date;
};

/** Like R2 for a single-part object: the lowercase hex MD5 of its bytes. */
function memoryR2Etag(body: ArrayBuffer): string {
  return createHash('md5').update(new Uint8Array(body)).digest('hex');
}

async function readStreamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.length > 0) {
        chunks.push(value);
        total += value.length;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

class MemoryR2Bucket {
  private readonly store = new Map<string, MemoryR2Entry>();

  async head(
    key: string,
  ): Promise<{ key: string; size: number; etag: string; uploaded: Date } | null> {
    const entry = this.store.get(key);
    if (!entry) {
      return null;
    }
    return { key, size: entry.body.byteLength, etag: entry.etag, uploaded: entry.uploaded };
  }

  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array> | Blob | string,
    options?: {
      httpMetadata?: unknown;
      customMetadata?: Record<string, string>;
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    },
  ): Promise<{ key: string; size: number; etag: string; uploaded: Date } | null> {
    // Evaluate precondition BEFORE draining the stream, matching R2's
    // behaviour on a wildcard etagDoesNotMatch='*' hit: if the key exists,
    // the put is a no-op and returns null. We still need to drain any
    // ReadableStream so a streaming producer (such as a hashing transform)
    // sees closure and settles its state. `etagMatches` fails on a missing key.
    const existing = this.store.get(key);
    const etagMatches = options?.onlyIf?.etagMatches;
    const preconditionFail =
      (options?.onlyIf?.etagDoesNotMatch === '*' && existing !== undefined) ||
      (etagMatches !== undefined && existing?.etag !== etagMatches);

    let body: ArrayBuffer;
    if (typeof value === 'string') {
      body = toArrayBuffer(new TextEncoder().encode(value));
    } else if (value instanceof ReadableStream) {
      const bytes = await readStreamToBytes(value);
      body = toArrayBuffer(bytes);
    } else if (value instanceof Blob) {
      body = await value.arrayBuffer();
    } else {
      body = toArrayBuffer(value);
    }

    if (preconditionFail) {
      return null;
    }

    const entry: MemoryR2Entry = {
      body,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata,
      etag: memoryR2Etag(body),
      uploaded: new Date(),
    };
    this.store.set(key, entry);
    return { key, size: body.byteLength, etag: entry.etag, uploaded: entry.uploaded };
  }

  async get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<{
    key: string;
    customMetadata?: Record<string, string>;
    size: number;
    etag: string;
    uploaded: Date;
    body: ReadableStream<Uint8Array>;
    arrayBuffer: () => Promise<ArrayBuffer>;
    text: () => Promise<string>;
    json: <T>() => Promise<T>;
  } | null> {
    const entry = this.store.get(key);
    if (!entry) {
      return null;
    }
    // As R2 does for a ranged read: the body is the range, `size` the whole object.
    const range = options?.range;
    const content = range
      ? entry.body.slice(range.offset, range.offset + range.length)
      : entry.body.slice(0);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(content));
        controller.close();
      },
    });
    return {
      key,
      customMetadata: entry.customMetadata,
      size: entry.body.byteLength,
      etag: entry.etag,
      uploaded: entry.uploaded,
      body,
      arrayBuffer: async () => content.slice(0),
      text: async () => new TextDecoder().decode(content),
      json: <T>() => new Response(content).json<T>(),
    };
  }

  async list(options?: {
    prefix?: string;
    delimiter?: string;
    startAfter?: string;
    cursor?: string;
    limit?: number;
  }): Promise<{
    objects: Array<{ key: string; size: number; etag: string; uploaded: Date }>;
    delimitedPrefixes: Array<string>;
    truncated: boolean;
    cursor?: string;
  }> {
    const prefix = options?.prefix ?? '';
    const delimiter = options?.delimiter;
    // As R2 does: keys after `startAfter` and the cursor, in order, with each
    // rolled-up prefix counting once toward a page of `limit` (default 1000).
    const after = [options?.startAfter, options?.cursor]
      .filter((value): value is string => value !== undefined)
      .reduce<string | undefined>((a, b) => (a === undefined || b > a ? b : a), undefined);
    const entries = new Map<string, { size: number; etag: string; uploaded: Date } | null>();
    for (const [key, entry] of this.store) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      const end = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      const name = delimiter && end !== -1 ? key.slice(0, end + delimiter.length) : key;
      if (after !== undefined && name <= after) {
        continue;
      }
      entries.set(
        name,
        name === key
          ? { size: entry.body.byteLength, etag: entry.etag, uploaded: entry.uploaded }
          : null,
      );
    }
    const sorted = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const page = sorted.slice(0, options?.limit ?? 1000);
    const truncated = page.length < sorted.length;
    const objects: Array<{ key: string; size: number; etag: string; uploaded: Date }> = [];
    const delimitedPrefixes: Array<string> = [];
    for (const name of page) {
      const object = entries.get(name);
      if (object) {
        objects.push({ key: name, ...object });
      } else {
        delimitedPrefixes.push(name);
      }
    }
    return {
      objects,
      delimitedPrefixes,
      truncated,
      ...(truncated ? { cursor: page.at(-1) } : {}),
    };
  }

  /**
   * Test-only helper: override the `uploaded` timestamp on an existing key.
   * Used by retention-sweep tests to simulate keys uploaded outside the
   * pending-upload protection window without sleeping for an hour.
   */
  setUploadedAt(key: string, uploaded: Date): void {
    const entry = this.store.get(key);
    if (entry) {
      entry.uploaded = uploaded;
    }
  }

  async delete(keys: string | Array<string>): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      this.store.delete(key);
    }
  }
}

let pglite: PGlite | undefined;
let pgPool: pg.Pool | undefined;
type QueryCapture = { active: boolean; queries: Array<string> };
const queryCaptures = new WeakMap<Db, QueryCapture>();

export async function captureQueries<T>(
  db: Db,
  run: () => Promise<T>,
): Promise<{ result: T; queries: Array<string> }> {
  const capture = queryCaptures.get(db);
  if (!capture || capture.active) {
    throw new Error('query capture is unavailable or already active');
  }
  capture.active = true;
  capture.queries = [];
  try {
    const result = await run();
    return { result, queries: [...capture.queries] };
  } finally {
    capture.active = false;
  }
}

/** Queries captured so far by the active `captureQueries` on `db`. */
export function capturedQueryCount(db: Db): number {
  const capture = queryCaptures.get(db);
  if (!capture?.active) {
    throw new Error('no query capture is active');
  }
  return capture.queries.length;
}

/**
 * Stateful CronScheduler namespace: `/sync` stores the posted state per
 * project, `/snapshot` returns it, `/clear` removes it. Records every call.
 */
export function createCronSchedulerMock(): {
  namespace: DurableObjectNamespace;
  states: Map<string, CronSyncState>;
  calls: Array<{ name: string; path: string }>;
} {
  const states = new Map<string, CronSyncState>();
  const calls: Array<{ name: string; path: string }> = [];
  const namespace = {
    idFromName: (name: string) => ({ toString: () => name }),
    get: (id: { toString(): string }) => ({
      fetch: async (request: Request) => {
        const name = id.toString();
        const path = new URL(request.url).pathname;
        calls.push({ name, path });
        if (path === '/sync') {
          states.set(name, await request.json<CronSyncState>());
        } else if (path === '/clear') {
          states.delete(name);
        } else if (path === '/snapshot') {
          return Response.json({ state: states.get(name) ?? null });
        }
        return Response.json({ ok: true });
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { namespace, states, calls };
}

export type SetupEnvOptions = Readonly<{
  /**
   * Set `PLATFORM_AUTH_DATABASE_UNCACHED` (default true, like a self-hosted install).
   * Hosted Void Cloud leaves it unset; suites whose behaviour must not depend on it
   * pass false. Keep the default: platform access protection needs the flag.
   */
  authDatabaseUncached?: boolean;
}>;

/**
 * A dispatch namespace whose candidate Workers start: each answers the deploy
 * readiness probe and nothing else, so a test that relies on another Worker
 * path must replace `env.DISPATCH`.
 */
export function readyDispatchNamespace(): DispatchNamespace {
  return answersReadiness({
    get: () => ({
      fetch: async (request: Request) => {
        throw new Error(`env.DISPATCH is not mocked for ${request.method} ${request.url}`);
      },
    }),
  });
}

/**
 * Wrap a mocked dispatch namespace so every candidate Worker passes the deploy
 * readiness probe. Other requests reach `namespace`, so its call counts only
 * include them.
 */
export function answersReadiness(namespace: {
  get: (name: string) => { fetch: (request: Request) => Promise<Response> | Response };
}): DispatchNamespace {
  return {
    get: (name: string) => ({
      fetch: async (request: Request) => {
        if (request.method === 'GET' && new URL(request.url).pathname === '/__void/ready') {
          return Response.json({ ready: true });
        }
        return namespace.get(name).fetch(request);
      },
    }),
  } as unknown as DispatchNamespace;
}

export async function setupEnv(options: SetupEnvOptions = {}): Promise<TestEnv> {
  const kv = new MemoryKVNamespace();
  const isrCache = new MemoryKVNamespace();
  const staticAssets = new MemoryKVNamespace();
  const staticAssetsR2 = new MemoryR2Bucket();

  const databaseUrl = process.env.VOID_TEST_DATABASE_URL;
  const queryCapture: QueryCapture = { active: false, queries: [] };
  const logger = {
    logQuery(query: string) {
      if (queryCapture.active) {
        queryCapture.queries.push(query);
      }
    },
  };
  let db: TestEnv['db'];
  if (databaseUrl) {
    pgPool = new pg.Pool({ connectionString: databaseUrl });
    db = drizzlePg(pgPool, { schema, logger });
  } else {
    pglite = new PGlite({
      loadDataDir: await loadPGliteTemplateBundle(),
      relaxedDurability: true,
    });
    // PGlite uses the same queries but exposes its own driver result type.
    db = drizzle(pglite, { schema, logger }) as unknown as TestEnv['db'];
  }
  queryCaptures.set(db, queryCapture);

  // Register the test db so the vi.mock in setup.ts routes createDb() here
  setTestDb(db);

  return {
    db,
    HYPERDRIVE: { connectionString: 'test://mock' },
    ISR_CACHE: isrCache as unknown as KVNamespace,
    ROUTING: kv as unknown as KVNamespace,
    STATIC_ASSETS: staticAssets as unknown as KVNamespace,
    STATIC_ASSETS_R2: staticAssetsR2 as unknown as R2Bucket,
    DISPATCH: readyDispatchNamespace(),
    CF_API_TOKEN,
    CF_ACCOUNT_ID,
    CF_ZONE_ID,
    JWT_SECRET,
    EMAIL_SIGNING_SECRET,
    ...(options.authDatabaseUncached === false ? {} : { PLATFORM_AUTH_DATABASE_UNCACHED: 'true' }),
    PROJECT_SECRET_KEYS_JSON,
    PROJECT_SECRET_ACTIVE_KEY_VERSION,
    R2_ACCESS_KEY_ID: 'test-r2-access-key-id',
    R2_SECRET_ACCESS_KEY: 'test-r2-secret-access-key',
    R2_STATIC_ASSETS_BUCKET: 'void-static-assets-overflow-test',
    GITHUB_CLIENT_ID: 'test-github-client-id',
    GITHUB_CLIENT_SECRET: 'test-github-client-secret',
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    REQUESTS_DATASET: 'void_requests',
    TAIL_SERVICE_NAME: 'void-tail',
    USAGE_COUNTER: createMockDoNamespace(),
    CRON_SCHEDULER: createMockDoNamespace(),
    ERROR_ALERT_MONITOR: createMockDoNamespace(),
    SANDBOX_CONCURRENCY_COUNTER:
      createMockDoNamespace() as unknown as DurableObjectNamespace<SandboxConcurrencyCounter>,
    SECURITY_SCAN_SCHEDULER:
      createMockDoNamespace() as unknown as DurableObjectNamespace<SecurityScanScheduler>,
    BUILD_SCHEDULER: createMockDoNamespace(),
    BUILD_MANAGER: createMockDoNamespace(),
    BUILD_MANAGER_LARGE: createMockDoNamespace(),
  };
}

export async function teardownEnv(): Promise<void> {
  clearTestDb();
  if (pgPool) {
    await pgPool.end();
    pgPool = undefined;
  }
  if (pglite) {
    await pglite.close();
    pglite = undefined;
  }
}

export async function clearTables(db: Db): Promise<void> {
  const tables = [
    schema.previewTickets,
    schema.oauthRequests,
    schema.projectCleanupJobs,
    schema.emailDestinationCleanups,
    schema.emailOperationSteps,
    schema.emailOperations,
    schema.emailSharedRecipients,
    schema.emailDomainRoutes,
    schema.emailZoneConnections,
    schema.emailCredentials,
    schema.emailCacheOutbox,
    schema.emailUnresolvedAttempts,
    schema.emailActionRecipients,
    schema.emailActions,
    schema.emailReceipts,
    schema.emailProjectControls,
    schema.emailMonthlyUsage,
    // Not removed by the project cascade: platform cap emails and the month total.
    schema.securityNotifications,
    schema.securityPlatformSpend,
    // Kept after a project is deleted.
    schema.projectAuditEvents,
    sandboxDrainCheckpoints,
    schema.sandboxSnapshots,
    domains,
    resources,
    projectSecrets,
    builds,
    githubConnections,
    githubInstallationMembers,
    githubInstallationRevocations,
    githubInstallations,
    githubWebhookRedeliveries,
    deployments,
    projects,
    schema.oauthGrants,
    schema.oauthClients,
    invitations,
    oauthAccounts,
    users,
    oauthNonces,
    authCodes,
    operatorEvents,
    schema.platformAuthAttempts,
    schema.platformAuthBootstrap,
    schema.platformLoginTests,
    schema.platformLoginRevisions,
    schema.platformLoginConnections,
    schema.platformAuthSettings,
    platformSettings,
    schema.heldProjectNames,
  ];
  await db.execute(sql`do $$ begin
    ${sql.join(
      tables.map((table) => sql`delete from ${table};`),
      sql`\n`,
    )}
  end $$;`);
}

/** Keep both orphan sweeps while skipping the provider-settling wait in in-memory tests. */
/**
 * Enforce the Workers limit of 1,000 subrequests per invocation on provider
 * fetches and KV/R2 binding calls, failing the rest the way the runtime does.
 * Call after `mockCfApi`. `reset` starts a new invocation.
 */
export function limitSubrequests(
  env: Pick<TestEnv, 'ROUTING' | 'STATIC_ASSETS_R2'>,
  limit = 1000,
): { used(): number; reset(): void } {
  let used = 0;
  const spend = () => {
    if (++used > limit) {
      throw new Error('Too many subrequests.');
    }
  };
  const charge = <T extends object>(target: T, methods: ReadonlyArray<keyof T & string>) => {
    for (const method of methods) {
      const original = (target[method] as (...args: Array<unknown>) => unknown).bind(target);
      vi.spyOn(target, method as never).mockImplementation(((...args: Array<unknown>) => {
        spend();
        return original(...args);
      }) as never);
    }
  };
  // `fetch` is already the provider mock; wrap it rather than replace its
  // implementation, which would make it call itself.
  const providerFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) => {
    spend();
    return providerFetch(...args);
  });
  charge(env.ROUTING, ['get', 'put', 'delete', 'list']);
  charge(env.STATIC_ASSETS_R2, ['get', 'put', 'delete', 'list', 'head']);
  return { used: () => used, reset: () => (used = 0) };
}

export function skipOrphanSweepDelay(): void {
  const schedule = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) =>
    // oxlint-disable-next-line typescript/no-unsafe-argument -- Preserve the timer callback's variadic arguments.
    schedule(callback, delay === 2000 ? 0 : delay, ...args),
  );
}

/** The login connection test sessions belong to, created on first use. */
export const TEST_LOGIN_CONNECTION_ID = 'test-login';

/**
 * Start a real session for `user` and return its bearer, exactly as a sign-in would leave it. Admin
 * sessions carry the account's current role grant, so a later role change ends them.
 */
export async function createTestSession(
  db: Db,
  user: { id: string },
  audience: 'api' | 'admin' = 'api',
): Promise<{ token: string; session: PlatformHumanSession }> {
  await db
    .insert(schema.platformLoginConnections)
    .values({ id: TEST_LOGIN_CONNECTION_ID, kind: 'github', enabled: true, active_revision: 1 })
    .onConflictDoNothing();
  const [account] = await db
    .select({ adminSessionGeneration: users.admin_session_generation })
    .from(users)
    .where(eq(users.id, user.id));
  const [session] = await db
    .insert(schema.platformHumanSessions)
    .values({
      id: crypto.randomUUID(),
      user_id: user.id,
      connection_id: TEST_LOGIN_CONNECTION_ID,
      generation: 1,
      audience,
      admin_session_generation: account?.adminSessionGeneration ?? null,
      expires_at: new Date(Date.now() + 30 * 24 * 3_600_000).toISOString(),
    })
    .returning();
  if (!session) {
    throw new Error('The test session was not created.');
  }
  const token = await issueSessionToken(db, session.id);
  if (!token) {
    throw new Error('The test session bearer was not issued.');
  }
  return { token, session };
}

/**
 * Sign in through `createHumanSession` as a completed login would, issuing the bearer at once.
 * `linkToken` is the account-link cookie a browser keeps after that sign-in.
 */
export async function startTestSession(
  db: Db,
  input: Parameters<typeof createHumanSession>[1],
): Promise<{ session: PlatformHumanSession; token: string; linkToken: string }> {
  const { session } = await createHumanSession(db, input);
  const token = await issueSessionToken(db, session.id);
  if (!token) {
    throw new Error('The test session bearer was not issued.');
  }
  const link = await createChildSession(db, session, 'link', 600, null);
  return { session, token, linkToken: link.token };
}

/** Establish a real revocable operator session, a child of a fresh sign-in, for integration requests. */
export async function createOperatorToken(db: Db, user: { id: string }): Promise<string> {
  const { session } = await createTestSession(db, user);
  const [account] = await db
    .select({ adminSessionGeneration: users.admin_session_generation })
    .from(users)
    .where(eq(users.id, user.id));
  const { token } = await createChildSession(
    db,
    session,
    'operator',
    3600,
    account?.adminSessionGeneration ?? null,
  );
  return token;
}

/** Sign an HS256 bearer under the test root key, as platforms before opaque tokens did. */
export function signLegacyTestJwt(
  claims: Readonly<Record<string, unknown>>,
  ttlSeconds = 3600,
): Promise<string> {
  return signLegacyJwt(claims, JWT_SECRET, { ttlSeconds });
}

/** A build's deploy credential, as the build executor receives it. */
export async function createTestBuildCredential(
  db: Db,
  input: Readonly<{ projectId: string; userId: string; buildId: string; ttlSeconds?: number }>,
): Promise<string> {
  const { token } = await issueProjectCredential(db, {
    projectId: input.projectId,
    issuedBy: input.userId,
    binding: { kind: 'build', buildId: input.buildId },
    expiresAt: new Date(Date.now() + (input.ttlSeconds ?? 900) * 1000),
  });
  return token;
}

/** A named CI credential, as `void project token create` issues it. */
export async function createTestCiCredential(
  db: Db,
  input: Readonly<{
    projectId: string;
    userId: string;
    name?: string;
    expiresAt?: Date;
    id?: string;
  }>,
): Promise<{ token: string; credential: ProjectCredential }> {
  return issueProjectCredential(db, {
    projectId: input.projectId,
    issuedBy: input.userId,
    binding: { kind: 'ci', name: input.name ?? 'ci' },
    expiresAt: input.expiresAt ?? new Date(Date.now() + 7 * 24 * 3_600_000),
    ...(input.id ? { id: input.id } : {}),
  });
}

/** The credential row a bearer names, or `undefined`. */
export async function readTestCredential(
  db: Db,
  token: string,
): Promise<ProjectCredential | undefined> {
  const [credential] = await db
    .select()
    .from(schema.projectCredentials)
    .where(eq(schema.projectCredentials.token_hash, await hashLoginProof(token)));
  return credential;
}

export async function seedOAuthNonce(db: Db, nonce: string): Promise<void> {
  await db.insert(oauthNonces).values({ nonce, expires_at: sql`now() + interval '600 seconds'` });
}

/** All cached members of an installation, newest verification first. */
export async function getTestGitHubInstallationMembers(
  db: Db,
  installationId: string,
): Promise<ReadonlyArray<GitHubInstallationMember>> {
  return db
    .select()
    .from(githubInstallationMembers)
    .where(eq(githubInstallationMembers.installation_id, installationId))
    .orderBy(desc(githubInstallationMembers.verified_at));
}

let userCounter = 0;

export async function createTestUser(
  db: Db,
  login = 'testuser',
  provider = 'github',
  providerId?: string,
  plan: PlanId = 'free',
  role: 'user' | 'admin' = 'user',
): Promise<{ id: string; login: string; jwt: string; adminJwt: string }> {
  const id = `user_test${++userCounter}`;
  const pid = providerId ?? String(10_000 + userCounter);
  await db.insert(users).values({
    id,
    provider,
    provider_id: pid,
    login,
    email: null,
    plan,
    role,
  });
  await db.insert(oauthAccounts).values({
    id: generateId('oa'),
    user_id: id,
    provider,
    provider_id: pid,
  });
  // Each field holds a real session bearer; the names predate opaque tokens.
  const { token: jwt } = await createTestSession(db, { id });
  const { token: adminJwt } = await createTestSession(db, { id }, 'admin');
  return { id, login, jwt, adminJwt };
}

let projectCounter = 0;

export async function createTestProject(
  db: Db,
  userId: string,
  slug?: string,
): Promise<{ id: string; slug: string }> {
  const n = ++projectCounter;
  const s = slug ?? `test-project-${n}`;
  // Same shape as generateId('proj'): internal routes reject any other id.
  const id = `proj_test${String(n).padStart(8, '0')}`;
  await db.insert(projects).values({ id, user_id: userId, slug: s });
  return { id, slug: s };
}

/** A preview project (as an OAuth client publishes one), routed under `preview:<slug>`. */
export async function createTestPreviewProject(
  db: Db,
  userId: string,
  slug: string,
): Promise<{ id: string; slug: string }> {
  const clientId = `client_${slug}`;
  await db.insert(schema.oauthClients).values({
    id: clientId,
    name: 'Preview client',
    operator: 'test',
    redirect_uris: [],
    scopes: [],
    secret_hash: 'unused',
  });
  const project = await createTestProject(db, userId, slug);
  await db
    .update(projects)
    .set({
      preview_client_id: clientId,
      preview_workspace_id: 'workspace-1',
      preview_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    })
    .where(eq(projects.id, project.id));
  return project;
}

export async function createTestBuild(
  db: Db,
  args: {
    projectId: string;
    userId: string;
    executor?: Build['executor'];
    commitSha?: string | null;
    branch?: string | null;
    githubRunId?: string | null;
    githubRunAttempt?: string | null;
    logsUrl?: string | null;
    instanceType?: string | null;
    status?: Build['status'];
  },
): Promise<Build> {
  const id = generateId('bld');
  const [row] = await db
    .insert(builds)
    .values({
      id,
      project_id: args.projectId,
      user_id: args.userId,
      executor: args.executor ?? 'container',
      status: args.status ?? 'queued',
      commit_sha: args.commitSha ?? null,
      branch: args.branch ?? null,
      github_run_id: args.githubRunId ?? null,
      github_run_attempt: args.githubRunAttempt ?? null,
      logs_url: args.logsUrl ?? null,
      instance_type: args.instanceType ?? null,
    })
    .returning();
  return row;
}

let deploymentCounter = 0;

export async function createTestDeployment(
  db: Db,
  projectId: string,
  status:
    | 'pending'
    | 'uploading'
    | 'migrating'
    | 'prerendering'
    | 'canceling'
    | 'live'
    | 'failed'
    | 'canceled' = 'live',
  source?: string,
  errorMessage?: string,
  options?: {
    cliVersion?: string | null;
    commit?: string | null;
    admissionProtocol?: number;
  },
): Promise<{ id: string }> {
  const n = ++deploymentCounter;
  const id = `dpl_test${n}`;
  // Mirror production semantics from `updateDeploymentStatus`:
  // `deployed_at` is stamped via `COALESCE(deployed_at, now())` on the
  // first transition to `live` and is never overwritten. Tests seeding
  // a deployment directly in `live` state need the same marker, otherwise
  // `getActivatedDeployments` won't see it.
  await db.insert(deployments).values({
    id,
    project_id: projectId,
    status,
    source: source ?? null,
    cli_version: options?.cliVersion ?? null,
    // The commit this deployment published, when the caller wants to exercise
    // the `deployments.commit == pushed SHA` freshness fallback (the supersede
    // rollback gate). Left null otherwise (container deploys record no commit).
    commit: options?.commit ?? null,
    error_message: errorMessage ?? null,
    admission_protocol: options?.admissionProtocol,
    // Production deploys always have a manifest set after `updateDeploymentManifest`
    // (post-parse). Test fixtures seeding rows directly need a non-null
    // manifest so they're counted by `countUserDeploymentsToday` (which
    // filters `manifest IS NOT NULL` to exclude precheck placeholders).
    manifest: JSON.stringify({ version: 3, bindings: {} }),
    deployed_at: status === 'live' ? sql`now()` : null,
  });
  if (status === 'live') {
    await db.update(projects).set({ active_deployment_id: id }).where(eq(projects.id, projectId));
  }
  return { id };
}

/**
 * What a CLI upload leaves behind: `POST /deploy/upload-urls` registers the
 * asset as a pending one-asset segment, then the CLI PUTs its bytes to
 * `assets/{projectId}/{hash}`, or under the approval's prefix for a publish
 * approval. Admission only accepts assets the database knows about, so an
 * object put straight into R2 is reported missing.
 */
export async function stageUploadedAsset(
  env: Pick<TestEnv, 'db' | 'STATIC_ASSETS_R2'>,
  projectId: string,
  hash: string,
  bytes: string | Uint8Array | ArrayBuffer,
  approvalId?: string,
): Promise<void> {
  const body = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  const size = body.byteLength;
  const key = legacyAssetKey(projectId, hash, approvalId);
  await registerPendingSegments(env.db, projectId, [{ key, size, assets: [{ hash, size }] }]);
  await env.STATIC_ASSETS_R2.put(key, body);
}

/** The object key a presigned R2 URL writes: its path after the bucket. */
export function presignedKey(url: string): string {
  return decodeURI(new URL(url).pathname).split('/').slice(2).join('/');
}

/**
 * PUT bytes to a presigned upload URL the way R2 answers it: the key comes from
 * the URL, every header the client must send is signed, a body that does not
 * match its `Content-MD5`, `x-amz-checksum-sha256` or `Content-Length` is
 * refused with 400 (BadDigest), and `If-None-Match: *` refuses an existing
 * key with 412. Returns the status and the key.
 */
export async function putPresigned(
  bucket: R2Bucket,
  upload: Readonly<{ url: string; headers: Readonly<Record<string, string>> }>,
  body: Uint8Array,
): Promise<Readonly<{ status: number; key: string }>> {
  const url = new URL(upload.url);
  const key = presignedKey(upload.url);
  const signed = new Set(url.searchParams.get('X-Amz-SignedHeaders')?.split(';'));
  const headers = new Map<string, string>();
  for (const [name, value] of Object.entries(upload.headers)) {
    if (!signed.has(name.toLowerCase())) {
      throw new Error(`${name} is not signed into ${upload.url}`);
    }
    headers.set(name.toLowerCase(), value);
  }
  const digest = (algorithm: string) => createHash(algorithm).update(body).digest('base64');
  const md5 = headers.get('content-md5');
  const sha256 = headers.get('x-amz-checksum-sha256');
  const length = headers.get('content-length');
  // Like R2, refuse a PUT that declares two checksums ("You can only specify
  // one non-default checksum at a time").
  if (md5 !== undefined && sha256 !== undefined) {
    return { status: 400, key };
  }
  if (
    (md5 !== undefined && md5 !== digest('md5')) ||
    (sha256 !== undefined && sha256 !== digest('sha256')) ||
    (length !== undefined && Number(length) !== body.byteLength)
  ) {
    return { status: 400, key };
  }
  if (headers.get('if-none-match') === '*' && (await bucket.head(key))) {
    return { status: 412, key };
  }
  await bucket.put(key, body);
  return { status: 200, key };
}

export async function createTestProjectSecret(
  db: Db,
  env: Pick<TestEnv, 'PROJECT_SECRET_KEYS_JSON' | 'PROJECT_SECRET_ACTIVE_KEY_VERSION'>,
  projectId: string,
  name: string,
  value: string,
  managedReason: string | null = null,
): Promise<void> {
  const encrypted = await encryptProjectSecret(env, projectId, name, value);
  await db
    .insert(projectSecrets)
    .values({
      id: generateId('psc'),
      project_id: projectId,
      name,
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv,
      key_version: encrypted.keyVersion,
      managed_reason: managedReason,
    })
    .onConflictDoUpdate({
      target: [projectSecrets.project_id, projectSecrets.name],
      set: {
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        key_version: encrypted.keyVersion,
        managed_reason: managedReason,
        updated_at: sql`now()`,
      },
    });
}

// --- Fetch mocking ---

export function cfSuccess(result: unknown): Response {
  return Response.json({ success: true, errors: [], result });
}

export function cfError(message: string, status = 400, code = 1000): Response {
  return Response.json({ success: false, errors: [{ code, message }] }, { status });
}

// ---------------------------------------------------------------------------
// Dispatch script / container application stateful mock infrastructure
// ---------------------------------------------------------------------------
//
// Sandbox-related integration tests need a mock fetch that can model:
//   - WfP dispatch namespace scripts that mint a stable namespace_id on first
//     PUT (when `metadata.migrations` declares `new_sqlite_classes`) and
//     PRESERVE that namespace_id on subsequent PUTs without migrations (the
//     wrangler migration_tag protocol).
//   - Container applications keyed by name with POST/PATCH/DELETE/GET. The
//     container POST also enforces the CF invariant that a given DO
//     namespace_id can only ever be bound to ONE container application
//     (CF code 1608 DURABLE_OBJECT_ALREADY_HAS_APPLICATION).
//   - Cross-script DO binding validation — CF rejects cross-script DO bindings
//     to dispatch namespace scripts; only same-script DO bindings work in
//     dispatch namespaces.
//   - Recording of CF call ordering so tests can assert PUT/POST sequencing.
//
// The state container is fresh per `mockCfApi()` call.
// ---------------------------------------------------------------------------

type SandboxMockHostScript = {
  /** wrangler-style migration_tag — present once `migrations` has been applied. */
  migration_tag?: string;
  /** className -> namespace_id (stable per-script-per-class). */
  classes: Map<string, string>;
  /** Most recent bindings list parsed from the multipart PUT body. */
  bindings: Array<{
    type: string;
    name?: string;
    class_name?: string;
    namespace_id?: string;
    script_name?: string;
    [key: string]: unknown;
  }>;
  /** Raw last-PUT metadata object. */
  metadata: Record<string, unknown>;
};

type SandboxMockContainerApp = {
  id: string;
  name: string;
  scheduling_policy?: string;
  configuration: { image?: string; instance_type?: string };
  max_instances: number;
  durable_objects: { namespace_id: string };
};

type SandboxMockState = {
  /** scriptName -> recorded dispatch namespace script state. */
  hostScripts: Map<string, SandboxMockHostScript>;
  /** appId -> recorded container application state. */
  containerApps: Map<string, SandboxMockContainerApp>;
  /** Structured ordered recording of every method-modifying call. */
  recordedCalls: Array<{ method: string; url: string; body?: string | undefined }>;
};

function createSandboxMockState(): SandboxMockState {
  return {
    hostScripts: new Map(),
    containerApps: new Map(),
    recordedCalls: [],
  };
}

/**
 * Worker uploads stream their multipart body. Parse the bytes the platform
 * actually sends and put the resulting FormData on `init.body`, so handlers
 * and later `mock.calls` assertions read the parts as they would read a
 * FormData body. A body stream that errors (a module failing its integrity
 * check) rejects here, as `fetch` would; the upload never reaches a handler.
 */
async function readStreamedMultipartBody(init: RequestInit): Promise<void> {
  const contentType = new Headers(init.headers).get('content-type') ?? '';
  if (!contentType.startsWith('multipart/form-data')) {
    return;
  }
  const form = await new Response(init.body, {
    headers: { 'content-type': contentType },
  }).formData();
  init.body = form;
}

function parseJsonObject(body: string | null): Record<string, unknown> | null {
  if (body === null) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function readJsonRequest(init: RequestInit | undefined): Record<string, unknown> | null {
  return parseJsonObject(typeof init?.body === 'string' ? init.body : null);
}

async function readJsonFormPart(
  init: RequestInit | undefined,
  name: string,
): Promise<Record<string, unknown> | null> {
  const part = init?.body instanceof FormData ? init.body.get(name) : null;
  return parseJsonObject(part instanceof Blob ? await part.text() : part);
}

/** Deterministic per script and class; like Cloudflare, a script deleted and created again gets new ids. */
function mintNamespaceId(scriptName: string, className: string, creation: number): string {
  return `ns_${scriptName}_${className}${creation > 1 ? `_${creation}` : ''}`;
}

function isMockWorkerBinding(value: unknown): value is SandboxMockHostScript['bindings'][number] {
  return (
    isRecord(value) &&
    typeof value.type === 'string' &&
    ['name', 'class_name', 'namespace_id', 'script_name'].every(
      (key) => value[key] === undefined || typeof value[key] === 'string',
    )
  );
}

function pushStringValues(into: Array<string>, src: unknown): void {
  if (!Array.isArray(src)) {
    return;
  }
  for (const c of src) {
    if (typeof c === 'string') {
      into.push(c);
    }
  }
}

function extractNewSqliteClasses(metadata: Record<string, unknown>): Array<string> {
  const migrations = metadata.migrations;
  const classes: Array<string> = [];
  // CF Workers Upload API shape: `{ new_tag, steps: [{ new_sqlite_classes, new_classes }] }`
  if (isRecord(migrations)) {
    pushStringValues(classes, migrations.new_sqlite_classes);
    pushStringValues(classes, migrations.new_classes);
  }
  // Wrangler config-array shape: `[{ tag, new_sqlite_classes }]`
  const steps = isRecord(migrations) ? migrations.steps : migrations;
  if (Array.isArray(steps)) {
    for (const step of steps) {
      if (isRecord(step)) {
        pushStringValues(classes, step.new_sqlite_classes);
        pushStringValues(classes, step.new_classes);
      }
    }
  }
  return classes;
}

function extractMigrationTag(metadata: Record<string, unknown>): string | undefined {
  const migrations = metadata.migrations;
  if (isRecord(migrations)) {
    if (typeof migrations.new_tag === 'string') {
      return migrations.new_tag;
    }
    if (typeof migrations.tag === 'string') {
      return migrations.tag;
    }
  }
  if (Array.isArray(migrations)) {
    // Wrangler config form — last `tag` wins.
    let tag: string | undefined;
    for (const step of migrations) {
      if (isRecord(step) && typeof step.tag === 'string') {
        tag = step.tag;
      }
    }
    return tag;
  }
  return undefined;
}

function parseScriptNameFromUrl(url: string): string | null {
  // .../workers/dispatch/namespaces/{ns}/scripts/{name}[/...]
  const m = /\/workers\/(?:dispatch\/namespaces\/[^/]+\/)?scripts\/([^/?#]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

function parseAppIdFromUrl(url: string): string | null {
  // .../containers/applications/{id}[/...]
  const m = /\/containers\/applications\/([^/?#]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

function parseAppNameQuery(url: string): string | null {
  try {
    const u = new URL(url);
    return u.searchParams.get('name');
  } catch {
    return null;
  }
}

/** The D1 Time Travel bookmark that `mockCfApi` answers unless a test sets its own. */
export const MOCK_D1_BOOKMARK = '00000085-0000024c-00004ef2-0a83ea2fceebc654';

export type CfApiMocks = {
  createD1: (url: string, init?: RequestInit) => Response;
  createKV: (url: string, init?: RequestInit) => Response;
  createR2: (url: string, init?: RequestInit) => Response;
  createHyperdrive: (url: string, init?: RequestInit) => Response;
  updateHyperdrive: (url: string, init?: RequestInit) => Response;
  listHyperdrive: (url: string, init?: RequestInit) => Response;
  createQueue: (url: string, init?: RequestInit) => Response;
  addQueueConsumer: (url: string, init?: RequestInit) => Response;
  listQueueConsumers: (url: string, init?: RequestInit) => Response;
  updateQueueConsumer: (url: string, init?: RequestInit) => Response;
  listWorkerBindings: (url: string, init?: RequestInit) => Response | Promise<Response>;
  deleteD1: (url: string, init?: RequestInit) => Response;
  deleteKV: (url: string, init?: RequestInit) => Response;
  deleteR2: (url: string, init?: RequestInit) => Response;
  deleteHyperdrive: (url: string, init?: RequestInit) => Response;
  deleteQueue: (url: string, init?: RequestInit) => Response;
  deleteWorker: (url: string, init?: RequestInit) => Response | Promise<Response>;
  queryD1: (url: string, init?: RequestInit) => Response | Promise<Response>;
  readD1Bookmark: (url: string, init?: RequestInit) => Response | Promise<Response>;
  restoreD1: (url: string, init?: RequestInit) => Response | Promise<Response>;
  uploadWorker: (url: string, init?: RequestInit) => Response | Promise<Response>;
  assetUploadSession: (url: string, init?: RequestInit) => Response | Promise<Response>;
  assetUpload: (url: string, init?: RequestInit) => Response | Promise<Response>;
  listWorkerSecrets: (url: string, init?: RequestInit) => Response | Promise<Response>;
  setWorkerSecret: (url: string, init?: RequestInit) => Response | Promise<Response>;
  deleteWorkerSecret: (url: string, init?: RequestInit) => Response | Promise<Response>;
  createCustomHostname: (url: string, init?: RequestInit) => Response | Promise<Response>;
  listCustomHostnames: (url: string, init?: RequestInit) => Response | Promise<Response>;
  getCustomHostname: (url: string, init?: RequestInit) => Response | Promise<Response>;
  patchCustomHostname: (url: string, init?: RequestInit) => Response | Promise<Response>;
  deleteCustomHostname: (url: string, init?: RequestInit) => Response | Promise<Response>;
  purgeCache: (url: string, init?: RequestInit) => Response | Promise<Response>;
  analyticsQuery: (url: string, init?: RequestInit) => Response | Promise<Response>;
  // CF Email Routing account-level destination-address API. Backs
  // `provisioning/email-routing.ts` (add / list / delete).
  addEmailDestination: (url: string, init?: RequestInit) => Response | Promise<Response>;
  listEmailDestinations: (url: string, init?: RequestInit) => Response | Promise<Response>;
  deleteEmailDestination: (url: string, init?: RequestInit) => Response | Promise<Response>;
  // Dispatch script / container-app endpoints. State-aware defaults are wired
  // up when overrides are not supplied. Tests can still override individually.
  getDispatchScript?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  patchScriptSettings?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  prepareContainerImage?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  createContainerApp?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  patchContainerApp?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  deleteContainerApp?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  getContainerApp?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  listContainerApps?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  postContainerAppRollout?: (url: string, init?: RequestInit) => Response | Promise<Response>;
};

const baseDefaultMocks: Omit<CfApiMocks, 'uploadWorker' | 'listWorkerBindings' | 'deleteWorker'> = {
  createD1: () => cfSuccess({ uuid: 'd1-test-uuid', name: 'test-db' }),
  createKV: () => cfSuccess({ id: 'kv-test-id', title: 'test-kv' }),
  createR2: () => cfSuccess({ name: 'test-bucket' }),
  createHyperdrive: () => cfSuccess({ id: 'hd-test-id', name: 'test-hyperdrive' }),
  updateHyperdrive: () => cfSuccess({ id: 'hd-test-id', name: 'test-hyperdrive' }),
  listHyperdrive: () => cfSuccess([]),
  createQueue: () =>
    cfSuccess({ queue_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', queue_name: 'test-queue' }),
  addQueueConsumer: () => cfSuccess({}),
  listQueueConsumers: () => cfSuccess([]),
  updateQueueConsumer: () => cfSuccess({}),
  deleteD1: () => cfSuccess(null),
  deleteKV: () => cfSuccess(null),
  deleteR2: () => cfSuccess(null),
  deleteHyperdrive: () => cfSuccess(null),
  deleteQueue: () => cfSuccess(null),
  queryD1: () => cfSuccess([{ results: [] }]),
  readD1Bookmark: () => cfSuccess({ bookmark: MOCK_D1_BOOKMARK }),
  restoreD1: () => cfSuccess({ previous_bookmark: MOCK_D1_BOOKMARK }),
  assetUploadSession: async (_url: string, init?: RequestInit) => {
    // Echo the manifest hashes so the mock bucket matches what the deploy
    // route computed.
    const manifest = readJsonRequest(init)?.manifest;
    if (isRecord(manifest)) {
      const hashes = new Set<string>();
      for (const entry of Object.values(manifest)) {
        if (isRecord(entry) && typeof entry.hash === 'string') {
          hashes.add(entry.hash);
        }
      }
      return cfSuccess({ jwt: 'test-asset-jwt', buckets: [[...hashes]] });
    }
    return cfSuccess({ jwt: 'test-asset-jwt', buckets: [['hash1']] });
  },
  assetUpload: () => cfSuccess({ jwt: 'test-completion-jwt' }),
  listWorkerSecrets: () => cfSuccess([]),
  setWorkerSecret: () => cfSuccess({}),
  deleteWorkerSecret: () => cfSuccess({}),
  createCustomHostname: () =>
    cfSuccess({
      id: 'ch-test-id',
      hostname: 'test.example.com',
      status: 'pending',
      ssl: {
        status: 'pending_validation',
        method: 'http',
        type: 'dv',
      },
      ownership_verification: {
        type: 'txt',
        name: '_cf-custom-hostname.test.example.com',
        value: 'test-ownership-token',
      },
    }),
  listCustomHostnames: () => cfSuccess([]),
  getCustomHostname: () =>
    cfSuccess({
      id: 'ch-test-id',
      hostname: 'test.example.com',
      status: 'pending',
      ssl: {
        status: 'pending_validation',
        method: 'http',
        type: 'dv',
      },
      ownership_verification: {
        type: 'txt',
        name: '_cf-custom-hostname.test.example.com',
        value: 'test-ownership-token',
      },
    }),
  patchCustomHostname: () =>
    cfSuccess({
      id: 'ch-test-id',
      hostname: 'test.example.com',
      status: 'pending',
      ssl: {
        status: 'pending_validation',
        method: 'http',
        type: 'dv',
      },
      ownership_verification: {
        type: 'txt',
        name: '_cf-custom-hostname.test.example.com',
        value: 'test-ownership-token',
      },
    }),
  deleteCustomHostname: () => cfSuccess(null),
  purgeCache: () => cfSuccess({ id: 'purge-test-id' }),
  analyticsQuery: () => Response.json({ data: [{ requests: 0, bandwidth_bytes: 0 }] }),
  // Fresh add: CF echoes the row back immediately with `verified: null` —
  // the recipient has been mailed a link but hasn't clicked it yet. The tag
  // is derived from the address so a test can predict it without capturing
  // the response.
  addEmailDestination: (_url: string, init?: RequestInit) => {
    const address = readJsonRequest(init)?.email;
    const email = typeof address === 'string' ? address : 'test@example.com';
    return cfSuccess({
      tag: `cf-tag-${email}`,
      email,
      verified: null,
      created: '2026-04-27T00:00:00Z',
      modified: '2026-04-27T00:00:00Z',
    });
  },
  // `listDestinations` paginates until a short page comes back, so an empty
  // array terminates after one request.
  listEmailDestinations: () => cfSuccess([]),
  deleteEmailDestination: (url: string) => {
    const tag = url.split('/').pop()?.split('?')[0] ?? 'unknown';
    return cfSuccess({ tag });
  },
};

/**
 * Mock fetch handle. The handle IS the `vi.fn()` (e.g. `fetchMock.mock.calls`),
 * with `state` / `seedHostScript` / `seedContainerApp` / `expectCallOrder`
 * attached for sandbox scenarios (dispatch namespace scripts + container apps).
 */
export type MockCfApiHandle = ReturnType<typeof vi.fn> & {
  /** Live state container — fresh per `mockCfApi()` call. */
  state: SandboxMockState;
  /**
   * Seed a dispatch namespace script directly into the mock state without
   * going through a real PUT. Useful for fixturing tests that assert the
   * cached-fast-path of a deploy or set up cross-script binding precondition.
   */
  seedHostScript(args: {
    scriptName: string;
    migrationTag?: string;
    classes?: Record<string, string>;
    bindings?: Array<Record<string, unknown>>;
    metadata?: Record<string, unknown>;
  }): SandboxMockHostScript;
  /**
   * Seed a container application directly into the mock state. The minted id
   * is `app_<name>` to match the create handler's id format.
   */
  seedContainerApp(args: {
    name: string;
    namespaceId: string;
    image?: string;
    instanceType?: string;
    maxInstances?: number;
  }): SandboxMockContainerApp;
  /**
   * Assert that a sequence of substrings appears (in order) in the recorded
   * call URLs. Each substring may be a plain URL fragment or an object with
   * `{ method, url }` for a stricter match.
   */
  expectCallOrder(...steps: Array<string | { method: string; url: string }>): void;
};

export function mockCfApi(overrides: Partial<CfApiMocks> = {}): MockCfApiHandle {
  const namespaceCreations = new Map<string, number>();
  const state = createSandboxMockState();

  // ------------------------------------------------------------------------
  // State-aware defaults (closure over `state`).
  // ------------------------------------------------------------------------

  // Default `uploadWorker` parses the multipart metadata, mints + preserves
  // namespace_ids, validates cross-script bindings, and records the script.
  const defaultUploadWorker = async (url: string, init?: RequestInit): Promise<Response> => {
    const scriptName = parseScriptNameFromUrl(url);
    if (!scriptName) {
      return new Response('ok', { status: 200 });
    }

    const metadata = await readJsonFormPart(init, 'metadata');
    if (!metadata) {
      // Opaque body (string or non-FormData): accept without recording state.
      // Tests that need state for these bodies install their own override.
      return new Response('ok', { status: 200 });
    }

    const bindings = metadata.bindings ?? [];
    if (!Array.isArray(bindings) || !bindings.every(isMockWorkerBinding)) {
      return cfError('metadata.bindings must contain valid Worker bindings', 400);
    }

    // Cross-script binding validation. CF empirically rejects ALL cross-script DO bindings between dispatch
    // namespace scripts, regardless of whether the target script exists or
    // declares the class as container-enabled. Reject unconditionally so any
    // future code that introduces cross-script DO bindings fails fast in CI
    // instead of shipping to production.
    for (const binding of bindings) {
      const refScript = binding.script_name;
      if (typeof refScript === 'string' && refScript !== scriptName) {
        return Response.json(
          {
            success: false,
            errors: [
              {
                code: 10_061,
                message: `Cannot create binding for class in script '${refScript}' that does not exist.`,
              },
            ],
          },
          { status: 400 },
        );
      }
    }

    // Resolve / mint namespace_ids for declared classes.
    const existing = state.hostScripts.get(scriptName);
    const declaredClasses = extractNewSqliteClasses(metadata);
    const newTag = extractMigrationTag(metadata);

    const classes: Map<string, string> = new Map(existing?.classes);
    for (const className of declaredClasses) {
      if (!classes.has(className)) {
        const key = `${scriptName} ${className}`;
        const creation = (namespaceCreations.get(key) ?? 0) + 1;
        namespaceCreations.set(key, creation);
        classes.set(className, mintNamespaceId(scriptName, className, creation));
      }
    }

    // Tag handling: declaring `migrations` advances the tag (or creates one);
    // omitting `migrations` preserves whatever tag was already there.
    const migrationTag = newTag ?? existing?.migration_tag;

    // Populate same-script DO bindings with their resolved namespace_id so
    // GET /bindings reflects what `findDurableObjectNamespaceId` reads.
    const persistedBindings = bindings.map((b) => {
      if (
        b.type === 'durable_object_namespace' &&
        typeof b.class_name === 'string' &&
        !b.script_name
      ) {
        const nsId = classes.get(b.class_name);
        if (nsId) {
          return { ...b, namespace_id: nsId };
        }
      }
      return b;
    });

    state.hostScripts.set(scriptName, {
      migration_tag: migrationTag,
      classes,
      bindings: persistedBindings,
      metadata,
    });

    return cfSuccess({});
  };

  // Default `listWorkerBindings` reads from state when the script has been
  // PUT through the stateful path; otherwise returns a proxy-token binding.
  const defaultListWorkerBindings = (url: string): Response => {
    const scriptName = parseScriptNameFromUrl(url);
    const script = scriptName ? state.hostScripts.get(scriptName) : undefined;
    if (script) {
      return cfSuccess(script.bindings);
    }
    if (scriptName?.startsWith('void-do-')) {
      return cfError('workers.api.error.script_not_found', 404, 10_007);
    }
    return cfSuccess([
      { type: 'plain_text', name: '__VOID_PROXY_TOKEN', text: 'mock-proxy-token' },
    ]);
  };

  // Default `deleteWorker` removes the script from state. Unknown scripts
  // also return 200 (idempotent delete); tests that need a 404 install an
  // override. Like Cloudflare, it refuses to delete a Worker that another
  // Worker's service binding still targets, unless the delete is forced.
  const defaultDeleteWorker = (url: string): Response => {
    const scriptName = parseScriptNameFromUrl(url);
    if (!scriptName) {
      return new Response('ok', { status: 200 });
    }
    const referrers = [...state.hostScripts].flatMap(([name, script]) =>
      name !== scriptName &&
      script.bindings.some(
        (binding) => binding.type === 'service' && binding.service === scriptName,
      )
        ? [`'${name}'`]
        : [],
    );
    if (referrers.length && new URL(url).searchParams.get('force') !== 'true') {
      return cfError(
        `Cannot delete service '${scriptName}' because it is still referenced by service bindings in Workers ${referrers.join(', ')}.`,
        400,
        10_142,
      );
    }
    state.hostScripts.delete(scriptName);
    return new Response('ok', { status: 200 });
  };

  // GET dispatch script — returns metadata including migration_tag.
  //
  // Matches the real CF API envelope:
  //   { success: true, result: { script: { id, migration_tag, ... } } }
  //
  // (See workers-sdk/packages/wrangler/src/durable.ts — wrangler reads
  // `result.script.migration_tag`, not `result.migration_tag`.)
  const defaultGetDispatchScript = (url: string): Response => {
    const scriptName = parseScriptNameFromUrl(url);
    const script = scriptName ? state.hostScripts.get(scriptName) : undefined;
    if (!script || !scriptName) {
      return Response.json(
        {
          success: false,
          errors: [{ code: 10_007, message: 'workers.api.error.script_not_found' }],
        },
        { status: 404 },
      );
    }
    return cfSuccess({
      script: {
        id: scriptName,
        migration_tag: script.migration_tag ?? null,
        ...script.metadata,
      },
    });
  };

  // PATCH dispatch script settings — the binding list replaces the stored one:
  // `inherit` keeps the stored binding of that name (unknown name → 400) and a
  // name left out is removed. Echoes the new bindings like Cloudflare does.
  const defaultPatchScriptSettings = async (url: string, init?: RequestInit): Promise<Response> => {
    const scriptName = parseScriptNameFromUrl(url);
    const script = scriptName ? state.hostScripts.get(scriptName) : undefined;
    if (!script) {
      return cfError('workers.api.error.script_not_found', 404, 10_007);
    }
    const settings = await readJsonFormPart(init, 'settings');
    if (!Array.isArray(settings?.bindings) || !settings.bindings.every(isMockWorkerBinding)) {
      return cfError('settings.bindings must contain valid Worker bindings', 400);
    }
    const bindings: SandboxMockHostScript['bindings'] = [];
    for (const binding of settings.bindings) {
      if (binding.type !== 'inherit') {
        bindings.push(binding);
        continue;
      }
      const stored = script.bindings.find((entry) => entry.name === binding.name);
      if (!stored) {
        return cfError(`cannot inherit unknown binding ${binding.name}`, 400);
      }
      bindings.push(stored);
    }
    script.bindings = bindings;
    return cfSuccess({ bindings });
  };

  // Container app handlers.
  const defaultListContainerApps = (url: string): Response => {
    const name = parseAppNameQuery(url);
    if (!name) {
      return cfSuccess(Array.from(state.containerApps.values()));
    }
    const app = Array.from(state.containerApps.values()).find((a) => a.name === name);
    return cfSuccess(app ? [app] : []);
  };

  const defaultGetContainerApp = (url: string): Response => {
    const id = parseAppIdFromUrl(url);
    if (!id || !state.containerApps.has(id)) {
      return Response.json(
        {
          success: false,
          errors: [{ code: 1000, message: 'container application not found' }],
        },
        { status: 404 },
      );
    }
    return cfSuccess(state.containerApps.get(id));
  };

  const defaultCreateContainerApp = async (_url: string, init?: RequestInit): Promise<Response> => {
    const body = readJsonRequest(init) ?? {};
    const name = typeof body.name === 'string' ? body.name : '';
    if (!name) {
      return Response.json(
        { success: false, errors: [{ code: 1000, message: 'name is required' }] },
        { status: 400 },
      );
    }
    const conflict = Array.from(state.containerApps.values()).find((a) => a.name === name);
    if (conflict) {
      return Response.json(
        { success: false, errors: [{ code: 1000, message: 'already exists' }] },
        { status: 409 },
      );
    }
    // CF rejects a 2nd container application bound to the same DO
    // namespace_id with code 1608 DURABLE_OBJECT_ALREADY_HAS_APPLICATION
    // (verified against the real CF API). Each deploy mints a fresh
    // namespace_id, so healthy code never hits this.
    const namespaceId = isRecord(body.durable_objects) ? body.durable_objects.namespace_id : null;
    if (typeof namespaceId === 'string' && namespaceId) {
      const namespaceConflict = Array.from(state.containerApps.values()).find(
        (a) => a.durable_objects.namespace_id === namespaceId,
      );
      if (namespaceConflict) {
        return Response.json(
          {
            success: false,
            errors: [
              {
                code: 1608,
                message: `DURABLE_OBJECT_ALREADY_HAS_APPLICATION: namespace_id ${namespaceId} is already bound to application ${namespaceConflict.name}`,
              },
            ],
          },
          { status: 400 },
        );
      }
    }
    const configuration = isRecord(body.configuration) ? body.configuration : {};
    const app: SandboxMockContainerApp = {
      id: `app_${name}`,
      name,
      scheduling_policy:
        typeof body.scheduling_policy === 'string' ? body.scheduling_policy : 'default',
      configuration: {
        image: typeof configuration.image === 'string' ? configuration.image : undefined,
        instance_type:
          typeof configuration.instance_type === 'string' ? configuration.instance_type : 'lite',
      },
      max_instances: typeof body.max_instances === 'number' ? body.max_instances : 20,
      durable_objects: { namespace_id: typeof namespaceId === 'string' ? namespaceId : '' },
    };
    state.containerApps.set(app.id, app);
    return cfSuccess(app);
  };

  const defaultPatchContainerApp = async (url: string, init?: RequestInit): Promise<Response> => {
    const id = parseAppIdFromUrl(url);
    const app = id ? state.containerApps.get(id) : undefined;
    if (!id || !app) {
      return Response.json(
        { success: false, errors: [{ code: 1000, message: 'not found' }] },
        { status: 404 },
      );
    }
    const body = readJsonRequest(init) ?? {};
    if (isRecord(body.configuration)) {
      const { image, instance_type } = body.configuration;
      app.configuration = {
        image: typeof image === 'string' ? image : app.configuration.image,
        instance_type:
          typeof instance_type === 'string' ? instance_type : app.configuration.instance_type,
      };
    }
    if (typeof body.max_instances === 'number') {
      app.max_instances = body.max_instances;
    }
    state.containerApps.set(id, app);
    return cfSuccess(app);
  };

  const defaultDeleteContainerApp = (url: string): Response => {
    const id = parseAppIdFromUrl(url);
    if (!id || !state.containerApps.has(id)) {
      return Response.json(
        { success: false, errors: [{ code: 1000, message: 'not found' }] },
        { status: 404 },
      );
    }
    state.containerApps.delete(id);
    return cfSuccess(null);
  };

  const defaultPostContainerAppRollout = (): Response => {
    return cfSuccess({ id: 'rollout-test-id' });
  };

  const mocks = {
    ...baseDefaultMocks,
    uploadWorker: defaultUploadWorker,
    listWorkerBindings: defaultListWorkerBindings,
    deleteWorker: defaultDeleteWorker,
    getDispatchScript: defaultGetDispatchScript,
    patchScriptSettings: defaultPatchScriptSettings,
    createContainerApp: defaultCreateContainerApp,
    patchContainerApp: defaultPatchContainerApp,
    deleteContainerApp: defaultDeleteContainerApp,
    getContainerApp: defaultGetContainerApp,
    listContainerApps: defaultListContainerApps,
    postContainerAppRollout: defaultPostContainerAppRollout,
    ...overrides,
  } satisfies CfApiMocks;

  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (init?.body instanceof ReadableStream) {
      await readStreamedMultipartBody(init);
    }

    // Record every call for ordering assertions. Non-string bodies are
    // summarized as `[FormData]` or `[binary]`.
    let bodySnapshot: string | undefined;
    if (init?.body !== undefined) {
      if (typeof init.body === 'string') {
        bodySnapshot = init.body;
      } else if (init.body instanceof FormData) {
        bodySnapshot = '[FormData]';
      } else {
        bodySnapshot = '[binary]';
      }
    }
    state.recordedCalls.push({ method, url, body: bodySnapshot });

    // Order matters: more specific patterns first.
    if (method === 'POST' && url.includes('/purge_cache')) {
      return mocks.purgeCache(url, init);
    }
    // CF Email Routing destinations. All three verbs share the
    // `/email/routing/addresses` prefix — DELETE and GET both land on
    // `/addresses/<tag>` or `/addresses?page=...`, POST on the bare
    // collection — so the method is the only disambiguator.
    if (url.includes('/email/routing/addresses')) {
      if (method === 'DELETE') {
        return mocks.deleteEmailDestination(url, init);
      }
      if (method === 'GET') {
        return mocks.listEmailDestinations(url, init);
      }
      if (method === 'POST') {
        return mocks.addEmailDestination(url, init);
      }
    }
    if (method === 'POST' && url.includes('/custom_hostnames')) {
      return mocks.createCustomHostname(url, init);
    }
    if (method === 'GET' && url.includes('/custom_hostnames?')) {
      return mocks.listCustomHostnames(url, init);
    }
    if (method === 'GET' && url.includes('/custom_hostnames/')) {
      return mocks.getCustomHostname(url, init);
    }
    if (method === 'PATCH' && url.includes('/custom_hostnames/')) {
      return mocks.patchCustomHostname(url, init);
    }
    if (method === 'DELETE' && url.includes('/custom_hostnames/')) {
      return mocks.deleteCustomHostname(url, init);
    }
    if (method === 'POST' && url.includes('/analytics_engine/sql')) {
      return mocks.analyticsQuery(url, init);
    }
    if (method === 'POST' && url.includes('/assets-upload-session')) {
      return mocks.assetUploadSession(url, init);
    }
    if (method === 'POST' && url.includes('/workers/assets/upload')) {
      return mocks.assetUpload(url, init);
    }
    if (method === 'GET' && url.includes('/hyperdrive/configs')) {
      return mocks.listHyperdrive(url, init);
    }
    if (method === 'POST' && url.includes('/hyperdrive/configs')) {
      return mocks.createHyperdrive(url, init);
    }
    if (method === 'PUT' && url.includes('/hyperdrive/configs/')) {
      return mocks.updateHyperdrive(url, init);
    }
    if (method === 'DELETE' && url.includes('/hyperdrive/configs/')) {
      return mocks.deleteHyperdrive(url, init);
    }

    if (method === 'POST' && url.endsWith('/containers/image-preparations')) {
      if (mocks.prepareContainerImage) {
        return mocks.prepareContainerImage(url, init);
      }
      const image = readJsonRequest(init)?.image;
      return typeof image === 'string'
        ? cfSuccess({ image, status: 'ready' })
        : cfError('image is required', 400);
    }

    // Container application endpoints (must come before the generic dispatch
    // worker matchers because both live under /accounts/{a}/...).
    if (
      method === 'POST' &&
      url.includes('/containers/applications/') &&
      url.endsWith('/rollouts')
    ) {
      return mocks.postContainerAppRollout(url, init);
    }
    if (method === 'PATCH' && url.includes('/containers/applications/')) {
      return mocks.patchContainerApp(url, init);
    }
    if (method === 'DELETE' && url.includes('/containers/applications/')) {
      return mocks.deleteContainerApp(url, init);
    }
    if (method === 'GET' && url.includes('/containers/applications/')) {
      return mocks.getContainerApp(url, init);
    }
    if (method === 'GET' && url.includes('/containers/applications')) {
      return mocks.listContainerApps(url, init);
    }
    if (method === 'POST' && url.includes('/containers/applications')) {
      return mocks.createContainerApp(url, init);
    }

    if (method === 'GET' && url.includes('/workers/dispatch/') && url.includes('/secrets')) {
      return mocks.listWorkerSecrets(url, init);
    }
    if (url.includes('/workers/scripts/')) {
      if (method === 'GET' && url.endsWith('/settings')) {
        const name = parseScriptNameFromUrl(url);
        const script = name ? state.hostScripts.get(name) : undefined;
        // Cloudflare accepts `props` on a service binding upload and applies
        // them at runtime, but never echoes them from `/settings`.
        return script
          ? cfSuccess({
              bindings: script.bindings.map((binding) => {
                if (binding.type !== 'service') {
                  return binding;
                }
                const { props: _props, ...rest } = binding;
                return { ...rest, environment: 'production' };
              }),
            })
          : Response.json(
              { success: false, errors: [{ code: 10_007, message: 'script not found' }] },
              { status: 404 },
            );
      }
      if (method === 'POST' && url.endsWith('/subdomain')) {
        return cfSuccess({ enabled: false });
      }
      if (method === 'PUT') {
        return mocks.uploadWorker(url, init);
      }
      if (method === 'DELETE') {
        return mocks.deleteWorker(url, init);
      }
    }
    if (method === 'PUT' && url.includes('/workers/dispatch/') && url.includes('/secrets')) {
      return mocks.setWorkerSecret(url, init);
    }
    if (method === 'DELETE' && url.includes('/workers/dispatch/') && url.includes('/secrets/')) {
      return mocks.deleteWorkerSecret(url, init);
    }
    if (method === 'GET' && url.includes('/workers/dispatch/') && url.includes('/bindings')) {
      return mocks.listWorkerBindings(url, init);
    }
    if (method === 'PATCH' && url.includes('/workers/dispatch/') && url.endsWith('/settings')) {
      return mocks.patchScriptSettings(url, init);
    }
    // GET on a dispatch script (no /bindings, no /secrets) — read the
    // script's metadata + migration_tag. Must come AFTER /bindings and
    // /secrets matches because those URLs share the prefix.
    if (
      method === 'GET' &&
      /\/workers\/dispatch\/namespaces\/[^/]+\/scripts\/[^/?#]+(?:[?#]|$)/.test(url)
    ) {
      return mocks.getDispatchScript(url, init);
    }
    if (method === 'DELETE' && url.includes('/workers/dispatch/')) {
      return mocks.deleteWorker(url, init);
    }
    if (method === 'PUT' && url.includes('/workers/dispatch/')) {
      return mocks.uploadWorker(url, init);
    }
    if (method === 'DELETE' && url.includes('/d1/database/')) {
      return mocks.deleteD1(url, init);
    }
    if (method === 'PUT' && url.includes('/d1/database/')) {
      return Response.json({ success: true, errors: [], result: {} });
    }
    if (method === 'DELETE' && url.includes('/storage/kv/namespaces/')) {
      return mocks.deleteKV(url, init);
    }
    if (method === 'DELETE' && url.includes('/r2/buckets/')) {
      return mocks.deleteR2(url, init);
    }
    if (method === 'POST' && url.includes('/d1/database/') && url.includes('/query')) {
      return mocks.queryD1(url, init);
    }
    if (method === 'GET' && url.includes('/time_travel/bookmark')) {
      return mocks.readD1Bookmark(url, init);
    }
    if (method === 'POST' && url.includes('/time_travel/restore')) {
      return mocks.restoreD1(url, init);
    }
    if (method === 'POST' && url.includes('/d1/database')) {
      return mocks.createD1(url, init);
    }
    if (method === 'POST' && url.includes('/storage/kv/namespaces')) {
      return mocks.createKV(url, init);
    }
    if (method === 'POST' && url.includes('/r2/buckets')) {
      return mocks.createR2(url, init);
    }
    if (method === 'POST' && url.includes('/queues/') && url.includes('/consumers')) {
      return mocks.addQueueConsumer(url, init);
    }
    if (method === 'GET' && url.includes('/queues/') && url.includes('/consumers')) {
      return mocks.listQueueConsumers(url, init);
    }
    if (method === 'PUT' && url.includes('/queues/') && url.includes('/consumers/')) {
      return mocks.updateQueueConsumer(url, init);
    }
    if (method === 'POST' && url.includes('/queues')) {
      return mocks.createQueue(url, init);
    }
    if (method === 'DELETE' && url.includes('/queues/')) {
      return mocks.deleteQueue(url, init);
    }

    throw new Error(`Unmocked fetch: ${method} ${url}`);
  });

  vi.stubGlobal('fetch', fn);

  const seedHostScript: MockCfApiHandle['seedHostScript'] = (args) => {
    const classes = new Map<string, string>();
    if (args.classes) {
      for (const [k, v] of Object.entries(args.classes)) {
        classes.set(k, v);
      }
    }
    const bindings = args.bindings ?? [];
    if (!bindings.every(isMockWorkerBinding)) {
      throw new Error(`Invalid fixture bindings for Worker '${args.scriptName}'`);
    }
    const script: SandboxMockHostScript = {
      migration_tag: args.migrationTag,
      classes,
      bindings,
      metadata: args.metadata ?? {},
    };
    state.hostScripts.set(args.scriptName, script);
    return script;
  };

  const seedContainerApp: MockCfApiHandle['seedContainerApp'] = (args) => {
    const app: SandboxMockContainerApp = {
      id: `app_${args.name}`,
      name: args.name,
      scheduling_policy: 'default',
      configuration: {
        image: args.image,
        instance_type: args.instanceType ?? 'lite',
      },
      max_instances: args.maxInstances ?? 20,
      durable_objects: { namespace_id: args.namespaceId },
    };
    state.containerApps.set(app.id, app);
    return app;
  };

  const expectCallOrder: MockCfApiHandle['expectCallOrder'] = (...steps) => {
    let cursor = 0;
    for (const step of steps) {
      const matchAt = state.recordedCalls.findIndex((c, i) => {
        if (i < cursor) {
          return false;
        }
        if (typeof step === 'string') {
          return c.url.includes(step);
        }
        return c.method === step.method && c.url.includes(step.url);
      });
      if (matchAt === -1) {
        const recorded = state.recordedCalls.map((c) => `${c.method} ${c.url}`).join('\n');
        const stepStr = typeof step === 'string' ? step : `${step.method} ${step.url}`;
        throw new Error(
          `expectCallOrder: did not find step "${stepStr}" after index ${cursor}.\nRecorded calls:\n${recorded}`,
        );
      }
      cursor = matchAt + 1;
    }
  };

  return Object.assign(fn, {
    state,
    seedHostScript,
    seedContainerApp,
    expectCallOrder,
  });
}

export async function readAllEvents(res: Response): Promise<Array<unknown>> {
  const text = await res.text();
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line): unknown => JSON.parse(line));
}

/**
 * Measures the asset bytes a deploy or Durable Object host restore holds at
 * once. The bytes of each R2 read are held until Cloudflare answers the last
 * upload request that carries them before the asset is read again, so an
 * upload that keeps bytes through a failed request counts them until its
 * retry. The upload session asks for each hash in its own bucket, and returns
 * the completion token only once every requested hash has arrived. With
 * `failFirstUpload`, the first request that carries a hash gets a 500.
 */
export function trackHeldAssetBytes(
  r2: R2Bucket,
  projectId: string,
  { failFirstUpload = false }: { failFirstUpload?: boolean } = {},
) {
  type Hold = { size: number; start: number; end?: number };
  const holds: Array<Hold> = [];
  const latest = new Map<string, Hold>();
  const attempted = new Set<string>();
  const uploaded = new Set<string>();
  let requested: ReadonlySet<string> | undefined;
  let clock = 0;
  let uploads = 0;
  const get = r2.get.bind(r2);
  vi.spyOn(r2, 'get').mockImplementation(async (key: string, options?: R2GetOptions) => {
    const object = await get(key, options);
    const asset =
      key.startsWith(`assets/${projectId}/`) ||
      (key.startsWith(`worker-bundles/${projectId}/`) && key.includes('/durable/assets/'));
    if (object && asset) {
      const hold = { size: object.size, start: clock++ };
      holds.push(hold);
      latest.set(key.slice(key.lastIndexOf('/') + 1), hold);
    }
    return object;
  });
  const outer = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/assets-upload-session')) {
      const response = await outer(input, init);
      const body = await response.json<{
        result: { jwt: string; buckets: Array<Array<string>> };
      }>();
      requested = new Set(body.result.buckets.flat());
      uploaded.clear();
      attempted.clear();
      return cfSuccess({ jwt: body.result.jwt, buckets: [...requested].map((hash) => [hash]) });
    }
    if (init?.method !== 'POST' || !url.includes('/workers/assets/upload')) {
      return outer(input, init);
    }
    const text = await new Response(init.body).text();
    uploads++;
    const hashes = [...text.matchAll(/; name="([^"]+)"/g)].map(([, hash]) => hash);
    const fail = failFirstUpload && hashes.some((hash) => !attempted.has(hash));
    const answered = clock++;
    for (const hash of hashes) {
      attempted.add(hash);
      const hold = latest.get(hash);
      if (hold) {
        hold.end = answered;
      }
      if (!fail) {
        uploaded.add(hash);
      }
    }
    if (fail) {
      return cfError('upload failed', 500);
    }
    const complete = requested !== undefined && [...requested].every((hash) => uploaded.has(hash));
    return cfSuccess(complete ? { jwt: 'test-completion-jwt' } : {});
  });
  return {
    get read() {
      return holds.reduce((total, hold) => total + hold.size, 0);
    },
    get uploads() {
      return uploads;
    },
    /** Bytes read that no upload request has carried. */
    get held() {
      return holds
        .filter((hold) => hold.end === undefined)
        .reduce((total, hold) => total + hold.size, 0);
    },
    get peak() {
      const changes = holds.flatMap((hold) => [
        { at: hold.start, by: hold.size },
        { at: hold.end ?? Infinity, by: -hold.size },
      ]);
      changes.sort((left, right) => left.at - right.at || left.by - right.by);
      let held = 0;
      let peak = 0;
      for (const change of changes) {
        held += change.by;
        peak = Math.max(peak, held);
      }
      return peak;
    },
  };
}

/** Runs every Cloudflare asset upload without waiting between retries. */
export function retryAssetUploadsAtOnce() {
  const upload = assets.uploadAssetBuckets;
  vi.spyOn(assets, 'uploadAssetBuckets').mockImplementation(
    (accountId, jwt, buckets, load, options) =>
      upload(accountId, jwt, buckets, load, { ...options, retryDelayMs: 0, gatewayDelayMs: 0 }),
  );
}
