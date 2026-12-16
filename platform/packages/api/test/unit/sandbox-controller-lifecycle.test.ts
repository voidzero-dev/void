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
  #native = {
    running: false, images: { default: 'custom' },
    start: () => { this.#native.running = true; },
    destroy: async () => { this.#native.running = false; },
    setInactivityTimeout: async () => { this.timeouts++; },
    exec: async argv => {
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
    } });
    const put = ctx.storage.put.bind(ctx.storage);
    ctx.storage.put = (key, value) => {
      this.writes[key] = (this.writes[key] ?? 0) + 1;
      return put(key, value);
    };
  }
  get container() { return this.#native; }
  counts() { return { options: this.writes.__voidSandboxOptions ?? 0, timeouts: this.timeouts }; }
  async check() { await this.alarm(); return this.invoke('running', []); }
}
export class SandboxService extends Service {
  async check(id) { return this.env.SANDBOX.getByName(id).check(); }
  async counts(id) { return this.env.SANDBOX.getByName(id).counts(); }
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

  it('skips option writes and timeout updates when getSandbox() options are unchanged', async () => {
    expect(await call('/repeat/repeat')).toEqual({
      same: { options: 0, timeouts: 0 },
      changed: { options: 1, timeouts: 1 },
    });
  });
});
