import dns from 'node:dns';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { createServer } from 'vite';
import type { ServerOptions, ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { createPackageFixtureDir, getFreePort } from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

/** Where the last server listens: `dev.localhost` is `::1` on some systems. */
let address = '127.0.0.1';

const packageRoot = join(import.meta.dirname, '../..');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** An app whose middleware answers every request for a subdomain, as in the Subdomains guide. */
const FILES = {
  'package.json': JSON.stringify({ type: 'module' }),
  'middleware/01.preview.ts': `import { defineMiddleware } from 'void';

export default defineMiddleware((c, next) => {
  const { hostname, pathname, search } = new URL(c.req.url);
  if (!/^x7k2\\./.test(hostname)) return next();
  if (c.req.path.startsWith('/through/')) return c.env.ASSETS.fetch(new URL(c.req.path.slice(8), c.req.url));
  const answer = 'worker ' + hostname + ' ' + pathname + search;
  if (c.req.header('upgrade') !== 'websocket') return c.text(answer);
  const protocol = c.req.header('sec-websocket-protocol');
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.send(answer + ' ' + protocol);
  const headers = { 'sec-websocket-protocol': protocol };
  return new Response(null, { status: 101, webSocket: client, headers });
});
`,
  'routes/index.ts': "export const GET = () => 'home';\n",
  'src/main.ts': "export const main = 'the app';\n",
};

async function start(
  server: ServerOptions = {},
  routing: Record<string, unknown> = { subdomains: true },
): Promise<{ dev: ViteDevServer; port: number }> {
  const root = await createPackageFixtureDir(packageRoot, 'void-dev-subdomains-');
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries({
    ...FILES,
    'void.json': JSON.stringify({ worker: { compatibility_date: '2026-02-24' }, routing }),
  })) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  }
  vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const dev = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [voidPlugin()],
    server: { host: '127.0.0.1', port: 0, ...server },
  });
  onTestFinished(() => dev.close());
  await dev.listen();
  const listening = dev.httpServer!.address() as AddressInfo;
  address = listening.address;
  return { dev, port: listening.port };
}

/** Added to each failure, because the plugin relies on how two other packages work inside. */
const UPSTREAM =
  'If this broke with an update of Vite or @cloudflare/vite-plugin, see src/plugin-dev-subdomains.ts: ' +
  'the Cloudflare plugin has to compare req.url with its rules and send req.originalUrl, and both have ' +
  "to find Vite's sockets by the exact text of Sec-WebSocket-Protocol.";

/** Requests `path` with a Host header, since not every system resolves `*.localhost`. */
function get(port: number, host: string, path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    httpRequest({ host: address, port, path, headers: { host } }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text }));
    })
      .on('error', reject)
      .end();
  });
}

/** Opens a WebSocket and resolves with its protocol and first message, or the refusal's status. */
function openSocket(
  port: number,
  host: string,
  path: string,
  protocol: string,
): Promise<{ protocol?: string | undefined; message?: string; status?: number }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: address,
      port,
      path,
      headers: {
        host,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-protocol': protocol,
      },
    });
    request.on('upgrade', (response, socket, head) => {
      const read = (frame: Buffer) => {
        if (frame.length < 2) {
          return;
        }
        socket.destroy();
        // Server frames aren't masked, and these messages are shorter than 126 bytes.
        const message = frame.subarray(2, 2 + (frame[1] & 0x7f)).toString();
        resolve({ protocol: response.headers['sec-websocket-protocol'], message });
      };
      socket.on('data', read);
      socket.on('error', reject);
      read(head);
    });
    // A socket that neither Vite nor the Worker takes stays open without an answer.
    request.setTimeout(4000, () => {
      request.destroy(new Error(`Nothing answered the ${protocol} socket. ${UPSTREAM}`));
    });
    request.on('response', (response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0 });
    });
    request.on('error', reject);
    request.end();
  });
}

describe('subdomains in dev', () => {
  it('sends every request for a subdomain to the Worker, and none for localhost', async () => {
    const { port } = await start();
    const name = `x7k2.localhost:${port}`;
    for (const path of [
      '/',
      '/src/main.ts',
      '/src/main.ts?import&t=1',
      '/@vite/client',
      '/@id/void',
      '/@fs/etc/hosts',
      '/node_modules/void/package.json',
      '/__debug',
    ]) {
      expect(await get(port, name, path), `${path} didn't reach the Worker. ${UPSTREAM}`).toEqual({
        status: 200,
        text: `worker x7k2.localhost ${path}`,
      });
    }
    // The app's own files answer there when the Worker asks for them, as in production.
    expect((await get(port, name, '/through/src/main.ts')).text).toContain('the app');
    expect((await get(port, name, '/through/@vite/client')).text).toContain('createHotContext');

    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
      expect((await get(port, host, '/src/main.ts')).text).toContain('the app');
      expect((await get(port, host, '/@vite/client')).text).toContain('createHotContext');
      expect((await get(port, host, '/')).text).toBe('home');
    }
  });

  it("sends the WebSockets of a subdomain to the Worker, also with Vite's protocol", async () => {
    const { dev, port } = await start();
    const token = `/?token=${dev.config.webSocketToken}`;
    for (const protocol of ['vite-hmr', 'vite-ping', 'chat']) {
      expect(
        await openSocket(port, `x7k2.localhost:${port}`, token, protocol),
        `The ${protocol} socket didn't reach the Worker. ${UPSTREAM}`,
      ).toEqual({
        protocol,
        message: `worker x7k2.localhost ${token} ${protocol}`,
      });
    }
    expect(await openSocket(port, `localhost:${port}`, token, 'vite-hmr')).toEqual({
      protocol: 'vite-hmr',
      message: '{"type":"connected"}',
    });
  });

  it('keeps hot reload on its own port', async () => {
    const hmrPort = await getFreePort();
    const { dev } = await start({ hmr: { port: hmrPort, host: '127.0.0.1' } });
    const token = `/?token=${dev.config.webSocketToken}`;
    expect(await openSocket(hmrPort, `localhost:${hmrPort}`, token, 'vite-hmr')).toMatchObject({
      message: '{"type":"connected"}',
    });
  });

  it('works for subdomains of server.host', async () => {
    // Windows doesn't resolve subdomains of localhost.
    const lookup = dns.lookup as (name: string, ...rest: Array<unknown>) => void;
    vi.spyOn(dns, 'lookup').mockImplementation((name: string, ...rest: Array<unknown>) => {
      lookup(name === 'dev.localhost' ? '127.0.0.1' : name, ...rest);
    });
    const { dev, port } = await start({ host: 'dev.localhost' });
    const token = `/?token=${dev.config.webSocketToken}`;
    expect((await get(port, `dev.localhost:${port}`, '/src/main.ts')).text).toContain('the app');
    expect(await openSocket(port, `dev.localhost:${port}`, token, 'vite-hmr')).toMatchObject({
      message: '{"type":"connected"}',
    });
    expect((await get(port, `x7k2.dev.localhost:${port}`, '/src/main.ts')).text).toBe(
      'worker x7k2.dev.localhost /src/main.ts',
    );
  });

  it('leaves them alone without the setting', async () => {
    const { port } = await start({}, {});
    const { text } = await get(port, `x7k2.localhost:${port}`, '/src/main.ts');
    expect(text).toContain('the app');
  });
});
