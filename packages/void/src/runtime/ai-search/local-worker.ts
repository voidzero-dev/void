/**
 * The AI Search namespace binding of `void dev` and `void/testing`: Cloudflare has no local
 * simulator for it. Items, metadata filters, deletes and keyword search work on this machine.
 * Anything that needs an embedding or language model throws.
 */
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import type { LocalAiSearchStore, LocalSearchConfig, StoredSearchItem } from './local-store.ts';

export { LocalAiSearchStore } from './local-store.ts';

type LocalAiSearchEnv = Readonly<{ STORE: DurableObjectNamespace<LocalAiSearchStore> }>;
type LocalNamespace = DurableObjectStub<LocalAiSearchStore>;

function needsCloudflare(feature: string): string {
  return `${feature} needs Cloudflare, and this is the local AI Search index. Set \`remote: true\` on the binding in void.config.ts to use the deployed one.`;
}

/** The most results a search returns, and the most items a list returns, on Cloudflare. */
const MAX_RESULTS = 50;

let warnedAboutHybrid = false;

/** Options that make Cloudflare read a website, bucket or database, or run a language model. */
const REMOTE_CONFIG_KEYS: ReadonlyArray<keyof AiSearchConfig> = [
  'type',
  'source',
  'source_params',
  'token_id',
  'rewrite_query',
  'reranking',
  'ai_search_model',
  'rewrite_model',
];

function assertLocalConfig(config: Partial<AiSearchConfig>): void {
  for (const key of REMOTE_CONFIG_KEYS) {
    if (config[key]) {
      throw new Error(needsCloudflare(`The \`${key}\` option`));
    }
  }
}

type SearchListPage<T> = {
  result: Array<T>;
  result_info: { count: number; page: number; per_page: number; total_count: number };
};

function searchListPage<T>(
  all: ReadonlyArray<T>,
  params: { page?: number; per_page?: number },
): SearchListPage<T> {
  const number = params.page ?? 1;
  const size = params.per_page ?? 20;
  const result = all.slice((number - 1) * size, number * size);
  return {
    result,
    result_info: { count: result.length, page: number, per_page: size, total_count: all.length },
  };
}

function itemInfo(item: StoredSearchItem): AiSearchItemInfo {
  const created = new Date(item.createdAt).toISOString();
  return {
    id: item.id,
    key: item.key,
    status: 'completed',
    chunks_count: 1,
    file_size: new TextEncoder().encode(item.text).length,
    metadata: { ...item.metadata },
    source_id: 'builtin',
    created_at: created,
    last_seen_at: created,
  };
}

function instanceInfo({
  config,
  createdAt,
}: {
  config: LocalSearchConfig;
  createdAt: number;
}): AiSearchInstanceInfo {
  return {
    ...config,
    index_method: { vector: true, keyword: true, ...config.index_method },
    cache: config.cache ?? true,
    created_at: new Date(createdAt).toISOString(),
  };
}

async function readText(content: ReadableStream | Blob | string): Promise<string> {
  if (typeof content === 'string') {
    return content;
  }
  const bytes = await new Response(content).arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(needsCloudflare('Indexing a file that is not plain text'));
  }
}

function queryText(request: AiSearchSearchRequest | AiSearchMultiSearchRequest): string {
  const query =
    request.query ??
    request.messages?.filter(({ role }: AiSearchMessage) => role === 'user').at(-1)?.content;
  if (!query) {
    throw new Error('An AI Search request needs `query` or a user message.');
  }
  return query;
}

async function searchInstance(
  store: LocalNamespace,
  instance: string,
  request: AiSearchSearchRequest | AiSearchMultiSearchRequest,
): Promise<AiSearchSearchResponse['chunks']> {
  const query = queryText(request);
  const { retrieval = {}, query_rewrite: rewrite } = request.ai_search_options ?? {};
  const { config } = await store.instance(instance);
  const { vector = true, keyword = true } = config.index_method ?? {};
  const mode =
    retrieval.retrieval_type ?? (vector && keyword ? 'hybrid' : vector ? 'vector' : 'keyword');
  if ((mode !== 'keyword' && !vector) || (mode !== 'vector' && !keyword)) {
    throw new Error(
      `The index "${instance}" does not support ${mode} search. Check its index_method.`,
    );
  }
  if (rewrite?.enabled) {
    throw new Error(needsCloudflare('Query rewriting'));
  }
  if (request.ai_search_options?.reranking?.enabled) {
    throw new Error(needsCloudflare('Reranking'));
  }
  const limit = retrieval.max_num_results ?? config.max_num_results ?? 10;
  if (limit < 1 || limit > MAX_RESULTS) {
    throw new Error(`\`max_num_results\` must be from 1 to ${MAX_RESULTS}.`);
  }
  if (mode === 'vector') {
    throw new Error(needsCloudflare('Vector search'));
  }
  if (mode === 'hybrid' && !warnedAboutHybrid) {
    warnedAboutHybrid = true;
    console.warn(
      '[void] Hybrid AI Search returns only keyword matches here. Vector matches need Cloudflare.',
    );
  }
  const hits = await store.search(instance, {
    query,
    filters: retrieval.filters,
    matchMode: retrieval.keyword_match_mode,
    limit,
  });
  const best = hits[0]?.rank ?? 0;
  return hits.map(({ item, rank }, index) => {
    const { filename: _filename, folder: _folder, timestamp, ...metadata } = item.metadata;
    return {
      id: item.id,
      type: 'text',
      // Cloudflare's scores run from 0 to 1.
      score: best > 0 ? rank / best : 1,
      text: retrieval.metadata_only ? '' : item.text,
      item: { key: item.key, timestamp: Number(timestamp), metadata },
      scoring_details: { keyword_score: rank, keyword_rank: index + 1 },
    };
  });
}

class LocalSearchItem extends RpcTarget {
  readonly #read: () => Promise<StoredSearchItem>;

  constructor(store: LocalNamespace, instance: string, id: string) {
    super();
    this.#read = async () => await store.item(instance, id);
  }

  async info(): Promise<AiSearchItemInfo> {
    return itemInfo(await this.#read());
  }

  async sync(): Promise<AiSearchItemInfo> {
    return itemInfo(await this.#read());
  }

  async download(): Promise<AiSearchItemContentResult> {
    const { key, text } = await this.#read();
    return {
      body: new Blob([text]).stream(),
      contentType: 'text/plain',
      filename: key,
      size: new TextEncoder().encode(text).length,
    };
  }

  async chunks(): Promise<AiSearchItemChunksResponse> {
    const { id, key, text } = await this.#read();
    const end = new TextEncoder().encode(text).length;
    return {
      result: [{ id, text, start_byte: 0, end_byte: end, item: { key } }],
      result_info: { count: 1, total: 1, limit: 20, offset: 0 },
    };
  }

  async logs(): Promise<AiSearchItemLogsResponse> {
    await this.#read();
    return { result: [], result_info: { count: 0, per_page: 50, cursor: null, truncated: false } };
  }
}

/** The types leave out two lookups that the binding supports. */
type LocalListItemsParams = AiSearchListItemsParams & { key?: string; item_id?: string };

class LocalSearchItems extends RpcTarget {
  readonly #store: LocalNamespace;
  readonly #instance: string;

  constructor(store: LocalNamespace, instance: string) {
    super();
    this.#store = store;
    this.#instance = instance;
  }

  async upload(
    name: string,
    content: ReadableStream | Blob | string,
    options?: AiSearchUploadItemOptions,
  ): Promise<AiSearchItemInfo> {
    const text = await readText(content);
    const { item, warnings } = await this.#store.putItem(
      this.#instance,
      name,
      text,
      options?.metadata ?? {},
    );
    return { ...itemInfo(item), ...(warnings.length > 0 && { warnings }) };
  }

  /** Local items are searchable at once, so there is nothing to wait for. */
  uploadAndPoll(
    name: string,
    content: ReadableStream | Blob | string,
    options?: AiSearchUploadItemOptions,
  ): Promise<AiSearchItemInfo> {
    return this.upload(name, content, options);
  }

  async list(params: LocalListItemsParams = {}): Promise<AiSearchListItemsResponse> {
    if ((params.per_page ?? 1) > MAX_RESULTS) {
      throw new Error(`\`per_page\` can be at most ${MAX_RESULTS}.`);
    }
    const filter: unknown = params.metadata_filter && JSON.parse(params.metadata_filter);
    const items = await this.#store.items(this.#instance, params.search ?? '', filter || undefined);
    const found = items
      .map(itemInfo)
      .filter(
        ({ id, key, source_id: source, status }) =>
          id === (params.item_id ?? id) &&
          key === (params.key ?? key) &&
          source === (params.source ?? source) &&
          status === (params.status ?? status),
      );
    return searchListPage(found, params);
  }

  get(id: string): LocalSearchItem {
    return new LocalSearchItem(this.#store, this.#instance, id);
  }

  async delete(id: string): Promise<void> {
    await this.#store.deleteItem(this.#instance, id);
  }
}

class LocalSearchInstance extends RpcTarget {
  readonly #store: LocalNamespace;
  readonly #id: string;

  constructor(store: LocalNamespace, id: string) {
    super();
    this.#store = store;
    this.#id = id;
  }

  get items(): LocalSearchItems {
    return new LocalSearchItems(this.#store, this.#id);
  }

  get jobs(): never {
    throw new Error(needsCloudflare('`jobs`'));
  }

  async search(request: AiSearchSearchRequest): Promise<AiSearchSearchResponse> {
    const chunks = await searchInstance(this.#store, this.#id, request);
    return { search_query: queryText(request), chunks };
  }

  chatCompletions(): never {
    throw new Error(needsCloudflare('`chatCompletions()`'));
  }

  async info(): Promise<AiSearchInstanceInfo> {
    return instanceInfo(await this.#store.instance(this.#id));
  }

  async update(changes: Partial<AiSearchConfig>): Promise<AiSearchInstanceInfo> {
    assertLocalConfig(changes);
    await this.#store.updateInstance(this.#id, changes);
    return await this.info();
  }

  async stats(): Promise<AiSearchStatsResponse> {
    const completed = (await this.#store.items(this.#id, '', undefined)).length;
    return { queued: 0, running: 0, completed, error: 0, skipped: 0, outdated: 0 };
  }
}

export class LocalAiSearch extends WorkerEntrypoint<LocalAiSearchEnv, { namespace: string }> {
  get #store(): LocalNamespace {
    return this.env.STORE.getByName(this.ctx.props.namespace);
  }

  get(id: string): LocalSearchInstance {
    return new LocalSearchInstance(this.#store, id);
  }

  async create(config: AiSearchConfig): Promise<LocalSearchInstance> {
    assertLocalConfig(config);
    await this.#store.createInstance(config);
    return this.get(config.id);
  }

  async list(params: AiSearchListInstancesParams = {}): Promise<AiSearchListResponse> {
    return searchListPage(
      (await this.#store.instances(params.search ?? '')).map(instanceInfo),
      params,
    );
  }

  async delete(id: string): Promise<void> {
    await this.#store.deleteInstance(id);
  }

  async search(request: AiSearchMultiSearchRequest): Promise<AiSearchMultiSearchResponse> {
    const ids = request.ai_search_options.instance_ids;
    if (ids.length < 1 || ids.length > 10) {
      throw new Error('A search across instances needs 1 to 10 `instance_ids`.');
    }
    const found = await Promise.all(
      ids.map(async (id) =>
        (await searchInstance(this.#store, id, request)).map((chunk) => ({
          ...chunk,
          instance_id: id,
        })),
      ),
    );
    const limit = request.ai_search_options.retrieval?.max_num_results ?? 10;
    const chunks = found
      .flat()
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return { search_query: queryText(request), chunks };
  }

  chatCompletions(): never {
    throw new Error(needsCloudflare('`chatCompletions()`'));
  }
}

export default {
  fetch: (): Response =>
    new Response('The local AI Search index has no HTTP endpoint.', { status: 404 }),
};
