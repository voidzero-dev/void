import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { getMiniflareDatabasePath, openSqliteDatabase } from '../../src/migrations/runner.ts';
import {
  buildPrerenderBindings,
  collectPrerenderPaths,
  collectPrerenderPathsNode,
  collectPrerenderWorkerModules,
  prerenderPages,
  prerenderPagesNode,
  resolvePrerenderBrowserBackend,
} from '../../src/prerender.ts';
import { renderDefaultErrorPage } from '../../src/runtime/routing/error-pages/index.ts';
import { INTERNAL_ENV_KEYS, stripInternalEnvKeys } from '../../src/shared/env.ts';

const tempDirs: Array<string> = [];

function createTempWorkerDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'void-prerender-'));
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
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('collects supported modules and keeps the entry first', () => {
    const workerDir = createTempWorkerDir();

    mkdirSync(join(workerDir, '.vite'), { recursive: true });
    mkdirSync(join(workerDir, 'assets'), { recursive: true });

    writeFileSync(join(workerDir, 'wrangler.json'), '{}');
    writeFileSync(join(workerDir, '.vite', 'manifest.json'), '{}');
    writeFileSync(join(workerDir, 'index.js'), 'export default {};');
    writeFileSync(join(workerDir, 'pages-client.js'), 'export const client = true;');
    writeFileSync(join(workerDir, 'assets', 'chunk.js'), 'export const chunk = true;');
    writeFileSync(join(workerDir, 'assets', 'legacy.cjs'), 'module.exports = {};');
    writeFileSync(join(workerDir, 'assets', 'module.wasm'), 'wasm');
    writeFileSync(join(workerDir, 'assets', 'message.txt'), 'hello');
    writeFileSync(join(workerDir, 'assets', 'blob.bin'), 'data');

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

  it('throws when the configured worker entry is missing', () => {
    const workerDir = createTempWorkerDir();
    writeFileSync(join(workerDir, 'pages-client.js'), 'export const client = true;');

    expect(() => collectPrerenderWorkerModules(workerDir, 'index.js')).toThrow(
      "Worker entry 'index.js' not found",
    );
  });
});

describe('collectPrerenderPathsNode', () => {
  it('scrubs orchestrator credentials and ignores production dotenv before importing the built app', async () => {
    const root = createTempWorkerDir();
    const ssrDir = join(root, 'dist', 'ssr');
    mkdirSync(ssrDir, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(root, '.env.production'), 'PUBLIC_VALUE=visible\n');
    writeFileSync(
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
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.each(['cloudflare', 'node'] as const)('static 404 pages (%s)', (target) => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function fixture(paths: Array<string> = []) {
    const root = createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    const clientDir = join(root, 'dist', 'client');
    const customPage = '<!doctype html><h1>Custom not found page</h1>';
    mkdirSync(workerDir, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    writeFileSync(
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
    writeFileSync(join(workerDir, 'index.js'), app);
    writeFileSync(join(workerDir, 'app.js'), app);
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
    const { clientDir, render } = fixture();
    expect(await render()).toEqual({ paths: [], routes: [], rendered: [], failed: [] });
    expect(existsSync(join(clientDir, '404.html'))).toBe(false);
  });

  it('emits the default 404 when there are pages to prerender', async () => {
    const { clientDir, render } = fixture(['/']);
    await render();
    expect(readFileSync(join(clientDir, '404.html'), 'utf8')).toBe(renderDefaultErrorPage(404));
  });

  it('preserves an existing custom 404', async () => {
    const { clientDir, customPage, render } = fixture(['/']);
    mkdirSync(clientDir, { recursive: true });
    writeFileSync(join(clientDir, '404.html'), customPage);
    await render();
    expect(readFileSync(join(clientDir, '404.html'), 'utf8')).toBe(customPage);
  });

  it('preserves the application page prerendered at /404', async () => {
    const { clientDir, customPage, render } = fixture(['/404']);
    expect(await render()).toEqual({
      paths: ['/404'],
      routes: [],
      rendered: ['/404'],
      failed: [],
    });
    expect(readFileSync(join(clientDir, '404.html'), 'utf8')).toBe(customPage);
  });
});

describe('collectPrerenderPaths (Cloudflare target)', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
    const root = createTempWorkerDir();
    const persistDir = join(root, '.void');
    const workerDir = join(root, 'dist', 'ssr');
    mkdirSync(workerDir, { recursive: true });

    const dbPath = getMiniflareDatabasePath(persistDir, 'local');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = await openSqliteDatabase(dbPath);
    try {
      db.exec('CREATE TABLE pages (path TEXT NOT NULL)');
      db.prepare('INSERT INTO pages (path) VALUES (?)').run('/from-migrated-db');
    } finally {
      db.close();
    }

    writeFileSync(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        compatibility_date: '2026-02-12',
        d1_databases: [{ binding: 'DB', database_name: 'default', database_id: 'local' }],
      }),
    );
    writeFileSync(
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

  // Prerendered pages and images can render through void/image.
  it('provides the Browser Run binding of the built Worker', async () => {
    const root = createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    mkdirSync(workerDir, { recursive: true });
    writeFileSync(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        compatibility_date: '2026-02-12',
        browser: { binding: 'BROWSER' },
      }),
    );
    writeFileSync(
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

  it('omits Void credentials when neither remoteMode nor needsAI requires them', () => {
    const result = buildPrerenderBindings({
      wranglerVars: { PUBLIC_FLAG: 'yes' },
      voidToken: 'tkn',
      voidProjectId: 'proj',
      voidProxyUrl: 'https://proxy.example.test',
      accessEnv: {
        VOID_ACCESS_CREDENTIALS: JSON.stringify({
          'https://proxy.example.test': { CF_ACCESS_TOKEN: 'proxy-proof' },
        }),
      },
      remoteMode: false,
    });

    expect(result).toStrictEqual({ PUBLIC_FLAG: 'yes' });
  });

  it('sets credentials and the selected proxy URL when needsAI is enabled in local mode', () => {
    const result = buildPrerenderBindings({
      wranglerVars: {},
      voidToken: 'tkn',
      voidProjectId: 'proj',
      voidProxyUrl: 'https://proxy.example.test',
      remoteMode: false,
      needsAI: true,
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
      needsAI: true,
    });

    expect(result.__VOID_TOKEN).toBe('real');
    expect(result.__VOID_PROJECT_ID).toBe('proj');
    expect(result.__VOID_PROXY_URL).toBe('https://proxy.example.test');
    expect(result).not.toHaveProperty('__VOID_PROXY_TOKEN');
  });
});

describe('resolvePrerenderBrowserBackend', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('prefers void-proxy for one-off managed deploys even when .void/project.json saves cloudflare', async () => {
    const root = createTempWorkerDir();
    mkdirSync(join(root, '.void'), { recursive: true });
    writeFileSync(join(root, '.void', 'project.json'), JSON.stringify({ platform: 'cloudflare' }));

    const resolveCloudflareToken = vi.fn(async () => ({
      token: 'cf-token',
      authType: 'oauth' as const,
    }));

    const backend = await resolvePrerenderBrowserBackend({
      root,
      phase: 'deploy',
      wranglerAccountId: 'acc_123',
      wranglerBrowserRemote: undefined,
      configBrowserRemote: undefined,
      configAccountId: undefined,
      targetPlatform: 'void',
      explicitVoidCredentials: true,
      voidProjectId: 'proj_managed',
      voidToken: 'prerender-jwt',
      voidProxyUrl: 'https://proxy.void.test',
      resolveCloudflareToken,
    });

    expect(backend).toMatchObject({
      kind: 'void-proxy',
      proxyUrl: 'https://proxy.void.test',
      token: 'prerender-jwt',
      projectId: 'proj_managed',
    });
    expect(resolveCloudflareToken).not.toHaveBeenCalled();
  });

  it('prefers void-proxy when explicit voidProjectId and voidToken are passed without targetPlatform', async () => {
    const root = createTempWorkerDir();
    mkdirSync(join(root, '.void'), { recursive: true });
    writeFileSync(join(root, '.void', 'project.json'), JSON.stringify({ platform: 'cloudflare' }));

    const backend = await resolvePrerenderBrowserBackend({
      root,
      phase: 'deploy',
      wranglerAccountId: 'acc_123',
      wranglerBrowserRemote: undefined,
      configBrowserRemote: undefined,
      configAccountId: undefined,
      voidProjectId: 'proj_managed',
      voidToken: 'prerender-jwt',
      voidProxyUrl: 'https://proxy.void.test',
      resolveCloudflareToken: async () => ({ token: 'cf-token', authType: 'oauth' }),
    });

    expect(backend).toMatchObject({
      kind: 'void-proxy',
      projectId: 'proj_managed',
    });
  });

  it('never uses Void credentials when targeting Cloudflare even with stale project.json', async () => {
    const root = createTempWorkerDir();
    mkdirSync(join(root, '.void'), { recursive: true });
    writeFileSync(
      join(root, '.void', 'project.json'),
      JSON.stringify({ platform: 'void', projectId: 'stale_proj' }),
    );

    const resolveVoidCredentials = vi.fn(() => ({
      voidProjectId: 'stale_proj',
      voidToken: 'leaked-token',
      voidProxyUrl: 'https://proxy.void.test',
    }));
    const warnings: Array<string> = [];

    const backend = await resolvePrerenderBrowserBackend({
      root,
      phase: 'deploy',
      wranglerAccountId: undefined,
      wranglerBrowserRemote: undefined,
      configBrowserRemote: undefined,
      configAccountId: undefined,
      targetPlatform: 'cloudflare',
      resolveCloudflareBrowser: async () => undefined,
      resolveVoidCredentials,
      onWarning: (msg) => warnings.push(msg),
    });

    expect(backend).toEqual({ kind: 'local' });
    expect(resolveVoidCredentials).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
  });

  it('never falls back to personal Cloudflare credentials on a Void-linked project during standalone build', async () => {
    const root = createTempWorkerDir();
    mkdirSync(join(root, '.void'), { recursive: true });
    writeFileSync(
      join(root, '.void', 'project.json'),
      JSON.stringify({ platform: 'void', projectId: 'proj_void' }),
    );

    const resolveCloudflareToken = vi.fn(async () => ({
      token: 'personal-cf-token',
      authType: 'oauth' as const,
    }));
    const warnings: Array<string> = [];

    const backend = await resolvePrerenderBrowserBackend({
      root,
      phase: 'build',
      wranglerAccountId: 'acc_personal',
      wranglerBrowserRemote: undefined,
      configBrowserRemote: undefined,
      configAccountId: undefined,
      resolveVoidCredentials: () => ({ voidToken: null }),
      resolveCloudflareToken,
      onWarning: (msg) => warnings.push(msg),
    });

    expect(backend).toEqual({ kind: 'local' });
    expect(resolveCloudflareToken).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
  });

  it('falls back to CF_ACCOUNT_ID when CLOUDFLARE_ACCOUNT_ID is blank', async () => {
    const root = createTempWorkerDir();
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '   ');
    vi.stubEnv('CF_ACCOUNT_ID', 'acc_fallback');
    try {
      const backend = await resolvePrerenderBrowserBackend({
        root,
        phase: 'build',
        wranglerAccountId: undefined,
        wranglerBrowserRemote: undefined,
        configBrowserRemote: undefined,
        configAccountId: undefined,
        resolveVoidCredentials: () => ({ voidToken: null }),
        resolveCloudflareToken: async () => ({ token: 'cf-token', authType: 'api_token' }),
      });

      expect(backend).toMatchObject({
        kind: 'cloudflare',
        accountId: 'acc_fallback',
        apiToken: 'cf-token',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('prerender security and lazy browser resolution', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('does not re-execute void.config.ts when pre-loaded voidConfig is passed', async () => {
    const root = createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    const clientDir = join(root, 'dist', 'client');
    mkdirSync(workerDir, { recursive: true });
    writeFileSync(
      join(root, 'void.config.ts'),
      'throw new Error("void.config.ts must not be re-executed post-build");\n',
    );
    writeFileSync(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({ main: 'index.js', compatibility_date: '2026-07-01' }),
    );
    writeFileSync(
      join(workerDir, 'index.js'),
      `
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/__void/prerender-paths' && env.__VOID_PRERENDER === '1') {
      return Response.json({ paths: [], routes: ['/hello.txt'] });
    }
    return new Response('hello', { headers: { 'content-type': 'text/plain' } });
  },
};
`,
    );

    await expect(
      collectPrerenderPaths({
        root,
        workerDir,
        persistDir: join(root, '.void'),
        voidConfig: {},
      }),
    ).resolves.toEqual([]);

    const result = await prerenderPages({
      root,
      workerDir,
      clientDir,
      persistDir: join(root, '.void'),
      voidConfig: {},
      prerenderStaticPages: false,
    });
    expect(result.rendered).toEqual(['/hello.txt']);
    expect(result.failed).toEqual([]);
  }, 60_000);

  it('keeps Void tokens out of the worker isolate and ignores stale project.json on Cloudflare deploys', async () => {
    const root = createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    const clientDir = join(root, 'dist', 'client');
    mkdirSync(workerDir, { recursive: true });
    mkdirSync(join(root, '.void'), { recursive: true });
    // Simulate a stale Void project link left behind when deploying to Cloudflare.
    writeFileSync(
      join(root, '.void', 'project.json'),
      JSON.stringify({ platform: 'cloudflare', projectId: 'stale_void_proj' }),
    );
    writeFileSync(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        compatibility_date: '2026-07-01',
        browser: { binding: 'BROWSER' },
      }),
    );
    writeFileSync(
      join(workerDir, 'index.js'),
      `
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/__void/prerender-paths' && env.__VOID_PRERENDER === '1') {
      return Response.json({ paths: [], routes: ['/env-check.json'] });
    }
    return Response.json({
      hasToken: '__VOID_TOKEN' in env,
      hasProjectId: '__VOID_PROJECT_ID' in env,
      hasProxyUrl: '__VOID_PROXY_URL' in env,
      hasAccess: '__VOID_ACCESS_CREDENTIALS' in env,
      hasBrowser: typeof env.BROWSER?.quickAction === 'function',
    });
  },
};
`,
    );

    const resolveCloudflareBrowser = vi.fn(async () => undefined);

    // 1. Direct Cloudflare deploy with stale `.void/project.json` and unused BROWSER binding
    const cfResult = await prerenderPages({
      root,
      workerDir,
      clientDir,
      persistDir: join(root, '.void'),
      voidConfig: {},
      targetPlatform: 'cloudflare',
      remoteMode: false,
      phase: 'deploy',
      prerenderStaticPages: false,
      resolveCloudflareBrowser,
    });
    expect(cfResult.failed).toEqual([]);
    const manifestPath = join(clientDir, '__void', 'prerendered.json');
    const cfManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      { file: string }
    >;
    const cfBody = JSON.parse(
      readFileSync(join(clientDir, cfManifest['/env-check.json'].file), 'utf8'),
    );
    expect(cfBody).toEqual({
      hasToken: false,
      hasProjectId: false,
      hasProxyUrl: false,
      hasAccess: false,
      hasBrowser: true,
    });
    // Because `/env-check.json` never invoked `BROWSER.quickAction()`, the lazy resolver stayed idle.
    expect(resolveCloudflareBrowser).not.toHaveBeenCalled();

    // 2. Managed Void deploy with explicit token, remoteMode: false, and no AI binding
    const voidResult = await prerenderPages({
      root,
      workerDir,
      clientDir,
      persistDir: join(root, '.void'),
      voidConfig: {},
      targetPlatform: 'void',
      remoteMode: false,
      projectId: 'proj_123',
      voidToken: 'super-secret-prerender-token',
      phase: 'deploy',
      prerenderStaticPages: false,
    });
    expect(voidResult.failed).toEqual([]);
    const voidManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      { file: string }
    >;
    const voidBody = JSON.parse(
      readFileSync(join(clientDir, voidManifest['/env-check.json'].file), 'utf8'),
    );
    expect(voidBody).toEqual({
      hasToken: false,
      hasProjectId: false,
      hasProxyUrl: false,
      hasAccess: false,
      hasBrowser: true,
    });

    // 3. collectPrerenderPaths() exposes env.BROWSER.quickAction without calling resolveCloudflareBrowser
    await expect(
      collectPrerenderPaths({
        root,
        workerDir,
        persistDir: join(root, '.void'),
        voidConfig: {},
        targetPlatform: 'cloudflare',
        resolveCloudflareBrowser,
      }),
    ).resolves.toEqual([]);
    expect(resolveCloudflareBrowser).not.toHaveBeenCalled();
  }, 60_000);

  it('resolves Cloudflare Browser Run auth lazily on the first quickAction call', async () => {
    const root = createTempWorkerDir();
    const workerDir = join(root, 'dist', 'ssr');
    const clientDir = join(root, 'dist', 'client');
    mkdirSync(workerDir, { recursive: true });
    writeFileSync(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.js',
        compatibility_date: '2026-07-01',
        browser: { binding: 'BROWSER' },
      }),
    );
    writeFileSync(
      join(workerDir, 'index.js'),
      `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/__void/prerender-paths' && env.__VOID_PRERENDER === '1') {
      return Response.json({ paths: [], routes: ['/og/a.png', '/og/b.png'] });
    }
    const res = await env.BROWSER.quickAction('screenshot', { html: '<p>' + url.pathname + '</p>' });
    return new Response(await res.arrayBuffer(), {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') || 'image/png' },
    });
  },
};
`,
    );

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    let upstreamRequests = 0;
    const server = createServer((req, res) => {
      upstreamRequests++;
      expect(req.headers.authorization).toBe('Bearer cf-lazy-token');
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(pngBytes);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind test HTTP server');
    }
    const apiBaseUrl = `http://127.0.0.1:${address.port}/client/v4`;

    const resolveCloudflareBrowser = vi.fn(async () => ({
      accountId: 'acc_lazy',
      apiToken: 'cf-lazy-token',
      apiBaseUrl,
      authType: 'api_token' as const,
    }));

    try {
      const result = await prerenderPages({
        root,
        workerDir,
        clientDir,
        persistDir: join(root, '.void'),
        voidConfig: {},
        targetPlatform: 'cloudflare',
        phase: 'deploy',
        prerenderStaticPages: false,
        resolveCloudflareBrowser,
      });

      expect(result.failed).toEqual([]);
      expect(result.rendered).toEqual(['/og/a.png', '/og/b.png']);
      expect(resolveCloudflareBrowser).toHaveBeenCalledTimes(1);
      expect(upstreamRequests).toBe(2);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }, 60_000);
});
