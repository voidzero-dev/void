import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Db } from '../../src/db.ts';
import { provisionBindings } from '../../src/provisioning/provision.ts';
import type { DeployManifest, Resource } from '../../src/types.ts';

// Only the database is mocked: the real Cloudflare client runs against a fake
// API, so this covers the create → "already exists" → list → adopt path.
vi.mock('../../src/db', () => ({
  getProjectResources: vi.fn().mockResolvedValue([]),
  createResource: vi.fn(
    (_db: unknown, projectId: string, type: string, cfId: string, bindingName: string) =>
      Promise.resolve({
        id: 'res',
        project_id: projectId,
        type,
        cf_id: cfId,
        binding_name: bindingName,
      }),
  ),
}));

import { createResource, getProjectResources } from '../../src/db.ts';

const ACCOUNT_ID = 'acc';
const PROJECT_ID = 'proj_abc123';
const BASE = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}`;
const PLATFORM = { projectSlug: 'slug', proxyToken: 'proxy-token' };

type Kind = 'd1' | 'kv' | 'queue';
type Item = { id: string; name: string };

const kinds = {
  d1: {
    path: '/d1/database',
    manifest: { version: 1, bindings: { d1: ['DB'] } } satisfies DeployManifest,
    name: 'proj-abc123-db',
    wire: (item: Item) => ({ uuid: item.id, name: item.name }),
    binding: (id: string) => ({ type: 'd1', name: 'DB', id }),
  },
  kv: {
    path: '/storage/kv/namespaces',
    manifest: { version: 1, bindings: { kv: ['KV'] } } satisfies DeployManifest,
    name: 'proj-abc123-kv',
    wire: (item: Item) => ({ id: item.id, title: item.name }),
    binding: (id: string) => ({ type: 'kv_namespace', name: 'KV', namespace_id: id }),
  },
  queue: {
    path: '/queues',
    manifest: {
      version: 3,
      bindings: {},
      queues: [{ name: 'emails', bindingName: 'QUEUE_EMAILS' }],
    } satisfies DeployManifest,
    name: 'proj-abc123-emails',
    wire: (item: Item) => ({ queue_id: item.id, queue_name: item.name }),
    binding: (id: string) => ({
      type: 'queue',
      name: 'QUEUE_EMAILS',
      queue_name: 'proj-abc123-emails',
      queue_id: id,
    }),
  },
} as const;

/**
 * A fake Cloudflare account. Creating `kind` fails with "already exists", and
 * listing returns `items` in pages of at most 2, ignoring
 * any name filter, as the KV and queue list endpoints do.
 */
function fakeAccount(kind: Kind, items: ReadonlyArray<Item>) {
  const requests: Array<{ method: string; url: URL }> = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    requests.push({ method, url });
    if (url.pathname !== new URL(`${BASE}${kinds[kind].path}`).pathname) {
      return Response.json(
        { success: false, errors: [{ code: 7003, message: 'no route' }] },
        { status: 404 },
      );
    }
    if (method === 'POST') {
      return Response.json(
        { success: false, errors: [{ code: 10_014, message: 'Resource already exists' }] },
        { status: 409 },
      );
    }
    if (method !== 'GET') {
      return Response.json(
        { success: false, errors: [{ code: 1, message: method }] },
        { status: 405 },
      );
    }
    const page = Number(url.searchParams.get('page') ?? '1');
    // Like a provider page-size limit: at most 2 per page, whatever was asked.
    const perPage = Math.min(Number(url.searchParams.get('per_page') ?? '2'), 2);
    const result = items
      .slice((page - 1) * perPage, page * perPage)
      .map((item) => kinds[kind].wire(item));
    return Response.json({
      success: true,
      errors: [],
      result,
      result_info: {
        page,
        per_page: perPage,
        count: result.length,
        total_count: items.length,
        total_pages: Math.ceil(items.length / perPage),
      },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return requests;
}

function provision(kind: Kind) {
  return provisionBindings(
    {} as Db,
    ACCOUNT_ID,
    'token',
    PROJECT_ID,
    kinds[kind].manifest,
    'void-proxy',
    PLATFORM,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getProjectResources).mockResolvedValue([]);
});
afterEach(() => vi.unstubAllGlobals());

describe.each(['d1', 'kv', 'queue'] as const)('%s "already exists" adoption', (kind) => {
  const name = kinds[kind].name;

  it('adopts only the resource with the exact name, past similarly named ones', async () => {
    const requests = fakeAccount(kind, [
      { id: 'other-project', name: 'proj-other-kv' },
      { id: 'prefix-match', name: `${name}-2` },
      { id: 'suffix-match', name: `x${name}` },
      { id: 'exact', name },
    ]);

    const bindings = await provision(kind);

    expect(bindings).toContainEqual(kinds[kind].binding('exact'));
    expect(createResource).toHaveBeenCalledWith(
      expect.anything(),
      PROJECT_ID,
      kind,
      'exact',
      expect.any(String),
    );
    expect(requests.filter((request) => request.method === 'DELETE')).toEqual([]);
  });

  it('fails instead of adopting another resource when none has the exact name', async () => {
    const requests = fakeAccount(kind, [
      { id: 'prefix-match', name: `${name}-2` },
      { id: 'other-project', name: 'proj-other' },
    ]);

    await expect(provision(kind)).rejects.toThrow(name);

    expect(createResource).not.toHaveBeenCalled();
    expect(requests.filter((request) => request.method === 'DELETE')).toEqual([]);
  });

  it('keeps an already recorded resource without creating or listing anything', async () => {
    const requests = fakeAccount(kind, []);
    vi.mocked(getProjectResources).mockResolvedValue([
      {
        id: 'res',
        project_id: PROJECT_ID,
        type: kind,
        cf_id: 'recorded-id',
        binding_name: kind === 'd1' ? 'DB' : kind === 'kv' ? 'KV' : 'emails',
      } as Resource,
    ]);

    const bindings = await provision(kind);

    expect(bindings).toContainEqual(kinds[kind].binding('recorded-id'));
    expect(createResource).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });
});
