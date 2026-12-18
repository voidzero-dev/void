import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  readCloudflareWorkerMigrationTag,
  VOID_SECRET_DRAFT_MESSAGE,
  VOID_SECRET_DRAFT_SOURCE,
} from '@void/deploy-cloudflare';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { executeCloudflareOperation } from '../../src/cli/cloudflare-executor.ts';
import type { CloudflareExecution } from '../../src/cli/cloudflare-executor.ts';
import { cloudflareOperationTimeoutMs } from '../../src/cli/cloudflare-operation-timeout.ts';
import {
  executeCloudflareD1Sql,
  importCloudflareD1Sql,
  readCloudflareD1Migrations,
  resolveCloudflareD1Context,
} from '../../src/cli/cloudflare-operations.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { createDefaultRunWrangler } from '../../src/cli/provision.ts';
import { output } from '../helpers/cf-version-fixture.ts';
import { isolateCloudflareSessionHome } from '../helpers/cloudflare-session.ts';
import { cleanups, listen, temporaryDirectory } from '../helpers/local-fixtures.ts';

const session = isolateCloudflareSessionHome();

type ApiCall = { method: string; path: string; body: string; headers: IncomingHttpHeaders };
type ApiReply = {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Answer after this long, on the test's timers. */
  delayMs?: number;
};

const ok = (result: unknown, extra: Record<string, unknown> = {}): ApiReply => ({
  body: { success: true, errors: [], messages: [], result, ...extra },
});
const refusal = (status: number, code: number, message: string): ApiReply => ({
  status,
  body: { success: false, errors: [{ code, message }], messages: [], result: null },
});

/**
 * A local Cloudflare API. `reply` answers each request by method and path, with `/client/v4`
 * removed; anything it leaves unanswered is a 404, which is never retried.
 */
async function startApi(reply: (call: ApiCall) => ApiReply | undefined) {
  const calls: Array<ApiCall> = [];
  const origin = await listen(
    createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
      }
      const call = {
        method: request.method ?? '',
        path: (request.url ?? '').replace(/^\/client\/v4/, ''),
        body,
        headers: request.headers,
      };
      calls.push(call);
      const answer = reply(call) ?? refusal(404, 7003, `Unscripted ${call.method} ${call.path}`);
      if (answer.delayMs) {
        await new Promise((resolveDelay) => {
          setTimeout(resolveDelay, answer.delayMs);
        });
      }
      response.writeHead(answer.status ?? 200, {
        'Content-Type': 'application/json',
        ...answer.headers,
      });
      response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
    }),
  );
  return {
    origin,
    base: `${origin}/client/v4`,
    calls,
    /** Method, path and JSON body of each call. */
    requests: () =>
      calls.map(({ method, path, body }) => ({
        method,
        path,
        ...(body ? { body: JSON.parse(body) as unknown } : {}),
      })),
  };
}

const ACCOUNT = '/accounts/test-account';

async function project(
  config: Record<string, unknown> = {},
): Promise<{ root: string; configPath: string }> {
  const root = await temporaryDirectory('void-cf-executor-');
  const configPath = join(root, 'wrangler.json');
  await writeFile(
    configPath,
    JSON.stringify({ name: 'test-worker', account_id: 'test-account', ...config }),
  );
  return { root, configPath };
}

function execute(
  operation: CloudflareOperation,
  api: { base: string },
  execution: Partial<CloudflareExecution> = {},
): Promise<CloudflareCommandResult> {
  return executeCloudflareOperation(operation, {
    root: session.project,
    accountId: 'test-account',
    apiBaseUrl: api.base,
    apiToken: 'synthetic-token',
    capture: true,
    ...execution,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dispatch', () => {
  it('runs a Worker operation in-process against the pinned Worker', async () => {
    const deployments = `${ACCOUNT}/workers/scripts/test-worker/deployments`;
    const api = await startApi(({ method, path }) =>
      method === 'GET' && path === deployments
        ? ok({ deployments: [{ id: 'deployment', versions: [] }] })
        : undefined,
    );
    const { configPath } = await project();

    const result = await execute({ type: 'deployments.list', configPath }, api);

    expect(result).toMatchObject({ status: 0, data: [{ id: 'deployment' }] });
    expect(api.requests()).toEqual([{ method: 'GET', path: deployments }]);
  });

  it('reads the Durable Object migration tag through the client, with CLOUDFLARE_API_HEADERS', async () => {
    vi.stubEnv('CLOUDFLARE_API_HEADERS', JSON.stringify({ 'X-Gateway': 'gateway-token' }));
    try {
      const scripts = `${ACCOUNT}/workers/scripts`;
      const api = await startApi(({ method, path }) =>
        method === 'GET' && path === scripts
          ? ok([
              { id: 'other-worker', migration_tag: 'v0' },
              { id: 'test-worker', migration_tag: 'v2' },
            ])
          : undefined,
      );
      const { root, configPath } = await project();

      // The deploy's lifecycle check runs this read through the same executor.
      const tag = await readCloudflareWorkerMigrationTag({
        runWrangler: (operation) => execute({ configPath, ...operation }, api, { root }),
        workerName: 'test-worker',
      });

      expect(tag).toBe('v2');
      expect(api.requests()).toEqual([{ method: 'GET', path: scripts }]);
      expect(api.calls[0].headers['x-gateway']).toBe('gateway-token');
      expect(api.calls[0].headers.authorization).toBe('Bearer synthetic-token');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports a refused Worker operation as a result with its code', async () => {
    const api = await startApi(() =>
      refusal(404, 10_007, 'This Worker does not exist on your account.'),
    );
    const { configPath } = await project();

    const result = await execute({ type: 'deployments.status', configPath }, api);

    expect(result).toMatchObject({ status: 1, errorCode: 10_007, failure: 'not-found' });
  });

  it("uploads the deploy's prepared Build Output", async () => {
    const api = await startApi(() => undefined);
    const { configPath } = await project();
    const prepared = await output();
    try {
      // The upload checks its target against the Build Output before sending anything.
      const result = await execute(
        { type: 'versions.upload', configPath, assetsDirectory: '/elsewhere' },
        api,
        { buildOutput: prepared },
      );
      expect(result).toMatchObject({
        status: 1,
        stderr: 'The Cloudflare version upload target changed.',
      });
      expect(api.requests()).toEqual([]);
    } finally {
      await prepared.dispose();
    }
  });

  it('runs an operation through the provision runner', async () => {
    const api = await startApi(({ path }) =>
      path === `${ACCOUNT}/d1/database?per_page=100&page=1` ? ok([{ name: 'db' }]) : undefined,
    );
    const run = createDefaultRunWrangler(session.project);
    const result = await run(
      { type: 'd1.list' },
      { accountId: 'test-account', apiBaseUrl: api.base, apiToken: 'synthetic-token' },
    );
    expect(result).toMatchObject({ status: 0, data: [{ name: 'db' }] });
  });
});

describe('deadline', () => {
  it('gives uploads and SQL longer than other operations', async () => {
    expect(cloudflareOperationTimeoutMs('versions.upload')).toBe(30 * 60 * 1000);
    expect(cloudflareOperationTimeoutMs('d1.import')).toBe(30 * 60 * 1000);
    expect(cloudflareOperationTimeoutMs('d1.migrations.apply')).toBe(30 * 60 * 1000);
    expect(cloudflareOperationTimeoutMs('d1.list')).toBe(10 * 60 * 1000);
    const api = await startApi(({ path }) =>
      path.startsWith(`${ACCOUNT}/d1/database`) ? ok([]) : undefined,
    );
    const { configPath } = await project({
      d1_databases: [{ binding: 'DB', database_id: 'db-id' }],
    });
    const timers = vi.spyOn(globalThis, 'setTimeout');

    await execute({ type: 'd1.list' }, api);
    await execute({ type: 'd1.execute', database: 'DB', configPath, sql: 'SELECT 1' }, api);

    const delays = timers.mock.calls.map((call) => call[1]);
    expect(delays).toContain(10 * 60 * 1000);
    expect(delays).toContain(30 * 60 * 1000);
  });

  it('stops an operation that outlives its limit and asks to verify a write', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // Every page is full and takes 50 seconds, so no single request times out.
      const page = Array.from({ length: 100 }, (_, index) => ({ name: `db-${index}` }));
      let requests = 0;
      vi.stubGlobal(
        'fetch',
        (_input: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((resolveResponse, rejectResponse) => {
            requests++;
            const answer = setTimeout(() => {
              resolveResponse(
                Response.json({ success: true, errors: [], messages: [], result: page }),
              );
            }, 50_000);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(answer);
              rejectResponse(init.signal?.reason);
            });
          }),
      );
      const pending = execute(
        { type: 'd1.list' },
        { base: 'https://api.cloudflare.test/client/v4' },
      );
      await vi.waitFor(() => expect(requests).toBeGreaterThan(0));
      for (let elapsed = 0; elapsed <= 10 * 60 * 1000; elapsed += 50_000) {
        await vi.advanceTimersByTimeAsync(50_000);
      }
      const result = await pending;

      expect(result.status).toBe(1);
      expect(result.error).toContain('d1.list after 10 minutes');
      expect(result.stderr).toContain(
        'Before retrying a write, verify whether Cloudflare already applied it.',
      );
      expect(requests).toBeGreaterThan(10);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  /**
   * A Cloudflare API whose every answer takes 50 seconds on the test's timers, under any
   * request's own limit, so only the operation's deadline can stop the work.
   */
  function slowCloudflare(answer: (body: Record<string, unknown>) => unknown) {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolveResponse, rejectResponse) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          sent.push(body);
          const timer = setTimeout(() => {
            resolveResponse(
              Response.json({ success: true, errors: [], messages: [], result: answer(body) }),
            );
          }, 50_000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            rejectResponse(init.signal?.reason);
          });
        }),
    );
    return sent;
  }

  it.each([
    {
      name: 'a D1 import that is still ingesting',
      operation: { type: 'd1.import', database: 'DB', file: 'seed.sql' },
      // D1 already has the file, so init starts the import and every poll says it is running.
      answer: () => ({ success: true, at_bookmark: 'import-bookmark', status: 'active' }),
    },
    {
      name: 'D1 migrations',
      operation: { type: 'd1.migrations.apply', database: 'DB' },
      answer: () => [{ results: [], success: true }],
    },
  ] as const)('sends no write after the deadline stops $name', async ({ operation, answer }) => {
    const { root, configPath } = await project({
      d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
    });
    await writeFile(join(root, 'seed.sql'), 'SELECT 1;\n');
    await mkdir(join(root, 'migrations'));
    for (let index = 1; index <= 60; index++) {
      const name = `${String(index).padStart(4, '0')}_step.sql`;
      await writeFile(join(root, 'migrations', name), `CREATE TABLE t${index} (id);`);
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const sent = slowCloudflare(answer);
      const pending = execute(
        { ...operation, configPath },
        { base: 'https://api.test/client/v4' },
        {
          root,
        },
      );
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      const atDeadline = sent.length;
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

      expect(atDeadline).toBeGreaterThan(10);
      expect(sent).toHaveLength(atDeadline);
      await expect(pending).resolves.toMatchObject({
        status: 1,
        error: expect.stringContaining(`${operation.type} after 30 minutes`),
      });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('marks a request cut off by its own deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const api = await startApi(() => ({ ...ok([]), delayMs: 120_000 }));
      const pending = execute({ type: 'd1.list' }, api);
      await vi.waitFor(() => expect(api.calls.length).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;

      expect(result.status).toBe(1);
      expect(result.error).toContain('Cloudflare API request timed out after 60 seconds');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('credentials and failures', () => {
  it('asks for a sign-in when there is no Cloudflare session, before any request', async () => {
    const api = await startApi(() => undefined);
    const result = await execute({ type: 'd1.list' }, api, { apiToken: undefined });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cloudflare authentication is required.');
    expect(api.calls).toEqual([]);
  });

  it.each([
    ['API token', { CLOUDFLARE_API_TOKEN: 'synthetic-token' }, 'Bearer synthetic-token', undefined],
    ['API token alias', { CF_API_TOKEN: 'synthetic-token' }, 'Bearer synthetic-token', undefined],
    [
      'Global API Key, which wins over an API token',
      {
        CLOUDFLARE_API_TOKEN: 'synthetic-token',
        CLOUDFLARE_API_KEY: 'synthetic-key',
        CLOUDFLARE_EMAIL: 'dev@example.test',
      },
      undefined,
      'synthetic-key',
    ],
    [
      'Global API Key aliases',
      { CF_API_KEY: 'synthetic-key', CF_EMAIL: 'dev@example.test' },
      undefined,
      'synthetic-key',
    ],
  ])('reads the account workers.dev subdomain with the %s', async (_, env, bearer, key) => {
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    const api = await startApi(({ path }) =>
      path === `${ACCOUNT}/workers/subdomain` ? ok({ subdomain: 'my-team' }) : undefined,
    );
    const result = await execute({ type: 'workers.subdomain.get' }, api, { apiToken: undefined });
    expect(result).toEqual({ status: 0, stdout: '', stderr: '', data: { subdomain: 'my-team' } });
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].headers.authorization).toBe(bearer);
    expect(api.calls[0].headers['x-auth-key']).toBe(key);
    expect(api.calls[0].headers['user-agent']).toBe('cf-cli/1.1.0');
  });

  it('sends a pinned operator token instead of the session credentials', async () => {
    vi.stubEnv('CLOUDFLARE_API_KEY', 'synthetic-key');
    vi.stubEnv('CLOUDFLARE_EMAIL', 'dev@example.test');
    const api = await startApi(() => ok({ subdomain: 'my-team' }));
    await execute({ type: 'workers.subdomain.get' }, api, { apiToken: 'selected-manager' });
    expect(api.calls[0].headers.authorization).toBe('Bearer selected-manager');
    expect(api.calls[0].headers['x-auth-key']).toBeUndefined();
  });

  it.each([
    { name: 'HTTP failure', reply: { status: 403, body: { success: false, errors: [] } } },
    {
      name: 'API failure',
      reply: { body: { success: false, errors: [], result: { subdomain: 'team' } } },
    },
    { name: 'missing subdomain', reply: ok({}) },
    { name: 'empty subdomain', reply: ok({ subdomain: ' ' }) },
    { name: 'invalid type', reply: ok({ subdomain: 42 }) },
  ])('rejects a subdomain lookup with $name', async ({ reply }) => {
    const api = await startApi(() => reply);
    const result = await execute({ type: 'workers.subdomain.get' }, api);
    expect(result.status).toBe(1);
    expect(result.data).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('synthetic-token');
  });

  it.each([
    [10_006, 'not-found'],
    [10_007, 'not-found'],
    [10_090, 'not-found'],
    [10_000, undefined],
  ] as const)('reports Cloudflare code %i with its reason', async (code, failure) => {
    const api = await startApi(() => refusal(404, code, 'The resource is unavailable.'));
    const result = await execute({ type: 'r2.bucket.info', name: 'assets' }, api);
    expect(result).toEqual({
      status: 1,
      stdout: '',
      stderr: `The resource is unavailable. [code: ${code}]\nGET /client/v4/accounts/test-account/r2/buckets/assets -> HTTP 404`,
      errorCode: code,
      ...(failure ? { failure } : {}),
      errors: [{ code, message: `The resource is unavailable. [code: ${code}]` }],
    });
  });

  it('writes the diagnostic of a failure to the terminal unless the caller captures it', async () => {
    const api = await startApi(() => refusal(403, 10_000, 'Authentication error'));
    const written: Array<string> = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    await execute({ type: 'r2.bucket.info', name: 'assets' }, api);
    expect(written).toEqual([]);
    await execute({ type: 'r2.bucket.info', name: 'assets' }, api, { capture: false });
    expect(written).toEqual([
      'Authentication error [code: 10000]\nGET /client/v4/accounts/test-account/r2/buckets/assets -> HTTP 403\n',
    ]);
  });

  it('reads the account from the config when the caller pins none', async () => {
    const { root, configPath } = await project({ account_id: 'config-account' });
    const api = await startApi(() => ok([]));
    const result = await execute({ type: 'containers.list', configPath }, api, {
      root,
      accountId: undefined,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(api.calls[0].path).toBe('/accounts/config-account/containers/applications');
  });
});

describe('auth', () => {
  it('returns a pinned operator token as the session bearer', async () => {
    const api = await startApi(() => undefined);
    await expect(
      execute({ type: 'auth.token' }, api, { apiToken: 'selected-manager' }),
    ).resolves.toEqual({
      status: 0,
      stdout: '',
      stderr: '',
      data: { type: 'api_token', token: 'selected-manager' },
    });
    expect(api.calls).toEqual([]);
  });

  it('reports a session without a bearer through the session module', async () => {
    const api = await startApi(() => undefined);
    const result = await execute({ type: 'auth.token' }, api, { apiToken: undefined });
    expect(result.status).toBe(1);
    expect(api.calls).toEqual([]);
  });
});

describe('account resources', () => {
  it.each([undefined, 'apac'] as const)(
    'creates an R2 bucket with location hint %s and records its binding',
    async (locationHint) => {
      const { root, configPath } = await project();
      const api = await startApi(({ method, path }) =>
        method === 'POST' && path === `${ACCOUNT}/r2/buckets` ? ok({ name: 'assets' }) : undefined,
      );
      const result = await execute(
        { type: 'r2.bucket.create', name: 'assets', binding: 'BUCKET', configPath, locationHint },
        api,
        { root },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(api.requests()).toEqual([
        {
          method: 'POST',
          path: `${ACCOUNT}/r2/buckets`,
          body: {
            name: 'assets',
            ...(locationHint ? { locationHint } : {}),
            storageClass: 'Standard',
          },
        },
      ]);
      expect(JSON.parse(await readFile(configPath, 'utf8')).r2_buckets).toEqual([
        { binding: 'BUCKET', bucket_name: 'assets' },
      ]);
    },
  );

  it('creates a D1 database and KV namespace and records their IDs', async () => {
    const { root, configPath } = await project({ kv_namespaces: [{ binding: 'KV', id: 'old' }] });
    const api = await startApi(({ method, path }) => {
      if (method === 'POST' && path === `${ACCOUNT}/d1/database`) {
        return ok({ uuid: 'database-id', name: 'db' });
      }
      if (method === 'POST' && path === `${ACCOUNT}/storage/kv/namespaces`) {
        return ok({ id: 'namespace-id', title: 'cache' });
      }
      return undefined;
    });
    const d1 = await execute({ type: 'd1.create', name: 'db', binding: 'DB', configPath }, api, {
      root,
    });
    const kv = await execute(
      { type: 'kv.namespace.create', name: 'cache', binding: 'KV', configPath },
      api,
      { root },
    );
    expect(d1).toMatchObject({ status: 0, data: { uuid: 'database-id' } });
    expect(kv).toMatchObject({ status: 0, data: { id: 'namespace-id' } });
    expect(api.requests()).toEqual([
      { method: 'POST', path: `${ACCOUNT}/d1/database`, body: { name: 'db' } },
      { method: 'POST', path: `${ACCOUNT}/storage/kv/namespaces`, body: { title: 'cache' } },
    ]);
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    expect(config.d1_databases).toEqual([
      { binding: 'DB', database_name: 'db', database_id: 'database-id' },
    ]);
    expect(config.kv_namespaces).toEqual([{ binding: 'KV', id: 'namespace-id' }]);
  });

  it('lists KV namespaces and D1 databases beyond the first page', async () => {
    const page = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}` }));
    const api = await startApi(({ path }) => {
      const url = new URL(path, 'http://api.test');
      const number = Number(url.searchParams.get('page'));
      const count = number === 1 ? 100 : 1;
      if (url.pathname === `${ACCOUNT}/storage/kv/namespaces`) {
        return ok(page(`kv${number}`, count), {
          result_info: { page: number, per_page: 100, total_pages: 2, count },
        });
      }
      if (url.pathname === `${ACCOUNT}/d1/database`) {
        return ok(page(`d1${number}`, count), {
          result_info: { page: number, per_page: 100, total_pages: 2, count },
        });
      }
      return undefined;
    });
    const kv = await execute({ type: 'kv.namespace.list' }, api);
    const d1 = await execute({ type: 'd1.list' }, api);
    expect(kv.data).toHaveLength(101);
    expect(d1.data).toHaveLength(101);
    expect(api.calls.map(({ path }) => path)).toEqual([
      `${ACCOUNT}/storage/kv/namespaces?order=id&direction=asc&per_page=100&page=1`,
      `${ACCOUNT}/storage/kv/namespaces?order=id&direction=asc&per_page=100&page=2`,
      `${ACCOUNT}/d1/database?per_page=100&page=1`,
      `${ACCOUNT}/d1/database?per_page=100&page=2`,
    ]);
  });

  it('finds a D1 database by name and reports a missing one as not found', async () => {
    const api = await startApi(() =>
      ok([{ name: 'db', uuid: 'database-id' }], { result_info: { page: 1, total_pages: 1 } }),
    );
    await expect(execute({ type: 'd1.info', name: 'db' }, api)).resolves.toMatchObject({
      status: 0,
      data: { uuid: 'database-id' },
    });
    await expect(execute({ type: 'd1.info', name: 'other' }, api)).resolves.toMatchObject({
      status: 1,
      failure: 'not-found',
    });
  });

  it.each([true, false])('creates Hyperdrive through the API (accepted=%s)', async (accepted) => {
    const { root, configPath } = await project();
    const password = 'synthetic-password';
    const api = await startApi(() =>
      accepted
        ? ok({ id: 'test-hyperdrive' })
        : {
            status: 400,
            body: { success: false, errors: [{ code: 2000, message: `Bad ${password}` }] },
          },
    );
    const result = await execute(
      { type: 'hyperdrive.create', name: 'test-config', binding: 'DB', configPath },
      api,
      { root, input: `postgres://user:${password}@database.example.test/test-db` },
    );
    expect(api.requests()).toEqual([
      {
        method: 'POST',
        path: `${ACCOUNT}/hyperdrive/configs`,
        body: {
          name: 'test-config',
          origin: {
            host: 'database.example.test',
            port: 5432,
            database: 'test-db',
            scheme: 'postgres',
            user: 'user',
            password,
          },
        },
      },
    ]);
    expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
    expect(JSON.stringify(result)).not.toContain(password);
    expect(JSON.parse(await readFile(configPath, 'utf8')).hyperdrive).toEqual(
      accepted ? [{ binding: 'DB', id: 'test-hyperdrive' }] : undefined,
    );
  });

  it('deletes a Preview and reads its error code', async () => {
    const { root, configPath } = await project();
    const api = await startApi(() => refusal(404, 10_025, 'Preview not found'));
    const result = await execute(
      { type: 'previews.delete', configPath, workerName: 'test-worker', previewName: 'pr-64' },
      api,
      { root },
    );
    expect(result).toMatchObject({ status: 1, errorCode: 10_025 });
    expect(api.requests()).toEqual([
      { method: 'DELETE', path: `${ACCOUNT}/workers/workers/test-worker/previews/pr-64` },
    ]);
  });
});

describe('Queues', () => {
  const queuePages = (pages: Array<Array<Record<string, unknown>>>) => (call: ApiCall) => {
    const url = new URL(call.path, 'http://api.test');
    if (url.pathname !== `${ACCOUNT}/queues` || call.method !== 'GET') {
      return undefined;
    }
    const page = Number(url.searchParams.get('page'));
    return ok(pages[page - 1], { result_info: { page, total_pages: pages.length } });
  };

  it('finds an existing Queue beyond the first page with its consumers', async () => {
    const api = await startApi(
      queuePages([
        [{ queue_id: 'q1', queue_name: 'first' }],
        [
          {
            queue_id: 'q2',
            queue_name: 'jobs',
            consumers: [{ script_name: 'test-worker' }, { type: 'http_pull' }],
          },
        ],
      ]),
    );
    const result = await execute({ type: 'queues.info', name: 'jobs' }, api);
    expect(result).toMatchObject({
      status: 0,
      data: { id: 'q2', name: 'jobs', consumers: ['test-worker', null] },
    });
    await expect(execute({ type: 'queues.info', name: 'missing' }, api)).resolves.toMatchObject({
      status: 1,
      failure: 'not-found',
    });
  });

  it('creates a Queue by name', async () => {
    const api = await startApi(() => ok({ queue_id: 'q1', queue_name: 'jobs' }));
    await expect(execute({ type: 'queues.create', name: 'jobs' }, api)).resolves.toMatchObject({
      status: 0,
      data: { queue_id: 'q1' },
    });
    expect(api.requests()).toEqual([
      { method: 'POST', path: `${ACCOUNT}/queues`, body: { queue_name: 'jobs' } },
    ]);
  });

  it('removes only the consumer of this Worker, whatever its ID looks like', async () => {
    const pages = queuePages([[{ queue_id: 'q1', queue_name: 'jobs' }]]);
    const api = await startApi((call) => {
      if (call.path === `${ACCOUNT}/queues/q1/consumers`) {
        return ok([
          { consumer_id: '--help', script_name: 'test-worker', type: 'worker' },
          { consumer_id: 'other', script: 'other-worker' },
        ]);
      }
      if (call.method === 'DELETE') {
        return ok(null);
      }
      return pages(call);
    });
    const result = await execute(
      { type: 'queues.consumer.remove', queueName: 'jobs', workerName: 'test-worker' },
      api,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(api.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET ${ACCOUNT}/queues?page=1`,
      `GET ${ACCOUNT}/queues/q1/consumers`,
      `DELETE ${ACCOUNT}/queues/q1/consumers/--help`,
    ]);
  });

  it.each([
    [{ consumer_id: 'a', script_name: 'test-worker', script: 'other' }],
    [
      { consumer_id: 'a', script_name: 'test-worker' },
      { consumer_id: 'b', script: 'test-worker' },
    ],
    [{ consumer_id: 'a', type: 'worker' }],
  ])('refuses an ambiguous consumer identity without deleting: %j', async (...consumers) => {
    const pages = queuePages([[{ queue_id: 'q1', queue_name: 'jobs' }]]);
    const api = await startApi((call) =>
      call.path === `${ACCOUNT}/queues/q1/consumers` ? ok(consumers) : pages(call),
    );
    const result = await execute(
      { type: 'queues.consumer.remove', queueName: 'jobs', workerName: 'test-worker' },
      api,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Queue consumer Worker identity is ambiguous.');
    expect(api.calls.some(({ method }) => method === 'DELETE')).toBe(false);
  });

  it('refuses incomplete Queue pagination', async () => {
    const api = await startApi(() => ok([], { result_info: { page: 2, total_pages: 1 } }));
    const result = await execute({ type: 'queues.info', name: 'jobs' }, api);
    expect(result.stderr).toBe('Cloudflare returned incomplete Queue pagination.');
  });
});

describe('D1', () => {
  const database = { d1_databases: [{ binding: 'DB', database_id: 'test-database' }] };
  const QUERY = `${ACCOUNT}/d1/database/test-database/query`;

  function d1Context(root: string, api: { base: string }) {
    return resolveCloudflareD1Context(root, 'DB', (operation) => execute(operation, api, { root }));
  }

  it('returns D1 query rows for SQL that starts with a comment, with CRLF made LF', async () => {
    const { root } = await project(database);
    const api = await startApi(() => ok([{ results: [{ answer: 42 }], success: true, meta: {} }]));
    const sql = "-- comment\r\nSELECT 42 AS answer, 'a\r\nb' AS text;";
    await expect(executeCloudflareD1Sql(d1Context(root, api), sql)).resolves.toEqual([
      { answer: 42 },
    ]);
    expect(api.requests()).toEqual([
      {
        method: 'POST',
        path: QUERY,
        body: { sql: "-- comment\nSELECT 42 AS answer, 'a\r\nb' AS text;" },
      },
    ]);
  });

  it('sends a large query in one request instead of a file', async () => {
    const { root } = await project(database);
    const api = await startApi(() => ok([{ results: [{ answer: 42 }], success: true }]));
    const sql = '/*' + 'synthetic comment '.repeat(150_000) + '*/ SELECT 42 AS answer;';
    await expect(executeCloudflareD1Sql(d1Context(root, api), sql)).resolves.toEqual([
      { answer: 42 },
    ]);
    expect(api.requests()).toEqual([{ method: 'POST', path: QUERY, body: { sql } }]);
  });

  it('reads a D1 SQL file relative to the working directory', async () => {
    const { root, configPath } = await project(database);
    await writeFile(join(root, 'seed.sql'), 'SELECT 1;\r\n');
    const api = await startApi(() => ok([{ results: [], success: true }]));
    const result = await execute(
      { type: 'd1.execute', database: 'DB', file: 'seed.sql', configPath },
      api,
      { root },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(api.requests()).toEqual([{ method: 'POST', path: QUERY, body: { sql: 'SELECT 1;\n' } }]);
  });

  it('reports a failed query with its code and treats a missing migration table as none applied', async () => {
    const { root, configPath } = await project(database);
    const api = await startApi(() => refusal(400, 7500, 'no such table: d1_migrations'));
    const result = await execute(
      { type: 'd1.execute', database: 'DB', sql: 'SELECT name FROM d1_migrations', configPath },
      api,
      { root },
    );
    expect(result).toMatchObject({
      status: 1,
      errorCode: 7500,
      stderr: expect.stringMatching(
        /^no such table: d1_migrations \[code: 7500\]\nPOST \S+\/query -> HTTP 400$/,
      ),
    });
    await expect(readCloudflareD1Migrations(d1Context(root, api))).resolves.toEqual([]);
  });

  it('lists and applies migrations from a custom directory, table and pattern', async () => {
    const { root, configPath } = await project({
      d1_databases: [
        {
          binding: 'DB',
          database_id: 'test-database',
          migrations_dir: 'db/changes',
          migrations_table: 'applied',
          migrations_pattern: 'db/changes/*.up.sql',
        },
      ],
    });
    await mkdir(join(root, 'db', 'changes'), { recursive: true });
    await writeFile(join(root, 'db', 'changes', '0001_init.up.sql'), 'CREATE TABLE a (id);');
    await writeFile(join(root, 'db', 'changes', '0002_more.up.sql'), 'CREATE TABLE b (id);');
    await writeFile(join(root, 'db', 'changes', 'notes.sql'), 'not a migration');
    const api = await startApi(({ body }) =>
      ok([
        {
          results: String(body).includes('SELECT *') ? [{ name: '0001_init.up.sql' }] : [],
          success: true,
        },
      ]),
    );
    const listed = await execute({ type: 'd1.migrations.list', database: 'DB', configPath }, api, {
      root,
    });
    expect(listed, listed.stderr).toMatchObject({
      status: 0,
      data: { pending: ['0002_more.up.sql'] },
    });
    const applied = await execute(
      { type: 'd1.migrations.apply', database: 'DB', configPath },
      api,
      { root },
    );
    expect(applied.status, applied.stderr).toBe(0);
    const sql = api.requests().map(({ body }) => (body as { sql: string }).sql);
    expect(sql.at(-1)).toContain('CREATE TABLE b (id);');
    expect(sql.at(-1)).toContain(`INSERT INTO "applied" (name)\nvalues ('0002_more.up.sql');`);
    expect(sql.some((statement) => statement.includes('notes.sql'))).toBe(false);
  });

  it('sends one Authorization on a D1 import when CLOUDFLARE_API_HEADERS replaces it', async () => {
    vi.stubEnv('CLOUDFLARE_API_HEADERS', JSON.stringify({ Authorization: 'Bearer gateway-token' }));
    try {
      const { root } = await project(database);
      const api = await startApi(() =>
        ok({ success: true, at_bookmark: 'cached', status: 'complete' }),
      );
      await expect(
        importCloudflareD1Sql(d1Context(root, api), 'SELECT 1;\n'),
      ).resolves.toBeUndefined();
      expect(api.calls.map(({ headers }) => headers.authorization)).toEqual([
        'Bearer gateway-token',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('imports large D1 SQL through the import API without sending credentials to the upload', async () => {
    const { root } = await project(database);
    const sql = "INSERT INTO messages (text) VALUES ('" + 'synthetic data '.repeat(40) + "');\n";
    const contents = sql.repeat(4096);
    const etag = createHash('md5').update(contents).digest('hex');
    let uploaded = '';
    let uploadAuthorization: string | undefined;
    const upload = await listen(
      createServer(async (request, response) => {
        uploadAuthorization = request.headers.authorization;
        for await (const chunk of request) {
          uploaded += chunk;
        }
        response.setHeader('etag', `"${etag}"`);
        response.end();
      }),
    );
    const api = await startApi(({ body }) => {
      const input = JSON.parse(body) as { action: string };
      return ok(
        input.action === 'init'
          ? { filename: 'upload.sql', upload_url: `${upload}/upload` }
          : input.action === 'ingest'
            ? { success: true, at_bookmark: 'import-bookmark', status: 'active' }
            : { success: true, status: 'complete', result: { num_queries: 4096 } },
      );
    });
    await expect(importCloudflareD1Sql(d1Context(root, api), contents)).resolves.toBeUndefined();
    expect(uploaded).toBe(contents);
    expect(uploadAuthorization).toBeUndefined();
    const importPath = `${ACCOUNT}/d1/database/test-database/import`;
    expect(api.requests()).toEqual([
      { method: 'POST', path: importPath, body: { action: 'init', etag } },
      {
        method: 'POST',
        path: importPath,
        body: { action: 'ingest', etag, filename: 'upload.sql' },
      },
      {
        method: 'POST',
        path: importPath,
        body: { action: 'poll', current_bookmark: 'import-bookmark' },
      },
    ]);
    expect(api.calls[0].headers.authorization).toBe('Bearer synthetic-token');
  });

  const bookmark = '00000085-0000024c-00004ef1-1b94fb3fdffcd765ef1751d533cf5764';
  const restored = '00000085-0000024c-00004ef3-2ca50c40e00de876f02862e644d08875';
  const TIME_TRAVEL = `${ACCOUNT}/d1/database/test-database/time_travel`;

  it('takes a Time Travel bookmark and refuses a malformed one', async () => {
    const { root, configPath } = await project(database);
    let reply = bookmark;
    const api = await startApi(() => ok({ bookmark: reply }));
    const operation = { type: 'd1.time-travel.bookmark', database: 'DB', configPath } as const;
    await expect(execute(operation, api, { root })).resolves.toMatchObject({
      status: 0,
      data: { bookmark },
    });
    expect(api.calls[0]).toMatchObject({ method: 'GET', path: `${TIME_TRAVEL}/bookmark` });
    reply = '00000085-0000024c; rm -rf ~';
    await expect(execute(operation, api, { root })).resolves.toMatchObject({
      status: 1,
      stderr: 'D1 Time Travel bookmark was malformed.',
    });
  });

  it.each([
    [{ bookmark: restored }, { previous_bookmark: bookmark }, { previousBookmark: bookmark }],
    [{ timestamp: '2026-01-01T00:00:00Z' }, { previous_bookmark: 'a b;rm' }, {}],
    [{ timestamp: '2026-01-01T00:00:00Z' }, null, {}],
  ])('restores to %j and returns the bookmark that undoes it', async (target, reply, data) => {
    const { root, configPath } = await project(database);
    const api = await startApi(() => ok(reply));
    const result = await execute(
      { type: 'd1.time-travel.restore', database: 'DB', target, configPath },
      api,
      { root },
    );
    expect(result).toEqual({ status: 0, stdout: '', stderr: '', data });
    const query = new URLSearchParams(target).toString();
    expect(api.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `POST ${TIME_TRAVEL}/restore?${query}`,
    ]);
  });

  it('reports a failed restore with its reason and no data', async () => {
    const { root, configPath } = await project(database);
    const api = await startApi(() => refusal(400, 7400, 'Bookmark is too old.'));
    const result = await execute(
      { type: 'd1.time-travel.restore', database: 'DB', target: { bookmark }, configPath },
      api,
      { root },
    );
    expect(result).toMatchObject({
      status: 1,
      stderr: expect.stringMatching(
        /^Bookmark is too old\. \[code: 7400\]\nPOST \S+\/restore -> HTTP 400$/,
      ),
    });
    expect(result.data).toBeUndefined();
  });
});

describe('Email', () => {
  const zones = (names: Record<string, string>) => (call: ApiCall) => {
    const url = new URL(call.path, 'http://api.test');
    if (url.pathname !== '/zones') {
      return undefined;
    }
    expect(url.searchParams.get('account.id')).toBe('test-account');
    const name = url.searchParams.get('name') ?? '';
    return ok(names[name] ? [{ id: names[name], name }] : []);
  };
  const settings = { name: 'acme.com', enabled: true, status: 'ready', tag: 'zone-tag' };

  it('reads Email Routing settings, or null for a domain that is not a zone', async () => {
    const zone = zones({ 'acme.com': 'zone-1' });
    const api = await startApi((call) =>
      call.path === '/zones/zone-1/email/routing' ? ok(settings) : zone(call),
    );
    await expect(
      execute({ type: 'email.routing.settings', domain: 'ACME.com' }, api),
    ).resolves.toMatchObject({ status: 0, data: settings });
    await expect(
      execute({ type: 'email.routing.settings', domain: 'mail.acme.com' }, api),
    ).resolves.toEqual({ status: 0, stdout: '', stderr: '', data: null });
  });

  it('enables Email Routing and lists every rule page', async () => {
    const zone = zones({ 'acme.com': 'zone-1' });
    const rules = Array.from({ length: 100 }, (_, index) => ({ id: `rule-${index}` }));
    const api = await startApi((call) => {
      const url = new URL(call.path, 'http://api.test');
      if (url.pathname === '/zones/zone-1/email/routing/dns') {
        return ok(settings);
      }
      if (url.pathname === '/zones/zone-1/email/routing/rules') {
        const page = Number(url.searchParams.get('page'));
        return ok(page === 1 ? rules : [{ id: 'catch-all' }], {
          result_info: { page, per_page: 100, total_pages: 2 },
        });
      }
      return zone(call);
    });
    await expect(
      execute({ type: 'email.routing.enable', domain: 'acme.com' }, api),
    ).resolves.toMatchObject({ status: 0, data: settings });
    const listed = await execute({ type: 'email.routing.rules.list', domain: 'acme.com' }, api);
    expect(listed.data).toEqual([...rules, { id: 'catch-all' }]);
    expect(api.requests().find(({ method }) => method === 'POST')).toEqual({
      method: 'POST',
      path: '/zones/zone-1/email/routing/dns',
      body: { name: 'acme.com' },
    });
    await expect(
      execute({ type: 'email.routing.enable', domain: 'other.com' }, api),
    ).resolves.toMatchObject({ status: 1, stderr: 'Zone not found: other.com' });
  });

  it('reads and enables Email Sending on a subdomain through its parent zone', async () => {
    const zone = zones({ 'acme.com': 'zone-1' });
    const subdomain = { name: 'mail.acme.com', enabled: true, id: 'sending-id' };
    const api = await startApi((call) =>
      call.path === '/zones/zone-1/email/sending/subdomains'
        ? ok(call.method === 'GET' ? [subdomain] : subdomain)
        : zone(call),
    );
    await expect(
      execute({ type: 'email.sending.settings', domain: 'mail.acme.com' }, api),
    ).resolves.toMatchObject({ status: 0, data: subdomain });
    await expect(
      execute({ type: 'email.sending.enable', domain: 'mail.acme.com' }, api),
    ).resolves.toMatchObject({ status: 0, data: subdomain });
    expect(api.requests().at(-1)).toEqual({
      method: 'POST',
      path: '/zones/zone-1/email/sending/subdomains',
      body: { name: 'mail.acme.com' },
    });
  });
});

describe('Worker secrets', () => {
  const SCRIPT = `${ACCOUNT}/workers/scripts/my-worker`;
  const WORKERS = `${ACCOUNT}/workers/workers`;
  const UPLOAD = `${WORKERS}/my-worker/versions?deploy=true`;
  const missing = refusal(404, 10_007, 'This Worker does not exist.');
  const undeployed = refusal(400, 10_013, 'An unknown error occurred.');
  const exists = refusal(409, 10_040, 'This Worker name is in use.');

  /** Replies to each secret write in turn, then to the Worker create and placeholder upload. */
  function secretApi(replies: { writes: Array<ApiReply>; create?: ApiReply; upload?: ApiReply }) {
    let writes = 0;
    return (call: ApiCall): ApiReply | undefined => {
      if (call.path === `${SCRIPT}/secrets` || call.path === `${SCRIPT}/secrets-bulk`) {
        return replies.writes[Math.min(writes++, replies.writes.length - 1)];
      }
      if (call.method === 'POST' && call.path === WORKERS) {
        return replies.create;
      }
      if (call.method === 'POST' && call.path === UPLOAD) {
        return replies.upload;
      }
      return undefined;
    };
  }

  async function run(
    operation: CloudflareOperation,
    api: { base: string },
    input: string | undefined,
    execution: Partial<CloudflareExecution> = {},
  ) {
    const { root, configPath } = await project({ name: 'my-worker' });
    return await execute({ ...operation, configPath }, api, {
      root,
      input,
      ...execution,
    });
  }

  const put: CloudflareOperation = { type: 'secret.put', name: 'S1', workerName: 'my-worker' };
  const bulk: CloudflareOperation = { type: 'secret.bulk', workerName: 'my-worker' };
  const isUpload = (call: ApiCall) => call.path === UPLOAD;

  it('lists and deletes secrets', async () => {
    const api = await startApi(({ method }) =>
      ok(method === 'GET' ? [{ name: 'S1', type: 'secret_text' }] : null),
    );
    await expect(
      run({ type: 'secret.list', workerName: 'my-worker' }, api, undefined),
    ).resolves.toMatchObject({ status: 0, data: [{ name: 'S1', type: 'secret_text' }] });
    await expect(
      run({ type: 'secret.delete', name: 'S1', workerName: 'my-worker' }, api, undefined),
    ).resolves.toMatchObject({ status: 0 });
    expect(api.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET ${SCRIPT}/secrets`,
      `DELETE ${SCRIPT}/secrets/S1`,
    ]);
  });

  it.each([
    ['  first\nsecond\n\n', '  first\nsecond\n'],
    ['', ''],
  ])('puts %j without one trailing newline', async (input, text) => {
    const api = await startApi(() => ok(null));
    await expect(run(put, api, input)).resolves.toMatchObject({ status: 0 });
    expect(api.requests()).toEqual([
      { method: 'PUT', path: `${SCRIPT}/secrets`, body: { name: 'S1', type: 'secret_text', text } },
    ]);
  });

  it('sends bulk secrets as a merge patch', async () => {
    const api = await startApi(() => ok(null));
    const result = await run(bulk, api, JSON.stringify({ ONE: 'first', TWO: 'second' }));
    expect(result.status, result.stderr).toBe(0);
    expect(api.calls[0].headers['content-type']).toBe('application/merge-patch+json');
    expect(api.requests()).toEqual([
      {
        method: 'PATCH',
        path: `${SCRIPT}/secrets-bulk`,
        body: {
          secrets: {
            ONE: { type: 'secret_text', text: 'first' },
            TWO: { type: 'secret_text', text: 'second' },
          },
        },
      },
    ]);
  });

  it('creates a missing Worker and deploys the placeholder with its secret in one request', async () => {
    const api = await startApi(secretApi({ writes: [missing], create: ok({}), upload: ok({}) }));
    const result = await run(put, api, 'one');
    expect(result.status, result.stderr).toBe(0);
    expect(api.requests().slice(1)).toEqual([
      {
        method: 'POST',
        path: WORKERS,
        body: { name: 'my-worker', subdomain: { enabled: false, previews_enabled: false } },
      },
      {
        method: 'POST',
        path: UPLOAD,
        body: {
          main_module: 'index.js',
          modules: [
            {
              name: 'index.js',
              content_type: 'application/javascript+module',
              content_base64: Buffer.from(VOID_SECRET_DRAFT_SOURCE).toString('base64'),
            },
          ],
          compatibility_date: '2025-01-01',
          bindings: [{ type: 'secret_text', name: 'S1', text: 'one' }],
          annotations: { 'workers/message': VOID_SECRET_DRAFT_MESSAGE },
        },
      },
    ]);
  });

  it('deploys every bulk secret with the placeholder', async () => {
    const api = await startApi(secretApi({ writes: [missing], create: ok({}), upload: ok({}) }));
    const result = await run(bulk, api, JSON.stringify({ ONE: 'first', TWO: 'second' }));
    expect(result.status, result.stderr).toBe(0);
    expect(api.requests().find(({ path }) => path === UPLOAD)?.body).toHaveProperty('bindings', [
      { type: 'secret_text', name: 'ONE', text: 'first' },
      { type: 'secret_text', name: 'TWO', text: 'second' },
    ]);
  });

  it.each([put, bulk])(
    'sets $type on a Worker deployed after the 10007 without deploying the placeholder',
    async (operation) => {
      const api = await startApi(secretApi({ writes: [missing, ok(null)], create: exists }));
      const result = await run(operation, api, operation === put ? 'one' : '{"ONE":"first"}');
      expect(result.status, result.stderr).toBe(0);
      expect(api.calls.some(isUpload)).toBe(false);
    },
  );

  it.each([
    ['has no versions (10007)', missing],
    ['has versions but no deployment (10013)', undeployed],
  ])('fails with the recovery steps when the existing Worker %s', async (_label, retried) => {
    const api = await startApi(secretApi({ writes: [missing, retried], create: exists }));
    const result = await run(put, api, 'one');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('exists but has no deployment');
    expect(result.stderr).toContain('run `void deploy` first');
    expect(result.stderr).toContain('delete the Worker "my-worker" in the Cloudflare dashboard');
    expect(api.calls.some(isUpload)).toBe(false);
  });

  it.each([
    ['the Worker create returns an error status', { status: 500, body: {} }],
    ['the Worker create is refused', refusal(403, 10_000, 'Authentication error')],
    ['the Worker create returns an unsuccessful body', { body: { success: false } }],
  ])('fails without deploying when %s', async (_label, create) => {
    const api = await startApi(secretApi({ writes: [missing], create }));
    const result = await run(put, api, 'one');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cloudflare did not create the Worker');
    expect(api.calls.some(isUpload)).toBe(false);
  });

  it('returns a non-zero status when the placeholder deploy fails after Worker 10007', async () => {
    const api = await startApi(
      secretApi({
        writes: [missing],
        create: ok({}),
        upload: refusal(400, 10_021, 'Invalid compatibility_date "2025-13-01".'),
      }),
    );
    const result = await run(bulk, api, '{"ONE":"first"}');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cloudflare did not deploy the secret placeholder (HTTP 400).');
    expect(result.stderr).toContain('code 10021: Invalid compatibility_date "2025-13-01".');
  });
});

describe('trigger cleanup', () => {
  const SCRIPT = `${ACCOUNT}/workers/scripts/test-worker`;

  it('clears Cron Triggers and custom domains of the pinned Worker', async () => {
    const { root, configPath } = await project();
    const api = await startApi(({ path }) =>
      path === `${SCRIPT}/schedules` ? ok({ schedules: [] }) : ok(null),
    );
    for (const type of ['triggers.clear-crons', 'triggers.clear-domains'] as const) {
      const result = await execute({ type, workerName: 'test-worker', configPath }, api, { root });
      expect(result.status, result.stderr).toBe(0);
    }
    expect(api.requests()).toEqual([
      { method: 'PUT', path: `${SCRIPT}/schedules`, body: [] },
      {
        method: 'PUT',
        path: `${SCRIPT}/domains/records`,
        body: {
          override_scope: true,
          override_existing_origin: false,
          override_existing_dns_record: false,
          origins: [],
        },
      },
    ]);
  });

  it('fails when Cloudflare keeps a Cron Trigger', async () => {
    const { root, configPath } = await project();
    const api = await startApi(() => ok({ schedules: [{ cron: '* * * * *' }] }));
    const result = await execute(
      { type: 'triggers.clear-crons', workerName: 'test-worker', configPath },
      api,
      { root },
    );
    expect(result).toMatchObject({
      status: 1,
      stderr: 'Cloudflare did not clear the Worker Cron Triggers.',
    });
  });

  it.each([
    [{ name: 'other-worker', account_id: 'test-account' }, 'Cloudflare Worker target changed.'],
    [{ name: 'test-worker', account_id: 'other-account' }, 'Cloudflare trigger target changed.'],
  ])('rejects a changed target %j before any request', async (config, message) => {
    const { root, configPath } = await project(config);
    const api = await startApi(() => undefined);
    const result = await execute(
      { type: 'triggers.clear-domains', workerName: 'test-worker', configPath },
      api,
      { root },
    );
    expect(result).toMatchObject({ status: 1, stderr: message });
    expect(api.calls).toEqual([]);
  });

  const WORKFLOW = `${ACCOUNT}/workflows/old-flow`;
  const owned = {
    name: 'old-flow',
    script_name: 'test-worker',
    class_name: 'OldFlow',
    schedules: [{ cron: '0 * * * *' }],
  };

  it.each([
    ['scheduled', ok(owned), {}, undefined, true],
    ['already cleared', ok({ ...owned, schedules: [] }), {}, false, false],
    ['inspect', ok(owned), { inspectOnly: true }, true, false],
    ['moved', ok({ ...owned, script_name: 'other-worker' }), {}, false, false],
    ['missing', refusal(404, 10_200, 'Workflow not found'), {}, false, false],
  ] as const)(
    'clears schedules of a removed Workflow by its provider name: %s',
    async (_label, current, options, data, cleared) => {
      const { root, configPath } = await project();
      const api = await startApi(({ method }) => (method === 'GET' ? current : ok(owned)));
      const result = await execute(
        {
          type: 'triggers.clear-workflow-schedules',
          workerName: 'test-worker',
          workflowName: 'old-flow',
          className: 'OldFlow',
          limits: { steps: 100 },
          configPath,
          ...options,
        },
        api,
        { root },
      );
      expect(result).toEqual({
        status: 0,
        stdout: '',
        stderr: '',
        ...(data === undefined ? {} : { data }),
      });
      expect(api.requests()).toEqual([
        { method: 'GET', path: WORKFLOW },
        ...(cleared
          ? [
              {
                method: 'PUT',
                path: WORKFLOW,
                body: {
                  script_name: 'test-worker',
                  class_name: 'OldFlow',
                  schedules: [],
                  limits: { steps: 100 },
                },
              },
            ]
          : []),
      ]);
    },
  );

  it('reports a denied Workflow schedule clear with the reason', async () => {
    const { root, configPath } = await project();
    const api = await startApi(({ method }) =>
      method === 'GET' ? ok(owned) : refusal(403, 10_000, 'Authentication error'),
    );
    const result = await execute(
      {
        type: 'triggers.clear-workflow-schedules',
        workerName: 'test-worker',
        workflowName: 'old-flow',
        className: 'OldFlow',
        configPath,
      },
      api,
      { root },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      'Cloudflare did not clear schedules for Cloudflare Workflow old-flow (HTTP 403).\ncode 10000: Authentication error',
    );
  });
});

describe('account entitlements and Flagship', () => {
  const paidWorkers = { id: 'workers.enabled', allocation: { type: 'bool', value: true } };
  const workflowGrant = (key: string, value: number) => ({
    id: `workflows.${key}`,
    allocation: { type: 'max_count', value },
  });
  const stepsGrant = workflowGrant('max_step_count', 2000);
  const freeRetention = 3 * 86_400_000;
  const paidRetention = 30 * 86_400_000;
  type WorkflowsRequest = Extract<CloudflareOperation, { type: 'workflows.entitlement' }>;

  it.each<[string, Array<unknown>, Partial<WorkflowsRequest>, boolean | undefined]>([
    ['Paid', [paidWorkers], { schedules: true, retentionMs: paidRetention }, true],
    [
      'paid allocation',
      [workflowGrant('max_concurrent_instances', 10_000)],
      { schedules: true },
      true,
    ],
    [
      'Free allocation overrides Paid',
      [paidWorkers, workflowGrant('max_concurrent_instances', 100)],
      { schedules: true },
      false,
    ],
    ['custom step limit', [stepsGrant], { steps: 2000 }, true],
    ['over custom step limit', [stepsGrant], { steps: 2001 }, false],
    ['Free limits', [], { steps: 1024, concurrency: 100, retentionMs: freeRetention }, true],
    ['over Free concurrency', [], { concurrency: 101 }, false],
    ['over Free retention', [], { retentionMs: freeRetention + 1 }, false],
    ['over Paid retention', [paidWorkers], { retentionMs: paidRetention + 1 }, false],
    ['expired plan', [{ ...paidWorkers, deleted_date: '2025-01-01' }], { schedules: true }, false],
    ['FedRAMP', [], { fedramp: true, schedules: true }, true],
    ['restricted FedRAMP', [stepsGrant], { fedramp: true, schedules: true }, false],
    ['missing permission', [], {}, undefined],
  ])('checks Workflow account limits for %s', async (_name, grants, request, eligible) => {
    const api = await startApi(({ method, path }) => {
      expect(`${method} ${path}`).toBe(`GET ${ACCOUNT}/entitlements`);
      return eligible === undefined ? refusal(403, 10_000, 'Authentication error') : ok(grants);
    });
    const result = await execute(
      {
        type: 'workflows.entitlement',
        fedramp: false,
        schedules: false,
        steps: 0,
        concurrency: 0,
        retentionMs: 0,
        ...request,
      },
      api,
    );
    expect(result.status).toBe(eligible === undefined ? 1 : 0);
    expect(result.data).toBe(eligible);
  });

  const APP = `${ACCOUNT}/flagship/apps/app-pinned`;
  const flag = {
    key: 'checkout',
    type: 'boolean',
    default_variation: 'off',
    variations: { off: false, on: true },
  };

  it('inspects the Flagship app on the pinned account and rejects another app', async () => {
    let id = 'app-pinned';
    const api = await startApi(() => ok({ id }));
    await expect(
      execute({ type: 'flagship.app.get', appId: 'app-pinned' }, api),
    ).resolves.toMatchObject({ status: 0, data: 'app-pinned' });
    id = 'another-app';
    await expect(
      execute({ type: 'flagship.app.get', appId: 'app-pinned' }, api),
    ).resolves.toMatchObject({ status: 1 });
    expect(api.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET ${APP}`,
      `GET ${APP}`,
    ]);
  });

  it('creates a missing flag after a conflict, then sets its default', async () => {
    const replies = [
      refusal(404, 1000, 'Not found'),
      refusal(409, 1001, 'Conflict'),
      ok(flag),
      ok({ ...flag, default_variation: 'on' }),
    ];
    let index = 0;
    const api = await startApi(() => replies[index++]);
    const result = await execute(
      { type: 'flagship.flag.set', appId: 'app-pinned', key: 'checkout', value: true },
      api,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(api.requests()).toEqual([
      { method: 'GET', path: `${APP}/flags/checkout` },
      { method: 'POST', path: `${APP}/flags`, body: expect.any(Object) },
      { method: 'GET', path: `${APP}/flags/checkout` },
      { method: 'PATCH', path: `${APP}/flags/checkout`, body: { default_variation: 'on' } },
    ]);
  });

  it('requires explicit replacement to add a flag variation', async () => {
    const definition = { ...flag, variations: { off: false }, enabled: false, rules: [] };
    const replies = [
      ok(definition),
      ok(definition),
      ok({ ...definition, default_variation: 'v1', variations: { off: false, v1: true } }),
    ];
    let index = 0;
    const api = await startApi(() => replies[index++]);
    const operation = {
      type: 'flagship.flag.set',
      appId: 'app-pinned',
      key: 'checkout',
      value: true,
    } as const;
    expect((await execute(operation, api)).status).toBe(1);
    expect(api.calls.map(({ method }) => method)).toEqual(['GET']);
    const result = await execute({ ...operation, replaceDefinition: true }, api);
    expect(result.status, result.stderr).toBe(0);
    expect(api.calls.map(({ method }) => method)).toEqual(['GET', 'GET', 'PUT']);
  });

  it('rejects a refused Flagship update without relaying credentials', async () => {
    const api = await startApi(() => ({ status: 403, body: { message: 'fixture may not write' } }));
    const result = await execute(
      { type: 'flagship.flag.set', appId: 'app-pinned', key: 'checkout', value: true },
      api,
    );
    expect(result.status).toBe(1);
    expect(JSON.stringify(result)).not.toContain('synthetic-token');
    expect(api.calls).toHaveLength(1);
  });
});

describe('tail', () => {
  it('rejects a changed tail target before any request', async () => {
    const { root, configPath } = await project({ name: 'changed-worker' });
    const api = await startApi(() => undefined);
    const result = await execute({ type: 'tail', workerName: 'original-worker', configPath }, api, {
      root,
    });
    expect(result).toMatchObject({ status: 1, stderr: 'Cloudflare tail target is not pinned.' });
    expect(api.calls).toEqual([]);
  });

  it('renders binary and text frames from a real WebSocket in order and deletes the tail', async () => {
    const { root, configPath } = await project();
    const sockets = new Set<Duplex>();
    let initialization: string | undefined;
    let handshake: IncomingHttpHeaders = {};
    // The tail session's WebSocket stream, apart from the API.
    const server = createServer();
    const stream = `${(await listen(server)).replace('http:', 'ws:')}/stream`;
    // Upgraded sockets keep the server open until they are destroyed.
    cleanups.push(() => {
      for (const socket of sockets) {
        socket.destroy();
      }
    });
    const tailApi = await startApi(({ method }) =>
      method === 'POST' ? ok({ id: 'owned-tail', url: stream }) : ok(null),
    );
    server.on('upgrade', (request, socket) => {
      handshake = request.headers;
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      const accept = createHash('sha1')
        .update(
          `${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
        )
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: trace-v1\r\n\r\n`,
      );
      let input = Buffer.alloc(0);
      const started = (chunk: Buffer) => {
        input = Buffer.concat([input, chunk]);
        const length = input.length >= 2 ? input[1] & 127 : 0;
        if (input.length < 6 || length >= 126 || input.length < 6 + length) {
          return;
        }
        initialization = Buffer.from(
          input.subarray(6, 6 + length).map((value, index) => value ^ input[2 + (index % 4)]),
        ).toString();
        socket.off('data', started);
        const frame = (value: unknown, opcode: number) => {
          const data = Buffer.from(JSON.stringify(value));
          const header = Buffer.alloc(4);
          header[0] = 0x80 | opcode;
          header[1] = 126;
          header.writeUInt16BE(data.length, 2);
          return Buffer.concat([header, data]);
        };
        socket.write(
          Buffer.concat([
            frame(
              {
                event: { request: { method: 'POST', url: 'https://isolated.invalid/runtime' } },
                eventTimestamp: 1_790_000_000_000,
                outcome: 'ok',
                logs: [
                  { level: 'log', message: ['binary marker \u001b]52;c;ZXZpbA==\u0007'] },
                  { level: 'error', message: ['error marker'] },
                ],
              },
              2,
            ),
            frame(
              {
                event: { queue: 'owned-queue' },
                eventTimestamp: 1_790_000_000_001,
                outcome: 'ok',
                logs: [{ level: 'log', message: ['text marker'] }],
              },
              1,
            ),
            Buffer.from([0x88, 0]),
          ]),
        );
        socket.once('data', () => socket.end());
      };
      socket.on('data', started);
    });
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    // An operator's gateway headers go to the API, not to the tail stream the URL authorizes.
    vi.stubEnv('CLOUDFLARE_API_HEADERS', JSON.stringify({ 'X-Gateway': 'gateway-token' }));
    const result = await execute(
      {
        type: 'tail',
        workerName: 'test-worker',
        configPath,
        search: 'marker',
        versionId: '11111111-2222-3333-4444-555555555555',
        status: 'error',
      },
      tailApi,
      { root, capture: false },
    ).finally(() => vi.unstubAllEnvs());
    vi.restoreAllMocks();
    const output = stdout.join('');
    expect(result.status, stderr.join('')).toBe(0);
    expect(initialization).toBe('{"debug":false}');
    expect(handshake['user-agent']).toBe('cf-cli/1.1.0');
    expect(handshake['x-cf-cli-mode']).toBeDefined();
    expect(handshake['x-gateway']).toBeUndefined();
    expect(tailApi.calls[0].headers['user-agent']).toBe('cf-cli/1.1.0');
    expect(tailApi.calls[0].headers['x-gateway']).toBe('gateway-token');
    expect(stderr.join('')).not.toContain('malformed tail');
    expect(output).toContain('POST https://isolated.invalid/runtime - ok');
    expect(output).toContain('  (log) binary marker');
    expect(output).not.toContain('\u001b]');
    expect(output).not.toContain('\u0007');
    expect(output).toContain('  (error) error marker');
    expect(output).toContain('Queue owned-queue - ok');
    expect(output.indexOf('binary marker')).toBeLessThan(output.indexOf('text marker'));
    expect(tailApi.requests()).toEqual([
      {
        method: 'POST',
        path: `${ACCOUNT}/workers/scripts/test-worker/tails`,
        body: {
          filters: [
            { query: 'marker' },
            { scriptVersion: '11111111-2222-3333-4444-555555555555' },
            { outcome: ['exception', 'exceededCpu', 'exceededMemory', 'unknown'] },
          ],
        },
      },
      { method: 'DELETE', path: `${ACCOUNT}/workers/scripts/test-worker/tails/owned-tail` },
    ]);
  }, 30_000);
});

/** A local HTTP proxy that counts the requests tunnelled through it. */
async function startCountingProxy(): Promise<{ url: string; count: () => number }> {
  let proxied = 0;
  // Node's fetch tunnels every proxied request through CONNECT, plain HTTP included.
  const proxy = createServer();
  proxy.on('connect', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    proxied++;
    const [host, port] = (request.url ?? '').split(':');
    const upstream = connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) {
        upstream.write(head);
      }
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
  });
  return { url: await listen(proxy), count: () => proxied };
}

/**
 * Run a module in its own Node process with HTTP_PROXY set, because the proxy setting is
 * process-wide, and return what it printed.
 */
async function runWithProxy(
  root: string,
  source: string,
  proxyUrl: string,
  env: Record<string, string> = {},
): Promise<string> {
  const script = join(root, 'run.mjs');
  await writeFile(script, source);
  return await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [script],
      {
        cwd: root,
        timeout: 20_000,
        env: {
          ...process.env,
          ...env,
          HTTP_PROXY: proxyUrl,
          HTTPS_PROXY: '',
          NO_PROXY: '',
          no_proxy: '',
        },
      },
      (error, stdout, stderr) =>
        error ? reject(new Error(`${error.message}\n${stdout}\n${stderr}`)) : resolve(stdout),
    );
  });
}

it('sends API requests through the configured HTTP proxy', async () => {
  const { root, configPath } = await project({
    d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
  });
  const api = await startApi(() => ok([{ results: [], success: true }]));
  const proxy = await startCountingProxy();
  const executor = pathToFileURL(join(import.meta.dirname, '../../src/cli/cloudflare-executor.ts'));
  const output = await runWithProxy(
    root,
    `import { executeCloudflareOperation } from ${JSON.stringify(executor.href)};
const result = await executeCloudflareOperation(
  { type: 'd1.execute', database: 'DB', sql: 'SELECT 1', configPath: ${JSON.stringify(configPath)} },
  { root: ${JSON.stringify(root)}, accountId: 'test-account', apiBaseUrl: ${JSON.stringify(api.base)}, apiToken: 'synthetic-token', capture: true },
);
process.stdout.write(JSON.stringify(result));
`,
    proxy.url,
  );
  expect(JSON.parse(output)).toMatchObject({ status: 0 });
  expect(api.calls).toHaveLength(1);
  expect(proxy.count()).toBe(1);
}, 30_000);

it('sends status requests through the configured HTTP proxy before any operation runs', async () => {
  const { root } = await project();
  const api = await startApi(({ path }) => {
    if (path === '/user') {
      return ok({ email: 'operator@example.com' });
    }
    if (path === '/user/tokens/verify') {
      return ok({ status: 'active' });
    }
    return path.startsWith('/accounts') || path.startsWith('/memberships') ? ok([]) : undefined;
  });
  const proxy = await startCountingProxy();
  const sessionModule = pathToFileURL(
    join(import.meta.dirname, '../../src/cli/cloudflare-session.ts'),
  );
  const output = await runWithProxy(
    root,
    `import { readCloudflareWhoami } from ${JSON.stringify(sessionModule.href)};
const whoami = await readCloudflareWhoami(${JSON.stringify(root)}, { apiBaseUrl: ${JSON.stringify(api.base)} });
process.stdout.write(JSON.stringify(whoami));
`,
    proxy.url,
    { CLOUDFLARE_API_TOKEN: 'synthetic-token' },
  );
  expect(JSON.parse(output)).toMatchObject({ loggedIn: true });
  expect(api.calls.length).toBeGreaterThan(0);
  expect(proxy.count()).toBe(api.calls.length);
}, 30_000);
