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

describe('managed Sandbox helper installation through actual Workers RPC', () => {
  beforeAll(async () => {
    writeFileSync(
      join(temporary, 'controller.ts'),
      `
import { SandboxService as Service, SandboxController } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export { default } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export class Native extends SandboxController {
  installed = null;
  oldPlatform = false;
  #native = {
    running: false, images: { default: 'custom' },
    start: () => { this.#native.running = true; },
    destroy: async () => { this.#native.running = false; },
    setInactivityTimeout: async () => {},
    exec: async (argv, options) => {
      if (argv[0] === 'node') {
        // Stands in for the managed image's Node, which installs the helper.
        this.installed = await new Response(options.stdin).text();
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
        if (this.platform === 'old') throw new TypeError('The RPC receiver does not implement the method "sandboxHelper".');
        // A cold platform cache: the platform downloads the helper first.
        await new Promise((resolve) => setTimeout(resolve, 5500));
        return new TextEncoder().encode('test sandbox helper');
      },
    } });
  }
  get container() { return this.#native; }
  useImage(image, platform) { this.env.__VOID_SANDBOX_IMAGE = image; this.platform = platform; }
  helper() { return this.installed; }
}
export class SandboxService extends Service {
  async useImage(id, image, platform) { return this.env.SANDBOX.getByName(id).useImage(image, platform); }
  async helper(id) { return this.env.SANDBOX.getByName(id).helper(); }
}
`,
    );
    writeFileSync(
      join(temporary, 'application.ts'),
      `
import { getSandbox } from ${JSON.stringify(join(root, 'packages/void/src/runtime/sandbox/index.ts'))};
export default { async fetch(request, env) {
  const [, route, id] = new URL(request.url).pathname.split('/');
  const service = env.__VOID_SANDBOX;
  if (route === 'helper' || route === 'old-platform') {
    await service.useImage(id, 'cloudflare/debian-trixie', route === 'old-platform' ? 'old' : 'current');
    const sandbox = await getSandbox(id);
    try {
      const { exitCode } = await sandbox.run(['true']);
      return Response.json({ exitCode, installed: await service.helper(id) });
    } catch (error) {
      return Response.json({ error: error.name });
    }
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

  // Runs first: the controller keeps the helper for the rest of its isolate.
  it('downloads and verifies the helper itself on an older platform', async () => {
    // The test network refuses Docker Hub, so the verified download fails.
    expect(await call('/old-platform/old-platform')).toEqual({ error: 'Error' });
    expect(outbound[0]).toMatch(/^https:\/\/auth\.docker\.io\//);
    outbound.length = 0;
  });

  it("waits for the platform's copy of the helper instead of downloading it", async () => {
    expect(await call('/helper/managed-image')).toEqual({
      exitCode: 0,
      installed: 'test sandbox helper',
    });
    expect(outbound).toEqual([]);
  }, 15_000);
});
