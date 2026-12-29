import { once } from 'node:events';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import { request as requestOverTls } from 'node:https';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import spawn from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';
import {
  collectServerOutput,
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import {
  build,
  connectWebSocket,
  eventually,
  json,
  received,
  sha256,
  startWorkerd,
  stopWorkerd,
  write,
} from '../helpers/workerd-server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/**
 * Every path below `dir`, relative to it, without the paths in `skip` and what is below them.
 * Links are listed, not followed: a recursive `readdir` would walk through every package
 * that the copy's `node_modules` links to.
 */
async function paths(
  dir: string,
  skip: ReadonlyArray<string>,
  prefix = '',
): Promise<Array<string>> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true });
  const found = await Promise.all(
    entries.map(async (entry) => {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (skip.includes(path)) {
        return [];
      }
      return entry.isDirectory() ? [path, ...(await paths(dir, skip, path))] : [path];
    }),
  );
  return found.flat().sort();
}

/** A digest of each file of the build that workerd serves, without its state. */
async function builtFiles(output: string): Promise<Record<string, string>> {
  const digests = await Promise.all(
    (await paths(output, ['.cloudflare'])).map(async (path): Promise<Array<[string, string]>> => {
      const file = join(output, path);
      return (await stat(file)).isFile() ? [[path, sha256(await readFile(file))]] : [];
    }),
  );
  return Object.fromEntries(digests.flat());
}

/**
 * Routes added to the copy: what the Worker saw of a request, a slow stream, some logs, and a
 * WebSocket that sends each message back.
 */
const ROUTES: Record<string, string> = {
  'routes/api/request/[...path].ts': `import { defineHandler } from 'void';

async function describeRequest(request: Request): Promise<Response> {
  const body = new Uint8Array(await request.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
  const response = Response.json(
    {
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      bodyLength: body.length,
      bodySha256: [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
    },
    { status: 201, headers: { 'x-from-worker': 'yes' } },
  );
  response.headers.append('set-cookie', 'first=1; Path=/');
  response.headers.append('set-cookie', 'second=2; Path=/');
  return response;
}

export const GET = defineHandler((c) => describeRequest(c.req.raw));
export const PUT = defineHandler((c) => describeRequest(c.req.raw));
export const DELETE = defineHandler((c) => describeRequest(c.req.raw));
`,
  'routes/api/stream.ts': `import { defineHandler } from 'void';

export const GET = defineHandler(() => {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent === 4) {
        controller.close();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      controller.enqueue(new TextEncoder().encode(\`chunk \${sent++}\\n\`));
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/plain' } });
});
`,
  'routes/api/log.ts': `import { defineHandler } from 'void';

export const GET = defineHandler(() => {
  console.log('workerd-preview stdout marker');
  console.error('workerd-preview stderr marker');
  return { logged: true };
});
`,
  'routes/ws/echo.ws.ts': `import { object, string } from 'valibot';
import { defineWebSocket } from 'void/ws';

export default defineWebSocket({
  messages: { client: object({ text: string() }), server: object({ echo: string() }) },
  async onMessage(ctx, event) {
    await ctx.socket.send({ echo: event.text });
  },
});
`,
};

/** The headers with which a client asks for a WebSocket on its connection. */
const UPGRADE = {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'sec-websocket-version': '13',
};

/**
 * A second Vite config for the same build: the preview serves HTTPS itself, and leaves one path
 * to another server, WebSockets included. A second rule proxies HTTP alone, on the path of a
 * WebSocket route of the app, and two more hand each request back to the app under another URL
 * (`bypass`). TLS uses a pre-shared key, so the test needs no certificate: Node.js has no API to
 * create one. `__PROXY_TARGET__` stands for the address of the other server.
 */
const HTTPS_CONFIG = 'vite.https.config.ts';
const PRE_SHARED_KEY = '6b9d1f4e2a7c8053b1e4d7a90c3f5e62';
const TLS_WITH_PRE_SHARED_KEY = {
  ciphers: 'PSK-AES128-GCM-SHA256',
  maxVersion: 'TLSv1.2',
} as const;
const HTTPS_CONFIG_SOURCE = `import { Buffer } from 'node:buffer';
import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidReact()],
  preview: {
    https: {
      ...${JSON.stringify(TLS_WITH_PRE_SHARED_KEY)},
      pskCallback: () => Buffer.from('${PRE_SHARED_KEY}', 'hex'),
    },
    proxy: {
      '/elsewhere': { target: '__PROXY_TARGET__', changeOrigin: true, ws: true },
      '/ws': { target: '__PROXY_TARGET__' },
      '/handed-back': {
        target: '__PROXY_TARGET__',
        bypass: () => '/api/request/handed-back?by=bypass',
      },
      '/in-dist': { target: '__PROXY_TARGET__', bypass: () => '/client/hello.txt' },
    },
  },
});
`;

/**
 * A third Vite config, with a rule of `preview.proxy` and no proxy under the name by which Void
 * finds it. Every Vite 8 has that name, so a plugin ahead of Void's stands for a Vite without
 * it: once Vite has added its middleware, the plugin gives the proxy another name.
 */
const UNNAMED_PROXY_CONFIG = 'vite.unnamed-proxy.config.ts';
const UNNAMED_PROXY_CONFIG_SOURCE = `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [
    {
      name: 'test:rename-proxy',
      configurePreviewServer: (server) => () => {
        for (const layer of server.middlewares.stack) {
          const { handle } = layer;
          if (typeof handle === 'function' && handle.name === 'viteProxyMiddleware') {
            layer.handle = function proxyOfALaterVite(...args: Array<unknown>) {
              return (handle as (...args: Array<unknown>) => void)(...args);
            };
          }
        }
      },
    },
    voidPlugin(),
    voidReact(),
  ],
  preview: { proxy: { '/elsewhere': 'http://127.0.0.1:9' } },
});
`;

/**
 * A program that starts the preview through Vite's API, next to an HTTP server of its own, with
 * the config of the app or the one that its argument names. A plugin of the program, ahead of
 * Void's, gives one path another URL. It prints the ports of the two servers and says when the
 * preview has closed. When the preview does not start, it says so, and how many listeners for
 * SIGTERM that left in the process.
 */
const HOST = 'preview-host.mjs';
const HOST_SOURCE = `import { createServer } from 'node:http';
import { preview } from 'vite';
// The modules of Void bring a listener for SIGTERM of their own (\`signal-exit\`), for as long as
// the process runs. Loaded here, ahead of the count below, it is none that the preview left.
import 'void';

const other = createServer((request, response) => response.end('answered by the program'));
await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
const listeners = process.listenerCount('SIGTERM');
const rewrite = {
  name: 'host:rewrite',
  enforce: 'pre',
  configurePreviewServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.url === '/api/request/as-sent') {
        request.url = '/api/request/rewritten';
      }
      next();
    });
  },
};
try {
  const occupied = process.argv[2] === '--occupied';
  const server = await preview({
    configFile: occupied ? undefined : process.argv[2],
    plugins: [rewrite],
    preview: { host: '127.0.0.1', port: occupied ? other.address().port : 0, strictPort: occupied },
  });
  server.httpServer.once('close', () => console.log('host: the preview closed'));
  console.log(\`host: preview \${server.httpServer.address().port}, other \${other.address().port}\`);
} catch (error) {
  console.log(\`host: the preview did not start: \${error.message}\`);
  const left = process.listenerCount('SIGTERM') - listeners;
  console.log(\`host: other \${other.address().port}, listeners left for SIGTERM \${left}\`);
}
`;

type Answer = { status: number; rawHeaders: Array<string>; body: Buffer };

/**
 * Sends a request with exactly these headers, Host included. A body in parts goes chunked.
 * With `tls`, the request goes over TLS, to a server that has the pre-shared key. The answer
 * to a request with the headers of `UPGRADE` has the status 101 when the server upgraded the
 * connection, which then ends here.
 */
function send(
  port: number,
  options: { method: string; path: string; headers: Record<string, string>; tls?: boolean },
  body: Array<Uint8Array> = [],
): Promise<Answer> {
  const { tls = false, ...message } = options;
  return new Promise((resolve, reject) => {
    const outgoing = (tls ? requestOverTls : request)(
      {
        host: '127.0.0.1',
        port,
        setHost: false,
        ...message,
        ...(tls && {
          ...TLS_WITH_PRE_SHARED_KEY,
          pskCallback: () => ({ psk: Buffer.from(PRE_SHARED_KEY, 'hex'), identity: 'test' }),
          // The key is what the server proves: it has no certificate with a name to check.
          checkServerIdentity: () => undefined,
        }),
      },
      (response) => {
        const chunks: Array<Buffer> = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            rawHeaders: response.rawHeaders,
            body: Buffer.concat(chunks),
          }),
        );
        response.on('error', reject);
      },
    );
    outgoing.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({
        status: response.statusCode ?? 0,
        rawHeaders: response.rawHeaders,
        body: Buffer.alloc(0),
      });
    });
    // A connection that nothing answers would keep its test waiting until the test times out.
    outgoing.setTimeout(10_000, () => {
      outgoing.destroy(new Error(`No answer to ${message.method} ${message.path} in 10 seconds.`));
    });
    outgoing.on('error', reject);
    void (async () => {
      for (const part of body) {
        outgoing.write(part);
        await delay(50);
      }
      outgoing.end();
    })();
  });
}

function headerValues(rawHeaders: Array<string>, name: string): Array<string> {
  return rawHeaders.flatMap((value, index) =>
    index % 2 === 1 && rawHeaders[index - 1].toLowerCase() === name ? [value] : [],
  );
}

describe('vp preview of target workerd', () => {
  let playground: IsolatedPlayground;
  let output: string;
  let filesAfterBuild: Array<string>;
  let buildBefore: Record<string, string>;
  let preview: StartedServer | undefined;
  let direct: ReturnType<typeof spawn> | undefined;
  /** The workerd that Miniflare depends on, which the preview runs. */
  const workerdVersion = (
    createRequire(createRequire(join(ROOT, 'packages/void/package.json')).resolve('miniflare'))(
      'workerd',
    ) as { version: string }
  ).version;

  // Started without the supervisor of `spawnTestServer`: it stops the whole process group when
  // Vite exits, workerd included, so the tests below could not tell whether the preview itself
  // stopped workerd. `afterAll` ends what a failed test leaves behind.
  function startPreview(): Promise<StartedServer> {
    return startServer(
      (port) =>
        spawn('vp', ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
          cwd: playground.root,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      30_000,
    );
  }

  /** Processes as `ps` lists them, with their whole command line. */
  async function processes(): Promise<Array<{ pid: number; ppid: number; args: string }>> {
    return (
      await execFileAsync('ps', ['-ww', '-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
    )
      .split('\n')
      .flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] }] : [];
      });
  }

  /** The workerd processes that a preview of this copy started. */
  async function previewWorkerd(): Promise<Array<{ pid: number; ppid: number }>> {
    const directory = join(await realpath(playground.root), '.void', 'workerd');
    return (await processes()).filter(
      ({ args }) => /workerd(\.exe)?\s+serve\s/.test(args) && args.includes(directory),
    );
  }

  /** Waits until no workerd of this copy runs, for at most `ms`. */
  async function expectNoWorkerd(ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while ((await previewWorkerd()).length > 0 && Date.now() < deadline) {
      await delay(100);
    }
    expect(await previewWorkerd()).toEqual([]);
  }

  /** Waits for the preview's `vp` process to exit, for at most `ms`, and returns its code. */
  async function exitOf(server: StartedServer, ms = 20_000): Promise<number | null> {
    const { child } = server;
    if (child.exitCode === null && child.signalCode === null) {
      const timedOut = Symbol('timed out');
      const exited = await Promise.race([once(child, 'exit'), delay(ms, timedOut, { ref: false })]);
      if (exited === timedOut) {
        throw new Error(`The preview did not exit within ${ms} ms.\n${server.output()}`);
      }
    }
    return child.exitCode;
  }

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    await Promise.all(
      Object.entries(ROUTES).map(([path, content]) => write(playground.root, path, content)),
    );
    // Before the build, whose files the tests below compare with those after the previews.
    await write(playground.root, HTTPS_CONFIG, HTTPS_CONFIG_SOURCE);
    await write(playground.root, UNNAMED_PROXY_CONFIG, UNNAMED_PROXY_CONFIG_SOURCE);
    await write(playground.root, HOST, HOST_SOURCE);
    const built = await build(playground.root);
    expect(built.status, built.output).toBe(0);
    output = join(playground.root, '.void/workerd');
    filesAfterBuild = await paths(playground.root, ['node_modules']);
    buildBefore = await builtFiles(output);
    preview = await startPreview();
  });

  afterAll(async () => {
    // Also after a failed test, so no server outlives the run.
    for (const child of [preview?.child, direct]) {
      if (child) {
        await killChild(child);
      }
    }
    // A workerd that a failed stop test left without its Vite process.
    if (playground && process.platform !== 'win32') {
      for (const { pid } of await previewWorkerd()) {
        process.kill(pid, 'SIGKILL');
      }
    }
    await playground?.cleanup();
  });

  describe('serves the build', () => {
    const base = () => preview!.base;

    it('says that standalone workerd serves .void/workerd/', () => {
      expect(preview!.output()).toContain(`Serving .void/workerd/ with workerd ${workerdVersion}.`);
    });

    it('passes the method, path, query, headers, Host and body on, and the answer back', async () => {
      const bytes = Uint8Array.from({ length: 100_000 }, (_, index) => (index * 7) % 251);
      const host = `localhost:${preview!.port}`;
      for (const body of [
        // With a length.
        [bytes],
        // Chunked, in parts.
        [bytes.subarray(0, 30_000), bytes.subarray(30_000)],
      ]) {
        const answer = await send(
          preview!.port,
          {
            method: 'PUT',
            path: '/api/request/a/b?x=1&y=%20z',
            headers: {
              host,
              cookie: 'c=1; d=2',
              'content-type': 'application/octet-stream',
              'x-test': 'kept',
              ...(body.length === 1
                ? { 'content-length': String(bytes.length) }
                : { 'transfer-encoding': 'chunked' }),
            },
          },
          body,
        );
        expect(answer.status).toBe(201);
        expect(headerValues(answer.rawHeaders, 'set-cookie')).toEqual([
          'first=1; Path=/',
          'second=2; Path=/',
        ]);
        expect(headerValues(answer.rawHeaders, 'x-from-worker')).toEqual(['yes']);
        const seen = JSON.parse(answer.body.toString()) as {
          method: string;
          url: string;
          headers: Record<string, string>;
          bodyLength: number;
          bodySha256: string;
        };
        expect(seen).toMatchObject({
          method: 'PUT',
          url: `http://${host}/api/request/a/b?x=1&y=%20z`,
          headers: { host, cookie: 'c=1; d=2', 'x-test': 'kept' },
          bodyLength: bytes.length,
          bodySha256: sha256(bytes),
        });
      }

      const head = await send(preview!.port, {
        method: 'HEAD',
        path: '/hello.txt',
        headers: { host },
      });
      expect(head.status).toBe(200);
      expect(head.body.length).toBe(0);
    });

    it('streams a response as workerd sends it', async () => {
      const response = await fetch(`${base()}/api/stream`);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const arrivals: Array<number> = [];
      let text = '';
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        arrivals.push(Date.now());
        text += new TextDecoder().decode(read.value);
      }
      expect(text).toBe('chunk 0\nchunk 1\nchunk 2\nchunk 3\n');
      // Four parts, 250 ms apart: a preview that waited for the whole body sends them at once.
      expect(arrivals.length).toBeGreaterThan(1);
      expect(arrivals.at(-1)! - arrivals[0]).toBeGreaterThanOrEqual(400);
    });

    it('passes a WebSocket on to workerd, and the answer of a Worker that opens none back', async () => {
      const client = await connectWebSocket(`ws://127.0.0.1:${preview!.port}/ws/echo`);
      try {
        client.socket.send(JSON.stringify({ text: 'through the preview' }));
        expect(await received(client, 1)).toEqual([{ echo: 'through the preview' }]);
      } finally {
        client.socket.close();
      }

      // No WebSocket route: the Worker gets the request for one, and answers as it always does.
      const host = `localhost:${preview!.port}`;
      const answer = await send(preview!.port, {
        method: 'GET',
        path: '/api/request/no-socket?x=1',
        headers: { host, 'x-test': 'kept', ...UPGRADE },
      });
      expect(answer.status).toBe(201);
      expect(headerValues(answer.rawHeaders, 'set-cookie')).toEqual([
        'first=1; Path=/',
        'second=2; Path=/',
      ]);
      expect(JSON.parse(answer.body.toString())).toMatchObject({
        url: `http://${host}/api/request/no-socket?x=1`,
        headers: { host, 'x-test': 'kept', upgrade: 'websocket' },
      });
    });

    it('shows what the Worker logs', async () => {
      expect(await (await fetch(`${base()}/api/log`)).json()).toEqual({ logged: true });
      const deadline = Date.now() + 5000;
      while (!preview!.output().includes('stderr marker') && Date.now() < deadline) {
        await delay(100);
      }
      expect(preview!.output()).toContain('workerd-preview stdout marker');
      expect(preview!.output()).toContain('workerd-preview stderr marker');
    });

    it('counts in a Durable Object, and writes KV and R2', async () => {
      const count = async (method: 'GET' | 'POST') =>
        (await fetch(`${base()}/api/counter/shared`, { method })).json();
      expect(await count('POST')).toEqual({ name: 'shared', count: 1 });
      expect(await count('POST')).toEqual({ name: 'shared', count: 2 });
      expect(await count('GET')).toEqual({ name: 'shared', count: 2 });

      const note = { text: 'written through the preview', n: 1 };
      const put = await fetch(`${base()}/api/kv/shared`, { method: 'PUT', ...json(note) });
      expect(await put.json()).toEqual({ key: 'shared', stored: true });
      expect(await (await fetch(`${base()}/api/kv/shared`)).json()).toEqual({
        key: 'shared',
        found: true,
        value: note,
      });

      const stored = await fetch(`${base()}/api/files/shared.txt`, {
        method: 'PUT',
        headers: { 'content-type': 'text/plain' },
        body: 'object written through the preview',
      });
      expect(await stored.json()).toMatchObject({ key: 'shared.txt' });
      const object = await fetch(`${base()}/api/files/shared.txt`);
      expect(await object.text()).toBe('object written through the preview');
    });

    it('runs on standalone workerd: its state, no Miniflare state, and no other files', async () => {
      // workerd keeps its state next to the config, where `workerd serve` keeps it too.
      const state = await readdir(join(output, '.cloudflare/state/workerd/v1'));
      expect(state).toEqual(expect.arrayContaining(['kv', 'r2']));
      expect(state.some((entry) => entry.endsWith('-CounterDurableObject'))).toBe(true);
      // Miniflare would keep state in .void/v3/, and the Cloudflare preview a copy of the
      // build in .void/preview-*/ and a pointer in .wrangler/.
      expect(await paths(playground.root, ['node_modules', '.void/workerd/.cloudflare'])).toEqual(
        filesAfterBuild,
      );
      expect(await builtFiles(output)).toEqual(buildBefore);
    });
  });

  // Windows has no SIGINT or SIGTERM for one process: `process.kill` ends it at once, without
  // the shutdown these tests check, and `ps` is not there to list processes.
  describe.skipIf(process.platform === 'win32')('stops workerd with the preview', () => {
    it('stops workerd when the Vite process alone gets SIGINT', async () => {
      // `killChild` would signal every process of the tree, workerd included, and so hide a
      // preview that leaves workerd behind. Only the Vite process gets the signal here.
      const started = await previewWorkerd();
      expect(started).toHaveLength(1);
      // workerd does not stop while a WebSocket is open. The preview ends the connection, or it
      // would kill workerd after five seconds.
      await connectWebSocket(`ws://127.0.0.1:${preview!.port}/ws/echo`);
      process.kill(started[0].ppid, 'SIGINT');
      await exitOf(preview!, 3000);
      await expectNoWorkerd();
      preview = undefined;
    });

    it('shares data with workerd serve, which reads what the preview wrote', async () => {
      const server = await startWorkerd(playground.root);
      direct = server.child;
      const count = async (method: 'GET' | 'POST') =>
        (await fetch(`${server.base}/api/counter/shared`, { method })).json();
      expect(await count('GET')).toEqual({ name: 'shared', count: 2 });
      expect(await count('POST')).toEqual({ name: 'shared', count: 3 });
      expect(await (await fetch(`${server.base}/api/kv/shared`)).json()).toMatchObject({
        found: true,
        value: { text: 'written through the preview', n: 1 },
      });
      expect(await (await fetch(`${server.base}/api/files/shared.txt`)).text()).toBe(
        'object written through the preview',
      );

      expect(await stopWorkerd(server.child)).toBe(0);
      direct = undefined;
    });

    it('reads what workerd serve wrote, and stops workerd when the Vite process gets SIGTERM', async () => {
      preview = await startPreview();
      const counted = await fetch(`${preview.base}/api/counter/shared`);
      expect(await counted.json()).toEqual({ name: 'shared', count: 3 });

      const started = await previewWorkerd();
      expect(started).toHaveLength(1);
      process.kill(started[0].ppid, 'SIGTERM');
      await exitOf(preview);
      await expectNoWorkerd();
      preview = undefined;
    });

    it('fails when workerd exits on its own', async () => {
      preview = await startPreview();
      const started = await previewWorkerd();
      expect(started).toHaveLength(1);
      process.kill(started[0].pid, 'SIGKILL');
      expect(await exitOf(preview)).toBe(1);
      expect(preview.output()).toContain('workerd was ended by SIGKILL. The preview stops.');
      await expectNoWorkerd();
      preview = undefined;
    });

    /**
     * Starts the program `HOST`, with the Vite config `config` when one is named. One preview at
     * a time serves the build: the tests above have stopped theirs, and a run of one test alone
     * still has the one that every test starts with.
     */
    async function startHost(config?: string) {
      if (preview) {
        await killChild(preview.child);
        preview = undefined;
      }
      const child = spawnTestServer('node', config === undefined ? [HOST] : [HOST, config], {
        cwd: playground.root,
      });
      return { child, output: collectServerOutput(child) };
    }

    it('closes the preview alone when workerd exits on its own in a program with another server', async () => {
      const { child: host, output } = await startHost();
      try {
        const ports = await eventually(
          async () => /host: preview (\d+), other (\d+)/.exec(output()),
          (printed) => printed !== null || host.exitCode !== null,
        );
        expect(ports, output()).not.toBeNull();
        const [previewBase, otherBase] = [ports![1], ports![2]].map(
          (port) => `http://127.0.0.1:${port}`,
        );
        expect((await fetch(`${previewBase}/api/counter/shared`)).status).toBe(200);

        const started = await previewWorkerd();
        expect(started).toHaveLength(1);
        process.kill(started[0].pid, 'SIGKILL');
        const closed = await eventually(
          async () => output(),
          (printed) => printed.includes('host: the preview closed'),
          5000,
        );
        expect(closed).toContain('workerd was ended by SIGKILL. The preview stops.');
        expect(closed).toContain('host: the preview closed');
        await expect(fetch(`${previewBase}/api/counter/shared`)).rejects.toThrow();

        // The program decides itself whether to exit: it runs on, and its server answers.
        const other = await fetch(otherBase);
        expect(other.status).toBe(200);
        expect(await other.text()).toBe('answered by the program');
        expect(host.exitCode, output()).toBeNull();
      } finally {
        await killChild(host);
      }
    });

    it('passes on the URL that the client sent when a plugin ahead has changed it', async () => {
      // Without a rule of `preview.proxy`. Behind Vite's proxy the Worker gets the URL that
      // the middleware ahead left, where the `bypass` of a rule puts the one that it returns.
      const { child: host, output } = await startHost();
      try {
        const ports = await eventually(
          async () => /host: preview (\d+), other (\d+)/.exec(output()),
          (printed) => printed !== null || host.exitCode !== null,
        );
        expect(ports, output()).not.toBeNull();
        const url = `http://127.0.0.1:${ports![1]}/api/request/as-sent`;
        expect(await (await fetch(url)).json()).toMatchObject({ url });
      } finally {
        await killChild(host);
      }
    });

    it('stops workerd when the preview port is occupied and the host keeps running', async () => {
      const { child: host, output } = await startHost('--occupied');
      try {
        const printed = await eventually(
          async () => output(),
          (text) => text.includes('listeners left for SIGTERM') || host.exitCode !== null,
        );
        expect(printed).toMatch(/the preview did not start: Port \d+ is already in use/);
        expect(printed).toContain('listeners left for SIGTERM 0');
        await expectNoWorkerd();
        const port = /host: other (\d+)/.exec(printed)![1];
        expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(
          'answered by the program',
        );
      } finally {
        await killChild(host);
      }
    });

    it('stops workerd and closes a preview that cannot start, in a program that runs on', async () => {
      const { child: host, output } = await startHost(UNNAMED_PROXY_CONFIG);
      try {
        const printed = await eventually(
          async () => output(),
          (text) => text.includes('listeners left for SIGTERM') || host.exitCode !== null,
        );
        expect(printed).toContain(
          'host: the preview did not start: workerd: the preview cannot serve an app with preview.proxy on this version of Vite: its preview server has no middleware named viteProxyMiddleware.',
        );
        // Vite listens for SIGTERM for each preview, and stops that in `close()` alone.
        expect(printed).toContain('listeners left for SIGTERM 0');
        await expectNoWorkerd();

        const other = await fetch(`http://127.0.0.1:${/other (\d+)/.exec(printed)![1]}`);
        expect(await other.text()).toBe('answered by the program');
        expect(host.exitCode, output()).toBeNull();
      } finally {
        await killChild(host);
      }
    });
  });

  // After the tests above: one preview at a time serves the build, with its data.
  describe('serves HTTPS itself, and leaves the paths of preview.proxy to Vite', () => {
    let elsewhere: Server;
    let secure: { child: StartedServer['child']; port: number; output: () => string };
    const elsewhereRequests: Array<{ method?: string; url?: string; body: string }> = [];

    type Seen = { url: string; headers: Record<string, string> };
    const seenByWorker = async (headers: Record<string, string> = {}): Promise<Seen> => {
      const answer = await send(secure.port, {
        method: 'GET',
        path: '/api/request/over-tls?q=1',
        headers: { host: `localhost:${secure.port}`, ...headers },
        tls: true,
      });
      expect(answer.status, answer.body.toString()).toBe(201);
      return JSON.parse(answer.body.toString()) as Seen;
    };

    beforeAll(async () => {
      if (preview) {
        await killChild(preview.child);
        preview = undefined;
      }
      elsewhere = createServer((req, res) => {
        const chunks: Array<Buffer> = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          elsewhereRequests.push({
            method: req.method,
            url: req.url,
            body: Buffer.concat(chunks).toString(),
          });
          res.setHeader('content-type', 'text/plain');
          res.end('answered elsewhere');
        });
      });
      // Upgrades a connection as a WebSocket server does, and names itself in the answer.
      elsewhere.on('upgrade', (req, socket) => {
        elsewhereRequests.push({ method: req.method, url: req.url, body: 'upgrade' });
        socket.end(
          'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Answered: elsewhere\r\n\r\n',
        );
      });
      await new Promise<void>((resolve) => {
        elsewhere.listen(0, '127.0.0.1', resolve);
      });
      const target = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
      await write(
        playground.root,
        HTTPS_CONFIG,
        HTTPS_CONFIG_SOURCE.replaceAll('__PROXY_TARGET__', target),
      );

      // On a port that the OS chooses, which Vite prints. `startServer` would wait for an
      // answer over plain HTTP.
      const child = spawnTestServer(
        'vp',
        ['preview', '--config', HTTPS_CONFIG, '--host', '127.0.0.1', '--port', '0'],
        { cwd: playground.root },
      );
      const output = collectServerOutput(child);
      const startedAt = Date.now();
      let port: number | undefined;
      while (port === undefined) {
        expect(child.exitCode, output()).toBeNull();
        expect(Date.now() - startedAt, output()).toBeLessThan(30_000);
        await delay(100);
        const printed = /Local:\s+https:\/\/127\.0\.0\.1:(\d+)\//.exec(
          stripVTControlCharacters(output()),
        );
        port = printed ? Number(printed[1]) : undefined;
      }
      secure = { child, port, output };
    });

    afterAll(async () => {
      if (secure) {
        await killChild(secure.child);
      }
      await new Promise((resolve) => {
        elsewhere?.close(resolve);
      });
    });

    it('gives the Worker https: URLs, as the Cloudflare preview does', async () => {
      // A request for a WebSocket goes to workerd another way, and names the scheme too.
      for (const headers of [{}, UPGRADE]) {
        const seen = await seenByWorker(headers);
        expect(seen.url).toBe(`https://localhost:${secure.port}/api/request/over-tls?q=1`);
        // workerd gets plain HTTP from the preview, which names the scheme of its client.
        expect(seen.headers['x-forwarded-proto']).toBe('https');
      }
    });

    it('keeps the scheme that a request names itself, as one from a proxy in front does', async () => {
      const seen = await seenByWorker({ 'x-forwarded-proto': 'http' });
      expect(seen.url).toBe(`http://localhost:${secure.port}/api/request/over-tls?q=1`);
    });

    it('leaves a request for a proxy rule to Vite, with its body', async () => {
      const answer = await send(
        secure.port,
        {
          method: 'PUT',
          path: '/elsewhere/items?q=1',
          headers: { host: `localhost:${secure.port}`, 'content-length': '4' },
          tls: true,
        },
        [new TextEncoder().encode('body')],
      );
      expect(answer.status).toBe(200);
      expect(answer.body.toString()).toBe('answered elsewhere');
      expect(elsewhereRequests).toEqual([
        { method: 'PUT', url: '/elsewhere/items?q=1', body: 'body' },
      ]);
    });

    it('leaves a WebSocket to Vite for a rule that proxies WebSockets, and opens every other one on workerd', async () => {
      // Vite listens for the WebSockets of such a rule itself. A connection that the preview
      // passed on to workerd as well would get two answers.
      const host = `localhost:${secure.port}`;
      const upgrade = (path: string) =>
        send(secure.port, { method: 'GET', path, headers: { host, ...UPGRADE }, tls: true });
      const proxied = await upgrade('/elsewhere/socket');
      expect(proxied.status).toBe(101);
      expect(headerValues(proxied.rawHeaders, 'x-answered')).toEqual(['elsewhere']);
      expect(elsewhereRequests.at(-1)).toEqual({
        method: 'GET',
        url: '/elsewhere/socket',
        body: 'upgrade',
      });

      // The rule for `/ws` proxies HTTP alone. Vite gives a WebSocket below it no answer, so
      // the WebSocket route of the app opens it.
      const opened = await upgrade('/ws/echo');
      expect(opened.status).toBe(101);
      expect(headerValues(opened.rawHeaders, 'x-answered')).toEqual([]);
      expect(headerValues(opened.rawHeaders, 'sec-websocket-accept')).toHaveLength(1);
      // A request on the same path that asks for no WebSocket is one for the rule.
      const overHttp = await send(secure.port, {
        method: 'GET',
        path: '/ws/echo',
        headers: { host },
        tls: true,
      });
      expect(overHttp.body.toString()).toBe('answered elsewhere');
    });

    // A rule can hand a request back to the app, under the URL that its `bypass` returns.
    it('passes a request that a proxy rule hands back on to workerd, under the URL from the rule', async () => {
      const body = new TextEncoder().encode('handed back');
      const answer = await send(
        secure.port,
        {
          method: 'PUT',
          path: '/handed-back/item?q=1',
          headers: { host: `localhost:${secure.port}`, 'content-length': String(body.length) },
          tls: true,
        },
        [body],
      );
      expect(answer.status, answer.body.toString()).toBe(201);
      expect(headerValues(answer.rawHeaders, 'x-from-worker')).toEqual(['yes']);
      expect(JSON.parse(answer.body.toString())).toMatchObject({
        method: 'PUT',
        url: `https://localhost:${secure.port}/api/request/handed-back?by=bypass`,
        bodyLength: body.length,
        bodySha256: sha256(body),
      });
      expect(elsewhereRequests.filter(({ url }) => url?.startsWith('/handed-back'))).toEqual([]);
    });

    it('gives workerd such a request ahead of the files in dist/, which are not the app', async () => {
      // Vite's own preview serves `dist/`, where this file is. The app has no such URL.
      expect(await pathExists(join(playground.root, 'dist/client/hello.txt'))).toBe(true);
      const answer = await send(secure.port, {
        method: 'GET',
        path: '/in-dist',
        headers: { host: `localhost:${secure.port}` },
        tls: true,
      });
      expect(answer.status).toBe(404);
      expect(answer.body.toString()).not.toContain('Hello from a static file');
    });

    it('still passes every other request on to workerd', async () => {
      // The path of the rule, not at the start of the URL.
      const answer = await send(secure.port, {
        method: 'GET',
        path: '/api/request/elsewhere',
        headers: { host: `localhost:${secure.port}` },
        tls: true,
      });
      expect(answer.status).toBe(201);
      expect(headerValues(answer.rawHeaders, 'x-from-worker')).toEqual(['yes']);
      expect(elsewhereRequests.filter(({ url }) => url === '/api/request/elsewhere')).toEqual([]);
    });
  });
});

describe('vp preview of target workerd without a build', () => {
  it('fails with one error that asks for the build, and writes nothing', async () => {
    const playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    try {
      const result = await spawnAsync(
        'vp',
        ['preview', '--host', '127.0.0.1', '--port', '0', '--strictPort'],
        { cwd: playground.root, encoding: 'utf8', timeout: 60_000 },
      );
      const printed = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      expect(result.status, printed).not.toBe(0);
      const message =
        'workerd: there is no build to preview: .void/workerd/wrangler.json does not exist. Run vite build first.';
      expect(printed.split(message)).toHaveLength(2);
      expect(printed).not.toContain('Serving .void/workerd/');
      expect(await pathExists(join(playground.root, '.void/workerd'))).toBe(false);
      expect(await pathExists(join(playground.root, '.void/v3'))).toBe(false);
      expect(await pathExists(join(playground.root, '.wrangler'))).toBe(false);
    } finally {
      await playground.cleanup();
    }
  });
});
