import { mapPool } from '@void/deploy-core/async';
import type { IsrCacheMetadata } from '@void/isr';
import { R2_CALLS_AWAITING_HEADERS } from './concurrency.ts';

const PREFIX = 'isr-cache/';
/** R2 deletes at most this many keys in one call. */
const R2_DELETE_BATCH = 1000;

export function isrObjectPrefix(projectId: string): string {
  return `${PREFIX}${projectId}/`;
}

export interface IsrStore {
  getWithMetadata<Metadata = IsrCacheMetadata>(
    key: string,
    type?: 'arrayBuffer',
  ): Promise<{
    value: ArrayBuffer | null;
    metadata: Metadata | null;
  }>;
  put(key: string, value: ArrayBuffer, options: { metadata: IsrCacheMetadata }): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<IsrListPage>;
  /**
   * Deletes the keys of one listed page from the store that listed them. An R2
   * page is removed in bulk. Legacy KV has no bulk delete binding, and a key
   * stored in both is listed from each, so neither page touches the other store.
   */
  deletePage(page: Pick<IsrListPage, 'keys' | 'source'>): Promise<void>;
}

export type IsrListPage = {
  keys: Array<{ name: string }>;
  list_complete: boolean;
  cursor?: string;
  /** The store that listed these keys. */
  source: 'r2' | 'kv';
};

/**
 * R2 is authoritative: an eventually consistent KV read after a purge can
 * otherwise repopulate the edge with deleted HTML for its entire original TTL.
 * Legacy KV participates only in purge/cleanup, never in serving or writing.
 */
export function createIsrStore(bucket: R2Bucket, legacy?: KVNamespace): IsrStore {
  return {
    async getWithMetadata<Metadata = IsrCacheMetadata>(key: string) {
      const object = await bucket.get(PREFIX + key);
      if (!object) {
        return { value: null, metadata: null };
      }
      return {
        value: await object.arrayBuffer(),
        metadata: JSON.parse(object.customMetadata?.isr ?? 'null') as Metadata | null,
      };
    },
    async put(key, value, { metadata }) {
      await bucket.put(PREFIX + key, value, {
        customMetadata: { isr: JSON.stringify(metadata) },
      });
    },
    async delete(key) {
      await bucket.delete(PREFIX + key);
      try {
        await legacy?.delete(key);
      } catch (error) {
        // Legacy bodies are never served; their cleanup must not block the edge purge.
        console.warn('[api] Legacy ISR KV cleanup failed.', error);
      }
    },
    async has(key) {
      return (await bucket.head(PREFIX + key)) !== null;
    },
    async list({ prefix, cursor, limit }) {
      if (legacy && cursor?.startsWith('kv:')) {
        const page = await legacy.list({ prefix, cursor: cursor.slice(3) || undefined, limit });
        return {
          keys: page.keys,
          list_complete: page.list_complete,
          cursor: page.list_complete ? undefined : `kv:${page.cursor}`,
          source: 'kv',
        };
      }
      const page = await bucket.list({
        prefix: PREFIX + prefix,
        cursor: cursor?.slice(3),
        limit,
      });
      return {
        keys: page.objects.map(({ key }) => ({ name: key.slice(PREFIX.length) })),
        list_complete: !page.truncated && !legacy,
        cursor: page.truncated ? `r2:${page.cursor}` : legacy ? 'kv:' : undefined,
        source: 'r2',
      };
    },
    async deletePage({ keys, source }) {
      if (source === 'r2') {
        for (let index = 0; index < keys.length; index += R2_DELETE_BATCH) {
          await bucket.delete(
            keys.slice(index, index + R2_DELETE_BATCH).map(({ name }) => PREFIX + name),
          );
        }
        return;
      }
      await mapPool(
        keys,
        async ({ name }) => {
          try {
            await legacy?.delete(name);
          } catch (error) {
            // Legacy bodies are never served; their cleanup must not block the edge purge.
            console.warn('[api] Legacy ISR KV cleanup failed.', error);
          }
        },
        { concurrency: R2_CALLS_AWAITING_HEADERS },
      );
    },
  };
}
