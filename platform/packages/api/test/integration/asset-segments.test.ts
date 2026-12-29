/**
 * Asset segments through the managed deploy entry points: preflight, upload
 * URLs (per asset, as older CLIs send them, and per segment), the deploy
 * itself, and the segment collection that runs after its cutover
 * (`meta/design-docs/0107-asset-segments.md`).
 */
import { createHash } from 'node:crypto';
import {
  ASSET_SEGMENT_MAX_ASSETS,
  ASSET_SEGMENT_URLS_BATCH_LIMIT,
  DEPLOY_UPLOAD_URLS_BATCH_LIMIT,
} from '@void/deploy-core';
import type { DeployAssetSegment } from '@void/deploy-core';
import { sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import {
  AssetIndexMismatchError,
  deploymentAssetIndexKey,
} from '../../src/asset-segments/deployment-index.ts';
import type { DeploymentAssetIndex } from '../../src/asset-segments/deployment-index.ts';
import {
  admitDeploymentAssets,
  collectAssetSegments,
  ensureAssetLocationsBackfilled,
  revokeUnreferencedSegments,
} from '../../src/asset-segments/lifecycle.ts';
import { DEPLOYMENT_SEGMENT_LIMIT, legacyAssetKey } from '../../src/asset-segments/store.ts';
import { computeAssetHash, R2_DELETE_BATCH } from '../../src/assets.ts';
import { getDeployment } from '../../src/db.ts';
import app from '../../src/index.ts';
import { PER_ASSET_UPLOAD_LIMIT } from '../../src/middleware/cli-version.ts';
import { reconcileProjectCleanupJobs } from '../../src/provisioning/cleanup.ts';
import { durableObjectWorkerName } from '../../src/provisioning/durable-objects.ts';
import type { DeployManifest } from '../../src/types.ts';
import {
  FAILED_BUNDLE_GRACE_MS,
  sweepEndedDeploymentBundles,
} from '../../src/worker-bundle-sweep.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  mockCfApi,
  presignedKey,
  putPresigned,
  setupEnv,
  teardownEnv,
  withTestTransaction,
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
  vi.unstubAllGlobals();
});

type TestAsset = Readonly<{ path: string; bytes: Uint8Array; hash: string; md5: string }>;

function makeAssets(count: number, prefix: string): Array<TestAsset> {
  return Array.from({ length: count }, (_, slot) => {
    const path = `/${prefix}/${slot}.txt`;
    const bytes = new TextEncoder().encode(`${prefix} asset ${slot}`);
    return {
      path,
      bytes,
      hash: computeAssetHash(bytes.slice().buffer, path),
      md5: createHash('md5').update(bytes).digest('hex'),
    };
  });
}

/** The assets in one segment, as a current CLI packs them. */
function segmentOf(list: ReadonlyArray<TestAsset>): Readonly<{
  segment: DeployAssetSegment;
  bytes: Uint8Array;
}> {
  const bytes = new Uint8Array(list.reduce((total, asset) => total + asset.bytes.length, 0));
  let offset = 0;
  for (const asset of list) {
    bytes.set(asset.bytes, offset);
    offset += asset.bytes.length;
  }
  return {
    bytes,
    segment: {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      md5: createHash('md5').update(bytes).digest('hex'),
      size: bytes.length,
      assets: list.map((asset) => ({ hash: asset.hash, size: asset.bytes.length })),
    },
  };
}

type PresignedUpload = Readonly<{ url: string; headers: Record<string, string> }>;

/** Cloudflare's asset upload session: asks for every hash a script has not received. */
function cloudflareAssets() {
  const received = new Map<string, Set<string>>();
  const sessions = new Map<string, { script: string; pending: Set<string> }>();
  let next = 0;
  return {
    /** The asset hashes each script holds. */
    received,
    assetUploadSession: (url: string, init?: RequestInit): Response => {
      const script = /\/scripts\/([^/]+)\/assets-upload-session/.exec(url)?.[1] ?? '';
      const { manifest } = JSON.parse(init?.body as string) as {
        manifest: Record<string, { hash: string }>;
      };
      const seen = received.get(script) ?? new Set<string>();
      received.set(script, seen);
      const requested = [...new Set(Object.values(manifest).map((entry) => entry.hash))].filter(
        (hash) => !seen.has(hash),
      );
      const buckets: Array<Array<string>> = [];
      for (let index = 0; index < requested.length; index += 50) {
        buckets.push(requested.slice(index, index + 50));
      }
      const jwt = `session-${++next}`;
      sessions.set(jwt, { script, pending: new Set(requested) });
      return cfSuccess({ jwt: requested.length === 0 ? `${jwt}-complete` : jwt, buckets });
    },
    assetUpload: (_url: string, init?: RequestInit): Response => {
      const jwt = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
      const session = sessions.get(jwt);
      if (!session || !(init?.body instanceof FormData)) {
        return Response.json(
          { success: false, errors: [{ message: 'bad upload' }] },
          { status: 400 },
        );
      }
      const seen = received.get(session.script) ?? new Set<string>();
      for (const hash of init.body.keys()) {
        session.pending.delete(hash);
        seen.add(hash);
      }
      return cfSuccess(session.pending.size === 0 ? { jwt: `${jwt}-complete` } : {});
    },
  };
}

/** The CLI side of a managed Worker deploy, against `app.fetch`. */
function deployClient(project: Readonly<{ id: string }>, jwt: string) {
  const post = (path: string, body: unknown, ctx?: ExecutionContext) =>
    app.fetch(
      new Request(`http://localhost/projects/${project.id}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      ctx,
    );
  const client = {
    async preflight(list: ReadonlyArray<TestAsset>, assetSegments = false): Promise<Set<string>> {
      const response = await post('/deploy/preflight', {
        assetManifest: Object.fromEntries(
          list.map((asset) => [asset.path, { hash: asset.hash, size: asset.bytes.byteLength }]),
        ),
        hasWorker: true,
        ...(assetSegments ? { assetSegments } : {}),
      });
      expect(response.status).toBe(200);
      return new Set((await response.json<{ needed: Array<string> }>()).needed);
    },
    /** What an older CLI does: one presigned PUT per asset. */
    async uploadObjects(list: ReadonlyArray<TestAsset>): Promise<void> {
      for (let start = 0; start < list.length; start += DEPLOY_UPLOAD_URLS_BATCH_LIMIT) {
        const batch = list.slice(start, start + DEPLOY_UPLOAD_URLS_BATCH_LIMIT);
        const response = await post('/deploy/upload-urls', {
          assets: batch.map((asset) => ({
            blake3: asset.hash,
            md5: asset.md5,
            size: asset.bytes.byteLength,
            contentType: 'text/plain',
          })),
        });
        expect(response.status).toBe(200);
        for (const asset of batch) {
          await env.STATIC_ASSETS_R2.put(
            `assets/${project.id}/${asset.hash}`,
            asset.bytes.slice().buffer,
          );
        }
      }
    },
    async segmentUrls(segments: ReadonlyArray<DeployAssetSegment>): Promise<Response> {
      return await post('/deploy/asset-segment-urls', { segments });
    },
    /** What a current CLI does: the assets in one segment, PUT to the URL it was given. */
    async uploadSegment(list: ReadonlyArray<TestAsset>, put = true): Promise<string> {
      const { segment, bytes } = segmentOf(list);
      const response = await client.segmentUrls([segment]);
      expect(response.status).toBe(200);
      const [upload] = (await response.json<{ uploads: Array<PresignedUpload> }>()).uploads;
      const key = presignedKey(upload.url);
      expect(key).toMatch(
        new RegExp(`^asset-segments/${project.id}/${segment.sha256}\\.[0-9a-f]{64}$`),
      );
      if (put) {
        expect(await putPresigned(env.STATIC_ASSETS_R2, upload, bytes)).toEqual({
          status: 200,
          key,
        });
      }
      return key;
    },
    /** The manifest-only deploy, waiting for the work it does after responding. */
    async deploy(
      list: ReadonlyArray<TestAsset>,
      type: 'void' | 'static' = 'void',
      features: Partial<DeployManifest> = {},
    ): Promise<string> {
      const pending: Array<Promise<unknown>> = [];
      const ctx = {
        waitUntil: (work: Promise<unknown>) => pending.push(work),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
      const response = await post(
        '/deploy',
        {
          manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type, ...features },
          assetManifest: Object.fromEntries(
            list.map((asset) => [
              asset.path,
              { blake3: asset.hash, md5: asset.md5, size: asset.bytes.byteLength },
            ]),
          ),
          ...(type === 'void' && {
            workerFiles: {
              'index.js': btoa('export default { fetch() { return new Response("ok"); } };'),
            },
          }),
          source: null,
          commit: null,
          preflight: 'true',
        },
        ctx,
      );
      const text = await response.text();
      while (pending.length > 0) {
        await Promise.allSettled(pending.splice(0));
      }
      const events = text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as { event: string; deployment?: string });
      const done = events.find((event) => event.event === 'done');
      if (!done?.deployment) {
        throw new Error(`deploy failed: ${text}`);
      }
      return done.deployment;
    },
    /** Review the deletion of a Durable Object class, then confirm it. */
    async deleteClass(className: string): Promise<Response> {
      const send = (path: string, method: string) =>
        app.fetch(
          new Request(
            `http://localhost/projects/${project.id}/durable-objects/${className}${path}`,
            { method, headers: { Authorization: `Bearer ${jwt}` } },
          ),
          env,
        );
      const { confirmation } = await (
        await send('/deletion', 'GET')
      ).json<{ confirmation: string }>();
      return send(`?confirmation=${confirmation}`, 'DELETE');
    },
    async rollback(deploymentId: string): Promise<void> {
      const response = await post('/rollback', { deploymentId });
      expect(response.status, await response.clone().text()).toBe(200);
    },
    async putSecret(name: string, value: string): Promise<void> {
      const response = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/secrets/${name}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ value }),
        }),
        env,
      );
      expect(response.status, await response.clone().text()).toBe(200);
    },
    /** Preflight, upload what it asks for one asset at a time, deploy. */
    async deployObjects(list: ReadonlyArray<TestAsset>): Promise<string> {
      const needed = await client.preflight(list);
      await client.uploadObjects(list.filter((asset) => needed.has(asset.path)));
      return client.deploy(list);
    },
  };
  return client;
}

/** An upload's pending protection ends: the hour it was given has passed. */
async function expirePendingUploads(): Promise<void> {
  await env.db.execute(
    sql`UPDATE asset_segments SET expires_at = now() - interval '1 second' WHERE state = 'pending'`,
  );
}

function hasObject(key: string): boolean {
  return (env.STATIC_ASSETS_R2 as unknown as { store: Map<string, unknown> }).store.has(key);
}

/** The KV shards of a project's deployments' asset indexes that are still stored. */
async function storedIndexShards(projectId: string): Promise<Array<string>> {
  const rows = await env.db.execute<{ id: string }>(
    sql`SELECT id FROM deployments WHERE project_id = ${projectId}`,
  );
  const keys: Array<string> = [];
  for (const { id } of rows.rows) {
    const listed = await env.ROUTING.list({ prefix: `manifest:${id}:` });
    keys.push(...listed.keys.map((key) => key.name));
  }
  return keys;
}

/** A header key, `manifest:{deploymentId}`, as opposed to one of its shards. */
const INDEX_HEADER = /^manifest:[^:]+$/;

describe('assets of WebSocket and live class scripts', () => {
  // Neither app has a class of its own in durable-objects/.
  it.each<[string, string, Partial<DeployManifest>]>([
    [
      'WebSocket routes',
      'ChatWs',
      { websocket: { routes: [{ className: 'ChatWs' }], classes: ['ChatWs'] } },
    ],
    [
      'a live stream',
      'VoidLiveStreamDurableObject',
      {
        live: {
          bindingName: 'VOID_LIVE',
          className: 'VoidLiveStreamDurableObject',
          storage: 'sqlite',
          classes: ['VoidLiveStreamDurableObject'],
        },
      },
    ],
  ])('come from the asset index for an app with only %s', async (_feature, className, features) => {
    const cloudflare = cloudflareAssets();
    mockCfApi({
      assetUploadSession: cloudflare.assetUploadSession,
      assetUpload: cloudflare.assetUpload,
    });
    const user = await createTestUser(env.db, 'class-assets-owner');
    const project = await createTestProject(env.db, user.id, 'class-assets');
    const client = deployClient(project, user.jwt);
    const host = await durableObjectWorkerName(project.id, className);
    const received = (list: ReadonlyArray<TestAsset>) =>
      list.filter(({ hash }) => cloudflare.received.get(host)?.has(hash)).length;
    const older = makeAssets(3, 'older');
    const newer = makeAssets(2, 'newer');
    await client.uploadSegment(older);
    const first = await client.deploy(older, 'void', features);
    expect(received(older)).toBe(3);

    // The second release reads one asset from the older segment and two from its own.
    await client.uploadSegment(newer);
    await client.deploy([older[0], ...newer], 'void', features);
    expect(received(newer)).toBe(2);

    // Roll back to the first release after its class script lost every asset. Its snapshot was
    // rewritten by a secret change while it was live, and must still name its index.
    cloudflare.received.delete(host);
    await client.rollback(first);
    expect(received(older)).toBe(3);
    await client.putSecret('API_KEY', 'changed');
    await client.deploy([older[0], ...newer], 'void', features);
    cloudflare.received.delete(host);
    await client.rollback(first);
    expect(received(older)).toBe(3);

    // Packed assets have no object of their own to fall back on.
    for (const { hash } of [...older, ...newer]) {
      expect(hasObject(legacyAssetKey(project.id, hash))).toBe(false);
    }
  });
});

describe('asset index cleanup', () => {
  // Three shards of 512 files.
  const SHARDED = 1100;

  it('deletes every shard of an index whose header write failed', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'header-write-owner');
    const project = await createTestProject(env.db, user.id, 'header-write');
    const client = deployClient(project, user.jwt);
    const list = makeAssets(SHARDED, 'site');
    await client.uploadSegment(list);
    const put = env.ROUTING.put.bind(env.ROUTING);
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, ...rest) => {
      if (INDEX_HEADER.test(key)) {
        throw new Error('KV header write failed');
      }
      return put(key, ...rest);
    });

    await expect(client.deploy(list)).rejects.toThrow('deploy failed');

    expect(await storedIndexShards(project.id)).toEqual([]);
  });

  it('deletes every shard of a static index whose header write failed', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'static-header-owner');
    const project = await createTestProject(env.db, user.id, 'static-header');
    const client = deployClient(project, user.jwt);
    const list = makeAssets(SHARDED, 'site');
    await client.uploadSegment(list);
    const put = env.ROUTING.put.bind(env.ROUTING);
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, ...rest) => {
      if (INDEX_HEADER.test(key)) {
        throw new Error('KV header write failed');
      }
      return put(key, ...rest);
    });

    await expect(client.deploy(list, 'static')).rejects.toThrow('deploy failed');

    expect(await storedIndexShards(project.id)).toEqual([]);
  });

  it('deletes every shard when the header cannot be read during cleanup', async () => {
    mockCfApi({
      ...cloudflareAssets(),
      uploadWorker: () => cfError('Worker upload refused', 400),
    });
    const user = await createTestUser(env.db, 'header-read-owner');
    const project = await createTestProject(env.db, user.id, 'header-read');
    const client = deployClient(project, user.jwt);
    const list = makeAssets(SHARDED, 'site');
    await client.uploadSegment(list);
    const get = env.ROUTING.get.bind(env.ROUTING) as (...args: Array<unknown>) => unknown;
    vi.spyOn(env.ROUTING, 'get').mockImplementation((async (
      key: string,
      ...rest: Array<unknown>
    ) => {
      if (INDEX_HEADER.test(key)) {
        throw new Error('KV read failed');
      }
      return get(key, ...rest);
    }) as typeof env.ROUTING.get);

    await expect(client.deploy(list)).rejects.toThrow('deploy failed');

    expect(await storedIndexShards(project.id)).toEqual([]);
  });
});

describe('asset segment collection', () => {
  it('deletes an abandoned upload that sorts after 250 live assets on the next deploy', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'orphan-owner');
    const project = await createTestProject(env.db, user.id, 'orphan-sweep');
    const client = deployClient(project, user.jwt);
    const live = makeAssets(250, 'live');
    await client.deployObjects(live);
    // Uploaded through upload-urls and never deployed.
    const orphan: TestAsset = {
      path: '/orphan.txt',
      bytes: new TextEncoder().encode('abandoned upload'),
      hash: `ff${'0'.repeat(29)}1`,
      md5: createHash('md5').update('abandoned upload').digest('hex'),
    };
    await client.uploadObjects([orphan]);
    await expirePendingUploads();

    await client.deploy(live);

    expect(hasObject(`assets/${project.id}/${orphan.hash}`)).toBe(false);
    for (const asset of live) {
      expect(hasObject(`assets/${project.id}/${asset.hash}`)).toBe(true);
    }
  });

  it('deletes every one of 300 unique assets of an evicted deployment', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'evict-owner');
    const project = await createTestProject(env.db, user.id, 'evict-gc');
    const client = deployClient(project, user.jwt);
    const evicted = makeAssets(300, 'old');
    const kept = makeAssets(10, 'new');
    const first = await client.deployObjects(evicted);
    await client.deployObjects(kept);

    // The free plan keeps one deployment besides the active one.
    await client.deployObjects(kept);

    expect((await getDeployment(env.db, first))?.retained).toBe(false);
    expect(evicted.filter((asset) => hasObject(`assets/${project.id}/${asset.hash}`))).toEqual([]);
    for (const asset of kept) {
      expect(hasObject(`assets/${project.id}/${asset.hash}`)).toBe(true);
    }
  }, 60_000);

  it.each(['a later deploy', 'deleting a class it uses'] as const)(
    'removes the asset index and stored bundle of a deployment retired by %s',
    async (retiredBy) => {
      const cf = mockCfApi(cloudflareAssets());
      const user = await createTestUser(env.db, 'retire-owner');
      const project = await createTestProject(env.db, user.id, 'retire-app');
      const client = deployClient(project, user.jwt);
      const own = makeAssets(3, 'old');
      const shared = makeAssets(2, 'new');
      const segment = await client.uploadSegment(own);
      const sharedSegment = await client.uploadSegment(shared);
      const retired = await client.deploy([...own, ...shared], 'void', {
        websocket: {
          routes: [{ className: 'LobbyWs', bindingName: 'LobbyWs' }],
          classes: ['LobbyWs'],
        },
      });
      const live = await client.deploy(shared);
      const left = async (id: string) => ({
        script: cf.state.hostScripts.has(`user-${project.slug}-${id}`),
        index: hasObject(deploymentAssetIndexKey(project.id, id)),
        header: (await env.ROUTING.get(`manifest:${id}`)) !== null,
        bundle:
          (await env.STATIC_ASSETS_R2.list({ prefix: `worker-bundles/${project.id}/${id}/` }))
            .objects.length > 0,
      });
      const everything = { script: true, index: true, header: true, bundle: true };
      expect(await left(retired)).toEqual(everything);
      expect(await getDeployment(env.db, retired)).toMatchObject({
        retained: true,
        bundle_stored: true,
        asset_index: expect.any(String),
      });

      if (retiredBy === 'a later deploy') {
        // The free plan keeps one deployment besides the active one.
        await client.deploy(shared);
      } else {
        const response = await client.deleteClass('LobbyWs');
        expect(await response.json()).toMatchObject({ retiredDeployments: [retired] });
        // Dispatch may still route to it, so all of it stays until the scheduled cleanup.
        expect(await left(retired)).toEqual(everything);
        await env.db.execute(sql`UPDATE project_cleanup_jobs SET next_attempt_at = now()`);
        await reconcileProjectCleanupJobs(
          env.db,
          env as unknown as Parameters<typeof reconcileProjectCleanupJobs>[1],
        );
        expect(hasObject(segment)).toBe(true);
        await client.deploy(shared);
      }

      expect(await left(retired)).toEqual({
        script: false,
        index: false,
        header: false,
        bundle: false,
      });
      expect(await getDeployment(env.db, retired)).toMatchObject({
        retained: false,
        bundle_stored: false,
        asset_index: null,
      });
      // The deploy that follows collects what only the retired deployment served.
      expect(hasObject(segment)).toBe(false);
      expect(hasObject(sharedSegment)).toBe(true);
      expect((await getDeployment(env.db, live))?.asset_index).toEqual(expect.any(String));
    },
  );

  it.each(['Worker script', 'asset index', 'stored bundle'] as const)(
    'finishes retiring a deployment on a retry when deleting its %s fails',
    async (part) => {
      const cf = mockCfApi(cloudflareAssets());
      const user = await createTestUser(env.db, 'halfway-owner');
      const project = await createTestProject(env.db, user.id, 'halfway-app');
      const client = deployClient(project, user.jwt);
      const assets = makeAssets(2, 'old');
      await client.uploadSegment(assets);
      const retired = await client.deploy(assets, 'void', {
        websocket: {
          routes: [{ className: 'LobbyWs', bindingName: 'LobbyWs' }],
          classes: ['LobbyWs'],
        },
      });
      await client.deploy(assets);
      const script = `user-${project.slug}-${retired}`;
      const bundle = `worker-bundles/${project.id}/${retired}/`;
      const index = deploymentAssetIndexKey(project.id, retired);
      const response = await client.deleteClass('LobbyWs');
      expect(response.status).toBe(200);
      const runCleanup = async () => {
        await env.db.execute(sql`UPDATE project_cleanup_jobs SET next_attempt_at = now()`);
        await reconcileProjectCleanupJobs(
          env.db,
          env as unknown as Parameters<typeof reconcileProjectCleanupJobs>[1],
        );
        const jobs = await env.db.execute(sql`SELECT target FROM project_cleanup_jobs`);
        return jobs.rows.length;
      };

      let failures = 0;
      const provider = globalThis.fetch;
      if (part === 'Worker script') {
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'DELETE' && String(input).endsWith(`/scripts/${script}`)) {
            failures++;
            return cfError('Internal error', 500);
          }
          return provider(input, init);
        });
      }
      const remove = env.STATIC_ASSETS_R2.delete.bind(env.STATIC_ASSETS_R2);
      const deleting = vi.spyOn(env.STATIC_ASSETS_R2, 'delete').mockImplementation(async (keys) => {
        const first = Array.isArray(keys) ? keys[0] : keys;
        if (
          (part === 'asset index' && first === index) ||
          (part === 'stored bundle' && first?.startsWith(bundle))
        ) {
          failures++;
          throw new Error('R2 delete failed');
        }
        await remove(keys);
      });
      expect(await runCleanup()).toBe(1);
      expect(failures).toBeGreaterThan(0);
      // The other steps ran.
      const left = async () => ({
        'Worker script': cf.state.hostScripts.has(script),
        'asset index': hasObject(index),
        'stored bundle': (await env.STATIC_ASSETS_R2.list({ prefix: bundle })).objects.length > 0,
      });
      const gone = { 'Worker script': false, 'asset index': false, 'stored bundle': false };
      expect(await left()).toEqual({ ...gone, [part]: true });

      deleting.mockRestore();
      vi.stubGlobal('fetch', provider);
      expect(await runCleanup()).toBe(0);
      expect(await left()).toEqual(gone);
      expect(await getDeployment(env.db, retired)).toMatchObject({
        bundle_stored: false,
        asset_index: null,
      });
    },
  );

  it.each([
    ['an older CLI', 'objects'],
    ['the current CLI', 'segment'],
  ] as const)(
    'keeps an evicted bundle deployment through a transient R2 failure until the sweep deletes it, deployed by %s',
    async (_cli, upload) => {
      mockCfApi(cloudflareAssets());
      const user = await createTestUser(env.db, `stuck-bundle-${upload}-owner`);
      const project = await createTestProject(env.db, user.id, `stuck-bundle-${upload}`);
      const client = deployClient(project, user.jwt);
      const evicted = makeAssets(3, 'old');
      const kept = makeAssets(2, 'new');
      let served: Array<string>;
      let first: string;
      if (upload === 'segment') {
        served = [await client.uploadSegment(evicted)];
        first = await client.deploy(evicted);
      } else {
        served = evicted.map((asset) => `assets/${project.id}/${asset.hash}`);
        first = await client.deployObjects(evicted);
      }
      // A Durable Object app stores a release bundle with each deployment.
      await env.STATIC_ASSETS_R2.put(`worker-bundles/${project.id}/${first}/release.json`, '{}');
      await env.db.execute(sql`UPDATE deployments SET bundle_stored = true WHERE id = ${first}`);
      await client.deployObjects(kept);
      // Eviction deletes the index, then one R2 call fails and the bundle stays.
      const list = env.STATIC_ASSETS_R2.list.bind(env.STATIC_ASSETS_R2);
      const failing = vi.spyOn(env.STATIC_ASSETS_R2, 'list').mockImplementation(async (options) => {
        if (options?.prefix?.startsWith(`worker-bundles/${project.id}/${first}/`)) {
          throw new Error('R2 list failed');
        }
        return await list(options);
      });
      await client.deployObjects(kept);
      expect(await getDeployment(env.db, first)).toMatchObject({
        retained: false,
        bundle_stored: true,
        asset_index: null,
      });
      const [abandoned] = makeAssets(1, 'abandoned');
      await client.uploadObjects([abandoned]);
      await expirePendingUploads();

      await collectAssetSegments(env, env.db, project.id);

      expect(hasObject(`assets/${project.id}/${abandoned.hash}`)).toBe(false);
      // The deployment keeps its bundle, so the bindings admission wrote keep its assets.
      expect(served.filter((key) => !hasObject(key))).toEqual([]);

      // The hourly bundle sweep retries the delete. Each run spends a bounded
      // budget across every project in this file's store, so it may take a few.
      failing.mockRestore();
      const later = Date.now() + FAILED_BUNDLE_GRACE_MS + 1000;
      for (let run = 0; run < 20 && (await getDeployment(env.db, first))?.bundle_stored; run++) {
        await sweepEndedDeploymentBundles(env.STATIC_ASSETS_R2, env.ROUTING, env.db, later);
      }
      expect(await getDeployment(env.db, first)).toMatchObject({ bundle_stored: false });
      expect(hasObject(`worker-bundles/${project.id}/${first}/release.json`)).toBe(false);

      await collectAssetSegments(env, env.db, project.id);

      expect(served.filter((key) => hasObject(key))).toEqual([]);
    },
  );

  it('asks for assets again when deleting their segments fails part way', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'failed-delete-owner');
    const project = await createTestProject(env.db, user.id, 'failed-delete');
    const client = deployClient(project, user.jwt);
    const evicted = makeAssets(3, 'old');
    const kept = makeAssets(2, 'new');
    await client.deployObjects(evicted);
    await client.deployObjects(kept);
    // The first batch of deletes lands, then the next one fails.
    const remove = env.STATIC_ASSETS_R2.delete.bind(env.STATIC_ASSETS_R2);
    let failed = false;
    const failing = vi.spyOn(env.STATIC_ASSETS_R2, 'delete').mockImplementation(async (keys) => {
      await remove(keys);
      if (Array.isArray(keys) && !failed) {
        failed = true;
        throw new Error('R2 delete failed');
      }
    });

    await client.deployObjects(kept);

    expect(failed).toBe(true);
    expect(evicted.filter((asset) => hasObject(`assets/${project.id}/${asset.hash}`))).toEqual([]);
    // The rows stay revoked, without locations, for the next run to finish.
    const evictedKeys = evicted.map((asset) => `assets/${project.id}/${asset.hash}`);
    const revoked = await env.db.execute<{ state: string; locations: number }>(sql`
      SELECT s.state,
        (SELECT count(*)::int FROM asset_locations l WHERE l.segment_id = s.id) AS locations
      FROM asset_segments s
      WHERE s.key = ANY(string_to_array(${evictedKeys.join(',')}, ','))
    `);
    expect(revoked.rows).toEqual(evicted.map(() => ({ state: 'pending', locations: 0 })));
    expect((await client.preflight(evicted)).size).toBe(evicted.length);
    failing.mockRestore();
    await client.deployObjects(kept);
    const rows = await env.db.execute(
      sql`SELECT 1 FROM asset_segments WHERE project_id = ${project.id} AND key LIKE ${`assets/${project.id}/%`}`,
    );
    expect(rows.rows).toHaveLength(kept.length);
  });

  it('keeps the object of a segment a deploy registers again while GC deletes it', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'revived-owner');
    const project = await createTestProject(env.db, user.id, 'revived-segment');
    const client = deployClient(project, user.jwt);
    const evicted = makeAssets(3, 'old');
    const kept = makeAssets(2, 'new');
    await client.deployObjects(evicted);
    await client.deployObjects(kept);
    const evictedKeys = new Set(evicted.map((asset) => `assets/${project.id}/${asset.hash}`));
    const remove = env.STATIC_ASSETS_R2.delete.bind(env.STATIC_ASSETS_R2);
    let redeploy: Promise<string> | undefined;
    vi.spyOn(env.STATIC_ASSETS_R2, 'delete').mockImplementation(async (keys) => {
      if (!redeploy && Array.isArray(keys) && keys.some((key) => evictedKeys.has(key))) {
        // A deploy of the same assets starts after the segments were revoked
        // and before their objects are deleted. It may finish first, or wait
        // for GC to let go of the project.
        redeploy = client.deployObjects(evicted);
        await Promise.race([
          redeploy.catch(() => {}),
          new Promise((resolve) => {
            setTimeout(resolve, 3000);
          }),
        ]);
      }
      await remove(keys);
    });

    await client.deployObjects(kept);
    expect(redeploy).toBeDefined();
    const live = await redeploy!;

    expect((await getDeployment(env.db, live))?.status).toBe('live');
    expect([...evictedKeys].filter((key) => !hasObject(key))).toEqual([]);
  }, 60_000);

  it('keeps the object of a segment registered again between revoking and deleting it', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'between-owner');
    const project = await createTestProject(env.db, user.id, 'between-phases');
    const client = deployClient(project, user.jwt);
    await client.deployObjects(makeAssets(2, 'live'));
    const abandoned = makeAssets(3, 'abandoned');
    await client.uploadObjects(abandoned);
    await expirePendingUploads();
    let transactions = 0;
    const db = withTestTransaction(env.db, async (work, config) => {
      transactions += 1;
      if (transactions === 2) {
        // A deploy asks for the same assets after GC revoked them and before
        // it takes the lock again to delete them.
        await client.uploadObjects(abandoned);
      }
      return await env.db.transaction(work, config);
    });

    expect(await collectAssetSegments(env, db, project.id)).toBe(0);

    expect(transactions).toBe(2);
    expect(abandoned.filter((asset) => !hasObject(`assets/${project.id}/${asset.hash}`))).toEqual(
      [],
    );
    expect((await getDeployment(env.db, await client.deploy(abandoned)))?.status).toBe('live');
  });

  it('keeps the batches it deleted when a later R2 delete fails', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'batches-owner');
    const project = await createTestProject(env.db, user.id, 'delete-batches');
    const client = deployClient(project, user.jwt);
    await client.deployObjects(makeAssets(2, 'live'));
    const abandoned = makeAssets(R2_DELETE_BATCH + 200, 'abandoned');
    await client.uploadObjects(abandoned);
    await expirePendingUploads();
    const keys = abandoned.map((asset) => `assets/${project.id}/${asset.hash}`);
    const remove = env.STATIC_ASSETS_R2.delete.bind(env.STATIC_ASSETS_R2);
    let batches = 0;
    vi.spyOn(env.STATIC_ASSETS_R2, 'delete').mockImplementation(async (batch) => {
      batches += 1;
      if (batches === 2) {
        throw new Error('R2 delete failed');
      }
      await remove(batch);
    });

    await expect(collectAssetSegments(env, env.db, project.id)).rejects.toThrow('R2 delete failed');

    const left = await env.db.execute<{ key: string; state: string; locations: number }>(sql`
      SELECT s.key, s.state,
        (SELECT count(*)::int FROM asset_locations l WHERE l.segment_id = s.id) AS locations
      FROM asset_segments s
      WHERE s.key = ANY(string_to_array(${keys.join(',')}, ','))
    `);
    // The first batch's rows and objects are gone; the rest stay revoked.
    expect(left.rows).toHaveLength(200);
    expect(left.rows.every((row) => row.state === 'pending' && row.locations === 0)).toBe(true);
    expect(left.rows.every((row) => hasObject(row.key))).toBe(true);
    expect(keys.filter((key) => hasObject(key))).toHaveLength(200);
  }, 60_000);

  it('keeps an upload whose protection has not expired', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'fresh-owner');
    const project = await createTestProject(env.db, user.id, 'fresh-upload');
    const client = deployClient(project, user.jwt);
    const live = makeAssets(3, 'live');
    await client.deployObjects(live);
    const [inFlight] = makeAssets(1, 'in-flight');
    await client.uploadObjects([inFlight]);

    await client.deploy(live);

    expect(hasObject(`assets/${project.id}/${inFlight.hash}`)).toBe(true);
  });

  describe('a deployment that published its index', () => {
    /** A live deployment of one segment whose bindings are gone, so only its index names it. */
    async function deployWithoutBindings(label: string) {
      mockCfApi(cloudflareAssets());
      const user = await createTestUser(env.db, `${label}-owner`);
      const project = await createTestProject(env.db, user.id, label);
      const client = deployClient(project, user.jwt);
      const list = makeAssets(3, label);
      const key = await client.uploadSegment(list);
      const deploymentId = await client.deploy(list);
      await env.db.execute(
        sql`DELETE FROM deployment_segments WHERE deployment_id = ${deploymentId}`,
      );
      return { project, deploymentId, key };
    }

    it('keeps a segment only its index names', async () => {
      const { project, key } = await deployWithoutBindings('index-only');

      await collectAssetSegments(env, env.db, project.id);

      expect(hasObject(key)).toBe(true);
    });

    it('keeps a segment listed past the first read of a long index', async () => {
      const { project, deploymentId, key } = await deployWithoutBindings('long-index');
      // As if the deployment first read 2,000 objects an older CLI uploaded.
      const indexKey = deploymentAssetIndexKey(project.id, deploymentId);
      const index = await (await env.STATIC_ASSETS_R2.get(indexKey))!.json<DeploymentAssetIndex>();
      const older = Array.from(
        { length: 2000 },
        (_, number) => `assets/${project.id}/${number.toString(16).padStart(32, '0')}`,
      );
      await env.STATIC_ASSETS_R2.put(
        indexKey,
        JSON.stringify({
          v: 1,
          segments: [...older, ...index.segments],
          files: index.files.map(([path, hash, size, segment, offset]) => [
            path,
            hash,
            size,
            segment < 0 ? segment : segment + older.length,
            offset,
          ]),
        }),
      );

      await collectAssetSegments(env, env.db, project.id);

      expect(hasObject(key)).toBe(true);
    });

    it('revokes nothing while its index object is missing', async () => {
      const { project, deploymentId, key } = await deployWithoutBindings('missing-index');
      await env.STATIC_ASSETS_R2.delete(deploymentAssetIndexKey(project.id, deploymentId));

      await expect(collectAssetSegments(env, env.db, project.id)).rejects.toThrow(
        AssetIndexMismatchError,
      );

      expect(hasObject(key)).toBe(true);
      const [row] = (
        await env.db.execute<{ state: string }>(
          sql`SELECT state FROM asset_segments WHERE key = ${key}`,
        )
      ).rows;
      expect(row).toEqual({ state: 'stored' });
    });
  });
});

describe('asset segment uploads', () => {
  it('deploys assets uploaded as one segment and records the deployment index', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'segment-owner');
    const project = await createTestProject(env.db, user.id, 'segment-deploy');
    const client = deployClient(project, user.jwt);
    const list = makeAssets(20, 'site');
    expect((await client.preflight(list, true)).size).toBe(20);
    const key = await client.uploadSegment(list);

    const deploymentId = await client.deploy(list);

    const deployment = await getDeployment(env.db, deploymentId);
    // The uploaded assets and the cache buster each Worker deploy adds.
    expect(deployment?.asset_count).toBe(list.length + 1);
    expect(deployment?.asset_index).toMatch(/^[0-9a-f]{64}$/);
    expect(hasObject(key)).toBe(true);
    // Nothing is uploaded again.
    expect((await client.preflight(list, true)).size).toBe(0);
  });

  it('counts the per-segment asset cap when many small new assets need uploading', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'small-files-owner');
    const project = await createTestProject(env.db, user.id, 'small-files');
    const client = deployClient(project, user.jwt);
    // Two segments short of the limit, each holding one stored asset.
    const stored = makeAssets(DEPLOYMENT_SEGMENT_LIMIT - 2, 'stored');
    await client.deployObjects(stored);
    // Few bytes, but three segments' worth of assets at the cap.
    const added = makeAssets(2 * ASSET_SEGMENT_MAX_ASSETS + 1, 'small');

    const needed = await client.preflight([...stored, ...added], true);

    // Uploading them adds three segments, so one stored segment's assets are
    // packed in too, keeping the deployment within the limit.
    expect(needed.size).toBe(added.length + 1);
  }, 120_000);

  it('admits an uploaded segment when a newer pending one holding its assets never arrives', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'overlap-owner');
    const project = await createTestProject(env.db, user.id, 'overlapping-segments');
    const client = deployClient(project, user.jwt);
    const site = makeAssets(5, 'site');
    await client.uploadSegment(site);
    // A concurrent deploy of a larger build packs the same assets into its own
    // segment, registered later, and is cancelled before its upload.
    const abandoned = await client.uploadSegment([...site, ...makeAssets(5, 'extra')], false);

    const deploymentId = await client.deploy(site);

    expect((await getDeployment(env.db, deploymentId))?.asset_count).toBe(site.length + 1);
    expect(hasObject(abandoned)).toBe(false);
  });

  it('asks for assets again when they would spread over more than the segment limit', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'spread-owner');
    const project = await createTestProject(env.db, user.id, 'spread-limit');
    const client = deployClient(project, user.jwt);
    // An older CLI stores each asset alone, so each is its own segment.
    const list = makeAssets(DEPLOYMENT_SEGMENT_LIMIT + 20, 'spread');
    await client.deployObjects(list);

    // Older CLIs never get the rule: they would re-upload one object per asset.
    expect((await client.preflight(list)).size).toBe(0);
    const needed = await client.preflight(list, true);
    // Re-uploading the smallest segments' assets as one bundle keeps the
    // deployment within the limit.
    expect(needed.size).toBeGreaterThanOrEqual(21);
    expect(needed.size).toBeLessThan(list.length);

    const repacked = list.filter((asset) => needed.has(asset.path));
    const bundle = await client.uploadSegment(repacked);
    const deploymentId = await client.deploy(list);

    // The bundle replaces the objects it packed, for this deployment and the next.
    const bound = await env.db.execute<{ key: string }>(sql`
      SELECT s.key FROM deployment_segments ds JOIN asset_segments s ON s.id = ds.segment_id
      WHERE ds.deployment_id = ${deploymentId}
    `);
    expect(bound.rows.map((row) => row.key)).toContain(bundle);
    expect(bound.rows).toHaveLength(list.length - repacked.length + 1);
    expect((await client.preflight(list, true)).size).toBe(0);
  });

  it('stores only bytes that hash to the segment key', async () => {
    const user = await createTestUser(env.db, 'checksum-owner');
    const project = await createTestProject(env.db, user.id, 'segment-checksum');
    const client = deployClient(project, user.jwt);
    const { segment, bytes } = segmentOf(makeAssets(2, 'site'));
    // Other bytes of the same length, declared with their own MD5, so only the
    // SHA-256 the key is named by can refuse them.
    const other = bytes.slice().reverse();
    const response = await client.segmentUrls([
      { ...segment, md5: createHash('md5').update(other).digest('hex') },
    ]);
    expect(response.status).toBe(200);
    const [upload] = (await response.json<{ uploads: Array<PresignedUpload> }>()).uploads;

    // R2 refuses a PUT with two checksums, so the MD5 is not signed.
    expect(Object.keys(upload.headers).map((name) => name.toLowerCase())).not.toContain(
      'content-md5',
    );
    expect(new URL(upload.url).searchParams.get('X-Amz-SignedHeaders')).toContain(
      'x-amz-checksum-sha256',
    );
    expect(upload.headers['x-amz-checksum-sha256']).toBe(
      createHash('sha256').update(bytes).digest('base64'),
    );
    const put = await putPresigned(env.STATIC_ASSETS_R2, upload, other);
    expect(put.status).toBe(400);
    expect(hasObject(put.key)).toBe(false);
  });

  it('keeps the same bytes declared as other assets in another segment', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'layout-owner');
    const project = await createTestProject(env.db, user.id, 'segment-layout');
    const client = deployClient(project, user.jwt);
    const [page] = makeAssets(1, 'page');
    const nothing = new Uint8Array();
    const empty: TestAsset = {
      path: '/z/empty.txt',
      bytes: nothing,
      hash: computeAssetHash(nothing.buffer, '/z/empty.txt'),
      md5: createHash('md5').update(nothing).digest('hex'),
    };
    // A deploy packs a page and an empty file: the bytes are the page's alone.
    // It uploads them and fails before deploying.
    const withEmpty = await client.uploadSegment([page, empty]);

    // The next deploy needs only the page: the same bytes, declared as one asset.
    const alone = await client.uploadSegment([page]);
    expect(alone).not.toBe(withEmpty);
    expect(alone.slice(0, alone.indexOf('.'))).toBe(withEmpty.slice(0, withEmpty.indexOf('.')));
    expect((await getDeployment(env.db, await client.deploy([page])))?.status).toBe('live');

    // The first deploy runs again and uploads what preflight asks for.
    const needed = await client.preflight([page, empty], true);
    expect([...needed]).toEqual([empty.path]);
    await client.uploadSegment([empty]);
    expect((await getDeployment(env.db, await client.deploy([page, empty])))?.status).toBe('live');
  });

  it('signs both segments of the same bytes declared as different assets in one request', async () => {
    mockCfApi(cloudflareAssets());
    const user = await createTestUser(env.db, 'twins-owner');
    const project = await createTestProject(env.db, user.id, 'segment-twins');
    const client = deployClient(project, user.jwt);
    // Byte-identical files with different extensions are different assets.
    const model = new TextEncoder().encode('the same model bytes');
    const twins: Array<TestAsset> = ['/model.bin', '/model.onnx'].map((path) => ({
      path,
      bytes: model,
      hash: computeAssetHash(model.slice().buffer, path),
      md5: createHash('md5').update(model).digest('hex'),
    }));
    const packed = twins.map((asset) => segmentOf([asset]));
    expect(packed[0].segment.sha256).toBe(packed[1].segment.sha256);

    const response = await client.segmentUrls(packed.map(({ segment }) => segment));

    expect(response.status).toBe(200);
    const { uploads } = await response.json<{ uploads: Array<PresignedUpload> }>();
    expect(uploads).toHaveLength(2);
    const puts = [];
    for (const [index, upload] of uploads.entries()) {
      puts.push(await putPresigned(env.STATIC_ASSETS_R2, upload, packed[index].bytes));
    }
    expect(puts.map((put) => put.status)).toEqual([200, 200]);
    expect(puts[0].key).not.toBe(puts[1].key);
    expect((await getDeployment(env.db, await client.deploy(twins)))?.status).toBe('live');
  });

  /** A request for `count` segments of `assets` one-byte assets each, with distinct hashes. */
  function segmentUrlsRequest(
    project: Readonly<{ id: string }>,
    jwt: string,
    count: number,
    assets: number,
  ) {
    let next = 0;
    const segments = Array.from({ length: count }, () => ({
      sha256: (++next).toString(16).padStart(64, '0'),
      md5: '0'.repeat(32),
      size: assets,
      assets: Array.from({ length: assets }, () => ({
        hash: (++next).toString(16).padStart(32, '0'),
        size: 1,
      })),
    }));
    return app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/asset-segment-urls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ segments }),
      }),
      env,
    );
  }

  it('presigns the largest request a CLI sends, within the request size limit', async () => {
    const user = await createTestUser(env.db, 'largest-owner');
    const project = await createTestProject(env.db, user.id, 'largest-request');

    const response = await segmentUrlsRequest(
      project,
      user.jwt,
      ASSET_SEGMENT_URLS_BATCH_LIMIT,
      ASSET_SEGMENT_MAX_ASSETS,
    );

    expect(response.status).toBe(200);
    const { uploads } = await response.json<{ uploads: Array<PresignedUpload | null> }>();
    expect(uploads).toHaveLength(ASSET_SEGMENT_URLS_BATCH_LIMIT);
    expect(uploads.every((upload) => upload !== null)).toBe(true);
  });

  it('rejects a segment holding more assets than the limit', async () => {
    const user = await createTestUser(env.db, 'crowded-owner');
    const project = await createTestProject(env.db, user.id, 'crowded-segment');

    const response = await segmentUrlsRequest(project, user.jwt, 1, ASSET_SEGMENT_MAX_ASSETS + 1);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_request',
      message: expect.any(String),
    });
  });
});

describe('asset admission', () => {
  /**
   * Admit `list` for a new deployment, running `meanwhile` after admission
   * has found and checked the uploads and before it takes the project lock.
   */
  async function admitWhile(
    project: Readonly<{ id: string }>,
    list: ReadonlyArray<TestAsset>,
    meanwhile: () => Promise<void>,
  ) {
    await ensureAssetLocationsBackfilled(env, env.db, project.id);
    const deployment = await createTestDeployment(env.db, project.id, 'pending');
    let ran = false;
    const db = withTestTransaction(env.db, async (work, config) => {
      if (!ran) {
        ran = true;
        await meanwhile();
      }
      return await env.db.transaction(work, config);
    });
    const admission = await admitDeploymentAssets(
      env,
      db,
      project.id,
      deployment.id,
      Object.fromEntries(
        list.map((asset) => [asset.path, { hash: asset.hash, size: asset.bytes.length }]),
      ),
    );
    expect(ran).toBe(true);
    return admission;
  }

  it('stores an upload whose protection ran out while admission checked it', async () => {
    const user = await createTestUser(env.db, 'late-owner');
    const project = await createTestProject(env.db, user.id, 'late-admission');
    const list = makeAssets(2, 'late');
    const key = await deployClient(project, user.jwt).uploadSegment(list);

    const admission = await admitWhile(project, list, expirePendingUploads);

    expect(admission.missing).toBeUndefined();
    expect(admission.locations?.get(list[0].hash)?.key).toBe(key);
  });

  it('does not store an upload GC revoked while admission checked it', async () => {
    const user = await createTestUser(env.db, 'revoked-owner');
    const project = await createTestProject(env.db, user.id, 'revoked-admission');
    const list = makeAssets(2, 'revoked');
    const key = await deployClient(project, user.jwt).uploadSegment(list);

    const admission = await admitWhile(project, list, async () => {
      await expirePendingUploads();
      // GC's first phase: the expired upload is revoked, its object not yet deleted.
      await env.db.transaction(async (tx) => {
        await revokeUnreferencedSegments(env, tx, project.id);
      });
    });

    expect(admission.missing).toEqual(expect.arrayContaining(list.map((asset) => asset.hash)));
    const [row] = (
      await env.db.execute<{ state: string }>(
        sql`SELECT state FROM asset_segments WHERE key = ${key}`,
      )
    ).rows;
    expect(row).toEqual({ state: 'pending' });
  });

  it('does not store a later upload of a key GC deleted while admission checked it', async () => {
    const user = await createTestUser(env.db, 'reborn-owner');
    const project = await createTestProject(env.db, user.id, 'reborn-admission');
    const client = deployClient(project, user.jwt);
    const list = makeAssets(2, 'reborn');
    const key = await client.uploadSegment(list);

    const admission = await admitWhile(project, list, async () => {
      await expirePendingUploads();
      await collectAssetSegments(env, env.db, project.id);
      // Another deploy presigns the same bytes and has not uploaded them yet.
      expect(await client.uploadSegment(list, false)).toBe(key);
    });

    expect(hasObject(key)).toBe(false);
    expect(admission.missing).toEqual(expect.arrayContaining(list.map((asset) => asset.hash)));
    const [row] = (
      await env.db.execute<{ state: string }>(
        sql`SELECT state FROM asset_segments WHERE key = ${key}`,
      )
    ).rows;
    expect(row).toEqual({ state: 'pending' });
  });
});

describe('per-asset uploads from older CLIs', () => {
  function preflight(
    project: Readonly<{ id: string }>,
    jwt: string,
    assetCount: number,
    assetSegments: boolean,
  ) {
    const assetManifest: Record<string, { hash: string; size: number }> = {};
    for (let slot = 0; slot < assetCount; slot++) {
      assetManifest[`/many/${slot}.txt`] = { hash: slot.toString(16).padStart(32, '0'), size: 1 };
    }
    return app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/preflight`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
          'X-Void-CLI-Version': '1.18.0',
        },
        body: JSON.stringify({
          assetManifest,
          hasWorker: true,
          ...(assetSegments && { assetSegments }),
        }),
      }),
      env,
    );
  }

  it('refuses an older CLI deploying more than the per-asset limit, before any upload', async () => {
    const user = await createTestUser(env.db, 'many-assets-owner');
    const project = await createTestProject(env.db, user.id, 'many-assets');

    const response = await preflight(project, user.jwt, PER_ASSET_UPLOAD_LIMIT + 1, false);

    expect(response.status).toBe(426);
    const body = await response.json<{ error: string; reason: string; message: string }>();
    expect(body).toMatchObject({
      error: 'cli_outdated',
      reason: 'asset_segments_required',
      minVersion: '1.19.0',
      clientVersion: '1.18.0',
    });
    expect(body.message).toContain('npm i -g void@latest');
    const segments = await env.db.execute(
      sql`SELECT 1 FROM asset_segments WHERE project_id = ${project.id}`,
    );
    expect(segments.rows).toHaveLength(0);
  });

  it('admits an older CLI at the per-asset limit, and a segment CLI above it', async () => {
    const user = await createTestUser(env.db, 'limit-assets-owner');
    const project = await createTestProject(env.db, user.id, 'limit-assets');

    const atLimit = await preflight(project, user.jwt, PER_ASSET_UPLOAD_LIMIT, false);
    expect(atLimit.status).toBe(200);
    expect((await atLimit.json<{ needed: Array<string> }>()).needed).toHaveLength(
      PER_ASSET_UPLOAD_LIMIT,
    );

    const segments = await preflight(project, user.jwt, PER_ASSET_UPLOAD_LIMIT + 1, true);
    expect(segments.status).toBe(200);
  });
});
