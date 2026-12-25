import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createServer } from 'vite';
import { describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  collectServerOutput,
  createIsolatedPlayground,
  createPackageFixtureDir,
  killChild,
  spawnTestServer,
} from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

async function withServer(
  setup: (write: (file: string, source: string) => Promise<void>) => Promise<void>,
  test: (
    load: (path: string, init?: RequestInit) => Promise<Response>,
    root: string,
  ) => Promise<void>,
): Promise<void> {
  const root = await createPackageFixtureDir(
    join(import.meta.dirname, '../..'),
    'directory-middleware-',
  );
  const write = async (file: string, source: string) => {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, source);
  };
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  try {
    await write('package.json', '{"type":"module"}');
    await write('void.config.ts', 'export default { target: "node", sourceDir: "app" };');
    await setup(write);
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      server: {
        host: '127.0.0.1',
        port: 0,
        // The test can write the guard again before Chokidar's change throttle expires.
        watch: { awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 10 } },
      },
    });
    try {
      await server.listen();
      await test((path, init) => fetch(new URL(path, server.resolvedUrls!.local[0]), init), root);
    } finally {
      await server.close();
    }
  } finally {
    cwd.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}

const textRoute = 'export const GET = c => c.text("route");';
const notFoundGuard = 'export default c => c.text("directory denial", 404, {"x-denied": "yes"});';

it('applies and removes directory middleware in a running watch build', async () => {
  const { root, cleanup } = await createIsolatedPlayground(
    join(import.meta.dirname, '../../../..'),
    'playground/node-static',
  );
  const routes = join(root, 'routes/admin');
  const guard = join(routes, '_middleware.ts');
  try {
    await mkdir(routes, { recursive: true });
    await rm(join(root, 'pages'), { recursive: true });
    await writeFile(join(root, 'void.config.ts'), 'export default { target: "node" };');
    await writeFile(
      join(root, 'vite.config.ts'),
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    );
    await writeFile(join(routes, 'index.ts'), textRoute);
    const child = spawnTestServer('vp', ['build', '--watch', '--configLoader', 'native'], {
      cwd: root,
      env: { ...process.env, NO_COLOR: '1' },
    });
    const output = collectServerOutput(child);
    const verifyBuild = async (offset: number, body: string) => {
      await vi.waitFor(() => expect(output().slice(offset)).toMatch(/built in [\d.]+(?:ms|s)\./), {
        timeout: 10_000,
      });
      const actual = await execFileAsync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import app from './dist/ssr/app.js'; const response = await app.fetch(new Request('http://localhost/admin')); console.log(await response.text());",
        ],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      expect(actual.trim()).toBe(body);
    };
    try {
      await verifyBuild(0, 'route');
      let offset = output().length;
      await writeFile(guard, 'export default c => c.text("guard");');
      await verifyBuild(offset, 'guard');
      offset = output().length;
      await rm(guard);
      await verifyBuild(offset, 'route');
    } finally {
      await killChild(child);
    }
  } finally {
    await cleanup();
  }
}, 45_000);

describe('directory middleware on actual Node dev requests', () => {
  it('runs guards named with JSX file extensions', async () => {
    await withServer(
      async (write) => {
        await write(
          'app/routes/tsx/_middleware.tsx',
          `/** @jsxImportSource hono/jsx */
export default c => c.html(<p>Sign in to see the report.</p>, 401);`,
        );
        await write(
          'app/routes/jsx/_middleware.jsx',
          'export default c => c.text("jsx guard", 401);',
        );
        await write('app/routes/tsx/report.ts', textRoute);
        await write('app/routes/jsx/report.ts', textRoute);
      },
      async (load) => {
        for (const [path, body] of [
          ['/tsx/report', '<p>Sign in to see the report.</p>'],
          ['/jsx/report', 'jsx guard'],
        ]) {
          const response = await load(path);
          expect(response.status, path).toBe(401);
          expect(await response.text(), path).toBe(body);
        }
      },
    );
  });

  it('keeps the response a route assigns before returning void', async () => {
    await withServer(
      async (write) => {
        const route = "export const GET = c => { c.res = c.text('created', 201); };";
        await write('app/routes/plain.ts', route);
        await write('app/routes/guarded/index.ts', route);
        await write(
          'app/routes/guarded/_middleware.ts',
          'export default async (c, next) => { await next(); };',
        );
      },
      async (load) => {
        for (const path of ['/plain', '/guarded']) {
          const response = await load(path);
          expect(response.status, path).toBe(201);
          expect(await response.text(), path).toBe('created');
        }
      },
    );
  });

  it.each([
    ['c.text()', "c.text('nope', 404)"],
    [
      'new Response()',
      "new Response('nope', { status: 404, headers: { 'Cache-Control': 'no-store' } })",
    ],
  ])('matches global middleware when returning %s after next', async (_label, replacement) => {
    await withServer(
      async (write) => {
        await write(
          'app/after-next.ts',
          `export default async (c, next) => {
  await next();
  return ${replacement};
};`,
        );
        await write(
          'app/middleware/01.after-next.ts',
          `import guard from '../after-next.ts';
export default (c, next) => c.req.path === '/global' ? guard(c, next) : next();`,
        );
        await write(
          'app/routes/directory/_middleware.ts',
          'export { default } from "../../after-next.ts";',
        );
        const route = `export const GET = c => c.text('discarded endpoint body', 200, {
  'Cache-Control': 'public, max-age=60',
  'Content-Length': '23',
});`;
        await write('app/routes/global.ts', route);
        await write('app/routes/directory/index.ts', route);
      },
      async (load) => {
        const read = async (path: string) => {
          const response = await load(path, { signal: AbortSignal.timeout(2500) });
          return {
            status: response.status,
            cacheControl: response.headers.get('Cache-Control'),
            contentLength: response.headers.get('Content-Length'),
            body: await response.text().catch(() => null),
          };
        };
        const globalResponse = await read('/global');
        expect(globalResponse).toEqual({
          status: 200,
          cacheControl: 'public, max-age=60',
          contentLength: '23',
          body: 'discarded endpoint body',
        });
        expect(await read('/directory')).toEqual(globalResponse);
      },
    );
  });

  it('resumes the outer directory middleware with the rendered error response', async () => {
    await withServer(
      async (write) => {
        await write(
          'app/routes/guarded/_middleware.ts',
          `export default async (c, next) => {
  await next();
  c.header('x-observed-error', c.res.status + ' ' + c.error?.message);
};`,
        );
        const errorImport = "import { HTTPException } from 'hono/http-exception';";
        await write(
          'app/routes/guarded/endpoint.ts',
          errorImport +
            "export const GET = () => { throw new HTTPException(401, { message: 'endpoint' }); };",
        );
        await write(
          'app/routes/guarded/inner/_middleware.ts',
          errorImport +
            "export default () => { throw new HTTPException(403, { message: 'inner guard' }); };",
        );
        await write('app/routes/guarded/inner/index.ts', textRoute);
      },
      async (load) => {
        for (const [path, status, message] of [
          ['/guarded/endpoint', 401, 'endpoint'],
          ['/guarded/inner', 403, 'inner guard'],
        ] as const) {
          const response = await load(path);
          expect(response.status, path).toBe(status);
          expect(await response.text(), path).toBe(message);
          expect(response.headers.get('x-observed-error'), path).toBe(`${status} ${message}`);
        }
      },
    );
  });

  it('uses the winning file ancestry in method selection and unwinds root to leaf', async () => {
    await withServer(
      async (write) => {
        for (const [file, label] of [
          ['middleware/01.global.ts', 'global'],
          ['routes/_middleware.ts', 'root'],
          ['routes/admin/_middleware.mts', 'admin'],
          ['routes/admin/[id]/_middleware.js', 'param'],
        ]) {
          await write(
            `app/${file}`,
            `export default async (c, next) => {
  if (c.req.header('x-global-deny') && ${JSON.stringify(label)} === 'global') return c.text('global denial', 403);
  c.set('calls', [...(c.get('calls') ?? []), ${JSON.stringify(label)} + ':' + (c.req.param('id') ?? '-')]);
  await next();
  c.header('x-unwind', [...(c.res.headers.get('x-unwind')?.split(',') ?? []), ${JSON.stringify(label)}].join(','));
};`,
          );
        }
        await write('app/routes/admin.ts', 'export const GET = c => c.json(c.get("calls"));');
        await write(
          'app/routes/admin/index.ts',
          `export const POST = c => c.json(c.get("calls"));
export const OPTIONS = c => c.json(c.get("calls"));`,
        );
        await write(
          'app/routes/admin/[id].ts',
          'export const GET = c => c.text(c.req.param("id"));',
        );
        await write(
          'app/routes/admin/special/index.ts',
          'export const GET = c => c.text("static file");',
        );
        await write(
          'app/routes/admin/special/_middleware.ts',
          'export default (c) => c.text("static directory guard", 403);',
        );
        await write(
          'app/routes/admin/[id]/detail.ts',
          'export const GET = c => c.json(c.get("calls"));',
        );
        await write(
          'app/routes/admin/private.ts',
          'export const GET = () => { throw new Error("endpoint loaded"); };',
        );
      },
      async (load) => {
        const get = await load('/admin');
        expect(await get.json()).toEqual(['global:-', 'root:-']);
        expect(get.headers.get('x-unwind')).toBe('root,global');
        const post = await load('/admin', { method: 'POST' });
        expect(await post.json()).toEqual(['global:-', 'root:-', 'admin:-']);
        expect(post.headers.get('x-unwind')).toBe('admin,root,global');
        const child = await load('/admin/32/detail');
        expect((await child.json<Array<string>>()).slice(1)).toEqual([
          'root:32',
          'admin:32',
          'param:32',
        ]);
        expect(child.headers.get('x-unwind')).toBe('param,admin,root,global');
        const options = await load('/admin', { method: 'OPTIONS' });
        expect(await options.json()).toEqual(['global:-', 'root:-', 'admin:-']);
        const miss = await load('/admin', { method: 'DELETE' });
        expect(miss.status).toBe(404);
        expect(miss.headers.get('x-unwind') ?? '').not.toContain('root');
        const staticWinner = await load('/admin/special');
        expect(staticWinner.status).toBe(403);
        expect(await staticWinner.text()).toBe('static directory guard');
        expect(await (await load('/admin/dynamic')).text()).toBe('dynamic');
        const denied = await load('/admin/private', { headers: { 'x-global-deny': 'yes' } });
        expect(denied.status).toBe(403);
      },
    );
  });

  it('keeps a compressed HEAD denial and lets an independent replacement fall through', async () => {
    await withServer(
      async (write) => {
        await write(
          'app/middleware/01.head.ts',
          `import { compress } from 'hono/compress';
const compression = compress({ threshold: 0 });
export default async (c, next) => {
  if (c.req.path.endsWith('/compressed.txt')) return compression(c, next);
  await next();
  if (c.req.method === 'HEAD') {
    c.header('Vary', 'Accept-Encoding');
    c.res = new Response(null, { status: c.res.status, headers: c.res.headers });
  }
};`,
        );
        await write('app/routes/hidden/_middleware.ts', notFoundGuard);
        for (const name of ['compressed.txt', 'replacement.txt']) {
          await write(
            `app/routes/hidden/${name}.ts`,
            'throw new Error("endpoint evaluated");\n' + textRoute,
          );
          await write(`hidden/${name}`, 'same-path Vite file');
        }
      },
      async (load) => {
        const get = await load('/hidden/compressed.txt');
        expect(get.status).toBe(404);
        expect(await get.text()).toBe('directory denial');
        const head = { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } };
        const compressed = await load('/hidden/compressed.txt', head);
        expect(compressed.status).toBe(404);
        expect(compressed.headers.get('content-encoding')).toBe('gzip');
        expect(compressed.headers.get('x-denied')).toBe('yes');
        expect(await compressed.text()).toBe('');
        const replacement = await load('/hidden/replacement.txt', head);
        expect(replacement.status).toBe(200);
        expect(replacement.headers.get('x-denied')).toBeNull();
      },
    );
  });

  it('preserves chosen denials through rewrites and leaves genuine misses unowned', async () => {
    await withServer(
      async (write) => {
        await write(
          'void.config.ts',
          `export default {
  target: 'node', sourceDir: 'app',
  routing: {
    rewrites: { '/forced': '/protected/rendered' },
    fallbacks: { '/fallback': '/protected/thrown', '/protected/rendered': '/wrong' },
  },
};`,
        );
        await write('public/404.html', '<h1>Dedicated 404</h1>');
        await write(
          'app/routes/code.ts',
          'export const GET = c => c.rewrite("/protected/rendered");',
        );
        await write('app/routes/wrong.ts', 'export const GET = c => c.text("wrong fallback");');
        await write(
          'app/routes/protected/_middleware.ts',
          `export default async c => {
  const path = c.req.path;
  if (path.endsWith('/rendered')) return c.notFound();
  if (path.endsWith('/thrown')) throw Object.assign(new Error('guard'), {
    status: 404, getResponse: () => c.text('thrown 404', 404),
  });
  const miss = await c.rewrite('/missing');
  return path.endsWith('/returned') ? miss : c.text('chosen 404', 404);
};`,
        );
        for (const name of ['rendered', 'thrown', 'returned', 'discarded']) {
          await write(`app/routes/protected/${name}.ts`, textRoute);
          // In `public/`, a file with a route's path stops the server.
          await write(`protected/${name}`, 'same-path Vite file');
        }
        for (const name of ['code', 'forced']) {
          await write(name, 'same-path Vite file');
        }
      },
      async (load) => {
        for (const [url, body] of [
          ['/protected/rendered', 'Dedicated 404'],
          ['/code', 'Dedicated 404'],
          ['/forced', 'Dedicated 404'],
          ['/fallback', 'thrown 404'],
          ['/protected/discarded', 'chosen 404'],
        ]) {
          const response = await load(url);
          expect(response.status, url).toBe(404);
          expect(await response.text(), url).toContain(body);
          const head = await load(url, { method: 'HEAD' });
          expect(head.status, url).toBe(404);
          expect(await head.text(), url).toBe('');
        }
        const returned = await load('/protected/returned');
        expect(returned.status).toBe(200);
        expect(await returned.text()).toContain('same-path Vite file');
      },
    );
  });

  it('rejects guards that do nothing or advance twice', async () => {
    await withServer(
      async (write) => {
        await write('app/routes/empty/_middleware.ts', 'export default () => undefined;');
        await write('app/routes/empty/item.ts', textRoute);
        await write(
          'app/routes/twice/_middleware.ts',
          `export default async (_c, next) => {
  await next();
  await next();
};`,
        );
        await write(
          'app/routes/twice/item.ts',
          `export const GET = c => {
  globalThis.directoryMiddlewareReads = (globalThis.directoryMiddlewareReads ?? 0) + 1;
  return c.text('route');
};`,
        );
        await write(
          'app/routes/count.ts',
          'export const GET = c => c.json(globalThis.directoryMiddlewareReads ?? 0);',
        );
      },
      async (load) => {
        expect((await load('/empty/item')).status).toBe(500);
        expect((await load('/twice/item')).status).toBe(500);
        expect(await (await load('/count')).json()).toBe(1);
      },
    );
  });

  it('reports invalid conventions during a failed rescan and recovers on the same server', async () => {
    await withServer(
      async (write) => {
        await write('app/routes/admin/record.ts', textRoute);
        await write('app/routes/admin/_middleware.ts', 'export default c => c.text("guard", 401);');
        await write('app/routes/unrelated.ts', textRoute);
      },
      async (load, root) => {
        const read = () => load('/admin/record');
        const rescan = { timeout: 10_000 };
        expect((await read()).status).toBe(401);
        await writeFile(
          join(root, 'app/routes/unrelated.ts'),
          'export const HEAD = () => new Response();',
        );
        const duplicate = join(root, 'app/routes/admin/_middleware.mjs');
        await writeFile(duplicate, 'export default (c, next) => next();');
        await vi.waitFor(async () => {
          const response = await read();
          expect(response.status).toBe(500);
          expect(await response.text()).toContain('_middleware.mjs');
        }, rescan);
        await rm(duplicate);
        await writeFile(join(root, 'app/routes/unrelated.ts'), textRoute);
        await vi.waitFor(async () => expect((await read()).status).toBe(401), rescan);
        const guard = join(root, 'app/routes/admin/_middleware.ts');
        for (const source of ['export const value = 1;', 'export default 4;']) {
          await writeFile(guard, source);
          await vi.waitFor(async () => {
            const response = await read();
            expect(response.status).toBe(500);
            expect(await response.text()).toContain('_middleware.ts');
          }, rescan);
          await writeFile(guard, 'export default c => c.text("fixed", 403);');
          await vi.waitFor(async () => expect((await read()).status).toBe(403), rescan);
        }
        await rm(guard);
        await vi.waitFor(async () => expect(await (await read()).text()).toBe('route'), rescan);
      },
    );
  });
});
