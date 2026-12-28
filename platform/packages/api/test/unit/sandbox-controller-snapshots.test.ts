import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { SANDBOX_CONTROLLER_COMPATIBILITY_DATE } from '../../src/constants.ts';
import {
  buildSandboxWorkers,
  convertV4MiniflareOptions,
  Miniflare,
  root,
} from './sandbox-workers.ts';

const temporary = await mkdtemp(join(tmpdir(), 'void-controller-snapshots-'));
let runtime: { dispatchFetch(url: string): Promise<Response>; dispose(): Promise<void> };

const call = async (path: string) =>
  (await runtime.dispatchFetch(`http://localhost${path}`)).json<unknown>();

describe('managed Sandbox snapshots through actual Workers RPC', () => {
  beforeAll(async () => {
    await writeFile(
      join(temporary, 'controller.ts'),
      `
import { WorkerEntrypoint, RpcTarget } from 'cloudflare:workers';
import { SandboxService as Service, SandboxController } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export { default } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
// The platform's snapshot records, shared by every sandbox in this isolate.
const platform = { snapshots: new Map(), authorized: [], expired: new Set(), deleted: [], commits: [], replaced: [], origins: [], started: [], full: false, olderPlatform: false, overLimit: false, dropReply: false, limit: Infinity, taken: 0 };
const image = 'registry.example/app@sha256:1';
const control = {
  reserve: async () => ({ ok: true }),
  started: async ({ snapshot }) => { platform.started.push(snapshot ?? null); return { ok: true }; },
  heartbeat: async () => ({ ok: true }),
  stopped: async () => {},
  reserveSnapshot: async ({ image: snapshotImage, replaces, parent, diskMb }) => {
    platform.origins.push({ parent, diskMb });
    platform.replaced.push(['reserve', replaces ?? null]);
    // Like the platform, the snapshot being replaced doesn't count.
    const counted = [...platform.snapshots.keys()].filter((id) => id !== replaces).length;
    return platform.full || counted >= platform.limit
      ? { ok: false, reason: 'snapshots', ...(!platform.olderPlatform && { message: 'This project has 10 of the 10 Sandbox snapshots its plan allows.' }) }
      : { ok: true, reservation: snapshotImage };
  },
  // Like the platform, a repeated commit returns the first one's outcome.
  commitSnapshot: async ({ reservation, snapshot, replaces }) => {
    platform.replaced.push(['commit', replaces ?? null]);
    platform.commits.push(snapshot?.id ?? null);
    // Over the storage limit, the platform refuses the snapshot and deletes it.
    if (snapshot && !platform.overLimit) {
      platform.snapshots.set(snapshot.id, reservation);
    }
    // As when the reply is lost after the platform recorded the commit.
    if (platform.dropReply) {
      platform.dropReply = false;
      throw new Error('connection lost');
    }
    return platform.overLimit && snapshot ? { ok: false, reason: 'snapshots', message: 'This project uses 20 GB.' } : { ok: true };
  },
  authorizeSnapshot: async (id) => {
    platform.authorized.push(id);
    const image = platform.snapshots.get(id);
    return image && !platform.expired.has(id) ? { ok: true, image } : { ok: false, reason: 'snapshot_unavailable' };
  },
  deleteSnapshot: async (id) => {
    if (platform.failDeletes) throw new Error('connection lost');
    platform.deleted.push(id);
    return platform.snapshots.delete(id) ? { ok: true } : { ok: false, reason: 'snapshot_unavailable' };
  },
};
export class Native extends SandboxController {
  starts = [];
  failSnapshot = false;
  slowSnapshot = false;
  #native = {
    running: false, images: { default: 'custom' },
    start: (options) => { this.starts.push(options.containerSnapshot?.id ?? null); this.#native.running = true; },
    destroy: async () => { this.#native.running = false; },
    setInactivityTimeout: async () => {},
    snapshotContainer: async ({ name } = {}) => {
      if (this.failSnapshot) throw new Error('snapshot failed');
      if (this.slowSnapshot) await new Promise((resolve) => setTimeout(resolve, 200));
      return { id: 'snap-' + ++platform.taken, size: 1024, ...(name && { name }) };
    },
    exec: async () => ({
      pid: 1, stdin: null, stdout: null, stderr: null, exitCode: Promise.resolve(0),
      output: async () => ({ exitCode: 0, stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0) }),
      kill() {}, resize() {},
    }),
  };
  constructor(ctx, env) {
    super(ctx, { ...env, __VOID_SANDBOX_IMAGE: image, __VOID_SANDBOX_CONTROL: control });
  }
  get container() { return this.#native; }
  record() { return { starts: this.starts, running: this.#native.running }; }
  failNext() { this.failSnapshot = true; }
  slowNext() { this.slowSnapshot = true; }
  async idle() {
    // The alarm stops a sandbox only once its inactivity timeout has passed,
    // and the Workers clock only moves across I/O: let that time pass first.
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Consume the alarm just as workerd does when it fires.
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
    return { ...this.record(), armed: (await this.ctx.storage.getAlarm()) !== null };
  }
}
export class SandboxService extends Service {
  constructor(ctx, env) { super(ctx, { ...env, __VOID_SANDBOX_CONTROL: control }); }
  stub(id) { return this.env.SANDBOX.getByName(id); }
  record(id) { return this.stub(id).record(); }
  failNext(id) { return this.stub(id).failNext(); }
  slowNext(id) { return this.stub(id).slowNext(); }
  idle(id) { return this.stub(id).idle(); }
  stop(id) { return this.stub(id).destroy(); }
  platform() { return { ...platform, snapshots: [...platform.snapshots.keys()] }; }
  full(value) { platform.full = value; }
  olderPlatform(value) { platform.olderPlatform = value; }
  overLimit(value) { platform.overLimit = value; }
  failDeletes(value) { platform.failDeletes = value; }
  dropReply() { platform.dropReply = true; }
  forget(id) { platform.snapshots.delete(id); }
  // The record still counts until the clean-up, but is refused.
  expire(id) { platform.expired.add(id); }
  limit(value) { platform.limit = value; }
}
// A platform from before snapshots: its controller has no snapshot operation,
// option or delete method.
class OlderCapability extends RpcTarget {
  async invoke(operation) { throw new TypeError('Unsupported Sandbox operation: ' + operation); }
}
export class OlderService extends WorkerEntrypoint {
  async getSandbox(_id, options = {}) {
    for (const key of Object.keys(options)) {
      if (!['inactivityTimeoutMs'].includes(key)) throw new TypeError('Unsupported Sandbox option: ' + key);
    }
    return new OlderCapability();
  }
}
`,
    );
    await writeFile(
      join(temporary, 'application.ts'),
      `
import { deleteSandboxSnapshot, getSandbox } from ${JSON.stringify(join(root, 'packages/void/src/runtime/sandbox/index.ts'))};
const failure = (error) => ({ error: error.name, reason: error.reason, message: error.message });
export default { async fetch(request, env) {
  const url = new URL(request.url);
  const [, route, id, value] = url.pathname.split('/');
  const service = env.__VOID_SANDBOX;
  try {
    if (route === 'snapshot') {
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 600000 });
      return Response.json(await sandbox.snapshot(value ? { name: value } : undefined));
    }
    if (route === 'restore') {
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 600000, snapshot: value });
      await sandbox.run(['true']);
      return Response.json(await service.record(id));
    }
    if (route === 'older-platform') return Response.json(await service.olderPlatform(value === 'on') ?? null);
    if (route === 'fail-deletes') return Response.json(await service.failDeletes(value === 'on') ?? null);
    if (route === 'drop-reply') return Response.json(await service.dropReply() ?? null);
    if (route === 'delete') return Response.json(await deleteSandboxSnapshot(value) ?? null);
    if (route === 'fail-next') return Response.json(await service.failNext(id) ?? null);
    if (route === 'full') return Response.json(await service.full(value === 'on') ?? null);
    if (route === 'over-limit') return Response.json(await service.overLimit(value === 'on') ?? null);
    if (route === 'idle-run') {
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 1, snapshotOnIdle: true, snapshot: value });
      await sandbox.run(['true']);
      return Response.json(await service.record(id));
    }
    if (route === 'destroy') {
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 1, snapshotOnIdle: true });
      return Response.json((await sandbox.destroy()) ?? null);
    }
    if (route === 'destroy-during-idle') {
      await service.slowNext(id);
      const idle = service.idle(id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 1, snapshotOnIdle: true });
      await sandbox.destroy();
      await idle;
      return Response.json(null);
    }
    // The app uses the sandbox while it saves, so it goes on running.
    if (route === 'use-during-idle') {
      await service.slowNext(id);
      const idle = service.idle(id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 1, snapshotOnIdle: true });
      await sandbox.run(['true']);
      return Response.json(await idle);
    }
    // As when the platform ends the run, which keeps the files.
    if (route === 'stop-during-idle') {
      await service.slowNext(id);
      const idle = service.idle(id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await service.stop(id);
      await idle;
      return Response.json(null);
    }
    if (route === 'idle') return Response.json(await service.idle(id));
    if (route === 'expire') return Response.json(await service.expire(value) ?? null);
    if (route === 'limit') return Response.json(await service.limit(Number(value)) ?? null);
    if (route === 'forget') return Response.json(await service.forget(value) ?? null);
    return Response.json(await service.platform());
  } catch (error) {
    return Response.json(failure(error));
  }
} };
`,
    );
    await buildSandboxWorkers(temporary, ['controller', 'application']);
    const worker = {
      modules: true,
      compatibilityDate: SANDBOX_CONTROLLER_COMPATIBILITY_DATE,
      compatibilityFlags: ['nodejs_compat'],
      modulesRoot: temporary,
    };
    // oxlint-disable-next-line typescript/no-unsafe-call -- The Worker test environment resolves the SDK fixture dependency dynamically.
    runtime = new Miniflare(
      // oxlint-disable-next-line typescript/no-unsafe-call -- The Worker test environment resolves the SDK fixture dependency dynamically.
      convertV4MiniflareOptions({
        workers: [
          {
            ...worker,
            name: 'controller',
            scriptPath: join(temporary, 'controller.mjs'),
            durableObjects: { SANDBOX: { className: 'Native', useSQLite: true } },
          },
          {
            ...worker,
            name: 'application',
            scriptPath: join(temporary, 'application.mjs'),
            routes: ['*/*'],
            serviceBindings: {
              __VOID_SANDBOX: { name: 'controller', entrypoint: 'SandboxService' },
            },
          },
          {
            ...worker,
            name: 'old-application',
            scriptPath: join(temporary, 'application.mjs'),
            routes: ['old.localhost/*'],
            serviceBindings: {
              __VOID_SANDBOX: { name: 'controller', entrypoint: 'OlderService' },
            },
          },
        ],
      }),
    );
  }, 30_000);
  afterAll(async () => {
    await runtime?.dispose();
    await rm(temporary, { recursive: true, force: true });
  });

  it("refuses to restore a snapshot the platform doesn't allow", async () => {
    expect(await call('/restore/stranger/snap-unknown')).toMatchObject({
      error: 'SandboxUnavailableError',
      message: expect.stringContaining("can't be restored here"),
    });
  });

  it('reports a full snapshot quota as a Sandbox limit', async () => {
    await call('/full/x/on');
    try {
      // The app gets what the platform says about the limit.
      expect(await call('/snapshot/quota')).toMatchObject({
        error: 'SandboxLimitError',
        reason: 'snapshots',
        message: 'This project has 10 of the 10 Sandbox snapshots its plan allows.',
      });
      // One that was rolled back to a release without it says nothing.
      await call('/older-platform/x/on');
      expect(await call('/snapshot/quota')).toMatchObject({
        error: 'SandboxLimitError',
        message: 'Sandbox limit reached: snapshots',
      });
      await call('/older-platform/x/off');
    } finally {
      await call('/full/x/off');
    }
  });

  it('gives back the reservation of a snapshot that fails', async () => {
    await call('/snapshot/flaky');
    await call('/fail-next/flaky');
    expect(await call('/snapshot/flaky')).toMatchObject({ message: 'snapshot failed' });
    const { commits } = (await call('/platform')) as { commits: Array<string | null> };
    expect(commits.at(-1)).toBeNull();
  });

  it('deletes a snapshot through the platform', async () => {
    const { id } = (await call('/snapshot/doomed')) as { id: string };
    expect(await call('/delete/x/' + id)).toBeNull();
    const { deleted, snapshots } = (await call('/platform')) as {
      deleted: Array<string>;
      snapshots: Array<string>;
    };
    expect(deleted).toContain(id);
    expect(snapshots).not.toContain(id);
  });

  it('reports an over-limit snapshot as a Sandbox limit when its commit reply was lost', async () => {
    await call('/over-limit/x/on');
    await call('/drop-reply');
    try {
      expect(await call('/snapshot/over')).toMatchObject({
        error: 'SandboxLimitError',
        reason: 'snapshots',
      });
    } finally {
      await call('/over-limit/x/off');
    }
    const { commits } = (await call('/platform')) as { commits: Array<string | null> };
    expect(commits.slice(-2)).toEqual([expect.any(String), commits.at(-1)]);
  });

  it('keeps a snapshot whose commit reply was lost', async () => {
    await call('/drop-reply');
    const snapshot = (await call('/snapshot/unlucky')) as { id: string };
    const { commits, snapshots } = (await call('/platform')) as {
      commits: Array<string | null>;
      snapshots: Array<string>;
    };
    expect(snapshots).toContain(snapshot.id);
    expect(commits.slice(-2)).toEqual([snapshot.id, snapshot.id]);
    expect(await call('/restore/unlucky-copy/' + snapshot.id)).toEqual({
      starts: [snapshot.id],
      running: true,
    });
  });

  it('authorizes only the idle copy when resuming a seeded Sandbox', async () => {
    const { id } = (await call('/snapshot/seed')) as { id: string };
    const start = () => call(`/idle-run/seeded/${id}`);
    await start();
    await call('/idle/seeded');
    const { snapshots } = (await call('/platform')) as { snapshots: Array<string> };
    const idle = snapshots.at(-1);
    expect(await start()).toMatchObject({ starts: [id, idle] });
    const { authorized } = (await call('/platform')) as { authorized: Array<string> };
    expect(authorized.slice(-2)).toEqual([id, idle]);
  });

  it('snapshots an idle sandbox before stopping it and resumes from that snapshot', async () => {
    expect(await call('/idle-run/resume')).toEqual({ starts: [null], running: true });
    const stopped = (await call('/idle/resume')) as { running: boolean };
    expect(stopped.running).toBe(false);
    const { snapshots } = (await call('/platform')) as { snapshots: Array<string> };
    const idle = snapshots.at(-1);
    expect(await call('/idle-run/resume')).toEqual({ starts: [null, idle], running: true });

    // The next idle stop replaces the previous idle snapshot. The platform
    // leaves it out of the quotas and deletes it when the new one commits.
    await call('/idle/resume');
    const after = (await call('/platform')) as {
      snapshots: Array<string>;
      replaced: Array<[string, string | null]>;
    };
    expect(after.replaced.slice(-2)).toEqual([
      ['reserve', idle],
      ['commit', idle],
    ]);
    expect(after.snapshots).not.toContain(idle);
  });

  it('tells the platform what each run started from, and what each snapshot is built on', async () => {
    const seen = async () =>
      (await call('/platform')) as {
        started: Array<string | null>;
        origins: Array<{ parent: string | null; diskMb: number }>;
        taken: number;
      };
    await call('/idle-run/origins');
    await call('/idle/origins');
    const first = await seen();
    expect(first.started.at(-1)).toBeNull();
    // From an image, on the 2 GB disk of a lite Sandbox.
    expect(first.origins.at(-1)).toEqual({ parent: null, diskMb: 2000 });
    const saved = `snap-${first.taken}`;
    await call('/idle-run/origins');
    await call('/idle/origins');
    const second = await seen();
    expect(second.started.at(-1)).toBe(saved);
    expect(second.origins.at(-1)).toEqual({ parent: saved, diskMb: 2000 });
  });

  it('retries a replaced snapshot until deletion succeeds even if the sandbox stays stopped', async () => {
    await call('/idle-run/retry');
    await call('/idle/retry');
    const before = (await call('/platform')) as { snapshots: Array<string> };
    const old = before.snapshots.at(-1)!;
    await call('/idle-run/retry');
    await call('/fail-deletes/x/on');
    try {
      // Both the save and stop fail to reach the platform. The next alarm fails too.
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await call('/idle/retry')).toMatchObject({ running: false, armed: true });
      }
      const pending = (await call('/platform')) as { snapshots: Array<string> };
      expect(pending.snapshots).toContain(old);
      expect(pending.snapshots).toHaveLength(before.snapshots.length + 1);
    } finally {
      await call('/fail-deletes/x/off');
    }
    expect(await call('/idle/retry')).toMatchObject({ running: false, armed: false });
    const after = (await call('/platform')) as { snapshots: Array<string> };
    expect(after.snapshots).not.toContain(old);
    expect(after.snapshots).toHaveLength(before.snapshots.length);
  });

  it('keeps the new idle snapshot, and replaces the old one, when its commit reply was lost', async () => {
    await call('/idle-run/lost');
    await call('/idle/lost');
    const { snapshots } = (await call('/platform')) as { snapshots: Array<string> };
    const previous = snapshots.at(-1)!;
    expect(await call('/idle-run/lost')).toEqual({ starts: [null, previous], running: true });
    await call('/drop-reply');
    await call('/idle/lost');
    const after = (await call('/platform')) as {
      snapshots: Array<string>;
      commits: Array<string | null>;
      replaced: Array<[string, string | null]>;
      taken: number;
    };
    const idle = 'snap-' + after.taken;
    // The retried commit names the same snapshot it replaces.
    expect(after.commits.slice(-2)).toEqual([idle, idle]);
    expect(after.replaced.slice(-3)).toEqual([
      ['reserve', previous],
      ['commit', previous],
      ['commit', previous],
    ]);
    expect(after.snapshots).toContain(idle);
    expect(after.snapshots).not.toContain(previous);
    expect(await call('/idle-run/lost')).toEqual({
      starts: [null, previous, idle],
      running: true,
    });
  });

  it('discards the idle snapshot when the app destroys the sandbox', async () => {
    await call('/idle-run/wiped');
    await call('/idle/wiped');
    const { snapshots } = (await call('/platform')) as { snapshots: Array<string> };
    const idle = snapshots.at(-1);
    expect(await call('/destroy/wiped')).toBeNull();
    const { deleted } = (await call('/platform')) as { deleted: Array<string> };
    expect(deleted).toContain(idle);
    expect(await call('/idle-run/wiped')).toEqual({ starts: [null, null], running: true });
  });

  it("saves one sandbox at the project's limit while another goes on after its save", async () => {
    for (const id of ['limit-a', 'limit-b']) {
      await call(`/idle-run/${id}`);
      await call(`/idle/${id}`);
      await call(`/idle-run/${id}`);
    }
    const { snapshots } = (await call('/platform')) as { snapshots: Array<string> };
    await call(`/limit/x/${snapshots.length}`);
    try {
      expect(await call('/use-during-idle/limit-a')).toMatchObject({ running: true });
      await call('/idle/limit-b');
      const { taken } = (await call('/platform')) as { taken: number };
      expect(await call('/idle-run/limit-b')).toEqual({
        starts: [null, expect.any(String), 'snap-' + taken],
        running: true,
      });
      const after = (await call('/platform')) as { snapshots: Array<string> };
      expect(after.snapshots).toHaveLength(snapshots.length);
    } finally {
      await call('/limit/x/Infinity');
    }
  });

  it('finishes a save when the sandbox stops, and starts from the new files', async () => {
    await call('/idle-run/cut-off');
    await call('/idle/cut-off');
    const { snapshots } = (await call('/platform')) as { snapshots: Array<string> };
    const saved = snapshots.at(-1)!;
    await call('/idle-run/cut-off');
    expect(await call('/stop-during-idle/cut-off')).toBeNull();
    const after = (await call('/platform')) as { snapshots: Array<string>; taken: number };
    const next = 'snap-' + after.taken;
    expect(after.snapshots).toContain(next);
    expect(after.snapshots).not.toContain(saved);
    expect(await call('/idle-run/cut-off')).toEqual({
      starts: [null, saved, next],
      running: true,
    });
  });

  it("doesn't bring back files destroyed while an idle snapshot was taken", async () => {
    await call('/idle-run/raced');
    expect(await call('/destroy-during-idle/raced')).toBeNull();
    // The snapshot the alarm took during the destroy is discarded, not kept.
    const { taken, deleted } = (await call('/platform')) as {
      taken: number;
      deleted: Array<string>;
    };
    expect(deleted).toContain('snap-' + taken);
    expect(await call('/idle-run/raced')).toEqual({ starts: [null, null], running: true });
  });

  it('replaces an idle snapshot that expired, even at the snapshot limit', async () => {
    await call('/idle-run/rebuilt');
    await call('/idle/rebuilt');
    const before = (await call('/platform')) as { snapshots: Array<string> };
    const stale = before.snapshots.at(-1)!;
    await call('/expire/x/' + stale);
    await call(`/limit/x/${before.snapshots.length}`);
    try {
      // The stale snapshot is skipped, and the next idle stop replaces it.
      expect(await call('/idle-run/rebuilt')).toEqual({ starts: [null, null], running: true });
      await call('/idle/rebuilt');
      const after = (await call('/platform')) as {
        snapshots: Array<string>;
        replaced: Array<[string, string | null]>;
      };
      expect(after.replaced.slice(-2)).toEqual([
        ['reserve', stale],
        ['commit', stale],
      ]);
      expect(after.snapshots).not.toContain(stale);
      expect(await call('/idle-run/rebuilt')).toEqual({
        starts: [null, null, after.snapshots.at(-1)],
        running: true,
      });
    } finally {
      await call('/limit/x/Infinity');
    }
  });

  it('starts fresh when its idle snapshot is no longer allowed', async () => {
    await call('/idle-run/expired');
    await call('/idle/expired');
    const { snapshots } = (await call('/platform')) as { snapshots: Array<string> };
    await call('/forget/x/' + snapshots.at(-1));
    expect(await call('/idle-run/expired')).toEqual({ starts: [null, null], running: true });
  });

  it('tells apps on an older platform to upgrade and redeploy', async () => {
    const old = async (path: string) =>
      (await runtime.dispatchFetch(`http://old.localhost${path}`)).json<unknown>();
    const upgrade = {
      error: 'SandboxUnavailableError',
      message: expect.stringContaining('Upgrade it and redeploy'),
    };
    expect(await old('/snapshot/legacy')).toMatchObject(upgrade);
    expect(await old('/restore/legacy/snap-1')).toMatchObject(upgrade);
    expect(await old('/idle-run/legacy')).toMatchObject(upgrade);
    expect(await old('/delete/x/snap-1')).toMatchObject(upgrade);
  });
});
