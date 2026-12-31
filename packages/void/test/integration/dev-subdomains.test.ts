import dns from 'node:dns';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'vite';
import type { ServerOptions, UserConfig, ViteDevServer } from 'vite';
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
  files: Record<string, string> = {},
  build: UserConfig['build'] = {},
): Promise<{ dev: ViteDevServer; port: number }> {
  const root = await createPackageFixtureDir(packageRoot, 'void-dev-subdomains-');
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries({
    ...FILES,
    ...files,
    'void.json': JSON.stringify({ worker: { compatibility_date: '2026-02-24' }, routing }),
  })) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  }
  vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const dev = await createServer({
    root,
    build,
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

/** How a browser asks for a module script or an import of one. */
const AS_MODULE = { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' };

/** What a request gets, without the headers that differ for each one. */
function exchange(
  port: number,
  host: string,
  path: string,
  method: string,
  headers: Record<string, string>,
): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: address, port, path, method, headers: { ...headers, host } },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => {
          const {
            date: _date,
            connection: _connection,
            'keep-alive': _keepAlive,
            'transfer-encoding': _transferEncoding,
            'content-length': _contentLength,
            // Says that Vite answered after the app. Once Vite has a file, the app leaves it to Vite.
            'x-void-routing': _routing,
            ...rest
          } = response.headers;
          // The app adds the charset to a module. Browsers read every module as UTF-8.
          // Hono writes `text/plain;charset=UTF-8` with a space when middleware also sets a header.
          if (rest['content-type']) {
            rest['content-type'] = rest['content-type']
              .replace('; ', ';')
              .toLowerCase()
              .replace('text/javascript;charset=utf-8', 'text/javascript');
          }
          resolve({ status: response.statusCode, headers: rest, text });
        });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

describe('subdomains in dev', () => {
  it.each([
    ['a route that matches every path', '[...slug]'],
    ['no such route', 'guide'],
  ])('answers as on localhost, after its middleware, with %s', async (_name, route) => {
    const { port } = await start(
      {},
      {
        subdomains: true,
        redirects: { '/old': '/new' },
        headers: { '/src/*': ['X-Rule: yes'], '/*.txt': ['X-Rule: yes'] },
      },
      {
        'middleware/02.seen.ts': `import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  if (new URL(c.req.url).hostname !== 'app.localhost') return next();
  c.header('X-Seen-First', 'yes');
  await next();
  c.header('X-Seen-Last', 'yes');
});
`,
        [`routes/${route}.ts`]: "export default (c) => c.text('route ' + c.req.path);\n",
        'src/view.tsx': 'export const view = () => null;\n',
        'src/style.css': 'body { color: red }\n',
        'src/data.json': '{"a":1}\n',
        'public/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
        'public/movie.txt': '0123456789\n',
      },
    );
    const paths = [
      '/',
      '/guide',
      '/old',
      '/@vite/client',
      '/@vite/env',
      '/@vite/missing',
      '/@id/__x00__virtual:missing',
      '/@id/void/client',
      '/@fs/etc/hosts',
      `/@fs${packageRoot}/package.json`,
      '/node_modules/void/package.json',
      '/node_modules/.vite/deps/missing.js',
      '/src/main.ts',
      '/src/main.ts?import&t=1',
      '/src/main',
      '/src/view.tsx',
      '/src/missing.ts',
      '/src/style.css',
      '/src/style.css?direct',
      '/src/data.json',
      '/logo.svg',
      '/logo.svg?import',
      '/movie.txt',
      '/__void/ping',
      '/__void/missing',
    ];
    const requests: Array<[string, Record<string, string>]> = [
      ['GET', {}],
      ['GET', AS_MODULE],
      ['GET', { 'sec-fetch-dest': 'document', accept: 'text/html' }],
      ['GET', { range: 'bytes=0-3' }],
      ['GET', { 'if-none-match': '*' }],
      ['HEAD', {}],
      ['POST', { 'content-length': '0' }],
      ['PUT', { 'content-length': '0' }],
      ['DELETE', {}],
      ['OPTIONS', {}],
    ];
    const differences: Array<unknown> = [];
    const passed = new Set<string>();
    for (const path of paths) {
      for (const [method, headers] of requests) {
        const asked = [path, method, headers] as const;
        const local = await exchange(port, `localhost:${port}`, ...asked);
        const subdomain = await exchange(port, `app.localhost:${port}`, ...asked);
        const { 'x-seen-first': first, 'x-seen-last': last, ...rest } = subdomain.headers;
        if (first === 'yes' && last === 'yes') {
          passed.add(path);
        }
        // On `localhost` these skip the app. On a subdomain, its routes and its 404 answer what Vite doesn't.
        const skipsApp = /^\/(?:@|node_modules\/)|^\/src\/missing\.ts/.test(path);
        if (skipsApp && (headers !== AS_MODULE || local.status !== 200)) {
          continue;
        }
        if (!isDeepStrictEqual({ ...subdomain, headers: rest }, local)) {
          differences.push({ asked, local, subdomain });
        }
      }
    }
    expect(differences).toEqual([]);
    // A redirect rule comes before middleware everywhere, and the app gets none of Void's own paths.
    expect(paths.filter((path) => !passed.has(path))).toEqual([
      '/old',
      '/__void/ping',
      '/__void/missing',
    ]);
  });

  it.each([
    ['assets', '/assets'],
    ['static/app', '/static/app'],
    ['static/app', '/static'],
  ])(
    "leaves Vite's URLs out of middleware that leaves out the build's files, with assetsDir %s and !%s/**",
    async (assetsDir, folder) => {
      const signIn = (
        paths: Array<string>,
        page: string,
      ) => `import { defineMiddleware } from 'void';

export const paths = ${JSON.stringify(paths)};

export default defineMiddleware((c, next) => (c.req.path === '${page}' ? next() : c.redirect('${page}')));
`;
      const { port } = await start(
        {},
        { subdomains: true },
        {
          'middleware/02.sign-in.ts': signIn(['/**', `!${folder}/**`], '/login'),
          'routes/login.ts': "export const GET = () => 'sign in';\n",
        },
        { assetsDir },
      );
      const read = async (host: string, path: string, kind = {}) => {
        const asked = [`${host}:${port}`, path, 'GET', kind] as const;
        const { status, headers, text } = await exchange(port, ...asked);
        return { status, location: headers.location, text };
      };
      for (const host of ['localhost', 'team.localhost']) {
        expect((await read(host, '/@vite/client', AS_MODULE)).text).toContain('createHotContext');
        expect((await read(host, '/src/main.ts', AS_MODULE)).text).toContain('the app');
        expect(await read(host, '/login')).toMatchObject({ status: 200, text: 'sign in' });
        for (const path of ['/', '/private', '/src']) {
          expect(await read(host, path)).toMatchObject({ status: 302, location: '/login' });
        }
      }
      // The middleware for previews has no `paths`, so it still gets every request.
      for (const path of ['/', '/src/main.ts', '/@vite/client', `/${assetsDir}/main.js`]) {
        expect((await read('x7k2.localhost', path, AS_MODULE)).text).toBe(
          `worker x7k2.localhost ${path}`,
        );
      }
      expect(await openSocket(port, `x7k2.localhost:${port}`, '/', 'vite-hmr')).toEqual({
        protocol: 'vite-hmr',
        message: 'worker x7k2.localhost / vite-hmr',
      });
    },
  );

  it("runs middleware for Vite's URLs when it runs for a file that the build makes", async () => {
    const { port } = await start(
      {},
      { subdomains: true },
      {
        'middleware/02.refuse.ts': `export const paths = ['/**', '!/assets/open/**'];

export default (c) => c.text('refused ' + c.req.path, 403);
`,
      },
    );
    for (const path of ['/@vite/client', '/src/main.ts']) {
      const asked = [`team.localhost:${port}`, path, 'GET', AS_MODULE] as const;
      expect(await exchange(port, ...asked)).toMatchObject({
        status: 403,
        text: `refused ${path}`,
      });
    }
  });

  it('tells a page of the app that the dev server is back after a restart', async () => {
    const { dev, port } = await start();
    const own = `own.localhost:${port}`;
    const preview = `x7k2.localhost:${port}`;
    await openSocket(port, own, `/?token=${dev.config.webSocketToken}`, 'vite-hmr');
    await openSocket(port, preview, '/?token=another', 'vite-hmr');
    await dev.restart();
    // The page asks without a token, because the new server has another one.
    expect(await openSocket(port, own, '/', 'vite-ping')).toEqual({
      protocol: 'vite-ping',
      // Vite only closes the socket, with code 1000.
      message: '\u0003\ufffd',
    });
    expect(await openSocket(port, preview, '/', 'vite-ping')).toEqual({
      protocol: 'vite-ping',
      message: 'worker x7k2.localhost / vite-ping',
    });
  });

  it.each<[string, ServerOptions['hmr']]>([
    ['the defaults', undefined],
    ['path', { path: '/custom-ws' }],
    ['overlay', { overlay: false }],
    ['false', false],
  ])("connects the app's own hot reload client with server.hmr: %s", async (_name, hmr) => {
    const { dev, port } = await start({ hmr });
    const path = (typeof hmr === 'object' && hmr.path) || '/';
    const own = `${path}?token=${dev.config.webSocketToken}`;
    const host = `x7k2.localhost:${port}`;
    expect(await openSocket(port, host, own, 'vite-hmr')).toEqual({
      protocol: 'vite-hmr',
      message: '{"type":"connected"}',
    });
    // The app that a preview shows has its own Vite, with another token.
    const preview = `${path}?token=another`;
    expect(await openSocket(port, host, preview, 'vite-hmr')).toEqual({
      protocol: 'vite-hmr',
      message: `worker x7k2.localhost ${preview} vite-hmr`,
    });
  });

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
    for (const path of ['/', '/?token=another']) {
      for (const protocol of ['vite-hmr', 'vite-ping', 'chat']) {
        expect(
          await openSocket(port, `x7k2.localhost:${port}`, path, protocol),
          `The ${protocol} socket didn't reach the Worker. ${UPSTREAM}`,
        ).toEqual({
          protocol,
          message: `worker x7k2.localhost ${path} ${protocol}`,
        });
      }
    }
    const token = `/?token=${dev.config.webSocketToken}`;
    expect(await openSocket(port, `localhost:${port}`, token, 'vite-hmr')).toEqual({
      protocol: 'vite-hmr',
      message: '{"type":"connected"}',
    });
  });

  it('stays up after a socket for a URL that is not valid', async () => {
    const { port } = await start();
    const host = `x7k2.localhost:${port}`;
    expect(await openSocket(port, host, '//a%2fb', 'vite-hmr')).toMatchObject({
      message: expect.stringContaining('worker'),
    });
    await openSocket(port, host, 'http://[/', 'vite-hmr').catch(() => {});
    expect((await get(port, `localhost:${port}`, '/')).text).toBe('home');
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
