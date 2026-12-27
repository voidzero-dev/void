import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { isWorkerManifestWithFlags, validateManifestShape } from '@void/deploy-core';
import type { SandboxInstanceType } from '@void/deploy-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import type { PlatformCapability, PlatformClient } from '../../src/cli/client.ts';
import { runFrameworkDeploy } from '../../src/cli/deploy-managed-framework.ts';
import { runFullDeploy } from '../../src/cli/deploy-managed-full.ts';
import type { VoidConfig } from '../../src/config.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

const { upload } = vi.hoisted(() => ({
  upload: vi.fn(
    async (
      _input: Parameters<
        typeof import('../../src/cli/deploy-managed-events.ts').streamDirectR2Deploy
      >[0],
    ) => ({
      event: 'done' as const,
      deployment: 'dep_test',
      url: 'https://app.test',
      workers: 1,
      assets: 0,
    }),
  ),
}));
vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

vi.mock('../../src/cli/deploy-managed-events.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/deploy-managed-events.ts')>()),
  streamDirectR2Deploy: upload,
}));

const browserConfig: VoidConfig = { cloudflare: { browser: { binding: 'BROWSER' } } };
const imageRoute =
  'import { OgImageResponse } from "void/image";\nexport const GET = () => new OgImageResponse("");';
const buildMarker = `node -e "require('node:fs').writeFileSync('built', '')"`;
const requireCapability = vi.fn(async (_capability: string, _unavailable: string) => {});
const requireFlagsSupport = vi.fn(async () => {});
/** A platform that lacks one capability, so the deploy throws the support table's own message. */
function lackCapability(missing: string): void {
  requireCapability.mockImplementation(async (capability, unavailable) => {
    if (capability === missing) {
      throw new Error(unavailable);
    }
  });
}
const createPrerenderToken = vi.fn(async () => {
  throw new Error('Prerender started before the platform capability check');
});
const getResources = vi.fn(async () => [{ type: 'hyperdrive', binding_name: 'HYPERDRIVE' }]);
const provisionDatabase = vi.fn(async () => ({ ok: true }));
const preflight = vi.fn(async () => ({ needed: [], skipped: 0 }));
const listDeployments = vi.fn();
const client = {
  listDeployments,
  preflight,
  requireCapability,
  sendsFilesFirst: async () => false,
  requireFlagsSupport,
  createPrerenderToken,
  getResources,
  provisionDatabase,
} as unknown as PlatformClient;
const project = { projectId: 'proj_test', slug: 'managed-browser' };
const builtWorker = {
  'dist/ssr/index.js': 'export default { fetch() { return new Response("ok"); } };',
  'dist/client/index.html': '<h1>Image</h1>',
};
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-managed-browser-'));
  upload.mockClear();
  requireCapability.mockReset();
  requireFlagsSupport.mockReset();
  createPrerenderToken.mockClear();
  getResources.mockClear();
  provisionDatabase.mockClear();
  preflight.mockClear();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeProjectFiles(files: Record<string, string>) {
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }),
  );
}

/** Deploys a built app to a mocked platform and returns the uploaded manifest. */
async function deployedManifest(
  kind: 'void' | 'framework',
  config: VoidConfig,
  route = 'export const GET = () => "ok";',
  skipBuild = true,
) {
  await writeProjectFiles({
    'package.json': '{"name":"managed-browser"}',
    'void.json': JSON.stringify(config),
    'routes/index.ts': route,
    ...builtWorker,
  });
  if (kind === 'void') {
    await runFullDeploy(root, project, client, config, undefined, skipBuild);
  } else {
    await runFrameworkDeploy(
      root,
      project,
      client,
      { name: 'astro', class: 'c' },
      {
        cloudflareArtifact: 'worker-output',
        buildCommand: 'vite build',
        workerDir: 'dist/ssr',
        workerMain: 'index.js',
        assetsDir: 'dist/client',
      },
      config,
      skipBuild,
    );
  }
  expect(upload).toHaveBeenCalledOnce();
  return upload.mock.calls[0][0].manifest;
}

describe.each([
  { capability: 'Browser Run', importPath: 'void/image', check: requireCapability },
  { capability: 'Flagship', importPath: 'void/flags', check: requireFlagsSupport },
])('$capability readiness in native managed deployments', ({ importPath, check }) => {
  const worker = {
    'routes/index.ts': `import '${importPath}'; export const GET = () => new Response('ok');`,
  };
  const pages = {
    'pages/index.vue': '<template><p>Prerendered page</p></template>',
    'pages/index.server.ts': `import '${importPath}'; export const loader = () => ({});`,
  };
  it.each([
    { app: 'Worker', config: {}, files: worker, skipBuild: false },
    {
      app: 'hybrid static Worker',
      config: { output: 'static', database: 'pg' },
      files: {
        ...pages,
        'routes/index.ts': `import 'void/db'; ${worker['routes/index.ts']}`,
      },
      skipBuild: false,
    },
    { app: 'prerender-only site', config: { output: 'static' }, files: pages, skipBuild: false },
    { app: 'prebuilt Worker', config: {}, files: { ...worker, ...builtWorker }, skipBuild: true },
  ] as const)(
    'checks platform support before deploying a $app',
    async ({ config, files, skipBuild }) => {
      const unavailable = new Error('Platform capability unavailable');
      check.mockRejectedValueOnce(unavailable);
      await writeProjectFiles({ 'package.json': '{"name":"managed-browser"}', ...files });

      await expect(
        runFullDeploy(
          root,
          project,
          client,
          { ...config, inference: { build: buildMarker } },
          undefined,
          skipBuild,
        ),
      ).rejects.toBe(unavailable);
      expect(check).toHaveBeenCalledOnce();
      expect(await pathExists(join(root, 'built'))).toBe(false);
      expect(createPrerenderToken).not.toHaveBeenCalled();
      expect(getResources).not.toHaveBeenCalled();
      expect(provisionDatabase).not.toHaveBeenCalled();
      expect(preflight).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
    },
  );
});

it('checks support for several sandbox images before the build, and sends their references', async () => {
  const reference = (name: string) =>
    `registry.cloudflare.com/account/${name}@sha256:${'a'.repeat(64)}`;
  const images = {
    python: { image: './python.Dockerfile', platformImage: reference('python') },
    browser: { image: reference('browser') },
  };
  const deploy = (sandbox: Exclude<VoidConfig['sandbox'], boolean>, skipBuild: boolean) =>
    deployedManifest(
      'void',
      { sandbox, inference: { build: buildMarker } },
      "import 'void/sandbox'; export const GET = () => 'ok';",
      skipBuild,
    );
  lackCapability('sandboxImages');
  await expect(deploy({ images }, false)).rejects.toThrow(
    'This Void platform runs one Sandbox image per app, and void.config.ts lists 3. Ask its administrator to upgrade with `void platform upgrade`.',
  );
  expect(await pathExists(join(root, 'built'))).toBe(false);
  // An app with one image needs no such platform, and sends what it sent before.
  const one = await deploy({ instanceType: 'basic' }, true);
  expect(one.sandbox).not.toHaveProperty('images');
  expect(one.version).toBe(3);

  requireCapability.mockReset();
  upload.mockClear();
  const manifest = await deploy({ images }, true);
  expect(manifest.sandbox?.images).toEqual({
    python: reference('python'),
    browser: reference('browser'),
  });
  expect(manifest.version).toBe(20);
  expect(validateManifestShape(manifest)).toBeNull();

  // Every image without one is named at once.
  await expect(
    deploy(
      { image: './node.Dockerfile', images: { ...images, extra: { image: './extra.Dockerfile' } } },
      true,
    ),
  ).rejects.toThrow(
    'These options point at local Dockerfiles: `sandbox.image`, `sandbox.images.extra.image`. Add a `platformImage`',
  );
});

it('checks support for sandbox sizes in numbers before the build, and only for those', async () => {
  const deploy = (instanceType: SandboxInstanceType) =>
    deployedManifest(
      'void',
      { sandbox: { instanceType }, inference: { build: buildMarker } },
      "import 'void/sandbox'; export const GET = () => 'ok';",
      false,
    );
  lackCapability('sandboxSizes');
  await expect(deploy({ vcpu: 1, memoryMib: 8192, diskMb: 10_000 })).rejects.toThrow(
    "This Void platform takes only Cloudflare's named Sandbox sizes, and void.config.ts sets its own. Ask its administrator to upgrade with `void platform upgrade`.",
  );
  expect(await pathExists(join(root, 'built'))).toBe(false);
  await deploy('basic').catch(() => {});
  expect(await pathExists(join(root, 'built'))).toBe(true);
});

it.each([false, true])(
  'checks feature flag support before packaging a managed framework Worker (skipBuild: %s)',
  async (skipBuild) => {
    const unavailable = new Error('Feature flags are unavailable');
    requireFlagsSupport.mockRejectedValueOnce(unavailable);
    await expect(
      deployedManifest(
        'framework',
        { database: 'pg', inference: { build: buildMarker } },
        "import 'void/db'; import 'void/flags'; export const GET = () => 'ok';",
        skipBuild,
      ),
    ).rejects.toBe(unavailable);
    expect(requireFlagsSupport).toHaveBeenCalledOnce();
    expect(await pathExists(join(root, 'built'))).toBe(false);
    expect(getResources).not.toHaveBeenCalled();
    expect(preflight).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  },
);

// Browser Run requires manifest v6, so platforms that support only v3–v5 refuse the app.
describe.each(['void', 'framework'] as const)('managed deployment of a %s app', (kind) => {
  it('sends the configured Browser Run binding in manifest v6', async () => {
    const manifest = await deployedManifest(kind, browserConfig);
    expect(manifest.version).toBe(6);
    expect(manifest.bindings).toMatchObject({ browser: 'BROWSER' });
  });

  it('keeps the manifest version and sends no binding without Browser Run', async () => {
    const manifest = await deployedManifest(kind, {});
    expect(manifest.version).toBe(3);
    expect(manifest.bindings).not.toHaveProperty('browser');
  });

  it('infers the Browser Run binding from a void/image import', async () => {
    const manifest = await deployedManifest(kind, {}, imageRoute);
    expect(manifest.version).toBe(6);
    expect(manifest.bindings).toMatchObject({ browser: 'BROWSER' });
  });

  it('packages v8 when prebuilt Worker source imports void/flags', async () => {
    const manifest = await deployedManifest(
      kind,
      {},
      "import 'void/flags'; export const GET = () => 'ok';",
    );
    expect(manifest).toMatchObject({ version: 8, bindings: { flagship: true } });
  });

  it('uses the inference.bindings.browser name for an inferred binding', async () => {
    const manifest = await deployedManifest(
      kind,
      { inference: { bindings: { browser: 'RENDERER' } } },
      imageRoute,
    );
    expect(manifest.bindings).toMatchObject({ browser: 'RENDERER' });
  });

  it('sends no binding when inference.bindings.browser is false', async () => {
    const manifest = await deployedManifest(
      kind,
      { inference: { bindings: { browser: false } } },
      imageRoute,
    );
    expect(manifest.version).toBe(3);
    expect(manifest.bindings).not.toHaveProperty('browser');
  });

  it('stops before uploading when the platform does not support Browser Run', async () => {
    lackCapability('browserRun');
    await expect(deployedManifest(kind, {}, imageRoute)).rejects.toThrow(
      'This Void platform does not support Browser Run, which void/image renders with.',
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it('does not ask the platform about Browser Run for an app that does not use it', async () => {
    await deployedManifest(kind, {});
    upload.mockClear();
    await deployedManifest(kind, { inference: { bindings: { browser: false } } }, imageRoute);
    expect(requireCapability).not.toHaveBeenCalled();
  });

  it('keeps an R2 location hint alongside Browser Run', async () => {
    const manifest = await deployedManifest(
      kind,
      { ...browserConfig, storage: { locationHint: 'apac' } },
      'import { storage } from "void/storage";\nexport const GET = async () => String(await storage.get("x"));',
    );
    expect(manifest.version).toBe(6);
    expect(manifest.bindings).toMatchObject({ browser: 'BROWSER', r2: ['STORAGE'] });
    expect(manifest.storage).toEqual({ locationHint: 'apac' });
  });
});

// Images requires manifest v9, so platforms without the proxy entrypoint refuse the app.
describe.each(['void', 'framework'] as const)('managed %s deployment with Images', (kind) => {
  it('sends the configured binding in manifest v9', async () => {
    const manifest = await deployedManifest(kind, {
      cloudflare: { images: { binding: 'IMAGES' } },
    });
    expect(manifest).toMatchObject({ version: 9, bindings: { images: 'IMAGES' } });
    expect(requireCapability).toHaveBeenCalledExactlyOnceWith('images', expect.any(String));
  });

  it('stops before building when the platform does not enable Images', async () => {
    lackCapability('images');
    await expect(
      deployedManifest(
        kind,
        { cloudflare: { images: { binding: 'IMAGES' } }, inference: { build: buildMarker } },
        undefined,
        false,
      ),
    ).rejects.toThrow('void platform upgrade --images');
    expect(await pathExists(join(root, 'built'))).toBe(false);
    expect(upload).not.toHaveBeenCalled();
  });

  it('keeps feature flags when an app that imports void/flags adds Images', async () => {
    const manifest = await deployedManifest(
      kind,
      { cloudflare: { images: { binding: 'IMAGES' } } },
      "import 'void/flags'; export const GET = () => 'ok';",
    );
    expect(manifest).toMatchObject({
      version: 9,
      bindings: { flagship: true, images: 'IMAGES' },
    });
    expect(validateManifestShape(manifest)).toBeNull();
    expect(isWorkerManifestWithFlags(manifest)).toBe(true);
  });

  it('does not ask the platform about Images for an app without the binding', async () => {
    const manifest = await deployedManifest(kind, browserConfig);
    expect(manifest.bindings).not.toHaveProperty('images');
    expect(requireCapability).not.toHaveBeenCalledWith('images', expect.anything());
  });
});

// Artifacts requires manifest v11, so platforms without per-project namespaces refuse the app.
describe.each(['void', 'framework'] as const)('managed %s deployment with Artifacts', (kind) => {
  const artifactsConfig: VoidConfig = {
    cloudflare: {
      artifacts: [
        { binding: 'ARTIFACTS', namespace: 'default' },
        { binding: 'TEMPLATES', namespace: 'templates' },
      ],
    },
  };

  it('sends each configured binding in manifest v11', async () => {
    const manifest = await deployedManifest(kind, artifactsConfig);
    expect(manifest).toMatchObject({
      version: 11,
      bindings: { artifacts: ['ARTIFACTS', 'TEMPLATES'] },
    });
    expect(validateManifestShape(manifest)).toBeNull();
    expect(requireCapability).toHaveBeenCalledExactlyOnceWith('artifacts', expect.any(String));
  });

  it('stops before building when the platform does not enable Artifacts', async () => {
    lackCapability('artifacts');
    await expect(
      deployedManifest(
        kind,
        { ...artifactsConfig, inference: { build: buildMarker } },
        undefined,
        false,
      ),
    ).rejects.toThrow('void platform upgrade --artifacts');
    expect(await pathExists(join(root, 'built'))).toBe(false);
    expect(upload).not.toHaveBeenCalled();
  });

  it('does not ask the platform about Artifacts for an app without the binding', async () => {
    const manifest = await deployedManifest(kind, browserConfig);
    expect(manifest.bindings).not.toHaveProperty('artifacts');
    expect(manifest.version).toBeLessThan(11);
    expect(requireCapability).not.toHaveBeenCalledWith('artifacts', expect.anything());
  });
});

// AI Search requires manifest v12, so platforms without per-project namespaces refuse the app.
describe.each(['void', 'framework'] as const)('managed %s deployment with AI Search', (kind) => {
  const searchConfig: VoidConfig = {
    cloudflare: { ai_search_namespaces: [{ binding: 'SEARCH', namespace: 'chat' }] },
  };

  it('sends the binding name, never the namespace, in manifest v12', async () => {
    const manifest = await deployedManifest(kind, searchConfig);
    expect(manifest).toMatchObject({ version: 12, bindings: { aiSearch: 'SEARCH' } });
    expect(JSON.stringify(manifest)).not.toContain('chat');
    expect(validateManifestShape(manifest)).toBeNull();
    expect(requireCapability).toHaveBeenCalledExactlyOnceWith('aiSearch', expect.any(String));
  });

  it.each([
    [
      'the platform does not enable AI Search',
      searchConfig,
      true,
      'void platform upgrade --ai-search',
    ],
    [
      'the app declares two namespaces',
      {
        cloudflare: {
          ai_search_namespaces: [
            { binding: 'BLOG', namespace: 'blog' },
            { binding: 'SUPPORT', namespace: 'support' },
          ],
        },
      },
      false,
      'can have only one entry',
    ],
  ] satisfies ReadonlyArray<[string, VoidConfig, boolean, string]>)(
    'stops before building when %s',
    async (_case, config, lacking, message) => {
      if (lacking) {
        lackCapability('aiSearch');
      }
      await expect(
        deployedManifest(kind, { ...config, inference: { build: buildMarker } }, undefined, false),
      ).rejects.toThrow(message);
      expect(await pathExists(join(root, 'built'))).toBe(false);
      expect(upload).not.toHaveBeenCalled();
    },
  );

  it('does not ask the platform about AI Search for an app without the binding', async () => {
    const manifest = await deployedManifest(kind, browserConfig);
    expect(manifest.bindings).not.toHaveProperty('aiSearch');
    expect(manifest.version).toBeLessThan(12);
    expect(requireCapability).not.toHaveBeenCalledWith('aiSearch', expect.anything());
  });
});

// Rate limiters require manifest v13, so platforms that would share their IDs refuse the app.
describe.each(['void', 'framework'] as const)(
  'managed %s deployment with rate limiters',
  (kind) => {
    const limiterConfig: VoidConfig = {
      cloudflare: {
        ratelimits: [
          { name: 'LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } },
          {
            name: 'SIGNUP_LIMITER',
            namespace_id: '1002',
            simple: { limit: 3, period: 10 },
            scope: 'global',
          },
        ],
      },
    };

    it('sends each limiter in manifest v13', async () => {
      const manifest = await deployedManifest(kind, limiterConfig);
      expect(manifest).toMatchObject({
        version: 13,
        bindings: { rateLimits: limiterConfig.cloudflare?.ratelimits },
      });
      expect(validateManifestShape(manifest)).toBeNull();
      expect(requireCapability).toHaveBeenCalledExactlyOnceWith('rateLimits', expect.any(String));
    });

    it('stops before building when the platform is too old', async () => {
      lackCapability('rateLimits');
      await expect(
        deployedManifest(
          kind,
          { ...limiterConfig, inference: { build: buildMarker } },
          undefined,
          false,
        ),
      ).rejects.toThrow('void platform upgrade');
      expect(await pathExists(join(root, 'built'))).toBe(false);
      expect(upload).not.toHaveBeenCalled();
    });

    it('still deploys an app without a limiter to an older platform', async () => {
      const manifest = await deployedManifest(kind, browserConfig);
      expect(manifest.bindings).not.toHaveProperty('rateLimits');
      expect(manifest.version).toBeLessThan(13);
      expect(requireCapability).not.toHaveBeenCalledWith('rateLimits', expect.anything());
    });
  },
);

// Each requires a newer manifest version and a platform that enables it.
describe.each(['void', 'framework'] as const)('managed %s deployment', (kind) => {
  it.each([
    [
      'Analytics Engine',
      'analyticsEngine',
      {
        analytics_engine_datasets: [{ binding: 'EVENTS', dataset: 'signups' }, { binding: 'LOG' }],
      },
      {
        analyticsEngine: [
          { name: 'EVENTS', dataset: 'signups' },
          { name: 'LOG', dataset: 'LOG' },
        ],
      },
      'void platform upgrade --analytics-engine',
      14,
    ],
    [
      'Media Transformations',
      'media',
      { media: { binding: 'MEDIA' } },
      { media: 'MEDIA' },
      'void platform upgrade --media',
      14,
    ],
    [
      'Dynamic Workers',
      'dynamicWorkers',
      { worker_loaders: [{ binding: 'LOADER' }, { binding: 'TOOLS' }] },
      { workerLoaders: [{ name: 'LOADER' }, { name: 'TOOLS' }] },
      'void platform upgrade --dynamic-workers',
      15,
    ],
    [
      'Vectorize',
      'vectorize',
      {
        vectorize: [
          {
            binding: 'PRODUCTS',
            index_name: 'products',
            dimensions: 768,
            metric: 'cosine',
            metadata_indexes: { category: 'string' },
          },
        ],
      },
      {
        vectorize: [
          {
            name: 'PRODUCTS',
            indexName: 'products',
            dimensions: 768,
            metric: 'cosine',
            metadataIndexes: { category: 'string' },
          },
        ],
      },
      'void platform upgrade --vectorize',
      17,
    ],
  ] satisfies ReadonlyArray<
    [string, PlatformCapability, VoidConfig['cloudflare'], object, string, number]
  >)(
    'sends %s only to a platform that enables it',
    async (_label, capability, cloudflare, bindings, upgrade, version) => {
      const manifest = await deployedManifest(kind, { cloudflare });
      expect(manifest).toMatchObject({ version, bindings });
      expect(validateManifestShape(manifest)).toBeNull();
      expect(requireCapability).toHaveBeenCalledExactlyOnceWith(capability, expect.any(String));

      upload.mockClear();
      lackCapability(capability);
      await expect(
        deployedManifest(kind, { cloudflare, inference: { build: buildMarker } }, undefined, false),
      ).rejects.toThrow(upgrade);
      expect(await pathExists(join(root, 'built'))).toBe(false);
      expect(upload).not.toHaveBeenCalled();
    },
  );
});

describe.each(['void', 'framework'] as const)('managed %s deployment with a pipeline', (kind) => {
  const storageRoute = "import { storage } from 'void/storage'; export const GET = () => storage;";
  const events = { binding: 'EVENTS', stream: 'a-stream-of-my-own' };

  it('sends the binding name, never the stream, in manifest v17', async () => {
    const manifest = await deployedManifest(
      kind,
      { cloudflare: { pipelines: [events] } },
      storageRoute,
    );
    expect(manifest).toMatchObject({ version: 18, bindings: { pipeline: 'EVENTS' } });
    expect(JSON.stringify(manifest)).not.toContain('a-stream-of-my-own');
    expect(validateManifestShape(manifest)).toBeNull();
    expect(requireCapability).toHaveBeenCalledExactlyOnceWith('pipelines', expect.any(String));
  });

  it.each([
    ['it is not a list', { binding: 'EVENTS' }, 'must be an array'],
    ['an entry has no binding', [{ binding: undefined }], 'entry 1 needs a `binding`'],
    ['one of two entries has no binding', [events, {}], 'entry 2 needs a `binding`'],
  ])('stops with or without a build when %s', async (_case, pipelines, message) => {
    const config = { cloudflare: { pipelines }, inference: { build: buildMarker } } as VoidConfig;
    for (const skipBuild of [true, false]) {
      await expect(deployedManifest(kind, config, storageRoute, skipBuild)).rejects.toThrow(
        message,
      );
    }
    expect(await pathExists(join(root, 'built'))).toBe(false);
    expect(upload).not.toHaveBeenCalled();
  });

  it.each([
    ['the platform does not enable it', [events], storageRoute, 'upgrade --pipelines'],
    ['the app declares two', [events, { binding: 'CLICKS' }], storageRoute, 'only one entry'],
    ['the app has no storage', [events], undefined, 'doesn’t use storage'],
  ])('stops before building when %s', async (_case, pipelines, route, message) => {
    if (message.includes('upgrade')) {
      lackCapability('pipelines');
    }
    await expect(
      deployedManifest(
        kind,
        { cloudflare: { pipelines }, inference: { build: buildMarker } },
        route,
        false,
      ),
    ).rejects.toThrow(message);
    expect(await pathExists(join(root, 'built'))).toBe(false);
  });
});

it('gives every binding of one Vectorize index the same settings', async () => {
  const index = {
    index_name: 'products',
    dimensions: 768,
    metric: 'cosine',
    metadata_indexes: { category: 'string' },
  };
  const deploy = (...others: Array<object>) =>
    deployedManifest('void', {
      cloudflare: { vectorize: [{ binding: 'PRODUCTS', ...index }, ...others] },
    } as VoidConfig);
  const manifest = await deploy(
    { binding: 'FILTERED', ...index },
    { binding: 'BOUND', index_name: 'products' },
  );
  const settings = {
    indexName: 'products',
    dimensions: 768,
    metric: 'cosine',
    metadataIndexes: { category: 'string' },
  };
  expect(manifest.bindings.vectorize).toEqual(
    ['PRODUCTS', 'FILTERED', 'BOUND'].map((name) => ({ name, ...settings })),
  );
  expect(validateManifestShape(manifest)).toBeNull();
  await expect(deploy({ binding: 'OTHER', ...index, metric: 'euclidean' })).rejects.toThrow(
    'different settings',
  );
});

it('treats empty `metadata_indexes` like none', async () => {
  const index = { index_name: 'products', dimensions: 768, metric: 'cosine' };
  const manifest = await deployedManifest('void', {
    cloudflare: {
      vectorize: [
        { binding: 'PRODUCTS', ...index, metadata_indexes: {} },
        { binding: 'AGAIN', ...index },
      ],
    },
  } as VoidConfig);
  const settings = { indexName: 'products', dimensions: 768, metric: 'cosine' };
  expect(manifest.bindings.vectorize).toEqual([
    { name: 'PRODUCTS', ...settings },
    { name: 'AGAIN', ...settings },
  ]);
});

it.each(['void', 'framework'] as const)(
  'limits an index name to 46 characters before it builds a %s app',
  async (kind) => {
    const deploy = (length: number, build?: string) =>
      deployedManifest(
        kind,
        {
          cloudflare: {
            vectorize: [
              {
                binding: 'PRODUCTS',
                index_name: 'p'.repeat(length),
                dimensions: 768,
                metric: 'cosine',
              },
            ],
          },
          ...(build ? { inference: { build } } : {}),
        },
        undefined,
        build === undefined,
      );
    const refused = await deploy(47, buildMarker).catch(String);
    expect(refused).toContain(`"${'p'.repeat(47)}"`);
    expect(refused).toContain('46');
    expect(await pathExists(join(root, 'built'))).toBe(false);
    expect(upload).not.toHaveBeenCalled();
    expect(validateManifestShape(await deploy(46))).toBeNull();
  },
);

it('names what a Vectorize entry needs before a platform can create its index', async () => {
  const deploy = (entry: object) =>
    deployedManifest(
      'void',
      {
        cloudflare: { vectorize: [{ binding: 'PRODUCTS', index_name: 'products', ...entry }] },
        inference: { build: buildMarker },
      },
      undefined,
      false,
    );
  await expect(deploy({})).rejects.toThrow('needs `dimensions` and `metric`');
  await expect(deploy({ dimensions: 768 })).rejects.toThrow('`metric` must be "cosine"');
  expect(await pathExists(join(root, 'built'))).toBe(false);
});

it.each([
  ['no index name', { binding: 'PRODUCTS' }, '"PRODUCTS" needs an `index_name`'],
  ['an empty index name', { binding: 'PRODUCTS', index_name: '' }, '"PRODUCTS" needs an'],
  ['no binding', { index_name: 'products' }, 'entry 2 needs a `binding`'],
])(
  'stops for a Vectorize entry with %s, with or without a build',
  async (_case, entry, message) => {
    const valid = { binding: 'OTHER', index_name: 'other', dimensions: 768, metric: 'cosine' };
    // As when an environment variable is unset.
    const vectorize = [valid, { dimensions: 768, metric: 'cosine', ...entry }];
    const config = { cloudflare: { vectorize }, inference: { build: buildMarker } } as VoidConfig;
    for (const skipBuild of [true, false]) {
      await expect(deployedManifest('void', config, undefined, skipBuild)).rejects.toThrow(message);
    }
    expect(await pathExists(join(root, 'built'))).toBe(false);
    expect(upload).not.toHaveBeenCalled();
  },
);

// The build already put its live class in the Worker, so the manifest can't take another one from
// the platform.
it('names the live class the build exported, not the active deployment’s', async () => {
  const live = {
    bindingName: 'VOID_LIVE_a1b2c3d4',
    className: 'VoidLiveStreamDurableObject_a1b2c3d4',
  };
  listDeployments.mockResolvedValue({
    activeDeploymentId: 'dpl_live',
    deployments: [{ id: 'dpl_live', manifest: JSON.stringify({ version: 3, bindings: {}, live }) }],
  });
  const manifest = await deployedManifest(
    'void',
    {},
    "import { defineLiveStream } from 'void/live'; export const live = defineLiveStream({ id: 'feed' }); export const GET = () => 'ok';",
  );
  expect(manifest.live).toMatchObject({
    bindingName: 'VOID_LIVE',
    className: 'VoidLiveStreamDurableObject',
  });
});

describe('the summary of what other apps may call', () => {
  const config: VoidConfig = { callers: { 'front-door': 'front-door', reports: 'reports' } };
  const route = "export const allowApps = ['front-door'];\nexport const POST = () => 'ok';";

  it.each([
    ['removed', (file: string) => rm(file)],
    ['edited', (file: string) => writeFile(file, route.replace('front-door', 'reports'))],
  ])('says what was uploaded when the route file is %s meanwhile', async (_how, change) => {
    upload.mockImplementationOnce(async () => {
      await change(join(root, 'routes/index.ts'));
      return { event: 'done', deployment: 'dep', url: 'https://app.test', workers: 1, assets: 0 };
    });
    let printed = '';
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      printed += String(chunk);
      return true;
    });
    try {
      await deployedManifest('void', config, route);
    } finally {
      write.mockRestore();
    }
    printed = stripVTControlCharacters(printed);
    expect(printed).toContain('Called by  front-door');
    expect(printed).toContain('POST  /');
    expect(printed).not.toContain('reports');
  });
});

describe('a WebSocket route that other apps open', () => {
  const files = {
    'package.json': '{"name":"workshop"}',
    'routes/computers.ws.ts':
      "import { defineRoom } from 'void/ws';\nexport const allowApps = ['front-door'];\nexport default defineRoom({ messages: {} });",
  };
  const config: VoidConfig = {
    callers: { 'front-door': 'front-door' },
    inference: { build: buildMarker },
  };

  it('stops before the build on a platform that predates it', async () => {
    await writeProjectFiles({ ...files, 'void.json': JSON.stringify(config) });
    lackCapability('appCallSockets');
    await expect(runFullDeploy(root, project, client, config)).rejects.toThrow(
      'void platform upgrade',
    );
    expect(await pathExists(join(root, 'built'))).toBe(false);
  });

  it('asks nothing of the platform when no app may open one', async () => {
    const people = files['routes/computers.ws.ts'].replace(/export const allowApps.*\n/, '');
    await writeProjectFiles({
      ...files,
      'routes/computers.ws.ts': people,
      'void.json': JSON.stringify(config),
    });
    await runFullDeploy(root, project, client, config).catch(() => {});
    expect(requireCapability).not.toHaveBeenCalledWith('appCallSockets', expect.anything());
  });
});
