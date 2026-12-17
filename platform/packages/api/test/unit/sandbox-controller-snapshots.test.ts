import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

const root = join(import.meta.dirname, '..', '..', '..', '..', '..');
// Reuse the core SDK's declared Miniflare test dependency.
const require = createRequire(join(root, 'packages/void/package.json'));
const { Miniflare, convertV4MiniflareOptions } = await import(require.resolve('miniflare'));
const temporary = mkdtempSync(join(tmpdir(), 'void-controller-snapshots-'));
let runtime: { dispatchFetch(url: string): Promise<Response>; dispose(): Promise<void> };

const call = async (path: string) =>
  (await runtime.dispatchFetch(`http://localhost${path}`)).json<unknown>();

describe('managed Sandbox snapshots through actual Workers RPC', () => {
  beforeAll(async () => {
    writeFileSync(
      join(temporary, 'controller.ts'),
      `
import { WorkerEntrypoint, RpcTarget } from 'cloudflare:workers';
import { SandboxService as Service, SandboxController } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export { default } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
// The platform's snapshot records, shared by every sandbox in this isolate.
const platform = { snapshots: new Map(), deleted: [], commits: [], replaced: [], full: false, limit: Infinity, taken: 0 };
const image = 'registry.example/app@sha256:1';
const control = {
  reserve: async () => ({ ok: true }),
  started: async () => ({ ok: true }),
  heartbeat: async () => ({ ok: true }),
  stopped: async () => {},
  reserveSnapshot: async (snapshotImage, replaces) => {
    platform.replaced.push(['reserve', replaces ?? null]);
    // Like the platform, the snapshot being replaced doesn't count.
    const counted = [...platform.snapshots.keys()].filter((id) => id !== replaces).length;
    return platform.full || counted >= platform.limit
      ? { ok: false, reason: 'snapshots' }
      : { ok: true, reservation: snapshotImage };
  },
  commitSnapshot: async (reservation, snapshot, replaces) => {
    platform.replaced.push(['commit', replaces ?? null]);
    platform.commits.push(snapshot?.id ?? null);
    if (snapshot) platform.snapshots.set(snapshot.id, reservation);
    return { ok: true };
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
  async idle() { await this.alarm(); return this.record(); }
}
export class SandboxService extends Service {
  constructor(ctx, env) { super(ctx, { ...env, __VOID_SANDBOX_CONTROL: control }); }
  stub(id) { return this.env.SANDBOX.getByName(id); }
  record(id) { return this.stub(id).record(); }
  failNext(id) { return this.stub(id).failNext(); }
  slowNext(id) { return this.stub(id).slowNext(); }
  idle(id) { return this.stub(id).idle(); }
  platform() { return { ...platform, snapshots: [...platform.snapshots.keys()] }; }
  full(value) { platform.full = value; }
  forget(id) { platform.snapshots.delete(id); }
  // As after an image change: the record still counts but no longer restores.
  retag(id) { platform.snapshots.set(id, 'registry.example/app@sha256:0'); }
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
    writeFileSync(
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
    if (route === 'idle-run') {
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 1, snapshotOnIdle: true });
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
    if (route === 'idle') return Response.json(await service.idle(id));
    if (route === 'retag') return Response.json(await service.retag(value) ?? null);
    if (route === 'limit') return Response.json(await service.limit(Number(value)) ?? null);
    if (route === 'delete') return Response.json(await deleteSandboxSnapshot(value) ?? null);
    if (route === 'fail-next') return Response.json(await service.failNext(id) ?? null);
    if (route === 'full') return Response.json(await service.full(value === 'on') ?? null);
    if (route === 'forget') return Response.json(await service.forget(value) ?? null);
    return Response.json(await service.platform());
  } catch (error) {
    return Response.json(failure(error));
  }
} };
`,
    );
    for (const name of ['controller', 'application']) {
      await build({
        configFile: false,
        logLevel: 'silent',
        resolve: {
          alias: {
            'void/_sandbox-container': join(root, 'packages/void/src/runtime/sandbox/container.ts'),
          },
        },
        ssr: { noExternal: true },
        build: {
          ssr: join(temporary, `${name}.ts`),
          outDir: temporary,
          emptyOutDir: false,
          target: 'esnext',
          rollupOptions: {
            external: [/^cloudflare:/, /^node:/],
            output: { entryFileNames: `${name}.mjs`, codeSplitting: false },
          },
        },
      });
    }
    const worker = {
      modules: true,
      compatibilityDate: '2026-09-30',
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
    rmSync(temporary, { recursive: true, force: true });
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
      deleted: Array<string>;
      replaced: Array<[string, string | null]>;
    };
    expect(after.replaced.slice(-2)).toEqual([
      ['reserve', idle],
      ['commit', idle],
    ]);
    expect(after.deleted).toContain(idle);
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

  it('replaces an idle snapshot the image no longer allows, even at the snapshot limit', async () => {
    await call('/idle-run/rebuilt');
    await call('/idle/rebuilt');
    const before = (await call('/platform')) as { snapshots: Array<string> };
    const stale = before.snapshots.at(-1)!;
    await call('/retag/x/' + stale);
    await call(`/limit/x/${before.snapshots.length}`);
    try {
      // The stale snapshot is skipped, and the next idle stop replaces it.
      expect(await call('/idle-run/rebuilt')).toEqual({ starts: [null, null], running: true });
      await call('/idle/rebuilt');
      const after = (await call('/platform')) as {
        snapshots: Array<string>;
        deleted: Array<string>;
        replaced: Array<[string, string | null]>;
      };
      expect(after.replaced.slice(-2)).toEqual([
        ['reserve', stale],
        ['commit', stale],
      ]);
      expect(after.deleted).toContain(stale);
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
