import { createHash } from 'node:crypto';
import { chmod, copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import spawn from 'cross-spawn';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { toSlash } from 'pathslash';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { resolveDistDir, resolveWorkerDirName } from '../../src/cli/build-output-dir.ts';
import type { ProjectRole } from '../../src/cli/client.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { prepareDeployArtifact } from '../../src/deploy.ts';
import type { DetectedFramework } from '../../src/plugin-inference.ts';
import { collectFiles } from '../../src/shared/collect-files.ts';
import { workerOriginalSourcesPath } from '../../src/shared/original-sources.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

const noopSpinner = {
  start: vi.fn(),
  stop: vi.fn(),
  message: vi.fn(),
  clear: vi.fn(),
};
vi.mock('@voidzero-dev/vite-plus-prompts', async () => {
  const actual = await vi.importActual<typeof import('@voidzero-dev/vite-plus-prompts')>(
    '@voidzero-dev/vite-plus-prompts',
  );
  return {
    ...actual,
    intro: vi.fn(),
    outro: vi.fn(),
    note: vi.fn(),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      step: vi.fn(),
      success: vi.fn(),
      message: vi.fn(),
    },
    spinner: () => noopSpinner,
  };
});
vi.mock('../../src/cli/output.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../../src/cli/output.ts')>('../../src/cli/output.ts');
  return { ...actual, createSpinner: () => noopSpinner };
});

// Prerender discovery starts workerd and feeds only `manifest.prerender`; stub it to stay offline.
const { mockCollectPrerenderPaths } = vi.hoisted(() => ({
  mockCollectPrerenderPaths: vi.fn(async () => [] as Array<string>),
}));
vi.mock('../../src/prerender.ts', async () => {
  const actual =
    await vi.importActual<typeof import('../../src/prerender.ts')>('../../src/prerender.ts');
  return {
    ...actual,
    collectPrerenderPaths: mockCollectPrerenderPaths,
  };
});

// Lets one pre-built fixture take both the Void pages and the framework deploy paths.
const { mockDetectFramework } = vi.hoisted(() => ({
  mockDetectFramework: vi.fn<(root: string) => DetectedFramework | undefined>(),
}));
vi.mock('../../src/plugin-inference.ts', async () => {
  const actual = await vi.importActual<typeof import('../../src/plugin-inference.ts')>(
    '../../src/plugin-inference.ts',
  );
  return { ...actual, detectFramework: mockDetectFramework };
});

const { runDeploy } = await import('../../src/cli/deploy.ts');

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SOURCE_PLAYGROUND = 'playground/named-layouts';
const R2_WORKER_UPLOAD_PREFIX = 'https://r2.fixture.test/worker/';
const R2_ASSET_UPLOAD_PREFIX = 'https://r2.fixture.test/asset/';
const CLIENT_MANIFEST = '/.vite/manifest.json';
let playground: IsolatedPlayground;
let fixture = '';
let projectJson = '';

const fetchMock = vi.fn();
let originalFetch: typeof globalThis.fetch | undefined;
let savedToken: string | undefined;
let savedProject: string | undefined;

type Captured = {
  /** Bodies PUT to R2, keyed by upload URL. */
  workerPuts: Map<string, Buffer>;
  /** The client manifest that was uploaded, with `uploadsClientManifest`. */
  clientManifest?: string;
  finalizeBody: {
    workerInput?: Record<string, unknown>;
    manifest?: {
      pages?: unknown;
      alwaysUseHttps?: boolean;
      bindings?: Record<string, unknown>;
      vars?: Record<string, string>;
      assetConfig?: { run_worker_first?: Array<string> };
    };
  } | null;
};

// Every static asset is reported as present, so only Worker modules are uploaded. The platform
// keeps original sources unless `originalSources` is false (a platform from before them).
/**
 * A framework-mode deploy wraps the shared built Worker in place, as it always wraps a framework
 * Worker. Puts the Void build back once the test finishes, for the tests that deploy it as a Void
 * app.
 */
async function restoreBuiltWorkerAfterTest(): Promise<void> {
  const dist = resolveDistDir(fixture);
  const workerDir = join(dist, resolveWorkerDirName(dist));
  const backup = `${workerDir}.backup`;
  await cp(workerDir, backup, { recursive: true });
  onTestFinished(async () => {
    await rm(workerDir, { recursive: true, force: true });
    await cp(backup, workerDir, { recursive: true });
    await rm(backup, { recursive: true, force: true });
  });
}

function installPlatformMocks(
  role: ProjectRole = 'owner',
  {
    originalSources = true,
    uploadsClientManifest = false,
  }: { originalSources?: boolean; uploadsClientManifest?: boolean } = {},
): Captured {
  const captured: Captured = { workerPuts: new Map(), finalizeBody: null };

  fetchMock.mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url;
    const reqInit = init ?? {};
    const method = (reqInit.method ?? 'GET').toUpperCase();

    if (url.endsWith('/projects/resolve?slug=named-layouts-test') && method === 'GET') {
      return json({ project: null });
    }
    if (
      (url.endsWith('/projects/proj_named_layouts_test') && method === 'GET') ||
      (url.endsWith('/projects') && method === 'POST')
    ) {
      return json({
        id: 'proj_named_layouts_test',
        user_id: 'user_owner',
        slug: 'named-layouts-test',
        type: 'worker',
        created_at: '2026-09-01T00:00:00.000Z',
        custom_domain: null,
        role,
        owner: { id: 'user_owner', login: 'owner' },
      });
    }

    if (url.endsWith('/capabilities') && method === 'GET') {
      return json({ ...(originalSources && { originalSources: true }) });
    }

    if (url.endsWith('/deploy/preflight') && method === 'POST') {
      const body = JSON.parse(reqInit.body as string) as {
        assetManifest?: Record<string, unknown>;
      };
      const total = Object.keys(body.assetManifest ?? {}).length;
      const needed =
        uploadsClientManifest && body.assetManifest?.[CLIENT_MANIFEST] ? [CLIENT_MANIFEST] : [];
      return json({ needed, total, skipped: total - needed.length });
    }

    if (url.endsWith('/deploy/upload-urls') && method === 'POST') {
      const { assets } = JSON.parse(reqInit.body as string) as {
        assets: Array<{ blake3: string }>;
      };
      return json({
        urls: Object.fromEntries(
          assets.map(({ blake3 }) => [
            blake3,
            { url: `${R2_ASSET_UPLOAD_PREFIX}${blake3}`, headers: {} },
          ]),
        ),
      });
    }

    if (url.startsWith(R2_ASSET_UPLOAD_PREFIX) && method === 'PUT') {
      captured.clientManifest = Buffer.from(reqInit.body as Uint8Array).toString();
      return new Response(null, { status: 200 });
    }

    if (url.endsWith('/projects/proj_named_layouts_test/prerender-token') && method === 'POST') {
      return json({ token: 'scoped-prerender-token' });
    }

    if (url.endsWith('/deploy/worker-upload-urls') && method === 'POST') {
      const { modules, store, originalSources } = JSON.parse(reqInit.body as string) as {
        modules: Array<{ sha256: string }>;
        store?: boolean;
        originalSources?: { sha256: string };
      };
      if (store) {
        // An empty store: one PUT per distinct hash.
        const hashes = [...modules, ...(originalSources ? [originalSources] : [])].map(
          (module) => module.sha256,
        );
        return json({
          id: 'wup_test',
          uploads: Object.fromEntries(
            hashes.map((sha256) => [
              sha256,
              { url: `${R2_WORKER_UPLOAD_PREFIX}${sha256}`, headers: {} },
            ]),
          ),
        });
      }
      return json({
        id: 'wup_test',
        urls: modules.map((_, index) => ({
          url: `${R2_WORKER_UPLOAD_PREFIX}${index}`,
          headers: {},
        })),
      });
    }

    if (url.startsWith(R2_WORKER_UPLOAD_PREFIX) && method === 'PUT') {
      captured.workerPuts.set(url, Buffer.from(reqInit.body as Uint8Array));
      return new Response(null, { status: 200 });
    }

    if (url.endsWith('/deploy') && method === 'POST') {
      captured.finalizeBody = JSON.parse(reqInit.body as string);
      return ndjson([
        { event: 'start', deploymentId: 'dep_test' },
        {
          event: 'done',
          deployment: 'dep_test',
          url: 'https://named-layouts.test.void.app',
          urls: ['https://named-layouts.test.void.app'],
          assets: 0,
          workers: 1,
        },
      ]);
    }

    throw new Error(`unexpected fetch in test: ${method} ${url}`);
  });

  return captured;
}

/** The URLs the deploy fetched that end with `path`. */
function requestsTo(path: string): Array<string> {
  return fetchMock.mock.calls
    .map(([input]) => (typeof input === 'string' ? input : (input as Request).url))
    .filter((url) => url.endsWith(path));
}

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function ndjson(events: Array<unknown>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) {
        controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson', 'x-void-deployment-id': 'dep_test' },
  });
}

describe('managed deployment manifests (built Worker)', () => {
  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, SOURCE_PLAYGROUND);
    fixture = playground.root;
    projectJson = join(fixture, '.void', 'project.json');

    const result = spawn.sync('vp', ['build'], {
      cwd: fixture,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, VOID_TOKEN: 'test-token-do-not-use' },
    });
    expect(result.status, `${result.stdout ?? ''}${result.stderr ?? ''}`).toBe(0);

    await mkdir(join(fixture, '.void'), { recursive: true });
    await writeFile(
      projectJson,
      JSON.stringify({
        projectId: 'proj_named_layouts_test',
        slug: 'named-layouts-test',
        platformUrl: 'https://platform.example.test',
      }),
    );
  }, 180_000);

  afterAll(async () => {
    await playground?.cleanup();
  });

  /** A Worker-first app with a script and public files, linked to the fake platform. */
  async function createFilesApp(
    name: string,
    files: Record<string, string | null>,
  ): Promise<string> {
    const root = join(fixture, name);
    onTestFinished(async () => await rm(root, { recursive: true, force: true }));
    const all = {
      'package.json': JSON.stringify({ name, type: 'module', devDependencies: { vite: '*' } }),
      'vite.config.ts':
        "import { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin()] };",
      'index.html': '<!doctype html><script type="module" src="/src/main.js"></script>',
      'src/main.js': 'console.log("main");',
      'routes/hello.ts': 'export const GET = c => c.text("hello");',
      'public/robots.txt': 'User-agent: *',
      '.void/project.json': await readFile(projectJson, 'utf8'),
      ...files,
    };
    for (const [path, content] of Object.entries(all)) {
      if (content !== null) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), content);
      }
    }
    return root;
  }

  /** Whether a client manifest lists the app's script, so that another deployment can find it. */
  const listsScript = (manifest: string | undefined) =>
    /"immutableFiles": \[\s*"assets\/index-/.test(manifest ?? '');

  /** The bytes of every file in the build output, by path. */
  async function readBuild(root: string): Promise<Record<string, string>> {
    const dist = join(root, 'dist');
    return Object.fromEntries(
      await Promise.all(
        collectFiles(dist).map(async (path) => [path, await readFile(path, 'base64')] as const),
      ),
    );
  }

  /** Deploys, and returns the client manifest that the platform got. */
  async function deployClientManifest(root: string, skipBuild = false): Promise<string> {
    const captured = installPlatformMocks('owner', { uploadsClientManifest: true });
    await runDeploy(root, { platform: 'void', skipBuild });
    return captured.clientManifest!;
  }

  /** Prepares an artifact, and returns its client manifest after checking its entry. */
  async function prepareClientManifest(root: string): Promise<string> {
    const { artifact, assets } = await prepareDeployArtifact(root);
    const bytes = Buffer.from(assets[CLIENT_MANIFEST], 'base64');
    expect(artifact.assetManifest[CLIENT_MANIFEST]).toMatchObject({
      md5: createHash('md5').update(bytes).digest('hex'),
      size: bytes.length,
    });
    return bytes.toString();
  }

  const appConfig = (headers: string, inference = '') => `export default {
  inference: { ${inference}build: 'vp build' },
  routing: { headers: { ${headers} } },
};`;
  const NO_STORE = "'/assets/*.js': ['Cache-Control: no-store']";
  /** Without a route, the build has no Worker and deploys as static files. */
  const NO_WORKER = { 'routes/hello.ts': null };

  it.each([
    {
      rules: 'the example in the docs',
      headers: `'/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
      '/*': ['X-Frame-Options: DENY', 'X-Content-Type-Options: nosniff'],
      '/*.html': ['Cache-Control: no-cache'],`,
      immutable: true,
    },
    {
      rules: 'another rule before the default',
      headers: `'/*': ['Cache-Control: no-cache'],
      '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],`,
      immutable: false,
    },
  ])('lists a file as immutable only if no rule differs, with $rules', async (rules) => {
    const root = await createFilesApp('ruled-app', { 'void.config.ts': appConfig(rules.headers) });
    expect(listsScript(await deployClientManifest(root))).toBe(rules.immutable);
  });

  it.each([
    { app: 'a Worker app', inference: '', files: {} },
    { app: 'a detected SPA', inference: '', files: NO_WORKER },
    { app: 'a static site', inference: "appType: 'static', ", files: NO_WORKER },
  ])('checks $app against rules that a build command replaced', async ({ inference, files }) => {
    const root = await createFilesApp('replaced-rules-app', {
      ...files,
      'public/_headers': '/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n',
      'void.config.ts': `export default {
  inference: { ${inference}build: 'vp build && node replace-headers.mjs' },
};`,
      'replace-headers.mjs':
        "import { writeFileSync } from 'node:fs';\nwriteFileSync('dist/client/_headers', '/assets/*.js\\n  Cache-Control: no-store\\n');",
    });
    expect(listsScript(await deployClientManifest(root))).toBe(false);
    // The build output stays what the build wrote.
    const build = await readBuild(root);
    const built = await readFile(join(root, 'dist/client', CLIENT_MANIFEST), 'utf8');
    expect(listsScript(built)).toBe(true);
    expect(listsScript(await deployClientManifest(root, true))).toBe(false);
    expect(listsScript(await prepareClientManifest(root))).toBe(false);
    expect(await readBuild(root)).toEqual(build);
  });

  it.each([
    { app: 'a Worker app', files: {} },
    { app: 'an SPA', files: NO_WORKER },
  ])('deploys one build of $app with different rules', async ({ files }) => {
    const root = await createFilesApp('one-build-app', {
      ...files,
      'void.config.ts': appConfig(''),
    });
    const first = await deployClientManifest(root);
    expect(listsScript(first)).toBe(true);
    const build = await readBuild(root);
    for (const send of [
      async () => await deployClientManifest(root, true),
      async () => await prepareClientManifest(root),
    ]) {
      await writeFile(join(root, 'void.config.ts'), appConfig(NO_STORE));
      expect(listsScript(await send())).toBe(false);
      await writeFile(join(root, 'void.config.ts'), appConfig(''));
      expect(await send()).toBe(first);
    }
    expect(await readBuild(root)).toEqual(build);
  });

  it('deploys a read-only build, and one whose client manifest is broken', async () => {
    const root = await createFilesApp('odd-build-app', { 'void.config.ts': appConfig('') });
    await deployClientManifest(root);
    await writeFile(join(root, 'void.config.ts'), appConfig(NO_STORE));
    const path = join(root, 'dist/client', CLIENT_MANIFEST);
    await chmod(path, 0o444);
    await chmod(dirname(path), 0o555);
    try {
      expect(listsScript(await deployClientManifest(root, true))).toBe(false);
      expect(listsScript(await prepareClientManifest(root))).toBe(false);
    } finally {
      await chmod(dirname(path), 0o755);
      await chmod(path, 0o644);
    }
    for (const broken of ['{ nope', '', 'null', '[]', '{"a":{"immutableFiles":"assets/a.js"}}']) {
      await writeFile(path, broken);
      expect(await prepareClientManifest(root)).toBe(broken);
    }
  });

  it('marks a missing asset of an SPA with server routes, and changes nothing else', async () => {
    const root = await createFilesApp('spa-miss-app', {
      'vite.config.ts':
        "import { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin()] };",
      'void.config.ts': "export default { inference: { build: 'vp build' } };",
      'routes/api/gone.ts': 'export const GET = c => c.notFound();',
      'routes/item/[id].ts': 'export const GET = c => c.text("no item", 404);',
      'middleware/01.private.ts':
        "export const paths = ['/assets/**'];\nexport default async (c, next) => c.req.path.includes('private') ? c.notFound() : next();",
    });
    const captured = installPlatformMocks();
    await runDeploy(root, { platform: 'void' });
    const ssr = join(root, 'dist/ssr');
    const { manifest } = captured.finalizeBody!;
    const modules = ['index.js'];
    for (const path of collectFiles(ssr)) {
      const file = toSlash(relative(ssr, path));
      if (file.endsWith('.js') && file !== 'index.js') {
        modules.push(file);
      }
    }
    const runtime = new Miniflare(
      convertV4MiniflareOptions({
        modulesRoot: ssr,
        modules: await Promise.all(
          modules.map(async (file) => ({
            type: 'ESModule' as const,
            path: join(ssr, file),
            contents: await readFile(join(ssr, file), 'utf8'),
          })),
        ),
        compatibilityDate: '2026-02-24',
        compatibilityFlags: ['nodejs_als'],
        // A Worker behind a platform's router tells it about a miss.
        bindings: { __VOID_ACCESS_IDENTITY: '2' },
        assets: {
          directory: join(root, 'dist/client'),
          binding: 'ASSETS',
          run_worker_first: manifest?.assetConfig?.run_worker_first,
          routerConfig: { has_user_worker: true },
          assetConfig: { not_found_handling: 'none' },
        },
      }),
    );
    try {
      const ask = async (path: string, accept: string) => {
        const response = await runtime.dispatchFetch(`https://app.test${path}`, {
          headers: { accept },
        });
        return {
          status: response.status,
          missing: response.headers.get('X-Void-Asset-Miss'),
          shell: (await response.text()).includes('<script type="module"'),
        };
      };
      const script = await ask('/assets/earlier-abcdefgh.js', '*/*');
      expect(script).toEqual({ status: 404, missing: '1', shell: false });
      for (const path of ['/assets/customer.js', '/deep/link', '/api/gone', '/item/1.js']) {
        expect(await ask(path, 'text/html'), path).toMatchObject({ status: 200, shell: true });
      }
      for (const path of ['/api/gone', '/item/1.js', '/assets/private-abcdefgh.js']) {
        expect(await ask(path, '*/*'), path).toEqual({ status: 404, missing: null, shell: false });
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('deploys native Workflows, rejects framework Workers and allows explicit static output', async () => {
    const workflows = join(fixture, 'workflows');
    await mkdir(workflows);
    onTestFinished(async () => await rm(workflows, { recursive: true, force: true }));
    await writeFile(
      join(workflows, 'job.ts'),
      "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({ async run() {} });",
    );
    const captured = installPlatformMocks();
    await runDeploy(fixture, { platform: 'void' });
    expect(captured.finalizeBody?.manifest).toMatchObject({
      version: 7,
      workflows: [{ bindingName: 'WORKFLOW_JOB', className: 'JobWorkflow' }],
    });
    mockDetectFramework.mockReturnValue({ name: 'sveltekit', class: 'b' });
    await expect(runDeploy(fixture, { platform: 'void', skipBuild: true })).rejects.toThrow(
      'not framework adapter mode',
    );
    await runDeploy(fixture, { platform: 'void', dir: 'dist/client' });
    expect(captured.finalizeBody?.manifest).toMatchObject({ type: 'static', bindings: {} });
  });

  beforeEach(() => {
    mockDetectFramework.mockReset().mockReturnValue(undefined);

    originalFetch = globalThis.fetch;
    globalThis.fetch = withPlatformDiscovery(fetchMock);
    fetchMock.mockReset();
    mockCollectPrerenderPaths.mockClear();

    savedToken = process.env.VOID_TOKEN;
    savedProject = process.env.VOID_PROJECT;
    // Explicit token bypasses getToken() + the GitHub-Actions OIDC branch.
    process.env.VOID_TOKEN = 'test-token-do-not-use';
    vi.stubEnv('VOID_API_URL', 'https://platform.example.test');
    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', join(fixture, 'registry'));
    savePlatformConnection({
      accountId: null,
      apiUrl: 'https://platform.example.test',
      applicationDomain: 'apps.example.test',
      displayName: 'Test platform',
      installationId: null,
      kind: 'connected',
      proxyUrl: 'https://proxy.example.test',
    });
    // Select the saved project; runDeploy verifies its current role through the API.
    delete process.env.VOID_PROJECT;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalFetch) {
      globalThis.fetch = originalFetch;
    }
    if (savedToken === undefined) {
      delete process.env.VOID_TOKEN;
    } else {
      process.env.VOID_TOKEN = savedToken;
    }
    if (savedProject === undefined) {
      delete process.env.VOID_PROJECT;
    } else {
      process.env.VOID_PROJECT = savedProject;
    }
  });

  it('forwards the page scan into the finalize manifest.pages (incl. the ISR page)', async () => {
    const captured = installPlatformMocks();

    await runDeploy(fixture, { skipBuild: true });

    // The deploy's capability checks share one request.
    expect(requestsTo('/capabilities')).toHaveLength(1);
    expect(mockCollectPrerenderPaths).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj_named_layouts_test',
        voidToken: 'scoped-prerender-token',
      }),
    );

    expect(captured.finalizeBody?.manifest).toMatchObject({ workerReadiness: true });
    // Discovery doesn't advertise the module store here, as when it fails, but the platform said
    // it keeps original sources, which only the store takes. Per-module URLs would drop them.
    const dist = resolveDistDir(fixture);
    const originalSources = await readFile(
      workerOriginalSourcesPath(join(dist, resolveWorkerDirName(dist))),
    );
    const sha256 = createHash('sha256').update(originalSources).digest('hex');
    expect(captured.finalizeBody?.workerInput).toMatchObject({
      store: true,
      originalSources: { size: originalSources.length, sha256 },
    });
    expect(captured.workerPuts.get(`${R2_WORKER_UPLOAD_PREFIX}${sha256}`)).toEqual(originalSources);
    const pages = captured.finalizeBody!.manifest?.pages as
      | Array<{ pattern: string; revalidate?: number }>
      | undefined;

    expect(pages).toContainEqual({ pattern: '/isr', revalidate: 60 });

    // The fixture's object `routing.revalidate` ships as `pathRevalidate`; pages without their own
    // export carry no `revalidate`, so dispatch resolves it per request path.
    const manifest = captured.finalizeBody!.manifest as unknown as {
      pathRevalidate?: Record<string, number>;
    };
    expect(manifest.pathRevalidate).toEqual({ '/docs': 120, '/docs/ref': 0 });
    expect(pages).toContainEqual({ pattern: '/docs' });
    expect(pages).toContainEqual({ pattern: '/docs/ref' });
    const docsEntry = pages!.find((p) => p.pattern === '/docs');
    const docsRefEntry = pages!.find((p) => p.pattern === '/docs/ref');
    expect(docsEntry).not.toHaveProperty('revalidate');
    expect(docsRefEntry).not.toHaveProperty('revalidate');
  });

  it('declares readiness for a built Worker when Vite manifest generation is disabled', async () => {
    const root = join(fixture, 'readiness-app');
    await mkdir(root);
    onTestFinished(async () => await rm(root, { recursive: true, force: true }));
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'readiness', type: 'module' }),
    );
    await writeFile(join(root, 'index.html'), '<!doctype html><title>Health</title>');
    await writeFile(
      join(root, 'vite.config.ts'),
      `import { voidPlugin } from 'void';
export default { plugins: [voidPlugin()], build: { manifest: false } };`,
    );
    await mkdir(join(root, 'routes'));
    await writeFile(join(root, 'routes', 'hello.ts'), 'export const GET = c => c.text("hello");');
    const build = spawn.sync('vp', ['build'], { cwd: root, encoding: 'utf8' });
    expect(build.status, build.stderr + build.stdout).toBe(0);
    const dist = resolveDistDir(root);
    expect(await pathExists(join(dist, resolveWorkerDirName(dist), '.vite', 'manifest.json'))).toBe(
      false,
    );
    const { artifact } = await prepareDeployArtifact(root);
    expect(artifact.manifest.workerReadiness).toBe(true);
    expect(
      Object.keys(artifact.workerFiles ?? {}).filter((name) => name.startsWith('.vite/')),
    ).toEqual([]);
  });

  it('keeps readiness on prepared Void builds and drops it when the built entry is replaced', async () => {
    const prepared = await prepareDeployArtifact(fixture);
    expect(prepared.artifact.manifest.workerReadiness).toBe(true);
    expect(Object.keys(prepared.artifact.workerFiles ?? {})).not.toContain('.vite/manifest.json');

    const dist = resolveDistDir(fixture);
    const entry = join(
      dist,
      resolveWorkerDirName(dist),
      prepared.artifact.manifest.workerMain ?? 'index.js',
    );
    const original = await readFile(entry);
    onTestFinished(async () => await writeFile(entry, original));
    await writeFile(entry, 'export default { fetch() { return new Response("other"); } }');
    expect(
      (await prepareDeployArtifact(fixture)).artifact.manifest.workerReadiness,
    ).toBeUndefined();

    const captured = installPlatformMocks();
    await runDeploy(fixture, { skipBuild: true });
    expect(captured.finalizeBody?.manifest).not.toHaveProperty('workerReadiness');
  });

  it('suppresses manifest.pages in framework mode (Class-A framework forced via detectFramework)', async () => {
    // The vinext-pages preset uses the same dist layout as this Void build.
    mockDetectFramework.mockReturnValue({ name: 'vinext-pages', class: 'a' });
    await restoreBuiltWorkerAfterTest();
    const captured = installPlatformMocks();

    await runDeploy(fixture, { skipBuild: true });

    expect(captured.finalizeBody).not.toBeNull();
    expect(captured.finalizeBody!.manifest).toBeDefined();
    expect(captured.finalizeBody!.manifest?.pages).toBeUndefined();
    // Every framework Worker is wrapped, so the wrapper takes credentials and answers readiness.
    expect(captured.finalizeBody!.manifest).toMatchObject({ workerReadiness: true });
  });

  it('sends custom inference.bindings names in the manifest bindings', async () => {
    const configPath = join(fixture, 'void.config.ts');
    const original = await readFile(configPath, 'utf8');
    await writeFile(
      configPath,
      original.replace(
        'export default defineConfig({',
        "export default defineConfig({\n  inference: { bindings: { kv: 'MY_KV', storage: 'MY_BUCKET' } },",
      ),
    );
    try {
      const captured = installPlatformMocks();

      await runDeploy(fixture, { skipBuild: true });

      expect(captured.finalizeBody?.manifest?.bindings).toMatchObject({
        kv: ['MY_KV'],
        r2: ['MY_BUCKET'],
      });
    } finally {
      await writeFile(configPath, original);
    }
  });

  it.each([
    ['Void', undefined],
    ['Class A', { name: 'vinext-pages', class: 'a' }],
    ['Class C', { name: 'astro', class: 'c' }],
  ] as const)(
    'includes configured worker.vars and HTTPS policy in the %s deployment request',
    async (_, detected) => {
      mockDetectFramework.mockReturnValue(detected);
      if (detected) {
        await restoreBuiltWorkerAfterTest();
      }
      const configPath = join(fixture, 'void.config.ts');
      const original = await readFile(configPath, 'utf8');
      const dotenvPath = join(fixture, '.env');
      const originalDotenv = (await pathExists(dotenvPath))
        ? await readFile(dotenvPath)
        : undefined;
      const alwaysUseHttps = detected?.class !== 'a';
      const vars = { API_URL: 'https://api.example.test', EMPTY_SETTING: '' };
      await writeFile(
        configPath,
        original
          .replace('worker: {', `worker: { vars: ${JSON.stringify(vars)},`)
          .replace('routing: {', `routing: { alwaysUseHttps: ${alwaysUseHttps},`),
      );
      await writeFile(dotenvPath, 'API_URL=https://local.example.test\nADMIN_TOKEN=local-secret\n');
      if (detected?.name === 'astro') {
        // Reuse the built Worker at the Class C preset's output paths.
        await cp(join(fixture, 'dist/ssr'), join(fixture, 'dist/server'), { recursive: true });
        await copyFile(
          join(fixture, 'dist/server/index.js'),
          join(fixture, 'dist/server/entry.mjs'),
        );
      }
      try {
        const captured = installPlatformMocks();
        await runDeploy(fixture, { skipBuild: true });
        expect(captured.finalizeBody?.manifest?.vars).toEqual(vars);
        expect(captured.finalizeBody?.manifest?.alwaysUseHttps).toBe(alwaysUseHttps);
      } finally {
        await writeFile(configPath, original);
        if (originalDotenv === undefined) {
          await rm(dotenvPath, { force: true });
        } else {
          await writeFile(dotenvPath, originalDotenv);
        }
      }
    },
  );

  it('uses the alternate project for Worker packaging and prerendering while retaining the saved link', async () => {
    const original = await readFile(projectJson, 'utf8');
    const saved = JSON.stringify({
      projectId: 'project-on-original-platform',
      slug: 'named-layouts-test',
      platformUrl: 'https://original.example.test',
      platform: 'void',
    });
    await writeFile(projectJson, saved);
    try {
      const captured = installPlatformMocks();
      await runDeploy(fixture, { projectSlug: 'named-layouts-test', skipBuild: true });
      expect(await readFile(projectJson, 'utf8')).toBe(saved);
      expect(mockCollectPrerenderPaths).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'proj_named_layouts_test',
          voidToken: 'scoped-prerender-token',
        }),
      );
      expect(captured.finalizeBody?.manifest?.pages).toBeDefined();
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(
        urls.every(
          (url) =>
            url.startsWith('https://platform.example.test/') ||
            url.startsWith(R2_WORKER_UPLOAD_PREFIX),
        ),
      ).toBe(true);
      expect(urls.some((url) => url.includes('project-on-original-platform'))).toBe(false);
      expect(urls).toContain(
        'https://platform.example.test/projects/proj_named_layouts_test/deploy',
      );
    } finally {
      await writeFile(projectJson, original);
    }
  });

  it('asks for a platform upgrade before uploading when the platform cannot keep original sources', async () => {
    const captured = installPlatformMocks('owner', { originalSources: false });

    await expect(runDeploy(fixture, { skipBuild: true })).rejects.toThrow(
      "This Void platform cannot keep the deployment's original sources, which Worker source maps no longer carry. Ask its administrator to upgrade with `void platform upgrade`.",
    );

    expect(requestsTo('/deploy/worker-upload-urls')).toEqual([]);
    expect(captured.finalizeBody).toBeNull();
  });

  it('deploys a build with no original sources to a platform that cannot keep them', async () => {
    const root = join(fixture, 'no-sources-app');
    await mkdir(join(root, 'routes'), { recursive: true });
    onTestFinished(async () => await rm(root, { recursive: true, force: true }));
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'no-sources', type: 'module' }),
    );
    await writeFile(
      join(root, 'vite.config.ts'),
      `import { voidPlugin } from 'void';
export default { plugins: [voidPlugin()], build: { sourcemap: false } };`,
    );
    await writeFile(join(root, 'routes', 'hello.ts'), 'export const GET = c => c.text("hello");');
    await mkdir(join(root, '.void'));
    await writeFile(join(root, '.void', 'project.json'), await readFile(projectJson));
    const build = spawn.sync('vp', ['build'], { cwd: root, encoding: 'utf8' });
    expect(build.status, build.stderr + build.stdout).toBe(0);
    const dist = resolveDistDir(root);
    expect(
      await pathExists(workerOriginalSourcesPath(join(dist, resolveWorkerDirName(dist)))),
    ).toBe(false);
    const captured = installPlatformMocks('owner', { originalSources: false });

    await runDeploy(root, { skipBuild: true });

    expect(captured.finalizeBody?.workerInput).not.toHaveProperty('originalSources');
    expect(captured.finalizeBody?.workerInput).not.toHaveProperty('store');
  });

  it('rejects a saved reader project before building or uploading', async () => {
    const captured = installPlatformMocks('reader');

    // Do not skip the build: access must be checked before framework detection
    // can select a build path, regardless of the fixture's existing artifacts.
    await expect(runDeploy(fixture)).rejects.toThrow(
      'You have reader access to "named-layouts-test" and cannot deploy.',
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toMatch(/\/projects\/proj_named_layouts_test$/);
    expect(mockDetectFramework).not.toHaveBeenCalled();
    expect(mockCollectPrerenderPaths).not.toHaveBeenCalled();
    expect(captured.finalizeBody).toBeNull();
  });
});
