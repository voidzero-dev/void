import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { deleteSearchItems, openSearchInstance } from '../../src/runtime/ai-search/index.ts';

type ListedMessage = { id: string; key: string };

/** An instance whose list order changes between pages, as Cloudflare's does while items index. */
function reorderingInstance(keys: ReadonlyArray<string>, moves: number) {
  const items: Array<ListedMessage> = keys.map((key, index) => ({ id: `id-${index}`, key }));
  let left = moves;
  const instance = {
    items: {
      async list({ page = 1, per_page: size = 20, search = '' }: AiSearchListItemsParams) {
        const found = items.filter(({ key }) => key.includes(search));
        const result = found.slice((page - 1) * size, page * size);
        // The first item of the next page finishes indexing and moves to the front.
        if (left > 0 && found.length > page * size) {
          left -= 1;
          const [moved] = items.splice(items.indexOf(found[page * size]), 1);
          items.unshift(moved);
        }
        return {
          result,
          result_info: { count: result.length, page, per_page: size, total_count: found.length },
        };
      },
      async delete(id: string) {
        const index = items.findIndex((item) => item.id === id);
        if (index < 0) {
          throw new Error('AiSearchNotFoundError: item_not_found');
        }
        items.splice(index, 1);
      },
    },
  };
  return { items, instance: instance as unknown as AiSearchInstance };
}

const names = (count: number, thread: string) =>
  Array.from({ length: count }, (_, index) => `${thread}/m${index}.md`);

describe('deleteSearchItems()', () => {
  it('leaves nothing behind when the list reorders between pages', async () => {
    const { items, instance } = reorderingInstance(
      [...names(120, 'thread-1'), ...names(3, 'thread-10')],
      2,
    );
    expect(await deleteSearchItems(instance, { prefix: 'thread-1/' })).toEqual({
      deleted: 120,
      done: true,
    });
    expect(items.map(({ key }) => key)).toEqual(names(3, 'thread-10'));
  });

  // Cloudflare's `search` matches anywhere in a name, so `1/` also lists `11/`.
  it('finds an item that moved to a page it had already read', async () => {
    const { items, instance } = reorderingInstance([...names(50, '11'), '1/m0.md', '11/z.md'], 1);
    expect(await deleteSearchItems(instance, { prefix: '1/' })).toEqual({ deleted: 1, done: true });
    expect(items.some(({ key }) => key === '1/m0.md')).toBe(false);
  });

  // Cloudflare lists deleted items for a while.
  it('deletes and counts an item once while the list still shows it', async () => {
    const { items, instance } = reorderingInstance(names(3, 'thread'), 0);
    const before = await instance.items.list({ page: 1, per_page: 50 });
    vi.spyOn(instance.items, 'list').mockResolvedValueOnce(before).mockResolvedValueOnce(before);
    const remove = vi.spyOn(instance.items, 'delete');
    expect(await deleteSearchItems(instance, { prefix: 'thread/' })).toEqual({
      deleted: 3,
      done: true,
    });
    expect(remove).toHaveBeenCalledTimes(3);
    expect(items).toEqual([]);
  });

  it('refuses a prefix that too many other names contain', async () => {
    const { instance } = reorderingInstance(names(5100, '11'), 0);
    await expect(deleteSearchItems(instance, { prefix: '1/' })).rejects.toThrow(
      'more than 5,000 item names contain',
    );
  });

  // 5,000 names fill the last page a pass reads, so only Cloudflare's count shows the list ends.
  it('is done when exactly 5,000 other names contain the prefix', async () => {
    const { instance } = reorderingInstance(names(5000, '11'), 0);
    expect(await deleteSearchItems(instance, { prefix: '1/' })).toEqual({ deleted: 0, done: true });
  });

  it('does not take a full last page without a count for the end of the list', async () => {
    const { instance } = reorderingInstance(names(5000, '11'), 0);
    const list = instance.items.list.bind(instance.items);
    vi.spyOn(instance.items, 'list').mockImplementation(async (params) => {
      const { result } = await list(params);
      return { result };
    });
    await expect(deleteSearchItems(instance, { prefix: '1/' })).rejects.toThrow(
      'more than 5,000 item names contain',
    );
  });

  it('stops after 500 deletes and says more may be left', async () => {
    const { items, instance } = reorderingInstance(names(520, 'thread'), 0);
    expect(await deleteSearchItems(instance, { prefix: 'thread/' })).toEqual({
      deleted: 500,
      done: false,
    });
    expect(items).toHaveLength(20);
    expect(await deleteSearchItems(instance, { prefix: 'thread/' })).toEqual({
      deleted: 20,
      done: true,
    });
  });

  it('waits and tries again when Cloudflare limits the rate', async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { items, instance } = reorderingInstance(names(30, 'thread'), 0);
    const remove = instance.items.delete;
    let refusals = 12;
    instance.items.delete = async (id) => {
      if (refusals > 0) {
        refusals -= 1;
        throw new Error('AiSearchError: You are being rate limited.');
      }
      await remove(id);
    };
    const result = deleteSearchItems(instance, { prefix: 'thread/' });
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ deleted: 30, done: true });
    expect(items).toEqual([]);
  });

  it('refuses an empty prefix, which would delete everything', async () => {
    const { instance } = reorderingInstance(names(1, 'thread'), 0);
    await expect(deleteSearchItems(instance, { prefix: '' })).rejects.toThrow('needs a prefix');
  });
});

describe('openSearchInstance()', () => {
  /** A namespace whose new instance keeps answering "not found" for `lag` calls. */
  function laggingNamespace(lag: number) {
    const created: Array<AiSearchConfig> = [];
    let unanswered = lag;
    let infoCalls = 0;
    const namespace = {
      get: () => ({
        async info() {
          infoCalls += 1;
          if (created.length === 0 || unanswered-- > 0) {
            throw new Error('AiSearchNotFoundError: ai_search_not_found');
          }
          return {};
        },
      }),
      async create(config: AiSearchConfig) {
        if (created.length > 0) {
          throw new Error('AiSearchError: ai_search_with_this_name_already_exist');
        }
        created.push(config);
      },
    };
    return {
      created,
      infoCalls: () => infoCalls,
      namespace: namespace as unknown as AiSearchNamespace,
    };
  }

  it('creates once for concurrent first uses, and waits until the instance answers', async () => {
    const { created, infoCalls, namespace } = laggingNamespace(2);
    await Promise.all([
      openSearchInstance(namespace, { id: 'messages' }),
      openSearchInstance(namespace, { id: 'messages' }),
    ]);
    expect(created).toEqual([{ cache: false, id: 'messages' }]);
    const calls = infoCalls();
    await openSearchInstance(namespace, { id: 'messages' });
    expect(infoCalls()).toBe(calls);
  });

  it('keeps a cache the app asks for', async () => {
    const { created, namespace } = laggingNamespace(0);
    await openSearchInstance(namespace, { id: 'docs', cache: true });
    expect(created).toEqual([{ cache: true, id: 'docs' }]);
  });
});
