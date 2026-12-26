import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { runDeploy } from '../../src/cli/deploy.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

// A managed deploy cannot honor most of `void.config.ts` `cloudflare`. It must refuse and name
// each key, rather than leave e.g. an mTLS certificate binding undefined in production.

const {
  mockCreateProject,
  mockNewProject,
  mockInfo,
  mockWarn,
  mockPreflight,
  mockCloudflareDeploy,
  mockBuild,
  mockRequireCapability,
} = vi.hoisted(() => ({
  mockRequireCapability: vi.fn<(capability: string, unavailable: string) => Promise<void>>(),
  mockCreateProject: vi.fn<(...args: Array<unknown>) => never>(() => {
    throw new Error('created a project');
  }),
  mockNewProject: { current: false },
  mockInfo: vi.fn<(message: string) => void>(),
  mockWarn: vi.fn<(message: string) => void>(),
  mockBuild: vi.fn(async () => {}),
  mockCloudflareDeploy: vi.fn(async () => {}),
  mockPreflight: vi.fn<import('../../src/cli/client.ts').PlatformClient['preflight']>(),
}));

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  settings: { accessible: false },
  intro: vi.fn(),
  outro: vi.fn(),
  note: vi.fn(),
  spinner: () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() }),
  isCI: () => false,
  confirm: vi.fn(),
  isCancel: () => false,
  log: {
    error: vi.fn(),
    info: (message: string) => mockInfo(message),
    step: vi.fn(),
    warn: (message: string) => mockWarn(message),
    success: vi.fn(),
    message: vi.fn(),
  },
}));

vi.mock('../../src/cli/auth', () => ({
  getToken: () => 'token',
  getTokenSource: () => 'manual',
  getApiUrl: () => 'https://api.test',
}));

vi.mock('../../src/cli/github-oidc', () => ({
  isGithubActionsOidcAvailable: () => false,
  exchangeGithubOidcForDeployToken: vi.fn(),
  maskGithubActionsSecret: vi.fn(),
}));

vi.mock('../../src/cli/client', () => ({
  PlatformClient: class {
    async createProject(...args: Array<unknown>) {
      return mockCreateProject(...args);
    }
    async findProjectBySlug(slug: string) {
      if (mockNewProject.current) {
        return null;
      }
      return { id: 'proj_1', slug, name: slug };
    }
    requireCapability(capability: string, unavailable: string) {
      return mockRequireCapability(capability, unavailable);
    }
    async listDeployments() {
      return { deployments: [], activeDeploymentId: null };
    }
    async supportsWorkerModuleStore() {
      return false;
    }
    async supportsAssetSegments() {
      return false;
    }
    async sendsFilesFirst() {
      return false;
    }
    async requestWorkerUploadUrls() {
      throw new Error('stop-here: reached the managed Worker upload');
    }
    async requestUploadUrls() {
      throw new Error('stop-here: reached the managed static upload');
    }
    preflight(...args: Parameters<typeof mockPreflight>) {
      return mockPreflight(...args);
    }
  },
  isExpiredTokenError: () => false,
}));

vi.mock('../../src/cli/deploy-build', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/deploy-build.ts')>()),
  runDeployBuild: mockBuild,
}));

// Direct Cloudflare deploys stop at their own entry point.
vi.mock('../../src/cli/deploy-cloudflare', () => ({ runCloudflareDeploy: mockCloudflareDeploy }));
vi.mock('../../src/cli/installed-void', () => ({ assertInstalledVoidMatchesCli: () => {} }));
vi.mock('../../src/cli/cloudflare-link', () => ({ maybeLinkCloudflareDeploy: async () => 'none' }));

const tmpDir = await packageFixturePath(
  import.meta.dirname,
  '.tmp-deploy-managed-ignored-cloudflare',
);

async function makeProject(
  config: Record<string, unknown>,
  sources: Record<string, string> = {},
): Promise<string> {
  await rm(tmpDir, { recursive: true, force: true });
  const files: Record<string, string> = {
    ...sources,
    'package.json': JSON.stringify({ name: 'myapp' }),
    'void.config.ts': `export default ${JSON.stringify(config)};`,
    'routes/index.ts': 'export const GET = () => new Response("ok");',
    // `skipBuild` uses this stand-in Worker build instead of running Vite.
    'dist/ssr/index.js': 'export default {};',
    'dist/client/index.html': '<!doctype html>',
  };
  await Promise.all(
    Object.entries(files).map(async ([rel, content]) => {
      const abs = join(tmpDir, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
    }),
  );
  return tmpDir;
}

/** Run a managed deploy. Returns the refusal, or `''` when the deploy reached the upload. */
async function deployToManagedPlatform(
  config: Record<string, unknown>,
  sources?: Record<string, string>,
  options: { skipBuild?: boolean } = { skipBuild: true },
): Promise<string> {
  const root = await makeProject(config, sources);
  // The first upload call stops an accepted deploy without a network.
  let error: Error;
  try {
    await runDeploy(root, { projectSlug: 'my-app', ...options });
    error = new Error('deploy finished');
  } catch (thrown) {
    error = thrown as Error;
  }
  if (/stop-here/.test(error.message)) {
    return '';
  }
  if (!/stop-before-build/.test(error.message)) {
    expect(error.message).toContain('https://void.cloud/reference/cloudflare-platform-support');
  }
  return error.message;
}

beforeEach(() => {
  mockNewProject.current = false;
  mockCreateProject.mockClear();
  mockInfo.mockReset();
  mockWarn.mockReset();
  mockPreflight.mockReset();
  mockCloudflareDeploy.mockClear();
  mockBuild.mockClear();
  mockRequireCapability.mockReset();
  mockPreflight.mockResolvedValue({ needed: ['/index.html'], total: 1, skipped: 0 });
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('managed `void deploy` with cloudflare settings it cannot honor', () => {
  it('refuses refused keys before building and names each one', async () => {
    const refusal = await deployToManagedPlatform(
      {
        cloudflare: {
          name: 'myapp',
          mtls_certificates: [{ binding: 'PARTNER', certificate_id: 'cert-1' }],
          services: [{ binding: 'API', service: 'api' }],
          // Read as worker.vars.
          vars: { PUBLIC_API_BASE: 'https://api.example.com' },
          // Left out, like an unset key.
          routes: undefined,
        },
      },
      undefined,
      { skipBuild: false },
    );
    expect(refusal).toContain(
      "Void platforms don't support cloudflare.mtls_certificates, cloudflare.services in void.config.ts.",
    );
    expect(refusal).toContain('work with `void deploy --platform cloudflare`');
    expect(refusal).not.toContain('cloudflare.vars');
    expect(refusal).not.toContain('cloudflare.name');
    expect(refusal).not.toContain('cloudflare.routes');
    expect(mockBuild).not.toHaveBeenCalled();
    expect(mockPreflight).not.toHaveBeenCalled();
  });

  // These keys only say where a direct deploy goes. Refusing them would make every app that also
  // deploys natively branch in void.config.ts, for no runtime safety.
  it('skips keys that only address a direct deploy and names the platform equivalent', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: {
        account_id: 'acc123',
        routes: [{ pattern: 'shop.example.com', custom_domain: true }],
        workers_dev: true,
        preview_urls: false,
        previews: { vars: { API_BASE: 'https://preview.example.com' } },
        observability: { enabled: true },
        upload_source_maps: true,
        assets: { not_found_handling: 'single-page-application' },
      },
    });
    expect(refusal).toBe('');
    expect(mockInfo.mock.calls.flat()).toEqual([
      'Skipping cloudflare.account_id, which applies only to `void deploy --platform cloudflare`. A Void platform deploys to its own account.',
      'Skipping cloudflare.routes, which applies only to `void deploy --platform cloudflare`. Add domains with `void domain add`.',
      'Skipping cloudflare.workers_dev, which applies only to `void deploy --platform cloudflare`. The platform gives every project its own URL.',
      'Skipping cloudflare.preview_urls, which applies only to `void deploy --platform cloudflare`. The platform gives every project its own URL.',
      "Skipping cloudflare.previews, which applies only to `void deploy --platform cloudflare`. Void platforms don't create Cloudflare Previews.",
      "Skipping cloudflare.observability, which applies only to `void deploy --platform cloudflare`. The platform keeps every project's logs. Read them with `void project logs`.",
      "Skipping cloudflare.upload_source_maps, which applies only to `void deploy --platform cloudflare`. Void platforms don't upload source maps.",
      'Skipping cloudflare.assets, which applies only to `void deploy --platform cloudflare`. The platform serves assets itself and sets `run_worker_first`, so setting that field stops the deploy for every app type, framework apps included. Configure serving with `routing` in void.config.ts.',
    ]);
  });

  // The platform writes every app's asset routing, so the key is refused, not skipped with a note.
  it('refuses run_worker_first before building, without a skip note', async () => {
    const refusal = await deployToManagedPlatform(
      { cloudflare: { assets: { run_worker_first: ['/api/*'], not_found_handling: 'none' } } },
      undefined,
      { skipBuild: false },
    );
    expect(refusal).toContain(
      'Void platforms set cloudflare.assets.run_worker_first themselves, so void.config.ts cannot set it.',
    );
    expect(mockInfo).not.toHaveBeenCalled();
    expect(mockBuild).not.toHaveBeenCalled();
  });

  it('words the refusal for keys Void builds itself on every target', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: { build: { command: 'make' }, rules: [], mtls_certificates: [] },
    });
    expect(refusal).toContain(
      "Void platforms don't support cloudflare.mtls_certificates in void.config.ts. These settings work with `void deploy --platform cloudflare`.",
    );
    expect(refusal).toContain(
      'Void builds the Worker itself and ignores cloudflare.build, cloudflare.rules in void.config.ts on every deploy.',
    );
  });

  // Dev binding sync and `void migrate` leave these behind in apps that deploy today.
  it('skips entries Void wrote for local development that the app does not use', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: {
        d1_databases: [{ binding: 'DB', database_name: 'default', database_id: 'local' }],
        kv_namespaces: [{ binding: 'KV', id: 'local' }],
        durable_objects: { bindings: [{ name: 'WsChatRoomWs', class_name: 'WsChatRoomWs' }] },
        migrations: [{ tag: 'void-ws-v1', new_sqlite_classes: ['WsChatRoomWs'] }],
        vars: { __VOID_AI_BINDING: 'MODELS' },
      },
    });
    expect(refusal).toBe('');
    expect(mockInfo.mock.calls.flat()).toEqual([
      'Skipping cloudflare.vars.__VOID_AI_BINDING, which Void writes for local development.',
      "Skipping cloudflare.d1_databases binding DB, cloudflare.kv_namespaces binding KV, cloudflare.durable_objects binding WsChatRoomWs, which Void wrote for local development and this app doesn't use.",
    ]);
  });

  it('deploys variables an app authored and skips the ones Void writes', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: { vars: { __VOID_AI_BINDING: 'MODELS', API_BASE: 'https://api.example.com' } },
    });
    expect(refusal).toBe('');
    expect(mockInfo.mock.calls.flat()).toEqual([
      'Skipping cloudflare.vars.__VOID_AI_BINDING, which Void writes for local development.',
    ]);
  });

  // Dev sync never writes HYPERDRIVE. A migrated Postgres Worker reads its own binding.
  it('refuses an unbound HYPERDRIVE binding, which Void never writes', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: { hyperdrive: [{ binding: 'HYPERDRIVE', id: 'a1b2c3' }] },
    });
    expect(refusal).toContain(
      "Void platforms don't support cloudflare.hyperdrive binding HYPERDRIVE in void.config.ts.",
    );
    expect(mockInfo.mock.calls.flat().join('\n')).not.toContain('Void wrote');
  });

  // With KV turned off, dev sync writes no KV binding, so this one is the app's own.
  it('refuses a default-named binding when inference.bindings turns its kind off', async () => {
    const refusal = await deployToManagedPlatform({
      inference: { bindings: { kv: false } },
      cloudflare: { kv_namespaces: [{ binding: 'KV', id: 'abc' }] },
    });
    expect(refusal).toContain(
      "Void platforms don't support cloudflare.kv_namespaces binding KV in void.config.ts.",
    );
  });

  it('refuses a Durable Object strategy that only direct deployments can apply', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: {
        durable_objects: { bindings: [], code_update_strategy: { mode: 'immediate' } },
      },
    });
    expect(refusal).toContain('cloudflare.durable_objects.code_update_strategy');
  });

  it('still refuses unused bindings under names Void does not write', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: {
        kv_namespaces: [{ binding: 'CACHE', id: 'abc' }],
        durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'Counter' }] },
        migrations: [{ tag: 'v1', new_sqlite_classes: ['Counter'] }],
      },
    });
    expect(refusal).toContain(
      'cloudflare.kv_namespaces binding CACHE, cloudflare.durable_objects binding COUNTER',
    );
  });

  // The config alone decides, so a refused deploy must leave the platform untouched.
  it('refuses before creating the project for a new --project slug', async () => {
    mockNewProject.current = true;
    const refusal = await deployToManagedPlatform({
      cloudflare: { mtls_certificates: [{ binding: 'PARTNER', certificate_id: 'cert-1' }] },
    });
    expect(refusal).toContain('cloudflare.mtls_certificates');
    expect(mockCreateProject).not.toHaveBeenCalled();
  });

  it('refuses a Wrangler key Void does not know', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: { some_future_binding: [{ binding: 'FUTURE' }] },
    });
    expect(refusal).toContain('cloudflare.some_future_binding');
    expect(mockPreflight).not.toHaveBeenCalled();
  });

  it('refuses fields the platform does not honor in a supported key', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: {
        placement: { mode: 'targeted', region: 'aws:us-east-1' },
        limits: { cpu_ms: 50, memory_mb: 256 },
      },
    });
    expect(refusal).toContain(
      'Void platforms don\'t support cloudflare.placement.region, cloudflare.placement.mode "targeted", cloudflare.limits.memory_mb in void.config.ts.',
    );
    expect(mockPreflight).not.toHaveBeenCalled();
  });

  // Without `mode`, the manifest would carry no placement and the hint would do nothing.
  it('refuses placement without a mode', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: { placement: { hint: 'aws:us-east-1' } },
    });
    expect(refusal).toContain("Void platforms don't support cloudflare.placement without mode");
  });

  it('checks the platform for the Worker settings an app uses before building', async () => {
    // Fail only the shared settings flag, to show each key is checked in table order.
    mockRequireCapability.mockImplementation(async (capability, unavailable) => {
      if (capability === 'workerSettings') {
        throw new Error(`stop-before-build: ${unavailable}`);
      }
    });
    const refusal = await deployToManagedPlatform(
      { cloudflare: { placement: { mode: 'smart' }, ai: { binding: 'MODELS' } } },
      undefined,
      { skipBuild: false },
    );
    expect(refusal).toContain(
      'This Void platform cannot apply cloudflare.placement from void.config.ts. Ask its administrator to upgrade',
    );
    expect(mockRequireCapability.mock.calls.map(([capability]) => capability)).toEqual([
      'workersAi',
      'workerSettings',
    ]);
    expect(mockBuild).not.toHaveBeenCalled();
  });

  it('refuses bindings the platform does not provide in per-project keys', async () => {
    const refusal = await deployToManagedPlatform({
      inference: { bindings: { db: true } },
      cloudflare: {
        d1_databases: [
          { binding: 'DB', database_name: 'default', database_id: 'local' },
          { binding: 'ANALYTICS', database_name: 'analytics', database_id: 'abc' },
        ],
        r2_buckets: [{ binding: 'UPLOADS', bucket_name: 'uploads' }],
        durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'Counter' }] },
      },
    });
    expect(refusal).toContain(
      "Void platforms don't support cloudflare.d1_databases binding ANALYTICS, cloudflare.r2_buckets binding UPLOADS, cloudflare.durable_objects binding COUNTER in void.config.ts.",
    );
    expect(refusal).toContain('Set inference.bindings to rename their bindings.');
    expect(refusal).toContain('Define Durable Objects in durable-objects/');
    expect(refusal).not.toContain('binding DB');
  });

  // `containers` is honored for the sandbox only. A custom Container used to be dropped
  // with no warning at all.
  it('refuses a custom Container', async () => {
    const refusal = await deployToManagedPlatform({
      cloudflare: {
        durable_objects: { bindings: [{ name: 'RENDERER', class_name: 'Renderer' }] },
        containers: [{ class_name: 'Renderer', image: './Dockerfile', max_instances: 2 }],
      },
    });
    expect(refusal).toContain('cloudflare.containers class Renderer');
    expect(refusal).toContain('Void platforms run only the sandbox container.');
  });

  it('deploys settings the managed deploy honors or Void generates', async () => {
    const refusal = await deployToManagedPlatform(
      {
        inference: { bindings: { db: true, kv: true, storage: 'FILES' } },
        cloudflare: {
          $schema: 'node_modules/wrangler/config-schema.json',
          account_id: 'acc123',
          name: 'myapp',
          compatibility_date: '2026-02-24',
          compatibility_flags: ['nodejs_als'],
          browser: { binding: 'BROWSER' },
          images: { binding: 'IMAGES' },
          artifacts: [{ binding: 'ARTIFACTS', namespace: 'default' }],
          d1_databases: [{ binding: 'DB', database_name: 'default', database_id: 'local' }],
          kv_namespaces: [{ binding: 'KV', id: 'local' }],
          r2_buckets: [{ binding: 'FILES', bucket_name: 'default' }],
          durable_objects: {
            bindings: [
              { name: 'WsChatRoomWs', class_name: 'WsChatRoomWs' },
              { name: 'WORKSPACE', class_name: 'WorkspaceDurableObject' },
              { name: 'VOID_LIVE', class_name: 'VoidLiveStreamDurableObject' },
            ],
          },
          migrations: [{ tag: 'void-ws-v1', new_sqlite_classes: ['WsChatRoomWs'] }],
        },
      },
      {
        'routes/events.ts':
          "import { defineLiveStream } from 'void/live'; export const GET = defineLiveStream({ id: 'events' }).connect;",
        'routes/ws/chat/[room].ws.ts': 'export default {};',
        'durable-objects/workspace.ts':
          "import { defineDurableObject } from 'void/durable';\nexport default defineDurableObject({ name: 'workspace', class: class Workspace {} });",
      },
    );
    expect(refusal).toBe('');
    expect(mockPreflight).toHaveBeenCalledTimes(1);
  });

  it('refuses static bindings without scanning unused backend modules', async () => {
    const refusal = await deployToManagedPlatform(
      {
        inference: { appType: 'static', outputDir: 'dist/client' },
        cloudflare: {
          durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'Counter' }] },
          hyperdrive: [{ binding: 'REPORTING', id: 'local' }],
        },
      },
      {
        'durable-objects/counter-store.ts': 'export default class Store {}',
        'durable-objects/counterStore.ts': 'export default class Store {}',
      },
    );
    expect(refusal).toContain(
      'cloudflare.durable_objects binding COUNTER, cloudflare.hyperdrive binding REPORTING',
    );
  });

  // A static manifest has no Worker to carry the binding, so the platform has nothing to bind.
  it.each([
    [{ images: { binding: 'IMAGES' } }, 'cloudflare.images binding IMAGES'],
    [
      {
        artifacts: [
          { binding: 'ARTIFACTS', namespace: 'default' },
          { binding: 'TEMPLATES', namespace: 'templates' },
        ],
      },
      'cloudflare.artifacts binding ARTIFACTS, cloudflare.artifacts binding TEMPLATES',
    ],
    [
      { ai_search_namespaces: [{ binding: 'SEARCH', namespace: 'chat' }] },
      'cloudflare.ai_search_namespaces binding SEARCH',
    ],
    [
      {
        ratelimits: [{ name: 'LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } }],
      },
      'cloudflare.ratelimits binding LIMITER',
    ],
    [
      { analytics_engine_datasets: [{ binding: 'EVENTS', dataset: 'events' }] },
      'cloudflare.analytics_engine_datasets binding EVENTS',
    ],
    [{ media: { binding: 'MEDIA' } }, 'cloudflare.media binding MEDIA'],
    [{ worker_loaders: [{ binding: 'LOADER' }] }, 'cloudflare.worker_loaders binding LOADER'],
    [{ pipelines: [{ binding: 'EVENTS' }] }, 'cloudflare.pipelines binding EVENTS'],
    [
      {
        vectorize: [
          { binding: 'PRODUCTS', index_name: 'products', dimensions: 768, metric: 'cosine' },
        ],
      },
      'cloudflare.vectorize binding PRODUCTS',
    ],
    [{ browser: { binding: 'BROWSER' } }, 'cloudflare.browser binding BROWSER'],
    [{ ai: { binding: 'AI' } }, 'cloudflare.ai binding AI'],
    [{ version_metadata: { binding: 'VERSION' } }, 'cloudflare.version_metadata binding VERSION'],
  ])('refuses a static app that sets %o', async (cloudflare, unprovided) => {
    const refusal = await deployToManagedPlatform({
      inference: { appType: 'static', outputDir: 'dist/client' },
      cloudflare,
    });
    expect(refusal).toContain(unprovided);
  });

  it('leaves direct Cloudflare deploys alone', async () => {
    const root = await makeProject({
      cloudflare: {
        mtls_certificates: [{ binding: 'PARTNER', certificate_id: 'cert-1' }],
      },
    });
    await runDeploy(root, { platform: 'cloudflare' });
    expect(mockCloudflareDeploy).toHaveBeenCalledTimes(1);
    expect(mockPreflight).not.toHaveBeenCalled();
    expect(mockWarn.mock.calls.flat().join('\n')).not.toContain('cloudflare.');
  });
}, 30_000);
