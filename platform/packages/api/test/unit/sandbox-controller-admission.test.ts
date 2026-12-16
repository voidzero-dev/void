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
const temporary = mkdtempSync(join(tmpdir(), 'void-controller-admission-'));
let runtime: { dispatchFetch(url: string): Promise<Response>; dispose(): Promise<void> };

const call = async (path: string) =>
  (await runtime.dispatchFetch(`http://localhost${path}`)).json<unknown>();

describe('managed Sandbox admission heartbeats through actual Workers RPC', () => {
  beforeAll(async () => {
    writeFileSync(
      join(temporary, 'controller.ts'),
      `
import { SandboxService as Service, SandboxController } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export { default } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export class Native extends SandboxController {
  heartbeats = 0;
  starts = [];
  mode = 'admit';
  #native = {
    running: false, images: { default: 'custom' },
    start: () => { this.#native.running = true; },
    destroy: async () => { this.#native.running = false; },
    setInactivityTimeout: async () => {},
    exec: async () => ({
      pid: 1, stdin: null, stdout: null, stderr: null, exitCode: Promise.resolve(0),
      output: async () => ({ exitCode: 0, stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0) }),
      kill() {}, resize() {},
    }),
  };
  constructor(ctx, env) {
    super(ctx, { ...env, __VOID_SANDBOX_CONTROL: {
      reserve: async () => ({ ok: true }),
      started: async (_instance, _generation, reused) => {
        this.starts.push(reused ?? null);
        return { ok: true };
      },
      heartbeat: async () => {
        this.heartbeats++;
        if (this.mode === 'deny') return { ok: false, reason: 'runtime_budget' };
        if (this.mode === 'fail') throw new Error('control plane unreachable');
        return { ok: true };
      },
      stopped: async () => {},
    } });
  }
  get container() { return this.#native; }
  setMode(mode) { this.mode = mode; }
  count() { return this.heartbeats; }
  startChecks() { return this.starts; }
  async age(ms) {
    // Make the last successful admission look older, as time passing would.
    const lease = await this.ctx.storage.get('__voidSandboxLease');
    await this.ctx.storage.put('__voidSandboxLease', { ...lease, admittedAt: lease.admittedAt - ms });
  }
  async check() { await this.alarm(); return this.invoke('running', []); }
}
export class SandboxService extends Service {
  stub(id) { return this.env.SANDBOX.getByName(id); }
  async setMode(id, mode) { await this.stub(id).setMode(mode); }
  async count(id) { return this.stub(id).count(); }
  async startChecks(id) { return this.stub(id).startChecks(); }
  async age(id, ms) { await this.stub(id).age(ms); }
  async check(id) { return this.stub(id).check(); }
}
`,
    );
    writeFileSync(
      join(temporary, 'application.ts'),
      `
import { getSandbox } from ${JSON.stringify(join(root, 'packages/void/src/runtime/sandbox/index.ts'))};
export default { async fetch(request, env) {
  const url = new URL(request.url);
  const [, route, id, value] = url.pathname.split('/');
  const service = env.__VOID_SANDBOX;
  if (route === 'run') {
    const sandbox = await getSandbox(id, { inactivityTimeoutMs: 600000 });
    for (let index = 0; index < Number(value); index++) await sandbox.run(['true']);
    return Response.json(await service.count(id));
  }
  if (route === 'starts') return Response.json(await service.startChecks(id));
  if (route === 'mode') return Response.json(await service.setMode(id, value) ?? null);
  if (route === 'age') return Response.json(await service.age(id, Number(value)) ?? null);
  return Response.json(await service.check(id));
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
            'void:sandbox-helper': join(
              root,
              'platform/packages/api/test/__mocks__/sandbox-helper.ts',
            ),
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

  it('reuses a recent admission instead of checking on every operation', async () => {
    // Startup admits the sandbox; the next operations reuse that admission.
    expect(await call('/run/burst/5')).toBe(0);
  });

  it('runs the full admission check once on a cold start', async () => {
    expect(await call('/run/cold/1')).toBe(0);
    // `started` reuses the reservation's admission instead of checking again.
    expect(await call('/starts/cold')).toEqual([true]);
  });

  it('keeps a sandbox running through one failed heartbeat', async () => {
    await call('/run/blip/1');
    await call('/mode/blip/fail');
    expect(await call('/check/blip')).toBe(true);
  });

  it('stops a sandbox once heartbeats have failed past the grace period', async () => {
    await call('/run/outage/1');
    await call('/mode/outage/fail');
    await call('/age/outage/61000');
    expect(await call('/check/outage')).toBe(false);
  });

  it('stops a sandbox at once on an explicit denial', async () => {
    await call('/run/denied/1');
    await call('/mode/denied/deny');
    expect(await call('/check/denied')).toBe(false);
  });

  it('checks admission again once the reuse window has passed', async () => {
    await call('/run/stale/1');
    await call('/age/stale/16000');
    expect(await call('/run/stale/3')).toBe(1);
  });
});
