import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployArtifactDigest } from '@void/deploy-core';
import type { DeployArtifact } from '@void/deploy-core';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { beforeEach, afterEach, it, expect, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { prepareDeployArtifact } from '../../src/deploy.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'void-prepared-artifact-'));
  mkdirSync(join(root, 'dist/server'), { recursive: true });
  mkdirSync(join(root, 'dist/client'), { recursive: true });
  writeFileSync(
    join(root, 'dist/server/index.js'),
    "export default { fetch() { return new Response('hello') } }",
  );
  writeFileSync(
    join(root, 'dist/server/wrangler.json'),
    JSON.stringify({
      main: 'index.js',
      compatibility_date: '2026-10-08',
      compatibility_flags: ['nodejs_compat'],
    }),
  );
  writeFileSync(join(root, 'dist/client/index.html'), '<h1>Hello</h1>');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Packaging must not contact a provider');
    }),
  );
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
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
it.each([
  [{}, 'BROWSER'],
  [{ cloudflare: { browser: { binding: 'SCREENSHOT' } } }, 'SCREENSHOT'],
  [{ inference: { bindings: { browser: false } } }, undefined],
] as const)(
  'packages the image route with its resolved browser binding (%j)',
  async (config, name) => {
    mkdirSync(join(root, 'routes'));
    writeFileSync(
      join(root, 'routes/card.ts'),
      "export { renderOgImage as GET } from 'void/image';",
    );
    writeFileSync(join(root, 'void.config.ts'), `export default ${JSON.stringify(config)};`);
    const { artifact } = await prepareDeployArtifact(root);
    expect(artifact.manifest.version).toBe(name ? 6 : 3);
    expect(artifact.manifest.bindings.browser).toBe(name);
  },
);

it('includes configured Worker vars without copying dotenv or generated vars', async () => {
  writeFileSync(
    join(root, 'void.config.ts'),
    "export default { worker: { vars: { API_URL: 'https://api.example.test', EMPTY_SETTING: '' } } };",
  );
  writeFileSync(join(root, '.env'), 'API_URL=https://local.example.test\nLOCAL_ONLY=local-value\n');
  writeFileSync(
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
  writeFileSync(join(root, 'void.config.ts'), 'export default { worker: { vars: {} } };');

  const result = await prepareDeployArtifact(root);

  expect(result.artifact.manifest).not.toHaveProperty('vars');
  expect(fetch).not.toHaveBeenCalled();
});
it.each([undefined, false, true])(
  'packages the configured D1 replication opt-in %s',
  async (readReplication) => {
    writeFileSync(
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
  writeFileSync(
    join(root, 'void.config.ts'),
    `export default ${JSON.stringify({
      cloudflare: {
        name: 'my-app',
        analytics_engine_datasets: [{ binding: 'TELEMETRY', dataset: 'my_app' }],
        r2_buckets: [{ binding: 'UPLOADS', bucket_name: 'uploads' }],
      },
    })};`,
  );
  await expect(prepareDeployArtifact(root)).rejects.toThrow(
    "Void platforms don't support cloudflare.analytics_engine_datasets in void.config.ts.",
  );
});
it('refuses only bindings missing from the packaged Worker', async () => {
  writeFileSync(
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

  writeFileSync(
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
  writeFileSync(
    join(root, 'void.config.ts'),
    `export default {
    inference: { appType: 'static', outputDir: 'dist/client' },
    cloudflare: { durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'Counter' }] } },
  };`,
  );
  mkdirSync(join(root, 'durable-objects'));
  for (const name of ['counter-store.ts', 'counterStore.ts']) {
    writeFileSync(join(root, 'durable-objects', name), 'export default class Store {}');
  }
  await expect(prepareDeployArtifact(root)).rejects.toThrow(
    "Void platforms don't support cloudflare.durable_objects binding COUNTER in void.config.ts.",
  );
});

it('reports no warnings when a managed deployment honors every setting', async () => {
  writeFileSync(
    join(root, 'void.config.ts'),
    "export default { cloudflare: { name: 'my-app', compatibility_date: '2026-10-08' } };",
  );
  expect((await prepareDeployArtifact(root)).warnings).toEqual([]);
});
it('fails when Worker build output is missing', async () => {
  rmSync(join(root, 'dist/server'), { recursive: true });
  await expect(prepareDeployArtifact(root)).rejects.toThrow('Worker output not found');
});
it('packages native Durable Objects for managed deployment without namespace authority', async () => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
  mkdirSync(join(root, 'durable-objects'));
  writeFileSync(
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
  rmSync(join(root, 'dist/server'), { recursive: true });
  rmSync(join(root, 'dist/client'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
  writeFileSync(join(root, 'dist/index.html'), '<div id="root"></div>');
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
    writeFileSync(
      join(root, 'void.config.ts'),
      `export default { inference: { appType: 'static', outputDir: 'site' }, routing: { alwaysUseHttps: ${alwaysUseHttps}, notFound: '404-page' }, worker: { vars: { API_URL: 'https://api.example.test' } } };`,
    );
    mkdirSync(join(root, 'site'));
    writeFileSync(join(root, 'site/index.html'), '<h1>Static</h1>');
    writeFileSync(join(root, 'site/_headers'), '/*\n  X-Content-Type-Options: nosniff\n');
    writeFileSync(join(root, 'site/_redirects'), '/old /new 301\n');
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
  mkdirSync(join(root, 'workflows'));
  const file = join(root, 'workflows/job.ts');
  const definition =
    "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({ async run() {} });";
  writeFileSync(file, definition);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { nuxt: '*' } }));
  await expect(prepareDeployArtifact(root)).rejects.toThrow('not framework adapter mode');
  rmSync(join(root, 'package.json'));
  const managed = await prepareDeployArtifact(root);
  expect(managed.artifact.manifest).toMatchObject({
    version: 7,
    workflows: [{ bindingName: 'WORKFLOW_JOB', className: 'JobWorkflow' }],
  });
  // Packaging explicit static output must not even parse the Worker sources.
  writeFileSync(file, definition + '\nconst broken = );');
  writeFileSync(
    join(root, 'void.config.ts'),
    "export default { inference: { appType: 'static', outputDir: 'dist/client' } };",
  );
  const result = await prepareDeployArtifact(root);
  expect(Object.keys(result.assets)).toEqual(['/index.html']);
  expect(result.artifact.workerFiles).toBeUndefined();
});

it('keeps SPA plus API apps on the Worker deployment path', async () => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
  mkdirSync(join(root, 'routes'));
  writeFileSync(join(root, 'routes/api.ts'), 'export const GET = () => ({ ok: true });');
  const result = await prepareDeployArtifact(root);
  expect(result.artifact.manifest.type).toBe('void');
  expect(result.artifact.workerFiles).toHaveProperty('index.js');
  expect(fetch).not.toHaveBeenCalled();
});

it('does not silently drop an SSG backend without an explicit app type', async () => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { vitepress: '*' } }));
  mkdirSync(join(root, 'routes'));
  await expect(prepareDeployArtifact(root)).rejects.toThrow('also has backend code');
});

it('rejects missing or empty static build output', async () => {
  writeFileSync(
    join(root, 'void.config.ts'),
    `export default { inference: { appType: 'spa', outputDir: 'missing' } };`,
  );
  await expect(prepareDeployArtifact(root)).rejects.toThrow('Static build output is missing');
  mkdirSync(join(root, 'missing'));
  await expect(prepareDeployArtifact(root)).rejects.toThrow('Static build output is empty');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([true, false, undefined])(
  'preserves HTTPS policy %s in a prepared Worker artifact',
  async (alwaysUseHttps) => {
    writeFileSync(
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

function writeConfig(config: Record<string, unknown>): void {
  writeFileSync(join(root, 'void.config.ts'), `export default ${JSON.stringify(config)};`);
}

it('passes cloudflare Worker settings to a Void platform', async () => {
  writeConfig({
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
      assets: { binding: 'STATIC', directory: './dist/client', run_worker_first: ['/admin/*'] },
    },
  });
  const { artifact, warnings } = await prepareDeployArtifact(root);
  const { manifest } = artifact;
  // Void's runtime reads ASSETS by name, so the platform skips another name with a note.
  expect(warnings).toEqual([
    'Skipping cloudflare.vars.__VOID_AI_BINDING, which Void writes for local development.',
    'Skipping cloudflare.assets.binding, which applies only to `void deploy --platform cloudflare`. The platform serves assets itself. Configure serving with `routing` in void.config.ts.',
    'Skipping cloudflare.assets.directory, which applies only to `void deploy --platform cloudflare`. The platform serves assets itself. Configure serving with `routing` in void.config.ts.',
  ]);
  expect(manifest.version).toBe(10);
  expect(manifest.vars).toEqual({ PUBLIC_API_BASE: 'https://api.example.com', REGION: 'eu' });
  expect(manifest.limits).toEqual({ cpuMs: 50, subRequests: 20 });
  expect(manifest.placement).toEqual({ mode: 'smart' });
  expect(manifest.bindings).toEqual({
    versionMetadata: 'VERSION',
    workersAi: 'MODELS',
  });
  // Void's own worker-first rules stay, so its routes still reach the Worker.
  expect(manifest.assetConfig?.run_worker_first).toEqual(
    expect.arrayContaining(['/__void', '/__void/*', '/admin/*']),
  );
});

it('keeps the manifest version for an app without Worker settings', async () => {
  writeConfig({ cloudflare: { assets: { binding: 'ASSETS' } } });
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
])('refuses %j', async (config, message) => {
  writeConfig(config);
  await expect(prepareDeployArtifact(root)).rejects.toThrow(message);
});

/** Serve a prepared artifact the way the platform does: its Worker, assets and asset config. */
async function serveArtifact(artifact: DeployArtifact): Promise<Miniflare> {
  const modulesRoot = join(root, 'artifact-worker');
  mkdirSync(modulesRoot, { recursive: true });
  for (const [name, contents] of Object.entries(artifact.workerFiles ?? {})) {
    writeFileSync(join(modulesRoot, name), Buffer.from(contents, 'base64'));
  }
  const { assetConfig } = artifact.manifest;
  return new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-10-08',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      modulesRoot,
      scriptPath: join(modulesRoot, 'index.js'),
      assets: {
        directory: join(root, 'dist/client'),
        binding: 'ASSETS',
        run_worker_first: assetConfig?.run_worker_first,
        routerConfig: { has_user_worker: true },
        assetConfig: { not_found_handling: assetConfig?.not_found_handling },
      },
    }),
  );
}

// A stand-in for a built Void Worker: it answers its routes and serves everything else from
// ASSETS, marking those responses so a test can tell whether the Worker ran.
const ROUTING_WORKER = `export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/hello' || pathname.startsWith('/api/')) return new Response('hello');
    const asset = await env.ASSETS.fetch(request);
    return new Response(asset.body, { status: asset.status, headers: { 'x-served-by': 'worker' } });
  },
};`;

it.each([
  // Void sends every path to the Worker (`/**`). It keeps `/**` over the app's `/*`, which
  // matches the same paths, and drops exclusions, which could take a path from its routes.
  ['routes/hello.ts', ['/*'], ['/**'], [], '/hello', 'worker'],
  ['routes/hello.ts', ['/hello*', '!/hello'], ['/**', '/hello*'], ['!/hello'], '/hello', 'worker'],
  // Beside API-only rules, an exclusion that can't match an API path still skips the Worker.
  // `!/*.svg` could match `/api/x.svg`, so it is dropped.
  [
    'routes/api/hello.ts',
    ['/*.svg', '!/logo.svg'],
    ['/api', '/api/*', '/__void', '/__void/*', '/*.svg', '!/logo.svg'],
    [],
    '/api/hello',
    null,
  ],
  ['routes/api/hello.ts', ['/*', '!/*.svg'], ['/*'], ['!/*.svg'], '/api/hello', 'worker'],
])(
  'serves %s in Miniflare with authored run_worker_first %j',
  async (route, authored, combined, dropped, path, logoServedBy) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
    writeFileSync(join(root, 'dist/server/index.js'), ROUTING_WORKER);
    writeFileSync(join(root, 'dist/client/logo.svg'), '<svg></svg>');
    mkdirSync(join(root, route, '..'), { recursive: true });
    writeFileSync(join(root, route), "export const GET = () => 'hello';");
    writeConfig({ cloudflare: { assets: { run_worker_first: authored } } });
    const { artifact, warnings } = await prepareDeployArtifact(root);
    expect(artifact.manifest.assetConfig?.run_worker_first).toEqual(combined);
    expect(warnings).toEqual(
      dropped.length
        ? [
            `Skipping cloudflare.assets.run_worker_first ${dropped.join(', ')}, which could match a path Void sends to the Worker. Those requests run the Worker first.`,
          ]
        : [],
    );
    const runtime = await serveArtifact(artifact);
    try {
      const response = await runtime.dispatchFetch(`https://app.test${path}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('hello');
      const logo = await runtime.dispatchFetch('https://app.test/logo.svg');
      expect(await logo.text()).toBe('<svg></svg>');
      expect(logo.headers.get('x-served-by')).toBe(logoServedBy);
    } finally {
      await runtime.dispose();
    }
  },
);

// Beside API-only routes, Void adds four rules: `/api`, `/api/*`, `/__void` and `/__void/*`.
it.each([96, 97])(
  'checks the 100-rule limit after adding Void rules to %i authored paths',
  async (count) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
    mkdirSync(join(root, 'routes/api'), { recursive: true });
    writeFileSync(join(root, 'routes/api/hello.ts'), "export const GET = () => 'hello';");
    const paths = Array.from({ length: count }, (_, index) => `/catalog-${index}`);
    writeConfig({ cloudflare: { assets: { run_worker_first: paths } } });
    if (count === 96) {
      const { artifact } = await prepareDeployArtifact(root);
      expect(artifact.manifest.assetConfig?.run_worker_first).toHaveLength(100);
    } else {
      await expect(prepareDeployArtifact(root)).rejects.toThrow(
        'cloudflare.assets.run_worker_first in void.config.ts lists 97 rules, and Void adds 4 for its own routes, 101 in total. Cloudflare allows at most 100. Remove 1 of your rules',
      );
    }
  },
);
