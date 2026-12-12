/**
 * Static retention eviction runs after the cutover is committed and every
 * evictable row is already `retained = false`. A failure on one evicted row
 * must not fail the deploy or strand the other rows' cleanup.
 */
import { eq, sql } from 'drizzle-orm';
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  vi,
} from 'vite-plus/test';
import app from '../../src/index.ts';
import { deployments, projects } from '../../src/schema.ts';
import { STATIC_RETENTION_LIMIT } from '../../src/tiers.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  mockCfApi,
  cfSuccess,
  readAllEvents,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const hash = (id: string): string => id.padStart(32, '0');

describe('static deploy retention eviction', () => {
  it.each(['bad-json', 'routing-delete-throws', 'dispatch-delete-rejects'] as const)(
    'finishes the deploy and evicts the other rows when one row fails (%s)',
    async (mode) => {
      const user = await createTestUser(env.db);
      const project = await createTestProject(env.db, user.id, `evict-${mode}`);
      const dispatchDeletes: Array<string> = [];
      mockCfApi({
        deleteWorker: (url: string) => {
          dispatchDeletes.push(url.split('/').pop() ?? '');
          if (mode === 'dispatch-delete-rejects' && url.endsWith('dpl_evict_a')) {
            throw new TypeError('fetch failed');
          }
          return cfSuccess({});
        },
      });

      await env.db.insert(deployments).values(
        Array.from({ length: STATIC_RETENTION_LIMIT - 1 }, (_, i) => ({
          id: `dpl_keep_${i}`,
          project_id: project.id,
          status: 'live' as const,
          retained: true,
          asset_hashes: JSON.stringify({}),
          created_at: sql`now() - interval '1 hour'`,
          deployed_at: sql`now() - interval '1 hour'`,
        })),
      );
      const bHash = hash('b0b');
      await env.STATIC_ASSETS_R2.put(`assets/${project.id}/${bHash}`, new Uint8Array([1]).buffer);
      await env.db.insert(deployments).values([
        {
          id: 'dpl_evict_a',
          project_id: project.id,
          status: 'live',
          retained: true,
          asset_hashes:
            mode === 'bad-json'
              ? '{not json'
              : JSON.stringify({ '/a': { hash: hash('a0a'), size: 1 } }),
          created_at: sql`now() - interval '3 hours'`,
          deployed_at: sql`now() - interval '3 hours'`,
        },
        {
          id: 'dpl_evict_b',
          project_id: project.id,
          status: 'live',
          retained: true,
          asset_hashes: JSON.stringify({
            '/b': { hash: bHash, size: 1, store: 'r2', scope: 'project' },
          }),
          created_at: sql`now() - interval '4 hours'`,
          deployed_at: sql`now() - interval '4 hours'`,
        },
      ]);
      await env.db
        .update(projects)
        .set({ active_deployment_id: 'dpl_keep_0' })
        .where(eq(projects.id, project.id));
      await env.ROUTING.put('manifest:dpl_evict_a', '{}');
      await env.ROUTING.put('manifest:dpl_evict_b', '{}');
      if (mode === 'routing-delete-throws') {
        const del = env.ROUTING.delete.bind(env.ROUTING);
        vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key: string) => {
          if (key === 'manifest:dpl_evict_a') {
            throw new Error('KV unavailable');
          }
          return del(key);
        });
      }
      // Age B's bytes past the pending-upload protection window.
      const bKey = `assets/${project.id}/${bHash}`;
      const head = env.STATIC_ASSETS_R2.head.bind(env.STATIC_ASSETS_R2);
      vi.spyOn(env.STATIC_ASSETS_R2, 'head').mockImplementation(async (key: string) => {
        const object = await head(key);
        if (object && key === bKey) {
          Object.defineProperty(object, 'uploaded', { value: new Date(0) });
        }
        return object;
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const newHash = hash('c0c');
      const bytes = new TextEncoder().encode('x');
      await env.STATIC_ASSETS_R2.put(`assets/${project.id}/${newHash}`, bytes.buffer);
      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'spa' },
            assetManifest: {
              '/index.html': { blake3: newHash, md5: hash('1'), size: bytes.length },
            },
          }),
        }),
        env,
      );
      const events = (await readAllEvents(res)) as Array<Record<string, unknown>>;

      expect(events.find((e) => e.event === 'error')).toBeUndefined();
      expect(events.find((e) => e.event === 'done')).toMatchObject({ assets: 1 });
      expect(dispatchDeletes).toContain('user-' + project.slug + '-dpl_evict_b');
      expect(await env.ROUTING.get('manifest:dpl_evict_b')).toBeNull();
      expect(await env.STATIC_ASSETS_R2.head(bKey)).toBeNull();
      if (mode === 'bad-json') {
        expect(await env.ROUTING.get('manifest:dpl_evict_a')).toBeNull();
      }
    },
  );
});
