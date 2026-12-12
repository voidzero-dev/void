import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { runDeploy } from '../../src/cli/deploy.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

// A managed deploy drops most of `void.config.ts` `cloudflare`. It must say which keys,
// rather than leave e.g. an Analytics Engine binding undefined in production.

const { mockWarn, mockPreflight, mockCloudflareDeploy } = vi.hoisted(() => ({
  mockWarn: vi.fn<(message: string) => void>(),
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
    info: vi.fn(),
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
    async findProjectBySlug(slug: string) {
      return { id: 'proj_1', slug, name: slug };
    }
    async requireBrowserRunSupport() {}
    async requireImagesSupport() {}
    async listDeployments() {
      return { deployments: [], activeDeploymentId: null };
    }
    async supportsWorkerModuleStore() {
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

// Direct Cloudflare deploys stop at their own entry point.
vi.mock('../../src/cli/deploy-cloudflare', () => ({ runCloudflareDeploy: mockCloudflareDeploy }));
vi.mock('../../src/cli/installed-void', () => ({ assertInstalledVoidMatchesCli: () => {} }));
vi.mock('../../src/cli/cloudflare-link', () => ({ maybeLinkCloudflareDeploy: async () => 'none' }));

const tmpDir = packageFixturePath(import.meta.dirname, '.tmp-deploy-managed-ignored-cloudflare');

function makeProject(
  config: Record<string, unknown>,
  sources: Record<string, string> = {},
): string {
  rmSync(tmpDir, { recursive: true, force: true });
  const files: Record<string, string> = {
    ...sources,
    'package.json': JSON.stringify({ name: 'myapp' }),
    'void.config.ts': `export default ${JSON.stringify(config)};`,
    'routes/index.ts': 'export const GET = () => new Response("ok");',
    // `skipBuild` uses this stand-in Worker build instead of running Vite.
    'dist/ssr/index.js': 'export default {};',
    'dist/client/index.html': '<!doctype html>',
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(tmpDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return tmpDir;
}

async function deployToManagedPlatform(
  config: Record<string, unknown>,
  sources?: Record<string, string>,
): Promise<string> {
  const root = makeProject(config, sources);
  // The first upload call stops the deploy without a network.
  await expect(runDeploy(root, { projectSlug: 'my-app', skipBuild: true })).rejects.toThrow(
    /stop-here/,
  );
  expect(mockPreflight).toHaveBeenCalledTimes(1);
  return mockWarn.mock.calls
    .map(([message]) => message)
    .filter((message) => message.includes('cloudflare.'))
    .join('\n');
}

beforeEach(() => {
  mockWarn.mockReset();
  mockPreflight.mockReset();
  mockCloudflareDeploy.mockClear();
  mockPreflight.mockResolvedValue({ needed: ['/index.html'], total: 1, skipped: 0 });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('managed `void deploy` with cloudflare settings it cannot honor', () => {
  it('names each ignored cloudflare key, including analytics_engine_datasets', async () => {
    const warning = await deployToManagedPlatform({
      cloudflare: {
        name: 'myapp',
        analytics_engine_datasets: [{ binding: 'TELEMETRY', dataset: 'myapp_telemetry' }],
        services: [{ binding: 'API', service: 'api' }],
        vars: { PUBLIC_API_BASE: 'https://api.example.com' },
      },
    });
    expect(warning).toContain(
      'Void platform deploys ignore cloudflare.analytics_engine_datasets, cloudflare.services, cloudflare.vars in void.config.ts',
    );
    expect(warning).toContain('Move cloudflare.vars to worker.vars');
    expect(warning).not.toContain('cloudflare.name');
  });

  it('names bindings the platform does not provide in otherwise honored keys', async () => {
    const warning = await deployToManagedPlatform({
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
    expect(warning).toContain(
      'Void platform deploys ignore cloudflare.d1_databases binding ANALYTICS, cloudflare.r2_buckets binding UPLOADS, cloudflare.durable_objects binding COUNTER in void.config.ts',
    );
    expect(warning).toContain('Set inference.bindings to rename their bindings.');
    expect(warning).toContain('Define Durable Objects in durable-objects/');
    expect(warning).not.toContain('binding DB');
  });

  it('stays quiet for settings the managed deploy honors or Void generates', async () => {
    const warning = await deployToManagedPlatform(
      {
        inference: { bindings: { db: true, kv: true, storage: 'FILES' } },
        cloudflare: {
          $schema: 'node_modules/wrangler/config-schema.json',
          name: 'myapp',
          compatibility_date: '2026-02-24',
          compatibility_flags: ['nodejs_als'],
          browser: { binding: 'BROWSER' },
          images: { binding: 'IMAGES' },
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
    expect(warning).toBe('');
  });

  it('warns for static bindings without scanning unused backend modules', async () => {
    const warning = await deployToManagedPlatform(
      {
        inference: { appType: 'static', outputDir: 'dist/client' },
        cloudflare: {
          durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'Counter' }] },
          hyperdrive: [{ binding: 'REPORTING', id: 'local' }],
          ai: { binding: 'AI' },
        },
      },
      {
        'durable-objects/counter-store.ts': 'export default class Store {}',
        'durable-objects/counterStore.ts': 'export default class Store {}',
      },
    );
    expect(warning).toContain(
      'cloudflare.durable_objects binding COUNTER, cloudflare.hyperdrive binding REPORTING, cloudflare.ai binding AI',
    );
  });

  it('leaves direct Cloudflare deploys quiet', async () => {
    const root = makeProject({
      cloudflare: {
        analytics_engine_datasets: [{ binding: 'TELEMETRY', dataset: 'myapp_telemetry' }],
      },
    });
    await runDeploy(root, { platform: 'cloudflare' });
    expect(mockCloudflareDeploy).toHaveBeenCalledTimes(1);
    expect(mockPreflight).not.toHaveBeenCalled();
    expect(mockWarn.mock.calls.flat().join('\n')).not.toContain('cloudflare.');
  });
});
