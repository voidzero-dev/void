import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { createServer } from 'vite';
import type { Plugin, ServerOptions, ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const roots: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

/**
 * An app whose middleware records the path of each request it sees and answers
 * `/src/protected` itself.
 */
async function createApp(): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, 'void-dev-source-modules-');
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
  );
  await mkdir(join(root, 'middleware'));
  await writeFile(
    join(root, 'middleware', 'record.ts'),
    [
      "import { defineMiddleware } from 'void';",
      '',
      'export default defineMiddleware((c, next) => {',
      '  ((globalThis as { seen?: Array<string> }).seen ??= []).push(c.req.path);',
      "  if (c.req.path === '/src/protected') return c.text('blocked', 403);",
      '  return next();',
      '});',
      '',
    ].join('\n'),
  );
  await mkdir(join(root, 'routes', 'api'), { recursive: true });
  await writeFile(join(root, 'routes', 'index.ts'), "export const GET = () => 'home';\n");
  await writeFile(
    join(root, 'routes', 'api', 'seen.ts'),
    'export const GET = () => ({ seen: (globalThis as { seen?: Array<string> }).seen ?? [] });\n',
  );
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'greeting.ts'), "export const greeting = 'hello';\n");
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  return root;
}

async function startDevServer(
  root: string,
  options?: ServerOptions,
  plugins: Array<Plugin> = [],
): Promise<ViteDevServer> {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [voidPlugin(), ...plugins],
    server: { host: '127.0.0.1', port: 0, ...options },
  });
  await server.listen();
  return server;
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [file, source] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  }
}

/** Sends `path` and the headers as they are. `fetch()` resolves `..` and sets `Sec-Fetch-Mode`. */
function send(
  server: ViteDevServer,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number | undefined; text: string }> {
  const { address: host, port } = server.httpServer!.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    httpRequest({ host, port, path, headers }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: text.trim() }));
    })
      .on('error', reject)
      .end();
  });
}

const textOf = async (...asked: Parameters<typeof send>): Promise<string> =>
  (await send(...asked)).text;

/** The status of `path`, or 0 while the server restarts. */
async function statusOf(server: ViteDevServer, path: string): Promise<number> {
  const base = server.resolvedUrls?.local[0];
  if (!base) {
    return 0;
  }
  try {
    return (await fetch(new URL(path, base), { redirect: 'manual' })).status;
  } catch {
    return 0;
  }
}

describe('app modules in dev', () => {
  it('serves them from Vite while middleware keeps every other path', async () => {
    const server = await startDevServer(await createApp());
    try {
      const base = server.resolvedUrls!.local[0];
      const module = await fetch(new URL('/src/greeting.ts', base));
      expect(module.status).toBe(200);
      expect(await module.text()).toContain('hello');

      const response = await fetch(new URL('/api/seen', base));
      const { seen } = await response.json<{ seen: Array<string> }>();
      expect(seen).toContain('/api/seen');
      expect(seen).not.toContain('/src/greeting.ts');

      const protectedResponse = await fetch(new URL('/src/protected', base));
      expect(protectedResponse.status).toBe(403);
      expect(await protectedResponse.text()).toBe('blocked');
    } finally {
      await server.close();
    }
  });

  it('serves them from Vite beside routes and rules that start with a parameter', async () => {
    const root = await createApp();
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({
        worker: { compatibility_date: '2026-02-24' },
        routing: { rewrites: { '/~:name': '/people/:name', '/@:name/posts': '/people/:name' } },
      }),
    );
    const answer = "export const GET = (c) => 'route ' + c.req.path;\n";
    await mkdir(join(root, 'routes', 'people'));
    await writeFile(join(root, 'routes', 'people', '[name].ts'), answer);
    await writeFile(join(root, 'routes', '[slug].ts'), answer);
    await mkdir(join(root, 'routes', '[user]'));
    await writeFile(join(root, 'routes', '[user]', 'followers.ts'), answer);
    await mkdir(join(root, 'routes', 'sr[rest]'));
    await writeFile(join(root, 'routes', 'sr[rest]', '[file].ts'), answer);
    await mkdir(join(root, 'lib'));
    await writeFile(join(root, 'lib', 'greeting.ts'), "export const greeting = 'hello';\n");
    const server = await startDevServer(root);
    try {
      const text = async (path: string) =>
        (await fetch(new URL(path, server.resolvedUrls!.local[0]))).text();
      expect(await text('/lib/greeting.ts')).toContain('hello');
      expect(await text('/~ada')).toBe('route /people/ada');
      expect(await text('/@ada/posts')).toBe('route /people/ada');
      expect(await text('/greeting.ts')).toBe('route /greeting.ts');
      expect(await text('/lib/followers')).toBe('route /lib/followers');
      // `sr[rest]/[file]` matches this path, so the route keeps the folder.
      expect(await text('/src/other.ts')).toBe('route /src/other.ts');
      const { seen } = JSON.parse(await text('/api/seen')) as { seen: Array<string> };
      expect(seen).not.toContain('/lib/greeting.ts');
      expect(seen).toContain('/src/other.ts');
    } finally {
      await server.close();
    }
  });

  it('sends module paths under a directory to the Worker once a route claims it', async () => {
    const root = await createApp();
    const server = await startDevServer(root);
    try {
      expect(await statusOf(server, '/src/status.ts')).toBe(404);

      await mkdir(join(root, 'routes', 'src'));
      await writeFile(
        join(root, 'routes', 'src', '[name].ts'),
        'export const GET = () => ({ ok: true });\n',
      );

      await expect.poll(() => statusOf(server, '/src/status.ts'), { timeout: 30_000 }).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('sends module paths under a directory to the Worker once a redirect claims it', async () => {
    const root = await createApp();
    await mkdir(join(root, 'public'));
    await writeFile(join(root, 'public', '_redirects'), '/old / 301\n');
    const server = await startDevServer(root);
    try {
      expect(await statusOf(server, '/src/greeting.ts')).toBe(200);

      await writeFile(join(root, 'public', '_redirects'), '/old / 301\n/src/* /login 302\n');

      await expect.poll(() => statusOf(server, '/src/greeting.ts'), { timeout: 30_000 }).toBe(302);
    } finally {
      await server.close();
    }
  });

  it('runs middleware for modules in a directory that its paths name', async () => {
    const root = await createApp();
    const guard = (paths: string) =>
      writeFile(
        join(root, 'middleware', 'guard.ts'),
        [
          "import { defineMiddleware } from 'void';",
          `export const paths = ['${paths}'];`,
          "export default defineMiddleware((c) => c.text('sign in', 401));",
          '',
        ].join('\n'),
      );
    await guard('/secret/**');
    await mkdir(join(root, 'secret'));
    await writeFile(join(root, 'secret', 'key.ts'), "export const key = 'secret';\n");
    const server = await startDevServer(root);
    try {
      expect(await statusOf(server, '/secret/key.ts')).toBe(401);
      expect(await statusOf(server, '/src/greeting.ts')).toBe(200);

      await guard('/src/**');

      await expect.poll(() => statusOf(server, '/src/greeting.ts'), { timeout: 30_000 }).toBe(401);
    } finally {
      await server.close();
    }
  });

  it('runs middleware for a public file beside source modules', async () => {
    const root = await createApp();
    const guard = "import { defineMiddleware } from 'void';\n";
    await writeFile(
      join(root, 'middleware', 'mark.ts'),
      `${guard}export default defineMiddleware(async (c, next) => { await next(); c.header('X-Middleware', 'yes'); });\n`,
    );
    await mkdir(join(root, 'media'));
    await writeFile(join(root, 'media', 'player.ts'), "export const player = 'player';\n");
    await mkdir(join(root, 'routes', 'media'));
    await writeFile(
      join(root, 'routes', 'media', 'player.ts'),
      "export const GET = () => 'route';\n",
    );
    const segment = join(root, 'public', 'media', 'hls', 'part.ts');
    await mkdir(join(segment, '..'), { recursive: true });
    await writeFile(segment, 'segment');
    const server = await startDevServer(root);
    const ask = async (path: string, method = 'GET') => {
      try {
        const response = await fetch(new URL(path, server.resolvedUrls!.local[0]), { method });
        return [response.status, response.headers.get('X-Middleware')];
      } catch {
        return [0, null];
      }
    };
    try {
      expect(await ask('/media/hls/part.ts')).toEqual([200, 'yes']);
      expect(await ask('/media/hls/part.ts', 'HEAD')).toEqual([200, 'yes']);
      expect(await ask('/media/hls/part.ts', 'POST')).toEqual([405, 'yes']);
      expect(await ask('/src/greeting.ts')).toEqual([200, null]);

      // Modules skip middleware again once the last public file is gone, and not with a new one.
      await rm(segment);
      await expect.poll(() => ask('/media/player.ts'), { timeout: 30_000 }).toEqual([200, null]);
      await writeFile(segment, 'segment');
      await expect
        .poll(() => ask('/media/hls/part.ts', 'POST'), { timeout: 30_000 })
        .toEqual([405, 'yes']);
    } finally {
      await server.close();
    }
  });

  it('decides for each URL in a folder that has modules, routes and public files', async () => {
    const root = await createApp();
    const files = {
      'middleware/mark.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => { await next(); c.header('X-Middleware', 'yes'); });
`,
      'routes/src/about.ts': "export const GET = () => 'about';\n",
      'public/src/hello.ts.html': '<p>hello</p>',
      'public/src/demo.ts/index.html': '<p>demo</p>',
    };
    await writeFiles(root, files);
    const server = await startDevServer(root);
    const restart = vi.spyOn(server, 'restart');
    const ask = async (path: string) => {
      const response = await fetch(new URL(path, server.resolvedUrls!.local[0]), {
        redirect: 'manual',
      });
      const { status, headers } = response;
      return [status, headers.get('X-Middleware'), headers.get('location')];
    };
    try {
      expect(await ask('/src/greeting.ts')).toEqual([200, null, null]);
      expect(await ask('/src/about')).toEqual([200, 'yes', null]);
      expect(await ask('/src/hello.ts')).toEqual([200, 'yes', null]);
      expect(await ask('/src/hello.ts.html')).toEqual([307, 'yes', '/src/hello.ts']);
      expect(await ask('/src/demo.ts')).toEqual([307, 'yes', '/src/demo.ts/']);
      expect(await ask('/src/demo.ts/')).toEqual([200, 'yes', null]);

      // Each change counts for the next request.
      await writeFile(join(root, 'public/src/later.ts.html'), '<p>later</p>');
      await expect.poll(() => ask('/src/later.ts')).toEqual([200, 'yes', null]);
      await rm(join(root, 'public/src/hello.ts.html'));
      await expect.poll(async () => (await ask('/src/hello.ts'))[1]).toBeNull();
      await mkdir(join(root, 'lib'));
      await writeFile(join(root, 'lib/late.ts'), "export const late = 'late';\n");
      await expect.poll(() => ask('/lib/late.ts')).toEqual([200, null, null]);
      expect(restart).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('runs only the middleware that a module needs, and lets that call the app', async () => {
    const root = await createApp();
    await writeFiles(root, {
      'middleware/user.ts': `import { defineMiddleware } from 'void';
import { fetch } from 'void/client';
export default defineMiddleware(async (c, next) => {
  if (c.req.path !== '/api/user') c.header('X-User', (await fetch('/api/user')).name);
  await next();
});
`,
      'routes/api/user.ts': "export const GET = () => ({ name: 'Ada' });\n",
      // A rule for another hostname says nothing about these requests.
      'public/_redirects': 'https://www.example.com/* https://example.com/:splat 301\n',
      'src/data.json': '{ "label": "data" }\n',
    });
    const server = await startDevServer(root);
    const ask = async (path: string) => {
      const response = await fetch(new URL(path, server.resolvedUrls!.local[0]), {
        headers: { 'Sec-Fetch-Dest': 'script' },
      });
      const isModule = response.headers.get('content-type')?.startsWith('text/javascript');
      return [response.status, isModule, response.headers.get('X-User')];
    };
    try {
      expect(await ask('/src/data.json?import')).toEqual([200, true, 'Ada']);
      expect(await ask('/src/greeting.ts')).toEqual([200, true, null]);
    } finally {
      await server.close();
    }
  });

  it.each(['cloudflare', 'node'] as const)(
    'answers with a route beside a file whatever a page loaded before, with target %s',
    async (target) => {
      const root = await createApp();
      await writeFiles(root, {
        ...(target === 'node' && { 'void.json': JSON.stringify({ target }) }),
        'routes/docs/[...path].ts': "export const GET = (c) => 'route ' + c.req.path;\n",
        'docs/guide.md': '# Guide\n',
        'docs/movie.mp4': 'movie',
        'docs/v1.2/index.md': '# Version 1.2\n',
        // Vite adds the extension of a file to find one.
        'docs/v1.3.json': '{}\n',
        'docs/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
        'docs/page.ts': "import logo from './logo.svg?url';\nexport default logo;\n",
        'docs/page.css': 'main { color: red }\n',
      });
      // As Tailwind does for each file that can have class names.
      const scan: Plugin = {
        name: 'scan',
        transform(_code, id) {
          if (id.includes('page.css')) {
            for (const file of ['guide.md', 'movie.mp4', 'logo.svg', 'page.ts']) {
              this.addWatchFile(join(root, 'docs', file));
            }
          }
        },
      };
      const server = await startDevServer(root, {}, [scan]);
      const ask = (path: string, headers: Record<string, string>, host = 'localhost') =>
        textOf(server, `/docs${path}`, { host, ...headers });
      const asModule = { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' };
      const expectRoute = async () => {
        for (const path of ['/guide.md', '/movie.mp4', '/v1.2', '/v1.3', '/logo.svg', '/page.ts']) {
          for (const kind of ['empty', 'image', 'video', 'style', 'script', 'document']) {
            const headers = { 'sec-fetch-dest': kind, 'sec-fetch-mode': 'no-cors' };
            expect(await ask(path, headers), `${kind} ${path}`).toBe(`route /docs${path}`);
          }
        }
        // Plain HTTP from another computer, where the browser doesn't say what it loads.
        const plain = { accept: '*/*', referer: 'http://192.0.2.1/' };
        expect(await ask('/guide.md', plain, '192.0.2.1')).toBe('route /docs/guide.md');
        expect(await ask('/page.ts', plain, '192.0.2.1')).toContain('/docs/logo.svg');
        expect(await ask('/page.ts', {})).toBe('route /docs/page.ts');
      };
      try {
        await expectRoute();
        expect(await ask('/page.css', asModule)).toContain('color: red');
        expect(await ask('/page.ts', asModule)).toContain('/docs/logo.svg');
        expect(await ask('/logo.svg?import&url', asModule)).toContain('export default');
        for (const kind of ['worker', 'serviceworker']) {
          const headers = { 'sec-fetch-dest': kind };
          expect(await ask('/page.ts', headers)).toContain('/docs/logo.svg');
        }
        await expectRoute();

        await rm(join(root, 'docs/guide.md'));
        await expect
          .poll(() => ask('/guide.md', { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' }))
          .toBe('route /docs/guide.md');
        await expectRoute();
      } finally {
        await server.close();
      }
    },
  );

  it.each(['cloudflare', 'node'] as const)(
    'finds a module without its extension where the app has nothing, with target %s',
    async (target) => {
      const root = await createApp();
      await writeFiles(root, {
        ...(target === 'node' && { 'void.json': JSON.stringify({ target }) }),
        'src/view.v2.ts': "export const view = 'second';\n",
      });
      const server = await startDevServer(root);
      const headers = { host: 'localhost', 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' };
      try {
        expect(await textOf(server, '/src/greeting', headers)).toContain('hello');
        expect(await textOf(server, '/src/view.v2', headers)).toContain('second');
        expect(await textOf(server, '/src/view.v2?import', headers)).toContain('second');
      } finally {
        await server.close();
      }
    },
  );

  it('answers a URL that it cannot decode', async () => {
    const server = await startDevServer(await createApp());
    try {
      for (const name of ['%00', '%', '%zz', '%c3%28', '%ff', '%2500']) {
        for (const path of [
          `/${name}`,
          `/src/${name}.ts`,
          `/src/${name}.css`,
          `/none/a.png${name}`,
        ]) {
          for (const kind of ['script', 'image', 'empty', 'document']) {
            const headers = { host: 'localhost', 'sec-fetch-dest': kind };
            expect((await send(server, path, headers)).status, `${kind} ${path}`).toBe(404);
          }
        }
      }
      expect(await textOf(server, '/', { host: 'localhost' })).toBe('home');
    } finally {
      await server.close();
    }
  });

  it('runs middleware for a public file at every URL that leads to it', async () => {
    const root = await createApp();
    await writeFiles(root, {
      'middleware/sign-in.ts': `import { defineMiddleware } from 'void';
export const paths = ['/**', '!/assets/**'];
export default defineMiddleware((c) => c.text('sign in', 401));
`,
      'public/src/hello.ts': 'a public file',
      'public/secret.txt': 'a public file',
      // Vite has no list of the public files once there is a link.
      'private/twin.json': '"a public file"',
      'media/part.ts': 'export {};\n',
      'public/media/part.ts': 'a public file',
    });
    await symlink(join(root, 'private'), join(root, 'public', 'linked'), 'junction');
    const server = await startDevServer(root);
    try {
      expect(await textOf(server, '/src/greeting.ts', { host: 'localhost' })).toContain('hello');
      for (const host of ['localhost', 'localhost:5173/src/greeting.ts?']) {
        expect(await textOf(server, '/secret.txt', { host }), host).not.toContain('public');
      }
      for (const path of [
        '/src/hello.ts',
        '/src//../src/hello.ts',
        '/src/..//src/hello.ts',
        '/none/../src/hello.ts',
        '/src/%2e%2e/src/hello.ts',
        '/linked/twin.json',
        '/media/part.ts',
        // Another case opens the same file on macOS and Windows.
        '/MEDIA/PART.TS',
        '/SRC/HELLO.TS',
        '/LINKED/TWIN.JSON',
      ]) {
        for (const kind of ['script', 'image', 'empty', 'document']) {
          const headers = {
            host: 'localhost',
            'sec-fetch-dest': kind,
            'sec-fetch-mode': kind === 'script' ? 'cors' : 'no-cors',
          };
          expect(await textOf(server, path, headers), `${kind} ${path}`).not.toContain('public');
        }
      }
    } finally {
      await server.close();
    }
  });

  it('keeps its token from a server behind a proxy in the Vite config', async () => {
    const root = await createApp();
    const seen: Array<IncomingHttpHeaders> = [];
    const backend = createHttpServer(({ headers }, response) => {
      seen.push(headers);
      response.end('backend');
    });
    await new Promise<void>((resolve) => {
      backend.listen(0, '127.0.0.1', resolve);
    });
    const target = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    const server = await startDevServer(root, {
      proxy: { '/node_modules/legacy': target, '^/src/shared/.*': target },
    });
    try {
      for (const path of ['/node_modules/legacy/a.js', '/src/shared/widget.ts']) {
        const response = await fetch(new URL(path, server.resolvedUrls!.local[0]));
        expect(await response.text()).toBe('backend');
      }
      expect(seen).toHaveLength(2);
      const names = seen.flatMap((headers) => Object.keys(headers));
      expect(names.filter((name) => name.includes('void'))).toEqual([]);
    } finally {
      await server.close();
      await new Promise((resolve) => {
        backend.close(resolve);
      });
    }
  });

  it.each(['/src/*', '*'])('applies a header rule for %s to modules', async (pattern) => {
    const root = await createApp();
    await mkdir(join(root, 'public'));
    const server = await startDevServer(root);
    const header = async () => {
      const response = await fetch(new URL('/src/greeting.ts', server.resolvedUrls!.local[0]));
      return response.headers.get('cross-origin-embedder-policy');
    };
    try {
      expect(await header()).toBeNull();

      await writeFile(
        join(root, 'public', '_headers'),
        `${pattern}\n  Cross-Origin-Embedder-Policy: require-corp\n`,
      );

      await expect.poll(header, { timeout: 30_000 }).toBe('require-corp');
    } finally {
      await server.close();
    }
  });
});
