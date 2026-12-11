import { isrCachePrefix } from '@void/isr';
import { describe, expect, it } from 'vite-plus/test';
import { legacyIsrCachePrefix } from '../../src/isr-legacy-keys.ts';
import { createIsrStore } from '../../src/isr-store.ts';
import { clearIsrCache } from '../../src/routes/deploy.ts';

// Minimal KV mock: `list({ prefix })` returns seeded keys whose name starts with
// the prefix; `delete(name)` records + removes. Enough to exercise clearIsrCache's
// list/delete loop over each namespace.
function makeKv(keys: Array<string>) {
  const store = new Set(keys);
  const deleted: Array<string> = [];
  const listedPrefixes: Array<string> = [];
  const kv = {
    list: async ({ prefix, cursor }: { prefix: string; cursor?: string }) => {
      if (!cursor) {
        listedPrefixes.push(prefix);
      }
      const matching = [...store].flatMap((name) => (name.startsWith(prefix) ? [{ name }] : []));
      return { keys: matching, list_complete: true, cursor: undefined };
    },
    delete: async (name: string) => {
      store.delete(name);
      deleted.push(name);
    },
  } as unknown as KVNamespace;
  return { kv, deleted, listedPrefixes, store };
}

const emptyBucket = {
  list: async () => ({ objects: [], truncated: false }),
} as unknown as R2Bucket;

describe('clearIsrCache', () => {
  it('clears R2 and legacy KV for an evicted deployment while retaining its neighbor', async () => {
    const current = `${isrCachePrefix('p', 'old')}host/page`;
    const retained = `${isrCachePrefix('p', 'retained')}host/page`;
    const { kv, store: legacy } = makeKv([current, retained]);
    const objects = new Set([`isr-cache/${current}`, `isr-cache/${retained}`]);
    const bucket = {
      list: async ({ prefix }: { prefix: string }) => ({
        objects: [...objects].flatMap((key) => (key.startsWith(prefix) ? [{ key }] : [])),
        truncated: false,
      }),
      delete: async (keys: string | Array<string>) => {
        for (const key of [keys].flat()) {
          objects.delete(key);
        }
      },
    } as unknown as R2Bucket;
    await clearIsrCache(createIsrStore(bucket, kv), 'p', 'old');
    expect([...objects]).toEqual([`isr-cache/${retained}`]);
    expect([...legacy]).toEqual([retained]);
  });

  it('deletes each listed R2 page in one bulk call and legacy keys only from KV', async () => {
    const prefix = isrCachePrefix('p', 'old');
    const objects = Array.from({ length: 2500 }, (_, index) => `isr-cache/${prefix}host/${index}`);
    const bulkDeletes: Array<number> = [];
    const bucket = {
      list: async ({ prefix: listed, cursor }: { prefix: string; cursor?: string }) => {
        const matching = objects.filter((key) => key.startsWith(listed));
        const start = Number(cursor ?? 0);
        const page = matching.slice(start, start + 1000);
        const next = start + page.length;
        return {
          objects: page.map((key) => ({ key })),
          truncated: next < matching.length,
          cursor: String(next),
        };
      },
      delete: async (keys: string | Array<string>) => {
        bulkDeletes.push(Array.isArray(keys) ? keys.length : 1);
      },
    } as unknown as R2Bucket;
    const legacyKey = `${prefix}host/legacy`;
    const { kv, deleted } = makeKv([legacyKey]);

    await clearIsrCache(createIsrStore(bucket, kv), 'p', 'old');

    // One call per listed page instead of one R2 and one KV call per key.
    expect(bulkDeletes).toEqual([1000, 1000, 500]);
    expect(deleted).toEqual([legacyKey]);
  });

  it('sweeps BOTH the v3 host-scoped and the legacy v2 hostless namespace for the deployment', async () => {
    const proj = 'proj1';
    const dep = 'dep1';
    const v3a = `${isrCachePrefix(proj, dep)}example.com/about`; // proj1/isr/v3/dep1/example.com/about
    const v3b = `${isrCachePrefix(proj, dep)}app.void.app/`;
    const v2a = `${legacyIsrCachePrefix(proj, dep)}about`; // proj1/isr/v2/dep1/about
    const v2b = `${legacyIsrCachePrefix(proj, dep)}blog/post`;
    // A different deployment's entries (both namespaces) must survive.
    const otherV3 = `${isrCachePrefix(proj, 'dep2')}example.com/x`;
    const otherV2 = `${legacyIsrCachePrefix(proj, 'dep2')}y`;

    const { kv, deleted, store } = makeKv([v3a, v3b, v2a, v2b, otherV3, otherV2]);
    await clearIsrCache(createIsrStore(emptyBucket, kv), proj, dep);

    // Both namespaces for dep1 are reaped: v2 keys have no expirationTtl and are
    // never re-scanned, so skipping the v2 sweep would leak them forever.
    expect([...deleted].sort()).toEqual([v3a, v3b, v2a, v2b].sort());
    expect(store.has(v2a)).toBe(false);
    expect(store.has(v2b)).toBe(false);
    // Another deployment's entries are untouched (deploymentId-scoped, disjoint).
    expect(store.has(otherV3)).toBe(true);
    expect(store.has(otherV2)).toBe(true);
  });

  it('lists both the v3 and the legacy v2 deployment prefixes', async () => {
    const { kv, listedPrefixes } = makeKv([]);
    await clearIsrCache(createIsrStore(emptyBucket, kv), 'p', 'd');
    expect(listedPrefixes).toContain(isrCachePrefix('p', 'd')); // p/isr/v3/d/
    expect(listedPrefixes).toContain(legacyIsrCachePrefix('p', 'd')); // p/isr/v2/d/
  });
});
