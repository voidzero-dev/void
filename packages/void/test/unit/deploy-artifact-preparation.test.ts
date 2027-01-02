import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployArtifactDigest, validateManifestShape } from '@void/deploy-core';
import { beforeEach, afterEach, it, expect, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { prepareDeployArtifact } from '../../src/deploy.ts';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-prepared-artifact-'));
  await mkdir(join(root, 'dist/server'), { recursive: true });
  await mkdir(join(root, 'dist/client'), { recursive: true });
  await writeFile(
    join(root, 'dist/server/index.js'),
    "export default { fetch() { return new Response('hello') } }",
  );
  await writeFile(
    join(root, 'dist/server/wrangler.json'),
    JSON.stringify({
      main: 'index.js',
      compatibility_date: '2026-10-08',
      compatibility_flags: ['nodejs_compat'],
    }),
  );
  await writeFile(join(root, 'dist/client/index.html'), '<h1>Hello</h1>');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Packaging must not contact a provider');
    }),
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it('starts the app for every file unless the platform sends files itself', async () => {
  const rules = ['/__void', '/account/*'];
  const assets = { not_found_handling: 'none', run_worker_first: rules };
  await mkdir(join(root, 'pages'), { recursive: true });
  await writeFile(join(root, 'pages/index.tsx'), 'export default () => null;');
  await writeFile(
    join(root, 'dist/server/wrangler.json'),
    JSON.stringify({ main: 'index.js', compatibility_date: '2026-10-08', assets }),
  );
  const appFirst = async (options?: { filesFirst: boolean }) =>
    (await prepareDeployArtifact(root, options)).artifact.manifest.assetConfig?.run_worker_first;
  expect(await appFirst()).toEqual(['/**']);
  expect(await appFirst({ filesFirst: true })).toEqual(rules);
});
it('carries the middleware that the build recorded, and not the files that are there now', async () => {
  await mkdir(join(root, 'pages'), { recursive: true });
  await mkdir(join(root, 'middleware'), { recursive: true });
  await writeFile(join(root, 'pages/index.tsx'), 'export default () => null;');
  await writeFile(join(root, 'pages/index.server.ts'), 'export const revalidate = 60;');
  await writeFile(join(root, 'middleware/01.now.ts'), "export const paths = ['/now'];");
  const listed = async () => (await prepareDeployArtifact(root)).artifact.manifest.pageMiddleware;
  expect(await listed()).toBeUndefined();
  await writeFile(
    join(root, 'dist/server.middleware.json'),
    JSON.stringify({ files: [{ file: 'middleware/01.then.ts' }], guarded: ['/', '/own/:id'] }),
  );
  expect(await listed()).toEqual([['/**'], ['/', '/own/:id', '/own/:id/']]);
});
it('packages real Worker and asset bytes without credentials or provider calls', async () => {
  const result = await prepareDeployArtifact(root);
  expect(Buffer.from(result.artifact.workerFiles!['index.js'], 'base64').toString()).toContain(
    "new Response('hello')",
  );
  expect(Buffer.from(result.assets['/index.html'], 'base64').toString()).toBe('<h1>Hello</h1>');
  expect(result.artifact.manifest.assetManifestVersion).toBe(2);
  expect(result.artifact.manifest.bindings).toEqual({});
  expect(result.artifact.manifest).not.toHaveProperty('vars');
  expect(result.artifact.assetManifest['/index.html']).toMatchObject({
    blake3: expect.stringMatching(/^[a-f0-9]{32}$/),
    md5: expect.stringMatching(/^[a-f0-9]{32}$/),
    size: 14,
  });
  expect(fetch).not.toHaveBeenCalled();
  const digest = await deployArtifactDigest(result.artifact);
  expect(
    await deployArtifactDigest({
      ...result.artifact,
      workerFiles: { 'index.js': btoa('other executable') },
    }),
  ).not.toBe(digest);
  expect(
    await deployArtifactDigest({
      ...result.artifact,
      manifest: { ...result.artifact.manifest, bindings: { kv: ['KV'] } },
    }),
  ).not.toBe(digest);
});
it('refuses to package the project root as a static site', async () => {
  await rm(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'index.html'), '<h1>Home</h1>');
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.git/config'), '[remote "origin"]');

  await expect(prepareDeployArtifact(root)).rejects.toThrow(/is the project root/);
});
it.each([
  [{}, 'BROWSER'],
  [{ cloudflare: { browser: { binding: 'SCREENSHOT' } } }, 'SCREENSHOT'],
  [{ inference: { bindings: { browser: false } } }, undefined],
] as const)(
  'packages the image route with its resolved browser binding (%j)',
  async (config, name) => {
    await mkdir(join(root, 'routes'));
    await writeFile(
      join(root, 'routes/card.ts'),
      "export { renderOgImage as GET } from 'void/image';",
    );
    await writeFile(join(root, 'void.config.ts'), `export default ${JSON.stringify(config)};`);
    const { artifact } = await prepareDeployArtifact(root);
    expect(artifact.manifest.version).toBe(name ? 6 : 3);
    expect(artifact.manifest.bindings.browser).toBe(name);
  },
);

it('includes configured Worker vars without copying dotenv or generated vars', async () => {
  await writeFile(
    join(root, 'void.config.ts'),
    "export default { worker: { vars: { API_URL: 'https://api.example.test', EMPTY_SETTING: '' } } };",
  );
  await writeFile(
    join(root, '.env'),
    'API_URL=https://local.example.test\nLOCAL_ONLY=local-value\n',
  );
  await writeFile(
    join(root, 'dist/server/wrangler.json'),
    JSON.stringify({
      main: 'index.js',
      compatibility_date: '2026-10-08',
      compatibility_flags: ['nodejs_compat'],
      vars: { API_URL: 'https://built.example.test', BUILD_ONLY: 'generated-value' },
    }),
  );

  const result = await prepareDeployArtifact(root);

  expect(result.artifact.manifest.vars).toEqual({
    API_URL: 'https://api.example.test',
    EMPTY_SETTING: '',
  });
  expect(fetch).not.toHaveBeenCalled();
});
it('omits empty configured Worker vars', async () => {
  await writeFile(join(root, 'void.config.ts'), 'export default { worker: { vars: {} } };');

  const result = await prepareDeployArtifact(root);

  expect(result.artifact.manifest).not.toHaveProperty('vars');
  expect(fetch).not.toHaveBeenCalled();
});
it.each([undefined, false, true])(
  'packages the configured D1 replication opt-in %s',
  async (readReplication) => {
    await writeFile(
      join(root, 'void.config.ts'),
      `export default { database: { readReplication: ${readReplication}, casing: 'snake_case' }, inference: { bindings: { db: true } } };`,
    );
    const { artifact } = await prepareDeployArtifact(root);
    expect(artifact.manifest.bindings.d1).toEqual(['DB']);
    expect(artifact.manifest.database).toEqual(
      readReplication !== undefined ? { readReplication } : undefined,
    );
    expect(fetch).not.toHaveBeenCalled();
  },
);
it('refuses cloudflare settings a managed deployment cannot honor', async () => {
  await writeFile(
    join(root, 'void.config.ts'),
    `export default ${JSON.stringify({
      cloudflare: {
        name: 'my-app',
        mtls_certificates: [{ binding: 'PARTNER', certificate_id: 'cert-1' }],
        r2_buckets: [{ binding: 'UPLOADS', bucket_name: 'uploads' }],
      },
    })};`,
  );
  await expect(prepareDeployArtifact(root)).rejects.toThrow(
    "Void platforms don't support cloudflare.mtls_certificates in void.config.ts.",
  );
});
it('refuses only bindings missing from the packaged Worker', async () => {
  await writeFile(
    join(root, 'void.config.ts'),
    `export default {
    database: 'pg',
    inference: { bindings: { db: true, kv: false, storage: 'FILES', ai: true } },
    cloudflare: {
      kv_namespaces: [{ binding: 'KV', id: 'local' }],
      r2_buckets: [{ binding: 'FILES', bucket_name: 'files' }],
      hyperdrive: [{ binding: 'HYPERDRIVE', id: 'main' }, { binding: 'REPORTING', id: 'reports' }],
    },
  };`,
  );
  await expect(prepareDeployArtifact(root)).rejects.toThrow(
    "Void platforms don't support cloudflare.kv_namespaces binding KV, cloudflare.hyperdrive binding REPORTING in void.config.ts.",
  );

  await writeFile(
    join(root, 'void.config.ts'),
    `export default {
    database: 'pg',
    inference: { bindings: { db: true, kv: false, storage: 'FILES', ai: true } },
    cloudflare: {
      r2_buckets: [{ binding: 'FILES', bucket_name: 'files' }],
      hyperdrive: [{ binding: 'HYPERDRIVE', id: 'main' }],
    },
  };`,
  );
  const { artifact, warnings } = await prepareDeployArtifact(root);
  expect(warnings).toEqual([]);
  expect(artifact.manifest.bindings).toEqual({
    hyperdrive: ['HYPERDRIVE'],
    r2: ['FILES'],
    ai: true,
  });
});

it('refuses explicit static output bindings without scanning unused Durable Objects', async () => {
  await writeFile(
    join(root, 'void.config.ts'),
    `export default {
    inference: { appType: 'static', outputDir: 'dist/client' },
    cloudflare: { durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'Counter' }] } },
  };`,
  );
  await mkdir(join(root, 'durable-objects'));
  await Promise.all(
    ['counter-store.ts', 'counterStore.ts'].map(async (name) => {
      await writeFile(join(root, 'durable-objects', name), 'export default class Store {}');
    }),
  );
  await expect(prepareDeployArtifact(root)).rejects.toThrow(
    "Void platforms don't support cloudflare.durable_objects binding COUNTER in void.config.ts.",
  );
});

it('reports no warnings when a managed deployment honors every setting', async () => {
  await writeFile(
    join(root, 'void.config.ts'),
    "export default { cloudflare: { name: 'my-app', compatibility_date: '2026-10-08' } };",
  );
  expect((await prepareDeployArtifact(root)).warnings).toEqual([]);
});
it('fails when Worker build output is missing', async () => {
  await rm(join(root, 'dist/server'), { recursive: true });
  await expect(prepareDeployArtifact(root)).rejects.toThrow('Worker output not found');
});
it('packages native Durable Objects for managed deployment without namespace authority', async () => {
  await writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
  await mkdir(join(root, 'durable-objects'));
  await writeFile(
    join(root, 'durable-objects/workspace.ts'),
    "import {defineDurableObject} from 'void/durable'; export default defineDurableObject({name:'workspace',class: class Workspace {}});",
  );
  const result = await prepareDeployArtifact(root);
  expect(result.artifact.manifest.version).toBe(4);
  expect(result.artifact.manifest.durableObjects).toEqual({
    bindings: [
      { bindingName: 'WORKSPACE', className: 'WorkspaceDurableObject', storage: 'sqlite' },
    ],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('packages a detected Vite SPA as assets without a Worker or provider calls', async () => {
  await rm(join(root, 'dist/server'), { recursive: true });
  await rm(join(root, 'dist/client'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
  await writeFile(join(root, 'dist/index.html'), '<div id="root"></div>');
  const result = await prepareDeployArtifact(root);
  expect(result.artifact.manifest).toMatchObject({ type: 'spa', bindings: {} });
  expect(result.artifact.manifest.assetConfig).toMatchObject({
    not_found_handling: 'single-page-application',
  });
  expect(result.artifact.workerFiles).toBeUndefined();
  expect(Buffer.from(result.assets['/index.html'], 'base64').toString()).toBe(
    '<div id="root"></div>',
  );
  expect(result.warnings).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([true, false, undefined])(
  'honors static output directories and HTTPS policy %s without packaging stale Worker output',
  async (alwaysUseHttps) => {
    await writeFile(
      join(root, 'void.config.ts'),
      `export default { inference: { appType: 'static', outputDir: 'site' }, routing: { alwaysUseHttps: ${alwaysUseHttps}, notFound: '404-page' }, worker: { vars: { API_URL: 'https://api.example.test' } } };`,
    );
    await mkdir(join(root, 'site'));
    await writeFile(join(root, 'site/index.html'), '<h1>Static</h1>');
    await writeFile(join(root, 'site/_headers'), '/*\n  X-Content-Type-Options: nosniff\n');
    await writeFile(join(root, 'site/_redirects'), '/old /new 301\n');
    const result = await prepareDeployArtifact(root);
    expect(result.artifact.manifest).toMatchObject({
      type: 'static',
      assetConfig: { not_found_handling: '404-page' },
      headerRules: [{ pattern: '/*', headers: [['X-Content-Type-Options', 'nosniff']] }],
      redirectRules: [{ source: '/old', destination: '/new', status: 301 }],
    });
    expect(result.artifact.workerFiles).toBeUndefined();
    expect(result.artifact.manifest.alwaysUseHttps).toBe(alwaysUseHttps);
    expect(Object.hasOwn(result.artifact.manifest, 'alwaysUseHttps')).toBe(
      alwaysUseHttps !== undefined,
    );
    expect(result.artifact.manifest).not.toHaveProperty('vars');
    expect(Object.keys(result.assets)).toEqual(['/index.html']);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('allows an explicit asset-only deploy from a project with Workflows', async () => {
  await mkdir(join(root, 'workflows'));
  const file = join(root, 'workflows/job.ts');
  const definition =
    "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({ async run() {} });";
  await writeFile(file, definition);
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { nuxt: '*' } }));
  await expect(prepareDeployArtifact(root)).rejects.toThrow('not framework adapter mode');
  await rm(join(root, 'package.json'));
  const managed = await prepareDeployArtifact(root);
  expect(managed.artifact.manifest).toMatchObject({
    version: 7,
    workflows: [{ bindingName: 'WORKFLOW_JOB', className: 'JobWorkflow' }],
  });
  // Packaging explicit static output must not even parse the Worker sources.
  await writeFile(file, definition + '\nconst broken = );');
  await writeFile(
    join(root, 'void.config.ts'),
    "export default { inference: { appType: 'static', outputDir: 'dist/client' } };",
  );
  const result = await prepareDeployArtifact(root);
  expect(Object.keys(result.assets)).toEqual(['/index.html']);
  expect(result.artifact.workerFiles).toBeUndefined();
});

it('keeps SPA plus API apps on the Worker deployment path', async () => {
  await writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/api.ts'), 'export const GET = () => ({ ok: true });');
  const result = await prepareDeployArtifact(root);
  expect(result.artifact.manifest.type).toBe('void');
  expect(result.artifact.workerFiles).toHaveProperty('index.js');
  expect(fetch).not.toHaveBeenCalled();
});

it('does not silently drop an SSG backend without an explicit app type', async () => {
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { vitepress: '*' } }));
  await mkdir(join(root, 'routes'));
  await expect(prepareDeployArtifact(root)).rejects.toThrow('also has backend code');
});

it('rejects missing or empty static build output', async () => {
  await writeFile(
    join(root, 'void.config.ts'),
    `export default { inference: { appType: 'spa', outputDir: 'missing' } };`,
  );
  await expect(prepareDeployArtifact(root)).rejects.toThrow('Static build output is missing');
  await mkdir(join(root, 'missing'));
  await expect(prepareDeployArtifact(root)).rejects.toThrow('Static build output is empty');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([true, false, undefined])(
  'preserves HTTPS policy %s in a prepared Worker artifact',
  async (alwaysUseHttps) => {
    await writeFile(
      join(root, 'void.config.ts'),
      `export default { routing: { alwaysUseHttps: ${alwaysUseHttps} } };`,
    );
    const result = await prepareDeployArtifact(root);
    expect(result.artifact.manifest.alwaysUseHttps).toBe(alwaysUseHttps);
    expect(Object.hasOwn(result.artifact.manifest, 'alwaysUseHttps')).toBe(
      alwaysUseHttps !== undefined,
    );
  },
);

it.each(['static', 'spa', 'void'])(
  'preserves project subdomains in a prepared %s artifact',
  async (appType) => {
    const inference = appType === 'void' ? undefined : { appType, outputDir: 'dist/client' };
    await writeConfig({ inference, routing: { subdomains: true } });
    const { artifact } = await prepareDeployArtifact(root);
    expect(artifact.manifest.type).toBe(appType);
    expect(artifact.manifest.subdomains).toBe(true);
    expect(validateManifestShape(artifact.manifest)).toBeNull();

    await writeConfig({ inference, routing: { subdomains: false } });
    expect((await prepareDeployArtifact(root)).artifact.manifest).not.toHaveProperty('subdomains');
  },
);

async function writeConfig(config: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, 'void.config.ts'), `export default ${JSON.stringify(config)};`);
}

it('passes cloudflare Worker settings to a Void platform', async () => {
  await writeConfig({
    worker: { vars: { REGION: 'eu' } },
    cloudflare: {
      // Dev binding sync writes __VOID_AI_BINDING for a named AI binding. It never reaches the Worker.
      vars: {
        PUBLIC_API_BASE: 'https://api.example.com',
        REGION: 'eu',
        __VOID_AI_BINDING: 'MODELS',
      },
      limits: { cpu_ms: 50, subrequests: 20 },
      placement: { mode: 'smart' },
      version_metadata: { binding: 'VERSION' },
      ai: { binding: 'MODELS', remote: true },
    },
  });
  const { artifact, warnings } = await prepareDeployArtifact(root);
  const { manifest } = artifact;
  expect(warnings).toEqual([
    'Skipping cloudflare.vars.__VOID_AI_BINDING, which Void writes for local development.',
  ]);
  expect(manifest.version).toBe(10);
  expect(manifest.vars).toEqual({ PUBLIC_API_BASE: 'https://api.example.com', REGION: 'eu' });
  expect(manifest.limits).toEqual({ cpuMs: 50, subRequests: 20 });
  expect(manifest.placement).toEqual({ mode: 'smart' });
  expect(manifest.bindings).toEqual({
    versionMetadata: 'VERSION',
    workersAi: 'MODELS',
  });
});

// A variable named like an Object.prototype property has no worker.vars counterpart to differ from.
it('passes a variable named like an inherited property', async () => {
  await writeConfig({ cloudflare: { vars: { constructor: 'set' } } });
  const { manifest } = (await prepareDeployArtifact(root)).artifact;
  expect(manifest.vars).toEqual({ constructor: 'set' });
});

it('keeps the manifest version for an app without Worker settings', async () => {
  await writeConfig({ cloudflare: { assets: { binding: 'ASSETS' } } });
  const { manifest } = (await prepareDeployArtifact(root)).artifact;
  expect(manifest.version).toBe(3);
  expect(manifest).not.toHaveProperty('placement');
  expect(manifest.bindings).toEqual({});
});

it.each([
  [
    { worker: { vars: { REGION: 'eu' } }, cloudflare: { vars: { REGION: 'us' } } },
    'cloudflare.vars.REGION and worker.vars.REGION differ',
  ],
  [{ cloudflare: { vars: { FLAGS: { beta: true } } } }, 'cloudflare.vars.FLAGS must be a string'],
  [
    { worker: { limits: { cpu_ms: 50 } }, cloudflare: { limits: { cpu_ms: 30 } } },
    'cloudflare.limits.cpu_ms and worker.limits.cpu_ms differ',
  ],
  [{ cloudflare: { limits: { subrequests: 0 } } }, 'subrequests in void.config.ts must be'],
  // The same range `worker.limits.cpu_ms` accepts, so neither key can carry a limit the other can't.
  [
    { cloudflare: { limits: { cpu_ms: 300_001 } } },
    'cloudflare.limits.cpu_ms in void.config.ts must be an integer between 1 and 300000',
  ],
])('refuses %j', async (config, message) => {
  await writeConfig(config);
  await expect(prepareDeployArtifact(root)).rejects.toThrow(message);
});

it('declares apps, callers, and the routes in router order with the callers each grants', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await writeFile(
    join(root, 'void.config.ts'),
    `export default {
      apps: { inbox: { project: 'inbox-prod' }, archive: { project: undefined } },
      callers: { dashboard: 'dashboard-prod', feeds: 'feed-importer', staging: undefined },
    };`,
  );
  const route = (allowApps: string) =>
    `export const allowApps = ${allowApps};\nexport const GET = () => new Response('ok');\nexport const POST = GET;`;
  await mkdir(join(root, 'routes/api/notifications'), { recursive: true });
  await writeFile(join(root, 'routes/api/notifications/[id].ts'), route("['dashboard', 'feeds']"));
  // 'retired' was removed from callers; this file still lists it.
  await writeFile(join(root, 'routes/api/presence.ts'), route("['dashboard', 'retired']"));
  await writeFile(join(root, 'routes/api/[...rest].ts'), route("['staging']"));
  await writeFile(
    join(root, 'routes/api/private.ts'),
    "export const GET = () => new Response('private');",
  );

  const { manifest } = (await prepareDeployArtifact(root)).artifact;

  expect(manifest.version).toBe(16);
  expect(manifest.apps).toEqual({ inbox: { project: 'inbox-prod' } });
  expect(manifest.callers).toEqual({
    dashboard: { project: 'dashboard-prod' },
    feeds: { project: 'feed-importer' },
  });
  // The catch-all grants only an unset caller, so it can only refuse and is left off.
  expect(manifest.appCallRoutes).toEqual([
    { pattern: '/api/presence', methods: ['GET', 'POST'], apps: ['dashboard'] },
    { pattern: '/api/private', methods: ['GET'], apps: [] },
    {
      pattern: '/api/notifications/:id',
      methods: ['GET', 'POST'],
      apps: ['dashboard', 'feeds'],
    },
  ]);
  expect(validateManifestShape(manifest)).toBeNull();
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(
      "routes: allowApps in 'api/presence.ts' lists 'retired', which callers in void.config.ts gives no project",
    ),
  );
  // An unset project grants nothing, as if the caller were removed.
  expect(log).toHaveBeenCalledWith(expect.stringContaining("api/[...rest].ts' lists 'staging'"));
});

it('declares neither apps nor callers for an app without them', async () => {
  await mkdir(join(root, 'routes'));
  await writeFile(
    join(root, 'routes/ping.ts'),
    "export const allowApps = ['dashboard-unlisted'];\nexport const GET = () => new Response('ok');",
  );
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const { manifest } = (await prepareDeployArtifact(root)).artifact;
  expect(manifest.version).toBe(3);
  expect(manifest).not.toHaveProperty('apps');
  expect(manifest).not.toHaveProperty('callers');
});
it.each([{ apps: { inbox: { project: 'inbox-prod' } } }, { callers: { inbox: 'inbox-prod' } }])(
  'refuses a framework app with %j',
  async (config) => {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'site', dependencies: { astro: '1.0.0' } }),
    );
    await writeFile(join(root, 'void.json'), JSON.stringify(config));
    await expect(prepareDeployArtifact(root)).rejects.toThrow(
      'apps and callers are currently supported in Void apps only',
    );
  },
);

const LIVE_ROUTE =
  "import { defineLiveStream } from 'void/live'; export const feed = defineLiveStream({ id: 'feed' }); export const GET = () => feed;";
const SANDBOX_ROUTE =
  "import { getSandbox } from 'void/sandbox'; export const GET = (c) => getSandbox(c.env);";
const PLATFORM_IMAGE = `registry.cloudflare.com/account/code-sandbox@sha256:${'a'.repeat(64)}`;

it('packages void/live with the Durable Object names the build gave the Worker', async () => {
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/feed.ts'), LIVE_ROUTE);
  const { manifest } = (await prepareDeployArtifact(root)).artifact;
  expect(manifest.live).toEqual({
    bindingName: 'VOID_LIVE',
    className: 'VoidLiveStreamDurableObject',
    storage: 'sqlite',
    classes: ['VoidLiveStreamDurableObject'],
    migrations: [{ tag: 'live-v1', newSqliteClasses: ['VoidLiveStreamDurableObject'] }],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps a pinned void/live class and steers fresh names clear of app resources', async () => {
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/feed.ts'), LIVE_ROUTE);
  // The build reserves Durable Object names before Wrangler sync writes them.
  await mkdir(join(root, 'durable-objects'));
  await writeFile(
    join(root, 'durable-objects/void-live-stream.ts'),
    "import {defineDurableObject} from 'void/durable'; export default defineDurableObject({name:'void-live-stream',class: class Stream {}});",
  );
  const fresh = (await prepareDeployArtifact(root)).artifact.manifest;
  expect(fresh.durableObjects?.bindings).toContainEqual(
    expect.objectContaining({ className: 'VoidLiveStreamDurableObject' }),
  );
  expect(fresh.live?.className).toMatch(/^VoidLiveStreamDurableObject_[0-9a-f]{8}$/);

  await writeFile(
    join(root, 'wrangler.jsonc'),
    JSON.stringify({
      durable_objects: {
        bindings: [
          { name: 'VOID_LIVE_a1b2c3d4', class_name: 'VoidLiveStreamDurableObject_a1b2c3d4' },
        ],
      },
    }),
  );
  const pinned = (await prepareDeployArtifact(root)).artifact.manifest;
  expect(pinned.live).toMatchObject({
    bindingName: 'VOID_LIVE_a1b2c3d4',
    className: 'VoidLiveStreamDurableObject_a1b2c3d4',
  });
});

it('packages a Sandbox that references a pushed platform image', async () => {
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/run.ts'), SANDBOX_ROUTE);
  await writeConfig({ sandbox: { image: './Dockerfile', platformImage: PLATFORM_IMAGE } });
  const { manifest } = (await prepareDeployArtifact(root)).artifact;
  expect(manifest.sandbox).toEqual({
    controllerProtocol: 2,
    bindingName: 'SANDBOX',
    className: 'SandboxV1',
    containerName: 'void-sandbox-v1',
    image: PLATFORM_IMAGE,
  });
  expect(manifest.compatibilityFlags).toContain('nodejs_compat');
  expect(fetch).not.toHaveBeenCalled();
});

it('refuses a Sandbox whose image only exists as a local Dockerfile', async () => {
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/run.ts'), SANDBOX_ROUTE);
  await writeConfig({ sandbox: { image: './Dockerfile' } });
  await expect(prepareDeployArtifact(root)).rejects.toThrow(
    '`sandbox.image` points at a local Dockerfile. Add `sandbox.platformImage`',
  );
});

// The manifest versions these platform releases accept, as they shipped. 1.10.0 was the first with
// version 5, 1.13.0 with 6 and 7, and 1.21.0 with 17 to 19. An older one ignores the setting.
it.each([
  ['routing: { subdomains: true }', { refused: 16, accepted: 19 }],
  [
    "routing: { subdomains: true }, inference: { appType: 'static', outputDir: 'dist/client' }",
    { refused: 16, accepted: 19 },
  ],
  [
    'database: { readReplication: false }, inference: { bindings: { db: true } }',
    { refused: 5, accepted: 7 },
  ],
  // Platforms that don't know the setting turn replication on for every database.
  ['database: { readReplication: true }, inference: { bindings: { db: true } }', { accepted: 3 }],
  ['routing: { alwaysUseHttps: true }', { refused: 4, accepted: 5 }],
  // They never redirect to HTTPS either.
  ['routing: { alwaysUseHttps: false }', { accepted: 3 }],
  ['', { accepted: 3 }],
] as const)(
  'asks for a manifest version that platforms without the setting refuse: %s',
  async (config, platform: { refused?: number; accepted: number }) => {
    await writeFile(join(root, 'void.config.ts'), `export default { ${config} };`);
    const { manifest } = (await prepareDeployArtifact(root)).artifact;
    expect(validateManifestShape(manifest)).toBeNull();
    expect(manifest.version).toBeLessThanOrEqual(platform.accepted);
    expect(manifest.version).toBeGreaterThan(platform.refused ?? 0);
  },
);

it('asks for a manifest version that platforms without queue concurrency limits refuse', async () => {
  await mkdir(join(root, 'queues'));
  const queue = (config: string) =>
    `import { defineQueue } from 'void/queues';\n${config}\nexport default defineQueue(async () => {});`;
  await writeFile(join(root, 'queues/mail.ts'), queue('export const maxRetries = 2;'));
  expect((await prepareDeployArtifact(root)).artifact.manifest).toMatchObject({
    version: 3,
    queues: [{ name: 'mail', maxRetries: 2 }],
  });
  await writeFile(join(root, 'queues/mail.ts'), queue('export const maxConcurrency = 1;'));
  expect((await prepareDeployArtifact(root)).artifact.manifest).toMatchObject({
    version: 5,
    queues: [{ name: 'mail', maxConcurrency: 1 }],
  });
});
