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
const temporary = mkdtempSync(join(tmpdir(), 'void-controller-lifecycle-'));
const outbound: Array<string> = [];
let runtime: { dispatchFetch(url: string): Promise<Response>; dispose(): Promise<void> };

const call = async (path: string) =>
  (await runtime.dispatchFetch(`http://localhost${path}`)).json<unknown>();
const delay = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe('managed Sandbox lifecycle through actual Workers RPC', () => {
  beforeAll(async () => {
    writeFileSync(
      join(temporary, 'controller.ts'),
      `
import { SandboxService as Service, SandboxController } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export { default } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export class Native extends SandboxController {
  writes = {};
  timeouts = 0;
  installed = null;
  oldPlatform = false;
  #native = {
    running: false, images: { default: 'custom' },
    start: () => { this.#native.running = true; },
    destroy: async () => { this.#native.running = false; },
    setInactivityTimeout: async () => { this.timeouts++; },
    exec: async (argv, options) => {
      if (argv[0] === 'node') {
        // Stands in for the managed image's Node, which installs the helper.
        this.installed = await new Response(options.stdin).text();
      }
      if (argv[0] === 'sleep') {
        return { pid: 2, stdin: null, stdout: null, stderr: null, exitCode: new Promise(() => {}), kill() {}, resize() {} };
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
        return { pid: 3, stdin: null, stdout, stderr: null, exitCode: new Promise(() => {}), kill() {}, resize() {} };
      }
      return {
        pid: 1, stdin: null, stdout: null, stderr: null, exitCode: Promise.resolve(0),
        output: async () => ({ exitCode: 0, stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0) }),
        kill() {}, resize() {},
      };
    },
  };
  constructor(ctx, env) {
    super(ctx, { ...env, __VOID_SANDBOX_CONTROL: {
      reserve: async () => ({ ok: true }), started: async () => ({ ok: true }),
      heartbeat: async () => ({ ok: true }), stopped: async () => {},
      sandboxHelper: async () => {
        // An older platform, after a rollback, has no such method.
        if (this.oldPlatform) throw new TypeError('The RPC receiver does not implement the method "sandboxHelper".');
        return new TextEncoder().encode('test sandbox helper');
      },
    } });
    const put = ctx.storage.put.bind(ctx.storage);
    ctx.storage.put = (key, value) => {
      this.writes[key] = (this.writes[key] ?? 0) + 1;
      return put(key, value);
    };
  }
  get container() { return this.#native; }
  useImage(image, oldPlatform) { this.env.__VOID_SANDBOX_IMAGE = image; this.oldPlatform = oldPlatform; }
  helper() { return this.installed; }
  counts() { return { options: this.writes.__voidSandboxOptions ?? 0, timeouts: this.timeouts }; }
  async check() { await this.alarm(); return this.invoke('running', []); }
}
export class SandboxService extends Service {
  async check(id) { return this.env.SANDBOX.getByName(id).check(); }
  async counts(id) { return this.env.SANDBOX.getByName(id).counts(); }
  async useImage(id, image, oldPlatform) { return this.env.SANDBOX.getByName(id).useImage(image, oldPlatform); }
  async helper(id) { return this.env.SANDBOX.getByName(id).helper(); }
}
`,
    );
    writeFileSync(
      join(temporary, 'application.ts'),
      `
import { getSandbox } from ${JSON.stringify(join(root, 'packages/void/src/runtime/sandbox/index.ts'))};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
export default { async fetch(request, env) {
  const [, route, id] = new URL(request.url).pathname.split('/');
  const service = env.__VOID_SANDBOX;
  if (route === 'check') return Response.json(await service.check(id));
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
    return Response.json(await service.check(id));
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
    const running = await service.check(id);
    await reader.cancel();
    return Response.json({ read: chunks > 5, running });
  }
  if (route === 'helper' || route === 'old-platform') {
    await service.useImage(id, 'cloudflare/debian-trixie', route === 'old-platform');
    const sandbox = await getSandbox(id);
    try {
      const { exitCode } = await sandbox.run(['true']);
      return Response.json({ exitCode, installed: await service.helper(id) });
    } catch (error) {
      return Response.json({ error: error.name });
    }
  }
  if (route === 'repeat') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 60000, labels: { a: '1' } });
    await sandbox.run(['true']);
    const before = await service.counts(id);
    for (let index = 0; index < 4; index++) {
      await getSandbox(id, { labels: { a: '1' }, inactivityTimeoutMs: 60000 });
    }
    const same = await service.counts(id);
    await getSandbox(id, { inactivityTimeoutMs: 120000, labels: { a: '1' } });
    const changed = await service.counts(id);
    const diff = (a, b) => ({ options: b.options - a.options, timeouts: b.timeouts - a.timeouts });
    return Response.json({ same: diff(before, same), changed: diff(same, changed) });
  }
  return new Response('Not found', { status: 404 });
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
            outboundService: (request: Request) => {
              outbound.push(request.url);
              return new Response('No network in tests', { status: 503 });
            },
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
        ],
      }),
    );
  }, 30_000);
  afterAll(async () => {
    await runtime?.dispose();
    rmSync(temporary, { recursive: true, force: true });
  });

  it('releases an exit-code wait the app abandoned', async () => {
    expect(await call('/abandon/abandoned')).toBe(2);
    await delay(150);
    expect(await call('/check/abandoned')).toBe(false);
  });

  it('lets a sandbox idle while its output goes unread', async () => {
    expect(await call('/unread/chatty')).toBe(false);
  });

  // Runs first: the controller keeps the helper for the rest of its isolate.
  it('downloads and verifies the helper itself on an older platform', async () => {
    // The test network refuses Docker Hub, so the verified download fails.
    expect(await call('/old-platform/old-platform')).toEqual({ error: 'Error' });
    expect(outbound[0]).toMatch(/^https:\/\/auth\.docker\.io\//);
    outbound.length = 0;
  });

  it("installs the platform's copy of the helper without downloading it", async () => {
    expect(await call('/helper/managed-image')).toEqual({
      exitCode: 0,
      installed: 'test sandbox helper',
    });
    expect(outbound).toEqual([]);
  });

  it('lets a sandbox idle while the app reads output but waits for nothing', async () => {
    expect(await call('/reading/reader')).toEqual({ read: true, running: false });
  });

  it('skips option writes and timeout updates when getSandbox() options are unchanged', async () => {
    expect(await call('/repeat/repeat')).toEqual({
      same: { options: 0, timeouts: 0 },
      changed: { options: 1, timeouts: 1 },
    });
  });
});
