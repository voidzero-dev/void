import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { getNativeWorkerSourceFiles } from '../../src/application-analysis.ts';
import { analyzeApplication } from '../../src/application-routing.ts';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import { readConfig } from '../../src/config.ts';
import type { RouteEnvironment } from '../../src/router/parse-filename.ts';
import { scanRoutePatternsSync } from '../../src/router/scan.ts';

const TMP = await packageFixturePath(import.meta.dirname, '__tmp_scan_test__');

async function scanRoutes(root: string, options?: { environment?: RouteEnvironment }) {
  const config = readConfig(root);
  return (await analyzeApplication(root, { config, environment: options?.environment })).scan;
}

async function createFile(path: string, content = 'export const GET = () => {}') {
  const full = join(TMP, path);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, content);
}

describe('scanRoutes', () => {
  beforeEach(async () => {
    await mkdir(TMP, { recursive: true });
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it.each([
    ['a Void Pages app', {}, true],
    ['a Nuxt app, whose pages/ nests routes', { nuxt: '1.0.0' }, false],
  ])('checks page routes in %s', async (_, dependencies, throws) => {
    await createFile('package.json', JSON.stringify({ dependencies }));
    await createFile('pages/users.vue', '<template><NuxtPage /></template>');
    await createFile('pages/users/index.vue', '<template><div /></template>');

    const scan = scanRoutes(TMP);
    if (throws) {
      await expect(scan).rejects.toThrow('pages: Multiple page files resolve to the same route:');
    } else {
      expect((await scan).pages.pages.map((page) => page.componentPath).sort()).toEqual([
        'users.vue',
        'users/index.vue',
      ]);
    }
  });

  it('reads a literal paths array from a global middleware file', async () => {
    await createFile(
      'middleware/02.scoped.ts',
      `export const paths = (['/', '/account/**', '/users/[id]', '/teams/~[id]/**'] as const) satisfies MiddlewarePaths;
export default (_c, next) => next();`,
    );
    await createFile('middleware/10.unscoped.ts', 'export default (_c, next) => next();');
    expect((await scanRoutes(TMP)).middleware).toEqual([
      {
        order: 2,
        filePath: '02.scoped.ts',
        paths: ['/', '/account/**', '/users/[id]', '/teams/~[id]/**'],
      },
      { order: 10, filePath: '10.unscoped.ts' },
    ]);
  });

  it.each([
    "const account = ['/account']; export const paths = account;",
    "export { paths } from './elsewhere';",
    "export const paths = [...['/account']];",
    "export const paths = ['/**', '!account'];",
    "export const paths = ['/**', '!!/account'];",
    "export const paths = ['/account/**/settings'];",
    "export const paths = ['/account/../admin'];",
    "export const paths = ['/account?query'];",
    "export const paths = ['/account/[...rest]'];",
  ])('reports the invalid paths declaration %s', async (source) => {
    await createFile('middleware/02.scoped.ts', source);
    expect((await scanRoutes(TMP)).middlewareDiagnostic).toContain(
      "middleware: 'middleware/02.scoped.ts' must declare paths",
    );
  });

  it('reads paths that a middleware file leaves out, and asks for one that it covers', async () => {
    await createFile(
      'middleware/01.a.ts',
      `export const paths = ['/**', '!/assets/**', '!/users/[id]'];`,
    );
    const [scoped] = (await scanRoutes(TMP)).middleware;
    expect(scoped.paths).toEqual(['/**', '!/assets/**', '!/users/[id]']);
    await createFile('middleware/01.a.ts', `export const paths = ['!/assets/**'];`);
    expect((await scanRoutes(TMP)).middlewareDiagnostic).toBe(
      "middleware: 'middleware/01.a.ts' only leaves paths out, so it covers none. Add the paths it covers, such as `export const paths = ['/**', '!/assets/**']`.",
    );
  });

  it('matches the exact directory middleware filename on every filesystem', async () => {
    await createFile('routes/tools/index.ts');
    await createFile('routes/tools/_Middleware.ts', 'export default () => 42;');
    await createFile('routes/admin/index.ts');
    await createFile('routes/admin/_middleware.ts', 'export default (_c, next) => next();');
    expect((await scanRoutes(TMP)).directoryMiddleware?.chains).toEqual({
      'admin/index.ts': ['admin/_middleware.ts'],
    });
  });

  it('accepts directory middleware with every route file extension', async () => {
    const guard = 'export default (_c, next) => next();';
    const extensions = ['ts', 'tsx', 'js', 'jsx', 'mts', 'mjs'];
    for (const extension of extensions) {
      await createFile(`routes/${extension}/index.ts`);
      await createFile(`routes/${extension}/_middleware.${extension}`, guard);
    }
    await createFile('routes/both/index.ts');
    await createFile('routes/both/_middleware.ts', guard);
    await createFile('routes/both/_middleware.tsx', guard);

    const { directoryMiddleware } = await scanRoutes(TMP);
    expect(directoryMiddleware?.chains).toEqual({
      ...Object.fromEntries(
        extensions.map((extension) => [
          `${extension}/index.ts`,
          [`${extension}/_middleware.${extension}`],
        ]),
      ),
      'both/index.ts': ['both/_middleware.ts'],
    });
    expect(directoryMiddleware?.diagnostic).toContain(
      'routes/both/_middleware.ts, routes/both/_middleware.tsx',
    );
  });

  it('finds directory middleware only for environment-active file ancestry', async () => {
    await createFile('void.config.ts', 'export default { sourceDir: "app" };');
    const guard = 'export default (_c, next) => next();';
    for (const file of [
      '_middleware.ts',
      'admin/_middleware.mts',
      'admin/(group)/[id]/_middleware.js',
      '.well-known/_middleware.mjs',
      'dev/_middleware.ts',
      'dev/_middleware.mjs',
      '_middleware.dev.ts',
    ]) {
      await createFile(`app/routes/${file}`, guard);
    }
    for (const endpoint of [
      'admin.ts',
      'admin/(group)/[id]/[...rest].ts',
      '.well-known/status.ts',
      'dev/only.dev.ts',
    ]) {
      await createFile(`app/routes/${endpoint}`);
    }

    const prod = await scanRoutes(TMP, { environment: 'prod' });
    expect(prod.directoryMiddleware).toEqual({
      chains: {
        'admin.ts': ['_middleware.ts'],
        'admin/(group)/[id]/[...rest].ts': [
          '_middleware.ts',
          'admin/_middleware.mts',
          'admin/(group)/[id]/_middleware.js',
        ],
        '.well-known/status.ts': ['_middleware.ts', '.well-known/_middleware.mjs'],
      },
    });
    const dev = await scanRoutes(TMP, { environment: 'dev' });
    expect(dev.directoryMiddleware?.diagnostic).toContain('app/routes/dev/_middleware.ts');
    expect(dev.directoryMiddleware?.diagnostic).toContain('app/routes/dev/_middleware.mjs');
    const paths = [TMP, 'app', 'routes'];
    const declarations = (scan: Awaited<ReturnType<typeof scanRoutes>>) =>
      generateRouteTypes(scan, join(...paths), join(TMP, '.void')).dts;
    const previous = declarations(dev);
    await rm(join(...paths, 'dev', '_middleware.mjs'));
    await rm(join(...paths, 'dev', '_middleware.ts'));
    expect(declarations(await scanRoutes(TMP, { environment: 'dev' }))).toBe(previous);
  });

  it('discovers route files with methods from exports', async () => {
    await createFile('routes/api/hello.ts', 'export const GET = () => {}');
    await createFile(
      'routes/api/users/index.ts',
      'export const GET = () => {}\nexport const POST = () => {}',
    );

    const result = await scanRoutes(TMP);
    expect(result.routes).toHaveLength(2);

    const hello = result.routes.find((r) => r.pattern === '/api/hello')!;
    expect(hello.methods).toEqual(['GET']);

    const users = result.routes.find((r) => r.pattern === '/api/users')!;
    expect(users.methods).toEqual(['GET', 'POST']);
    expect(result.jobs).toEqual([]);
    expect(result.queues).toEqual([]);
  });

  it('rejects a HEAD export because GET answers HEAD requests', async () => {
    await createFile(
      'routes/api/ping.ts',
      'export const GET = () => {}\nexport const HEAD = () => {}',
    );

    await expect(scanRoutes(TMP)).rejects.toThrow(
      "routes: 'api/ping.ts' exports HEAD. HEAD requests are answered by the GET handler; remove the HEAD export.",
    );
  });

  it('reads allowApps literals from route files', async () => {
    await createFile(
      'routes/api/notifications.ts',
      "export const allowApps = ['dashboard', `feeds`];\nexport const GET = () => {}",
    );
    await createFile(
      'routes/api/presence.ts',
      "import type { AllowApps } from 'void';\nexport const allowApps: AllowApps = ['dashboard'] as const satisfies AllowApps;\nexport const POST = () => {}",
    );
    await createFile('routes/api/private.ts');

    const routes = Object.fromEntries(
      (await scanRoutes(TMP)).routes.map((route) => [route.pattern, route.allowApps]),
    );
    expect(routes).toEqual({
      '/api/notifications': ['dashboard', 'feeds'],
      '/api/presence': ['dashboard'],
      '/api/private': undefined,
    });
  });

  it.each([
    "const names = ['dashboard'];\nexport const allowApps = names;",
    "const names = ['dashboard'];\nexport const allowApps = [...names];",
    "export const allowApps = ['dashboard', 42];",
    "export const allowApps = 'dashboard';",
    "export let allowApps = ['dashboard'];",
    "export { allowApps } from './shared';",
  ])('rejects an allowApps the source does not show: %s', async (source) => {
    await createFile('routes/api/ping.ts', `${source}\nexport const GET = () => {}`);
    await expect(scanRoutes(TMP)).rejects.toThrow(
      "routes: allowApps in 'api/ping.ts' must be an array of string literals declared in that file",
    );
  });

  it.each(
    ['tsx', 'jsx'].flatMap((ext) =>
      ([undefined, 'dev', 'prod'] as const).map((environment) => ({ ext, environment })),
    ),
  )(
    'discovers .$ext handlers and generates types for environment=$environment',
    async ({ ext, environment }) => {
      await createFile(`routes/api/hello.${ext}`, 'export const GET = () => <h1>Hello</h1>;');
      await createFile(`routes/api/env.dev.${ext}`, 'export const GET = () => <p>Dev</p>;');
      await createFile(`routes/api/env.prod.${ext}`, 'export const POST = () => <p>Prod</p>;');
      await createFile(`routes/.well-known/status.${ext}`, 'export const GET = () => <p>OK</p>;');
      await createFile(`routes/_private.${ext}`, 'export const GET = () => <p>Private</p>;');
      await createFile(`routes/.cache/ignored.${ext}`);

      const result = await scanRoutes(TMP, { environment });
      const expected = [
        `.well-known/status.${ext}`,
        ...(environment !== 'prod' ? [`api/env.dev.${ext}`] : []),
        ...(environment !== 'dev' ? [`api/env.prod.${ext}`] : []),
        `api/hello.${ext}`,
      ];
      expect(result.routes.map((route) => route.filePath).sort()).toEqual(expected);
      expect(result.routes.find((route) => route.pattern === '/api/hello')?.methods).toEqual([
        'GET',
      ]);
      const { dts } = generateRouteTypes(result, join(TMP, 'routes'), join(TMP, '.void'));
      expect(dts).toContain('"/api/hello": {');
      for (const file of expected) {
        expect(dts).toContain(`typeof import("../routes/${file}")`);
      }
      if (environment) {
        expect(dts).not.toContain(`env.${environment === 'dev' ? 'prod' : 'dev'}.${ext}`);
      }
    },
  );

  it.each([undefined, 'dev', 'prod'] as const)(
    'keeps pages for environment=%s and writes one action key for a .dev + .prod pair',
    async (environment) => {
      await createFile('pages/debug.dev.tsx', 'export default () => null;');
      await createFile('pages/home.dev.tsx', 'export default () => null;');
      await createFile('pages/home.dev.server.ts', 'export const action = () => ({});');
      await createFile('pages/home.prod.tsx', 'export default () => null;');
      await createFile('pages/home.prod.server.ts', 'export const actions = { save: () => ({}) };');

      const result = await scanRoutes(TMP, { environment });
      const expected = [
        ...(environment !== 'prod' ? ['debug.dev.tsx', 'home.dev.tsx'] : []),
        ...(environment !== 'dev' ? ['home.prod.tsx'] : []),
      ];
      expect(result.pages.pages.map((page) => page.componentPath).sort()).toEqual(expected);

      const { dts } = generateRouteTypes(
        result,
        join(TMP, 'routes'),
        join(TMP, '.void'),
        join(TMP, 'pages'),
      );
      const actionMap = dts.split('  interface PageActionMap {')[1];
      expect(actionMap.split('"/home": {')).toHaveLength(2);
      for (const env of ['dev', 'prod'] as const) {
        const companion = `typeof import("../pages/home.${env}.server.ts")`;
        if (environment === undefined || environment === env) {
          expect(actionMap).toContain(companion);
        } else {
          expect(dts).not.toContain(`home.${env}`);
        }
      }
      expect(actionMap.includes('} | {')).toBe(environment === undefined);
    },
  );

  it('does not filter the pages of a framework app', async () => {
    await createFile('package.json', JSON.stringify({ dependencies: { nuxt: '1.0.0' } }));
    await createFile('pages/debug.dev.vue', '<template><div /></template>');

    const result = await scanRoutes(TMP, { environment: 'prod' });
    expect(result.pages.pages.map((page) => page.componentPath)).toEqual(['debug.dev.vue']);
  });

  it.each(['tsx', 'jsx'])('keeps .%s out of cron and queue discovery', async (ext) => {
    await createFile(`routes/hello.${ext}`, 'export const GET = () => <p>Hello</p>;');
    await createFile(
      `crons/sync.${ext}`,
      'export const cron = "0 * * * *"; export default () => {};',
    );
    await createFile(`queues/emails.${ext}`, 'export default async () => {};');

    const result = await scanRoutes(TMP);
    expect(result.routes.map((route) => route.filePath)).toEqual([`hello.${ext}`]);
    expect(result.jobs).toEqual([]);
    expect(result.queues).toEqual([]);
  });

  it('discovers conventions under explicit sourceDir only', async () => {
    await createFile('void.json', JSON.stringify({ sourceDir: 'src' }));
    await createFile('routes/api/root.ts', 'export const GET = () => {}');
    await createFile('src/routes/api/hello.ts', 'export const GET = () => {}');
    await createFile('src/middleware/01.logger.ts');
    await createFile(
      'src/crons/sync.ts',
      'export const cron = "0 * * * *"\nexport default () => {}',
    );
    await createFile('src/queues/emails.ts', 'export default async () => {}');
    await createFile('src/pages/index.tsx', 'export default function Index() { return null; }');

    const result = await scanRoutes(TMP);

    expect(result.routes.map((route) => route.pattern)).toEqual(['/api/hello']);
    expect(result.middleware).toEqual([{ order: 1, filePath: '01.logger.ts' }]);
    expect(result.jobs.map((job) => job.name)).toEqual(['sync']);
    expect(result.queues.map((queue) => queue.name)).toEqual(['emails']);
    expect(result.pages.pages.map((page) => page.pattern)).toEqual(['/']);
  });

  it('ignores files starting with _', async () => {
    await createFile('routes/api/hello.ts');
    await createFile('routes/api/_utils.ts');

    const result = await scanRoutes(TMP);
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0].pattern).toBe('/api/hello');
  });

  it('discovers routes under .well-known and ignores other dot paths', async () => {
    await createFile('routes/.well-known/security.txt.ts');
    await createFile('routes/.cache/hello.ts');

    const result = await scanRoutes(TMP);
    expect(result.routes.map((route) => route.pattern)).toEqual(['/.well-known/security.txt']);
  });

  it('discovers and sorts middleware by numeric prefix', async () => {
    await createFile('middleware/02.auth.ts');
    await createFile('middleware/01.logger.ts');

    const result = await scanRoutes(TMP);
    expect(result.middleware).toHaveLength(2);
    expect(result.middleware[0].order).toBe(1);
    expect(result.middleware[1].order).toBe(2);
    expect(result.jobs).toEqual([]);
  });

  it('handles missing middleware directory', async () => {
    await createFile('routes/hello.ts');
    // No middleware/ directory

    const result = await scanRoutes(TMP);
    expect(result.middleware).toEqual([]);
    expect(result.routes).toHaveLength(1);
    expect(result.jobs).toEqual([]);
  });

  it('sorts catch-all routes last', async () => {
    await createFile('routes/[...].ts', 'export const GET = () => {}');
    await createFile('routes/api/hello.ts', 'export const GET = () => {}');

    const result = await scanRoutes(TMP);
    expect(result.routes[0].pattern).toBe('/api/hello');
    expect(result.routes[1].pattern).toBe('/*');
  });

  it('sorts a static route before a dynamic sibling', async () => {
    // Static '/users/new' must register before '/users/:id' (Hono resolves overlap by registration order).
    await createFile('routes/users/[id].ts', 'export const GET = () => {}');
    await createFile('routes/users/new.ts', 'export const GET = () => {}');

    const result = await scanRoutes(TMP);
    expect(result.routes.map((route) => route.pattern)).toEqual(['/users/new', '/users/:id']);
  });

  it('prefers a static segment over a dynamic one at the same depth', async () => {
    await createFile('routes/posts/[slug]/edit.ts', 'export const GET = () => {}');
    await createFile('routes/posts/featured/edit.ts', 'export const GET = () => {}');

    const result = await scanRoutes(TMP);
    expect(result.routes.map((route) => route.pattern)).toEqual([
      '/posts/featured/edit',
      '/posts/:slug/edit',
    ]);
  });

  it('ranks routes by segment kind, not parameter names', async () => {
    await createFile('routes/[category]/[item].ts');
    await createFile('routes/[lang]/about.ts');
    await createFile('routes/[lang]/[slug].ts');

    const result = await scanRoutes(TMP);
    expect(result.routes.map((route) => route.pattern)).toEqual([
      '/:lang/about',
      '/:category/:item',
      '/:lang/:slug',
    ]);
  });

  it('discovers cron jobs from crons directory', async () => {
    await createFile('routes/api/hello.ts');
    await createFile('crons/sync.ts', 'export const cron = "0 * * * *"\nexport default () => {}');
    await createFile(
      'crons/reports/daily.mjs',
      'export const cron = "0 0 * * *"\nexport default async () => {}',
    );

    const result = await scanRoutes(TMP);
    expect(result.jobs).toEqual([
      { filePath: 'reports/daily.mjs', name: 'reports/daily', crons: ['0 0 * * *'] },
      { filePath: 'sync.ts', name: 'sync', crons: ['0 * * * *'] },
    ]);
  });

  it('reads the exported cron rather than matching comments or string contents', async () => {
    await createFile(
      'crons/actual.ts',
      `// export const cron = "1 * * * *";
const example = 'export const cron = "2 * * * *"';
export const cron = ["0 * * * *", \`30 * * * *\`] as const;
export default () => {};`,
    );
    const result = await scanRoutes(TMP);
    expect(result.jobs).toEqual([
      { filePath: 'actual.ts', name: 'actual', crons: ['0 * * * *', '30 * * * *'] },
    ]);
  });

  it('ignores underscored job files and directories', async () => {
    await createFile('routes/api/hello.ts');
    await createFile('crons/_internal.ts', 'export const cron = "0 * * * *"');
    await createFile('crons/_private/report.ts', 'export const cron = "0 0 * * *"');

    const result = await scanRoutes(TMP);
    expect(result.jobs).toEqual([]);
  });

  it('throws when a job is missing cron export', async () => {
    await createFile('routes/api/hello.ts');
    await createFile('crons/sync.ts', 'export default () => {}');

    await expect(scanRoutes(TMP)).rejects.toThrow(
      "cron: Invalid job file 'sync.ts'. Add `export const cron",
    );
  });

  it('discovers queue consumers from queues directory', async () => {
    await createFile('routes/api/hello.ts');
    await createFile('queues/emails.ts', 'export default async () => {}');

    const result = await scanRoutes(TMP);
    expect(result.queues).toEqual([
      {
        filePath: 'emails.ts',
        name: 'emails',
        bindingName: 'QUEUE_EMAILS',
      },
    ]);
  });

  it('ignores _-prefixed queue files', async () => {
    await createFile('routes/api/hello.ts');
    await createFile('queues/_helpers.ts', 'export const x = 1');
    await createFile('queues/_private/test.ts', 'export const x = 1');

    const result = await scanRoutes(TMP);
    expect(result.queues).toEqual([]);
  });

  it('includes .dev routes and excludes .prod routes in dev', async () => {
    await createFile('routes/api/always.ts', 'export const GET = () => {}');
    await createFile('routes/api/hello.dev.ts', 'export const GET = () => {}');
    await createFile('routes/api/hello.prod.ts', 'export const GET = () => {}');

    const result = await scanRoutes(TMP, { environment: 'dev' });
    expect(result.routes.map((r) => r.filePath)).toEqual(['api/always.ts', 'api/hello.dev.ts']);
  });

  it('includes .prod routes and excludes .dev routes in prod', async () => {
    await createFile('routes/api/always.ts', 'export const GET = () => {}');
    await createFile('routes/api/hello.dev.ts', 'export const GET = () => {}');
    await createFile('routes/api/hello.prod.ts', 'export const GET = () => {}');

    const result = await scanRoutes(TMP, { environment: 'prod' });
    expect(result.routes.map((r) => r.filePath)).toEqual(['api/always.ts', 'api/hello.prod.ts']);
  });

  it('includes every route when no environment is specified', async () => {
    await createFile('routes/api/always.ts', 'export const GET = () => {}');
    await createFile('routes/api/hello.dev.ts', 'export const GET = () => {}');
    await createFile('routes/api/hello.prod.ts', 'export const GET = () => {}');

    const result = await scanRoutes(TMP);
    expect(result.routes.map((r) => r.filePath).sort()).toEqual([
      'api/always.ts',
      'api/hello.dev.ts',
      'api/hello.prod.ts',
    ]);
  });

  it('filters websocket routes by environment', async () => {
    await createFile('routes/chat.dev.ws.ts', 'export default defineWebSocket({})');
    await createFile('routes/chat.prod.ws.ts', 'export default defineWebSocket({})');

    const dev = await scanRoutes(TMP, { environment: 'dev' });
    const prod = await scanRoutes(TMP, { environment: 'prod' });

    expect(dev.websockets?.map((r) => r.filePath)).toEqual(['chat.dev.ws.ts']);
    expect(prod.websockets?.map((r) => r.filePath)).toEqual(['chat.prod.ws.ts']);
  });

  it('follows an environment-active WebSocket-only guard in the native optimizer', async () => {
    await createFile('routes/chat/index.dev.ws.ts', 'export default defineWebSocket({})');
    await createFile('routes/chat/_middleware.ts', 'export default (_c, next) => next();');
    const config = readConfig(TMP);
    const dev = await analyzeApplication(TMP, { config, environment: 'dev' });
    expect(dev.scan.directoryMiddleware?.chains).toEqual({
      'chat/index.dev.ws.ts': ['chat/_middleware.ts'],
    });
    expect(await getNativeWorkerSourceFiles(dev)).toContain(
      toSlash(join(TMP, 'routes/chat/_middleware.ts')),
    );
    const prod = await scanRoutes(TMP, { environment: 'prod' });
    expect(prod.directoryMiddleware).toBeUndefined();
  });

  it('discovers all WebSocket route extensions separately from HTTP handlers', async () => {
    await createFile('routes/tsx.tsx', 'export const GET = () => <p>TSX</p>;');
    await createFile('routes/jsx.jsx', 'export const GET = () => <p>JSX</p>;');
    for (const ext of ['ts', 'mts', 'js', 'mjs', 'tsx', 'jsx']) {
      await createFile(`routes/chat-${ext}.ws.${ext}`, 'export default defineWebSocket({});');
    }
    const result = await scanRoutes(TMP);
    expect(result.websockets?.map((route) => route.filePath).sort()).toEqual([
      'chat-js.ws.js',
      'chat-jsx.ws.jsx',
      'chat-mjs.ws.mjs',
      'chat-mts.ws.mts',
      'chat-ts.ws.ts',
      'chat-tsx.ws.tsx',
    ]);
    expect(result.routes.map((route) => route.pattern)).toEqual(['/jsx', '/tsx']);
  });
});

describe('sync scanners', () => {
  beforeEach(async () => {
    await mkdir(TMP, { recursive: true });
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it('scanRoutePatternsSync filters routes by environment', async () => {
    await createFile('routes/api/always.ts');
    await createFile('routes/api/hello.dev.ts');
    await createFile('routes/api/hello.prod.ts');

    expect(scanRoutePatternsSync(TMP, undefined, 'dev').map((r) => r.filePath)).toEqual([
      'api/always.ts',
      'api/hello.dev.ts',
    ]);
    expect(scanRoutePatternsSync(TMP, undefined, 'prod').map((r) => r.filePath)).toEqual([
      'api/always.ts',
      'api/hello.prod.ts',
    ]);
    expect(
      scanRoutePatternsSync(TMP)
        .map((r) => r.filePath)
        .sort(),
    ).toEqual(['api/always.ts', 'api/hello.dev.ts', 'api/hello.prod.ts']);
  });
});
