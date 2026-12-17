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
const platform = { snapshots: new Map(), deleted: [], commits: [], full: false, overLimit: false, dropReply: false, taken: 0 };
const image = 'registry.example/app@sha256:1';
const control = {
  reserve: async () => ({ ok: true }),
  started: async () => ({ ok: true }),
  heartbeat: async () => ({ ok: true }),
  stopped: async () => {},
  reserveSnapshot: async (snapshotImage) =>
    platform.full ? { ok: false, reason: 'snapshots' } : { ok: true, reservation: snapshotImage },
  // Like the platform, a repeated commit returns the first one's outcome.
  commitSnapshot: async (reservation, snapshot) => {
    platform.commits.push(snapshot?.id ?? null);
    // Over the storage limit, the platform refuses the snapshot and deletes it.
    if (snapshot && !platform.overLimit) platform.snapshots.set(snapshot.id, reservation);
    // As when the reply is lost after the platform recorded the commit.
    if (platform.dropReply) {
      platform.dropReply = false;
      throw new Error('connection lost');
    }
    return platform.overLimit && snapshot ? { ok: false, reason: 'snapshots' } : { ok: true };
  },
  authorizeSnapshot: async (id, snapshotImage) =>
    platform.snapshots.get(id) === snapshotImage ? { ok: true } : { ok: false, reason: 'snapshot_unavailable' },
  deleteSnapshot: async (id) => {
    platform.deleted.push(id);
    return platform.snapshots.delete(id) ? { ok: true } : { ok: false, reason: 'snapshot_unavailable' };
  },
};
export class Native extends SandboxController {
  starts = [];
  failSnapshot = false;
  #native = {
    running: false, images: { default: 'custom' },
    start: (options) => { this.starts.push(options.containerSnapshot?.id ?? null); this.#native.running = true; },
    destroy: async () => { this.#native.running = false; },
    setInactivityTimeout: async () => {},
    snapshotContainer: async ({ name } = {}) => {
      if (this.failSnapshot) throw new Error('snapshot failed');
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
}
export class SandboxService extends Service {
  constructor(ctx, env) { super(ctx, { ...env, __VOID_SANDBOX_CONTROL: control }); }
  stub(id) { return this.env.SANDBOX.getByName(id); }
  record(id) { return this.stub(id).record(); }
  failNext(id) { return this.stub(id).failNext(); }
  platform() { return { ...platform, snapshots: [...platform.snapshots.keys()] }; }
  full(value) { platform.full = value; }
  overLimit(value) { platform.overLimit = value; }
  dropReply() { platform.dropReply = true; }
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
    if (route === 'drop-reply') return Response.json(await service.dropReply() ?? null);
    if (route === 'delete') return Response.json(await deleteSandboxSnapshot(value) ?? null);
    if (route === 'fail-next') return Response.json(await service.failNext(id) ?? null);
    if (route === 'full') return Response.json(await service.full(value === 'on') ?? null);
    if (route === 'over-limit') return Response.json(await service.overLimit(value === 'on') ?? null);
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
      expect(await call('/snapshot/quota')).toMatchObject({
        error: 'SandboxLimitError',
        reason: 'snapshots',
      });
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

  it('tells apps on an older platform to upgrade and redeploy', async () => {
    const old = async (path: string) =>
      (await runtime.dispatchFetch(`http://old.localhost${path}`)).json<unknown>();
    const upgrade = {
      error: 'SandboxUnavailableError',
      message: expect.stringContaining('Upgrade it and redeploy'),
    };
    expect(await old('/snapshot/legacy')).toMatchObject(upgrade);
    expect(await old('/restore/legacy/snap-1')).toMatchObject(upgrade);
    expect(await old('/delete/x/snap-1')).toMatchObject(upgrade);
  });
});
