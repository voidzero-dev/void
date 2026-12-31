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
  countedSandboxSnapshotBytes,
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
  withTestTransaction,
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
/** Snapshots that running sandboxes started from. */
const inUse = new Set<string>();
beforeEach(async () => {
  await clearTables(env.db);
  inUse.clear();
  env.SANDBOX_CONCURRENCY_COUNTER = {
    idFromName: (name: string) => name,
    get: () => ({ snapshotsInUse: async () => [...inUse] }),
  } as unknown as TestEnv['SANDBOX_CONCURRENCY_COUNTER'];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const IMAGE = 'registry.cloudflare.com/account/app@sha256:' + 'a'.repeat(64);
const MB = 1_000_000;
const GB = 1000 * MB;

async function owner(slug = 'snap') {
  const user = await createTestUser(env.db, `${slug}-user`);
  const project = await createTestProject(env.db, user.id, slug);
  return { projectId: project.id, deploymentId: 'dep_1', userId: user.id, jwt: user.jwt };
}

/** Lets the deletes that wait for their next try go at once, as an hour later. */
const later = () => env.db.update(sandboxSnapshots).set({ delete_after: null });

/** Records `count` snapshots that the app deleted, taken `minutes` ago. */
const deleting = (
  { projectId, deploymentId, userId }: Awaited<ReturnType<typeof owner>>,
  name: string,
  count: number,
  minutes: number,
) =>
  env.db.insert(sandboxSnapshots).values(
    Array.from({ length: count }, (_, index) => ({
      id: `${name}-${index}`,
      snapshot_id: `${name}-${index}`,
      project_id: projectId,
      deployment_id: deploymentId,
      user_id: userId,
      image: IMAGE,
      size: 1,
      state: 'deleting' as const,
      created_at: sql`now() - ${minutes} * interval '1 minute'`,
      expires_at: sql`now() + interval '30 days'`,
    })),
  );
const hourLater = () =>
  env.db.update(sandboxSnapshots).set({
    created_at: sql`${sandboxSnapshots.created_at} - interval '1 hour'`,
    delete_after: sql`${sandboxSnapshots.delete_after} - interval '1 hour'`,
  });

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

async function take(
  identity: Awaited<ReturnType<typeof owner>>,
  id: string,
  size = GB,
  { replaces, max = 20 * GB, ...origin }: TakeOptions = {},
) {
  const reserved = await reserveSandboxSnapshot(env.db, identity, IMAGE, 0, replaces, origin);
  if (!reserved.ok) {
    throw new Error('reserve denied');
  }
  const { reservation } = reserved;
  return commitSandboxSnapshot(env.db, env, identity, reservation, { id, size }, max, replaces);
}
type TakeOptions = {
  parent?: string | null;
  diskMb?: number;
  replaces?: string;
  max?: number;
};
/** Each recorded snapshot's state. */
const states = async (): Promise<Record<string, string>> =>
  Object.fromEntries(
    (await env.db.select().from(sandboxSnapshots)).map((row) => [
      row.snapshot_id ?? 'reserved',
      row.state,
    ]),
  );
/** A sandbox's saves, each built on the one before. Returns their ids, oldest first. */
async function saveChain(
  identity: Awaited<ReturnType<typeof owner>>,
  name: string,
  count: number,
  size = GB,
  diskMb = 4000,
) {
  const ids: Array<string> = [];
  for (let index = 1; index <= count; index++) {
    const parent = ids.at(-1);
    const id = `${name}-${index}`;
    expect(
      await take(identity, id, size, { parent: parent ?? null, diskMb, replaces: parent }),
    ).toEqual({ ok: true });
    if (parent) {
      await deleteSandboxSnapshot(env.db, env, identity, parent);
    }
    ids.push(id);
  }
  return ids;
}

describe('Sandbox snapshot store', () => {
  it('counts pending and ready snapshots against the plan', async () => {
    const identity = await owner();
    await take(identity, 'snap-1');
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 2)).toMatchObject({ ok: true });
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 2)).toMatchObject({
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
    expect(await take(identity, 'snap-2', 6 * GB)).toMatchObject({
      ok: false,
      reason: 'snapshots',
    });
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
    expect(await commit('snap-2', 10 * GB)).toMatchObject([
      { ok: false, reason: 'snapshots' },
      { ok: false, reason: 'snapshots' },
    ]);
    snapshotApi(() => 409);
    expect(await commit('snap-3', 10 * GB)).toMatchObject([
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
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 1)).toMatchObject({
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
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 2)).toMatchObject({ ok: true });
  });

  it('counts an idle snapshot again when the one that replaced it is discarded', async () => {
    const identity = await owner();
    snapshotApi();
    await take(identity, 'idle-1', 15 * GB);
    await take(identity, 'other', GB);
    const reserve = async () => (await reserveSandboxSnapshot(env.db, identity, IMAGE, 2)).ok;
    expect(await take(identity, 'idle-2', 15 * GB, { replaces: 'idle-1' })).toEqual({ ok: true });
    // The controller never got the answer. It restores the first one, and both
    // still count as one until it has discarded the second.
    expect(await authorizeSandboxSnapshot(env.db, identity, 'idle-1')).toMatchObject({ ok: true });
    expect(await take(identity, 'fits', 4 * GB)).toEqual({ ok: true });
    await deleteSandboxSnapshot(env.db, env, identity, 'fits');
    expect(await reserve()).toBe(false);
    // Its next save replaces the first one too. The second was given up, so it doesn't count.
    expect(await take(identity, 'idle-2b', 15 * GB, { replaces: 'idle-1' })).toEqual({ ok: true });
    await deleteSandboxSnapshot(env.db, env, identity, 'idle-2b');
    await deleteSandboxSnapshot(env.db, env, identity, 'idle-2');
    expect(await reserve()).toBe(false);
    expect(await take(identity, 'too-large', 5 * GB)).toMatchObject({ ok: false });
    // The sandbox's next save replaces it like any other.
    expect(await take(identity, 'idle-3', 15 * GB, { replaces: 'idle-1' })).toEqual({ ok: true });
    await deleteSandboxSnapshot(env.db, env, identity, 'idle-1');
    expect(await reserve()).toBe(false);
    await deleteSandboxSnapshot(env.db, env, identity, 'idle-3');
    expect(await reserve()).toBe(true);
  });

  it('counts the larger of two copies until the controller deletes one', async () => {
    const identity = await owner();
    snapshotApi();
    const other = () => take(identity, crypto.randomUUID(), 18 * GB);
    await take(identity, 'idle-1', 15 * GB);
    // Taken on another image. Both answers to its commit are lost, so the controller keeps the first.
    expect(await take(identity, 'idle-2', GB, { replaces: 'idle-1' })).toEqual({ ok: true });
    expect(await other()).toMatchObject({ ok: false, reason: 'snapshots' });
    await deleteSandboxSnapshot(env.db, env, identity, 'idle-2');
    expect(await other()).toMatchObject({ ok: false, reason: 'snapshots' });
    // This time the controller gets the answer, and keeps the new one.
    expect(await take(identity, 'idle-3', GB, { replaces: 'idle-1' })).toEqual({ ok: true });
    await deleteSandboxSnapshot(env.db, env, identity, 'idle-1');
    expect(await other()).toEqual({ ok: true });
  });

  it("counts a sandbox's saves as one while the delete of an earlier one keeps failing", async () => {
    const identity = await owner();
    snapshotApi();
    const reserve = (replaces?: string) =>
      reserveSandboxSnapshot(env.db, identity, IMAGE, 2, replaces);
    // The delete of the first one never arrives.
    await take(identity, 'idle-1', 9 * GB);
    await take(identity, 'idle-2', 9 * GB, { replaces: 'idle-1' });
    expect(await take(identity, 'idle-3', 9 * GB, { replaces: 'idle-2' })).toEqual({ ok: true });
    await deleteSandboxSnapshot(env.db, env, identity, 'idle-2');
    expect(await take(identity, 'other', 9 * GB)).toEqual({ ok: true });
    expect(await reserve()).toMatchObject({ ok: false });
    expect(await reserve('idle-3')).toMatchObject({ ok: true });
    expect(await take(identity, 'idle-4', 9 * GB, { replaces: 'idle-3' })).toEqual({ ok: true });
    // Also once the first one is gone.
    await deleteSandboxSnapshot(env.db, env, identity, 'idle-1');
    expect(await reserve('idle-4')).toMatchObject({ ok: true });
    expect(await reserve()).toMatchObject({ ok: false });
  });

  it('refuses a commit when its reservation was marked for deletion meanwhile', async () => {
    const identity = await owner();
    const reserved = await reserveSandboxSnapshot(env.db, identity, IMAGE, 0);
    // The project's cleanup runs after the commit has read the reservation, before it updates it.
    const db = withTestTransaction(env.db, (run) =>
      env.db.transaction((tx) => {
        const update = tx.update.bind(tx);
        tx.update = (table) => {
          const builder = update(table);
          const set = builder.set.bind(builder);
          builder.set = (values) => {
            const query = set(values);
            const execute = query.execute.bind(query);
            query.execute = async (...args) => {
              await tx.execute(sql`UPDATE sandbox_snapshots SET state = 'deleting'`);
              return execute(...args);
            };
            return query;
          };
          return builder;
        };
        return run(tx);
      }),
    );
    expect(
      await commitSandboxSnapshot(
        db,
        env,
        identity,
        reserved.ok ? reserved.reservation : '',
        { id: 'late', size: 1 },
        0,
      ),
    ).toEqual({ ok: false, reason: 'unavailable' });
    expect(await states()).toEqual({ reserved: 'deleting' });
  });

  it('lets sandboxes at the limit save at the same time', async () => {
    const identity = await owner();
    snapshotApi();
    await take(identity, 'first-1');
    await take(identity, 'second-1');
    const reserve = (replaces?: string) =>
      reserveSandboxSnapshot(env.db, identity, IMAGE, 2, replaces);
    const saving = await reserve('first-1');
    expect(saving).toMatchObject({ ok: true });
    expect(await reserve('second-1')).toMatchObject({ ok: true });
    // The answer to that one was lost, so the sandbox asks again at its next save.
    expect(await reserve('second-1')).toMatchObject({ ok: true });
    expect(await reserve()).toMatchObject({ ok: false });
    // A failed save leaves the last copy, which counts.
    if (saving.ok) {
      await commitSandboxSnapshot(env.db, env, identity, saving.reservation, null, 0);
    }
    expect(await reserve()).toMatchObject({ ok: false });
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
    // It waits for the next hour, so it can't take the place of others in this one.
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['snap-1']);
    await later();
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

describe('Sandbox snapshots built on others', () => {
  it('counts what a copy is built on, once, and never more than its disk', async () => {
    const identity = await owner();
    snapshotApi();
    // 141 bytes on top of 3 GB still are 3 GB of files.
    await take(identity, 'base', 3 * GB, { parent: null, diskMb: 8000 });
    expect(await take(identity, 'small', 141, { parent: 'base', max: 3 * GB + 141 })).toEqual({
      ok: true,
    });
    // Two more sandboxes from the same one share it.
    expect(await take(identity, 'other', GB, { parent: 'base', max: 4 * GB + 141 })).toEqual({
      ok: true,
    });
    expect(await take(identity, 'full', GB, { parent: 'base', max: 5 * GB })).toEqual({
      ok: false,
      reason: 'snapshots',
      message:
        "This project would use 5.01 GB of the 5 GB its plan allows for Sandbox snapshots with this one. To free space, delete snapshots with deleteSandboxSnapshot(), or destroy() Sandboxes whose saved files you don't need.",
    });
    // What copies are built on counts after its own delete, too.
    await deleteSandboxSnapshot(env.db, env, identity, 'base');
    expect(await take(identity, 'full-2', GB, { parent: 'base', max: 5 * GB })).toMatchObject({
      ok: false,
    });
  });

  it('counts a deleted template once while two idle replacements await discard', async () => {
    const identity = await owner();
    snapshotApi();
    await take(identity, 'template', 10 * GB);
    for (const name of ['a', 'b']) {
      expect(await take(identity, name, GB, { parent: 'template' })).toEqual({ ok: true });
      expect(await take(identity, name + '-new', GB, { parent: null, replaces: name })).toEqual({
        ok: true,
      });
    }
    await deleteSandboxSnapshot(env.db, env, identity, 'template');
    // Both original copies can still be kept. Together they hold 12 GB of the 20 GB limit.
    expect(await take(identity, 'fits', 8 * GB)).toEqual({ ok: true });
    expect(await take(identity, 'over', 1)).toMatchObject({ ok: false, reason: 'snapshots' });
  });

  it("doesn't fill the limit by saving the same sandbox again and again", async () => {
    const identity = await owner();
    snapshotApi();
    // 30 saves that each rewrite 1 GB, on a 4 GB disk: they count as 4 GB, not as 30.
    await saveChain(identity, 'daily', 30);
    expect(await take(identity, 'rest', 16 * GB, { parent: null })).toEqual({ ok: true });
    expect(await take(identity, 'more', 1, { parent: null })).toMatchObject({ ok: false });
  });

  it('answers a repeated commit without numbers, since the limit can have changed', async () => {
    const identity = await owner();
    snapshotApi();
    const reserved = await reserveSandboxSnapshot(env.db, identity, IMAGE, 0);
    if (!reserved.ok) {
      throw new Error('reserve denied');
    }
    const commit = (max: number) =>
      commitSandboxSnapshot(
        env.db,
        env,
        identity,
        reserved.reservation,
        { id: 'big', size: 2 * GB },
        max,
      );
    expect(await commit(GB)).toMatchObject({ ok: false, reason: 'snapshots' });
    // The answer was lost, and an administrator removed the limit meanwhile.
    expect(await commit(0)).toMatchObject({
      ok: false,
      reason: 'snapshots',
      message: expect.stringContaining("didn't have enough storage left in its plan"),
    });
  });

  it('says what a project would use with a copy that replaces another', async () => {
    const identity = await owner();
    snapshotApi();
    await take(identity, 'idle-1', 19 * GB, { parent: null, diskMb: 40_000 });
    expect(
      await take(identity, 'idle-2', 2 * GB, {
        parent: 'idle-1',
        diskMb: 40_000,
        replaces: 'idle-1',
      }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining('would use 21 GB of the 20 GB its plan allows'),
    });
  });

  it('caps the files at each disk a chain was taken on', () => {
    type Layer = Parameters<typeof countedSandboxSnapshotBytes>[0][number];
    const layer = (
      id: string,
      size: number,
      disk_mb: number | null,
      parent_snapshot_id: string | null = null,
      row: Partial<Layer> = {},
    ): Layer => ({
      id,
      snapshot_id: id,
      size: size * GB,
      disk_mb,
      parent_snapshot_id,
      state: 'ready',
      replaces_snapshot_id: null,
      ...row,
    });
    const count = (...rows: Array<Layer>) => countedSandboxSnapshotBytes(rows) / GB;
    const gone = { state: 'deleting' } as const;

    // 20 stops that each rewrote 0.5 GB on a 2 GB disk, then a move to a 20 GB one.
    const history = Array.from({ length: 20 }, (_, index) =>
      layer(
        `small-${index}`,
        0.5,
        2000,
        index ? `small-${index - 1}` : null,
        index < 19 ? gone : {},
      ),
    );
    const last = history[19];
    const moved = layer('large', 0.1, 20_000, 'small-19');
    expect(count(...history)).toBe(2);
    expect(count(...history, { ...moved, replaces_snapshot_id: 'small-19' })).toBeCloseTo(2.1);
    // A smaller one that isn't built on it. Until the sandbox deletes one, the larger one counts.
    const smaller = { ...layer('new', 0.1, 2000), replaces_snapshot_id: 'small-19' };
    expect(count(...history, smaller)).toBe(2);
    expect(count(...history.slice(0, 19), { ...last, ...gone }, smaller)).toBe(0.1);
    // Two sandboxes from the same template save at the same time. They share it either way.
    const pair = (name: string) => [
      layer(`${name}-1`, 1, 20_000, 'shared'),
      layer(`${name}-2`, 2, 20_000, 'shared', { replaces_snapshot_id: `${name}-1` }),
    ];
    const shared = layer('shared', 8, 20_000, null, gone);
    expect(count(shared, ...pair('one'), ...pair('two'))).toBe(12);
    // If the independent replacements are larger, neither needs the template.
    const independent = (name: string) => [
      layer(name, 1, 20_000, 'shared'),
      layer(name + '-new', 10, 20_000, null, { replaces_snapshot_id: name }),
    ];
    expect(count(shared, ...independent('one'), ...independent('two'))).toBe(20);
    // Two copies of it. Deleting the older one doesn't raise what counts.
    expect(count(...history, moved)).toBeCloseTo(2.1);
    expect(count(...history.slice(0, 19), { ...last, ...gone }, moved)).toBeCloseTo(2.1);

    // Moved to a smaller disk, the copy holds less than what it's built on.
    const base = layer('base', 6, 8000);
    const shrunk = layer('shrunk', 1, 4000, 'base');
    expect(count(base, shrunk)).toBe(7);
    expect(count({ ...base, ...gone }, shrunk)).toBe(4);
    // Another copy still counts all of it, and each what it wrote itself.
    const other = layer('other', 1, 8000, 'base');
    expect(count({ ...base, ...gone }, shrunk, other)).toBe(8);
    expect(count({ ...base, ...gone }, other)).toBe(7);
    expect(count({ ...base, ...gone }, shrunk, other, layer('third', 1, 8000, 'base'))).toBe(9);

    // Two copies share a part of what counts for a third.
    const middle = layer('middle', 2, 14_000, 'base');
    const tree = [layer('tight', 4, 4000, 'middle'), layer('wide', 1, 16_000, 'middle')];
    expect(count(base, middle, ...tree)).toBe(13);
    expect(count(base, { ...middle, ...gone }, ...tree)).toBe(13);

    // Copies that replaced a whole template share nothing with it.
    const full = Array.from({ length: 9 }, (_, index) =>
      layer(`full-${index}`, 20, 20_000, 'template'),
    );
    expect(count(layer('template', 20, 20_000), ...full)).toBe(200);
    // The example in the comment.
    const example = [layer('a', 6, 10_000, 'template'), layer('b', 6, 10_000, 'template')];
    expect(count(layer('template', 8, 10_000, null, gone), ...example)).toBe(16);
    expect(count(layer('template', 8, 10_000), ...example)).toBe(20);

    // Without a stored disk there's no cap. A parent that isn't known adds nothing.
    expect(count(layer('a', 9, null), layer('b', 1, null, 'a'))).toBe(10);
    expect(count(layer('b', 1, 4000, 'missing'))).toBe(1);
    expect(count(layer('a', 1, 4000, 'b'), layer('b', 1, 4000, 'a'))).toBe(2);
    expect(count()).toBe(0);
  });

  it('counts close to the files that random copies really hold', () => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (let round = 0; round < 3000; round++) {
      // Disks of one-MB blocks, each with the number of the write it's from.
      const disks: Array<Map<number, number>> = [];
      const rows: Array<Parameters<typeof countedSandboxSnapshotBytes>[0][number]> = [];
      // The most each copy can hold, from what the platform knows.
      const files: Array<number> = [];
      let write = 0;
      for (let index = 0; index < 2 + random(8); index++) {
        const parent = index && random(4) ? random(index) : null;
        const before = parent === null ? new Map<number, number>() : disks[parent];
        const disk =
          [5, 10, 20, 40].find((size) => size > Math.max(-1, ...before.keys()) && random(3) > 0) ??
          40;
        const after = new Map(before);
        for (let left = random(disk + 1); left > 0; left--) {
          after.set(random(disk), ++write);
        }
        const size = [...after].filter(([block, by]) => before.get(block) !== by).length;
        disks.push(after);
        files.push(Math.min(disk, (parent === null ? 0 : files[parent]) + size));
        rows.push({
          id: String(index),
          snapshot_id: String(index),
          parent_snapshot_id: parent === null ? null : String(parent),
          size: size * MB,
          disk_mb: disk,
          replaces_snapshot_id: null,
          state: random(3) ? 'ready' : 'deleting',
        });
      }
      const live = <Item>(items: Array<Item>) =>
        items.filter((_, index) => rows[index].state === 'ready');
      const real = new Set(live(disks).flatMap((disk) => [...disk.values()])).size;
      const counted = countedSandboxSnapshotBytes(rows) / MB;
      expect(counted).toBeGreaterThanOrEqual(0.7 * real);
      expect(counted).toBeLessThanOrEqual(live(files).reduce((sum, size) => sum + size, 0));
      // Deleting any copy never raises it.
      for (const deleted of rows) {
        const without = rows.map((row) =>
          row === deleted ? { ...row, state: 'deleting' as const } : row,
        );
        expect(countedSandboxSnapshotBytes(without) / MB).toBeLessThanOrEqual(counted);
      }
      // Copies that replace each other count for enough, whichever one of each sandbox stays.
      const saves = rows.map((row) => ({ ...row, replaces_snapshot_id: `slot-${random(3)}` }));
      const either = countedSandboxSnapshotBytes(saves);
      for (let outcome = 0; outcome < 4; outcome++) {
        const kept = new Map<string, string>();
        for (const { id, replaces_snapshot_id: slot } of saves) {
          if (!kept.has(slot) || random(2)) {
            kept.set(slot, id);
          }
        }
        const left = saves.map((row) =>
          kept.get(row.replaces_snapshot_id) === row.id
            ? row
            : { ...row, state: 'deleting' as const },
        );
        expect(countedSandboxSnapshotBytes(left)).toBeLessThanOrEqual(either);
      }
    }
  });

  it('counts a copy from before disk sizes were stored by its chain alone', async () => {
    const identity = await owner();
    snapshotApi();
    await take(identity, 'old', 15 * GB);
    expect(await take(identity, 'new', 6 * GB)).toMatchObject({ ok: false });
  });

  it('renews everything a restored copy is built on, and keeps it past its own expiry', async () => {
    const identity = await owner();
    const deleted = snapshotApi();
    await saveChain(identity, 'kept', 3);
    await take(identity, 'template', GB, { parent: null });
    await take(identity, 'from-template', GB, { parent: 'template' });
    const expire = async (...ids: Array<string>) => {
      for (const id of ids) {
        await env.db
          .update(sandboxSnapshots)
          .set({ expires_at: sql`now() - interval '1 minute'` })
          .where(eq(sandboxSnapshots.snapshot_id, id));
      }
    };
    await expire('kept-1', 'kept-2', 'template');
    await sweepSandboxSnapshots(env.db, env);
    // An expired template doesn't restore by itself anymore, but its row stays for the copy.
    expect(await states()).toEqual({
      'kept-1': 'deleting',
      'kept-2': 'deleting',
      'kept-3': 'ready',
      template: 'deleting',
      'from-template': 'ready',
    });
    await authorizeSandboxSnapshot(env.db, identity, 'kept-3');
    const rows = await env.db
      .select({
        id: sandboxSnapshots.snapshot_id,
        renewed: sql<boolean>`${sandboxSnapshots.expires_at} > now() + interval '29 days'`,
      })
      .from(sandboxSnapshots)
      .orderBy(sandboxSnapshots.snapshot_id);
    expect(rows).toEqual([
      { id: 'from-template', renewed: true },
      { id: 'kept-1', renewed: true },
      { id: 'kept-2', renewed: true },
      { id: 'kept-3', renewed: true },
      { id: 'template', renewed: false },
    ]);
    // Once the last copy is gone, the expired row goes too.
    await expire('from-template');
    await sweepSandboxSnapshots(env.db, env);
    expect(Object.keys(await states()).sort()).toEqual(['kept-1', 'kept-2', 'kept-3']);
    expect(deleted).toEqual([]);
  });

  it("doesn't make an expired snapshot restorable again by restoring one built on it", async () => {
    const identity = await owner();
    const deleted = snapshotApi();
    await take(identity, 'expired', GB, { parent: null });
    await take(identity, 'template', GB, { parent: 'expired' });
    await take(identity, 'copy', GB, { parent: 'template' });
    await env.db
      .update(sandboxSnapshots)
      .set({ expires_at: sql`now() - interval '1 minute'` })
      .where(eq(sandboxSnapshots.snapshot_id, 'expired'));
    const restorable = async (id: string) =>
      (await authorizeSandboxSnapshot(env.db, identity, id)).ok;
    // The hourly sweep hasn't seen it yet.
    expect(await restorable('expired')).toBe(false);
    expect(await restorable('copy')).toBe(true);
    expect(await restorable('expired')).toBe(false);
    expect(await restorable('template')).toBe(true);
    expect(await reserveSandboxSnapshot(env.db, identity, IMAGE, 3)).toMatchObject({ ok: true });
    // It stays at Cloudflare for the ones built on it, and is deleted after them.
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual([]);
    await later();
    await deleteSandboxSnapshot(env.db, env, identity, 'template');
    await deleteSandboxSnapshot(env.db, env, identity, 'copy');
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['copy', 'template', 'expired']);
  });

  it('deletes a chain from its newest copy, and frees each one it was built on', async () => {
    const identity = await owner();
    const alive = new Map<string, string | undefined>();
    // Like Cloudflare, refuses to delete one that another is built on.
    const deleted = snapshotApi((id) => {
      if ([...alive.values()].includes(id)) {
        return 409;
      }
      alive.delete(id);
      return 200;
    });
    const ids = await saveChain(identity, 'long', 30, 1);
    ids.forEach((id, index) => alive.set(id, ids[index - 1]));
    const newestFirst = [...ids].reverse();
    // Nothing was asked of Cloudflare for the ones that others are built on.
    expect(deleted).toEqual([]);
    await deleteSandboxSnapshot(env.db, env, identity, 'long-30');
    expect(deleted).toEqual(['long-30']);
    await sweepSandboxSnapshots(env.db, env, 20);
    expect(deleted).toEqual(newestFirst.slice(0, 21));
    await sweepSandboxSnapshots(env.db, env, 20);
    expect(deleted).toEqual(newestFirst);
    expect(await states()).toEqual({});
  });

  it("doesn't let copies that can't be deleted yet block the others", async () => {
    const identity = await owner();
    // 45 that Cloudflare refuses, for a copy the platform doesn't know, older than the others.
    const deleted = snapshotApi((id) => (id.startsWith('stuck') ? 409 : 200));
    await deleting(identity, 'stuck', 45, 60);
    await deleting(identity, 'free', 3, 0);
    await sweepSandboxSnapshots(env.db, env, 20);
    expect(deleted).toHaveLength(20);
    await hourLater();
    await sweepSandboxSnapshots(env.db, env, 20);
    expect(deleted).toHaveLength(40);
    // By now the first ones are due again, but behind these.
    await hourLater();
    await sweepSandboxSnapshots(env.db, env, 20);
    expect(deleted.filter((id) => id.startsWith('free'))).toHaveLength(3);
    expect(Object.keys(await states())).toHaveLength(45);
  });

  it("doesn't let new deletes keep the oldest from their turn", async () => {
    const identity = await owner();
    const deleted = snapshotApi();
    await deleting(identity, 'oldest', 20, 60);
    // One that Cloudflare refused an hour ago is as old as they are.
    await env.db
      .update(sandboxSnapshots)
      .set({ delete_after: sql`now() - interval '30 minutes'` })
      .where(eq(sandboxSnapshots.snapshot_id, 'oldest-19'));
    await deleting(identity, 'new', 250, 0);
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted.filter((id) => id.startsWith('oldest'))).toHaveLength(20);
    // The default limit of a sweep.
    expect(deleted).toHaveLength(200);
  }, 30_000);

  it.each([
    ['a rate limit', () => 429],
    ['an outage', () => 503],
    [
      'a timeout',
      () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      },
    ],
  ])('leaves the rest for the next hour after %s', async (_, answer: () => number) => {
    const identity = await owner();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await deleting(identity, 'waits', 5, 60);
    const failed = snapshotApi(answer);
    await sweepSandboxSnapshots(env.db, env);
    expect(failed).toHaveLength(1);
    // The one that failed isn't first next time.
    const deleted = snapshotApi((id) => (id === failed[0] ? 503 : 200));
    await hourLater();
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted.slice(0, 4)).not.toContain(failed[0]);
    expect(Object.keys(await states())).toEqual(failed);
  });

  it('stops after two minutes, however many deletes are left', async () => {
    const identity = await owner();
    await deleting(identity, 'slow', 10, 60);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const deleted = snapshotApi(() => {
      vi.advanceTimersByTime(50_000);
      return 200;
    });
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toHaveLength(3);
  });

  it("doesn't wait for a run counter that doesn't answer", async () => {
    const identity = await owner();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const deleted = snapshotApi();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const silentFor = (ms: number) => {
      env.SANDBOX_CONCURRENCY_COUNTER = {
        idFromName: (name: string) => name,
        get: () => ({
          snapshotsInUse: () => {
            queueMicrotask(() => vi.advanceTimersByTime(ms));
            return new Promise(() => {});
          },
        }),
      } as unknown as TestEnv['SANDBOX_CONCURRENCY_COUNTER'];
    };
    await take(identity, 'asked', 1, { parent: null });
    // The app's controller waits five seconds. The snapshot is gone for the app by then.
    silentFor(5000);
    expect(await deleteSandboxSnapshot(env.db, env, identity, 'asked')).toEqual({ ok: true });
    await later();
    silentFor(120_000);
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual([]);
    expect(await states()).toEqual({ asked: 'deleting' });
  });

  it("goes on with other accounts when one run counter doesn't answer", async () => {
    const [silent, other] = [await owner('silent'), await owner('other')];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Five seconds for each would take all of the sweep's two minutes.
    await deleting(silent, 'silent', 24, 60);
    await deleting(other, 'other', 2, 0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    env.SANDBOX_CONCURRENCY_COUNTER = {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        snapshotsInUse: () => {
          if (name !== `account:${silent.userId}`) {
            return Promise.resolve([]);
          }
          queueMicrotask(() => vi.advanceTimersByTime(5000));
          return new Promise(() => {});
        },
      }),
    } as unknown as TestEnv['SANDBOX_CONCURRENCY_COUNTER'];
    const deleted = snapshotApi();
    await sweepSandboxSnapshots(env.db, env);
    expect([...deleted].sort()).toEqual(['other-0', 'other-1']);
    expect(Object.keys(await states())).toHaveLength(24);
  });

  it('asks which snapshots are in use right before each delete', async () => {
    const identity = await owner();
    await deleting(identity, 'one', 1, 60);
    await deleting(identity, 'two', 1, 30);
    // A sandbox that started from the second one comes up during the first delete.
    const deleted = snapshotApi(() => {
      inUse.add('two-0');
      return 200;
    });
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['one-0']);
  });

  it('goes by when a delete was asked for, not by the age of the snapshot', async () => {
    const identity = await owner();
    // Both wait for a snapshot in progress that's built on them.
    const waits: Array<string> = [];
    for (const id of ['young', 'old']) {
      await take(identity, id, 1, { parent: null });
      const reserved = await reserveSandboxSnapshot(env.db, identity, IMAGE, 0, undefined, {
        parent: id,
      });
      waits.push(reserved.ok ? reserved.reservation : '');
    }
    await env.db
      .update(sandboxSnapshots)
      .set({ created_at: sql`now() - interval '10 days'` })
      .where(eq(sandboxSnapshots.snapshot_id, 'old'));
    await deleteSandboxSnapshot(env.db, env, identity, 'young');
    // PGlite can give both requests the same millisecond. Make their order explicit.
    await env.db
      .update(sandboxSnapshots)
      .set({ delete_after: sql`${sandboxSnapshots.delete_after} - interval '1 minute'` })
      .where(eq(sandboxSnapshots.snapshot_id, 'young'));
    await deleteSandboxSnapshot(env.db, env, identity, 'old');
    for (const reservation of waits) {
      await commitSandboxSnapshot(env.db, env, identity, reservation, null, 0);
    }
    const deleted = snapshotApi();
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['young', 'old']);
  });

  it('goes down a whole chain while many others wait', async () => {
    const identity = await owner();
    const ids = await saveChain(identity, 'long', 10, 1);
    await deleting(identity, 'stuck', 30, 60);
    await env.db.update(sandboxSnapshots).set({
      state: 'deleting',
      delete_after: sql`now() - CASE WHEN ${sandboxSnapshots.snapshot_id} LIKE 'long%' THEN interval '2 hours' ELSE interval '10 minutes' END`,
    });
    const deleted = snapshotApi((id) => (id.startsWith('stuck') ? 409 : 200));
    await sweepSandboxSnapshots(env.db, env, 20);
    expect(deleted.slice(0, 10)).toEqual([...ids].reverse());
  });

  it('drops the records of an expired chain in one sweep', async () => {
    const identity = await owner();
    const deleted = snapshotApi();
    await saveChain(identity, 'expired', 5);
    await saveChain(identity, 'live', 3);
    await env.db
      .update(sandboxSnapshots)
      .set({ expires_at: sql`now() - interval '1 minute'` })
      .where(sql`${sandboxSnapshots.snapshot_id} <> 'live-3'`);
    await sweepSandboxSnapshots(env.db, env);
    expect(Object.keys(await states()).sort()).toEqual(['live-1', 'live-2', 'live-3']);
    expect(deleted).toEqual([]);
  });

  it('keeps a snapshot at Cloudflare while a sandbox starts or runs from it', async () => {
    const identity = await owner();
    const deleted = snapshotApi();
    await take(identity, 'template', GB, { parent: null });
    await authorizeSandboxSnapshot(env.db, identity, 'template');
    // The container is still coming up, so the counter doesn't know it yet.
    expect(await deleteSandboxSnapshot(env.db, env, identity, 'template')).toEqual({ ok: true });
    expect((await authorizeSandboxSnapshot(env.db, identity, 'template')).ok).toBe(false);
    inUse.add('template');
    await later();
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual([]);
    // It's saved: the copy keeps the template from then on.
    await take(identity, 'saved', 1, { parent: 'template', diskMb: 4000 });
    inUse.clear();
    await later();
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual([]);
    await deleteSandboxSnapshot(env.db, env, identity, 'saved');
    await sweepSandboxSnapshots(env.db, env);
    expect(deleted).toEqual(['saved', 'template']);
  });

  it('keeps what a snapshot in progress is built on', async () => {
    const identity = await owner();
    const deleted = snapshotApi();
    await take(identity, 'template', GB, { parent: null });
    const origin = { parent: 'template', diskMb: 4000 };
    await reserveSandboxSnapshot(env.db, identity, IMAGE, 0, undefined, origin);
    await deleteSandboxSnapshot(env.db, env, identity, 'template');
    expect(deleted).toEqual([]);
  });
});
