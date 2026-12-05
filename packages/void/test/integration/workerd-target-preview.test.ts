import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import spawn from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

function build(root: string): { status: number | null; output: string } {
  const result = spawn.sync('vp', ['build'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Every path below `dir`, relative to it, without the paths in `skip` and what is below them.
 * Links are listed, not followed: a recursive `readdirSync` would walk through every package
 * that the copy's `node_modules` links to.
 */
function paths(dir: string, skip: ReadonlyArray<string>, prefix = ''): Array<string> {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (skip.includes(path)) {
        return [];
      }
      return entry.isDirectory() ? [path, ...paths(dir, skip, path)] : [path];
    })
    .sort();
}

/** A digest of each file of the build that workerd serves, without its state. */
function builtFiles(output: string): Record<string, string> {
  return Object.fromEntries(
    paths(output, ['.wrangler'])
      .filter((path) => statSync(join(output, path)).isFile())
      .map((path) => [path, sha256(readFileSync(join(output, path)))]),
  );
}

/** Routes added to the copy: what the Worker saw of a request, a slow stream and some logs. */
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
};

type Answer = { status: number; rawHeaders: Array<string>; body: Buffer };

/** Sends a request with exactly these headers, Host included. A body in parts goes chunked. */
function send(
  port: number,
  options: { method: string; path: string; headers: Record<string, string> },
  body: Array<Uint8Array> = [],
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: '127.0.0.1', port, setHost: false, ...options },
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

const json = (value: unknown) => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
});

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
  function processes(): Array<{ pid: number; ppid: number; args: string }> {
    return execFileSync('ps', ['-ww', '-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
      .split('\n')
      .flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] }] : [];
      });
  }

  /** The workerd processes that a preview of this copy started. */
  function previewWorkerd(): Array<{ pid: number; ppid: number }> {
    const directory = join(realpathSync(playground.root), '.void', 'workerd');
    return processes().filter(
      ({ args }) => /workerd(\.exe)?\s+serve\s/.test(args) && args.includes(directory),
    );
  }

  /** Waits until no workerd of this copy runs, for at most `ms`. */
  async function expectNoWorkerd(ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while (previewWorkerd().length > 0 && Date.now() < deadline) {
      await delay(100);
    }
    expect(previewWorkerd()).toEqual([]);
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
    playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    for (const [path, content] of Object.entries(ROUTES)) {
      write(playground.root, path, content);
    }
    const built = build(playground.root);
    expect(built.status, built.output).toBe(0);
    output = join(playground.root, '.void/workerd');
    filesAfterBuild = paths(playground.root, ['node_modules']);
    buildBefore = builtFiles(output);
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
      for (const { pid } of previewWorkerd()) {
        process.kill(pid, 'SIGKILL');
      }
    }
    playground?.cleanup();
  });

  describe('serves the build', () => {
    const base = () => preview!.base;

    it('says that standalone workerd serves .void/workerd/', () => {
      expect(preview!.output()).toContain(`Serving .void/workerd/ with workerd ${workerdVersion}.`);
    });

    it('serves API routes', async () => {
      const health = await fetch(`${base()}/api/health`);
      expect(health.status).toBe(200);
      expect(health.headers.get('content-type')).toContain('application/json');
      expect(await health.json()).toEqual({ status: 'ok', app: 'workerd-app' });

      const echo = await fetch(`${base()}/api/echo/alice?q=1`);
      expect(await echo.json()).toEqual({ name: 'alice', query: '1' });

      const missing = await fetch(`${base()}/api/does-not-exist`);
      expect(missing.status).toBe(404);
      await missing.text();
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

    it('shows what the Worker logs', async () => {
      expect(await (await fetch(`${base()}/api/log`)).json()).toEqual({ logged: true });
      const deadline = Date.now() + 5000;
      while (!preview!.output().includes('stderr marker') && Date.now() < deadline) {
        await delay(100);
      }
      expect(preview!.output()).toContain('workerd-preview stdout marker');
      expect(preview!.output()).toContain('workerd-preview stderr marker');
    });

    it('serves the server-rendered page', async () => {
      const response = await fetch(`${base()}/`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('<h1 id="ssr-title">Void on workerd</h1>');
      expect(html).toContain('<p id="ssr-answer">loader-answer:<!-- -->42</p>');
    });

    it('serves static files, and fingerprinted assets with an immutable cache policy', async () => {
      const hello = await fetch(`${base()}/hello.txt`);
      expect(hello.status).toBe(200);
      expect(hello.headers.get('content-type')).toContain('text/plain');
      expect(await hello.text()).toBe(
        readFileSync(join(playground.root, 'public/hello.txt'), 'utf8'),
      );

      const script = readdirSync(join(output, 'assets/assets')).find((file) =>
        /^pages-client-.+\.js$/.test(file),
      );
      expect(script).toBeDefined();
      const asset = await fetch(`${base()}/assets/${script}`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(sha256(new Uint8Array(await asset.arrayBuffer()))).toBe(
        sha256(readFileSync(join(output, 'assets/assets', script!))),
      );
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

    it('runs on standalone workerd: its state, no Miniflare state, and no other files', () => {
      // workerd keeps its state next to the config, where `workerd serve` keeps it too.
      const state = readdirSync(join(output, '.wrangler/state/workerd'));
      expect(state).toEqual(expect.arrayContaining(['kv', 'r2']));
      expect(state.some((entry) => entry.endsWith('-CounterDurableObject'))).toBe(true);
      // Miniflare would keep state in .void/v3/, and the Cloudflare preview a copy of the
      // build in .void/preview-*/ and a pointer in .wrangler/.
      expect(paths(playground.root, ['node_modules', '.void/workerd/.wrangler'])).toEqual(
        filesAfterBuild,
      );
      expect(builtFiles(output)).toEqual(buildBefore);
    });
  });

  // Windows has no SIGINT or SIGTERM for one process: `process.kill` ends it at once, without
  // the shutdown these tests check, and `ps` is not there to list processes.
  describe.skipIf(process.platform === 'win32')('stops workerd with the preview', () => {
    it('stops workerd when the Vite process alone gets SIGINT', async () => {
      // `killChild` would signal every process of the tree, workerd included, and so hide a
      // preview that leaves workerd behind. Only the Vite process gets the signal here.
      const started = previewWorkerd();
      expect(started).toHaveLength(1);
      process.kill(started[0].ppid, 'SIGINT');
      await exitOf(preview!);
      await expectNoWorkerd();
      preview = undefined;
    });

    it('shares data with workerd serve, which reads what the preview wrote', async () => {
      const playgroundRequire = createRequire(join(playground.root, 'package.json'));
      const binary = (playgroundRequire('workerd') as { default: string }).default;
      const server = await startServer((port) => {
        direct = spawnTestServer(
          binary,
          ['serve', '--experimental', '--socket-addr', `http=127.0.0.1:${port}`, '.void/workerd/'],
          { cwd: playground.root },
        );
        return direct;
      }, 20_000);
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

      const exited = once(direct!, 'exit');
      direct!.kill('SIGTERM');
      await exited;
      expect(direct!.exitCode).toBe(0);
      direct = undefined;
    });

    it('reads what workerd serve wrote, and stops workerd when the Vite process gets SIGTERM', async () => {
      preview = await startPreview();
      const counted = await fetch(`${preview.base}/api/counter/shared`);
      expect(await counted.json()).toEqual({ name: 'shared', count: 3 });

      const started = previewWorkerd();
      expect(started).toHaveLength(1);
      process.kill(started[0].ppid, 'SIGTERM');
      await exitOf(preview);
      await expectNoWorkerd();
      preview = undefined;
    });

    it('fails when workerd exits on its own', async () => {
      preview = await startPreview();
      const started = previewWorkerd();
      expect(started).toHaveLength(1);
      process.kill(started[0].pid, 'SIGKILL');
      expect(await exitOf(preview)).toBe(1);
      expect(preview.output()).toContain('workerd was ended by SIGKILL. The preview stops.');
      await expectNoWorkerd();
      preview = undefined;
    });
  });
});

describe('vp preview of target workerd without a build', () => {
  it('fails with one error that asks for the build, and writes nothing', () => {
    const playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    try {
      const result = spawn.sync(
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
      expect(existsSync(join(playground.root, '.void/workerd'))).toBe(false);
      expect(existsSync(join(playground.root, '.void/v3'))).toBe(false);
      expect(existsSync(join(playground.root, '.wrangler'))).toBe(false);
    } finally {
      playground.cleanup();
    }
  });
});
