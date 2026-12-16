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
const temporary = mkdtempSync(join(tmpdir(), 'void-controller-activity-'));
let runtime: { dispatchFetch(url: string): Promise<Response>; dispose(): Promise<void> };

const CHUNKS = 400;

describe('managed Sandbox activity writes through actual Workers RPC', () => {
  beforeAll(async () => {
    writeFileSync(
      join(temporary, 'controller.ts'),
      `
import { SandboxService as Service, SandboxController } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export { default } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export class Native extends SandboxController {
  activityWrites = 0;
  #native = {
    running: false, images: { default: 'custom' },
    start: () => { this.#native.running = true; },
    destroy: async () => { this.#native.running = false; },
    setInactivityTimeout: async () => {},
    exec: async argv => {
      if (argv[0] === 'stream') {
        let sent = 0;
        const stdout = new ReadableStream({
          pull(controller) {
            if (sent === ${CHUNKS}) controller.close();
            else { sent++; controller.enqueue(new TextEncoder().encode('x')); }
          },
        }, { highWaterMark: 0 });
        return { pid: 2, stdin: null, stdout, stderr: null, exitCode: Promise.resolve(0), kill() {}, resize() {} };
      }
      if (argv[0] === 'cat') {
        let resolve;
        const exitCode = new Promise(done => { resolve = done; });
        let bytes = 0;
        const stdin = new WritableStream({ write(chunk) { bytes += chunk.byteLength; }, close() { resolve(bytes); } });
        return { pid: 3, stdin, stdout: null, stderr: null, exitCode, kill() {}, resize() {} };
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
      if (key === '__voidSandboxActivity') this.activityWrites++;
      return put(key, value);
    };
  }
  get container() { return this.#native; }
  writes() { return this.activityWrites; }
  async check() { await this.alarm(); return this.invoke('running', []); }
}
export class SandboxService extends Service {
  async writes(id) { return this.env.SANDBOX.getByName(id).writes(); }
  async check(id) { return this.env.SANDBOX.getByName(id).check(); }
}
`,
    );
    writeFileSync(
      join(temporary, 'application.ts'),
      `
import { getSandbox } from ${JSON.stringify(join(root, 'packages/void/src/runtime/sandbox/index.ts'))};
export default { async fetch(request, env) {
  const [, route, id] = new URL(request.url).pathname.split('/');
  if (route === 'check') return Response.json(await env.__VOID_SANDBOX.check(id));
  if (route === 'alarm') {
    const before = await env.__VOID_SANDBOX.writes(id);
    const running = await env.__VOID_SANDBOX.check(id);
    return Response.json({ running, writes: (await env.__VOID_SANDBOX.writes(id)) - before });
  }
  const timeout = Number(new URL(request.url).searchParams.get('timeout') ?? 50);
  const sandbox = await getSandbox(id, { inactivityTimeoutMs: timeout });
  await sandbox.run(['true']);
  const before = await env.__VOID_SANDBOX.writes(id);
  let result;
  if (route === 'stdout') {
    const process = await sandbox.exec(['stream']);
    result = (await new Response(process.stdout).text()).length;
  } else {
    const process = await sandbox.exec(['cat'], { stdin: 'pipe' });
    const writer = process.stdin.getWriter();
    for (let index = 0; index < ${CHUNKS}; index++) await writer.write(new Uint8Array([1]));
    await writer.close();
    result = await process.exitCode;
  }
  return Response.json({ result, writes: (await env.__VOID_SANDBOX.writes(id)) - before });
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

  // One write as each operation ends, not one or two per chunk: stdout ends
  // the exec call; stdin also ends its close and the exit-code wait.
  it.each([
    ['stdout', 1],
    ['stdin', 3],
  ])('streams %s without a storage write per chunk', async (route, writes) => {
    const response = await runtime.dispatchFetch(`http://localhost/${route}/${route}`);
    expect(await response.json()).toEqual({ result: CHUNKS, writes });
  });

  it('persists stream activity on the alarm', async () => {
    await runtime.dispatchFetch('http://localhost/stdout/persist?timeout=60000');
    // stdout chunks arrive after the exec call's write; the alarm stores them.
    expect(await (await runtime.dispatchFetch('http://localhost/alarm/persist')).json()).toEqual({
      running: true,
      writes: 1,
    });
    // Nothing new to store.
    expect(await (await runtime.dispatchFetch('http://localhost/alarm/persist')).json()).toEqual({
      running: true,
      writes: 0,
    });
  });

  it('still stops the sandbox once the stream is idle', async () => {
    await runtime.dispatchFetch('http://localhost/stdout/idle');
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });
    expect(await (await runtime.dispatchFetch('http://localhost/check/idle')).json()).toBe(false);
  });
});
