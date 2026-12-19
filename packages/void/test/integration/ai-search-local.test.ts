import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import { createTestApp } from '../../src/testing/index.ts';
import type { TestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');

// A chat app: people search the messages of the projects they belong to.
const files = {
  'package.json': '{"name":"ai-search-app","type":"module"}',
  'vite.config.ts':
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  'void.config.ts': `export default {
    worker: { compatibility_date: '2026-04-01' },
    cloudflare: {
      ai_search_namespaces: [
        { binding: 'SEARCH', namespace: 'chat' },
        { binding: 'OTHER_SEARCH', namespace: 'other' },
      ],
    },
  };`,
  'src/message-index.ts': `import { openSearchInstance } from 'void/ai-search';
    export const messageIndex = (search) => openSearchInstance(search, {
      id: 'messages',
      custom_metadata: [
        { field_name: 'project', data_type: 'text' },
        { field_name: 'seq', data_type: 'number' },
        { field_name: 'at', data_type: 'datetime' },
      ],
    });`,
  'routes/messages.ts': `import { messageIndex } from '../src/message-index.ts';
    export const PUT = async (c) => {
      const { thread, id, text, project, seq, at } = await c.req.json();
      const index = await messageIndex(c.env.SEARCH);
      const item = await index.items.upload(thread + '/' + id + '.md', text, {
        metadata: { project, seq: String(seq ?? 0), ...(at && { at }) },
      });
      return c.json(item);
    };`,
  'routes/search.ts': `import { messageIndex } from '../src/message-index.ts';
    export const POST = async (c) => {
      const { query, ...retrieval } = await c.req.json();
      const index = await messageIndex(c.req.query('other') ? c.env.OTHER_SEARCH : c.env.SEARCH);
      try {
        const { chunks } = await index.search({ query, ai_search_options: { retrieval } });
        return c.json(chunks.map((chunk) => chunk.item.key));
      } catch (error) {
        return c.json({ error: error.message });
      }
    };`,
  'routes/threads.ts': `import { deleteSearchItems } from 'void/ai-search';
    import { messageIndex } from '../src/message-index.ts';
    export const DELETE = async (c) => {
      const index = await messageIndex(c.env.SEARCH);
      let total = 0;
      for (let done = false; !done; ) {
        const result = await deleteSearchItems(index, { prefix: c.req.query('thread') + '/' });
        total += result.deleted;
        done = result.done;
      }
      return c.json({ total });
    };`,
  'routes/filters.ts': `import { messageIndex } from '../src/message-index.ts';
    export const POST = async (c) => {
      const index = await messageIndex(c.env.SEARCH);
      const attempt = async (filters, options = {}) => {
        try {
          const { chunks } = await index.search({ query: 'launch', ai_search_options: { ...options, retrieval: { retrieval_type: 'keyword', filters, ...options.retrieval } } });
          return chunks.length;
        } catch (error) { return error.message; }
      };
      return c.json({
        missing: await attempt({ project: undefined }),
        empty: await attempt({ project: null }),
        long: await attempt({ project: 'p'.repeat(65) }),
        number: await attempt({ project: 5 }),
        none: await attempt({ project: { $in: [] } }),
        many: await attempt(undefined, { retrieval: { max_num_results: 51 } }),
        reranked: await attempt(undefined, { reranking: { enabled: true } }),
      });
    };`,
  'routes/items.ts': `import { messageIndex } from '../src/message-index.ts';
    export const POST = async (c) => {
      const index = await messageIndex(c.env.SEARCH);
      const { result } = await index.items.list(await c.req.json());
      return c.json(result.map(({ id, key }) => ({ id, key })));
    };`,
  'routes/native.ts': `export const POST = async (c) => {
      const attempt = async (call) => { try { return await call(); } catch (error) { return error.message; } };
      const search = c.env.SEARCH;
      return c.json({
        missing: await attempt(() => search.get('nope').info()),
        duplicate: await attempt(() => search.create({ id: 'messages' })),
        bucket: await attempt(() => search.create({ id: 'bucket', type: 'r2', source: 'files' })),
        number: await attempt(() => search.get('messages').items.upload('n.md', 'x', { metadata: { seq: 1 } })),
        listed: (await search.list()).result.map(({ id, cache }) => ({ id, cache })),
      });
    };`,
};

let root: string;

async function writeApp(sources: Record<string, string>): Promise<string> {
  const directory = await createPackageFixtureDir(packageRoot, 'ai-search-');
  await Promise.all(
    Object.entries(sources).map(async ([name, source]) => {
      await mkdir(dirname(join(directory, name)), { recursive: true });
      await writeFile(join(directory, name), source);
    }),
  );
  await mkdir(join(directory, 'node_modules'));
  await symlink(packageRoot, join(directory, 'node_modules/void'), 'junction');
  return directory;
}

beforeAll(async () => {
  root = await writeApp(files);
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

type Search = Readonly<{ query: string; [option: string]: unknown }>;

function client(send: (path: string, init: RequestInit) => Promise<Response>) {
  const json = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const response = await send(path, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return JSON.parse(text) as unknown;
  };
  return {
    add: (thread: string, id: string, project: string, text: string, seq = 0, at?: string) =>
      json('PUT', '/messages', { thread, id, project, text, seq, at }),
    search: (search: Search, path = '/search') =>
      json('POST', path, { retrieval_type: 'keyword', ...search }),
    deleteThread: (thread: string) => json('DELETE', `/threads?thread=${thread}`),
    native: () => json('POST', '/native'),
    filters: () => json('POST', '/filters', {}),
    items: (params: AiSearchListItemsParams & { key?: string; item_id?: string }) =>
      json('POST', '/items', params) as Promise<Array<{ id: string; key: string }>>,
  };
}

describe('the local AI Search index in void/testing', () => {
  let app: TestApp;
  let chat: ReturnType<typeof client>;

  beforeAll(async () => {
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    app = await createTestApp({ root });
    chat = client((path, init) => app.fetch(path, init));
    await chat.add('launch', 'm1', 'website', 'Can we move the launch to the 14th?', 1);
    await chat.add('launch', 'm2', 'website', 'The launch moved. Legal is happy.', 2);
    await chat.add('relaunch', 'm1', 'website', 'Another launch thread.', 3);
    await chat.add('hiring', 'm1', 'people', 'The launch team needs one more person.', 4);
  }, 120_000);

  afterAll(async () => {
    await app?.dispose();
  });

  it('finds words by stem and returns only what the filter allows', async () => {
    expect(await chat.search({ query: 'moving launch' })).toEqual(['launch/m2.md', 'launch/m1.md']);
    const inProjects = (...projects: Array<string>) =>
      chat.search({ query: 'launch', filters: { project: { $in: projects } } });
    expect(await inProjects('people')).toEqual(['hiring/m1.md']);
    expect(await inProjects('nobody')).toEqual([]);
    expect(
      await chat.search({ query: 'launch', filters: { project: 'website', seq: { $gte: 3 } } }),
    ).toEqual(['relaunch/m1.md']);
  });

  // Checked against the deployed service.
  it('compares dates and numbers by value, and skips items without the field', async () => {
    await chat.add('dated', 'm1', 'website', 'A tapioca order.', 7, '2026-05-01T00:00:00Z');
    await chat.add('dated', 'm2', 'website', 'Another tapioca order.', 8);
    const search = (filters: unknown) => chat.search({ query: 'tapioca', filters });
    expect(await search({ at: { $gte: '2026-04-30T00:00:00Z' } })).toEqual(['dated/m1.md']);
    expect(await search({ at: { $lt: Date.parse('2026-05-02') } })).toEqual(['dated/m1.md']);
    expect(await search({ at: { $ne: '2020-01-01T00:00:00Z' } })).toEqual(['dated/m1.md']);
    expect(await search({ seq: '8' })).toEqual(['dated/m2.md']);
  });

  it('keeps two namespaces with the same index name apart', async () => {
    expect(await chat.search({ query: 'launch' }, '/search?other=1')).toEqual([]);
  });

  it('replaces an item, so its old words and old audience stop matching', async () => {
    const first = await chat.add('edit', 'm1', 'website', 'The budget is final.');
    const second = await chat.add('edit', 'm1', 'people', 'The invoice is final.');
    expect((second as { id: string }).id).toBe((first as { id: string }).id);
    expect(await chat.search({ query: 'budget' })).toEqual([]);
    expect(await chat.search({ query: 'invoice', filters: { project: 'website' } })).toEqual([]);
    expect(await chat.search({ query: 'invoice', filters: { project: 'people' } })).toEqual([
      'edit/m1.md',
    ]);
  });

  it('deletes one thread, not another whose name contains it', async () => {
    for (let id = 0; id < 60; id++) {
      await chat.add('long', `m${id}`, 'website', 'A walrus sighting.');
    }
    await chat.add('oblong', 'm1', 'website', 'Another walrus sighting.');
    expect(await chat.deleteThread('long')).toEqual({ total: 60 });
    expect(await chat.search({ query: 'walrus' })).toEqual(['oblong/m1.md']);
    expect(await chat.deleteThread('long')).toEqual({ total: 0 });
  });

  it('refuses a filter that Cloudflare refuses or quietly weakens', async () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `project-${index}`);
    const search = (filters: unknown, mode = 'keyword') =>
      chat.search({ query: 'launch', retrieval_type: mode, filters });
    expect(await search({ project: { $in: ids(40) } })).toEqual([]);
    for (const mode of ['keyword', 'hybrid']) {
      expect(await search({ project: { $in: ids(41) } }, mode)).toEqual({
        error: expect.stringContaining('$in has 41 values, the maximum is 40'),
      });
    }
    for (const seq of [2, { $in: [2, 3] }]) {
      expect(await search({ seq })).toEqual({
        error: expect.stringContaining('Send the value as a string'),
      });
    }
    expect(await search({ team: 'x' })).toEqual({
      error: expect.stringContaining('metadata_filter_unknown_field'),
    });
  });

  // On Cloudflare a missing value drops the condition, so the search returns everything.
  it('refuses filter values that Cloudflare drops, refuses or never matches', async () => {
    expect(await chat.filters()).toEqual({
      missing: expect.stringContaining('"project" has no value'),
      empty: expect.stringContaining('"project" has no value'),
      long: expect.stringContaining('at most 64 UTF-8 byte(s)'),
      number: expect.stringContaining('Send the value as a string'),
      none: 0,
      many: expect.stringContaining('1 to 50'),
      reranked: expect.stringContaining('Reranking needs Cloudflare'),
    });
  });

  it('looks up one item by its name or ID', async () => {
    const [item] = await chat.items({ key: 'launch/m2.md' });
    expect(item.key).toBe('launch/m2.md');
    expect(await chat.items({ item_id: item.id })).toEqual([item]);
    expect(await chat.items({ key: 'launch/m' })).toEqual([]);
    expect(await chat.items({ source: 'elsewhere' })).toEqual([]);
  });

  it('answers a hybrid search with keyword matches and refuses a vector one', async () => {
    expect(
      await chat.search({ query: 'legal', retrieval_type: 'hybrid', filters: { seq: '2' } }),
    ).toEqual(['launch/m2.md']);
    expect(await chat.search({ query: 'legal', retrieval_type: 'vector' })).toEqual({
      error: expect.stringContaining('Vector search needs Cloudflare'),
    });
  });

  it('starts empty again after reset()', async () => {
    await chat.add('reset', 'm1', 'website', 'A trombone solo.');
    expect(await chat.search({ query: 'trombone' })).toEqual(['reset/m1.md']);
    await app.reset();
    expect(await chat.search({ query: 'trombone' })).toEqual([]);
  });

  it('fails like the Cloudflare binding', async () => {
    expect(await chat.native()).toEqual({
      missing: 'AiSearchNotFoundError: ai_search_not_found',
      duplicate: 'AiSearchError: ai_search_with_this_name_already_exist',
      bucket: expect.stringContaining('needs Cloudflare'),
      number: expect.stringContaining('AiSearchError: invalid_metadata_format'),
      // openSearchInstance() turns off the cache that could mix differently filtered searches.
      listed: [{ id: 'messages', cache: false }],
    });
  });
});

it('stops a build whose compatibility date is too old for AI Search', async () => {
  const app = await writeApp({
    ...files,
    'void.config.ts':
      "export default { cloudflare: { ai_search_namespaces: [{ binding: 'SEARCH', namespace: 'chat' }] } };",
  });
  onTestFinished(() => rm(app, { recursive: true, force: true }));
  await expect(
    execFileAsync('vp', ['build'], { cwd: app, encoding: 'utf8' }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining(
      'Set worker.compatibility_date in void.config.ts to 2026-03-27 or later',
    ),
  });
}, 60_000);

it('starts the dev server without a Cloudflare login and keeps items across restarts', async () => {
  const home = await createPackageFixtureDir(packageRoot, 'ai-search-home-');
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const start = async () => {
    const server = await startServer(
      (port) =>
        spawnTestServer(
          'vp',
          ['dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
          {
            cwd: root,
            env: {
              ...process.env,
              HOME: home,
              XDG_CONFIG_HOME: home,
              CLOUDFLARE_API_TOKEN: undefined,
              VOID_INSPECTOR_PORT: 'false',
            },
          },
        ),
      60_000,
    );
    onTestFinished(() => killChild(server.child));
    return {
      server,
      chat: client((path, init) => fetch(server.base + path, init)),
    };
  };

  const first = await start();
  await first.chat.add('launch', 'm1', 'website', 'The ukulele arrived.');
  expect(await first.chat.search({ query: 'ukulele' })).toEqual(['launch/m1.md']);
  await killChild(first.server.child);

  const second = await start();
  expect(await second.chat.search({ query: 'ukulele' })).toEqual(['launch/m1.md']);
}, 150_000);
