import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { getMiniflareDatabasePath, openSqliteDatabase } from '../../src/migrations/runner.ts';
import {
  buildPrerenderBindings,
  collectPrerenderPaths,
  collectPrerenderPathsNode,
  collectPrerenderWorkerModules,
  prerenderPages,
  prerenderPagesNode,
} from '../../src/prerender.ts';
import { renderDefaultNotFoundPage } from '../../src/runtime/routing/error-pages/index.ts';
import { INTERNAL_ENV_KEYS, stripInternalEnvKeys } from '../../src/shared/env.ts';

const tempDirs: Array<string> = [];

async function createTempWorkerDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'void-prerender-'));
  tempDirs.push(dir);
  return dir;
}

describe('stripInternalEnvKeys', () => {
  it.each([undefined, {}])('returns empty sanitized + empty stripped for %j', (input) => {
    const result = stripInternalEnvKeys(input);
    expect(result.sanitized).toEqual({});
    expect(result.stripped).toEqual([]);
  });

  it('passes through non-internal keys unchanged', () => {
    const result = stripInternalEnvKeys({ API_URL: 'https://api', FOO: 'bar' });
    expect(result.sanitized).toEqual({ API_URL: 'https://api', FOO: 'bar' });
    expect(result.stripped).toEqual([]);
  });

  it('strips every internal key listed in INTERNAL_ENV_KEYS', () => {
    const polluted: Record<string, string> = { SAFE: 'keep' };
    for (const key of INTERNAL_ENV_KEYS) {
      polluted[key] = 'polluted';
    }
    const result = stripInternalEnvKeys(polluted);
    expect(result.sanitized).toEqual({ SAFE: 'keep' });
    expect(result.stripped.sort()).toEqual([...INTERNAL_ENV_KEYS].sort());
  });

  it('preserves non-internal keys when mixed with internal keys', () => {
    const result = stripInternalEnvKeys({
      __VOID_TOKEN: 'polluted',
      API_URL: 'https://api',
      __VOID_REMOTE: '1',
      FOO: 'bar',
    });
    expect(result.sanitized).toEqual({ API_URL: 'https://api', FOO: 'bar' });
    expect(result.stripped.sort()).toEqual(['__VOID_REMOTE', '__VOID_TOKEN']);
  });
});

describe('collectPrerenderWorkerModules', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('collects supported modules and keeps the entry first', async () => {
    const workerDir = await createTempWorkerDir();

    await mkdir(join(workerDir, '.vite'), { recursive: true });
    await mkdir(join(workerDir, 'assets'), { recursive: true });

    await writeFile(join(workerDir, 'wrangler.json'), '{}');
    await writeFile(join(workerDir, '.vite', 'manifest.json'), '{}');
    await writeFile(join(workerDir, 'index.js'), 'export default {};');
    await writeFile(join(workerDir, 'pages-client.js'), 'export const client = true;');
    await writeFile(join(workerDir, 'assets', 'chunk.js'), 'export const chunk = true;');
    await writeFile(join(workerDir, 'assets', 'legacy.cjs'), 'module.exports = {};');
    await writeFile(join(workerDir, 'assets', 'module.wasm'), 'wasm');
    await writeFile(join(workerDir, 'assets', 'message.txt'), 'hello');
    await writeFile(join(workerDir, 'assets', 'blob.bin'), 'data');

    const modules = collectPrerenderWorkerModules(workerDir, 'index.js');

    expect(
      modules.map(({ path, type }) => ({
        path: toSlash(relative(workerDir, path)),
        type,
      })),
    ).toEqual([
      { path: 'index.js', type: 'ESModule' },
      { path: 'assets/blob.bin', type: 'Data' },
      { path: 'assets/chunk.js', type: 'ESModule' },
      { path: 'assets/legacy.cjs', type: 'CommonJS' },
      { path: 'assets/message.txt', type: 'Text' },
      { path: 'assets/module.wasm', type: 'CompiledWasm' },
      { path: 'pages-client.js', type: 'ESModule' },
    ]);
  });

  it('throws when the configured worker entry is missing', async () => {
    const workerDir = await createTempWorkerDir();
    await writeFile(join(workerDir, 'pages-client.js'), 'export const client = true;');

    expect(() => collectPrerenderWorkerModules(workerDir, 'index.js')).toThrow(
      "Worker entry 'index.js' not found",
    );
  });
});

describe('collectPrerenderPathsNode', () => {
  it('scrubs orchestrator credentials and ignores production dotenv before importing the built app', async () => {
    const root = await createTempWorkerDir();
    const ssrDir = join(root, 'dist', 'ssr');
    await mkdir(ssrDir, { recursive: true });
    await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
    await writeFile(join(root, '.env.production'), 'PUBLIC_VALUE=visible\n');
    await writeFile(
      join(ssrDir, 'app.js'),
      `
const sensitive = [
  'VOID_TOKEN',
  'DATABASE_URL',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCESS_CLIENT_SECRET',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
];
export default {
  fetch(request, env) {
    if (env?.__VOID_PRERENDER !== '1') return new Response('Not Found', { status: 404 });
    const paths = process.env.PUBLIC_VALUE === 'visible' ? ['/safe'] : ['/safe-missing'];
    if (sensitive.some((name) => process.env[name])) paths.push('/credential-leaked');
    return Response.json({ paths });
  },
};
`,
    );
    const previous = new Map<string, string | undefined>();
    for (const name of [
      'VOID_TOKEN',
      'DATABASE_URL',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_ACCESS_CLIENT_SECRET',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    ]) {
      previous.set(name, process.env[name]);
      process.env[name] = `secret-${name}`;
    }
    try {
      await expect(collectPrerenderPathsNode({ root, ssrDir })).resolves.toEqual(['/safe-missing']);
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  async function nodeAppFixture(app: string) {
    const root = await createTempWorkerDir();
    const ssrDir = join(root, 'dist', 'ssr');
    const clientDir = join(root, 'dist', 'client');
    await mkdir(ssrDir, { recursive: true });
    await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
    await writeFile(join(ssrDir, 'app.js'), app);
    return { root, ssrDir, clientDir };
  }

  function captureOutput(stream: NodeJS.WriteStream) {
    const chunks: Array<string> = [];
    const spy = vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    return { text: () => chunks.join(''), restore: () => spy.mockRestore() };
  }

  function pagesApp(paths: Array<string>, render: string) {
    return `
export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (env?.__VOID_PRERENDER === '1') {
      if (pathname === '/__void/static-not-found') return new Response(null, { status: 204 });
      return Response.json({ paths: ${JSON.stringify(paths)} });
    }
    ${render}
    return new Response('<h1>' + pathname + '</h1>', { headers: { 'content-type': 'text/html' } });
  },
};
`;
  }

  it('keeps app stdout out of the prerender result', async () => {
    const options = await nodeAppFixture(
      `console.log('module scope log');\n` +
        pagesApp(['/'], `console.log('collect log'); console.log('render log', pathname);`),
    );
    const stdout = captureOutput(process.stdout);
    try {
      await expect(collectPrerenderPathsNode(options)).resolves.toEqual(['/']);
      await expect(prerenderPagesNode(options)).resolves.toEqual({
        paths: ['/'],
        rendered: ['/'],
        failed: [],
      });
    } finally {
      stdout.restore();
      await rm(options.root, { recursive: true, force: true });
    }
    expect(stdout.text()).toContain('module scope log');
    expect(stdout.text()).toContain('render log /');
  });

  it('reports a nonzero exit code set by the app', async () => {
    const options = await nodeAppFixture('process.exitCode = 7;\n' + pagesApp(['/'], ''));
    try {
      await expect(collectPrerenderPathsNode(options)).rejects.toThrow('exit code 7');
    } finally {
      await rm(options.root, { recursive: true, force: true });
    }
  });

  it(
    'keeps overlapping path collections in the same project independent',
    { timeout: 20_000 },
    async () => {
      const first = await nodeAppFixture(`
      import { existsSync, writeFileSync } from 'node:fs';
      // The first result is ready. Let the second runner finish reading and cleaning up.
      process.on('exit', () => {
        writeFileSync('first-exiting', '');
        const until = Date.now() + 12_000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync('release-first') && Date.now() < until) Atomics.wait(wait, 0, 0, 10);
      });
      ${pagesApp(['/first'], '')}
    `);
      const ssrDir = join(first.root, 'second');
      await mkdir(ssrDir);
      await writeFile(join(ssrDir, 'app.js'), pagesApp(['/second'], ''));
      const pending = collectPrerenderPathsNode(first);
      try {
        await vi.waitFor(
          async () => expect(await pathExists(join(first.root, 'first-exiting'))).toBe(true),
          {
            timeout: 10_000,
          },
        );
        await expect(collectPrerenderPathsNode({ root: first.root, ssrDir })).resolves.toEqual([
          '/second',
        ]);
      } finally {
        await writeFile(join(first.root, 'release-first'), '');
        try {
          expect(await pending).toEqual(['/first']);
        } finally {
          await rm(first.root, { recursive: true, force: true });
        }
      }
    },
  );

  it('forwards app stderr written just before the runner exits', async () => {
    const options = await nodeAppFixture(
      pagesApp(['/'], `process.stderr.write('e'.repeat(4 * 1024 * 1024) + 'stderr end marker');`),
    );
    const stderr = captureOutput(process.stderr);
    try {
      await expect(prerenderPagesNode(options)).resolves.toMatchObject({ rendered: ['/'] });
    } finally {
      stderr.restore();
      await rm(options.root, { recursive: true, force: true });
    }
    expect(stderr.text()).toContain('stderr end marker');
  });

  it('forwards more than 10 MB of app logs', async () => {
    const paths = Array.from({ length: 12 }, (_, index) => `/page-${index}`);
    const options = await nodeAppFixture(pagesApp(paths, `console.log('x'.repeat(1024 * 1024));`));
    const stdout = captureOutput(process.stdout);
    try {
      await expect(prerenderPagesNode(options)).resolves.toMatchObject({ rendered: paths });
    } finally {
      stdout.restore();
      await rm(options.root, { recursive: true, force: true });
    }
    expect(stdout.text().length).toBeGreaterThan(12 * 1024 * 1024);
  });

  it('finishes when the app keeps a timer alive', { timeout: 10_000 }, async () => {
    const options = await nodeAppFixture(`
setInterval(() => {}, 1000);
export default {
  fetch(request, env) {
    return Response.json({ paths: ['/'] });
  },
};
`);
    try {
      await expect(collectPrerenderPathsNode(options)).resolves.toEqual(['/']);
    } finally {
      await rm(options.root, { recursive: true, force: true });
    }
  });
});

describe.each(['cloudflare', 'node'] as const)('static 404 pages (%s)', (target) => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function fixture(paths: Array<string> = []) {
    const root = await createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    const clientDir = join(root, 'dist', 'client');
    const customPage = '<!doctype html><h1>Custom not found page</h1>';
    await mkdir(workerDir, { recursive: true });
    await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
    await writeFile(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({ main: 'index.js', compatibility_date: '2026-07-01' }),
    );
    const app = `
export default {
  fetch(request, env) {
    if (new URL(request.url).pathname === '/__void/prerender-paths' && env?.__VOID_PRERENDER === '1') {
      return Response.json({ paths: ${JSON.stringify(paths)} });
    }
    if (new URL(request.url).pathname === '/__void/static-not-found' && env?.__VOID_PRERENDER === '1') {
      return new Response(null, { status: 204 });
    }
    return new Response(${JSON.stringify(customPage)}, { headers: { 'content-type': 'text/html' } });
  },
};
`;
    await writeFile(join(workerDir, 'index.js'), app);
    await writeFile(join(workerDir, 'app.js'), app);
    const options = {
      root,
      workerDir,
      ssrDir: workerDir,
      clientDir,
      persistDir: join(root, '.void'),
    };
    return {
      clientDir,
      customPage,
      render: () => (target === 'node' ? prerenderPagesNode(options) : prerenderPages(options)),
    };
  }

  it('does not emit a 404 when there are no pages to prerender', async () => {
    const { clientDir, render } = await fixture();
    expect(await render()).toEqual({ paths: [], rendered: [], failed: [] });
    expect(await pathExists(join(clientDir, '404.html'))).toBe(false);
  });

  it('emits the default 404 when there are pages to prerender', async () => {
    const { clientDir, render } = await fixture(['/']);
    await render();
    expect(await readFile(join(clientDir, '404.html'), 'utf8')).toBe(renderDefaultNotFoundPage());
  });

  it('preserves an existing custom 404', async () => {
    const { clientDir, customPage, render } = await fixture(['/']);
    await mkdir(clientDir, { recursive: true });
    await writeFile(join(clientDir, '404.html'), customPage);
    await render();
    expect(await readFile(join(clientDir, '404.html'), 'utf8')).toBe(customPage);
  });

  it('preserves the application page prerendered at /404', async () => {
    const { clientDir, customPage, render } = await fixture(['/404']);
    expect(await render()).toEqual({ paths: ['/404'], rendered: ['/404'], failed: [] });
    expect(await readFile(join(clientDir, '404.html'), 'utf8')).toBe(customPage);
  });
});

describe('prerender (Cloudflare target)', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  // The dev server (`@cloudflare/vite-plugin`, `persistState: { path: '.void' }`
  // -> `<root>/.void/v3`), the local migration runner, the drizzle plugin and the
  // auth bootstrap all address the local D1 file through
  // `getMiniflareDatabasePath(join(root, '.void'), id)`. Prerender boots the built
  // worker in its own Miniflare and MUST open that same file, otherwise a page that
  // reads a migrated table renders against an empty database. This test seeds a
  // table exactly where the runner writes it and asks the real bundled Miniflare
  // (resolved through wrangler like prerender.ts does) to read it back.
  it('opens the D1 database the local migration runner wrote', async () => {
    const root = await createTempWorkerDir();
    const persistDir = join(root, '.void');
    const workerDir = join(root, 'dist', 'ssr');
    await mkdir(workerDir, { recursive: true });

    const dbPath = getMiniflareDatabasePath(persistDir, 'local');
    await mkdir(dirname(dbPath), { recursive: true });
    const db = await openSqliteDatabase(dbPath);
    try {
      db.exec('CREATE TABLE pages (path TEXT NOT NULL)');
      db.prepare('INSERT INTO pages (path) VALUES (?)').run('/from-migrated-db');
    } finally {
      db.close();
    }

    await writeFile(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        compatibility_date: '2026-02-12',
        d1_databases: [{ binding: 'DB', database_name: 'default', database_id: 'local' }],
      }),
    );
    await writeFile(
      join(workerDir, 'index.js'),
      `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/__void/prerender-paths' || env.__VOID_PRERENDER !== '1') {
      return new Response('Not Found', { status: 404 });
    }
    const { results } = await env.DB.prepare('SELECT path FROM pages ORDER BY path').all();
    return Response.json({ paths: results.map((row) => row.path) });
  },
};
`,
    );

    await expect(collectPrerenderPaths({ root, workerDir, persistDir })).resolves.toEqual([
      '/from-migrated-db',
    ]);
  }, 60_000);

  it('runs the built Worker with its own compatibility date and flags', async () => {
    const root = await createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    await mkdir(workerDir, { recursive: true });
    // What the app sets isn't what it was built with: the build adds the flags Void needs.
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({
        worker: {
          compatibility_date: '2026-02-12',
          compatibility_flags: ['global_fetch_strictly_public'],
        },
      }),
    );
    await writeFile(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        compatibility_date: '2026-02-12',
        compatibility_flags: ['global_fetch_strictly_public', 'nodejs_als'],
      }),
    );
    await writeFile(
      join(workerDir, 'index.js'),
      `
import { AsyncLocalStorage } from 'node:async_hooks';
const paths = new AsyncLocalStorage();
export default {
  fetch() {
    return paths.run(['/from-storage'], () => Response.json({ paths: paths.getStore() }));
  },
};
`,
    );

    await expect(
      collectPrerenderPaths({ root, workerDir, persistDir: join(root, '.void') }),
    ).resolves.toEqual(['/from-storage']);
  }, 60_000);

  // Prerendered pages and images can render through void/image.
  it('provides the Browser Run binding of the built Worker', async () => {
    const root = await createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    await mkdir(workerDir, { recursive: true });
    await writeFile(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        compatibility_date: '2026-02-12',
        browser: { binding: 'BROWSER' },
      }),
    );
    await writeFile(
      join(workerDir, 'index.js'),
      `
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/__void/prerender-paths' || env.__VOID_PRERENDER !== '1') {
      return new Response('Not Found', { status: 404 });
    }
    return Response.json({ paths: [typeof env.BROWSER?.quickAction === 'function' ? '/browser' : '/no-browser'] });
  },
};
`,
    );

    await expect(
      collectPrerenderPaths({ root, workerDir, persistDir: join(root, '.void') }),
    ).resolves.toEqual(['/browser']);
  }, 60_000);

  async function rateLimitedWorker(limitedPath: string) {
    const root = await createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    await mkdir(workerDir, { recursive: true });
    await writeFile(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        compatibility_date: '2026-02-12',
        vars: { LIMITED_PATH: limitedPath },
        ratelimits: [{ name: 'LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } }],
      }),
    );
    await writeFile(
      join(workerDir, 'index.js'),
      `
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === env.LIMITED_PATH) {
      const { success } = await env.LIMITER.limit({ key: path });
      if (!success) {
        return new Response('Too Many Requests', { status: 429 });
      }
    }
    if (path === '/__void/prerender-paths') {
      return Response.json({ paths: ['/limited'] });
    }
    if (path === '/limited') {
      return new Response('<h1>Rate-limited page</h1>');
    }
    if (path === '/__void/static-not-found') {
      return new Response(null, { status: 204 });
    }
    return new Response('Not Found', { status: 404 });
  },
};
`,
    );
    return {
      root,
      workerDir,
      clientDir: join(root, 'dist', 'client'),
      persistDir: join(root, '.void'),
    };
  }

  it('provides rate limit bindings during path discovery', async () => {
    const options = await rateLimitedWorker('/__void/prerender-paths');
    await expect(collectPrerenderPaths(options)).resolves.toEqual(['/limited']);
  }, 60_000);

  it('provides rate limit bindings when rendering a page', async () => {
    const options = await rateLimitedWorker('/limited');
    expect(await prerenderPages(options)).toEqual({
      paths: ['/limited'],
      rendered: ['/limited'],
      failed: [],
    });
    expect(await readFile(join(options.clientDir, 'limited.html'), 'utf8')).toBe(
      '<h1>Rate-limited page</h1>',
    );
  }, 60_000);
});

describe('buildPrerenderBindings', () => {
  it('passes only the selected proxy Access credentials to the local Worker', () => {
    const result = buildPrerenderBindings({
      wranglerVars: {},
      voidToken: 'human',
      voidProjectId: 'project',
      voidProxyUrl: 'https://proxy.example.com',
      remoteMode: true,
      accessEnv: {
        VOID_ACCESS_CREDENTIALS: JSON.stringify({
          'https://proxy.example.com': { CF_ACCESS_TOKEN: 'proxy-proof' },
          'https://api.example.com': { CF_ACCESS_TOKEN: 'api-proof' },
        }),
      },
    });
    expect(JSON.parse(result.__VOID_ACCESS_CREDENTIALS as string)).toEqual({
      'https://proxy.example.com': { CF_ACCESS_TOKEN: 'proxy-proof' },
    });
    expect(JSON.stringify(result)).not.toContain('api-proof');
  });

  it.each([
    { voidToken: null, voidProjectId: 'proj', remoteMode: false },
    { voidToken: 'tkn', voidProjectId: undefined, remoteMode: false },
    { voidToken: null, voidProjectId: undefined, remoteMode: false },
    { voidToken: null, voidProjectId: undefined, remoteMode: true },
  ])('omits __VOID_* bindings without both token and projectId (%j)', (credentials) => {
    const result = buildPrerenderBindings({
      wranglerVars: {},
      voidProxyUrl: 'https://proxy.example.test',
      ...credentials,
    });

    expect(result).toStrictEqual({});
  });

  it('sets credentials and the selected proxy URL when token+projectId are present', () => {
    const result = buildPrerenderBindings({
      wranglerVars: {},
      voidToken: 'tkn',
      voidProjectId: 'proj',
      voidProxyUrl: 'https://proxy.example.test',
      remoteMode: false,
    });

    expect(result.__VOID_TOKEN).toBe('tkn');
    expect(result.__VOID_PROJECT_ID).toBe('proj');
    expect(result.__VOID_PROXY_URL).toBe('https://proxy.example.test');
    expect(result).not.toHaveProperty('__VOID_STAGING');
    expect(result).not.toHaveProperty('__VOID_REMOTE');
  });

  it('requires a selected proxy before binding credentials', () => {
    expect(() =>
      buildPrerenderBindings({
        wranglerVars: {},
        voidToken: 'token',
        voidProjectId: 'project',
        remoteMode: true,
      }),
    ).toThrow('No connected platform proxy');
  });

  it('sets __VOID_REMOTE when remote mode is enabled', () => {
    const result = buildPrerenderBindings({
      wranglerVars: {},
      voidToken: 'tkn',
      voidProjectId: 'proj',
      voidProxyUrl: 'https://proxy.example.test',
      remoteMode: true,
    });

    expect(result.__VOID_REMOTE).toBe('1');
  });

  it('keeps user wranglerVars and strips internal keys when credentials are absent', () => {
    const result = buildPrerenderBindings({
      wranglerVars: {
        __VOID_TOKEN: 'polluted-token',
        __VOID_PROJECT_ID: 'polluted-project',
        API_URL: 'https://api.example.com',
      },
      voidToken: null,
      voidProjectId: undefined,
      remoteMode: false,
    });

    expect(result).toStrictEqual({ API_URL: 'https://api.example.com' });
  });

  it('still strips polluted __VOID_* even when real credentials are present', () => {
    const result = buildPrerenderBindings({
      wranglerVars: {
        __VOID_TOKEN: 'wv-poll',
        __VOID_PROXY_TOKEN: 'poll',
        __VOID_PROXY_URL: 'https://evil.example.com',
      },
      voidToken: 'real',
      voidProjectId: 'proj',
      voidProxyUrl: 'https://proxy.example.test',
      remoteMode: false,
    });

    expect(result.__VOID_TOKEN).toBe('real');
    expect(result.__VOID_PROJECT_ID).toBe('proj');
    expect(result.__VOID_PROXY_URL).toBe('https://proxy.example.test');
    expect(result).not.toHaveProperty('__VOID_PROXY_TOKEN');
  });
});
