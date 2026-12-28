/**
 * Integration tests for the direct-to-R2 asset upload deploy flow
 * (`meta/design-docs/0068-direct-r2-asset-upload.md`).
 *
 * Two endpoints are exercised:
 *   - `POST /:id/deploy/upload-urls` — issues presigned R2 PUT URLs for
 *     declared assets.
 *   - `POST /:id/deploy` (Content-Type: application/json) — manifest-only
 *     deploy whose asset bytes are already in R2 from prior direct PUTs.
 */
import { DEPLOY_UPLOAD_URLS_BATCH_LIMIT } from '@void/deploy-core';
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
import { computeAssetHash } from '../../src/assets.ts';
import { cancelDeployment } from '../../src/db.ts';
import app from '../../src/index.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as projectIngress from '../../src/project-ingress.ts';
import { deployments, projects } from '../../src/schema.ts';
import { STATIC_RETENTION_LIMIT } from '../../src/tiers.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  createTestDeployment,
  mockCfApi,
  cfSuccess,
  readAllEvents,
  retryAssetUploadsAtOnce,
  stageUploadedAsset,
  trackHeldAssetBytes,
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

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);

/** Skips retry backoff. Run time limits keep their real length, so they never fire early. */
function mockSetTimeout() {
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: TimerHandler,
    delay?: number,
    ...args: Array<unknown>
  ) =>
    nativeSetTimeout(
      fn,
      delay !== undefined && delay >= 60_000 ? delay : 0,
      ...args,
    )) as typeof setTimeout);
}

// Synthetic 32-hex blake3 / md5 strings. Real hashes round-trip through the
// presigner unchanged; the deploy pipeline only validates shape (32 hex)
// and looks up bytes by `assets/${projectId}/${blake3}`. Tests put the
// bytes into our R2 mock at that exact key — no real BLAKE3 needed.
const HASH = (n: number): string => n.toString(16).padStart(32, '0');
const MD5 = HASH;
/** Cloudflare's asset hash, which the upload checks every asset against. */
const ASSET_HASH = (bytes: Uint8Array, path: string): string =>
  computeAssetHash(bytes.slice().buffer, path);

type DeployEventBase = {
  event: string;
};
function isEvent(v: unknown, name: string): v is DeployEventBase {
  return typeof v === 'object' && v !== null && (v as DeployEventBase).event === name;
}

describe('POST /projects/:id/deploy/upload-urls', () => {
  it('returns 401 without auth', async () => {
    const res = await app.fetch(
      new Request('http://localhost/projects/proj_x/deploy/upload-urls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assets: [] }),
      }),
      env,
    );
    expect(res.status).toBe(401);
  });

  it('returns 404 for nonexistent project', async () => {
    const user = await createTestUser(env.db);
    const res = await app.fetch(
      new Request('http://localhost/projects/proj_missing/deploy/upload-urls', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ assets: [] }),
      }),
      env,
    );
    expect(res.status).toBe(404);
  });

  it('returns 403 for foreign project', async () => {
    const alice = await createTestUser(env.db, 'alice');
    const bob = await createTestUser(env.db, 'bob');
    const project = await createTestProject(env.db, alice.id, 'alice-app-uu');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/upload-urls`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bob.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ assets: [] }),
      }),
      env,
    );
    expect(res.status).toBe(403);
  });

  it('issues presigned URLs for valid asset entries', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'uu-happy');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/upload-urls`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
          'X-Void-CLI-Version': '0.8.3',
        },
        body: JSON.stringify({
          assets: [
            { blake3: HASH(1), md5: MD5(2), size: 10, contentType: 'text/html' },
            { blake3: HASH(3), md5: MD5(4), size: 20, contentType: 'application/javascript' },
          ],
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = await res.json<{
      urls: Record<string, { url: string; headers: Record<string, string> }>;
    }>();
    expect(Object.keys(body.urls)).toEqual(expect.arrayContaining([HASH(1), HASH(3)]));
    const first = body.urls[HASH(1)];
    expect(first).toBeDefined();
    expect(first.url).toContain(`/${env.R2_STATIC_ASSETS_BUCKET}/assets/${project.id}/${HASH(1)}`);
    expect(first.headers['Content-Md5']).toBeDefined();
    expect(first.headers['Content-Type']).toBe('text/html');
    // TTL: 30 minutes. Bumped from 10 min to cover slow tail uploads
    // (large bundle × low concurrency × residential uplink). Both URLs in
    // the batch must carry the same expiry — they're issued in parallel
    // off the same handler invocation.
    const url1 = new URL(first.url);
    expect(url1.searchParams.get('X-Amz-Expires')).toBe('1800');
    const url2 = new URL(body.urls[HASH(3)].url);
    expect(url2.searchParams.get('X-Amz-Expires')).toBe('1800');
  });

  it('rejects malformed blake3', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'uu-bad-b3');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/upload-urls`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          assets: [{ blake3: 'not-hex', md5: MD5(1), size: 1, contentType: 'text/plain' }],
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json<{ error: string; message: string }>();
    expect(body.error).toBe('invalid_assets');
    expect(body.message).toMatch(/blake3.*32 lowercase hex/);
  });

  it('rejects malformed md5', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'uu-bad-md5');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/upload-urls`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          assets: [{ blake3: HASH(1), md5: 'short', size: 1, contentType: 'text/plain' }],
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json<{ error: string; message: string }>();
    expect(body.error).toBe('invalid_assets');
    expect(body.message).toMatch(/md5.*32 lowercase hex/);
  });

  it('rejects negative size', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'uu-bad-size');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/upload-urls`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          assets: [{ blake3: HASH(1), md5: MD5(2), size: -1, contentType: 'text/plain' }],
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
  });

  // Regression: a teardown that commits AFTER the unlocked early-out check
  // but BEFORE the FOR SHARE lock acquires must still surface as 410 from
  // the in-tx re-read. Without the in-tx check, the handler would proceed
  // to issue presigned PUT URLs against a project that's being deleted,
  // letting the CLI write durable orphan bytes that teardown's R2 sweep
  // races to clean up. We simulate the race by intercepting the direct
  // `getProject` call made inside the FOR SHARE transaction. The unlocked
  // read now comes from the central project-access query, so this locked
  // read must see `status='deleting'`.
  it('returns 410 when status flips to deleting between unlocked check and FOR SHARE re-read', async () => {
    const { setGetProjectOverride } = await import('./setup.ts');
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'uu-race');

    let calls = 0;
    setGetProjectOverride(async ({ original, argsList }) => {
      calls++;
      const p = await original(...argsList);
      return p ? { ...p, status: 'deleting' as const } : p;
    });

    try {
      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy/upload-urls`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            assets: [{ blake3: HASH(1), md5: MD5(2), size: 10, contentType: 'text/html' }],
          }),
        }),
        env,
      );
      expect(res.status).toBe(410);
      const body = await res.json<{ error: string; urls?: unknown }>();
      expect(body.error).toBe('project_deleting');
      expect(body.urls).toBeUndefined();
      expect(calls).toBe(1);
    } finally {
      setGetProjectOverride(null);
    }
  });

  // Regression: projects in `deleting` cannot finalize a deploy (the finalize
  // path returns 410). Issuing presigned R2 PUT URLs after status flips to
  // deleting would let clients leak orphaned `assets/{projectId}/*` blobs
  // during teardown. Mirrors the guard `POST /:id/deploy` already enforces.
  it('returns 410 for projects with status=deleting and never presigns bytes', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'uu-deleting');
    await env.db.update(projects).set({ status: 'deleting' }).where(eq(projects.id, project.id));

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/upload-urls`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          assets: [{ blake3: HASH(1), md5: MD5(2), size: 10, contentType: 'text/html' }],
        }),
      }),
      env,
    );
    expect(res.status).toBe(410);
    const body = await res.json<{ error: string; urls?: unknown }>();
    expect(body.error).toBe('project_deleting');
    // Bytes must NOT be presigned — the response must not carry any `urls`.
    expect(body.urls).toBeUndefined();
  });
});

describe('POST /projects/:id/deploy (JSON mode — direct-to-R2)', () => {
  function v2Manifest(extra: Record<string, unknown> = {}) {
    return {
      version: 3,
      assetManifestVersion: 2,
      bindings: {},
      ...extra,
    };
  }

  it('reuses stored scoped R2 bytes for Workers, including renamed files', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'worker-reuse');
    const other = await createTestProject(env.db, user.id, 'worker-reuse-other');
    await stageUploadedAsset(env, project.id, HASH(1), new Uint8Array(12));
    await stageUploadedAsset(env, project.id, HASH(2), new Uint8Array(7));
    await stageUploadedAsset(env, other.id, HASH(3), new Uint8Array(12));
    await env.STATIC_ASSETS.put(`assets/${project.id}/${HASH(4)}`, new Uint8Array(12).buffer);
    // A live deployment admitted the first two uploads, so they are stored.
    const live = await createTestDeployment(env.db, project.id, 'live');
    await env.db
      .update(deployments)
      .set({
        asset_hashes: JSON.stringify({
          '/app.js': { hash: HASH(1), size: 12, store: 'r2', scope: 'project' },
          '/small.js': { hash: HASH(2), size: 7, store: 'r2', scope: 'project' },
        }),
      })
      .where(eq(deployments.id, live.id));
    // An upload no deployment has admitted yet is asked for again.
    await stageUploadedAsset(env, project.id, HASH(5), new Uint8Array(12));
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/preflight`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hasWorker: true,
          assetManifest: {
            '/renamed.js': { hash: HASH(1), size: 12 },
            '/duplicate.js': { hash: HASH(1), size: 12 },
            '/wrong-size.js': { hash: HASH(2), size: 12 },
            '/foreign.js': { hash: HASH(3), size: 12 },
            '/legacy-kv.js': { hash: HASH(4), size: 12 },
            '/resumed.js': { hash: HASH(5), size: 12 },
          },
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      needed: ['/wrong-size.js', '/foreign.js', '/legacy-kv.js', '/resumed.js'],
      total: 6,
      skipped: 2,
    });
  });

  it.each([false, true])(
    'skips stored assets without reading R2 with hasWorker=%s',
    async (hasWorker) => {
      const user = await createTestUser(env.db);
      const project = await createTestProject(env.db, user.id, 'worker-active-reuse');
      const reusedHash = HASH(0x41);
      const missingHash = HASH(0x42);
      const resizedHash = HASH(0x43);
      await stageUploadedAsset(env, project.id, reusedHash, new Uint8Array(12));
      await stageUploadedAsset(env, project.id, resizedHash, new Uint8Array(12));
      const liveId = 'dpl_worker_active_reuse';
      await env.db.insert(deployments).values({
        id: liveId,
        project_id: project.id,
        status: 'live',
        manifest: JSON.stringify(v2Manifest({ type: 'void' })),
        asset_hashes: JSON.stringify({
          '/app.js': { hash: reusedHash, size: 12, store: 'r2', scope: 'project' },
          '/resized.js': { hash: resizedHash, size: 12, store: 'r2', scope: 'project' },
        }),
        created_at: sql`now()`,
        deployed_at: sql`now()`,
      });
      await env.db
        .update(projects)
        .set({ active_deployment_id: liveId })
        .where(eq(projects.id, project.id));
      const head = vi.spyOn(env.STATIC_ASSETS_R2, 'head');
      const list = vi.spyOn(env.STATIC_ASSETS_R2, 'list');

      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy/preflight`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hasWorker,
            assetManifest: {
              '/app.js': { hash: reusedHash, size: 12 },
              '/renamed.js': { hash: reusedHash, size: 12 },
              '/wrong-size.js': { hash: resizedHash, size: 13 },
              '/missing.js': { hash: missingHash, size: 5 },
            },
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        needed: ['/wrong-size.js', '/missing.js'],
        total: 4,
        skipped: 2,
      });
      // The database knows where every asset is, so nothing is read from R2.
      expect(head).not.toHaveBeenCalled();
      // Only the first preflight's backfill lists the removed-asset markers.
      expect(list.mock.calls).toEqual([[{ prefix: `revoked-assets/${project.id}/` }]]);
    },
  );

  it('finalizes an unchanged Worker asset without scanning the R2 prefix', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'worker-finalize-reuse');
    const hash = ASSET_HASH(new Uint8Array(12), '/app.js');
    await stageUploadedAsset(env, project.id, hash, new Uint8Array(12));
    const liveId = 'dpl_worker_finalize_reuse';
    await env.db.insert(deployments).values({
      id: liveId,
      project_id: project.id,
      status: 'live',
      manifest: JSON.stringify(v2Manifest({ type: 'void' })),
      asset_hashes: JSON.stringify({
        '/app.js': { hash, size: 12, store: 'r2', scope: 'project' },
      }),
      created_at: sql`now()`,
      deployed_at: sql`now()`,
    });
    await env.db
      .update(projects)
      .set({ active_deployment_id: liveId })
      .where(eq(projects.id, project.id));
    mockCfApi();
    const head = vi.spyOn(env.STATIC_ASSETS_R2, 'head');
    const assetPrefix = `assets/${project.id}/`;
    const list = vi.spyOn(env.STATIC_ASSETS_R2, 'list');
    const pending: Array<Promise<unknown>> = [];
    const executionCtx = {
      waitUntil: (work: Promise<unknown>) => pending.push(work),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const originalDispatch = env.DISPATCH;
    env.DISPATCH = {
      get: () => ({ fetch: async () => Response.json({ ready: true }) }),
    } as unknown as DispatchNamespace;
    try {
      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            manifest: v2Manifest({ type: 'void' }),
            assetManifest: { '/app.js': { blake3: hash, md5: MD5(0x43), size: 12 } },
            workerFiles: {
              'index.js': btoa('export default { fetch() { return new Response("ok"); } };'),
            },
            preflight: 'true',
          }),
        }),
        env,
        executionCtx,
      );
      const events = await readAllEvents(res);
      expect(events.find((event) => isEvent(event, 'error'))).toBeUndefined();
      expect(events.find((event) => isEvent(event, 'done'))).toBeDefined();
      await Promise.allSettled(pending);
      // Admission and segment GC both read PostgreSQL: no HEAD, and the
      // asset prefix is never listed, during the deploy or after it.
      expect(head).not.toHaveBeenCalled();
      expect(list.mock.calls.filter(([options]) => options?.prefix === assetPrefix)).toEqual([]);
    } finally {
      await Promise.allSettled(pending);
      env.DISPATCH = originalDispatch;
    }
  });

  it('protects an uploaded Worker asset from GC while admission verifies it, then binds it', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'worker-reuse-protected');
    const hash = ASSET_HASH(new Uint8Array(12), '/app.js');
    const key = `assets/${project.id}/${hash}`;
    await stageUploadedAsset(env, project.id, hash, new Uint8Array(12));
    mockCfApi();
    const head = env.STATIC_ASSETS_R2.head.bind(env.STATIC_ASSETS_R2);
    let sawProtected = false;
    vi.spyOn(env.STATIC_ASSETS_R2, 'head').mockImplementation(async (headKey) => {
      if (headKey === key && !sawProtected) {
        // Until admission stores it, the upload's unexpired presign keeps
        // GC away from it.
        const { rows } = await env.db.execute<{ state: string; protected: boolean }>(sql`
          SELECT state, expires_at > now() AS protected FROM asset_segments WHERE key = ${key}`);
        expect(rows).toEqual([{ state: 'pending', protected: true }]);
        sawProtected = true;
      }
      return head(headKey);
    });
    const originalDispatch = env.DISPATCH;
    env.DISPATCH = {
      get: () => ({ fetch: async () => Response.json({ ready: true }) }),
    } as unknown as DispatchNamespace;
    try {
      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            manifest: v2Manifest({ type: 'void' }),
            assetManifest: { '/app.js': { blake3: hash, md5: MD5(8), size: 12 } },
            workerFiles: {
              'index.js': btoa('export default { fetch() { return new Response("ok"); } };'),
            },
            preflight: 'true',
          }),
        }),
        env,
      );
      const events = await readAllEvents(res);
      expect(events.find((event) => isEvent(event, 'error'))).toBeUndefined();
      const done = events.find((event) => isEvent(event, 'done')) as
        | { deployment: string }
        | undefined;
      expect(done).toBeDefined();
      expect(sawProtected).toBe(true);
      // Admission stored the segment and bound it to the deployment that reads it.
      const { rows } = await env.db.execute<{ state: string; deployment_id: string }>(sql`
        SELECT s.state, ds.deployment_id FROM asset_segments s
        JOIN deployment_segments ds ON ds.segment_id = s.id WHERE s.key = ${key}`);
      expect(rows).toEqual([{ state: 'stored', deployment_id: done!.deployment }]);
    } finally {
      env.DISPATCH = originalDispatch;
    }
  });

  it('rejects an upload that never reached R2 before uploading a Worker and releases the claim', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'worker-reuse-missing');
    const hash = HASH(9);
    await stageUploadedAsset(env, project.id, hash, new Uint8Array(12));
    const preflight = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/preflight`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hasWorker: true, assetManifest: { '/app.js': { hash, size: 12 } } }),
      }),
      env,
    );
    // A presigned upload is not proof of the bytes, so preflight asks for it.
    expect(await preflight.json()).toMatchObject({ needed: ['/app.js'], skipped: 0 });
    // The CLI's PUT never lands.
    await env.STATIC_ASSETS_R2.delete(`assets/${project.id}/${hash}`);
    const cf = mockCfApi();
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manifest: v2Manifest({ type: 'void' }),
          assetManifest: { '/app.js': { blake3: hash, md5: MD5(9), size: 12 } },
          workerFiles: { 'index.js': btoa('export default {};') },
          preflight: 'true',
        }),
      }),
      env,
    );
    const events = await readAllEvents(res);
    expect(events.find((event) => isEvent(event, 'done'))).toBeUndefined();
    expect(events.find((event) => isEvent(event, 'error'))).toMatchObject({ step: 'asset_verify' });
    expect(
      cf.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT'),
    ).toBe(false);
    expect(
      await env.db.select().from(deployments).where(eq(deployments.project_id, project.id)),
    ).toHaveLength(0);
  });

  it('static deploy with all assets pre-uploaded reaches live', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-static-ok');
    // An upgraded platform already serves this deployment, but has no R2 history yet.
    const previous = await createTestDeployment(env.db, project.id);
    await env.db
      .update(deployments)
      .set({
        retained: true,
        asset_hashes: JSON.stringify({ '/old.css': { hash: HASH(17), size: 4 } }),
      })
      .where(eq(deployments.id, previous.id));
    await env.db
      .update(projects)
      .set({ active_deployment_id: previous.id })
      .where(eq(projects.id, project.id));
    mockCfApi();

    const indexBytes = new TextEncoder().encode('<h1>hi</h1>');
    const cssBytes = new TextEncoder().encode('body { color: red }');
    const indexHash = HASH(0x10_10);
    const cssHash = HASH(0x20_20);
    await stageUploadedAsset(env, project.id, indexHash, indexBytes);
    await stageUploadedAsset(env, project.id, cssHash, cssBytes);

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
          'X-Void-CLI-Version': '0.8.3',
        },
        body: JSON.stringify({
          manifest: v2Manifest({
            type: 'spa',
            assetConfig: { not_found_handling: 'single-page-application' },
          }),
          assetManifest: {
            '/index.html': { blake3: indexHash, md5: MD5(0x10_11), size: indexBytes.byteLength },
            '/assets/style.css': {
              blake3: cssHash,
              md5: MD5(0x20_21),
              size: cssBytes.byteLength,
            },
          },
          source: null,
          commit: null,
          preflight: null,
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    const start = events.find((e) => isEvent(e, 'start'));
    const done = events.find((e) => isEvent(e, 'done'));
    expect(start).toBeDefined();
    expect(done).toBeDefined();
    // assets count + url
    const doneEvt = done as unknown as { url: string; assets: number; deployment: string };
    expect(doneEvt.assets).toBe(2);
    expect(doneEvt.url).toBe('https://jm-static-ok.void.app');
    const history = await env.STATIC_ASSETS_R2.get(`recent-deployments/${project.id}.json`);
    expect(history && JSON.parse(await history.text())).toEqual({
      deployments: [doneEvt.deployment, previous.id],
    });

    // DB row reaches `live`
    const [dpl] = await env.db
      .select({ cli_version: deployments.cli_version, status: deployments.status })
      .from(deployments)
      .where(eq(deployments.id, doneEvt.deployment));
    expect(dpl?.status).toBe('live');
    expect(dpl?.cli_version).toBe('0.8.3');

    // Dispatch's index: a header naming one shard, and the shard locating
    // each path in the object it was uploaded to.
    expect(await env.ROUTING.get(`manifest:${doneEvt.deployment}`, 'json')).toEqual({
      v: 2,
      shards: 1,
    });
    expect(await env.ROUTING.get(`manifest:${doneEvt.deployment}:0`, 'json')).toEqual({
      v: 1,
      segments: [`assets/${project.id}/${cssHash}`, `assets/${project.id}/${indexHash}`],
      files: {
        '/assets/style.css': [0, 0, cssBytes.byteLength, cssHash],
        '/index.html': [1, 0, indexBytes.byteLength, indexHash],
      },
    });
  });

  // An app may list more assets than one upload-urls request presigns; the CLI
  // presigns them in several requests and deploys them together.
  it('static deploy with more assets than one upload-urls request reaches live', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-static-many');
    mockCfApi();
    const count = DEPLOY_UPLOAD_URLS_BATCH_LIMIT + 1;
    const assetManifest: Record<string, { blake3: string; md5: string; size: number }> = {};
    const bytesByHash = new Map<string, Uint8Array>();
    for (let index = 0; index < count; index++) {
      const bytes = new TextEncoder().encode(`<svg id="${index}"/>`);
      const blake3 = HASH(0x10_00_00 + index);
      bytesByHash.set(blake3, bytes);
      assetManifest[`/icons/${index}.svg`] = {
        blake3,
        md5: MD5(0x20_00_00 + index),
        size: bytes.byteLength,
      };
    }
    // What the CLI does: presign in batches, then PUT each object.
    const entries = Object.values(assetManifest);
    for (let start = 0; start < entries.length; start += DEPLOY_UPLOAD_URLS_BATCH_LIMIT) {
      const batch = entries.slice(start, start + DEPLOY_UPLOAD_URLS_BATCH_LIMIT);
      const presign = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy/upload-urls`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: batch.map((entry) => ({ ...entry, contentType: 'image/svg+xml' })),
          }),
        }),
        env,
      );
      expect(presign.status).toBe(200);
      for (const entry of batch) {
        await env.STATIC_ASSETS_R2.put(
          `assets/${project.id}/${entry.blake3}`,
          bytesByHash.get(entry.blake3)!,
        );
      }
    }

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manifest: v2Manifest({ type: 'spa' }),
          assetManifest,
          source: null,
          commit: null,
          preflight: null,
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    const done = events.find((e) => isEvent(e, 'done')) as unknown as { assets: number };
    expect(done.assets).toBe(count);
  });

  // Regression: a successful static deploy must collect uploads made via
  // direct-to-R2 presigned PUTs that never made it into a finalized
  // manifest. Without this, abandoned upload-urls bytes accumulate forever.
  //
  // An upload stays pending until its presign expires (2× presign TTL =
  // 3600s), and collection skips it until then: it may be in flight for a
  // not-yet-finalized deploy. The companion test below pins down that
  // protection-window behaviour. Here the orphan's protection has expired.
  it('static deploy collects expired uploads that no deployment references', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-orphan-sweep');
    mockCfApi();

    const indexBytes = new TextEncoder().encode('<h1>kept</h1>');
    const indexHash = HASH(0x4a_4a);
    await stageUploadedAsset(env, project.id, indexHash, indexBytes);

    // Orphan: uploaded via upload-urls but never referenced by a manifest.
    const orphanHash = HASH(0xde_ad);
    const orphanKey = `assets/${project.id}/${orphanHash}`;
    await stageUploadedAsset(
      env,
      project.id,
      orphanHash,
      new TextEncoder().encode('orphaned bytes'),
    );
    // The orphan's presign has expired; the index upload's has not.
    await env.db.execute(
      sql`UPDATE asset_segments SET expires_at = now() - interval '1 second' WHERE key = ${orphanKey}`,
    );

    // An object of another project: must NOT be touched by this project's GC.
    const otherKey = 'assets/proj_other/cccccccccccccccccccccccccccccccc';
    await env.STATIC_ASSETS_R2.put(otherKey, new Uint8Array([9, 9, 9]).buffer);

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: v2Manifest({
            type: 'spa',
            assetConfig: { not_found_handling: 'single-page-application' },
          }),
          assetManifest: {
            '/index.html': { blake3: indexHash, md5: MD5(0x4a_4b), size: indexBytes.byteLength },
          },
          source: null,
          commit: null,
          preflight: null,
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    expect(events.find((e) => isEvent(e, 'done'))).toBeDefined();

    // Manifest-referenced bytes survive.
    expect(await env.STATIC_ASSETS_R2.head(`assets/${project.id}/${indexHash}`)).not.toBeNull();
    // Orphaned bytes for THIS project are gone, and so is their row.
    expect(await env.STATIC_ASSETS_R2.head(orphanKey)).toBeNull();
    const { rows } = await env.db.execute(
      sql`SELECT 1 FROM asset_segments WHERE key = ${orphanKey}`,
    );
    expect(rows).toEqual([]);
    // Other-project bytes untouched.
    expect(await env.STATIC_ASSETS_R2.head(otherKey)).not.toBeNull();
  });

  it.each([
    { mode: 'spa', retained: false, failBundleDelete: false },
    { mode: 'spa', retained: true, failBundleDelete: false },
    { mode: 'void', retained: true, failBundleDelete: false },
    { mode: 'void', retained: true, failBundleDelete: true },
  ] as const)(
    'protects stored-history assets until bundle eviction: $mode, retained=$retained, delete failure=$failBundleDelete',
    async ({ mode, retained, failBundleDelete }) => {
      const user = await createTestUser(env.db);
      const project = await createTestProject(env.db, user.id, 'stored-asset-gc');
      mockCfApi();
      const storedId = 'dpl_stored_asset_history';
      const oldHash = HASH(0x4a_50);
      const oldKey = `assets/${project.id}/${oldHash}`;
      const bundleKey = `worker-bundles/${project.id}/${storedId}/index.js`;
      // An object from before asset segments: the deploy's backfill
      // registers it from the stored deployment's asset_hashes.
      await env.STATIC_ASSETS_R2.put(oldKey, new TextEncoder().encode('migrated history'));
      await env.STATIC_ASSETS_R2.put(bundleKey, 'export default {};');
      await env.db.insert(deployments).values({
        id: storedId,
        project_id: project.id,
        status: retained ? 'live' : 'failed',
        retained,
        bundle_stored: true,
        manifest: JSON.stringify(v2Manifest({ type: 'void' })),
        asset_hashes: JSON.stringify({
          '/history.js': { hash: oldHash, size: 16, store: 'r2', scope: 'project' },
        }),
        created_at: sql`now() - interval '2 hours'`,
        deployed_at: retained ? sql`now() - interval '2 hours'` : null,
      });
      if (retained) {
        if (mode === 'spa') {
          await env.db.insert(deployments).values(
            Array.from({ length: STATIC_RETENTION_LIMIT - 1 }, (_, index) => ({
              id: `dpl_newer_stored_history_${index}`,
              project_id: project.id,
              status: 'live' as const,
              retained: true,
              created_at: sql`now() - interval '1 hour'`,
              deployed_at: sql`now() - interval '1 hour'`,
            })),
          );
        }
        // A Worker deploy keeps the deployment it replaces, so make a newer
        // one live and leave the stored history as the eviction candidate.
        const activeId = mode === 'void' ? 'dpl_newer_live' : storedId;
        if (mode === 'void') {
          await env.db.insert(deployments).values({
            id: activeId,
            project_id: project.id,
            status: 'live',
            retained: true,
            manifest: JSON.stringify(v2Manifest({ type: 'void' })),
            created_at: sql`now() - interval '1 hour'`,
            deployed_at: sql`now() - interval '1 hour'`,
          });
        }
        await env.db
          .update(projects)
          .set({ active_deployment_id: activeId })
          .where(eq(projects.id, project.id));
        await env.ROUTING.put(
          project.slug,
          JSON.stringify({
            projectId: project.id,
            userId: user.id,
            deploymentId: activeId,
            workerName: `user-${project.slug}-${activeId}`,
            type: 'void',
          }),
        );
      }
      if (failBundleDelete) {
        const remove = env.STATIC_ASSETS_R2.delete.bind(env.STATIC_ASSETS_R2);
        vi.spyOn(env.STATIC_ASSETS_R2, 'delete').mockImplementation(async (keys) => {
          if ((typeof keys === 'string' ? [keys] : keys).includes(bundleKey)) {
            throw new Error('bundle deletion unavailable');
          }
          await remove(keys);
        });
      }
      const bytes = new TextEncoder().encode('current asset');
      const newHash = ASSET_HASH(bytes, '/index.html');
      await stageUploadedAsset(env, project.id, newHash, bytes);
      const originalDispatch = env.DISPATCH;
      env.DISPATCH = {
        get: () => ({ fetch: async () => Response.json({ ready: true }) }),
      } as unknown as DispatchNamespace;
      try {
        const response = await app.fetch(
          new Request(`http://localhost/projects/${project.id}/deploy`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              manifest: v2Manifest({ type: mode }),
              assetManifest: {
                '/index.html': { blake3: newHash, md5: MD5(0x4a_51), size: bytes.length },
              },
              ...(mode === 'void'
                ? { workerFiles: { 'index.js': btoa('export default {};') } }
                : {}),
            }),
          }),
          env,
        );
        const events = await readAllEvents(response);
        expect(events.find((event) => isEvent(event, 'error'))).toBeUndefined();
        expect(events.find((event) => isEvent(event, 'done'))).toBeDefined();
        const preserve = !retained || failBundleDelete;
        const history = (
          await env.db.select().from(deployments).where(eq(deployments.id, storedId))
        )[0];
        expect(history?.bundle_stored).toBe(preserve);
        expect(history?.retained).toBe(false);
        expect(Boolean(await env.STATIC_ASSETS_R2.head(bundleKey))).toBe(preserve);
        expect(Boolean(await env.STATIC_ASSETS_R2.head(oldKey))).toBe(preserve);
      } finally {
        env.DISPATCH = originalDispatch;
      }
    },
  );

  // Regression: uploads whose presign has not expired MUST be preserved by
  // segment collection — those bytes may be in-flight uploads for a
  // not-yet-finalized deploy on the same project. Deleting them would race
  // a concurrent `upload-urls`-then-finalize flow and break the second
  // deploy with a missing-asset error.
  it('static deploy preserves pending uploads within the pending-upload protection window', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-orphan-recent');
    mockCfApi();

    const indexBytes = new TextEncoder().encode('<h1>kept</h1>');
    const indexHash = HASH(0x4b_4b);
    await stageUploadedAsset(env, project.id, indexHash, indexBytes);

    // Orphan uploaded "just now" — simulates a concurrent upload-urls flow
    // for a future deploy that hasn't finalized yet. Its presign has not
    // expired, so its segment is still pending and protected.
    const recentOrphanHash = HASH(0xbe_ef);
    const recentOrphanKey = `assets/${project.id}/${recentOrphanHash}`;
    await stageUploadedAsset(
      env,
      project.id,
      recentOrphanHash,
      new TextEncoder().encode('in-flight bytes'),
    );

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: v2Manifest({
            type: 'spa',
            assetConfig: { not_found_handling: 'single-page-application' },
          }),
          assetManifest: {
            '/index.html': { blake3: indexHash, md5: MD5(0x4b_4c), size: indexBytes.byteLength },
          },
          source: null,
          commit: null,
          preflight: null,
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    expect(events.find((e) => isEvent(e, 'done'))).toBeDefined();

    // Manifest-referenced bytes survive.
    expect(await env.STATIC_ASSETS_R2.head(`assets/${project.id}/${indexHash}`)).not.toBeNull();
    // Recently-uploaded orphan must STILL exist — collection skipped it
    // because its pending segment has not expired.
    expect(await env.STATIC_ASSETS_R2.head(recentOrphanKey)).not.toBeNull();
  });

  it('static deploy fails 4xx-style with missing-hash error when an asset is not in R2', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-static-miss');
    mockCfApi();

    const presentHash = HASH(0xa0_a0);
    await stageUploadedAsset(env, project.id, presentHash, new TextEncoder().encode('present'));
    const missingHash = HASH(0xde_ad);

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: v2Manifest({ type: 'spa' }),
          assetManifest: {
            '/index.html': { blake3: presentHash, md5: MD5(0xa0_a1), size: 7 },
            '/missing.css': { blake3: missingHash, md5: MD5(0xde_ae), size: 12 },
          },
          source: null,
          commit: null,
          preflight: null,
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    const errEvt = events.find((e) => isEvent(e, 'error')) as
      | { event: 'error'; message: string }
      | undefined;
    expect(errEvt).toBeDefined();
    expect(errEvt!.message).toContain(missingHash);
    // Deployment row should NOT be live; it should either be reaped
    // (placeholder DELETED) or in a terminal non-live status.
    const rows = await env.db
      .select({ status: deployments.status })
      .from(deployments)
      .where(eq(deployments.project_id, project.id));
    for (const r of rows) {
      expect(r.status).not.toBe('live');
    }
  });

  it('WfP deploy with workerFiles reaches live', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-wfp-ok');
    mockCfApi();

    const assetBytes = new TextEncoder().encode('export const helper = 1;');
    const assetHash = ASSET_HASH(assetBytes, '/static/helper.js');
    await stageUploadedAsset(env, project.id, assetHash, assetBytes);
    await env.STATIC_ASSETS_R2.put(`assets/${assetHash}`, new TextEncoder().encode('legacy bytes'));
    const r2Get = vi.spyOn(env.STATIC_ASSETS_R2, 'get');
    const kvGet = vi.spyOn(env.STATIC_ASSETS, 'get');

    // Mock DISPATCH so the migration / readiness probe paths can run if invoked.
    const originalDispatch = env.DISPATCH;
    env.DISPATCH = {
      get: () => ({
        fetch: async () => Response.json({ ready: true }),
      }),
    } as unknown as DispatchNamespace;

    try {
      const indexJs = new TextEncoder().encode(
        "export default { fetch() { return new Response('ok'); } }",
      );
      // base64 encode
      let bin = '';
      for (let i = 0; i < indexJs.length; i++) {
        bin += String.fromCharCode(indexJs[i]);
      }
      const indexJsB64 = btoa(bin);

      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            manifest: v2Manifest({ type: 'void' }),
            assetManifest: {
              '/static/helper.js': {
                blake3: assetHash,
                md5: MD5(0xb1_b2),
                size: assetBytes.byteLength,
              },
            },
            source: null,
            commit: null,
            preflight: null,
            workerFiles: {
              'index.js': indexJsB64,
            },
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const events = await readAllEvents(res);
      const done = events.find((e) => isEvent(e, 'done')) as unknown as
        | { deployment: string; workers: number }
        | undefined;
      expect(done).toBeDefined();
      expect(done!.workers).toBe(1);
      // One ranged read of the project-scoped object, never the global legacy key.
      expect(r2Get.mock.calls.filter(([key]) => key.startsWith('assets/'))).toEqual([
        [
          `assets/${project.id}/${assetHash}`,
          { range: { offset: 0, length: assetBytes.byteLength } },
        ],
      ]);
      expect(kvGet).not.toHaveBeenCalled();
      const [dpl] = await env.db
        .select({ status: deployments.status })
        .from(deployments)
        .where(eq(deployments.project_id, project.id));
      expect(dpl?.status).toBe('live');
    } finally {
      env.DISPATCH = originalDispatch;
    }
  });

  it.each([false, true])(
    'requires reupload of historical unscoped R2 assets with hasWorker=%s',
    async (hasWorker) => {
      const user = await createTestUser(env.db);
      const project = await createTestProject(env.db, user.id, 'unscoped-r2-reupload');
      const hash = HASH(0xb1_b2);
      const bytes = new TextEncoder().encode('old unscoped asset');
      await env.STATIC_ASSETS_R2.put(`assets/${hash}`, bytes);
      const liveId = 'dpl_live_unscoped_r2';
      await env.db.insert(deployments).values({
        id: liveId,
        project_id: project.id,
        status: 'live',
        retained: true,
        manifest: JSON.stringify(v2Manifest({ type: hasWorker ? 'void' : 'spa' })),
        asset_hashes: JSON.stringify({ '/app.js': { hash, size: bytes.length, store: 'r2' } }),
        created_at: sql`now()`,
        deployed_at: sql`now()`,
      });
      await env.db
        .update(projects)
        .set({ active_deployment_id: liveId })
        .where(eq(projects.id, project.id));
      const preflight = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy/preflight`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hasWorker,
            assetManifest: { '/app.js': { hash, size: bytes.length } },
          }),
        }),
        env,
      );
      expect(await preflight.json()).toEqual({ needed: ['/app.js'], total: 1, skipped: 0 });
      const ingress = vi.spyOn(projectIngress, 'ensureProjectIngress');
      const cf = mockCfApi();
      const response = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            manifest: v2Manifest({ type: hasWorker ? 'void' : 'spa' }),
            assetManifest: { '/app.js': { blake3: hash, md5: MD5(0xb1_b2), size: bytes.length } },
            ...(hasWorker ? { workerFiles: { 'index.js': btoa('export default {};') } } : {}),
          }),
        }),
        env,
      );
      const events = await readAllEvents(response);
      expect(events.find((event) => isEvent(event, 'error'))).toMatchObject({
        step: 'asset_verify',
      });
      expect(ingress).not.toHaveBeenCalled();
      expect(cf).not.toHaveBeenCalled();
      expect(
        (await env.db.select().from(projects).where(eq(projects.id, project.id)))[0]
          ?.active_deployment_id,
      ).toBe(liveId);
    },
  );

  it.each([false, true])(
    'holds only the asset buckets being sent to Cloudflare, with failed first uploads=%s',
    async (failFirstUpload) => {
      const user = await createTestUser(env.db);
      const project = await createTestProject(env.db, user.id, 'bounded-assets');
      mockCfApi();
      const assetSize = 16 * 1024;
      // Three buckets upload at once, each holding one asset.
      const budget = 3 * assetSize;
      const assetManifest: Record<string, { blake3: string; md5: string; size: number }> = {};
      for (let index = 0; index < 10; index++) {
        const bytes = new Uint8Array(assetSize).fill(index);
        const hash = ASSET_HASH(bytes, `/static/asset-${index}.js`);
        await stageUploadedAsset(env, project.id, hash, bytes);
        assetManifest[`/static/asset-${index}.js`] = {
          blake3: hash,
          md5: MD5(index),
          size: assetSize,
        };
      }
      retryAssetUploadsAtOnce();
      const held = trackHeldAssetBytes(env.STATIC_ASSETS_R2, project.id, { failFirstUpload });
      const originalDispatch = env.DISPATCH;
      env.DISPATCH = {
        get: () => ({ fetch: async () => Response.json({ ready: true }) }),
      } as unknown as DispatchNamespace;
      try {
        const res = await app.fetch(
          new Request(`http://localhost/projects/${project.id}/deploy`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              manifest: v2Manifest({ type: 'void' }),
              assetManifest,
              source: null,
              commit: null,
              preflight: null,
              workerFiles: {
                'index.js': btoa("export default { fetch() { return new Response('ok'); } }"),
              },
            }),
          }),
          env,
        );
        expect(res.status).toBe(200);
        const events = await readAllEvents(res);
        expect(events.find((e) => isEvent(e, 'done'))).toBeDefined();
      } finally {
        env.DISPATCH = originalDispatch;
      }
      expect(held.peak).toBeLessThanOrEqual(budget);
      expect(held.held).toBe(0);
      // A retry reads its bucket again.
      expect(held.read).toBe((failFirstUpload ? 2 : 1) * 10 * assetSize);
    },
  );

  it.each([
    ['', 'jm-dedupe', undefined],
    [' that sends files first', 'jm-dedupe-files', true],
  ])(
    'dedupe short-circuit fires for the live deploy%s, in any order',
    async (_, slug, filesFirst) => {
      const user = await createTestUser(env.db);
      const project = await createTestProject(env.db, user.id, slug);
      mockCfApi();

      const files = await Promise.all(
        Object.entries({ '/index.html': '<h1>same</h1>', '/app.js': 'app()', '/a.txt': 'a' }).map(
          async ([path, text], position) => {
            const bytes = new TextEncoder().encode(text);
            const blake3 = HASH(0xc1_c1 + position);
            await stageUploadedAsset(env, project.id, blake3, bytes);
            return [
              path,
              { blake3, md5: MD5(0xc2_c1 + position), size: bytes.byteLength },
            ] as const;
          },
        ),
      );

      const liveManifest = {
        version: 3,
        assetManifestVersion: 2,
        type: 'spa',
        bindings: {},
        assetConfig: { not_found_handling: 'single-page-application' },
        filesFirst,
      };
      const deploy = (uploaded: typeof files) =>
        app.fetch(
          new Request(`http://localhost/projects/${project.id}/deploy`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${user.jwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              manifest: liveManifest,
              assetManifest: Object.fromEntries(uploaded),
              source: null,
              commit: null,
              preflight: null,
            }),
          }),
          env,
        );
      // A real first deploy, so the live row records an asset index like any deploy today.
      const first = await readAllEvents(await deploy(files));
      const liveId = (first.find((e) => isEvent(e, 'done')) as unknown as { deployment: string })
        .deployment;

      const res = await deploy([...files].reverse());
      expect(res.status).toBe(200);
      const events = await readAllEvents(res);
      // Dedupe short-circuit: only `start` + `done` for the live deployment.
      expect(events.some((e) => isEvent(e, 'start'))).toBe(true);
      const done = events.find((e) => isEvent(e, 'done')) as unknown as
        | { deployment: string }
        | undefined;
      expect(done).toBeDefined();
      expect(done!.deployment).toBe(liveId);
    },
  );

  it('cancellation between asset-verify and routing-switch lands in canceled', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-cancel');
    mockCfApi();

    const bytes = new TextEncoder().encode('<h1>cancel me</h1>');
    const indexHash = HASH(0xca_01);
    await stageUploadedAsset(env, project.id, indexHash, bytes);

    // Patch ROUTING.put to cancel mid-flight on the slug write — same trick
    // multipart cancellation tests use to slip the cancel between the
    // pre-routing checks and the slug-route flip.
    const originalPut = env.ROUTING.put.bind(env.ROUTING);
    let cancelTriggered = false;
    let inFlightDeploymentId: string | undefined;
    let cancelPromise: Promise<unknown> | undefined;
    (env.ROUTING.put as unknown) = async (
      key: string,
      value: string,
      options?: { metadata?: unknown; expirationTtl?: number },
    ) => {
      if (key.startsWith('manifest:')) {
        inFlightDeploymentId = key.slice('manifest:'.length);
      }
      if (!cancelTriggered && key === project.slug) {
        cancelTriggered = true;
        // Queue cancellation behind the cutover's project-row lock. Awaiting
        // it from this transaction-backed KV mock would deadlock PGlite's
        // single connection; the queued update runs when the thrown error
        // releases the cutover transaction.
        if (inFlightDeploymentId) {
          cancelPromise = cancelDeployment(env.db, inFlightDeploymentId, 'test cancel');
        }
        // Throw to abort the slug write itself.
        throw new Error('canceled before slug write');
      }
      return originalPut(key, value, options);
    };

    try {
      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            manifest: v2Manifest({ type: 'spa' }),
            assetManifest: {
              '/index.html': {
                blake3: indexHash,
                md5: MD5(0xca_02),
                size: bytes.byteLength,
              },
            },
            source: null,
            commit: null,
            preflight: null,
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      await readAllEvents(res);
      await cancelPromise;
    } finally {
      (env.ROUTING.put as unknown) = originalPut;
    }

    expect(await env.STATIC_ASSETS_R2.get(`recent-deployments/${project.id}.json`)).toBeNull();

    // Deployment row should be either canceled or failed (not pending,
    // not live). The exact terminal status depends on whether the cancel
    // was observed before or after the slug-write throw.
    const rows = await env.db
      .select({ status: deployments.status })
      .from(deployments)
      .where(eq(deployments.project_id, project.id));
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(['canceled', 'failed']).toContain(r.status);
    }
  });

  it('rejects assetManifestVersion !== 2', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-bad-v');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: { version: 3, bindings: {} }, // no assetManifestVersion
          assetManifest: {},
          source: null,
          commit: null,
          preflight: null,
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json<{ error?: string; message?: string }>();
    expect(body.error).toBe('asset_manifest_version_unsupported');
    expect(body.message).toContain('assetManifestVersion 2');
  });

  it('rejects malformed blake3 in assetManifest', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-bad-am-b3');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: v2Manifest({ type: 'spa' }),
          assetManifest: {
            '/x': { blake3: 'too-short', md5: MD5(1), size: 1 },
          },
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json<{ message?: string }>();
    expect(body.message).toMatch(/blake3 must be 32 lowercase hex/);
  });

  it('rejects malformed md5 in assetManifest', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-bad-am-md5');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: v2Manifest({ type: 'spa' }),
          assetManifest: {
            '/x': { blake3: HASH(1), md5: 'short', size: 1 },
          },
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json<{ message?: string }>();
    expect(body.message).toMatch(/md5 must be 32 lowercase hex/);
  });

  it('rejects missing manifest', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-bad-no-mf');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ assetManifest: {} }),
      }),
      env,
    );
    expect(res.status).toBe(400);
  });

  // Regression for the multi-copy base64 decode path: each `workerFiles`
  // entry used to materialize as `raw` (UTF-16) → `bin` (latin1) →
  // `Uint8Array` → `Blob`, which for a near-cap 32 MiB module pushed peak
  // residency past the 128 MiB isolate cap. The decode now uses a
  // single-allocation helper and `delete`-s each source string from the
  // parsed body before moving on. This test exercises a multi-entry
  // `workerFiles` map (the path that previously held every base64 string
  // live for the full loop) and verifies every decoded module round-trips
  // byte-for-byte through the persisted R2 bundle.
  it('decodes multi-entry workerFiles correctly (no per-entry corruption from delete-as-we-go)', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-wfp-multi');
    const cf = mockCfApi();

    const originalDispatch = env.DISPATCH;
    env.DISPATCH = {
      get: () => ({
        fetch: async () => Response.json({ ready: true }),
      }),
    } as unknown as DispatchNamespace;

    try {
      // Three modules with deliberately distinct contents so a copy/dedupe
      // bug would surface as a content mismatch on at least one entry.
      const modules: Record<string, Uint8Array> = {
        'index.js': new TextEncoder().encode(
          "export default { fetch() { return new Response('a'); } }",
        ),
        'worker-1.js': new TextEncoder().encode(
          "export default { fetch() { return new Response('bb'); } }",
        ),
        'worker-2.js': new TextEncoder().encode(
          "export default { fetch() { return new Response('ccc'); } }",
        ),
      };
      const b64 = (bytes: Uint8Array): string => {
        let bin = '';
        for (let i = 0; i < bytes.length; i++) {
          bin += String.fromCharCode(bytes[i]);
        }
        return btoa(bin);
      };
      const workerFiles: Record<string, string> = {};
      for (const [name, bytes] of Object.entries(modules)) {
        workerFiles[name] = b64(bytes);
      }

      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            manifest: v2Manifest({ type: 'void' }),
            assetManifest: {},
            source: null,
            commit: null,
            preflight: null,
            workerFiles,
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const events = await readAllEvents(res);
      const done = events.find((e) => isEvent(e, 'done')) as unknown as
        | { deployment: string; workers: number }
        | undefined;
      expect(done).toBeDefined();
      expect(done!.workers).toBe(3);

      // Verify the actual Cloudflare upload, where every decoded module is consumed.
      const upload = cf.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/scripts/user-' + project.slug + '-' + done!.deployment) &&
          (init as RequestInit | undefined)?.method === 'PUT',
      );
      expect(upload).toBeDefined();
      const form = (upload![1] as RequestInit).body as FormData;
      expect(form).toBeInstanceOf(FormData);
      for (const [name, expected] of Object.entries(modules)) {
        const file = form.get(name);
        expect(file).toBeInstanceOf(Blob);
        const uploaded = new Uint8Array(await (file as Blob).arrayBuffer());
        expect(uploaded).toEqual(expected);
      }
    } finally {
      env.DISPATCH = originalDispatch;
    }
  });

  // Body cap regression — a 32 MiB raw worker module becomes ~43 MiB
  // base64-encoded, which under the original 32 MiB cap was a 413 even
  // though the per-module limit is 32 MiB. Cap is now 64 MiB. We exercise
  // a body comfortably above the old cap and below the new one to prove
  // the regression is fixed without taking 60 MiB of test memory.
  it('accepts JSON-mode bodies larger than the legacy 32 MiB cap', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-big-body');
    mockCfApi();

    // 36 MiB of base64 worker bytes — well past the old cap (32 MiB) and
    // well under the new one (64 MiB). Random-ish content keeps the
    // gzip compressor honest.
    const rawSize = 27 * 1024 * 1024; // base64-expanded ≈ 36 MiB
    const raw = new Uint8Array(rawSize);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = i & 0xff;
    }
    let bin = '';
    const chunk = 8192;
    for (let i = 0; i < raw.length; i += chunk) {
      bin += String.fromCharCode(...raw.subarray(i, Math.min(i + chunk, raw.length)));
    }
    const b64 = btoa(bin);
    expect(b64.length).toBeGreaterThan(32 * 1024 * 1024);

    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: v2Manifest({ type: 'void' }),
          assetManifest: {},
          workerFiles: { 'index.js': b64 },
          source: null,
          commit: null,
          preflight: null,
        }),
      }),
      env,
    );

    // We don't care whether downstream finalization succeeds — we just
    // need the body cap NOT to 413. Anything other than 413 is a pass
    // for this regression check.
    expect(res.status).not.toBe(413);
    // Finish the deployment's database work before the next fixture resets its tables.
    await res.text();
  });

  it('reuploads legacy KV assets on an unchanged static redeploy and preserves the old deployment', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-static-kv-cf');
    mockCfApi();

    // Prior deploy: small asset stored in KV (no `!` prefix in serving
    // manifest), simulating what the multipart path does for assets
    // smaller than KV_THRESHOLD. The R2 bucket is intentionally empty
    // for this hash — the asset only exists in KV.
    const kvHash = HASH(0x41_01);
    const kvBytes = new TextEncoder().encode('<h1>kv-prior</h1>');
    const newR2Hash = HASH(0x41_02);
    const newR2Bytes = new TextEncoder().encode('body { color: blue }');
    // Historical serving bytes must survive the failed and successful redeploy.
    await env.STATIC_ASSETS.put(
      `assets/${project.id}/${kvHash}`,
      kvBytes.buffer.slice(0, kvBytes.byteLength),
    );

    const liveId = 'dpl_live_jm_static_kv_cf';
    const liveManifest = {
      version: 3,
      assetManifestVersion: 2,
      type: 'spa',
      bindings: {},
      assetConfig: { not_found_handling: 'single-page-application' },
    };
    const liveAssetManifest = {
      '/index.html': { hash: kvHash, size: kvBytes.byteLength, store: 'kv' },
      '/style.css': {
        hash: newR2Hash,
        size: newR2Bytes.byteLength,
        store: 'r2',
        scope: 'project',
      },
    };
    await env.db.insert(deployments).values({
      id: liveId,
      project_id: project.id,
      status: 'live',
      retained: true,
      manifest: JSON.stringify(liveManifest),
      asset_hashes: JSON.stringify(liveAssetManifest),
      created_at: sql`now()`,
      deployed_at: sql`now()`,
    });
    await env.db
      .update(projects)
      .set({ active_deployment_id: liveId })
      .where(eq(projects.id, project.id));
    await env.ROUTING.put(
      project.slug,
      JSON.stringify({
        staticDeploymentId: liveId,
        projectId: project.id,
        userId: user.id,
        type: 'spa',
      }),
    );
    // Prior serving manifest with NO `!` prefix → KV placement.
    const oldServingManifest = { '/index.html': kvHash, '/style.css': `!${newR2Hash}` };
    await env.ROUTING.put(`manifest:${liveId}`, JSON.stringify(oldServingManifest));

    // The unchanged redeploy initially has only its CSS in scoped R2, where
    // the live deployment put it; the first preflight registers it.
    await env.STATIC_ASSETS_R2.put(`assets/${project.id}/${newR2Hash}`, newR2Bytes);

    // Sanity-check: kvHash is NOT in R2.
    const headBefore = await env.STATIC_ASSETS_R2.head(`assets/${project.id}/${kvHash}`);
    expect(headBefore).toBeNull();

    const preflight = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy/preflight`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetManifest: liveAssetManifest }),
      }),
      env,
    );
    expect(await preflight.json()).toEqual({ needed: ['/index.html'], total: 2, skipped: 1 });

    const request = () =>
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manifest: liveManifest,
          assetManifest: {
            '/index.html': { blake3: kvHash, md5: MD5(0x41_03), size: kvBytes.byteLength },
            '/style.css': { blake3: newR2Hash, md5: MD5(0x41_04), size: newR2Bytes.byteLength },
          },
          preflight: 'true',
        }),
      });
    const ingress = vi.spyOn(projectIngress, 'ensureProjectIngress');
    const cf = mockCfApi();
    const missing = await app.fetch(request(), env);
    const missingEvents = await readAllEvents(missing);
    expect(missingEvents.find((event) => isEvent(event, 'error'))).toMatchObject({
      step: 'asset_verify',
    });
    expect(missingEvents.find((event) => isEvent(event, 'done'))).toBeUndefined();
    expect(ingress).not.toHaveBeenCalled();
    expect(
      cf.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT'),
    ).toBe(false);
    expect(await env.ROUTING.get(`manifest:${liveId}`, 'json')).toEqual(oldServingManifest);
    expect(
      (await env.db.select().from(projects).where(eq(projects.id, project.id)))[0]
        ?.active_deployment_id,
    ).toBe(liveId);

    await stageUploadedAsset(env, project.id, kvHash, kvBytes);
    const res = await app.fetch(request(), env);
    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    const done = events.find((e) => isEvent(e, 'done')) as unknown as
      | { deployment: string; assets: number }
      | undefined;
    const errEvt = events.find((e) => isEvent(e, 'error'));
    expect(errEvt).toBeUndefined();
    expect(done).toBeDefined();
    expect(done!.assets).toBe(2);

    expect(done!.deployment).not.toBe(liveId);
    // New serving placement is uniformly scoped R2; historical state stays usable.
    expect(await env.ROUTING.get(`manifest:${done!.deployment}`, 'json')).toEqual({
      v: 2,
      shards: 1,
    });
    expect(await env.ROUTING.get(`manifest:${done!.deployment}:0`, 'json')).toEqual({
      v: 1,
      segments: [`assets/${project.id}/${kvHash}`, `assets/${project.id}/${newR2Hash}`],
      files: {
        '/index.html': [0, 0, kvBytes.byteLength, kvHash],
        '/style.css': [1, 0, newR2Bytes.byteLength, newR2Hash],
      },
    });
    const fresh = (
      await env.db.select().from(deployments).where(eq(deployments.id, done!.deployment))
    )[0];
    expect(fresh).toMatchObject({
      asset_hashes: null,
      asset_count: 2,
      asset_bytes: kvBytes.byteLength + newR2Bytes.byteLength,
    });
    expect(await env.ROUTING.get(`manifest:${liveId}`, 'json')).toEqual(oldServingManifest);
    expect(await env.STATIC_ASSETS.get(`assets/${project.id}/${kvHash}`, 'arrayBuffer')).toEqual(
      kvBytes.buffer,
    );
  });

  // Bug 2 — JSON mode must reject `workerFiles` for static-typed manifests,
  // mirroring multipart's `worker:*` rejection. Must happen BEFORE
  // placeholder insert so the rejected request leaves no phantom row.
  it('rejects workerFiles when manifest.type is spa', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-spa-no-worker');
    const indexJs = new TextEncoder().encode('export default { fetch() {} }');
    let bin = '';
    for (let i = 0; i < indexJs.length; i++) {
      bin += String.fromCharCode(indexJs[i]);
    }
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: v2Manifest({ type: 'spa' }),
          assetManifest: {},
          workerFiles: { 'index.js': btoa(bin) },
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json<{ error?: string; message?: string }>();
    expect(body.error).toBe('worker_not_allowed');
    expect(body.message).toMatch(
      /Worker modules are not allowed when manifest.type is spa or static/,
    );

    // No phantom placeholder row should remain — the rejection happened
    // before the precheck-and-claim transaction.
    const rows = await env.db
      .select({ id: deployments.id })
      .from(deployments)
      .where(eq(deployments.project_id, project.id));
    expect(rows).toHaveLength(0);
  });

  it('rejects workerFiles when manifest.type is static', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-static-no-worker');
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${user.jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          manifest: v2Manifest({ type: 'static' }),
          assetManifest: {},
          workerFiles: { 'index.js': btoa('x') },
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = await res.json<{ error?: string; message?: string }>();
    expect(body.error).toBe('worker_not_allowed');
    expect(body.message).toMatch(
      /Worker modules are not allowed when manifest.type is spa or static/,
    );
  });

  // Bug 3 — A `cancelDeployment` call landing during the early-error
  // window (after placeholder insert but before manifest update) must not
  // strand the row in `canceling`. The finally-reaper must clean it up.
  it('placeholder reaper cleans up canceling rows when cancel races early-error path', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'jm-cancel-early');
    mockCfApi();

    // Patch R2.head() to flip the in-flight placeholder to `canceling`
    // BEFORE returning null — simulating a `cancelDeployment` API call
    // that lands during the asset-verify phase. R2.head() is called
    // immediately after the placeholder insert, so this races the
    // early-error path that fires when we report missing hashes.
    const originalHead = env.STATIC_ASSETS_R2.head.bind(env.STATIC_ASSETS_R2);
    let canceledOnce = false;
    env.STATIC_ASSETS_R2.head = async (key: string) => {
      if (!canceledOnce) {
        canceledOnce = true;
        // Find the placeholder row this request just inserted.
        const rows = await env.db
          .select({ id: deployments.id, status: deployments.status })
          .from(deployments)
          .where(eq(deployments.project_id, project.id));
        if (rows.length > 0) {
          await cancelDeployment(env.db, rows[0].id, 'test cancel during asset_verify');
        }
      }
      // Return null so the request takes the missing-hash early-return
      // path. Without the reaper fix the canceled row would be stranded
      // at `canceling` with manifest=null.
      return null;
    };

    try {
      const missingHash = HASH(0x90_01);
      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            manifest: v2Manifest({ type: 'spa' }),
            assetManifest: {
              '/index.html': { blake3: missingHash, md5: MD5(0x90_02), size: 5 },
            },
            source: null,
            commit: null,
            preflight: null,
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      await readAllEvents(res);
    } finally {
      env.STATIC_ASSETS_R2.head = originalHead;
    }

    // After the reaper runs, the placeholder row (manifest=null) must
    // be deleted — leaving NO row in `canceling` or `pending`.
    const finalRows = await env.db
      .select({ id: deployments.id, status: deployments.status, manifest: deployments.manifest })
      .from(deployments)
      .where(eq(deployments.project_id, project.id));
    for (const r of finalRows) {
      expect(['canceling', 'pending']).not.toContain(r.status);
    }
  });
});

/**
 * Regression: CF's documented `assets-upload-session` shape is
 * `{ <path>: { hash, size } }`. The framework CLI now emits v2 manifest
 * entries (`{ blake3, md5, size, hash }`) — `hash` is a deprecated alias
 * of `blake3` that keeps existing structural typing happy. The platform
 * propagates the manifest mostly verbatim through the pipeline, so a
 * defensive normalizer at the CF API boundary must strip every field
 * that isn't `hash` or `size` before the body hits CF.
 */
describe('CF asset-upload-session body never carries v2 manifest extras', () => {
  function findAssetSessionBody(fetchMock: ReturnType<typeof mockCfApi>): {
    manifest: Record<string, Record<string, unknown>>;
  } {
    const calls = fetchMock.mock.calls as Array<[unknown, RequestInit | undefined]>;
    const sessionCall = calls.find(([input]) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      return url.includes('/assets-upload-session');
    });
    if (!sessionCall) {
      throw new Error('expected at least one assets-upload-session call');
    }
    const [, init] = sessionCall;
    const raw = typeof init?.body === 'string' ? init.body : '';
    return JSON.parse(raw) as { manifest: Record<string, Record<string, unknown>> };
  }

  it('JSON-mode WfP deploy ships only {hash, size} per entry to CF', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'cf-strip-json');
    const fetchMock = mockCfApi();

    const assetBytes = new TextEncoder().encode('export const x = 1;');
    const assetHash = ASSET_HASH(assetBytes, '/static/x.js');
    await stageUploadedAsset(env, project.id, assetHash, assetBytes);

    const originalDispatch = env.DISPATCH;
    env.DISPATCH = {
      get: () => ({
        fetch: async () => Response.json({ ready: true }),
      }),
    } as unknown as DispatchNamespace;

    try {
      const indexJs = new TextEncoder().encode(
        "export default { fetch() { return new Response('ok'); } }",
      );
      let bin = '';
      for (let i = 0; i < indexJs.length; i++) {
        bin += String.fromCharCode(indexJs[i]);
      }
      const indexJsB64 = btoa(bin);

      const res = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user.jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'void' },
            // v2 entries — `blake3` and `md5` MUST be stripped before
            // reaching CF.
            assetManifest: {
              '/static/x.js': {
                blake3: assetHash,
                md5: MD5(0xfe_ee),
                size: assetBytes.byteLength,
              },
            },
            source: null,
            commit: null,
            preflight: null,
            workerFiles: { 'index.js': indexJsB64 },
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const events = await readAllEvents(res);
      expect(events.find((e) => isEvent(e, 'done'))).toBeDefined();

      const body = findAssetSessionBody(fetchMock);
      // Every entry must be exactly { hash, size } — no blake3, md5,
      // or other fields.
      for (const [path, entry] of Object.entries(body.manifest)) {
        expect(typeof entry.hash).toBe('string');
        expect(typeof entry.size).toBe('number');
        expect(Object.keys(entry).sort()).toEqual(['hash', 'size']);
        expect(entry).not.toHaveProperty('blake3');
        expect(entry).not.toHaveProperty('md5');
        // sanity: at least one entry should be the asset we declared
        if (path === '/static/x.js') {
          expect(entry.hash).toBe(assetHash);
          expect(entry.size).toBe(assetBytes.byteLength);
        }
      }
    } finally {
      env.DISPATCH = originalDispatch;
    }
  });
});

describe('direct Worker module upload', () => {
  const MiB = 1024 * 1024;
  let user: Awaited<ReturnType<typeof createTestUser>>;
  let originalDispatch: DispatchNamespace;

  beforeEach(async () => {
    user = await createTestUser(env.db);
    originalDispatch = env.DISPATCH;
    env.DISPATCH = {
      get: () => ({ fetch: async () => Response.json({ ready: true }) }),
    } as unknown as DispatchNamespace;
  });
  afterEach(() => {
    env.DISPATCH = originalDispatch;
  });

  async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  }

  function requestUrls(projectId: string, body: unknown) {
    return app.fetch(
      new Request(`http://localhost/projects/${projectId}/deploy/worker-upload-urls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
    );
  }

  /** What the CLI does: request URLs, then PUT each module to its URL's key. */
  async function upload(projectId: string, files: Record<string, Uint8Array<ArrayBuffer>>) {
    const modules = await Promise.all(
      Object.entries(files).map(async ([name, bytes]) => ({
        name,
        size: bytes.byteLength,
        sha256: await sha256(bytes),
      })),
    );
    const res = await requestUrls(projectId, { modules });
    expect(res.status).toBe(200);
    const { id, urls } = await res.json<{
      id: string;
      urls: Array<{ url: string; headers: Record<string, string> }>;
    }>();
    for (const [index, module] of modules.entries()) {
      const key = decodeURI(new URL(urls[index].url).pathname).slice(
        `/${env.R2_STATIC_ASSETS_BUCKET}/`.length,
      );
      await env.STATIC_ASSETS_R2.put(key, files[module.name]);
    }
    return { id, modules };
  }

  function finalize(projectId: string, extra: Record<string, unknown>) {
    return app.fetch(
      new Request(`http://localhost/projects/${projectId}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'void' },
          assetManifest: {},
          source: null,
          commit: null,
          preflight: null,
          ...extra,
        }),
      }),
      env,
    );
  }

  function workerUploadCalls(cf: ReturnType<typeof mockCfApi>, slug: string) {
    return cf.mock.calls.filter(
      ([url, init]) =>
        String(url).includes(`/scripts/user-${slug}-`) &&
        (init as RequestInit | undefined)?.method === 'PUT',
    );
  }

  it('signs one size-bound PUT per module under the deployment input prefix', async () => {
    const project = await createTestProject(env.db, user.id, 'wu-sign');
    const modules = [
      { name: 'index.js', size: 10, sha256: 'a'.repeat(64) },
      { name: 'index.js.map', size: 20, sha256: 'b'.repeat(64) },
      { name: 'lib/add.wasm', size: 0, sha256: 'c'.repeat(64) },
    ];
    const res = await requestUrls(project.id, { modules });
    expect(res.status).toBe(200);
    const { id, urls } = await res.json<{
      id: string;
      urls: Array<{ url: string; headers: Record<string, string> }>;
    }>();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(urls).toHaveLength(3);
    const types = ['application/javascript+module', 'application/source-map', 'application/wasm'];
    for (const [index, { url, headers }] of urls.entries()) {
      const parsed = new URL(url);
      expect(parsed.pathname).toBe(
        `/${env.R2_STATIC_ASSETS_BUCKET}/deployment-inputs/${project.id}/${id}/${index}`,
      );
      expect(headers).toEqual({
        'Content-Type': types[index],
        'Content-Length': String(modules[index].size),
      });
      expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
      expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toContain('content-type');
      expect(parsed.searchParams.get('X-Amz-Expires')).toBe('1800');
    }
  });

  it.each([
    ['no modules field', {}],
    ['an empty list', { modules: [] }],
    [
      'a path outside the bundle',
      { modules: [{ name: '../a.js', size: 1, sha256: 'a'.repeat(64) }] },
    ],
    ['an unsupported extension', { modules: [{ name: 'a.css', size: 1, sha256: 'a'.repeat(64) }] }],
    [
      'a repeated name',
      {
        modules: [
          { name: 'a.js', size: 1, sha256: 'a'.repeat(64) },
          { name: 'a.js', size: 2, sha256: 'b'.repeat(64) },
        ],
      },
    ],
    ['a negative size', { modules: [{ name: 'a.js', size: -1, sha256: 'a'.repeat(64) }] }],
    ['a fractional size', { modules: [{ name: 'a.js', size: 1.5, sha256: 'a'.repeat(64) }] }],
    ['an uppercase digest', { modules: [{ name: 'a.js', size: 1, sha256: 'A'.repeat(64) }] }],
    [
      'more than 5000 modules',
      {
        modules: Array.from({ length: 5001 }, (_, index) => ({
          name: `m${index}.js`,
          size: 1,
          sha256: 'a'.repeat(64),
        })),
      },
    ],
  ])('rejects a module list with %s', async (_case, body) => {
    const project = await createTestProject(env.db, user.id, 'wu-invalid');
    const res = await requestUrls(project.id, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_worker_modules' });
  });

  it('applies the 64 MiB Worker limit to code but not to source maps', async () => {
    const project = await createTestProject(env.db, user.id, 'wu-limit');
    const tooLarge = await requestUrls(project.id, {
      modules: [
        { name: 'index.js', size: 40 * MiB, sha256: 'a'.repeat(64) },
        { name: 'chunk.wasm', size: 24 * MiB + 1, sha256: 'b'.repeat(64) },
        { name: 'index.js.map', size: 1, sha256: 'c'.repeat(64) },
      ],
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({
      error: 'worker_too_large',
      message: 'The Worker is 64.1 MiB without source maps, and Cloudflare allows 64 MiB.',
    });
    const withMaps = await requestUrls(project.id, {
      modules: [
        { name: 'index.js', size: 64 * MiB, sha256: 'a'.repeat(64) },
        { name: 'index.js.map', size: 500 * MiB, sha256: 'b'.repeat(64) },
      ],
    });
    expect(withMaps.status).toBe(200);
  });

  it('streams uploaded modules byte-for-byte to Cloudflare and deletes the upload afterwards', async () => {
    const project = await createTestProject(env.db, user.id, 'wu-deploy');
    const files = {
      'index.js': new TextEncoder().encode(
        "import './lib/util.js'; export default { fetch() { return new Response('ok'); } }",
      ),
      'lib/util.js': new TextEncoder().encode('export const util = 1;'),
      'index.js.map': new TextEncoder().encode('{"version":3,"sources":[],"mappings":""}'),
      'add.wasm': Uint8Array.from({ length: 256 }, (_, index) => index),
    };
    const { id, modules } = await upload(project.id, files);
    const cf = mockCfApi();
    const res = await finalize(project.id, { workerInput: { id, modules } });
    expect(res.status).toBe(200);
    const events = await readAllEvents(res);
    expect(events.find((e) => isEvent(e, 'done'))).toMatchObject({ workers: 4 });

    const calls = workerUploadCalls(cf, project.slug);
    expect(calls).toHaveLength(1);
    const form = (calls[0][1] as RequestInit).body as FormData;
    const metadata = JSON.parse(await (form.get('metadata') as Blob).text()) as {
      main_module: string;
    };
    expect(metadata.main_module).toBe('index.js');
    const types: Record<string, string> = {
      'index.js': 'application/javascript+module',
      'lib/util.js': 'application/javascript+module',
      'index.js.map': 'application/source-map',
      'add.wasm': 'application/wasm',
    };
    for (const [name, bytes] of Object.entries(files)) {
      const file = form.get(name) as File;
      expect(file.type).toBe(types[name]);
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    }
    const [deployment] = await env.db
      .select({ status: deployments.status })
      .from(deployments)
      .where(eq(deployments.project_id, project.id));
    expect(deployment?.status).toBe('live');
    const left = await env.STATIC_ASSETS_R2.list({
      prefix: `deployment-inputs/${project.id}/${id}/`,
    });
    expect(left.objects).toEqual([]);
  });

  it('rejects an upload that is missing, resized, stale, oversized, from another project, or sent twice', async () => {
    const project = await createTestProject(env.db, user.id, 'wu-reject');
    const other = await createTestProject(env.db, user.id, 'wu-other');
    const code = new TextEncoder().encode('export default {};');
    const { id, modules } = await upload(project.id, { 'index.js': code });
    const foreign = await upload(other.id, { 'index.js': code });
    const cf = mockCfApi();
    const reject = async (extra: Record<string, unknown>, status: number, message: string) => {
      const res = await finalize(project.id, extra);
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ message: expect.stringContaining(message) });
    };

    await reject(
      {
        workerInput: {
          id,
          modules: [...modules, { name: 'more.js', size: 3, sha256: 'a'.repeat(64) }],
        },
      },
      400,
      '"more.js" was not uploaded',
    );
    await reject(
      { workerInput: { id, modules: [{ ...modules[0], size: code.byteLength + 1 }] } },
      400,
      `has ${code.byteLength} bytes in storage instead of ${code.byteLength + 1}`,
    );
    // Keys derive from the authenticated project, so another project's id
    // names nothing here, and its upload stays untouched.
    await reject({ workerInput: foreign }, 400, '"index.js" was not uploaded');
    expect(
      await env.STATIC_ASSETS_R2.head(`deployment-inputs/${other.id}/${foreign.id}/0`),
    ).not.toBeNull();
    await reject(
      { workerInput: { id, modules }, workerFiles: { 'index.js': btoa('export default {};') } },
      400,
      'not both',
    );
    await reject(
      { workerInput: { id: 'not-an-id', modules } },
      400,
      'workerInput.id must be the id returned',
    );
    await reject(
      {
        workerInput: {
          id,
          modules: [{ ...modules[0], size: 64 * MiB + 1 }],
        },
      },
      413,
      'Cloudflare allows 64 MiB',
    );
    (
      env.STATIC_ASSETS_R2 as unknown as { setUploadedAt(key: string, uploaded: Date): void }
    ).setUploadedAt(
      `deployment-inputs/${project.id}/${id}/0`,
      new Date(Date.now() - 13 * 60 * 60 * 1000),
    );
    await reject({ workerInput: { id, modules } }, 400, 'more than 12 hours ago');
    expect(workerUploadCalls(cf, project.slug)).toEqual([]);
    expect(await env.db.select().from(deployments)).toEqual([]);
  });

  it('fails the deploy without a complete Cloudflare upload when a stored module changes', async () => {
    const project = await createTestProject(env.db, user.id, 'wu-corrupt');
    const code = new TextEncoder().encode('export default {};');
    const { id, modules } = await upload(project.id, { 'index.js': code });
    const uploaded = vi.fn(async () => cfSuccess({}));
    const cf = mockCfApi({ uploadWorker: uploaded });
    // Same size, so the finalize listing accepts it; only the digest differs.
    await env.STATIC_ASSETS_R2.put(
      `deployment-inputs/${project.id}/${id}/0`,
      new TextEncoder().encode('export default [];'),
    );
    const res = await finalize(project.id, { workerInput: { id, modules } });
    const events = await readAllEvents(res);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'error',
        message: 'Durable deployment input digest mismatch',
        step: 'worker_upload',
      }),
    );
    expect(uploaded).not.toHaveBeenCalled();
    // Changed bytes fail every attempt, so the upload is not retried.
    expect(workerUploadCalls(cf, project.slug)).toHaveLength(1);
    const [deployment] = await env.db
      .select({ status: deployments.status })
      .from(deployments)
      .where(eq(deployments.project_id, project.id));
    expect(deployment?.status).toBe('failed');
    // A failed deploy is terminal too, so its upload is gone.
    const left = await env.STATIC_ASSETS_R2.list({
      prefix: `deployment-inputs/${project.id}/${id}/`,
    });
    expect(left.objects).toEqual([]);
  });

  it('retries the upload when reading a stored module fails once', async () => {
    const project = await createTestProject(env.db, user.id, 'wu-read-retry');
    const code = new TextEncoder().encode('export default {};');
    const { id, modules } = await upload(project.id, { 'index.js': code });
    const cf = mockCfApi();
    const key = `deployment-inputs/${project.id}/${id}/0`;
    const originalGet = env.STATIC_ASSETS_R2.get.bind(env.STATIC_ASSETS_R2);
    let failed = false;
    vi.spyOn(env.STATIC_ASSETS_R2, 'get').mockImplementation(async (getKey, options) => {
      if (getKey === key && !failed) {
        failed = true;
        throw new Error('R2 unavailable');
      }
      return originalGet(getKey, options);
    });
    // Skip the retry backoff.
    mockSetTimeout();

    const events = await readAllEvents(
      await finalize(project.id, { workerInput: { id, modules } }),
    );

    expect(events.find((e) => isEvent(e, 'done'))).toBeDefined();
    expect(workerUploadCalls(cf, project.slug)).toHaveLength(2);
  });

  it('reopens every module when Cloudflare asks for the upload again', async () => {
    mockSetTimeout();
    const project = await createTestProject(env.db, user.id, 'wu-retry');
    const files = {
      'index.js': new TextEncoder().encode('export default {};'),
      'index.js.map': new TextEncoder().encode('{"version":3}'),
    };
    const { id, modules } = await upload(project.id, files);
    const received: Array<Record<string, string>> = [];
    mockCfApi({
      uploadWorker: async (_url, init) => {
        const form = init!.body as FormData;
        received.push({
          'index.js': await (form.get('index.js') as Blob).text(),
          'index.js.map': await (form.get('index.js.map') as Blob).text(),
        });
        return received.length === 1
          ? new Response('Assets have already been uploaded', { status: 200 })
          : cfSuccess({});
      },
    });
    const events = await readAllEvents(
      await finalize(project.id, { workerInput: { id, modules } }),
    );
    expect(events.find((e) => isEvent(e, 'done'))).toBeDefined();
    const expected = {
      'index.js': 'export default {};',
      'index.js.map': '{"version":3}',
    };
    expect(received).toEqual([expected, expected]);
  });

  it('points an oversized inline Worker body at a CLI upgrade', async () => {
    const project = await createTestProject(env.db, user.id, 'wu-inline-cap');
    const chunk = new Uint8Array(MiB).fill(0x61);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > 64) {
          controller.close();
          return;
        }
        sent++;
        controller.enqueue(chunk);
      },
    });
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit),
      env,
    );
    expect(res.status).toBe(413);
    const { error, message } = await res.json<{ error: string; message: string }>();
    expect(error).toBe('request_body_too_large');
    expect(message).toContain('source maps');
    expect(message).toContain('Upgrade the void CLI');
    expect(message).not.toContain('asset bytes');
  });
});
