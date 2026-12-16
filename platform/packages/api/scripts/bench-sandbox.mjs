// Measures the managed Sandbox path in Miniflare: the real SDK in an app Worker,
// the real controller Worker and Durable Object, and a stubbed container.
//
//   node platform/packages/api/scripts/bench-sandbox.mjs [checkout]
//
// `checkout` defaults to this repository. Point it at another checkout, for
// example a `git worktree` of main, to run the same workload against that code.
// Admission calls to the control plane are simulated with a fixed delay, so
// the count of checks shows up in the timings.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const checkout = resolve(process.argv[2] ?? here);
const require = createRequire(join(here, 'packages/void/package.json'));
const { Miniflare, convertV4MiniflareOptions } = await import(require.resolve('miniflare'));

const CONTROL_DELAY_MS = 25;
const EXEC_BYTES = 64 * 1024 * 1024;
const SOCKET_BYTES = 100 * 1024 * 1024;
const SOCKET_MESSAGE = 1024 * 1024;
const RUNS = 7;

const runtime = join(checkout, 'platform/packages/api/src/sandbox-controller-runtime.ts');
const temporary = mkdtempSync(join(tmpdir(), 'void-sandbox-bench-'));
writeFileSync(
  join(temporary, 'controller.ts'),
  `
import * as runtime from ${JSON.stringify(runtime)};
export default { fetch() { return new Response('Not found', { status: 404 }); } };
export class SandboxService extends (runtime.SandboxService ?? runtime.default) {}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const chunk = new Uint8Array(64 * 1024);
export class Native extends runtime.SandboxController {
  #native = {
    running: false, images: { default: 'custom' },
    start: () => { this.#native.running = true; },
    destroy: async () => { this.#native.running = false; },
    setInactivityTimeout: async () => {},
    getTcpPort: () => ({
      fetch: async () => {
        const [client, server] = Object.values(new WebSocketPair());
        server.accept();
        const message = new Uint8Array(${SOCKET_MESSAGE});
        server.addEventListener('message', () => {
          for (let sent = 0; sent < ${SOCKET_BYTES}; sent += message.byteLength) server.send(message);
          server.close(1000, 'done');
        });
        return new Response(null, { status: 101, webSocket: client });
      },
    }),
    exec: async (argv, options) => {
      const bytes = argv[0] === 'flood' ? ${EXEC_BYTES} : 4096;
      let sent = 0;
      const stdout = new ReadableStream({
        pull(controller) {
          if (sent >= bytes) return controller.close();
          controller.enqueue(chunk.subarray(0, Math.min(chunk.byteLength, bytes - sent)));
          sent += chunk.byteLength;
        },
      }, { highWaterMark: 0 });
      if (options?.stdin) void options.stdin.pipeTo(new WritableStream());
      return {
        pid: 1, stdin: null, stdout, stderr: null, exitCode: Promise.resolve(0),
        output: async () => ({ exitCode: 0, stdout: await new Response(stdout).arrayBuffer(), stderr: new ArrayBuffer(0) }),
        kill() {}, resize() {},
      };
    },
  };
  constructor(ctx, env) {
    const admit = async () => { await wait(${CONTROL_DELAY_MS}); return { ok: true }; };
    super(ctx, { ...env, __VOID_SANDBOX_CONTROL: {
      reserve: admit, heartbeat: admit, stopped: async () => {},
      // A start that reuses its reservation's check skips the authority check.
      started: async (_instance, _generation, reused) => (reused === true ? { ok: true } : admit()),
    } });
  }
  get container() { return this.#native; }
}
`,
);
writeFileSync(
  join(temporary, 'application.ts'),
  `
import { getSandbox } from ${JSON.stringify(join(checkout, 'packages/void/src/runtime/sandbox/index.ts'))};
// Workers clocks only advance on I/O, so the benchmark times each request from Node.
export default { async fetch(request) {
  const [, metric, id] = new URL(request.url).pathname.split('/');
  try {
    const sandbox = await getSandbox(id);
    if (metric === 'op') {
      // File operations take the same path, through a helper process.
      await sandbox.run(['true']);
    } else if (metric === 'exec') {
      const process = await sandbox.exec(['flood']);
      const bytes = (await new Response(process.stdout).arrayBuffer()).byteLength;
      if (bytes !== ${EXEC_BYTES}) throw new Error('Read ' + bytes + ' bytes');
    } else if (metric === 'socket') {
      const response = await sandbox.fetch(3000, new Request('http://sandbox/', { headers: { upgrade: 'websocket' } }));
      const socket = response.webSocket;
      if (!socket) throw new Error('No WebSocket: HTTP ' + response.status);
      socket.binaryType = 'arraybuffer';
      socket.accept();
      let received = 0;
      await new Promise((resolve, reject) => {
        socket.addEventListener('message', (event) => { received += event.data.byteLength; });
        socket.addEventListener('close', resolve);
        socket.addEventListener('error', reject);
        socket.send('go');
      });
      if (received !== ${SOCKET_BYTES}) throw new Error('Received ' + received + ' bytes');
    }
    return Response.json('ok');
  } catch (error) {
    return Response.json(String(error));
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
        'void/_sandbox-container': join(checkout, 'packages/void/src/runtime/sandbox/container.ts'),
        'void:sandbox-helper': join(here, 'platform/packages/api/test/__mocks__/sandbox-helper.ts'),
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
const mf = new Miniflare(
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
        serviceBindings: { __VOID_SANDBOX: { name: 'controller', entrypoint: 'SandboxService' } },
      },
    ],
  }),
);

/** Median request time; `prime` first starts the Sandbox so only the metric is timed. */
async function measure(metric, prime) {
  const samples = [];
  for (let run = 0; run < RUNS; run++) {
    // A new Sandbox id for each run, so every cold start is a real start.
    const id = `${metric}-${run}-${prime}`;
    if (prime) {
      await (await mf.dispatchFetch(`http://localhost/op/${id}`)).json();
    }
    const start = performance.now();
    const value = await (await mf.dispatchFetch(`http://localhost/${metric}/${id}`)).json();
    const elapsed = performance.now() - start;
    if (value !== 'ok') {
      // The app's error message, for the report.
      return String(value);
    }
    samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

/** @param {number | string} value */
function ms(value) {
  return typeof value === 'number' ? `${value.toFixed(1)} ms` : value;
}
/** @param {number} bytes @param {number | string} value */
function rate(bytes, value) {
  return typeof value === 'number'
    ? `${((bytes / 1024 / 1024 / value) * 1000).toFixed(0)} MB/s`
    : value;
}

try {
  const cold = await measure('op', false);
  const warm = await measure('op', true);
  const exec = await measure('exec', true);
  const socket = await measure('socket', true);
  console.log(`checkout: ${checkout}`);
  console.log(`simulated admission check: ${CONTROL_DELAY_MS} ms; median of ${RUNS} runs`);
  console.log(`request with a cold start and one operation: ${ms(cold)}`);
  console.log(`request with one warm operation: ${ms(warm)}`);
  console.log(`exec stdout, ${EXEC_BYTES / 1024 / 1024} MB: ${rate(EXEC_BYTES, exec)}`);
  console.log(`WebSocket, ${SOCKET_BYTES / 1024 / 1024} MB: ${rate(SOCKET_BYTES, socket)}`);
} finally {
  await mf.dispose();
  rmSync(temporary, { recursive: true, force: true });
}
