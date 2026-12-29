import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CustomTypesConfig } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { MockInstance } from 'vite-plus/test';
import { mySqlJsonTypeCast } from '../../src/cli/db-execute-results.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';

const mockReadDeploymentPlatform = vi.fn(() => 'void');
const mockExecuteD1 =
  vi.fn<typeof import('../../src/cli/cloudflare-operations.ts').executeCloudflareD1Sql>();
const mockImportD1 =
  vi.fn<typeof import('../../src/cli/cloudflare-operations.ts').importCloudflareD1Sql>();
const mockExecuteD1Statements =
  vi.fn<typeof import('../../src/cli/cloudflare-operations.ts').executeCloudflareD1Statements>();
const mockD1Context = { binding: 'DB' };
vi.mock('../../src/cli/cloudflare-operations.ts', () => ({
  executeCloudflareD1Sql: (...args: Parameters<typeof mockExecuteD1>) => mockExecuteD1(...args),
  executeCloudflareD1Statements: (...args: Parameters<typeof mockExecuteD1Statements>) =>
    mockExecuteD1Statements(...args),
  importCloudflareD1Sql: (...args: Parameters<typeof mockImportD1>) => mockImportD1(...args),
  resolveCloudflareD1Context: () => mockD1Context,
}));

const mockGetToken = vi.fn<() => string | null>(() => null);
const mockReadProjectConfig = vi.fn<() => { projectId: string; slug: string } | null>(() => null);
const mockGetProxyUrl = vi.fn<() => string>(() => 'https://proxy.void.cloud');

const mockGetResources = vi.fn<() => Promise<Array<{ type: string; binding_name: string }>>>(() =>
  Promise.resolve([]),
);
const mockGetDatabaseUrl = vi.fn<() => Promise<{ url: string }>>();
const mockCloudflared = vi.fn<(command: string, args: Array<string>) => unknown>();

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: (command: string, args: Array<string>) => mockCloudflared(command, args),
}));
vi.mock('../../src/cli/keyring', () => ({
  readKeyringPassword: () => null,
  writeKeyringPassword: () => true,
}));

vi.mock('../../src/cli/auth', () => ({
  getProxyUrl: () => mockGetProxyUrl(),
  getToken: () => mockGetToken(),
}));

vi.mock('../../src/cli/project', () => ({
  readProjectConfig: () => mockReadProjectConfig(),
  readDeploymentPlatform: () => mockReadDeploymentPlatform(),
}));

vi.mock('../../src/cli/client', () => ({
  PlatformClient: class {
    apiUrl = 'https://api.void.cloud';
    getResources() {
      return mockGetResources();
    }
    getDatabaseUrl() {
      return mockGetDatabaseUrl();
    }
  },
  PlatformApiError: class extends Error {
    status: number;
    body: string;
    constructor(action: string, status: number, body: string) {
      super(`${action}: ${status} ${body}`);
      this.status = status;
      this.body = body;
    }
  },
}));

vi.mock('../../src/cli/cf-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/cf-access.ts')>()),
  ensurePlatformProxyAccess: vi.fn(),
}));

const mockPgConnect = vi.fn<() => Promise<void>>(() => Promise.resolve());
const mockPgEnd = vi.fn<() => Promise<void>>(() => Promise.resolve());
const mockPgQuery = vi.fn<() => Promise<{ rows: Array<Record<string, unknown>> }>>(() =>
  Promise.resolve({ rows: [] }),
);

const mockPgClient = vi.fn((_options: Record<string, unknown>) => undefined);

vi.mock('pg', async (importOriginal) => ({
  types: (await importOriginal<typeof import('pg')>()).types,
  Client: class {
    constructor(options: Record<string, unknown>) {
      mockPgClient(options);
    }
    connect = mockPgConnect;
    end = mockPgEnd;
    query = mockPgQuery;
  },
}));

const mockMySqlQuery = vi.fn<(sql: string) => Promise<[unknown, unknown]>>(() =>
  Promise.resolve([[], []]),
);
const mockMySqlCreateConnection = vi.fn((_options: Record<string, unknown>) => ({
  query: mockMySqlQuery,
  end: () => Promise.resolve(),
}));

vi.mock('mysql2/promise', () => ({
  createConnection: (options: Record<string, unknown>) =>
    Promise.resolve(mockMySqlCreateConnection(options)),
}));

const fetchMock = vi.fn<typeof fetch>();
let originalFetch: typeof globalThis.fetch | undefined;

const mockConfirm = vi.fn<(opts: { message: string }) => Promise<boolean | symbol>>();
const mockIsCancel = vi.fn<(value: unknown) => boolean>((v) => typeof v === 'symbol');

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  confirm: (opts: { message: string }) => mockConfirm(opts),
  isCancel: (v: unknown) => mockIsCancel(v),
  log: {
    error: vi.fn(),
    info: vi.fn(),
    step: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
  },
}));

const roots: Array<string> = [];

async function createProjectRoot(
  options: { database?: 'pg' | 'mysql'; d1Binding?: string } = {},
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-db-execute-remote-'));
  roots.push(root);

  const voidConfig: Record<string, unknown> = options.database
    ? { database: options.database }
    : {};
  if (options.d1Binding) {
    voidConfig.inference = { bindings: { db: options.d1Binding } };
  }
  await writeFile(join(root, 'void.json'), JSON.stringify(voidConfig));

  return root;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let stdoutWrite: MockInstance<typeof process.stdout.write>;

/** The results `void db execute --json` wrote to stdout, in one write and nothing else. */
function stdoutJson(): unknown {
  const writes = stdoutWrite.mock.calls;
  expect(writes).toHaveLength(1);
  return JSON.parse(String(writes[0][0]));
}

describe('void db execute --remote (D1)', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockReadDeploymentPlatform.mockReturnValue('void');
    originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;

    mockGetToken.mockReturnValue('test-token');
    mockReadProjectConfig.mockReturnValue({ projectId: 'proj-abc', slug: 'test-proj' });
    mockGetProxyUrl.mockReturnValue('https://proxy.void.cloud');
    mockGetResources.mockResolvedValue([]);
    mockCloudflared.mockReset();
    mockConfirm.mockResolvedValue(true);
    mockIsCancel.mockImplementation((v) => typeof v === 'symbol');

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);

    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (originalFetch) {
      globalThis.fetch = originalFetch;
    }
    await Promise.all(
      roots.splice(0, roots.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it.each([false, true])(
    'returns direct D1 query rows regardless of SQL size (large: %s)',
    async (large) => {
      mockReadDeploymentPlatform.mockReturnValue('cloudflare');
      mockExecuteD1.mockResolvedValue([{ answer: 42 }]);
      const sql = (large ? '/*' + 'comment '.repeat(4096) + '*/ ' : '') + 'SELECT 42 AS answer';
      await runDbCommand(await createProjectRoot(), {
        action: 'execute',
        command: sql,
        remote: true,
      });
      expect(mockExecuteD1).toHaveBeenCalledWith(mockD1Context, sql);
      expect(mockImportD1).not.toHaveBeenCalled();
      expect(vi.mocked(console.log).mock.calls.flat().join(' ')).toContain('42');
    },
  );

  // D1's maximum SQL statement length decides between the query API and a D1 import.
  const D1_STATEMENT_LIMIT = 100_000;
  async function directD1File(sql: string, tty: boolean): Promise<string> {
    mockReadDeploymentPlatform.mockReturnValue('cloudflare');
    mockImportD1.mockResolvedValue(undefined);
    mockExecuteD1.mockResolvedValue([{ answer: 42 }]);
    Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
    const root = await createProjectRoot();
    await writeFile(join(root, 'input.sql'), sql);
    return root;
  }
  // A read-only SELECT padded with a leading comment to exactly `bytes` UTF-8 bytes.
  function selectOfSize(bytes: number): string {
    const fixed = '-- \nSELECT 42 AS answer'.length;
    const padding = 'é'.repeat(Math.floor((bytes - fixed) / 2)) + 'x'.repeat((bytes - fixed) % 2);
    return `-- ${padding}\nSELECT 42 AS answer`;
  }
  const printed = () => vi.mocked(console.log).mock.calls.flat().join(' ');

  it.each([31, D1_STATEMENT_LIMIT])(
    'runs a direct D1 --file of %i bytes as a query and prints rows',
    async (bytes) => {
      const sql = selectOfSize(bytes);
      expect(Buffer.byteLength(sql)).toBe(bytes);
      const root = await directD1File(sql, true);
      await runDbCommand(root, { action: 'execute', file: 'input.sql', remote: true });
      expect(mockExecuteD1).toHaveBeenCalledWith(mockD1Context, sql);
      expect(mockImportD1).not.toHaveBeenCalled();
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(printed()).toContain('42');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('imports a direct D1 --file over the statement limit after a warning and a TTY prompt', async () => {
    const { log } = await import('@voidzero-dev/vite-plus-prompts');
    const sql = selectOfSize(D1_STATEMENT_LIMIT + 1);
    const root = await directD1File(sql, true);
    await runDbCommand(root, { action: 'execute', file: 'input.sql', remote: true });
    expect(vi.mocked(log.warn).mock.calls.flat().join(' ')).toContain('cannot serve queries');
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(mockImportD1).toHaveBeenCalledWith(mockD1Context, sql);
    expect(mockExecuteD1).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancels a large direct D1 --file import when the prompt is declined', async () => {
    const root = await directD1File(selectOfSize(D1_STATEMENT_LIMIT + 1), true);
    mockConfirm.mockResolvedValue(false);
    await expect(
      runDbCommand(root, { action: 'execute', file: 'input.sql', remote: true }),
    ).rejects.toThrow('process.exit:0');
    expect(mockImportD1).not.toHaveBeenCalled();
    expect(mockExecuteD1).not.toHaveBeenCalled();
  });

  it('warns and imports a large direct D1 --file without a prompt outside a TTY', async () => {
    const { log } = await import('@voidzero-dev/vite-plus-prompts');
    const sql = 'INSERT INTO samples VALUES (1);\n'.repeat(4000);
    const root = await directD1File(sql, false);
    await runDbCommand(root, { action: 'execute', file: 'input.sql', remote: true });
    expect(vi.mocked(log.warn).mock.calls.flat().join(' ')).toContain('cannot serve queries');
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockImportD1).toHaveBeenCalledWith(mockD1Context, sql);
  });

  it('POSTs to /d1/query with correct URL, body, and auth headers', async () => {
    const root = await createProjectRoot();
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://proxy.void.cloud/d1/query');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer test-token');
    expect(headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      projectId: 'proj-abc',
      binding: 'DB',
      sql: 'SELECT 1',
      params: [],
      method: 'all',
    });
  });

  it('sends custom platform credentials only to its pinned proxy', async () => {
    const root = await createProjectRoot();
    const proxyOrigin = 'https://void-company-proxy.example.workers.dev';
    mockGetProxyUrl.mockReturnValue(proxyOrigin);
    vi.stubEnv(
      'VOID_ACCESS_CREDENTIALS',
      JSON.stringify({
        'https://api.void.cloud': {
          CF_ACCESS_CLIENT_ID: 'api-id',
          CF_ACCESS_CLIENT_SECRET: 'api-secret',
        },
        [proxyOrigin]: {
          CF_ACCESS_CLIENT_ID: 'proxy-id',
          CF_ACCESS_CLIENT_SECRET: 'proxy-secret',
        },
      }),
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://void-company-proxy.example.workers.dev/d1/query',
    );
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers['CF-Access-Client-Id']).toBe('proxy-id');
    expect(headers['CF-Access-Client-Secret']).toBe('proxy-secret');
    expect(headers['CF-Access-Client-Id']).not.toBe('api-id');
  });

  it('signs in after a verified Access challenge and retries D1 only at the original proxy', async () => {
    const root = await createProjectRoot();
    const proxyOrigin = 'https://proxy.example.com';
    const token = (minutes: number) =>
      `e30.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + minutes * 60 })).toString('base64url')}.sig`;
    const [saved, cached, fromBrowser] = [token(10), token(20), token(30)];
    mockGetProxyUrl.mockReturnValue(proxyOrigin);
    vi.stubEnv(
      'VOID_ACCESS_CREDENTIALS',
      JSON.stringify({ [proxyOrigin]: { CF_ACCESS_TOKEN: saved } }),
    );
    // `cloudflared` prints a cached token that Access rejects too, until a sign-in in the browser.
    let printed = cached;
    mockCloudflared.mockImplementation((_command, args) => {
      if (args[1] === 'login') {
        printed = fromBrowser;
      }
      return { status: 0, stdout: printed };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const terminals = [process.stdin, process.stdout].map(
      (stream) => [stream, stream.isTTY] as const,
    );
    const setTerminal = (stream: object, value: boolean) =>
      Object.defineProperty(stream, 'isTTY', { configurable: true, value });
    const challengeLocation =
      'https://team.cloudflareaccess.com/cdn-cgi/access/login/proxy.example.com';
    fetchMock.mockImplementation(async (_url, init) =>
      new Headers(init?.headers).get('cf-access-token') === fromBrowser
        ? jsonResponse({ results: [], success: true })
        : new Response(null, { status: 302, headers: { Location: challengeLocation } }),
    );

    try {
      for (const [stream] of terminals) {
        setTerminal(stream, true);
      }
      await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });

      const sent = fetchMock.mock.calls.map(([url, init]) => ({
        url,
        redirect: init?.redirect,
        token: new Headers(init?.headers).get('cf-access-token'),
      }));
      expect(sent).toEqual(
        [saved, cached, fromBrowser].map((value) => ({
          url: `${proxyOrigin}/d1/query`,
          redirect: 'manual',
          token: value,
        })),
      );
      expect(mockCloudflared.mock.calls.map(([, args]) => args[1])).toEqual([
        'token',
        'token',
        'login',
        'token',
      ]);
    } finally {
      for (const [stream, value] of terminals) {
        setTerminal(stream, value);
      }
      fetchMock.mockReset();
    }
  });

  it('does not retry a proxy Access challenge for scoped CI service credentials', async () => {
    const root = await createProjectRoot();
    const proxyOrigin = 'https://proxy.example.com';
    mockGetProxyUrl.mockReturnValue(proxyOrigin);
    vi.stubEnv(
      'VOID_ACCESS_CREDENTIALS',
      JSON.stringify({
        [proxyOrigin]: {
          CF_ACCESS_CLIENT_ID: 'ci-id',
          CF_ACCESS_CLIENT_SECRET: 'ci-secret',
        },
      }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: {
          Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/proxy.example.com',
        },
      }),
    );

    await expect(
      runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true }),
    ).rejects.toThrow('db: Proxy request failed with 302');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockCloudflared).not.toHaveBeenCalled();
  });

  it('uses the D1 binding name from getResources when available', async () => {
    const root = await createProjectRoot();
    mockGetResources.mockResolvedValue([{ type: 'd1', binding_name: 'MY_DB' }]);
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });

    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.binding).toBe('MY_DB');
  });

  it('prefers the configured D1 binding over other D1 resources', async () => {
    const root = await createProjectRoot({ d1Binding: 'MAIN_DB' });
    mockGetResources.mockResolvedValue([
      { type: 'd1', binding_name: 'DB' },
      { type: 'd1', binding_name: 'MAIN_DB' },
    ]);
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });

    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.binding).toBe('MAIN_DB');
  });

  it('keeps the configured binding when several D1 resources do not match it', async () => {
    const root = await createProjectRoot();
    mockGetResources.mockResolvedValue([
      { type: 'd1', binding_name: 'OLD_A' },
      { type: 'd1', binding_name: 'OLD_B' },
    ]);
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });

    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.binding).toBe('DB');
  });

  it('falls back to binding DB when getResources has no d1 resource', async () => {
    const root = await createProjectRoot();
    mockGetResources.mockResolvedValue([{ type: 'kv', binding_name: 'KV_STORE' }]);
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });

    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.binding).toBe('DB');
  });

  it('uses the configured d1 binding from void.json as fallback when getResources throws', async () => {
    const root = await createProjectRoot({ d1Binding: 'MY_CUSTOM_DB' });
    mockGetResources.mockRejectedValue(new Error('network error'));
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });

    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.binding).toBe('MY_CUSTOM_DB');
  });

  it('renders a table when results are returned', async () => {
    const root = await createProjectRoot();
    const rows = [{ id: 1, name: 'Alice' }];
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: rows, success: true }));

    const consoleSpy = vi.spyOn(console, 'log');
    await runDbCommand(root, { action: 'execute', command: 'SELECT * FROM users', remote: true });

    const output = consoleSpy.mock.calls.map(([line]) => String(line ?? '')).join('\n');
    expect(output).toContain('id');
    expect(output).toContain('name');
    expect(output).toContain('Alice');
  });

  it('errors when not logged in', async () => {
    const root = await createProjectRoot();
    mockGetToken.mockReturnValue(null);

    await expect(
      runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true }),
    ).rejects.toThrow('Not logged in. Run `void account login` first.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('errors when no project is linked', async () => {
    const root = await createProjectRoot();
    mockReadProjectConfig.mockReturnValue(null);

    await expect(
      runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true }),
    ).rejects.toThrow('No project linked. Run `void deploy` first or link a project.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends --file SQL to the D1 proxy like inline SQL', async () => {
    const root = await createProjectRoot();
    const fileSql = 'INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\n';
    await writeFile(join(root, 'seed.sql'), fileSql);
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', file: 'seed.sql', remote: true });

    expect(mockConfirm).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.sql).toBe(fileSql);
  });

  it('errors on proxy non-OK response', async () => {
    const root = await createProjectRoot();
    fetchMock.mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }));

    await expect(
      runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true }),
    ).rejects.toThrow("db: Proxy request failed with 500: 'Internal Server Error'.");
  });

  it('prompts for confirmation on destructive statement in TTY', async () => {
    const root = await createProjectRoot();
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    mockConfirm.mockResolvedValue(true);
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'DELETE FROM users', remote: true });

    expect(mockConfirm).toHaveBeenCalledTimes(1);
    const confirmCall = mockConfirm.mock.calls[0][0];
    expect(confirmCall.message).toContain('deployed database');
  });

  it('aborts when user declines destructive confirmation', async () => {
    const root = await createProjectRoot();
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    mockConfirm.mockResolvedValue(false);

    await expect(
      runDbCommand(root, { action: 'execute', command: 'DROP TABLE users', remote: true }),
    ).rejects.toThrow('process.exit:0');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Comments are stripped before the check. EXPLAIN ANALYZE in any form and WITH
  // (a CTE can write) always prompt.
  it.each<[string, boolean]>([
    ['SELECT * FROM users', false],
    ['EXPLAIN SELECT * FROM users', false],
    ['EXPLAIN (VERBOSE) SELECT 1', false],
    ['-- header\nSELECT 1', false],
    ['SELECT 1;', false],
    ["SELECT '--'", false],
    ["SELECT '--' ; DROP TABLE users", true],
    ["SELECT '/*' ; DROP TABLE users", true],
    ['-- a; comment\nSELECT 1', true],
    ['EXPLAIN ANALYZE DELETE FROM users', true],
    ['EXPLAIN (ANALYZE) DELETE FROM users', true],
    ['EXPLAIN (ANALYZE TRUE) UPDATE users SET name = $1', true],
    ['EXPLAIN (ANALYZE FALSE) SELECT 1', true],
    ['EXPLAIN /*x*/ ANALYZE DELETE FROM users', true],
    ['EXPLAIN -- comment\n ANALYZE DELETE FROM users', true],
    ['EXPLAIN /*opts*/ (ANALYZE) DELETE FROM users', true],
    ['/* leading */ EXPLAIN ANALYZE DELETE FROM users', true],
    ['WITH cte AS (SELECT 1) SELECT * FROM cte', true],
  ])('confirmation prompt for %j in TTY: %s', async (command, prompts) => {
    const root = await createProjectRoot();
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command, remote: true });

    expect(mockConfirm).toHaveBeenCalledTimes(prompts ? 1 : 0);
  });

  it('skips confirmation for UPDATE when not in TTY (non-interactive)', async () => {
    const root = await createProjectRoot();
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, { action: 'execute', command: 'DELETE FROM users', remote: true });

    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('skips the destructive prompt in a TTY with --yes', async () => {
    const root = await createProjectRoot();
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true }));

    await runDbCommand(root, {
      action: 'execute',
      command: 'DELETE FROM users',
      remote: true,
      yes: true,
    });

    expect(mockConfirm).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('imports a large direct D1 --file in a TTY without a prompt with --yes', async () => {
    const sql = selectOfSize(D1_STATEMENT_LIMIT + 1);
    const root = await directD1File(sql, true);
    await runDbCommand(root, { action: 'execute', file: 'input.sql', remote: true, yes: true });
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockImportD1).toHaveBeenCalledWith(mockD1Context, sql);
  });

  describe('--json', () => {
    beforeEach(() => {
      stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    });
    const jsonOutput = stdoutJson;

    it('prints each direct D1 statement result as JSON without the success line', async () => {
      mockReadDeploymentPlatform.mockReturnValue('cloudflare');
      const results = [
        { results: [{ a: 1 }], success: true, meta: { changes: 0 } },
        { results: [{ b: 'x' }], success: true, meta: { changes: 0 } },
      ];
      mockExecuteD1Statements.mockResolvedValue(results);
      const sql = 'select 1 as a; select 2 as b';

      await runDbCommand(await createProjectRoot(), {
        action: 'execute',
        command: sql,
        remote: true,
        json: true,
      });

      expect(mockExecuteD1Statements).toHaveBeenCalledWith(mockD1Context, sql);
      expect(mockExecuteD1).not.toHaveBeenCalled();
      expect(jsonOutput()).toEqual(results);
      const { outro } = await import('@voidzero-dev/vite-plus-prompts');
      expect(outro).not.toHaveBeenCalled();
    });

    it('asks on stderr before a destructive direct D1 statement in a TTY', async () => {
      mockReadDeploymentPlatform.mockReturnValue('cloudflare');
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      mockExecuteD1Statements.mockResolvedValue([{ results: [], success: true, meta: {} }]);

      await runDbCommand(await createProjectRoot(), {
        action: 'execute',
        command: 'DELETE FROM users',
        remote: true,
        json: true,
      });

      expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ output: process.stderr }));
      expect(jsonOutput()).toEqual([{ results: [], success: true, meta: {} }]);
    });

    it('refuses a direct D1 import, which returns no results, before asking or importing', async () => {
      const root = await directD1File(selectOfSize(D1_STATEMENT_LIMIT + 1), true);

      await expect(
        runDbCommand(root, { action: 'execute', file: 'input.sql', remote: true, json: true }),
      ).rejects.toThrow('Run it without --json.');

      expect(mockConfirm).not.toHaveBeenCalled();
      expect(mockImportD1).not.toHaveBeenCalled();
      expect(mockExecuteD1Statements).not.toHaveBeenCalled();
      expect(stdoutWrite).not.toHaveBeenCalled();
    });

    it("prints the platform proxy's D1 result as a one-statement array", async () => {
      const meta = { changes: 0, duration: 0.2, rows_read: 1 };
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ results: [{ id: 1, name: null }], success: true, meta }),
      );

      await runDbCommand(await createProjectRoot(), {
        action: 'execute',
        command: 'SELECT id, name FROM users',
        remote: true,
        json: true,
      });

      expect(jsonOutput()).toEqual([{ results: [{ id: 1, name: null }], success: true, meta }]);
    });

    it('refuses several statements through the platform proxy before sending them', async () => {
      await expect(
        runDbCommand(await createProjectRoot(), {
          action: 'execute',
          command: 'SELECT 1; SELECT 2',
          remote: true,
          json: true,
        }),
      ).rejects.toThrow('Run each statement separately.');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockConfirm).not.toHaveBeenCalled();
    });

    it('sends one CREATE TRIGGER, whose body holds semicolons, through the platform proxy', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ results: [], success: true, meta: {} }));
      const sql =
        "CREATE TRIGGER log_users AFTER INSERT ON users BEGIN INSERT INTO log VALUES ('a;b'); UPDATE users SET seen = 1; END;";

      await runDbCommand(await createProjectRoot(), {
        action: 'execute',
        command: sql,
        remote: true,
        json: true,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ sql });
      expect(jsonOutput()).toEqual([{ results: [], success: true, meta: {} }]);
    });

    it('throws errors for the CLI to report on stderr and leaves stdout empty', async () => {
      mockGetToken.mockReturnValue(null);

      await expect(
        runDbCommand(await createProjectRoot(), {
          action: 'execute',
          command: 'SELECT 1',
          remote: true,
          json: true,
        }),
      ).rejects.toThrow('Not logged in');

      const { log: clackLog } = await import('@voidzero-dev/vite-plus-prompts');
      expect(clackLog.error).not.toHaveBeenCalled();
      expect(stdoutWrite).not.toHaveBeenCalled();
    });
  });

  it('runs execute without --remote against the local database, not the proxy', async () => {
    const root = await createProjectRoot();
    // No local database exists, so the local path fails.
    await expect(runDbCommand(root, { action: 'execute', command: 'SELECT 1' })).rejects.toThrow(
      'No local database found. Start the dev server first.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('void db execute --remote (PostgreSQL)', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;

    mockGetToken.mockReturnValue('test-token');
    mockReadProjectConfig.mockReturnValue({ projectId: 'proj-abc', slug: 'test-proj' });
    mockPgConnect.mockResolvedValue(undefined);
    mockPgEnd.mockResolvedValue(undefined);
    mockPgQuery.mockResolvedValue({ rows: [] });
    mockConfirm.mockResolvedValue(true);
    mockIsCancel.mockImplementation((v) => typeof v === 'symbol');

    vi.spyOn(console, 'log').mockImplementation(() => {});
    stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);

    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalFetch) {
      globalThis.fetch = originalFetch;
    }
    await Promise.all(
      roots.splice(0, roots.length).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('fetches the database URL via getDatabaseUrl and connects with it', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    const dbUrl = 'postgres://user:pass@host:5432/mydb';
    mockGetDatabaseUrl.mockResolvedValue({ url: dbUrl });
    mockPgQuery.mockResolvedValue({ rows: [] });

    await runDbCommand(root, {
      action: 'execute',
      command: 'SELECT 1',
      remote: true,
    });

    expect(mockGetDatabaseUrl).toHaveBeenCalledTimes(1);
    expect(mockPgConnect).toHaveBeenCalledTimes(1);
    expect(mockPgQuery).toHaveBeenCalledWith('SELECT 1');
    expect(mockPgEnd).toHaveBeenCalledTimes(1);
  });

  it('renders a table when rows are returned', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    mockGetDatabaseUrl.mockResolvedValue({ url: 'postgres://host/db' });
    mockPgQuery.mockResolvedValue({ rows: [{ id: 1, name: 'Bob' }] });

    const consoleSpy = vi.spyOn(console, 'log');
    await runDbCommand(root, {
      action: 'execute',
      command: 'SELECT * FROM users',
      remote: true,
    });

    const output = consoleSpy.mock.calls.map(([line]) => String(line ?? '')).join('\n');
    expect(output).toContain('id');
    expect(output).toContain('name');
    expect(output).toContain('Bob');
  });

  it('surfaces a friendly error on 404 (database URL not stored)', async () => {
    const root = await createProjectRoot({ database: 'pg' });

    // Simulate the PlatformApiError that getDatabaseUrl throws on 404
    const { PlatformApiError } = await import('../../src/cli/client.ts');
    mockGetDatabaseUrl.mockRejectedValue(new PlatformApiError('test', 404, '{}'));

    await expect(
      runDbCommand(root, {
        action: 'execute',
        command: 'SELECT 1',
        remote: true,
      }),
    ).rejects.toThrow('void db set-url');
  });

  it('re-throws non-404 errors from getDatabaseUrl', async () => {
    const root = await createProjectRoot({ database: 'pg' });

    const { PlatformApiError } = await import('../../src/cli/client.ts');
    mockGetDatabaseUrl.mockRejectedValue(new PlatformApiError('test', 403, '{}'));

    await expect(
      runDbCommand(root, {
        action: 'execute',
        command: 'SELECT 1',
        remote: true,
      }),
    ).rejects.toThrow(PlatformApiError);
  });

  it('reads MySQL BIGINT values past 2^53 as strings with --json only', async () => {
    const root = await createProjectRoot({ database: 'mysql' });
    mockGetDatabaseUrl.mockResolvedValue({ url: 'mysql://host/db' });
    mockMySqlQuery.mockResolvedValue([[{ id: '9007199254740993' }], [{ name: 'id' }]]);

    await runDbCommand(root, {
      action: 'execute',
      command: 'SELECT id FROM users',
      remote: true,
      json: true,
    });

    expect(mockMySqlCreateConnection).toHaveBeenLastCalledWith(
      expect.objectContaining({ supportBigNumbers: true, bigNumberStrings: false }),
    );
    expect(stdoutJson()).toEqual([
      { results: [{ id: '9007199254740993' }], success: true, meta: {} },
    ]);

    await runDbCommand(root, { action: 'execute', command: 'SELECT id FROM users', remote: true });
    expect(mockMySqlCreateConnection).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ supportBigNumbers: true }),
    );
  });

  it("groups a MySQL CALL's results by the server's sql_mode", async () => {
    const root = await createProjectRoot({ database: 'mysql' });
    mockGetDatabaseUrl.mockResolvedValue({ url: 'mysql://host/db' });
    const header = { fieldCount: 0, affectedRows: 0, insertId: 0 };
    mockMySqlQuery.mockImplementation((sql) =>
      Promise.resolve(
        sql.startsWith('SELECT @@SESSION.sql_mode')
          ? [[{ sql_mode: 'NO_BACKSLASH_ESCAPES', version: '8.4.3' }], [{ name: 'sql_mode' }]]
          : [
              [[{ a: '\\' }], [{ b: 2 }], header],
              [[{ name: 'a' }], [{ name: 'b' }], undefined],
            ],
      ),
    );
    const command = String.raw`SELECT '\'; CALL p()`;
    mockMySqlCreateConnection.mockClear();

    await runDbCommand(root, { action: 'execute', command, remote: true, json: true });

    expect(mockMySqlQuery.mock.calls.map(([sql]) => sql)).toEqual([
      'SELECT @@SESSION.sql_mode AS sql_mode, VERSION() AS version',
      command,
    ]);
    // The mode is read on a connection of its own, which leaves the SQL's session untouched.
    expect(mockMySqlCreateConnection.mock.calls.map(([options]) => options)).toEqual([
      { uri: 'mysql://host/db' },
      expect.objectContaining({ uri: 'mysql://host/db', multipleStatements: true }),
    ]);
    expect(stdoutJson()).toEqual([
      { results: [{ a: '\\' }], success: true, meta: {} },
      { results: [{ b: 2 }], success: true, meta: { affectedRows: 0, insertId: 0 } },
    ]);

    // SQL without a backslash or a version comment, and the table, need no extra query.
    mockMySqlQuery.mockClear();
    await runDbCommand(root, { action: 'execute', command: 'CALL p()', remote: true, json: true });
    await runDbCommand(root, { action: 'execute', command, remote: true });
    expect(mockMySqlQuery.mock.calls.map(([sql]) => sql)).toEqual(['CALL p()', command]);
    mockMySqlQuery.mockImplementation(() => Promise.resolve([[], []]));
  });

  it('reads MySQL dates as text and drops URL options that change the output with --json only', async () => {
    const root = await createProjectRoot({ database: 'mysql' });
    const url =
      'mysql://user:p%40ss@host:3306/db?debug=true&ssl=%7B%22rejectUnauthorized%22%3Atrue%7D&rowsAsArray=true&bigNumberStrings=true';
    mockGetDatabaseUrl.mockResolvedValue({ url });
    mockMySqlQuery.mockImplementation((sql) =>
      Promise.resolve(
        sql.startsWith('SELECT @@SESSION.sql_mode')
          ? [[{ sql_mode: '', version: '8.4.3' }], [{ name: 'sql_mode' }]]
          : [[{ at: '2024-01-02 03:04:05.123456' }], [{ name: 'at' }]],
      ),
    );
    // A backslash makes the command read the server's mode on a connection of its own first.
    const command = String.raw`SELECT at FROM t WHERE note <> '\\'`;
    mockMySqlCreateConnection.mockClear();

    await runDbCommand(root, { action: 'execute', command, remote: true, json: true });

    // mysql2 prints protocol traces to stdout for `debug`, and the URL's options would win over
    // the ones --json passes as false, so neither connection gets them.
    const withoutDebug =
      'mysql://user:p%40ss@host:3306/db?ssl=%7B%22rejectUnauthorized%22%3Atrue%7D';
    expect(mockMySqlCreateConnection.mock.calls.map(([options]) => options)).toEqual([
      { uri: withoutDebug },
      expect.objectContaining({
        uri: withoutDebug,
        dateStrings: true,
        typeCast: mySqlJsonTypeCast,
      }),
    ]);
    expect(stdoutJson()).toEqual([
      { results: [{ at: '2024-01-02 03:04:05.123456' }], success: true, meta: {} },
    ]);

    // The table keeps the URL and mysql2's own dates.
    await runDbCommand(root, { action: 'execute', command, remote: true });
    expect(mockMySqlCreateConnection).toHaveBeenLastCalledWith({
      uri: url,
      multipleStatements: true,
    });
    mockMySqlQuery.mockImplementation(() => Promise.resolve([[], []]));
  });

  it('refuses MySQL SQL whose CALL results it cannot group, before running it', async () => {
    const root = await createProjectRoot({ database: 'mysql' });
    mockGetDatabaseUrl.mockResolvedValue({ url: 'mysql://host/db' });
    mockMySqlQuery.mockImplementation((sql) =>
      Promise.resolve(
        sql.startsWith('SELECT @@SESSION.sql_mode')
          ? [[{ sql_mode: '', version: '8.4.3' }], [{ name: 'sql_mode' }]]
          : [[], []],
      ),
    );
    // With backslash escapes the string holds `';'`, without them it ends before the first `;`.
    const command = String.raw`SET sql_mode = @saved; SELECT 'a\';\''; CALL p()`;

    await expect(
      runDbCommand(root, { action: 'execute', command, remote: true, json: true }),
    ).rejects.toThrow('cannot tell where the statements of this MySQL SQL end');
    expect(mockMySqlQuery.mock.calls.map(([sql]) => sql)).toEqual([
      'SELECT @@SESSION.sql_mode AS sql_mode, VERSION() AS version',
    ]);
    // Nor does it run an EXECUTE of a statement it cannot see, which may be a CALL.
    mockMySqlQuery.mockClear();
    await expect(
      runDbCommand(root, {
        action: 'execute',
        command: 'PREPARE s FROM @sql; EXECUTE s',
        remote: true,
        json: true,
      }),
    ).rejects.toThrow('cannot tell whether an EXECUTE in this MySQL SQL runs a CALL');
    expect(mockMySqlQuery).not.toHaveBeenCalled();
    expect(stdoutWrite).not.toHaveBeenCalled();
    mockMySqlQuery.mockImplementation(() => Promise.resolve([[], []]));
  });

  it('runs MySQL SQL without the comments after its last statement with --json only', async () => {
    const root = await createProjectRoot({ database: 'mysql' });
    mockGetDatabaseUrl.mockResolvedValue({ url: 'mysql://host/db' });
    const header = { fieldCount: 0, affectedRows: 0, insertId: 0 };
    mockMySqlQuery.mockImplementation(() =>
      Promise.resolve([
        [[{ a: 1 }], header],
        [[{ name: 'a' }], undefined],
      ]),
    );
    const command = 'CALL p(); -- end of script';

    await runDbCommand(root, { action: 'execute', command, remote: true, json: true });
    await runDbCommand(root, { action: 'execute', command, remote: true });

    // MySQL answers a comment after the last statement with a result of its own.
    expect(mockMySqlQuery.mock.calls.map(([sql]) => sql)).toEqual(['CALL p();', command]);
    expect(stdoutJson()).toEqual([
      { results: [{ a: 1 }], success: true, meta: { affectedRows: 0, insertId: 0 } },
    ]);
    mockMySqlQuery.mockImplementation(() => Promise.resolve([[], []]));
  });

  it('keeps PostgreSQL numeric arrays and JSON numbers exact with --json only', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    mockGetDatabaseUrl.mockResolvedValue({ url: 'postgres://host/db' });
    const parserFor = (oid: number) => {
      const options = mockPgClient.mock.lastCall?.[0] as { types?: CustomTypesConfig } | undefined;
      return options?.types?.getTypeParser(oid, 'text') as ((value: string) => unknown) | undefined;
    };

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true, json: true });
    expect(parserFor(1231)?.('{1234567890123456789.987}')).toEqual(['1234567890123456789.987']);

    await runDbCommand(root, { action: 'execute', command: 'SELECT 1', remote: true });
    expect(parserFor(1231)).toBeUndefined();
  });

  it('prints every statement of a multi-statement query with --json', async () => {
    const root = await createProjectRoot({ database: 'pg' });
    mockGetDatabaseUrl.mockResolvedValue({ url: 'postgres://host/db' });
    // node-postgres resolves to an array of results for several statements.
    mockPgQuery.mockResolvedValue([
      { command: 'UPDATE', rowCount: 2, rows: [] },
      { command: 'SELECT', rowCount: 1, rows: [{ id: 1, name: null }] },
    ] as never);

    await runDbCommand(root, {
      action: 'execute',
      command: 'UPDATE users SET name = NULL; SELECT id, name FROM users WHERE id = 1',
      remote: true,
      json: true,
    });

    expect(stdoutJson()).toEqual([
      { results: [], success: true, meta: { command: 'UPDATE', rowCount: 2 } },
      {
        results: [{ id: 1, name: null }],
        success: true,
        meta: { command: 'SELECT', rowCount: 1 },
      },
    ]);
  });
});
