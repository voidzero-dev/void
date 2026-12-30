import { once } from 'node:events';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { toSlash } from 'pathslash';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { prepareDeployArtifact } from '../../src/deploy.ts';
import { deployToFakePlatform } from '../helpers/deploy-to-fake-platform.ts';
import {
  apiSinglePage,
  buildFolders,
  checkBuildFolder,
  checked,
  checkFileRouting,
  checkStableNames,
  excluded,
  fallbacks,
  madeUpFiles,
  manyChecked,
  manyRules,
  mixed,
  notFoundPage,
  notFoundPageBelowBase,
  buildFilePolicy,
  changed,
  page,
  policies,
  prerendered,
  REVALIDATE,
  rewritten,
  shellBelowBase,
  signedIn,
  singlePage,
  sockets,
  stableNames,
  staticSinglePage,
  trailingSlash,
  withPages,
  writeFileRoutingApp,
} from '../helpers/file-routing.ts';
import type { FileRoutingApp, FileRoutingCase } from '../helpers/file-routing.ts';
import { startStaticWorker } from '../helpers/static-worker.ts';

/** Builds an app and starts it both ways: the built one, and the dev server. */
function serveApp(
  target: 'cloudflare' | 'node',
  app: FileRoutingApp,
  modes: ReadonlyArray<'dev' | 'production'> = ['dev', 'production'],
) {
  let fixture: IsolatedPlayground;
  const children: Array<ReturnType<typeof spawn>> = [];
  const servers = new Map<'dev' | 'production', string>();
  let buildOutput = '';
  let devOutput = () => '';

  beforeAll(async () => {
    fixture = await writeFileRoutingApp(target, app);
    const build = await spawnAsync('vp', ['build'], {
      cwd: fixture.root,
      encoding: 'utf8',
      timeout: 60_000,
    });
    buildOutput = build.stdout + build.stderr;
    expect(build.status, buildOutput).toBe(0);
    if (target === 'node') {
      for (const [file, content] of Object.entries(app.nodeClient ?? {})) {
        await mkdir(dirname(join(fixture.root, 'dist/client', file)), { recursive: true });
        await writeFile(join(fixture.root, 'dist/client', file), content);
      }
    }
    // One after the other: both open the same local database when they start.
    for (const mode of modes) {
      const built = target === 'node' && mode === 'production';
      const server = await startServer((port) => {
        const child = spawnTestServer(
          built ? process.execPath : 'vp',
          built
            ? ['dist/ssr/index.js']
            : [
                mode === 'dev' ? 'dev' : 'preview',
                '--host',
                '127.0.0.1',
                '--port',
                String(port),
                '--strictPort',
              ],
          {
            cwd: fixture.root,
            env: { ...process.env, VOID_INSPECTOR_PORT: 'false', PORT: String(port) },
          },
        );
        children.push(child);
        return child;
      }, 30_000);
      await (await fetch(server.base)).text();
      servers.set(mode, server.base);
      if (mode === 'dev') {
        devOutput = server.output;
      }
    }
  }, 120_000);

  afterAll(async () => {
    await Promise.all(children.map(async (child) => killChild(child)));
    await fixture?.cleanup();
  });
  return {
    servers,
    get root() {
      return fixture.root;
    },
    get buildOutput() {
      return buildOutput;
    },
    devOutput: () => devOutput(),
  };
}

/** The same request gets the same answer on every target. A difference belongs in the docs. */
function checkCases(
  servers: ReadonlyMap<'dev' | 'production', string>,
  table: ReadonlyArray<FileRoutingCase>,
  modes: ReadonlyArray<'dev' | 'production'> = ['production', 'dev'],
): void {
  describe.each(modes)('in %s', (mode) => {
    checkFileRouting(
      table,
      () => {
        const origin = servers.get(mode)!;
        return { origin, ask: async (path, init) => fetch(origin + path, init) };
      },
      mode,
    );
  });
}

function checkCaching(app: ReturnType<typeof serveApp>, publicFile: string): void {
  it('keeps the files of the build for a year unless a rule says otherwise', async () => {
    const base = app.servers.get('production')!;
    const files = (await readdir(join(app.root, 'dist/client/assets'))).filter((file) =>
      /\.(?:js|css|svg)$/.test(file),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const [path, cache] of [
      ...files.map((file) => [`/assets/${file}`, buildFilePolicy(file)]),
      [publicFile, REVALIDATE],
    ]) {
      const first = await fetch(base + path);
      await first.text();
      expect(first.headers.get('Cache-Control'), path).toBe(cache);
      const again = await fetch(base + path, {
        headers: { 'If-None-Match': first.headers.get('ETag')! },
      });
      expect(again.status, path).toBe(304);
      expect(await again.text(), path).toBe('');
    }
  });
}

describe.each(['cloudflare', 'node'] as const)('files, routes and pages on %s', (target) => {
  const app = serveApp(target, mixed.app);
  const { servers } = app;
  checkCases(servers, mixed.cases);

  checkCaching(app, '/robots.txt');

  it('follows files and pages that change in dev, without a restart', async () => {
    const base = servers.get('dev')!;
    const get = async () => (await fetch(`${base}/late.txt`)).text();
    const publicFile = join(app.root, 'public/late.txt');
    const pageFile = join(app.root, 'pages/late.txt.tsx');
    expect(await get()).toContain('page any');
    for (const [file, first, second] of [
      [publicFile, 'file late', 'file edited'],
      [pageFile, page('late'), page('edited')],
    ]) {
      await writeFile(file, first);
      await expect.poll(get, { timeout: 10_000 }).toMatch(/(?:file|page) late/);
      await writeFile(file, second);
      await expect.poll(get, { timeout: 10_000 }).toMatch(/(?:file|page) edited/);
      await rm(file);
      await expect.poll(get, { timeout: 10_000 }).toContain('page any');
    }
    expect(app.devOutput()).not.toContain('server restarted');
  });

  it('shows a conflict in dev until it is gone, and stops a build with it', async () => {
    const base = servers.get('dev')!;
    const file = join(app.root, 'pages/robots.txt.tsx');
    const get = async () => (await fetch(`${base}/`)).text();
    await writeFile(file, page('robots'));
    try {
      await expect.poll(get, { timeout: 10_000 }).toContain('/robots.txt has two answers:');
      const build = execFileAsync('vp', ['build'], {
        cwd: app.root,
        stdio: 'pipe',
        timeout: 60_000,
      });
      await expect(build).rejects.toThrow(
        /\/robots\.txt has two answers:\s+public\/robots\.txt\s+pages\/robots\.txt\.tsx/,
      );
    } finally {
      await rm(file);
    }
    await expect.poll(get, { timeout: 10_000 }).toContain('page home');
  });

  it('follows files after a change to the config restarts the dev server', async () => {
    const base = servers.get('dev')!;
    const config = join(app.root, 'void.config.ts');
    await writeFile(config, `${await readFile(config, 'utf8')}// edited\n`);
    await expect.poll(app.devOutput, { timeout: 30_000 }).toContain('server restarted');
    const file = join(app.root, 'public/later.txt');
    const get = async () =>
      fetch(`${base}/later.txt`).then(
        (response) => response.text(),
        () => '',
      );
    await expect.poll(get, { timeout: 10_000 }).toContain('page any');
    await writeFile(file, 'file later');
    await expect.poll(get, { timeout: 10_000 }).toBe('file later');
    await rm(file);
    await expect.poll(get, { timeout: 10_000 }).toContain('page any');
  });
});

describe.each(['cloudflare', 'node'] as const)('files behind a route on %s', (target) => {
  const app = serveApp(target, checked.app);
  checkCases(app.servers, checked.cases);
  checkCases(app.servers, madeUpFiles, ['dev']);
  checkCaching(app, '/both.txt');

  it('warns once for each route whose handler may check who asks for a file', () => {
    const warnings = app.buildOutput
      .split('\n')
      .flatMap(
        (line) => /\[void\] (.+) sent before the handler of (\S+) runs/.exec(line)?.slice(1) ?? [],
      );
    expect(warnings).toContain('public/helper/a.txt is');
    const routes = warnings.filter((_, index) => index % 2 === 1);
    expect(routes).toContain('routes/helper/[name].ts');
    expect(new Set(routes).size).toBe(routes.length);
    // The build can read these.
    expect(routes).not.toContain('routes/direct/[name].ts');
  });

  it('checks a file that a build plugin wrote, and names it in a conflict', async () => {
    const url = `${app.servers.get('production')}/emitted/data.json`;
    const refused = await fetch(url);
    expect(refused.status).toBe(401);
    await refused.text();
    expect(await (await fetch(url, signedIn)).text()).toBe('"file emitted"');
    for (const [path, body] of [
      ['NOTICE', 'file notice'],
      ['emitted', 'file emitted page'],
      ['emitted-docs/', 'file emitted docs'],
    ]) {
      const file = await fetch(`${app.servers.get('production')}/${path}`);
      expect(await file.text(), path).toBe(body);
    }
    await rm(join(app.root, 'pages/emitted'), { recursive: true });
    await writeFile(join(app.root, 'pages/emitted.json.tsx'), page('conflict'));
    await writeFile(
      join(app.root, 'vite.config.ts'),
      checked.app.files['vite.config.ts'].replace('emitted/data.json', 'emitted.json'),
    );
    await expect(
      execFileAsync('vp', ['build'], { cwd: app.root, stdio: 'pipe', timeout: 60_000 }),
    ).rejects.toThrow('dist/client/emitted.json, which a build plugin wrote');
  });

  describe('with trailingSlash', () => {
    const { servers } = serveApp(target, trailingSlash.app);
    checkCases(servers, trailingSlash.cases);
  });
});

describe.each(['cloudflare', 'node'] as const)(
  'a page in the folder of the build on %s',
  (target) => {
    const app = serveApp(target, {
      files: {
        'middleware/01.log.ts': 'export default (c, next) => next();\n',
        'pages/index.tsx': page('home'),
        'pages/assets/[id].tsx': page('asset'),
      },
      routing: {},
    });

    it('answers for its own URLs, not for a script', async () => {
      const base = app.servers.get('production')!;
      const scripts = await readdir(join(app.root, 'dist/client/assets'));
      expect(scripts.length).toBeGreaterThan(0);
      for (const script of scripts) {
        const response = await fetch(`${base}/assets/${script}`);
        expect(await response.text(), script).not.toContain('<!doctype');
        expect(response.headers.get('Cache-Control'), script).toBe(
          'public, max-age=31536000, immutable',
        );
      }
      expect(await (await fetch(`${base}/assets/v1.2`)).text()).toContain('page asset');
    });

    it.runIf(target === 'cloudflare')(
      'answers there on a platform too, without another build',
      async () => {
        const { manifest } = await deployToFakePlatform(app.root, {
          filesFirst: true,
          skipBuild: true,
        });
        const rules = manifest.assetConfig?.run_worker_first as Array<string>;
        expect(rules.some((rule) => rule === '/**' || rule === '/assets/*')).toBe(true);
      },
    );
  },
);

describe.each(['cloudflare', 'node'] as const)('a path without a file on %s', (target) => {
  describe('in a single-page app', () => {
    const app = serveApp(target, singlePage.app);
    checkCases(app.servers, singlePage.cases);

    // A Node.js build leaves the client of such an app to the app.
    it.runIf(target === 'cloudflare')('keeps the scripts of a Web Worker for a year', async () => {
      const base = app.servers.get('production')!;
      const scripts = await readdir(join(app.root, 'dist/client/assets'));
      expect(scripts.map((script) => script.split('-')[0]).sort()).toEqual(['count', 'index']);
      for (const script of scripts) {
        const response = await fetch(`${base}/assets/${script}`);
        await response.text();
        expect(response.headers.get('Cache-Control'), script).toBe(
          'public, max-age=31536000, immutable',
        );
      }
    });
  });

  describe('in a single-page app without routes', () => {
    const { servers } = serveApp(target, staticSinglePage.app);
    checkCases(servers, staticSinglePage.cases);
  });

  describe('in a single-page app with an API', () => {
    const { servers } = serveApp(target, apiSinglePage.app);
    checkCases(servers, apiSinglePage.cases);
  });

  describe('in an app with pages', () => {
    const { servers } = serveApp(target, withPages.app);
    checkCases(servers, withPages.cases);
  });

  describe('with a 404 page', () => {
    const { servers } = serveApp(target, notFoundPage.app);
    checkCases(servers, notFoundPage.cases);
  });
});

describe.each(['cloudflare', 'node'] as const)(
  'middleware that leaves out paths on %s',
  (target) => {
    const app = serveApp(target, excluded.app);
    checkCases(app.servers, excluded.cases);

    it('sends every script without a sign-in', async () => {
      const base = app.servers.get('production')!;
      for (const script of await readdir(join(app.root, 'dist/client/assets'))) {
        const response = await fetch(`${base}/assets/${script}`);
        await response.text();
        expect([response.status, response.headers.get('Cache-Control')], script).toEqual([
          200,
          'public, max-age=31536000, immutable',
        ]);
      }
    });
  },
);

describe.each(['cloudflare', 'node'] as const)('pages that the build renders on %s', (target) => {
  const app = serveApp(target, prerendered.app);
  checkCases(app.servers, prerendered.cases);

  it.runIf(target === 'cloudflare')(
    'can be deployed to a platform without another build',
    async () => {
      const { assetManifest, manifest } = await deployToFakePlatform(app.root, {
        filesFirst: true,
        skipBuild: true,
      });
      // The build wrote Cloudflare's own rules to `_headers`, beside the ones of the app.
      expect(manifest.headerRules).toEqual([
        { pattern: '/about', headers: [['X-Rule', 'authored']] },
        { pattern: '/notes.txt', headers: [['X-Rule', 'authored']] },
        { pattern: '/', headers: [['X-Rule', 'configured']] },
      ]);
      const scripts = Object.keys(assetManifest).filter((path) => path.startsWith('/assets/'));
      expect(scripts.length).toBeGreaterThan(0);
      expect(scripts.filter((path) => !assetManifest[path].fingerprinted)).toEqual([]);
      expect(assetManifest['/notes.txt'].fingerprinted).toBe(false);
    },
  );
});

describe.each(['cloudflare', 'node'] as const)('rewrites to files on %s', (target) => {
  const { servers } = serveApp(target, rewritten.app);
  checkCases(servers, rewritten.cases);
});

describe.each(['cloudflare', 'node'] as const)('header rules and c.rewrite() on %s', (target) => {
  const { servers } = serveApp(target, policies.app);
  checkCases(servers, policies.cases);
});

describe.each(['cloudflare', 'node'] as const)('fallbacks on %s', (target) => {
  describe.each(fallbacks)('in %s', (_name, table) => {
    const { servers } = serveApp(target, table.app);
    checkCases(servers, table.cases);
  });
});

// A Node.js build leaves the scripts of a single-page app to the app.
describe.each([
  ...stableNames.map(([kind, app]) => ['cloudflare', kind, app] as const),
  ...stableNames.slice(2).map(([kind, app]) => ['node', kind, app] as const),
])('stable URLs of fingerprinted files on %s in %s', (target, _kind, routed) => {
  const app = serveApp(target, routed);

  it('are checked on every visit, unless they have the fingerprint or a header rule', async () => {
    const origin = app.servers.get('production')!;
    const scripts = await readdir(join(app.root, 'dist/client/assets'));
    await checkStableNames(scripts, {
      origin,
      ask: async (path, init) => fetch(origin + path, init),
    });
  });
});

/** An app without a server, on the Worker that a direct deploy uploads. */
function serveStaticWorker(app: FileRoutingApp) {
  let fixture: IsolatedPlayground;
  let worker: Awaited<ReturnType<typeof startStaticWorker>>;

  beforeAll(async () => {
    fixture = await writeFileRoutingApp('cloudflare', app);
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
    worker = await startStaticWorker(fixture.root, app);
  }, 120_000);
  afterAll(async () => {
    await worker?.stop();
    await fixture?.cleanup();
  });
  return () => worker;
}

describe('the Worker of a direct static deploy', () => {
  describe.each([
    ['a single-page app', staticSinglePage],
    ['pages that the build renders', prerendered],
    ...fallbacks
      .filter(([, table]) => table.app.output === 'static')
      .map(([kind, table]) => [`fallbacks in ${kind}`, table] as const),
  ] as const)('%s', (_kind, table) => {
    const worker = serveStaticWorker(table.app);
    checkFileRouting(table.cases, worker, 'production');
  });

  it.each(stableNames.filter(([, app]) => app.output === 'static'))(
    'checks stable URLs of fingerprinted files on every visit in %s',
    async (_kind, app) => {
      const fixture = await writeFileRoutingApp('cloudflare', app);
      let worker: Awaited<ReturnType<typeof startStaticWorker>> | undefined;
      try {
        await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
        worker = await startStaticWorker(fixture.root, app);
        await checkStableNames(await readdir(join(fixture.root, 'dist/client/assets')), worker);
      } finally {
        await worker?.stop();
        await fixture.cleanup();
      }
    },
    120_000,
  );
});

describe.each(['cloudflare', 'node'] as const)('files that the app changes on %s', (target) => {
  const { servers } = serveApp(target, changed);

  it.each([
    ['whole', {}],
    ['a part', { Range: 'bytes=5-8' }],
  ])('keeps the headers of a file that middleware reads: %s', async (_name, headers) => {
    const [read, other] = await Promise.all(
      ['/read/a.txt', '/a.txt'].map(async (path) =>
        fetch(servers.get('production')! + path, { headers }),
      ),
    );
    expect([read.status, await read.text()]).toEqual([other.status, await other.text()]);
    expect(read.headers.get('X-Length')).toBe(read.headers.get('X-Again'));
    expect(read.headers.get('ETag')).not.toBeNull();
    // Cloudflare sends a part without it when no middleware runs.
    expect(read.headers.get('Cache-Control')).toBe(REVALIDATE);
    for (const name of ['Content-Range', 'Content-Type']) {
      expect(read.headers.get(name), name).toBe(other.headers.get(name));
    }
  });

  /** The body, and the headers that describe it. */
  const describeFile = async (path: string, method: string) => {
    const response = await fetch(servers.get('production')! + path, { method });
    const described = ['Content-Length', 'ETag', 'Cache-Control'].map((name) =>
      response.headers.get(name),
    );
    return { status: response.status, body: await response.text(), described };
  };

  it.each([
    ['a.txt', 'file in a new response'],
    ['empty.txt', ''],
  ])('keeps the headers of %s in a new response with its body', async (name, body) => {
    const get = await describeFile(`/copied/${name}`, 'GET');
    expect(get).toEqual({
      status: 200,
      body,
      described: [String(body.length), expect.any(String), REVALIDATE],
    });
    const head = await describeFile(`/copied/${name}`, 'HEAD');
    // workerd sends no length without a body.
    const length = target === 'node' ? get.described[0] : null;
    expect(head).toEqual({ ...get, body: '', described: [length, ...get.described.slice(1)] });
  });

  it.each(['a.txt', 'empty.txt'])(
    'drops the headers of %s when middleware sends an empty response instead',
    async (name) => {
      for (const method of ['GET', 'HEAD']) {
        const { status, body, described } = await describeFile(`/emptied/${name}`, method);
        const [length, ...others] = described;
        expect([status, body, ...others], method).toEqual([200, '', null, null]);
        expect(['0', null], method).toContain(length);
      }
    },
  );

  it.each(['production', 'dev'] as const)(
    'keeps the headers of a file for HEAD with compress() in %s',
    async (mode) => {
      const [get, head] = await Promise.all(
        ['GET', 'HEAD'].map(async (method) => {
          const response = await fetch(`${servers.get(mode)}/assets/zipped.js`, {
            method,
            headers: { 'Accept-Encoding': 'gzip' },
          });
          await response.text();
          return ['ETag', 'Cache-Control'].map((name) => response.headers.get(name));
        }),
      );
      expect(get).toEqual([expect.any(String), expect.any(String)]);
      expect(head).toEqual(get);
    },
  );

  it.each(['production', 'dev'] as const)('adds the cookie of a rule once in %s', async (mode) => {
    const read = await fetch(`${servers.get(mode)}/read/a.txt`);
    await read.text();
    expect(read.headers.getSetCookie().sort()).toEqual(['rule=1', 'visit=1']);
    const other = await fetch(`${servers.get(mode)}/a.txt`);
    await other.text();
    expect(other.headers.getSetCookie()).toEqual(['rule=1']);
  });

  // Cloudflare compresses files itself.
  it
    .runIf(target === 'node')
    .each(['/assets/demo.js', '/assets/copied.js', '/latest.js', '/any.js'])(
    'describes the compressed file of %s in HEAD as in GET',
    async (path) => {
      const [body, head] = await Promise.all(
        ['GET', 'HEAD'].map(async (method) => {
          const response = await fetch(servers.get('production')! + path, {
            method,
            headers: { 'Accept-Encoding': 'br' },
          });
          await response.text();
          return ['Content-Encoding', 'Content-Length', 'Vary', 'ETag'].map((name) =>
            response.headers.get(name),
          );
        }),
      );
      expect(body[0]).toBe('br');
      expect(head).toEqual(body);
    },
  );

  it.runIf(target === 'node').each(['br', 'identity'])(
    'names Accept-Encoding beside the Vary of a rule for %s',
    async (encoding) => {
      const url = `${servers.get('production')}/assets/varied.js`;
      const headers = { 'Accept-Encoding': encoding };
      const file = await fetch(url, { headers });
      await file.text();
      const etag = file.headers.get('ETag')!;
      const known = await fetch(url, { headers: { ...headers, 'If-None-Match': etag } });
      expect([file.status, known.status]).toEqual([200, 304]);
      for (const response of [file, known]) {
        expect(response.headers.get('Vary')?.split(', ').sort()).toEqual([
          'Accept-Encoding',
          'Origin',
        ]);
      }
    },
  );
});

describe('files at the URL of a WebSocket route on cloudflare', () => {
  const { servers } = serveApp('cloudflare', sockets.app);
  checkCases(servers, sockets.cases);

  it.each(['production', 'dev'] as const)('opens a WebSocket there in %s', async (mode) => {
    const socket = new WebSocket(`${servers.get(mode)!.replace('http', 'ws')}/rooms/notes.txt`);
    await once(socket, 'open');
    socket.close();
  });
});

describe('alwaysUseHttps on cloudflare', () => {
  const app = serveApp('cloudflare', {
    files: {
      'pages/index.tsx': page('home'),
      'public/notes.txt': 'file notes',
      'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
export default defineConfig({ preview: { allowedHosts: ['app.test'] }, plugins: [voidPlugin(), voidReact()] });
`,
    },
    routing: { alwaysUseHttps: true },
  });

  it('redirects pages, files and missing paths, but not the files of the build', async () => {
    const { port } = new URL(app.servers.get('production')!);
    const ask = async (path: string) => {
      const request = get({ host: '127.0.0.1', port, path, headers: { Host: 'app.test' } });
      const [response] = (await once(request, 'response')) as [IncomingMessage];
      response.resume();
      return [response.statusCode, response.headers.location];
    };
    for (const path of ['/', '/notes.txt', '/missing?a=1']) {
      expect(await ask(path), path).toEqual([308, `https://app.test${path}`]);
    }
    for (const script of await readdir(join(app.root, 'dist/client/assets'))) {
      expect(await ask(`/assets/${script}`), script).toEqual([200, undefined]);
    }
  });
});

describe.each(['cloudflare', 'node'] as const)(
  'more than Cloudflare has rules for, on %s',
  (target) => {
    describe('files behind a check', () => {
      const { servers } = serveApp(target, manyChecked.app);
      checkCases(servers, manyChecked.cases);
    });

    describe('header rules', () => {
      const { servers } = serveApp(target, manyRules.app);
      checkCases(servers, manyRules.cases);
    });
  },
);

it.each(['cloudflare', 'node'] as const)(
  'stops a build for %s with a header rule that no URL matches',
  async (target) => {
    const fixture = await writeFileRoutingApp(target, {
      files: {
        'pages/index.tsx': page('home'),
        'public/_headers': '/time/12:30\n  X-Rule: time\n',
      },
      routing: {},
    });
    try {
      const build = await spawnAsync('vp', ['build'], {
        cwd: fixture.root,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(build.status).not.toBe(0);
      expect(build.stdout + build.stderr).toContain(
        '_headers line 1: "/time/12:30" is not a valid pattern.',
      );
    } finally {
      await fixture.cleanup();
    }
  },
);

describe("the warnings about Cloudflare's limit of 100 rules", () => {
  /** Builds an app, and returns what it printed and which paths invoke the Worker first. */
  async function buildApp(app: FileRoutingApp) {
    const fixture = await writeFileRoutingApp('cloudflare', app);
    try {
      const build = await spawnAsync('vp', ['build'], {
        cwd: fixture.root,
        encoding: 'utf8',
        timeout: 60_000,
      });
      const output = build.stdout + build.stderr;
      expect(build.status, output).toBe(0);
      const config = await readFile(join(fixture.root, 'dist/ssr/wrangler.json'), 'utf8');
      const { assets } = JSON.parse(config) as { assets: { run_worker_first: Array<string> } };
      return { output, rules: assets.run_worker_first };
    } finally {
      await fixture.cleanup();
    }
  }
  const files = (folder: string) =>
    Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [`public/${folder}${i}.txt`, String(i)]),
    );
  const guard = (paths: Array<string>) =>
    `export const paths = ${JSON.stringify(paths)};\nexport default async (_c, next) => next();\n`;
  const home = { 'pages/index.tsx': page('home') };

  it('gives patterns for paths that bring the app below the limit', async () => {
    const paths = Array.from({ length: 60 }, (_, i) => `/docs/${i}`);
    const { output, rules } = await buildApp({
      files: {
        ...home,
        ...files(''),
        'middleware/01.guard.ts': guard(['/**', '!/assets/**']),
        'middleware/02.docs.ts': guard(paths),
      },
      routing: { redirects: Object.fromEntries(paths.map((path) => [`/old${path}`, path])) },
    });
    expect(output).toContain('at most 100 paths');
    expect(rules).toEqual(['/**']);

    // The patterns and the folder come from the warning.
    const redirect = /`([^`]+)` in redirects/.exec(output)![1];
    const middleware = /`([^`]+)` in the `paths`/.exec(output)![1];
    const folder = /`public\/([^`]+)`/.exec(output.slice(output.indexOf('such as')))![1];
    const fixed = await buildApp({
      files: {
        ...home,
        ...files(folder),
        'middleware/01.guard.ts': guard(['/**', '!/assets/**']),
        'middleware/02.docs.ts': guard([middleware]),
      },
      routing: { redirects: { [`/old${redirect}`]: '/docs/:splat' } },
    });
    expect(fixed.output).not.toContain('at most 100');
    expect(fixed.rules).not.toContain('/**');
  }, 180_000);

  it('gives a pattern for headers, and a folder for the scripts, that need fewer rules', async () => {
    const headers = (count: number, pattern = (i: number) => `/docs/${i}.txt`) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [pattern(i), [`X-File: ${i}`]]));
    const app = { files: { ...home, ...files('docs/') } };
    const { output, rules } = await buildApp({ ...app, routing: { headers: headers(110) } });
    expect(output).toContain('at most 100 header rules');
    expect(rules).toEqual(['/**']);
    const pattern = /one rule, such as `([^`]+)`/.exec(output)![1];
    const fixed = await buildApp({ ...app, routing: { headers: headers(1, () => pattern) } });
    expect(fixed.output).not.toContain('at most 100');
    expect(fixed.rules).not.toContain('/**');

    // Scripts between other files need a rule each, without any rule of the app.
    const modules = Object.fromEntries(
      Array.from({ length: 110 }, (_, i) => [`src/part-${i}.ts`, `export default 'part ${i}';`]),
    );
    const withFolder = async (assetsDir: string) =>
      buildApp({
        files: {
          ...modules,
          ...files(''),
          'pages/index.tsx': `globalThis.__parts = import.meta.glob('../src/part-*.ts');\n${page('home')}`,
          'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
export default defineConfig({ build: { assetsDir: '${assetsDir}' }, plugins: [voidPlugin(), voidReact()] });
`,
        },
        routing: {},
      });
    expect((await withFolder('')).output).toContain('build.assetsDir');
    expect((await withFolder('static')).output).not.toContain('at most 100');
  }, 240_000);
});

it('prepares an artifact of `vp build` that runs middleware for scripts of an earlier deploy', async () => {
  const guard = 'middleware/01.guard.ts';
  const fixture = await writeFileRoutingApp('cloudflare', {
    ...excluded.app,
    files: {
      ...excluded.app.files,
      [guard]: excluded.app.files[guard].replace(
        /export const paths = .*;/,
        "export const paths = ['/**', '!/login'];",
      ),
    },
  });
  try {
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
    const { artifact } = await prepareDeployArtifact(fixture.root, { filesFirst: true });
    expect(artifact.manifest.assetConfig?.run_worker_first).toContain('/assets/*');
  } finally {
    await fixture.cleanup();
  }
}, 120_000);

describe('prerendered pages whose parameters contain characters that Windows rejects', () => {
  const slugs = ['plain', 'a b?c#d', 'a*b', '%3F', '100%'];
  const app = serveApp('node', {
    files: {
      'pages/index.tsx': page('home'),
      'pages/p/[slug].tsx':
        'export default function Page({ slug }) { return <h1>{"slug:" + slug}</h1>; }\n',
      'pages/p/[slug].server.ts': `export const getPrerenderPaths = () => ${JSON.stringify(slugs.map((slug) => ({ slug })))};
export const loader = (c) => ({ slug: c.req.param('slug') });
`,
    },
    routing: {},
    output: 'static',
  });

  it('writes valid file names and returns the HTML and page data of each', async () => {
    const names = await readdir(join(app.root, 'dist/client/p'));
    expect(names).toHaveLength(slugs.length);
    expect(names.filter((name) => /["*:<>?\\|]/.test(name))).toEqual([]);
    const base = app.servers.get('production')!;
    for (const slug of slugs) {
      const path = `/p/${encodeURIComponent(slug)}`;
      const html = await fetch(base + path);
      expect([html.status, await html.text()], slug).toEqual([
        200,
        expect.stringContaining(`slug:${slug}</h1>`),
      ]);
      const data = await fetch(`${base}/_void/pages${path}.json`);
      expect([data.status, await data.text()], slug).toEqual([
        200,
        expect.stringContaining(JSON.stringify(slug)),
      ]);
    }
  });
});

describe.each(['cloudflare', 'node'] as const)("Vite's base on %s", (target) => {
  const { servers } = serveApp(target, {
    files: {
      'pages/index.tsx': page('home'),
      'pages/_not-found.tsx': page('missing'),
      'public/notes.txt': 'file notes',
      'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
export default defineConfig({ base: '/app/', plugins: [voidPlugin(), voidReact()] });
`,
    },
    routing: {},
  });

  it('serves public files below it in dev, where pages link to them', async () => {
    const base = servers.get('dev')!;
    const file = await fetch(`${base}/app/notes.txt`);
    expect([file.status, await file.text()]).toEqual([200, 'file notes']);
    const missing = await fetch(`${base}/app/gone.txt`);
    expect(missing.status).toBe(404);
  });

  it('keeps the not-found page of an app with pages, which are not below it', async () => {
    const missing = await fetch(`${servers.get('dev')!}/gone`);
    expect([missing.status, await missing.text()]).toEqual([
      404,
      expect.stringContaining('page missing'),
    ]);
  });
});

describe.each(['cloudflare', 'node'] as const)("Vite's base without pages on %s", (target) => {
  describe.each([
    ['index.html', shellBelowBase],
    ['404.html', notFoundPageBelowBase],
  ])('with %s', (_name, table) => {
    checkCases(serveApp(target, table.app, ['dev']).servers, table.cases, ['dev']);
  });
});

describe.each(['cloudflare', 'node'] as const)('the folder of the build on %s', (target) => {
  describe.each(buildFolders)('%s', (_name, table) => {
    const app = serveApp(target, table.app, ['production']);

    it('runs the check of a route in the folder, and gives missing files no page', async () => {
      const origin = app.servers.get('production')!;
      const files = await readdir(join(app.root, 'dist/client'), { recursive: true });
      await checkBuildFolder(table, files.map(toSlash), {
        origin,
        ask: async (path, init) => fetch(origin + path, init),
      });
    });
  });
});

describe.each(['cloudflare', 'node'] as const)('scripts in another folder on %s', (target) => {
  describe.each([
    ['the root', `build: { assetsDir: '' }`],
    [
      'a folder that Rollup names',
      `build: { rollupOptions: { output: { entryFileNames: 'js/[name]-[hash].js', chunkFileNames: 'js/[name]-[hash].js' } } }`,
    ],
  ])('in %s', (_name, build) => {
    const app = serveApp(target, {
      files: {
        'pages/index.tsx': page('home'),
        'pages/[...slug].tsx': page('any'),
        'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
export default defineConfig({ environments: { client: { ${build} } }, plugins: [voidPlugin(), voidReact()] });
`,
      },
      routing: {},
    });

    it('sends each script, and leaves other URLs to the page', async () => {
      const base = app.servers.get('production')!;
      const files = await readdir(join(app.root, 'dist/client'), { recursive: true });
      const scripts = files.map(toSlash).filter((file) => file.endsWith('.js'));
      expect(scripts.length).toBeGreaterThan(0);
      for (const script of scripts) {
        const response = await fetch(`${base}/${script}`);
        expect(await response.text(), script).not.toContain('<!doctype');
        expect(response.headers.get('Cache-Control'), script).toContain('immutable');
      }
      expect(await (await fetch(`${base}/assets/v1.2`)).text()).toContain('page any');
    });
  });
});
