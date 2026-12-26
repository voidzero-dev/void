import { afterEach, expect, it, vi } from 'vite-plus/test';
import type { Db } from '../../src/db.ts';
import { rateLimitUploadBindings } from '../../src/deploy/rate-limits.ts';
import { runtimeCopyPrefix, runtimeCopyScriptName } from '../../src/security/runtime-copy-names.ts';
import {
  planSecurityRuntimeCopy,
  securityRuntimeCopyMetadata,
} from '../../src/security/runtime-copy-plan.ts';
import type { SecurityCopyPlan } from '../../src/security/runtime-copy-plan.ts';
import {
  createSecurityRuntimeCopy,
  reapSecurityRuntimeCopies,
  SecurityCopySkipped,
} from '../../src/security/runtime-copy.ts';
import type { SecurityCopyTarget } from '../../src/security/runtime-copy.ts';
import type { DeployManifest } from '../../src/types.ts';

const PREFIX = runtimeCopyPrefix('abc123def456');
const SCRIPT = runtimeCopyScriptName(PREFIX, 'scan_01', 1);
const TARGET: SecurityCopyTarget = {
  accountId: 'acct',
  apiToken: 'token-not-printed',
  namespace: 'void-security-copies-abc123def456',
  sandbox: 'void-security-copy-sandbox-abc123def456',
  prefix: PREFIX,
};
const LIVE_SECRET = 'live-secret-value-never-copied';

function plan(): SecurityCopyPlan {
  const made = planSecurityRuntimeCopy(
    {
      version: 5,
      workerMain: 'index.js',
      bindings: { d1: ['DB'], kv: ['CACHE'], r2: ['FILES'], hyperdrive: ['PG'] },
      queues: [{ name: 'jobs', bindingName: 'JOBS' }],
      vars: { PUBLIC_URL: 'https://app.example', STRIPE_KEY: LIVE_SECRET, API_SECRET: 'x' },
    } as Partial<DeployManifest> as DeployManifest,
    { engine: 'void_loop', script: SCRIPT, secretNames: ['API_SECRET'] },
  );
  if (made.kind !== 'copy') {
    throw new Error(`expected a copy plan, got ${made.reason}`);
  }
  return made;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('binds new copy stores, the stub sandbox and fake secret values only', () => {
  const made = plan();
  expect(made.fakes).toEqual(['API_SECRET', 'STRIPE_KEY']);
  const metadata = securityRuntimeCopyMetadata(
    made,
    { sandbox: TARGET.sandbox },
    {
      ids: new Map([
        [`${SCRIPT}-d0`, 'd1-copy-uuid'],
        [`${SCRIPT}-k0`, 'kv-copy-id'],
      ]),
      fakes: new Map([
        ['API_SECRET', 'void-copy-fake-a'],
        ['STRIPE_KEY', 'void-copy-fake-b'],
        ['__VOID_PROXY_TOKEN', 'void-copy-fake-c'],
      ]),
      projectId: 'proj_1',
      projectSlug: 'app',
    },
  );
  const byName = new Map(metadata.bindings.map((binding) => [binding.name, binding]));
  expect(byName.get('DB')).toEqual({ type: 'd1', name: 'DB', id: 'd1-copy-uuid' });
  expect(byName.get('FILES')).toMatchObject({ bucket_name: `${SCRIPT}-r0` });
  expect(byName.get('JOBS')).toMatchObject({ service: TARGET.sandbox, entrypoint: 'QueueStub' });
  expect(byName.get('__VOID_PROXY')).toMatchObject({ entrypoint: 'PlatformStub' });
  expect(byName.get('STRIPE_KEY')).toMatchObject({ text: 'void-copy-fake-b' });
  expect(byName.has('PG')).toBe(false);
  expect(JSON.stringify(metadata)).not.toContain(LIVE_SECRET);
});

it('gives a scan copy the same rate limits with counts of its own', () => {
  const limiter = { name: 'LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } };
  const limiters = [SCRIPT, runtimeCopyScriptName(PREFIX, 'scan_02', 1)].map((script) => {
    const made = planSecurityRuntimeCopy(
      {
        version: 13,
        workerMain: 'index.js',
        bindings: { rateLimits: [limiter] },
      } as Partial<DeployManifest> as DeployManifest,
      { engine: 'void_loop', script, secretNames: [] },
    );
    if (made.kind !== 'copy') {
      throw new Error(`expected a copy plan, got ${made.reason}`);
    }
    const { bindings } = securityRuntimeCopyMetadata(
      made,
      { sandbox: TARGET.sandbox },
      { ids: new Map(), fakes: new Map(), projectId: 'proj_1', projectSlug: 'app' },
    );
    return bindings.find(({ name }) => name === 'LIMITER');
  });
  for (const copied of limiters) {
    expect(copied).toEqual({
      ...limiter,
      type: 'ratelimit',
      namespace_id: expect.stringMatching(/^\d+$/),
    });
  }
  const ids = [
    ...limiters,
    ...rateLimitUploadBindings('proj_1', [{ ...limiter, simple: { limit: 10, period: 60 } }]),
  ];
  expect(new Set(ids.map((binding) => JSON.stringify(binding))).size).toBe(3);
});

it('drops the data points of a scan copy and leaves out Media and Worker Loaders', () => {
  const made = planSecurityRuntimeCopy(
    {
      version: 15,
      workerMain: 'index.js',
      bindings: {
        analyticsEngine: [{ name: 'EVENTS', dataset: 'signups' }],
        media: 'MEDIA',
        workerLoaders: [{ name: 'LOADER' }],
        r2: ['STORAGE'],
        pipeline: 'PIPE',
      },
    } as Partial<DeployManifest> as DeployManifest,
    { engine: 'void_loop', script: SCRIPT, secretNames: [] },
  );
  if (made.kind !== 'copy') {
    throw new Error(`expected a copy plan, got ${made.reason}`);
  }
  expect(made.dropped).toEqual(
    expect.arrayContaining(['MEDIA (media)', 'LOADER (Worker Loader)', 'PIPE (pipeline)']),
  );
  const { bindings } = securityRuntimeCopyMetadata(
    made,
    { sandbox: TARGET.sandbox },
    { ids: new Map(), fakes: new Map(), projectId: 'proj_1', projectSlug: 'app' },
  );
  expect(bindings).toContainEqual({
    type: 'service',
    name: 'EVENTS',
    service: TARGET.sandbox,
    entrypoint: 'AnalyticsEngineStub',
  });
  expect(bindings.filter(({ name }) => name === 'MEDIA' || name === 'LOADER')).toEqual([]);
});

it('leaves Artifacts out so a scan copy cannot reach the project repositories', () => {
  const made = planSecurityRuntimeCopy(
    {
      version: 11,
      workerMain: 'index.js',
      bindings: { artifacts: ['REPOS'], aiSearch: 'SEARCH' },
    } as Partial<DeployManifest> as DeployManifest,
    { engine: 'void_loop', script: SCRIPT, secretNames: [] },
  );
  if (made.kind !== 'copy') {
    throw new Error(`expected a copy plan, got ${made.reason}`);
  }
  expect(made.dropped).toContain('REPOS (artifacts)');
  expect(made.dropped).toContain('SEARCH (AI Search)');
  const { bindings } = securityRuntimeCopyMetadata(
    made,
    { sandbox: TARGET.sandbox },
    { ids: new Map(), fakes: new Map(), projectId: 'proj_1', projectSlug: 'app' },
  );
  expect(bindings).not.toContainEqual(expect.objectContaining({ name: 'REPOS' }));
});

function useCloudflare(failUpload = false) {
  const calls: Array<{ method: string; path: string }> = [];
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = new URL(String(input)).pathname.replace('/client/v4/accounts/acct', '');
    calls.push({ method, path });
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (method === 'POST' && path === '/d1/database') {
      return ok({ uuid: `uuid-${body.name}` });
    }
    if (method === 'POST' && path === '/storage/kv/namespaces') {
      return ok({ id: `kv-${body.title}` });
    }
    if (path === '/d1/database/live-d1/query') {
      return ok([{ results: [{ type: 'table', name: 'users', sql: 'CREATE TABLE users (id)' }] }]);
    }
    if (path.endsWith('/query')) {
      return ok([{ meta: { rows_written: 1 } }]);
    }
    if (method === 'PUT' && failUpload) {
      return new Response('bad module', { status: 400 });
    }
    return ok({});
  });
  vi.stubGlobal('fetch', fetch);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  return {
    calls,
    deleted: () => calls.flatMap((call) => (call.method === 'DELETE' ? [call.path] : [])),
  };
}

const INPUT = {
  modules: [
    {
      name: 'index.js',
      type: 'application/javascript+module',
      bytes: new TextEncoder().encode('export default {}'),
    },
  ],
  liveD1: new Map([['DB', 'live-d1']]),
  projectId: 'proj_1',
  projectSlug: 'app',
  random: (bytes: number) => new Uint8Array(bytes).fill(7),
};

it('makes no copy when the live schema holds a stored secret value, and cleans up', async () => {
  const cf = useCloudflare();
  await expect(
    createSecurityRuntimeCopy(TARGET, {
      ...INPUT,
      plan: plan(),
      holdsSecret: (text) => text.includes('users'),
    }),
  ).rejects.toBeInstanceOf(SecurityCopySkipped);
  expect(cf.calls.some((call) => call.method === 'PUT')).toBe(false);
  expect(cf.deleted()).toContain(`/d1/database/uuid-${SCRIPT}-d0`);
});

it('deletes every store and the script it made when the upload fails', async () => {
  const cf = useCloudflare(true);
  await expect(createSecurityRuntimeCopy(TARGET, { ...INPUT, plan: plan() })).rejects.toThrow(
    'HTTP 400',
  );
  expect(cf.deleted()).toEqual(
    expect.arrayContaining([
      `/workers/dispatch/namespaces/${TARGET.namespace}/scripts/${SCRIPT}`,
      `/d1/database/uuid-${SCRIPT}-d0`,
      `/storage/kv/namespaces/kv-${SCRIPT}-k0`,
      `/r2/buckets/${SCRIPT}-r0`,
    ]),
  );
});

it.each([7, 8] as const)(
  'omits only managed Flagship bindings from v%i scan uploads',
  (version) => {
    const copy = planSecurityRuntimeCopy(
      { version, bindings: { flagship: true } },
      { engine: 'void_loop', script: SCRIPT, secretNames: ['FLAGS'] },
    );
    if (copy.kind !== 'copy') {
      throw new Error('Expected a Worker copy');
    }
    const { bindings } = securityRuntimeCopyMetadata(copy, TARGET, {
      projectId: INPUT.projectId,
      projectSlug: INPUT.projectSlug,
      ids: new Map(),
      fakes: new Map([['FLAGS', 'fake']]),
    });
    expect(bindings).not.toContainEqual(expect.objectContaining({ type: 'flagship' }));
    expect(bindings.filter(({ name }) => name === 'FLAGS')).toEqual(
      version === 8 ? [] : [{ type: 'secret_text', name: 'FLAGS', text: 'fake' }],
    );
  },
);

it('says when the reaper stops listing before the end of the KV namespaces', async () => {
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  const listed: Array<string> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/storage/kv/namespaces')) {
        listed.push(url.searchParams.get('page') ?? '');
        // Every page is full: the account has more namespaces than one sweep reads.
        return ok(
          Array.from({ length: 100 }, (_, index) => ({ id: `kv-${index}`, title: `app-${index}` })),
        );
      }
      if (url.pathname.endsWith('/r2/buckets')) {
        return ok({ buckets: [] });
      }
      return ok([]);
    }),
  );
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
  } as unknown as Db;

  const reaped = await reapSecurityRuntimeCopies(
    {
      CF_ACCOUNT_ID: 'acct',
      CF_API_TOKEN: 'token-not-printed',
      PLATFORM_INSTALLATION_ID: 'install-1',
    } as Parameters<typeof reapSecurityRuntimeCopies>[0],
    db,
  );

  expect(reaped).toBe(0);
  expect(listed).toHaveLength(50);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('stopped after listing 5000 KV namespaces'),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain('token-not-printed');
});
