import { mkdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { createServer } from 'vite';
import type { Plugin, UserConfig } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import {
  createPackageFixtureDir,
  linkFixtureDependencies,
} from '../../../../test/integration-helpers.ts';
import { voidReact } from '../../../react/src/plugin.ts';
import { voidPlugin } from '../../src/index.ts';

const packageRoot = join(import.meta.dirname, '../..');

const page = 'export default function Page() { return <p>the page</p>; }\n';
const route = (text: string) => `export const GET = (c) => c.text('${text}');\n`;
const middleware = (paths: Array<string>, body: string) => `import { defineMiddleware } from 'void';
export const paths = ${JSON.stringify(paths)};
export default defineMiddleware(async (c, next) => {
  ${body}
  await next();
});
`;

const FILES = {
  'package.json': JSON.stringify({ type: 'module' }),
  // Requests turn these two checks on, so that the other tests don't need to sign in.
  'middleware/01.pages.ts': middleware(
    ['/**'],
    "if (c.req.header('x-check') === 'pages' && c.isPageRequest() && c.req.path !== '/login') return c.redirect('/login');",
  ),
  'middleware/02.sign-in.ts': middleware(
    ['/**', '!/assets/**'],
    `const check = c.req.header('x-check');
  if ((check === 'all' || (check === 'scoped' && c.isPageRequest())) && c.req.path !== '/login') return c.redirect('/login');`,
  ),
  'middleware/03.blocked.ts': middleware(
    ['/**', '!/assets/main.js'],
    "if (c.req.path.startsWith('/blocked/')) return c.text('blocked', 403);",
  ),
  'middleware/04.notes.ts': middleware(
    ['/notes/**'],
    "if (c.req.path === '/notes/main.ts') return c.rewrite('/notice');",
  ),
  'middleware/05.clone.ts': middleware(['/shared/**'], 'c.req.raw = new Request(c.req.raw);'),
  'middleware/06.replace.ts': `import { defineMiddleware } from 'void';
export const paths = ['/replaced/**'];
export default defineMiddleware(async (c, next) => {
  await next();
  c.res = c.text('replacement', 403);
});
`,
  'pages/[...slug].tsx': page,
  'pages/login.tsx': `import './login.css';\n${page}`,
  'pages/login.css': 'p { color: red }\n',
  'src/main.ts': "export const main = 'the module';\n",
  'src/broken.ts': 'export const = ;\n',
  'src/.generated/client.ts': "export const client = 'the module';\n",
  'blocked/style.css': 'p { color: red }\n',
  'blocked/main.ts': "export const main = 'the module';\n",
  'notes/main.ts': "export const main = 'the module';\n",
  'replaced/style.css': 'p { color: red }\n',
  'shared/main.ts': "export const main = 'the module';\n",
  'routes/shared/[name].ts': route('the route'),
  'routes/api/secret.js.ts': route('the secret'),
  'public/notice': 'the notice',
  'public/private/secret.js': 'the secret',
  'docs/v1.2.json': '{}\n',
  'docs/v1.3/index.ts': 'export {};\n',
  LICENSE: 'free to use\n',
};

const KINDS = {
  module: { accept: '*/*', 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' },
  worker: { accept: '*/*', 'sec-fetch-dest': 'worker', 'sec-fetch-mode': 'same-origin' },
  style: { accept: 'text/css,*/*', 'sec-fetch-dest': 'style', 'sec-fetch-mode': 'no-cors' },
  image: { accept: 'image/*', 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' },
  fetch: { accept: '*/*', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' },
  document: { accept: 'text/html', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' },
  /** A client that isn't a browser. */
  plain: { accept: '*/*' },
};
type Kind = keyof typeof KINDS;

async function startApp(
  target: 'cloudflare' | 'node',
  files: Record<string, string>,
  config: UserConfig = {},
  routing: Record<string, unknown> = {},
) {
  const root = await createPackageFixtureDir(packageRoot, 'void-dev-vite-modules-');
  const settings =
    target === 'node'
      ? { target, routing }
      : {
          worker: { compatibility_date: '2026-02-24' },
          routing: { ...routing, subdomains: true },
        };
  for (const [file, source] of Object.entries({
    ...files,
    'void.json': JSON.stringify(settings),
  })) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  }
  const modules = join(packageRoot, '../../playground/react-pages/node_modules');
  await mkdir(join(root, 'node_modules'));
  await linkFixtureDependencies(modules, join(root, 'node_modules'), []);
  vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  const server = await createServer({
    ...config,
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [config.plugins, voidPlugin(), voidReact()],
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  const { port } = server.httpServer!.address() as AddressInfo;
  return {
    async close() {
      await server.close();
      cwd.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
    ask: (
      path: string,
      kind: Kind,
      { check = '', hostname = 'localhost', cached = {} } = {},
    ): Promise<{
      status: number | undefined;
      text: string;
      type: string;
      location?: string;
      tag?: string;
    }> =>
      new Promise((resolve, reject) => {
        const headers = {
          ...KINDS[kind],
          host: `${hostname}:${port}`,
          'x-check': check,
          ...cached,
        };
        httpRequest({ host: '127.0.0.1', port, path, headers }, (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (text += chunk));
          response.on('end', () => {
            const { location, etag: tag, 'content-type': type = '' } = response.headers;
            resolve({
              status: response.statusCode,
              text,
              type,
              ...(location && { location: location.replace(/^http:\/\/[^/]*/, '') }),
              ...(tag && { tag }),
            });
          });
        })
          .on('error', reject)
          .end();
      }),
  };
}

const A_MODULE = { status: 200, type: expect.stringContaining('text/javascript') };
const THE_MODULE = { ...A_MODULE, text: expect.stringContaining('the module') };
const THE_PAGE = { status: 200, text: expect.stringContaining('the page') };

describe.each(['cloudflare', 'node'] as const)("Vite's modules in dev with target %s", (target) => {
  /** Has only `load`, and reads the query. */
  const icons: Plugin = {
    name: 'icons',
    load: (id) => (id.endsWith('/src/icons.js?set=red') ? "export default 'the module'" : null),
  };
  let app: Awaited<ReturnType<typeof startApp>>;
  beforeAll(async () => {
    app = await startApp(target, FILES, { plugins: [icons] });
  });
  afterAll(() => app.close());

  // Only the Worker gets subdomains.
  const hostnames = target === 'node' ? ['localhost'] : ['localhost', 'x7k2.localhost'];

  it.each(hostnames)('are no page requests on %s', async (hostname) => {
    for (const check of ['pages', 'scoped']) {
      const asked = { check, hostname };
      for (const path of ['/pages/login.tsx', '/@vite/client', '/src/main.ts']) {
        expect(await app.ask(path, 'module', asked), path).toMatchObject(A_MODULE);
      }
      const style = await app.ask('/pages/login.css', 'style', asked);
      expect(style).toMatchObject({ status: 200, type: expect.stringContaining('text/css') });
      // A page answers these, so it has to be a page request, however the browser asks.
      for (const kind of ['module', 'worker', 'style', 'image', 'fetch', 'document'] as const) {
        for (const path of ['/other', '/other/picture.js']) {
          expect(await app.ask(path, kind, { hostname }), `${kind} ${path}`).toMatchObject(
            THE_PAGE,
          );
          const answer = await app.ask(path, kind, asked);
          expect(answer, `${check} ${kind} ${path}`).toMatchObject({
            status: 302,
            location: '/login',
          });
        }
      }
    }
  });

  it.each(hostnames)(
    "skip a sign-in check that leaves out the build's folder on %s",
    async (hostname) => {
      const asked = { check: 'all', hostname };
      for (const path of [
        '/pages/login.tsx',
        '/pages/login.css',
        '/@vite/client',
        '/@react-refresh',
      ]) {
        expect(await app.ask(path, 'module', asked), path).toMatchObject(A_MODULE);
      }
      expect(await app.ask('/src/main.ts', 'worker', asked)).toMatchObject(THE_MODULE);
      // A route, a public file and a missing file still need it, however the browser asks.
      for (const path of [
        '/api/secret.js',
        '/private/secret.js',
        '/src/missing.js',
        '/shared/other',
      ]) {
        const answer = await app.ask(path, 'module', asked);
        expect(answer, path).toMatchObject({ status: 302, location: '/login' });
      }
      for (const kind of ['fetch', 'document'] as const) {
        const answer = await app.ask('/src/main.ts', kind, asked);
        expect(answer, kind).toMatchObject({ status: 302, location: '/login' });
      }
    },
  );

  it.each(hostnames)('skip that check when the browser asks again on %s', async (hostname) => {
    const asked = { check: 'all', hostname };
    for (const path of ['/pages/login.tsx', '/pages/login.css', '/src/main.ts']) {
      const { tag = '' } = await app.ask(path, 'module', asked);
      expect(tag, path).not.toBe('');
      for (const kind of ['module', 'worker'] as const) {
        const again = await app.ask(path, kind, { ...asked, cached: { 'if-none-match': tag } });
        expect(again.status, `${kind} ${path}`).toBe(304);
      }
    }
    // The browser shows Vite's error.
    const broken = await app.ask('/src/broken.ts', 'module', asked);
    expect(broken.status).toBe(500);
  });

  it('run middleware that leaves out only a file of the build', async () => {
    const blocked = { status: 403, text: 'blocked' };
    expect(await app.ask('/blocked/style.css', 'style')).toMatchObject(blocked);
    expect(await app.ask('/blocked/main.ts', 'module')).toMatchObject(blocked);
  });

  it('load as Vite resolves them beside a catch-all page', async () => {
    for (const path of ['/src/main.ts', '/src/main.js', '/src/main', '/src/.generated/client.ts']) {
      expect(await app.ask(path, 'module'), path).toMatchObject(THE_MODULE);
    }
    const file = await app.ask('/LICENSE?import&raw', 'module');
    expect(file).toMatchObject({ ...A_MODULE, text: expect.stringContaining('free to use') });
  });

  // The Node.js server finds such a module once another module imports it.
  it.runIf(target === 'cloudflare')('keep the query that a plugin reads', async () => {
    expect(await app.ask('/src/icons.js?set=red', 'module')).toMatchObject(THE_MODULE);
  });

  it('follow a rewrite in middleware', async () => {
    const notice = await app.ask('/notes/main.ts', 'module');
    expect(notice).toMatchObject({ status: 200, text: 'the notice' });
  });

  it('load after middleware copies the request', async () => {
    expect(await app.ask('/shared/main.ts', 'module')).toMatchObject(THE_MODULE);
    expect(await app.ask('/shared/main.ts', 'fetch')).toMatchObject({ text: 'the route' });
  });

  it('leave no header on a response that replaces them', async () => {
    const replaced = await app.ask('/replaced/style.css', 'style');
    expect(replaced).toMatchObject({ status: 403, text: 'replacement' });
    expect(replaced.tag).toBeUndefined();
  });

  it('leave a page the URL of a file without its extension', async () => {
    for (const path of ['/docs/v1.2', '/docs/v1.3']) {
      for (const kind of ['fetch', 'image', 'document'] as const) {
        expect(await app.ask(path, kind), `${kind} ${path}`).toMatchObject(THE_PAGE);
      }
    }
  });
});

// After the tests above: the Cloudflare plugin has one runtime for each process, so closing a server
// stops the others.
describe.each(['cloudflare', 'node'] as const)(
  "Vite's modules in another app with target %s",
  (target) => {
    it('leave a route the URLs that only it matches', async () => {
      // No page or route matches every path here, which would send each request to the app.
      const routed = await startApp(target, {
        'routes/videos/my videos/[file].ts': route('the video'),
        'videos/main.ts': 'export {};\n',
        'routes/wild/[name]/[...].ts': route('the wildcard'),
        'wild/main.ts': 'export {};\n',
      });
      try {
        const video = await routed.ask('/videos/my%20videos/clip.ts', 'plain');
        expect(video).toMatchObject({ status: 200, text: 'the video' });
        const wildcard = await routed.ask('/wild/clip.ts', 'plain');
        expect(wildcard).toMatchObject({ status: 200, text: 'the wildcard' });
      } finally {
        await routed.close();
      }
    });

    it("load below Vite's base", async () => {
      const files = {
        'pages/[...slug].tsx': page,
        'src/main.ts': FILES['src/main.ts'],
        'src/data.json': '{ "data": "the module" }\n',
        'docs/v1.2.json': '{}\n',
      };
      const based = await startApp(target, files, { base: '/app/' });
      try {
        for (const hostname of target === 'node'
          ? ['localhost']
          : ['localhost', 'x7k2.localhost']) {
          for (const path of [
            '/app/src/main.ts',
            '/app/src/main.ts?import&raw',
            '/app/src/data.json?import',
            '/app/src/data.json',
          ]) {
            const asked = `${hostname} ${path}`;
            expect(await based.ask(path, 'module', { hostname }), asked).toMatchObject(THE_MODULE);
          }
          expect(await based.ask('/app/guide', 'document', { hostname })).toMatchObject(THE_PAGE);
          expect(await based.ask('/app/docs/v1.2', 'fetch', { hostname })).toMatchObject(THE_PAGE);
        }
      } finally {
        await based.close();
      }
    });

    it('leave a page the redirect to its trailing slash', async () => {
      const files = { 'pages/src/[name].tsx': page, 'src/main.ts': FILES['src/main.ts'] };
      const slashed = await startApp(target, files, {}, { trailingSlash: true });
      try {
        const answer = await slashed.ask('/src/missing.ts', 'document');
        expect(answer).toMatchObject({ status: 301, location: '/src/missing.ts/' });
        expect(await slashed.ask('/src/missing.ts/', 'document')).toMatchObject(THE_PAGE);
      } finally {
        await slashed.close();
      }
    });
  },
);
