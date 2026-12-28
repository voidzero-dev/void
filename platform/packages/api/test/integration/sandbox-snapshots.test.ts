import { eq, sql } from 'drizzle-orm';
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
import app from '../../src/index.ts';
import {
  authorizeSandboxSnapshot,
  commitSandboxSnapshot,
  deleteSandboxSnapshot,
  reserveSandboxSnapshot,
  sweepSandboxSnapshots,
} from '../../src/sandbox-snapshots.ts';
import { sandboxSnapshots } from '../../src/schema.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  skipOrphanSweepDelay,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

// Snapshots belong to a project: the platform counts and sizes them against the
// plan, restores only the project's own snapshots of the same image, and
// deletes them when asked, when the project is deleted, or when they expire.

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

const IMAGE = 'registry.cloudflare.com/account/app@sha256:' + 'a'.repeat(64);
const GB = 1_000_000_000;

async function owner(slug = 'snap') {
  const user = await createTestUser(env.db, `${slug}-user`);
  const project = await createTestProject(env.db, user.id, slug);
  return { projectId: project.id, deploymentId: 'dep_1', userId: user.id, jwt: user.jwt };
}

/** Answers snapshot deletes with `status`, recording each id. */
function snapshotApi(status: (id: string) => number = () => 200) {
  const deleted: Array<string> = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const match = /\/containers\/snapshots\/([^/]+)$/.exec(url.pathname);
    if (!match || init?.method !== 'DELETE') {
      throw new Error(`Unexpected request ${init?.method} ${url.pathname}`);
    }
    const id = decodeURIComponent(match[1]);
    deleted.push(id);
    const code = status(id);
    return code < 300 ? cfSuccess(null) : cfError('snapshot busy', code, 1000);
  });
  return deleted;
}

async function take(identity: Awaited<ReturnType<typeof owner>>, id: string, size = GB) {
  const reserved = await reserveSandboxSnapshot(env.db, identity, IMAGE, 10);
  if (!reserved.ok) {
    throw new Error('reserve denied');
  }
  return commitSandboxSnapshot(env.db, env, identity, reserved.reservation, { id, size }, 20 * GB);
}

describe('Sandbox snapshot store', () => {
  it('counts pending and ready snapshots against the plan', async () => {
    const identity = await owner();
    await take(identity, 'snap-1');
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 2)).toMatchObject({ ok: true });
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 2)).toEqual({
      ok: false,
      reason: 'snapshots',
    });
    // Zero means no limit.
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 0)).toMatchObject({ ok: true });
  });

  it('never lets concurrent reservations pass the count', async () => {
    const identity = await owner();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => reserveSandboxSnapshot(env.db, identity, IMAGE, 2)),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(2);
  });

  it('deletes a snapshot that would exceed the storage limit', async () => {
    const identity = await owner();
    const deleted = snapshotApi();
    expect(await take(identity, 'snap-1', 15 * GB)).toEqual({ ok: true });
    expect(await take(identity, 'snap-2', 6 * GB)).toEqual({ ok: false, reason: 'snapshots' });
    expect(deleted).toEqual(['snap-2']);
    // Its row stays `deleting` long enough for a retried commit to read the
    // denial. Cloudflare confirmed the delete, so the sweep doesn't repeat it.
    const rows = () =>
      env.db
        .select({ id: sandboxSnapshots.snapshot_id, state: sandboxSnapshots.state })
        .from(sandboxSnapshots)
        .orderBy(sandboxSnapshots.snapshot_id);
    expect(await rows()).toEqual([
      { id: 'snap-1', state: 'ready' },
      { id: 'snap-2', state: 'deleting' },
    ]);
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['snap-2']);
    expect(await rows()).toHaveLength(2);
    await env.db
      .update(sandboxSnapshots)
      .set({ expires_at: sql`now() - interval '1 second'` })
      .where(eq(sandboxSnapshots.snapshot_id, 'snap-2'));
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['snap-2']);
    expect(await rows()).toEqual([{ id: 'snap-1', state: 'ready' }]);
  });

  it('never lets concurrent commits pass the storage limit', async () => {
    const identity = await owner();
    snapshotApi();
    const reservations = await Promise.all(
      [1, 2, 3].map(() => reserveSandboxSnapshot(env.db, identity, IMAGE, 0)),
    );
    const results = await Promise.all(
      reservations.map((reserved, index) =>
        commitSandboxSnapshot(
          env.db,
          env,
          identity,
          reserved.ok ? reserved.reservation : '',
          { id: `snap-${index}`, size: 10 * GB },
          15 * GB,
        ),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it('returns the first outcome when a controller repeats a commit', async () => {
    const identity = await owner();
    snapshotApi();
    const commit = async (id: string, size: number) => {
      const reserved = await reserveSandboxSnapshot(env.db, identity, IMAGE, 0);
      if (!reserved.ok) {
        throw new Error('reserve denied');
      }
      const again = () =>
        commitSandboxSnapshot(env.db, env, identity, reserved.reservation, { id, size }, 15 * GB);
      return [await again(), await again()];
    };
    // A controller whose commit timed out after the platform recorded it.
    expect(await commit('snap-1', 10 * GB)).toEqual([{ ok: true }, { ok: true }]);
    // One over the storage limit stays refused, whether Cloudflare deleted it
    // at once or can't yet. Its row waits for the sweep either way.
    expect(await commit('snap-2', 10 * GB)).toEqual([
      { ok: false, reason: 'snapshots' },
      { ok: false, reason: 'snapshots' },
    ]);
    snapshotApi(() => 409);
    expect(await commit('snap-3', 10 * GB)).toEqual([
      { ok: false, reason: 'snapshots' },
      { ok: false, reason: 'snapshots' },
    ]);
    const rows = await env.db
      .select({ id: sandboxSnapshots.snapshot_id, state: sandboxSnapshots.state })
      .from(sandboxSnapshots)
      .orderBy(sandboxSnapshots.snapshot_id);
    expect(rows).toEqual([
      { id: 'snap-1', state: 'ready' },
      { id: 'snap-2', state: 'deleting' },
      { id: 'snap-3', state: 'deleting' },
    ]);
  });

  it("doesn't count the idle snapshot a new one replaces against either limit", async () => {
    const identity = await owner();
    snapshotApi();
    const first = await reserveSandboxSnapshot(env.db, identity, IMAGE, 1);
    if (!first.ok) {
      throw new Error('reserve denied');
    }
    await commitSandboxSnapshot(
      env.db,
      env,
      identity,
      first.reservation,
      { id: 'idle-1', size: 10 * GB },
      15 * GB,
    );
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 1)).toEqual({
      ok: false,
      reason: 'snapshots',
    });
    const next = await reserveSandboxSnapshot(env.db, identity, IMAGE, 1, 'idle-1');
    if (!next.ok) {
      throw new Error('replacing reserve denied');
    }
    expect(
      await commitSandboxSnapshot(
        env.db,
        env,
        identity,
        next.reservation,
        { id: 'idle-2', size: 10 * GB },
        15 * GB,
        'idle-1',
      ),
    ).toEqual({ ok: true });
    const rows = await env.db
      .select({ id: sandboxSnapshots.snapshot_id, state: sandboxSnapshots.state })
      .from(sandboxSnapshots)
      .orderBy(sandboxSnapshots.snapshot_id);
    // The sandbox can still restore the first one until it has saved the second one's id.
    expect(rows).toEqual([
      { id: 'idle-1', state: 'ready' },
      { id: 'idle-2', state: 'ready' },
    ]);
  });

  it('drops a reservation whose snapshot failed', async () => {
    const identity = await owner();
    const reserved = await reserveSandboxSnapshot(env.db, identity, IMAGE, 1);
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) {
      return;
    }
    await commitSandboxSnapshot(env.db, env, identity, reserved.reservation, null, 0);
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 1)).toMatchObject({ ok: true });
  });

  it('reads a legacy idle copy’s seed image without renewing its expiry', async () => {
    const identity = await owner('snapshot-seed');
    await take(identity, 'seed');
    await env.db.update(sandboxSnapshots).set({ expires_at: sql`now() + interval '1 day'` });
    const expiry = async () => (await env.db.select().from(sandboxSnapshots))[0].expires_at;
    const before = await expiry();
    expect(await authorizeSandboxSnapshot(env.db, identity, 'seed', undefined, 'inspect')).toEqual({
      ok: true,
      image: IMAGE,
    });
    expect(await expiry()).toEqual(before);
  });

  it("restores only the project's own unexpired snapshot, says its image and renews it", async () => {
    const identity = await owner('snap-a');
    const other = await owner('snap-b');
    await take(identity, 'snap-1');
    await env.db
      .update(sandboxSnapshots)
      .set({ expires_at: sql`now() + interval '1 day'` })
      .where(eq(sandboxSnapshots.snapshot_id, 'snap-1'));

    expect(await authorizeSandboxSnapshot(env.db, other, 'snap-1')).toEqual({
      ok: false,
      reason: 'snapshot_unavailable',
    });
    // A controller from 1.21 names its own image, and would start another one the wrong way.
    expect(
      await authorizeSandboxSnapshot(env.db, identity, 'snap-1', 'cloudflare/debian-trixie'),
    ).toEqual({ ok: false, reason: 'snapshot_unavailable' });
    expect((await authorizeSandboxSnapshot(env.db, identity, 'snap-1', IMAGE)).ok).toBe(true);
    expect(await authorizeSandboxSnapshot(env.db, identity, 'snap-1')).toEqual({
      ok: true,
      image: IMAGE,
    });
    const [row] = await env.db
      .select({ days: sql<number>`extract(day from ${sandboxSnapshots.expires_at} - now())::int` })
      .from(sandboxSnapshots);
    expect(row.days).toBeGreaterThanOrEqual(29);

    await env.db.update(sandboxSnapshots).set({ expires_at: sql`now() - interval '1 minute'` });
    expect(await authorizeSandboxSnapshot(env.db, identity, 'snap-1')).toEqual({
      ok: false,
      reason: 'snapshot_unavailable',
    });
  });

  it("deletes only the project's own snapshot and retries one Cloudflare can't delete yet", async () => {
    const identity = await owner('snap-a');
    const other = await owner('snap-b');
    await take(identity, 'snap-1');
    let busy = true;
    const deleted = snapshotApi(() => (busy ? 409 : 202));

    expect(await deleteSandboxSnapshot(env.db, env, other, 'snap-1')).toEqual({
      ok: false,
      reason: 'snapshot_unavailable',
    });
    expect(deleted).toEqual([]);

    expect(await deleteSandboxSnapshot(env.db, env, identity, 'snap-1')).toEqual({ ok: true });
    const [pending] = await env.db.select().from(sandboxSnapshots);
    expect(pending.state).toBe('deleting');
    // A deleting snapshot can't be restored.
    expect((await authorizeSandboxSnapshot(env.db, identity, 'snap-1')).ok).toBe(false);

    busy = false;
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['snap-1', 'snap-1']);
    expect(await env.db.select().from(sandboxSnapshots)).toEqual([]);
  });

  it('accepts a delete Cloudflare fails, without passing its error to the app', async () => {
    const identity = await owner();
    await take(identity, 'snap-1');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    snapshotApi(() => 500);
    expect(await deleteSandboxSnapshot(env.db, env, identity, 'snap-1')).toEqual({ ok: true });
    const [row] = await env.db.select().from(sandboxSnapshots);
    expect(row.state).toBe('deleting');
  });

  it('sweeps stale reservations and expired snapshots', async () => {
    const identity = await owner();
    snapshotApi();
    await take(identity, 'expired');
    await take(identity, 'live');
    await reserveSandboxSnapshot(env.db, identity, IMAGE, 10);
    const stale = await reserveSandboxSnapshot(env.db, identity, IMAGE, 10);
    if (!stale.ok) {
      throw new Error('reserve denied');
    }
    await env.db
      .update(sandboxSnapshots)
      .set({ expires_at: sql`now() - interval '1 minute'` })
      .where(eq(sandboxSnapshots.snapshot_id, 'expired'));
    await env.db
      .update(sandboxSnapshots)
      .set({ created_at: sql`now() - interval '2 hours'` })
      .where(eq(sandboxSnapshots.id, stale.reservation));

    await sweepSandboxSnapshots(env.db, env);
    const rows = await env.db.select().from(sandboxSnapshots);
    expect(new Set(rows.map((row) => row.snapshot_id ?? row.state))).toEqual(
      new Set(['live', 'pending']),
    );
  });

  it("deletes a project's snapshots after the project is deleted", async () => {
    const identity = await owner();
    await take(identity, 'snap-1');
    mockCfApi();
    skipOrphanSweepDelay();
    const response = await app.fetch(
      new Request(`http://localhost/projects/${identity.projectId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${identity.jwt}` },
      }),
      env,
    );
    expect(response.status).toBe(200);
    const [row] = await env.db.select().from(sandboxSnapshots);
    expect(row.state).toBe('deleting');

    vi.unstubAllGlobals();
    const deleted = snapshotApi();
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['snap-1']);
    expect(await env.db.select().from(sandboxSnapshots)).toEqual([]);
  });
});
