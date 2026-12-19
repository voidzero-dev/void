import { DurableObject } from 'cloudflare:workers';
import { matchesMetadataFilter, parseMetadataFilter, searchError } from './filter.ts';

/** The settings that change what the local index does. The rest are kept and reported back. */
export type LocalSearchConfig = Pick<
  AiSearchConfig,
  | 'id'
  | 'index_method'
  | 'indexing_options'
  | 'retrieval_options'
  | 'custom_metadata'
  | 'cache'
  | 'max_num_results'
>;

type SearchMetadataValue = string | number | boolean;

export type StoredSearchItem = Readonly<{
  id: string;
  key: string;
  text: string;
  /** The declared custom fields, plus Cloudflare's `filename`, `folder` and `timestamp`. */
  metadata: Readonly<Record<string, SearchMetadataValue>>;
  createdAt: number;
}>;

/** Why Cloudflare stores a metadata field without letting searches filter on it. */
export type SearchMetadataWarning = Readonly<{
  code: 'custom_metadata_field_not_filterable' | 'custom_metadata_value_not_indexed';
  field: string;
  expected_type?: string;
}>;

export type LocalSearchRequest = Readonly<{
  query: string;
  filters: unknown;
  matchMode: 'and' | 'or' | undefined;
  limit: number;
}>;

export type LocalSearchHit = Readonly<{ item: StoredSearchItem; rank: number }>;

const INSTANCE_ID = /^(?=.{1,64}$)[a-z0-9_]+(?:-[a-z0-9_]+)*$/;
const RESERVED_FIELDS: ReadonlySet<string> = new Set(['timestamp', 'folder', 'filename', 'file']);
const MAX_CUSTOM_FIELDS = 5;
const MAX_KEY_LENGTH = 128;

type ItemRow = {
  id: string;
  key: string;
  text: string;
  metadata: string;
  created_at: number;
};

function storedItem(row: ItemRow): StoredSearchItem {
  return {
    id: row.id,
    key: row.key,
    text: row.text,
    metadata: JSON.parse(row.metadata) as StoredSearchItem['metadata'],
    createdAt: row.created_at,
  };
}

function checkConfig(config: LocalSearchConfig): void {
  const fields = config.custom_metadata ?? [];
  if (fields.length > MAX_CUSTOM_FIELDS) {
    throw new Error(`custom_metadata can have at most ${MAX_CUSTOM_FIELDS} fields.`);
  }
  for (const { field_name: name } of fields) {
    if (RESERVED_FIELDS.has(name.toLowerCase())) {
      throw new Error(`custom_metadata cannot use the reserved name "${name}".`);
    }
  }
}

function customFields(config: LocalSearchConfig): Map<string, string> {
  return new Map(
    (config.custom_metadata ?? []).map(({ field_name: name, data_type: type }) => [
      name.toLowerCase(),
      type,
    ]),
  );
}

/** A metadata string as Cloudflare indexes it for the field's type, or null when it can't. */
function typedValue(value: string, type: string): SearchMetadataValue | null {
  switch (type) {
    case 'number': {
      const number = Number.parseFloat(value);
      return Number.isNaN(number) ? null : number;
    }
    case 'boolean':
      return ['true', '1', 'yes'].includes(value.toLowerCase());
    case 'datetime': {
      const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
      return Number.isNaN(time) ? null : time;
    }
    default:
      return value;
  }
}

/** One AI Search namespace on this machine: its indexes, their items and a keyword index. */
export class LocalAiSearchStore extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS instances (
        id TEXT PRIMARY KEY, config TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS items (
        row INTEGER PRIMARY KEY, instance TEXT NOT NULL, id TEXT NOT NULL UNIQUE, key TEXT NOT NULL,
        text TEXT NOT NULL, metadata TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE (instance, key));
      CREATE VIRTUAL TABLE IF NOT EXISTS words_porter USING fts5(text, tokenize='porter unicode61');
      CREATE VIRTUAL TABLE IF NOT EXISTS words_trigram USING fts5(text, tokenize='trigram');
    `);
  }

  createInstance(config: LocalSearchConfig): void {
    if (!INSTANCE_ID.test(config.id)) {
      throw new Error(
        `"${config.id}" is not a valid AI Search instance ID. Use 1 to 64 lowercase letters, digits, underscores and single hyphens.`,
      );
    }
    checkConfig(config);
    if (this.#find(config.id)) {
      throw searchError('AiSearchError', 'ai_search_with_this_name_already_exist');
    }
    this.ctx.storage.sql.exec(
      'INSERT INTO instances VALUES (?, ?, ?)',
      config.id,
      JSON.stringify(config),
      Date.now(),
    );
  }

  instance(id: string): { config: LocalSearchConfig; createdAt: number } {
    const found = this.#find(id);
    if (!found) {
      throw searchError('AiSearchNotFoundError', 'ai_search_not_found');
    }
    return found;
  }

  instances(search: string): Array<{ config: LocalSearchConfig; createdAt: number }> {
    return this.ctx.storage.sql
      .exec<{ config: string; created_at: number }>(
        'SELECT config, created_at FROM instances ORDER BY created_at DESC, id',
      )
      .toArray()
      .map((row) => ({
        config: JSON.parse(row.config) as LocalSearchConfig,
        createdAt: row.created_at,
      }))
      .filter(({ config }) => config.id.includes(search));
  }

  updateInstance(id: string, changes: Partial<LocalSearchConfig>): void {
    const config = { ...this.instance(id).config, ...changes, id };
    checkConfig(config);
    this.ctx.storage.sql.exec(
      'UPDATE instances SET config = ? WHERE id = ?',
      JSON.stringify(config),
      id,
    );
  }

  deleteInstance(id: string): void {
    this.instance(id);
    this.ctx.storage.transactionSync(() => {
      for (const { row } of this.ctx.storage.sql
        .exec<{ row: number }>('SELECT row FROM items WHERE instance = ?', id)
        .toArray()) {
        this.#deleteRow(row);
      }
      this.ctx.storage.sql.exec('DELETE FROM instances WHERE id = ?', id);
    });
  }

  putItem(
    instance: string,
    key: string,
    text: string,
    metadata: Readonly<Record<string, unknown>>,
  ): { item: StoredSearchItem; warnings: Array<SearchMetadataWarning> } {
    const { config } = this.instance(instance);
    if (key.length > MAX_KEY_LENGTH) {
      throw searchError('AiSearchError', 'filename_exceeds_maximum_length');
    }
    const now = Date.now();
    const fields = customFields(config);
    const custom = new Map<string, SearchMetadataValue>();
    const warnings: Array<SearchMetadataWarning> = [];
    for (const [name, value] of Object.entries(metadata)) {
      // The types allow any value, but Cloudflare accepts only strings.
      if (typeof value !== 'string') {
        throw searchError(
          'AiSearchError',
          `invalid_metadata_format. Send "${name}" as a string, such as String(value).`,
        );
      }
      const type = fields.get(name.toLowerCase());
      if (type === undefined) {
        warnings.push({ code: 'custom_metadata_field_not_filterable', field: name });
        continue;
      }
      const typed = typedValue(value, type);
      if (typed === null) {
        warnings.push({
          code: 'custom_metadata_value_not_indexed',
          field: name,
          expected_type: type,
        });
        continue;
      }
      custom.set(name.toLowerCase(), typed);
    }
    const stored = {
      ...Object.fromEntries(custom),
      filename: key,
      folder: key.slice(0, key.lastIndexOf('/') + 1),
      timestamp: now - (now % 60_000),
    };
    return this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      const [previous] = sql
        .exec<{ row: number; id: string }>(
          'SELECT row, id FROM items WHERE instance = ? AND key = ?',
          instance,
          key,
        )
        .toArray();
      if (previous) {
        this.#deleteRow(previous.row);
      }
      // A replaced item keeps its ID.
      const id = previous?.id ?? crypto.randomUUID().replaceAll('-', '');
      const { row } = sql
        .exec<{ row: number }>(
          'INSERT INTO items (instance, id, key, text, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING row',
          instance,
          id,
          key,
          text,
          JSON.stringify(stored),
          now,
        )
        .one();
      sql.exec('INSERT INTO words_porter (rowid, text) VALUES (?, ?)', row, text);
      sql.exec('INSERT INTO words_trigram (rowid, text) VALUES (?, ?)', row, text);
      return { item: { id, key, text, metadata: stored, createdAt: now }, warnings };
    });
  }

  item(instance: string, id: string): StoredSearchItem {
    this.instance(instance);
    const [row] = this.ctx.storage.sql
      .exec<ItemRow>('SELECT * FROM items WHERE instance = ? AND id = ?', instance, id)
      .toArray();
    if (!row) {
      throw searchError('AiSearchNotFoundError', 'item_not_found');
    }
    return storedItem(row);
  }

  items(instance: string, search: string, filter: unknown): Array<StoredSearchItem> {
    const conditions = this.#conditions(instance, filter);
    return this.ctx.storage.sql
      .exec<ItemRow>('SELECT * FROM items WHERE instance = ? ORDER BY row', instance)
      .toArray()
      .map(storedItem)
      .filter(
        (item) =>
          item.key.toLowerCase().includes(search.toLowerCase()) &&
          matchesMetadataFilter(item, conditions),
      );
  }

  deleteItem(instance: string, id: string): void {
    this.item(instance, id);
    this.ctx.storage.transactionSync(() => {
      const { row } = this.ctx.storage.sql
        .exec<{ row: number }>('SELECT row FROM items WHERE id = ?', id)
        .one();
      this.#deleteRow(row);
    });
  }

  search(instance: string, request: LocalSearchRequest): Array<LocalSearchHit> {
    const { config } = this.instance(instance);
    const conditions = this.#conditions(instance, request.filters);
    const terms = request.query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (terms.length === 0) {
      return [];
    }
    const mode = request.matchMode ?? config.retrieval_options?.keyword_match_mode ?? 'and';
    const table =
      config.indexing_options?.keyword_tokenizer === 'trigram' ? 'words_trigram' : 'words_porter';
    return this.ctx.storage.sql
      .exec<ItemRow & { rank: number }>(
        `SELECT items.*, bm25(${table}) AS rank FROM ${table} JOIN items ON items.row = ${table}.rowid
         WHERE ${table} MATCH ? AND items.instance = ? ORDER BY rank, items.row`,
        terms.map((term) => `"${term}"`).join(mode === 'and' ? ' AND ' : ' OR '),
        instance,
      )
      .toArray()
      .map((row) => ({ item: storedItem(row), rank: -row.rank }))
      .filter(({ item }) => matchesMetadataFilter(item, conditions))
      .slice(0, request.limit);
  }

  #conditions(instance: string, filter: unknown) {
    return parseMetadataFilter(
      filter,
      new Set(customFields(this.instance(instance).config).keys()),
    );
  }

  #find(id: string): { config: LocalSearchConfig; createdAt: number } | undefined {
    const [row] = this.ctx.storage.sql
      .exec<{ config: string; created_at: number }>(
        'SELECT config, created_at FROM instances WHERE id = ?',
        id,
      )
      .toArray();
    return (
      row && { config: JSON.parse(row.config) as LocalSearchConfig, createdAt: row.created_at }
    );
  }

  #deleteRow(row: number): void {
    const { sql } = this.ctx.storage;
    sql.exec('DELETE FROM items WHERE row = ?', row);
    sql.exec('DELETE FROM words_porter WHERE rowid = ?', row);
    sql.exec('DELETE FROM words_trigram WHERE rowid = ?', row);
  }
}
