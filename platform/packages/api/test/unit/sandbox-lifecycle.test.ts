import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { DEFAULT_WORKER_COMPAT_DATE } from '../../../../../packages/void/src/shared/browser-compat.ts';
import { SANDBOX_CONTROLLER_COMPATIBILITY_DATE } from '../../src/constants.ts';
import {
  buildSandboxWorkers,
  convertV4MiniflareOptions,
  Miniflare,
  root,
} from './sandbox-workers.ts';

// The Sandbox lifecycle lives in the shared `SandboxContainer`, so native
// Workers (`VoidPlatformSandbox`) and the managed platform controller must
// behave the same. Every case here runs against both, through the SDK an app
// imports, with only the container itself stubbed.

const temporary = await mkdtemp(join(tmpdir(), 'void-sandbox-lifecycle-'));
const source = (path: string) => JSON.stringify(join(root, path));
type TestSocket = WebSocket & { accept(): void };
type TestResponse = Response & { webSocket: TestSocket | null };
let runtime: {
  dispatchFetch(url: string, init?: RequestInit): Promise<TestResponse>;
  dispose(): Promise<void>;
};
const delay = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe.each(['native', 'managed'] as const)('%s Sandbox lifecycle', (target) => {
  const request = (path: string, init?: RequestInit) =>
    runtime.dispatchFetch(`http://${target}.test${path}`, init);
  const call = async (path: string) => (await request(path)).json<unknown>();
  async function connect(id: string) {
    const response = await request(`/ws/${id}`, { headers: { upgrade: 'websocket' } });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const messages: Array<string> = [];
    const waiters: Array<() => void> = [];
    socket.addEventListener('message', (event) => {
      messages.push(String(event.data));
      for (const resolve of waiters.splice(0)) {
        resolve();
      }
    });
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener('close', (event) => resolve(event.code));
    });
    socket.accept();
    const next = async (): Promise<string> => {
      while (messages.length === 0) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      return messages.shift()!;
    };
    return { socket, next, closed };
  }

  const size = async (
    id: string,
    instanceType: unknown,
    options?: {
      waits?: true;
      destroy?: true;
      snapshotOnIdle?: true;
      inactivityTimeoutMs?: number;
      snapshot?: string;
    },
  ) => {
    const { destroy, ...rest } = options ?? {};
    const response = await request(`/size/${id}${destroy ? '/destroy' : ''}`, {
      method: 'POST',
      body: JSON.stringify({ instanceType, ...rest }),
    });
    return response.json<Record<string, unknown>>();
  };

  it('releases an exit-code wait the app abandoned', async () => {
    expect(await call('/abandon/abandoned')).toBe(2);
    await delay(150);
    expect(await call('/check/abandoned')).toBe(false);
  });

  it('lets a start that outlasts a heartbeat finish', async () => {
    expect(await call('/slow/slow-start')).toEqual({ result: 0, running: true });
  });

  it('keeps a sandbox held past its timeout running after a restart', async () => {
    expect(await call('/outlast/outlasting')).toBe(true);
  });

  it('keeps a sandbox running while the app waits for a process to exit', async () => {
    expect(await call('/waiting/waiter')).toBe(true);
  });

  // Use is held in memory, so streams and their operations write nothing.
  it.each(['stdout', 'stdin'])('streams %s without a storage write per chunk', async (route) => {
    expect(await call(`/${route}/${route}`)).toEqual({ result: 400, writes: 0 });
  });

  it('writes activity on an alarm only when it changed', async () => {
    await call('/stdout/persist');
    // Managed also renews its admission lease on each alarm.
    const lease = target === 'managed' ? 1 : 0;
    // The first alarm records the stream's use; the next has nothing new.
    expect(await call('/alarm/persist')).toEqual({ running: true, writes: 1 + lease });
    expect(await call('/alarm/persist')).toEqual({ running: true, writes: lease });
  });

  it('stops a sandbox whose only activity is output nobody reads', async () => {
    expect(await call('/unread/chatty')).toBe(false);
  });

  it('lets a sandbox idle while the app reads output but waits for nothing', async () => {
    expect(await call('/reading/reader')).toEqual({ read: true, running: false });
  });

  it('keeps a sandbox with an open WebSocket running past its idle deadline', async () => {
    const { socket, next, closed } = await connect('socket');
    expect(await next()).toBe('ready socket:8080');
    socket.send('hello');
    expect(await next()).toBe('echo hello');
    await delay(150);
    expect(await call('/check/socket')).toBe(true);
    socket.close(1000, 'done');
    expect(await closed).toBe(1000);
    await delay(150);
    expect(await call('/check/socket')).toBe(false);
  });

  it('relays a close from the container, then lets the sandbox idle', async () => {
    const { socket, next, closed } = await connect('quits');
    expect(await next()).toBe('ready quits:8080');
    socket.send('quit');
    expect(await closed).toBe(4001);
    await delay(150);
    expect(await call('/check/quits')).toBe(false);
  });

  it('disconnects a WebSocket reader that falls too far behind', async () => {
    // 1013: try again later. The sandbox is free to idle afterwards.
    expect(await call('/stall/stalled')).toEqual({ status: 101, closes: [1013], running: false });
  });

  it('measures text by its bytes when a WebSocket reader falls behind', async () => {
    // Four 8 MiB messages put the reader 24 MiB behind the one just sent.
    expect(await call('/stall/stalled-text/text')).toEqual({
      status: 101,
      closes: [1013],
      running: false,
    });
  });

  it('skips option writes and timeout updates when getSandbox() options are unchanged', async () => {
    expect(await call('/repeat/repeat')).toEqual({
      same: { options: 0, timeouts: 0 },
      changed: { options: 1, timeouts: 1 },
    });
  });

  it('restores a snapshot into another sandbox', async () => {
    const snapshot = (await call('/snapshot/source')) as { id: string };
    expect(snapshot).toMatchObject({ size: 1024, name: 'base' });
    expect(await call(`/restore/copy/${snapshot.id}`)).toEqual({
      starts: [snapshot.id],
      running: true,
    });
  });

  it('rejects with SandboxUnavailableError when a requested snapshot no longer restores', async () => {
    const snapshot = (await call('/snapshot/gone-source')) as { id: string };
    await call(`/break/gone-source/${snapshot.id}`);
    expect(await call(`/restore-error/gone-copy/${snapshot.id}`)).toEqual({
      name: 'SandboxUnavailableError',
      running: false,
    });
  });

  it('snapshots an idle sandbox before stopping it and resumes from that snapshot', async () => {
    expect(await call('/idle-run/resume')).toEqual({ starts: [null], running: true });
    const stopped = (await call('/idle/resume')) as { running: boolean; snapshot: string };
    expect(stopped.running).toBe(false);
    expect(await call('/idle-run/resume')).toEqual({
      starts: [null, stopped.snapshot],
      running: true,
    });
  });

  it('resumes from its idle snapshot rather than the snapshot that seeded it', async () => {
    const seed = (await call('/snapshot/seed-source')) as { id: string };
    expect(await call(`/idle-run/seeded/${seed.id}`)).toEqual({ starts: [seed.id], running: true });
    const { snapshot } = (await call('/idle/seeded')) as { snapshot: string };
    expect(await call(`/idle-run/seeded/${seed.id}`)).toEqual({
      starts: [seed.id, snapshot],
      running: true,
    });
  });

  it('falls back to the seeding snapshot when its idle snapshot no longer restores', async () => {
    const seed = (await call('/snapshot/reseed-source')) as { id: string };
    await call(`/idle-run/reseeded/${seed.id}`);
    const { snapshot } = (await call('/idle/reseeded')) as { snapshot: string };
    await call(`/break/reseeded/${snapshot}`);
    expect(await call(`/idle-run/reseeded/${seed.id}`)).toEqual({
      starts: [seed.id, snapshot, seed.id],
      running: true,
    });
  });

  it('starts fresh when its saved files are gone, and forgets them', async () => {
    await call('/idle-run/rebuilt');
    const { snapshot } = (await call('/idle/rebuilt')) as { snapshot: string };
    // As after the snapshot expired or was deleted.
    await call(`/break/rebuilt/${snapshot}`);
    expect(await call('/idle-run/rebuilt')).toEqual({
      starts: [null, snapshot, null],
      running: true,
    });
    await call('/crash/rebuilt');
    expect(await call('/idle-run/rebuilt')).toEqual({
      starts: [null, snapshot, null, null],
      running: true,
    });
    expect(await call(`/has/rebuilt/${snapshot}`)).toBe(false);
  });

  const own = { vcpu: 1, memoryMib: 8192, diskMb: 10_000 };

  it('starts at the size the code picks, and at the default size without one', async () => {
    expect(await size('sized', own, { destroy: true })).toMatchObject({ sizes: [own] });
    expect(await size('sized', 'basic', { destroy: true })).toMatchObject({
      sizes: [own, 'basic'],
    });
    expect(await size('sized', undefined)).toMatchObject({ sizes: [own, 'basic', 'lite'] });
  });

  it('keeps the size of a running sandbox until it stops', async () => {
    await size('resized', 'basic');
    expect(await size('resized', 'standard-1')).toMatchObject({ sizes: ['basic'] });
    expect(await size('resized', 'standard-1', { destroy: true })).toMatchObject({
      sizes: ['basic'],
    });
    expect(await size('resized', 'standard-1')).toMatchObject({ sizes: ['basic', 'standard-1'] });
  });

  it('saves the same size once, whatever order its numbers are in', async () => {
    const { writes } = await size('reordered', own);
    const { vcpu, memoryMib, diskMb } = own;
    expect(await size('reordered', { diskMb, memoryMib, vcpu })).toMatchObject({ writes });
  });

  it.each([
    'huge',
    'none',
    '',
    0,
    null,
    [],
    {},
    { vcpu: 1, memoryMib: 1024 },
    { ...own, vcpu: 0.06 },
    { ...own, vcpu: -1 },
    { ...own, vcpu: '1' },
    { ...own, memoryMib: 255 },
    { ...own, memoryMib: 1024.5 },
    { ...own, diskMb: 1999 },
    { ...own, diskMB: 2000 },
  ])('refuses the size %j before anything starts', async (instanceType) => {
    expect(await size('refused', instanceType)).toEqual({
      name: 'TypeError',
      message:
        'Sandbox instanceType must be lite, basic, standard-1, standard-2, standard-3, standard-4, or { vcpu, memoryMib, diskMb } with at least 0.0625 vCPU, 256 MiB and 2000 MB, in whole MiB and MB.',
      sizes: [],
    });
  });

  const idleOptions = { snapshotOnIdle: true, inactivityTimeoutMs: 1 } as const;

  // Saved files from before the upgrade are saved the same way, so this covers those too.
  it('refuses a disk that is too small for the saved files, and keeps them', async () => {
    await size('disk', 'standard-1', idleOptions);
    const { snapshot } = (await call('/idle/disk')) as { snapshot: string };
    await call(`/need-disk/disk/${snapshot},5000`);
    const refusal = (gigabytes: number) => ({
      name: 'SandboxUnavailableError',
      message: `The files this Sandbox saved need more than ${gigabytes} GB of disk. They stay saved. Ask for a larger instanceType, or call destroy() to start empty.`,
    });
    const starts = async () =>
      ((await call('/record/disk')) as { starts: Array<string | null> }).starts;
    expect(await size('disk', 'lite', idleOptions)).toMatchObject(refusal(2));
    expect(await starts()).toEqual([null, snapshot]);
    // Cloudflare takes up to a minute to refuse, so that disk isn't tried again.
    expect(await size('disk', 'lite', idleOptions)).toMatchObject(refusal(2));
    expect(await starts()).toEqual([null, snapshot]);
    // A larger one that's still too small is.
    expect(await size('disk', 'basic', idleOptions)).toMatchObject(refusal(4));
    expect(await starts()).toEqual([null, snapshot, snapshot]);
    // Leaving the size out can't lose them either.
    expect(await size('disk', undefined, idleOptions)).toMatchObject(refusal(2));
    await size('disk', 'standard-1', idleOptions);
    expect(await starts()).toEqual([null, snapshot, snapshot, snapshot]);
  });

  it('starts empty on a smaller disk once the app destroys the sandbox', async () => {
    await size('emptied', 'standard-1', idleOptions);
    const { snapshot } = (await call('/idle/emptied')) as { snapshot: string };
    await call(`/need-disk/emptied/${snapshot},5000`);
    expect(await size('emptied', 'lite', idleOptions)).toMatchObject({
      name: 'SandboxUnavailableError',
    });
    await call('/destroy/emptied');
    expect(await size('emptied', 'lite', idleOptions)).toMatchObject({
      sizes: ['standard-1', 'lite', 'lite'],
    });
  });

  it('says when a snapshot the app asked for needs a larger disk', async () => {
    const { id } = (await call('/snapshot/large-source')) as { id: string };
    await call(`/need-disk/large-source/${id},5000`);
    expect(await size('large-copy', 'lite', { snapshot: id })).toMatchObject({
      name: 'SandboxUnavailableError',
      message: 'This snapshot needs more than 2 GB of disk. Ask for a larger instanceType.',
    });
    expect(await size('large-copy', 'standard-1', { snapshot: id })).toMatchObject({
      sizes: ['lite', 'standard-1'],
    });
  });

  it('gives the app the reason Cloudflare refuses a size', async () => {
    await call('/max/none');
    try {
      expect(await size('too-large', { vcpu: 9, memoryMib: 1024, diskMb: 4000 })).toMatchObject({
        name: 'SandboxLimitError',
        reason: 'instance_type',
        message: 'Container exceeds account limits (vcpu: 9 requested, no more than 8)',
      });
      expect(await size('too-large', 'basic')).toMatchObject({
        sizes: [expect.anything(), 'basic'],
      });
    } finally {
      await call('/max/standard-4');
    }
  });

  it('starts again while the last stop finishes', async () => {
    // Cloudflare says a container isn't running before destroy() is done.
    await size('restarted', 'basic', { inactivityTimeoutMs: 1 });
    const stop = call('/idle/restarted');
    await call('/until-stopped/restarted');
    expect(await size('restarted', 'standard-1', { inactivityTimeoutMs: 1 })).toMatchObject({
      sizes: ['basic', 'standard-1'],
    });
    await stop;
    expect(await call('/record/restarted')).toMatchObject({ running: true });
  });

  it('never restores files that a destroy() in progress discards', async () => {
    await size('discarding', 'basic', idleOptions);
    await call('/idle/discarding');
    await size('discarding', 'basic', idleOptions);
    const destroyed = call('/destroy/discarding');
    await call('/until-stopped/discarding');
    await size('discarding', 'basic', idleOptions);
    await destroyed;
    const { starts } = (await call('/record/discarding')) as { starts: Array<string | null> };
    expect(starts).toEqual([null, expect.any(String), null]);
  });

  it('starts at one size when the app asks for another during a failed restore', async () => {
    await size('resize-during-start', 'standard-1', idleOptions);
    const { snapshot } = (await call('/idle/resize-during-start')) as { snapshot: string };
    await call(`/break/resize-during-start/${snapshot}`);
    expect(await size('resize-during-start', 'basic', idleOptions)).toMatchObject({
      sizes: ['standard-1', 'basic', 'basic'],
    });
  });

  it('writes only what it needs for an app that picks no size', async () => {
    expect(await call('/plain/no-options')).toEqual({
      __voidSandboxActivity: 1,
      ...(target === 'managed' && { __voidSandboxLease: 3 }),
    });
  });

  describe('images', () => {
    const one = 'registry.example/app@sha256:1';
    const python = 'registry.example/python@sha256:1';
    const python2 = 'registry.example/python@sha256:2';
    const listed = { default: one, python, browser: 'registry.example/browser@sha256:1' };
    type ImageRun = {
      images: Array<string | null>;
      starts: Array<string | null>;
      snapshot?: string;
      error?: { name: string; message: string };
    };
    const post = async <Reply>(path: string, body: object) =>
      (await request(path, { method: 'POST', body: JSON.stringify(body) })).json<Reply>();
    const run = (id: string, options: object = {}) => post<ImageRun>(`/run/${id}`, options);
    const deploy = (images: Record<string, string>) => post('/deploy/deployer', images);
    const idle = async (id: string) =>
      ((await call(`/idle/${id}`)) as { snapshot: string }).snapshot;
    beforeEach(async () => {
      await deploy(listed);
    });
    afterAll(async () => {
      await deploy({ default: one });
    });

    it('starts from the image the code names, and keeps it until the sandbox stops', async () => {
      expect(await run('named', { image: 'python' })).toMatchObject({ images: [python] });
      expect(await run('named', { image: 'default' })).toMatchObject({ images: [python] });
      await call('/crash/named');
      expect(await run('named', { image: 'default' })).toMatchObject({ images: [python, one] });
      await call('/crash/named');
      expect(await run('named')).toMatchObject({ images: [python, one, one] });
    });

    it('writes nothing about images for an app that lists none', async () => {
      await deploy({ default: one });
      await run('unlisted', { snapshotOnIdle: true });
      expect(await call('/started/unlisted')).toEqual({
        image: one,
        instance: 'lite',
        enableInternet: false,
      });
      await idle('unlisted');
      const keys = (await call('/keys/unlisted')) as Array<string>;
      expect(keys).not.toContain('__voidSandboxImage');
      expect(await call('/pointer/unlisted')).toEqual({ id: expect.any(String) });
    });

    it('refuses an unknown name before anything starts', async () => {
      expect(await run('unknown', { image: 'pyton' })).toEqual({
        images: [],
        starts: [],
        error: {
          name: 'TypeError',
          message:
            'Unknown Sandbox image "pyton". This deployment lists default, browser and python. Add it to sandbox.images in void.config.ts.',
        },
      });
      for (const image of ['', 'constructor', '__proto__', 'Default']) {
        expect(await run('unknown', { image })).toMatchObject({
          images: [],
          error: { name: 'TypeError' },
        });
      }
      await deploy({ default: one });
      const { error } = await run('unknown', { image: 'python' });
      expect(error?.message).toContain('This deployment lists default. Add it');
    });

    it('refuses an image together with a snapshot', async () => {
      expect(await run('both', { image: 'python', snapshot: 'snap-1' })).toEqual({
        images: [],
        starts: [],
        error: {
          name: 'TypeError',
          message:
            'Pass either image or snapshot to getSandbox(), not both. A snapshot already has its image.',
        },
      });
    });

    it('refuses a name that a deploy removed before the start', async () => {
      const { images, error } = await run('removed', {
        image: 'python',
        then: { deploy: { default: one } },
      });
      expect(images).toEqual([]);
      expect(error).toMatchObject({
        name: 'TypeError',
        message: expect.stringContaining('Unknown Sandbox image "python"'),
      });
      // The sandbox itself still works.
      expect(await run('removed')).toMatchObject({ images: [one] });
    });

    it.each(['switch', 'switch-restarted'])(
      'keeps saved files while the app uses another image (%s)',
      async (id) => {
        await run(id, { image: 'python', snapshotOnIdle: true });
        if (id.endsWith('restarted')) {
          await call(`/restart/${id}`);
        }
        const snapshot = await idle(id);
        await run(id, { snapshotOnIdle: true });
        await call(`/crash/${id}`);
        const { starts, images } = await run(id, { image: 'python', snapshotOnIdle: true });
        expect(starts.slice(-2)).toEqual([null, snapshot]);
        expect(images.slice(-2)).toEqual([one, null]);
        // The next idle stop on another image replaces them.
        await call(`/crash/${id}`);
        await run(id, { snapshotOnIdle: true });
        const other = await idle(id);
        const after = await run(id, { snapshotOnIdle: true });
        expect(after.starts.at(-1)).toBe(other);
      },
    );

    it('brings saved files back after any deploy, for the image they came from', async () => {
      await run('redeployed', { image: 'python', snapshotOnIdle: true });
      await run('redeployed-default', { snapshotOnIdle: true });
      const newer = { ...listed, default: 'registry.example/app@sha256:2', python: python2 };
      await deploy(newer);
      // Taken after the deploy, from containers that started before it.
      const named = await idle('redeployed');
      const base = await idle('redeployed-default');
      expect(await run('redeployed', { image: 'python', snapshotOnIdle: true })).toMatchObject({
        starts: [null, named],
      });
      expect(await run('redeployed-default', { snapshotOnIdle: true })).toMatchObject({
        starts: [null, base],
      });
      // And again from the snapshot of a restored container.
      const again = await idle('redeployed');
      expect(await run('redeployed', { image: 'python', snapshotOnIdle: true })).toMatchObject({
        starts: [null, named, again],
      });
      // destroy() ends it: the next start is from the new image.
      await size('redeployed', undefined, { destroy: true });
      const fresh = await run('redeployed', { image: 'python', snapshotOnIdle: true });
      expect(fresh.starts.at(-1)).toBeNull();
      expect(fresh.images.at(-1)).toBe(python2);
    });

    it('starts the app’s own snapshot after a deploy changed or removed its image', async () => {
      const { snapshot } = await run('own', { image: 'python', then: 'snapshot' });
      const { snapshot: base } = await run('own-default', { then: 'snapshot' });
      await deploy({ ...listed, default: 'registry.example/app@sha256:2', python: python2 });
      expect(await run('own-copy', { snapshot })).toMatchObject({ starts: [snapshot] });
      expect(await run('own-default-copy', { snapshot: base })).toMatchObject({ starts: [base] });
      await deploy({ default: one });
      expect(await run('own-removed', { snapshot })).toMatchObject({ starts: [snapshot] });
      // The name itself is gone.
      const { error } = await run('own-removed-name', { image: 'python' });
      expect(error?.message).toContain('Unknown Sandbox image "python"');
    });

    it('starts from the image the code names when the saved files are gone', async () => {
      await run('gone-files', { image: 'python', snapshotOnIdle: true });
      const snapshot = await idle('gone-files');
      await call(`/break/gone-files/${snapshot}`);
      const python1 = { image: 'python', snapshotOnIdle: true } as const;
      expect(await run('gone-files', python1)).toMatchObject({
        starts: [null, snapshot, null],
        images: [python, null, python],
      });
      expect(await call(`/has/gone-files/${snapshot}`)).toBe(false);
    });

    it('keeps the default’s files from another image, also those saved before there were several', async () => {
      await run('older-pointer', { snapshotOnIdle: true });
      const snapshot = await idle('older-pointer');
      await run('older-pointer', { image: 'python', snapshotOnIdle: true });
      await call('/crash/older-pointer');
      expect(await run('older-pointer', { snapshotOnIdle: true })).toMatchObject({
        starts: [null, null, snapshot],
      });
    });

    it('restores a snapshot of a named image without naming it', async () => {
      const { snapshot } = await run('python-source', { image: 'python', then: 'snapshot' });
      expect(snapshot).toBeDefined();
      expect(await run('python-copy', { snapshot })).toMatchObject({ starts: [snapshot] });
    });

    it.runIf(target === 'managed')(
      'records each snapshot with the image it came from, and never takes another project’s',
      async () => {
        const records = async () =>
          (await call('/recorded/any')) as Array<[id: string, image: string]>;
        await run('recorded', { image: 'python' });
        await deploy({ ...listed, python: python2 });
        // The container started before the deploy, so these are the old image's files.
        const { snapshot: old } = await run('recorded', { image: 'python', then: 'snapshot' });
        expect(await records()).toContainEqual([old, python]);
        // A sandbox restored from it, without naming an image, still has that image.
        const { snapshot: copy } = await run('recorded-copy', { snapshot: old, then: 'snapshot' });
        expect(await records()).toContainEqual([copy, python]);
        const { error, starts } = await run('recorded-other', { snapshot: 'another-project' });
        expect(error?.name).toBe('SandboxUnavailableError');
        expect(starts).toEqual([]);
      },
    );
  });

  it.runIf(target === 'managed')("refuses a size over the plan's limit", async () => {
    try {
      await call('/max/standard-2');
      expect(await size('over', 'standard-4')).toEqual({
        name: 'SandboxLimitError',
        reason: 'instance_type',
        message: 'This Sandbox asks for standard-4, and the plan allows up to standard-2.',
        sizes: [],
      });
      const over = { vcpu: 1, memoryMib: 6145, diskMb: 12_000 };
      expect(await size('over', over)).toMatchObject({
        message:
          'This Sandbox asks for 1 vCPU, 6145 MiB, 12 GB, and the plan allows up to standard-2.',
        sizes: [],
      });
      // The app can catch it and try a smaller size, up to exactly the limit.
      const at = { ...over, memoryMib: 6144 };
      expect(await size('over', at)).toMatchObject({ sizes: [at] });
    } finally {
      await call('/max/standard-4');
    }
  });

  it.runIf(target === 'managed')('stops a larger sandbox when the limit is lowered', async () => {
    try {
      expect(await size('lowered', 'standard-2', { waits: true })).toEqual({
        running: false,
        name: 'SandboxLimitError',
        reason: 'instance_type',
        message: 'This Sandbox asks for standard-2, and the plan allows up to standard-1.',
      });
      // A sandbox at the limit keeps running.
      await size('at-limit', 'standard-1');
      expect(await call('/check/at-limit')).toBe(true);
    } finally {
      await call('/max/standard-4');
    }
  });

  it('starts from a new snapshot option instead of the idle snapshot of the old one', async () => {
    const first = (await call('/snapshot/reseed-a')) as { id: string };
    const second = (await call('/snapshot/reseed-b')) as { id: string };
    await call(`/idle-run/reseed/${first.id}`);
    const { snapshot } = (await call('/idle/reseed')) as { snapshot: string };
    expect(await call(`/idle-run/reseed/${second.id}`)).toEqual({
      starts: [first.id, second.id],
      running: true,
    });
    // Kept until the next idle stop replaces it.
    expect(await call(`/has/reseed/${snapshot}`)).toBe(target === 'managed');
  });

  it('starts from a snapshot option that changed while the sandbox ran', async () => {
    const first = (await call('/snapshot/running-a')) as { id: string };
    const second = (await call('/snapshot/running-b')) as { id: string };
    await call(`/idle-run/running-reseed/${first.id}`);
    // The running container keeps the old files; its idle snapshot does too.
    expect(await call(`/idle-run/running-reseed/${second.id}`)).toEqual({
      starts: [first.id],
      running: true,
    });
    await call('/idle/running-reseed');
    expect(await call(`/idle-run/running-reseed/${second.id}`)).toEqual({
      starts: [first.id, second.id],
      running: true,
    });
  });

  it('keeps the original seed when the snapshot option changes during authorization', async () => {
    const seed = (await call('/snapshot/authorizing-source')) as { id: string };
    await call(`/idle-run/change-during-start/${seed.id}`);
    await call('/idle/change-during-start');
    expect(await call('/idle-run/change-during-start')).toEqual({
      starts: [seed.id, null],
      running: true,
    });
  });

  it('keeps the idle snapshot across a call that passes no snapshot option', async () => {
    const seed = (await call('/snapshot/kept-source')) as { id: string };
    await call(`/idle-run/kept/${seed.id}`);
    const { snapshot } = (await call('/idle/kept')) as { snapshot: string };
    await call('/idle-options/kept');
    expect(await call(`/idle-run/kept/${seed.id}`)).toEqual({
      starts: [seed.id, snapshot],
      running: true,
    });
  });

  it('keeps the idle snapshot when initialization fails after it restored', async () => {
    await call('/idle-run/flaky');
    const { snapshot } = (await call('/idle/flaky')) as { snapshot: string };
    await call('/fail-init/flaky');
    expect(await call('/idle-run/flaky')).toMatchObject({
      error: expect.any(String),
      starts: [null, snapshot],
      running: false,
    });
    // The next request retries the same snapshot.
    expect(await call('/idle-run/flaky')).toEqual({
      starts: [null, snapshot, snapshot],
      running: true,
    });
    expect(await call(`/has/flaky/${snapshot}`)).toBe(target === 'managed');
  });

  it('keeps the saved files when Cloudflare has no capacity', async () => {
    await call('/idle-run/outage');
    const { snapshot } = (await call('/idle/outage')) as { snapshot: string };
    await call('/down/outage/on');
    expect(await size('outage', 'lite', idleOptions)).toMatchObject({
      name: 'SandboxUnavailableError',
      message:
        'No host had capacity for this container; a smaller disk or image may fit, or try again later',
    });
    // It doesn't try to start without them.
    await call('/down/outage/off');
    expect(await call('/idle-run/outage')).toEqual({
      starts: [null, snapshot, snapshot],
      running: true,
    });
  });

  it('keeps running when the app uses the sandbox while its idle snapshot is taken', async () => {
    const { running, taken } = (await call('/idle-busy/busy-idle')) as {
      running: boolean;
      taken: number;
    };
    expect(running).toBe(true);
    // The snapshot is kept for the stop that comes later.
    expect(await call(`/has/busy-idle/snap-${taken}`)).toBe(target === 'managed');
  });

  it('defers the idle stop when a command finishes after the snapshot was taken', async () => {
    await call('/idle-run/write-during-snapshot');
    expect(await call('/idle/write-during-snapshot')).toMatchObject({ running: true });
    const { running, snapshot } = (await call('/idle/write-during-snapshot')) as {
      running: boolean;
      snapshot: string;
    };
    expect(running).toBe(false);
    expect(await call('/idle-run/write-during-snapshot')).toEqual({
      starts: [null, snapshot],
      running: true,
    });
  });

  it('takes and stores no idle snapshot without snapshotOnIdle', async () => {
    const result = (await call('/idle-off/plain-idle')) as {
      running: boolean;
      starts: Array<string | null>;
      taken: number;
      keys: Array<string>;
    };
    expect(result).toMatchObject({ running: false, starts: [null, null], taken: 0 });
    expect(result.keys.filter((key) => /Snapshot|Seed|Discard/.test(key))).toEqual([]);
  });
});

// One controller serves every deployment of a project, so apps built with an
// older SDK call the current controller.
it('serves the void 1.17 Sandbox client', async () => {
  const response = await runtime.dispatchFetch('http://legacy.test/legacy/old-client');
  expect(await response.json()).toEqual({
    exitCode: 0,
    streamed: 400,
    written: 3,
    running: true,
    stopped: false,
  });
});

beforeAll(async () => {
  await writeFile(
    join(temporary, 'stub.ts'),
    `
// The container both targets drive. Module state is per isolate.
// A container outlives a restart of its Durable Object, so whether it runs
// is kept here rather than on the object.
import { sandboxSize } from ${source('packages/deploy-core/src/sandbox-size.ts')};
const instanceVcpu = (instance) => sandboxSize(instance).vcpu;
export const platform = {
  max: 'standard-4', needsDisk: new Map(),
  // What the live deployment lists.
  images: { default: 'registry.example/app@sha256:1' },
  snapshots: new Map(), taken: 0, broken: new Set(), running: new Set(), failInit: new Set(), down: new Set(),
};
const exited = (code) => ({
  pid: 1, stdin: null, stdout: null, stderr: null, exitCode: Promise.resolve(code),
  output: async () => ({ exitCode: code, stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0) }),
  kill() {}, resize() {},
});
export function stubbed(Base, envFor = (env) => env) {
  return class extends Base {
    starts = [];
    sizes = [];
    startImages = [];
    closes = [];
    writes = {};
    timeouts = 0;
    #booted;
    #sockets = new Set();
    #exits = new Set();
    #refusal;
    #native = {
      running: false,
      // A snapshot that no longer restores, as after an image change, never
      // comes up: the container stops, and exec finds nothing running.
      start: (options) => {
        this.#booted = options.containerSnapshot?.id;
        this.starts.push(this.#booted ?? null);
        this.sizes.push(options.instance);
        this.startImages.push(options.image ?? null);
        this.lastStart = options;
        const diskMb = sandboxSize(options.instance).diskMb;
        const fits = diskMb >= (platform.needsDisk.get(this.#booted) ?? 0);
        // A sandbox whose containers can't start at all, as in an outage.
        // What Cloudflare says, which only monitor() tells.
        this.#refusal = instanceVcpu(options.instance) > 8
          ? 'Container exceeds account limits (vcpu: ' + instanceVcpu(options.instance) + ' requested, no more than 8)'
          : platform.down.has(this.ctx.id.name)
            ? 'No host had capacity for this container; a smaller disk or image may fit, or try again later'
            : platform.broken.has(this.#booted)
              ? 'Snapshot "' + this.#booted + '" was not found.'
              : fits ? undefined : 'Container disk too small for this snapshot';
        this.#native.running = this.#refusal === undefined;
      },
      // It settles after the container stopped, too.
      monitor: async () => {
        if (this.#refusal) throw new Error(this.#refusal);
        if (this.#native.running) throw new Error('A pending monitor() would keep this object in memory.');
      },
      // Stopping a container kills its processes and drops its TCP connections.
      // It says it isn't running before that's done.
      destroy: async () => {
        this.#native.running = false;
        if (/^(restarted|discarding)$/.test(this.ctx.id.name)) await new Promise((resolve) => setTimeout(resolve, 100));
        if (this.#native.running) throw new Error('A start did not wait for this stop.');
        for (const exit of this.#exits) exit(137);
        this.#exits.clear();
        for (const socket of this.#sockets) socket.close(1011, 'stopped');
        this.#sockets.clear();
      },
      setInactivityTimeout: async () => { this.timeouts++; },
      snapshotContainer: async ({ name } = {}) => {
        // A slow snapshot: the app can use the sandbox while it's taken.
        if (this.ctx.id.name?.startsWith('busy')) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return { id: 'snap-' + ++platform.taken, size: 1024, ...(name && { name }) };
      },
      exec: async (argv) => {
        if (!this.#native.running) throw new Error('The container has not been started');
        // Initialization fails once in a container that came up.
        if (argv[0] === 'sh' && platform.failInit.delete(this.ctx.id.name)) return exited(1);
        // A slow boot: initialization outlasts an alarm.
        if (argv[0] === 'sh' && this.ctx.id.name?.startsWith('slow')) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (argv[0] === 'stream') {
          let sent = 0;
          const stdout = new ReadableStream({
            pull(controller) {
              if (sent === 400) controller.close();
              else { sent++; controller.enqueue(new TextEncoder().encode('x')); }
            },
          }, { highWaterMark: 0 });
          return { ...exited(0), pid: 4, stdout };
        }
        if (argv[0] === 'cat') {
          let resolve;
          const exitCode = new Promise((done) => { resolve = done; });
          let bytes = 0;
          const stdin = new WritableStream({
            write(chunk) { bytes += chunk.byteLength; },
            close() { resolve(bytes); },
          });
          return { ...exited(0), pid: 5, stdin, exitCode };
        }
        if (argv[0] === 'sleep') {
          return { ...exited(0), pid: 2, exitCode: new Promise((exit) => this.#exits.add(exit)) };
        }
        if (argv[0] === 'chatty') {
          // Logs forever and never exits.
          let timer;
          const stdout = new ReadableStream({
            start(controller) {
              timer = setInterval(() => controller.enqueue(new TextEncoder().encode('log\\n')), 10);
            },
            cancel() { clearInterval(timer); },
          });
          return { ...exited(0), pid: 3, stdout, exitCode: new Promise(() => {}) };
        }
        return exited(0);
      },
      // A container port: echoes WebSocket messages, or floods them on 9000.
      getTcpPort: (port) => ({
        fetch: async () => {
          const [client, server] = Object.values(new WebSocketPair());
          server.accept();
          // 9000 floods binary messages; 9001 sends five 8 MiB ASCII messages.
          if (port === 9000 || port === 9001) {
            server.addEventListener('close', (event) => this.closes.push(event.code));
            const [chunk, count] =
              port === 9000 ? [new Uint8Array(1024 * 1024), 64] : ['x'.repeat(8 * 1024 * 1024), 5];
            void (async () => {
              for (let index = 0; index < count && server.readyState === 1; index++) {
                server.send(chunk);
                await new Promise((resolve) => setTimeout(resolve, 1));
              }
            })();
            return new Response(null, { status: 101, webSocket: client });
          }
          server.send('ready ' + this.ctx.id.name + ':' + port);
          this.#sockets.add(server);
          server.addEventListener('message', (event) => {
            if (event.data === 'quit') { this.#sockets.delete(server); server.close(4001, 'quit'); }
            else server.send('echo ' + event.data);
          });
          server.addEventListener('close', (event) => {
            this.#sockets.delete(server);
            server.close(event.code, 'bye');
          });
          return new Response(null, { status: 101, webSocket: client });
        },
      }),
    };
    constructor(ctx, env) {
      super(ctx, envFor(env));
      Object.defineProperty(this.#native, 'images', { get: () => platform.images });
      Object.defineProperty(this.#native, 'running', {
        get: () => platform.running.has(ctx.id.name),
        set: (running) => platform.running[running ? 'add' : 'delete'](ctx.id.name),
      });
      const put = ctx.storage.put.bind(ctx.storage);
      ctx.storage.put = (key, value) => {
        this.writes[key] = (this.writes[key] ?? 0) + 1;
        return put(key, value);
      };
    }
    get container() { return this.#native; }
    async allowSnapshot(id) {
      if (this.ctx.id.name === 'change-during-start') {
        // Another getSandbox() clears the seed while this start waits for authorization.
        await this.configure({ inactivityTimeoutMs: 1, snapshotOnIdle: true });
      }
      if (this.ctx.id.name === 'resize-during-start') {
        const instanceType = 'standard-4';
        await this.configure({ inactivityTimeoutMs: 1, snapshotOnIdle: true, instanceType });
      }
      return super.allowSnapshot(id);
    }
    async takeSnapshot(options, replaces) {
      const snapshot = await super.takeSnapshot(options, replaces);
      if (this.ctx.id.name === 'write-during-snapshot' && !replaces) {
        // The write misses this snapshot and the sandbox goes idle again before the alarm resumes.
        await this.invoke('exec', [['touch', 'new-file']]);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return snapshot;
    }
    async check() { await this.alarm(); return this.invoke('running', []); }
    async checkAt(time) {
      const now = Date.now;
      try {
        Date.now = () => time;
        return await this.check();
      } finally {
        Date.now = now;
      }
    }
    async idle() {
      // The alarm stops a sandbox only once its inactivity timeout has passed,
      // and the Workers clock only moves across I/O: let that time pass first.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await this.alarm();
      return { running: this.#native.running, snapshot: 'snap-' + platform.taken };
    }
    // A snapshot that only restores onto a disk of at least this many MB.
    needDisk(id, diskMb) { platform.needsDisk.set(id, diskMb); }
    crash() { this.#native.running = false; }
    // As a deploy that changes the list, on a platform or natively.
    deploy(images) { platform.images = images; }
    recorded() { return [...platform.snapshots]; }
    imagesSeen() { return this.startImages; }
    started() { return this.lastStart; }
    idlePointer() { return this.ctx.storage.get('__voidSandboxIdleSnapshot'); }
    sizesSeen() { return this.sizes; }
    record() { return { starts: this.starts, running: this.#native.running }; }
    counts() { return { options: this.writes.__voidSandboxOptions ?? 0, timeouts: this.timeouts }; }
    totalWrites() { return Object.values(this.writes).reduce((sum, count) => sum + count, 0); }
    writeCounts() { return this.writes; }
    writtenKeys() { return Object.keys(this.writes); }
    snapshotsTaken() { return platform.taken; }
    failInitialization() { platform.failInit.add(this.ctx.id.name); }
    setDown(down) { platform.down[down ? 'add' : 'delete'](this.ctx.id.name); }
    closesSeen() { return this.closes; }
    breakSnapshot(id) { platform.broken.add(id); }
    // As a redeploy or runtime restart does: memory, and every hold, is lost.
    restart() { this.ctx.abort('restart'); }
    // Managed only: whether the platform still records the snapshot.
    hasSnapshot(id) { return platform.snapshots.has(id); }
  };
}
`,
  );
  await writeFile(
    join(temporary, 'handler.ts'),
    `
import { getSandbox } from ${source('packages/void/src/runtime/sandbox/index.ts')};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function handle(request, env) {
  const [, route, id, value] = new URL(request.url).pathname.split('/');
  // Test-only methods on the sandbox: on the Durable Object natively, or
  // through the controller's service on a managed platform.
  const probe = env.__VOID_SANDBOX
    ? new Proxy({}, { get: (_, method) => (...args) => env.__VOID_SANDBOX[method](id, ...args) })
    : env.SANDBOX.getByName(id);
  if (route === 'check') return Response.json(await probe.check());
  // What one run of an app that passes no options writes.
  if (route === 'plain') {
    const sandbox = await getSandbox(id);
    await sandbox.run(['true']);
    return Response.json(await probe.writeCounts());
  }
  if (route === 'record') return Response.json(await probe.record());
  if (route === 'deploy') {
    return Response.json((await probe.deploy(await request.json())) ?? null);
  }
  if (route === 'started') return Response.json(await probe.started());
  if (route === 'recorded') return Response.json(await probe.recorded());
  if (route === 'keys') return Response.json(await probe.writtenKeys());
  if (route === 'pointer') return Response.json(await probe.idlePointer());
  if (route === 'restart') {
    await probe.restart().catch(() => {});
    return Response.json(null);
  }
  // Runs a command with the options in the body. Reports each start's image, and its snapshot.
  if (route === 'run') {
    const { then, ...options } = await request.json();
    const failure = ({ name, message }) => ({ name, message });
    let error;
    let snapshot;
    try {
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 1, ...options });
      if (then?.deploy) await probe.deploy(then.deploy);
      if (then === 'snapshot') snapshot = (await sandbox.snapshot()).id;
      else await sandbox.run(['true']);
    } catch (thrown) {
      error = failure(thrown);
    }
    return Response.json({
      images: await probe.imagesSeen(),
      starts: (await probe.record()).starts,
      ...(snapshot && { snapshot }),
      ...(error && { error }),
    });
  }
  if (route === 'destroy') {
    await (await getSandbox(id)).destroy();
    return Response.json(null);
  }
  if (route === 'until-stopped') {
    while ((await probe.record()).running) await wait(5);
    return Response.json(null);
  }
  if (route === 'crash') return Response.json((await probe.crash()) ?? null);
  if (route === 'need-disk') {
    const [snapshot, diskMb] = value.split(',');
    return Response.json((await probe.needDisk(snapshot, Number(diskMb))) ?? null);
  }
  // Runs a command at the size in the body, and reports how each start was sized.
  if (route === 'size') {
    const { instanceType, waits, ...options } = await request.json();
    try {
      const sandbox = await getSandbox(id, { inactivityTimeoutMs: 60000, instanceType, ...options });
      if (waits) {
        const process = await sandbox.exec(['sleep', 'infinity']);
        const exit = process.exitCode.then(() => null, (error) => error);
        await env.__VOID_SANDBOX.setMax('standard-1');
        const running = await probe.check();
        const { name, reason, message } = await exit;
        return Response.json({ running, name, reason, message });
      }
      await sandbox.run(['true']);
      if (value === 'destroy') await sandbox.destroy();
      return Response.json({ sizes: await probe.sizesSeen(), writes: (await probe.counts()).options });
    } catch (error) {
      const { name, reason, message } = error;
      return Response.json({ name, reason, message, sizes: await probe.sizesSeen() });
    }
  }
  if (route === 'max') return Response.json((await env.__VOID_SANDBOX?.setMax(id)) ?? null);
  if (route === 'idle') return Response.json(await probe.idle());
  if (route === 'break') return Response.json((await probe.breakSnapshot(value)) ?? null);
  if (route === 'has') return Response.json(await probe.hasSnapshot(value));
  if (route === 'alarm') {
    const before = await probe.totalWrites();
    const running = await probe.check();
    return Response.json({ running, writes: (await probe.totalWrites()) - before });
  }
  if (route === 'stdout' || route === 'stdin') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 60000 });
    await sandbox.run(['true']);
    // Workers clocks advance only across I/O: keep the stream's use from
    // landing in the same millisecond as the start.
    await wait(5);
    const before = await probe.totalWrites();
    let result;
    if (route === 'stdout') {
      const process = await sandbox.exec(['stream']);
      result = (await new Response(process.stdout).text()).length;
    } else {
      const process = await sandbox.exec(['cat'], { stdin: 'pipe' });
      const writer = process.stdin.getWriter();
      for (let index = 0; index < 400; index++) await writer.write(new Uint8Array([1]));
      await writer.close();
      result = await process.exitCode;
    }
    return Response.json({ result, writes: (await probe.totalWrites()) - before });
  }
  if (route === 'outlast') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 100 });
    const process = await sandbox.exec(['sleep', 'infinity']);
    const exit = process.exitCode.catch(() => {});
    // The wait holds the sandbox past its timeout, across an alarm.
    await wait(150);
    // A slow Durable Object restart can itself take longer than the idle timeout.
    // Run the second alarm just after the first, before a new idle period can expire.
    const heartbeat = Date.now();
    await probe.checkAt(heartbeat);
    await probe.restart().catch(() => {});
    void exit;
    // A native stub that saw the restart is broken; a new one reaches the new object.
    const after = env.__VOID_SANDBOX ? probe : env.SANDBOX.getByName(id);
    return Response.json(await after.checkAt(heartbeat + 1));
  }
  if (route === 'waiting') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 50 });
    const process = await sandbox.exec(['sleep', 'infinity']);
    const exit = process.exitCode.catch(() => {});
    await wait(150);
    const running = await probe.check();
    void exit;
    return Response.json(running);
  }
  if (route === 'abandon') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 50 });
    const process = await sandbox.exec(['sleep', 'infinity']);
    // Start waiting for the exit code, then return without awaiting it.
    void process.exitCode.catch(() => {});
    return Response.json(process.pid);
  }
  if (route === 'unread') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 50 });
    await sandbox.exec(['chatty']);
    // Keep this request, and its unread stdout, open past the idle deadline.
    await wait(150);
    return Response.json(await probe.check());
  }
  if (route === 'reading') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 50 });
    const process = await sandbox.exec(['chatty']);
    // Read the logs as they arrive, past the idle deadline, without waiting
    // for the process to exit.
    const reader = process.stdout.getReader();
    const until = Date.now() + 150;
    let chunks = 0;
    while (Date.now() < until) {
      await reader.read();
      chunks++;
    }
    const running = await probe.check();
    await reader.cancel();
    return Response.json({ read: chunks > 5, running });
  }
  if (route === 'ws') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 50 });
    return sandbox.fetch(8080, request);
  }
  if (route === 'stall') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 50 });
    // Takes the socket but never reads it.
    const upgrade = new Request('http://sandbox/stall', { headers: { upgrade: 'websocket' } });
    const response = await sandbox.fetch(value === 'text' ? 9001 : 9000, upgrade);
    await wait(300);
    return Response.json({
      status: response.status,
      closes: await probe.closesSeen(),
      running: await probe.check(),
    });
  }
  if (route === 'repeat') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 60000, labels: { a: '1' } });
    await sandbox.run(['true']);
    const before = await probe.counts();
    for (let index = 0; index < 4; index++) {
      await getSandbox(id, { labels: { a: '1' }, inactivityTimeoutMs: 60000 });
    }
    const same = await probe.counts();
    await getSandbox(id, { inactivityTimeoutMs: 120000, labels: { a: '1' } });
    const changed = await probe.counts();
    const diff = (a, b) => ({ options: b.options - a.options, timeouts: b.timeouts - a.timeouts });
    return Response.json({ same: diff(before, same), changed: diff(same, changed) });
  }
  if (route === 'snapshot') {
    const sandbox = await getSandbox(id);
    return Response.json(await sandbox.snapshot({ name: 'base' }));
  }
  if (route === 'restore') {
    const sandbox = await getSandbox(id, { snapshot: value });
    await sandbox.run(['true']);
    return Response.json(await probe.record());
  }
  if (route === 'slow') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 60000 });
    const run = sandbox.run(['true']).then((result) => result.exitCode, (error) => error.name);
    await wait(50);
    // The heartbeat alarm fires while the container is still starting.
    await probe.check();
    return Response.json({ result: await run, running: (await probe.record()).running });
  }
  if (route === 'restore-error') {
    const sandbox = await getSandbox(id, { snapshot: value });
    try {
      await sandbox.run(['true']);
      return Response.json(null);
    } catch (error) {
      return Response.json({ name: error.name, running: (await probe.record()).running });
    }
  }
  if (route === 'idle-run') {
    const sandbox = await getSandbox(id, {
      inactivityTimeoutMs: 1,
      snapshotOnIdle: true,
      ...(value && { snapshot: value }),
    });
    try {
      await sandbox.run(['true']);
    } catch (error) {
      return Response.json({ error: error.name, ...(await probe.record()) });
    }
    return Response.json(await probe.record());
  }
  // A call site that passes other options, without running anything.
  if (route === 'idle-options') {
    await getSandbox(id, { inactivityTimeoutMs: 1, snapshotOnIdle: true });
    return Response.json(null);
  }
  if (route === 'fail-init') return Response.json((await probe.failInitialization()) ?? null);
  if (route === 'down') return Response.json((await probe.setDown(value === 'on')) ?? null);
  if (route === 'idle-busy') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 1, snapshotOnIdle: true });
    await sandbox.run(['true']);
    const idle = probe.idle();
    await wait(50);
    // The app starts work, and waits for it, while the snapshot is taken.
    const process = await sandbox.exec(['sleep', 'infinity']);
    const exit = process.exitCode.catch(() => {});
    const { running } = await idle;
    void exit;
    return Response.json({ running, taken: await probe.snapshotsTaken() });
  }
  if (route === 'idle-off') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 1 });
    const before = await probe.snapshotsTaken();
    await sandbox.run(['true']);
    const { running } = await probe.idle();
    await getSandbox(id, { inactivityTimeoutMs: 1 }).then((again) => again.run(['true']));
    return Response.json({
      running,
      starts: (await probe.record()).starts,
      taken: (await probe.snapshotsTaken()) - before,
      keys: await probe.writtenKeys(),
    });
  }
  return new Response('Not found', { status: 404 });
}
`,
  );
  // A native app: the generated Worker exports the SDK's Durable Object class.
  await writeFile(
    join(temporary, 'native.ts'),
    `
import { VoidPlatformSandbox } from ${source('packages/void/src/runtime/sandbox/index.ts')};
import { stubbed } from './stub.ts';
import { handle } from './handler.ts';
export class SandboxV1 extends stubbed(VoidPlatformSandbox) {}
export default { fetch: handle };
`,
  );
  // A managed app and its platform controller, which admits every run and
  // keeps snapshot records in memory.
  await writeFile(
    join(temporary, 'controller.ts'),
    `
import { SandboxService as Service, SandboxController } from ${source('platform/packages/api/src/sandbox-controller-runtime.ts')};
import { platform, stubbed } from './stub.ts';
import { sandboxSizeLimitError } from ${source('packages/deploy-core/src/sandbox-size.ts')};
export { default } from ${source('platform/packages/api/src/sandbox-controller-runtime.ts')};
// Applies the plan's size limit as the platform does.
const admit = (size) => {
  const message = sandboxSizeLimitError(size, platform.max);
  return message ? { ok: false, reason: 'instance_type', message } : { ok: true };
};
const control = {
  reserve: async ({ instanceType }) => admit(instanceType),
  started: async ({ reused, instanceType }) => reused ? { ok: true } : admit(instanceType),
  heartbeat: async ({ instanceType }) => admit(instanceType),
  stopped: async () => {},
  reserveSnapshot: async ({ image }) => ({ ok: true, reservation: image }),
  commitSnapshot: async ({ reservation, snapshot }) => {
    if (snapshot) platform.snapshots.set(snapshot.id, reservation);
    return { ok: true };
  },
  authorizeSnapshot: async (id) => {
    const image = platform.snapshots.get(id);
    return image ? { ok: true, image } : { ok: false, reason: 'snapshot_unavailable' };
  },
  deleteSnapshot: async (id) => ({ ok: platform.snapshots.delete(id) }),
};
export class Managed extends stubbed(SandboxController, (env) => ({
  ...env,
  __VOID_SANDBOX_CONTROL: control,
  get __VOID_SANDBOX_IMAGE() { return platform.images.default; },
  get __VOID_SANDBOX_IMAGES() {
    const { default: _, ...named } = platform.images;
    return Object.keys(named).length ? JSON.stringify(named) : undefined;
  },
})) {}
export class SandboxService extends Service {
  constructor(ctx, env) { super(ctx, { ...env, __VOID_SANDBOX_CONTROL: control }); }
  setMax(max) { platform.max = max; }
  needDisk(id, snapshot, diskMb) { return this.env.SANDBOX.getByName(id).needDisk(snapshot, diskMb); }
  writeCounts(id) { return this.env.SANDBOX.getByName(id).writeCounts(); }
  deploy(id, images) { return this.env.SANDBOX.getByName(id).deploy(images); }
  recorded(id) { return this.env.SANDBOX.getByName(id).recorded(); }
  started(id) { return this.env.SANDBOX.getByName(id).started(); }
  imagesSeen(id) { return this.env.SANDBOX.getByName(id).imagesSeen(); }
  idlePointer(id) { return this.env.SANDBOX.getByName(id).idlePointer(); }
  crash(id) { return this.env.SANDBOX.getByName(id).crash(); }
  sizesSeen(id) { return this.env.SANDBOX.getByName(id).sizesSeen(); }
  check(id) { return this.env.SANDBOX.getByName(id).check(); }
  checkAt(id, time) { return this.env.SANDBOX.getByName(id).checkAt(time); }
  idle(id) { return this.env.SANDBOX.getByName(id).idle(); }
  record(id) { return this.env.SANDBOX.getByName(id).record(); }
  counts(id) { return this.env.SANDBOX.getByName(id).counts(); }
  totalWrites(id) { return this.env.SANDBOX.getByName(id).totalWrites(); }
  closesSeen(id) { return this.env.SANDBOX.getByName(id).closesSeen(); }
  breakSnapshot(id, snapshot) { return this.env.SANDBOX.getByName(id).breakSnapshot(snapshot); }
  restart(id) { return this.env.SANDBOX.getByName(id).restart(); }
  hasSnapshot(id, snapshot) { return this.env.SANDBOX.getByName(id).hasSnapshot(snapshot); }
  writtenKeys(id) { return this.env.SANDBOX.getByName(id).writtenKeys(); }
  snapshotsTaken(id) { return this.env.SANDBOX.getByName(id).snapshotsTaken(); }
  failInitialization(id) { return this.env.SANDBOX.getByName(id).failInitialization(); }
  setDown(id, down) { return this.env.SANDBOX.getByName(id).setDown(down); }
}
`,
  );
  await writeFile(
    join(temporary, 'legacy.ts'),
    `
import { getSandbox } from ${source('platform/packages/api/test/unit/sandbox-sdk-1.17/index.ts')};
export default {
  async fetch(request) {
    const id = new URL(request.url).pathname.split('/')[2];
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 60000 });
    const { exitCode } = await sandbox.run(['true']);
    const stream = await sandbox.exec(['stream']);
    const streamed = (await new Response(stream.stdout).text()).length;
    const cat = await sandbox.exec(['cat'], { stdin: 'pipe' });
    const writer = cat.stdin.getWriter();
    await writer.write(new Uint8Array([1, 2, 3]));
    await writer.close();
    const written = await cat.exitCode;
    const running = await sandbox.running();
    await sandbox.destroy();
    return Response.json({ exitCode, streamed, written, running, stopped: await sandbox.running() });
  },
};
`,
  );
  await writeFile(
    join(temporary, 'managed.ts'),
    `
import { handle } from './handler.ts';
export default { fetch: handle };
`,
  );
  await buildSandboxWorkers(temporary, ['native', 'controller', 'managed', 'legacy']);
  // Each Worker runs on the compatibility date it deploys with: a native app on
  // Void's default, older than the one that answers WebSocket closes itself.
  const worker = {
    modules: true,
    compatibilityDate: DEFAULT_WORKER_COMPAT_DATE,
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
          name: 'native',
          scriptPath: join(temporary, 'native.mjs'),
          routes: ['native.test/*'],
          durableObjects: { SANDBOX: { className: 'SandboxV1', useSQLite: true } },
        },
        {
          ...worker,
          name: 'controller',
          // The date provisioning uploads the controller with.
          compatibilityDate: SANDBOX_CONTROLLER_COMPATIBILITY_DATE,
          scriptPath: join(temporary, 'controller.mjs'),
          durableObjects: { SANDBOX: { className: 'Managed', useSQLite: true } },
        },
        {
          ...worker,
          name: 'managed',
          scriptPath: join(temporary, 'managed.mjs'),
          routes: ['managed.test/*'],
          serviceBindings: {
            __VOID_SANDBOX: { name: 'controller', entrypoint: 'SandboxService' },
          },
        },
        {
          ...worker,
          name: 'legacy',
          scriptPath: join(temporary, 'legacy.mjs'),
          routes: ['legacy.test/*'],
          // Deployments from before the named entrypoint bind the controller's
          // default export. They reach a promoted controller after an upgrade,
          // and again after a rollback to one of them.
          serviceBindings: { __VOID_SANDBOX: { name: 'controller' } },
        },
      ],
    }),
  );
}, 30_000);
afterAll(async () => {
  await runtime?.dispose();
  await rm(temporary, { recursive: true, force: true });
});
