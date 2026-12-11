import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getWorkerBundleDir,
  readBuildOutput,
  writeRootConfig,
  writeWorkerConfig,
} from '@cloudflare/build-output-utils';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { markCfBuildOutputAsPreview } from '../../src/cli/cf-build-output.ts';
import {
  createCloudflarePreviewWorkerApi,
  prepareCloudflarePreviewWorker,
  PREVIEW_CLOUDFLARE_FILE,
  writeCloudflarePreviewConfig,
} from '../../src/cli/cloudflare-worker-preview.ts';
import type { CloudflarePreviewWorkerApi } from '../../src/cli/cloudflare-worker-preview.ts';
import { createCloudflarePreviewSecretStore } from '../../src/cli/deploy-cloudflare-preview.ts';
import { log } from '../../src/cli/deploy-helpers.ts';
import { toPreviewDesiredResources } from '../../src/cli/deploy-resources.ts';
import { SelfHostEnvValidationError } from '../../src/cli/env-validation.ts';
import type { DesiredResourceSet } from '../../src/cli/provision.ts';

const roots: Array<string> = [];

function makeRoot(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'void-cf-preview-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(root, path), content);
  }
  return root;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('Preview resources', () => {
  const desired: DesiredResourceSet = {
    d1: { binding: 'DB', name: 'shop-db', migrationsDir: './db/migrations', readReplication: true },
    kvNamespaces: [
      { binding: 'KV', title: 'shop-kv' },
      { binding: 'ISR_CACHE', title: 'shop-isr-cache' },
    ],
    r2: { binding: 'STORAGE', bucketName: 'shop-storage', locationHint: 'weur' },
    queues: ['shop-emails'],
    queueNames: { emails: 'shop-emails' },
  };

  it('names one shared set after the Worker', () => {
    expect(toPreviewDesiredResources(desired, 'shop')).toEqual({
      d1: { binding: 'DB', name: 'shop-db-preview', migrationsDir: './db/migrations' },
      kvNamespaces: [
        { binding: 'KV', title: 'shop-kv-preview' },
        { binding: 'ISR_CACHE', title: 'shop-isr-cache-preview' },
      ],
      r2: { binding: 'STORAGE', bucketName: 'shop-storage-preview', locationHint: 'weur' },
      queues: [],
    });
  });

  it('never takes the resources of a Worker named after the preview', () => {
    const preview = toPreviewDesiredResources(desired, 'shop');
    const names = [
      preview.d1?.name,
      ...preview.kvNamespaces.map((namespace) => namespace.title),
      preview.r2?.bucketName,
    ];
    for (const production of [
      'shop-preview-db',
      'shop-preview-kv',
      'shop-preview-isr-cache',
      'shop-preview-storage',
    ]) {
      expect(names).not.toContain(production);
    }
  });
});

describe('writeCloudflarePreviewConfig', () => {
  const desired = toPreviewDesiredResources(
    {
      d1: { binding: 'DB', name: 'shop-db', migrationsDir: './db/migrations' },
      kvNamespaces: [{ binding: 'ISR_CACHE', title: 'shop-isr-cache' }],
      r2: { binding: 'STORAGE', bucketName: 'shop-storage' },
      queues: [],
    },
    'shop',
  );

  it('keeps Worker settings and drops production routing and resources', () => {
    const root = makeRoot({
      '.gitignore': 'node_modules\n',
      'wrangler.jsonc': JSON.stringify({
        name: 'shop',
        account_id: 'acc',
        compatibility_date: '2026-02-24',
        vars: { MODE: 'production', SHARED: '1' },
        routes: [{ pattern: 'shop.example.com', custom_domain: true }],
        triggers: { crons: ['0 * * * *'] },
        addresses: ['hello@example.com'],
        send_email: [{ name: 'SEND_EMAIL' }],
        workers_dev: true,
        env: { staging: {} },
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'shop-db',
            database_id: '52b3bbc7-c473-4b26-9486-1345f5de61c4',
            migrations_dir: './db/migrations',
          },
        ],
        kv_namespaces: [
          { binding: 'ISR_CACHE', id: '7c07b54c9f2a4d1e8b3f6a0c153aa11a' },
          { binding: 'FLAGS', id: '3f9a1c2d4e5b6a7c8d9e0f1a2b3c4d5e' },
        ],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'shop-storage' }],
        durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room' }] },
        services: [
          { binding: 'AUTH', service: 'auth' },
          { binding: 'BILLING', service: 'billing' },
        ],
        observability: { enabled: true },
        tail_consumers: [{ service: 'production-logs' }],
        previews: {
          vars: { MODE: 'preview' },
          kv_namespaces: [{ binding: 'FLAGS', id: '11111111222233334444555555555555' }],
          services: [{ binding: 'BILLING', service: 'billing-staging' }],
          observability: { enabled: false },
        },
      }),
    });

    const path = writeCloudflarePreviewConfig({
      root,
      productionConfigPath: join(root, 'wrangler.jsonc'),
      workerName: 'connected',
      desired,
    });

    expect(path).toBe(join(root, PREVIEW_CLOUDFLARE_FILE));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      name: 'connected',
      account_id: 'acc',
      compatibility_date: '2026-02-24',
      vars: { MODE: 'preview', SHARED: '1' },
      d1_databases: [
        { binding: 'DB', database_name: 'shop-db-preview', migrations_dir: './db/migrations' },
      ],
      kv_namespaces: [{ binding: 'FLAGS', id: '11111111222233334444555555555555' }],
      durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room' }] },
      services: [
        { binding: 'AUTH', service: 'auth' },
        { binding: 'BILLING', service: 'billing-staging' },
      ],
      observability: { enabled: false },
    });
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(
      `node_modules\n${PREVIEW_CLOUDFLARE_FILE}\n`,
    );
  });

  it('replaces Durable Object, rate limit and email bindings by name', () => {
    const root = makeRoot({
      'wrangler.jsonc': JSON.stringify({
        name: 'shop',
        durable_objects: {
          bindings: [
            { name: 'ROOM', class_name: 'Room' },
            { name: 'CHAT', class_name: 'Chat', script_name: 'chat' },
          ],
        },
        ratelimits: [
          { name: 'RL', namespace_id: '1001', simple: { limit: 10, period: 60 } },
          { name: 'RL2', namespace_id: '1002', simple: { limit: 10, period: 60 } },
        ],
        send_email: [{ name: 'SEND_EMAIL' }],
        previews: {
          durable_objects: {
            bindings: [{ name: 'CHAT', class_name: 'Chat', script_name: 'chat-staging' }],
          },
          ratelimits: [
            { name: 'RL2', namespace_id: '2002', simple: { limit: 5, period: 60 } },
            { name: 'RL', namespace_id: '2001', simple: { limit: 10, period: 60 } },
          ],
          send_email: [{ name: 'SEND_EMAIL', allowed_destination_addresses: ['qa@example.com'] }],
        },
      }),
    });

    const config = JSON.parse(
      readFileSync(
        writeCloudflarePreviewConfig({
          root,
          productionConfigPath: join(root, 'wrangler.jsonc'),
          workerName: 'shop',
          desired: { kvNamespaces: [], queues: [] },
        }),
        'utf8',
      ),
    );

    expect(config.durable_objects).toEqual({
      bindings: [
        { name: 'ROOM', class_name: 'Room' },
        { name: 'CHAT', class_name: 'Chat', script_name: 'chat-staging' },
      ],
    });
    expect(config.ratelimits).toEqual([
      { name: 'RL2', namespace_id: '2002', simple: { limit: 5, period: 60 } },
      { name: 'RL', namespace_id: '2001', simple: { limit: 10, period: 60 } },
    ]);
    expect(config.send_email).toEqual([
      { name: 'SEND_EMAIL', allowed_destination_addresses: ['qa@example.com'] },
    ]);
  });

  it('stops on rate limits that share a production namespace', () => {
    const root = makeRoot({
      'wrangler.jsonc': JSON.stringify({
        ratelimits: [
          { name: 'RL', namespace_id: 1001, simple: { limit: 10, period: 60 } },
          { name: 'RL2', namespace_id: '1002', simple: { limit: 10, period: 60 } },
        ],
        previews: {
          ratelimits: [
            { name: 'RL2', namespace_id: '2002', simple: { limit: 10, period: 60 } },
            { name: 'SEARCH', namespace_id: '1001', simple: { limit: 10, period: 60 } },
          ],
        },
      }),
    });

    expect(() =>
      writeCloudflarePreviewConfig({
        root,
        productionConfigPath: join(root, 'wrangler.jsonc'),
        workerName: 'shop',
        desired: { kvNamespaces: [], queues: [] },
      }),
    ).toThrow(
      [
        'deploy: Previews cannot use these production resources:',
        '  • RL (rate limit namespace 1001)',
        '  • SEARCH (rate limit namespace 1001)',
        'Void creates Preview resources only for the database, KV namespaces and storage bucket it infers.',
        'Add an entry with the same binding to `cloudflare.previews` in void.config.ts, or remove the binding, then rerun.',
        'Give each Preview rate limit its own namespace_id so Previews do not use up production limits.',
      ].join('\n'),
    );
  });

  it('stops on production resources without a Preview entry', () => {
    const root = makeRoot({
      'wrangler.jsonc': JSON.stringify({
        r2_buckets: [{ binding: 'ARCHIVE', bucket_name: 'archive' }],
        vectorize: [{ binding: 'SEARCH', index_name: 'search' }],
        workflows: [{ binding: 'CHECKOUT', name: 'checkout', class_name: 'Checkout' }],
        secrets_store_secrets: [{ binding: 'STRIPE', store_id: 'store', secret_name: 'stripe' }],
        queues: { producers: [{ binding: 'JOBS', queue: 'jobs' }] },
      }),
    });

    expect(() =>
      writeCloudflarePreviewConfig({
        root,
        productionConfigPath: join(root, 'wrangler.jsonc'),
        workerName: 'shop',
        desired,
      }),
    ).toThrow(
      [
        'deploy: Previews cannot use these production resources:',
        '  • ARCHIVE (R2 bucket)',
        '  • SEARCH (Vectorize index)',
        '  • CHECKOUT (Workflow)',
        '  • STRIPE (Secrets Store secret)',
        '  • queues (Queues)',
      ].join('\n'),
    );
  });
});

describe('Preview Worker', () => {
  function fakeApi(
    baseConfigNames: Array<string> | null,
    previewSecrets: Array<string> | null = null,
  ): {
    api: CloudflarePreviewWorkerApi;
    calls: Array<unknown>;
  } {
    const calls: Array<unknown> = [];
    return {
      calls,
      api: {
        readWorker: async () =>
          baseConfigNames ? { baseConfigNames: new Set(baseConfigNames) } : null,
        putBaseConfigSecrets: async (_target, secrets) => {
          calls.push(['secrets', Object.keys(secrets), Object.values(secrets)[0]?.length]);
        },
        readPreviewSecrets: async (_target, previewName) => {
          calls.push(['read preview', previewName]);
          return previewSecrets ? new Set(previewSecrets) : null;
        },
        patchPreviewSecrets: async (_target, previewName, secrets) => {
          calls.push(['preview secrets', previewName, Object.keys(secrets)]);
          return true;
        },
      },
    };
  }
  const target = { accountId: 'acc', workerName: 'shop' };
  const previewName = 'pr-42';
  const noSchema = { hasSchema: false, absentRequired: [], invalidKeys: [] };

  it('stops when the Worker has no production deployment', async () => {
    const { api, calls } = fakeApi(null);
    await expect(
      prepareCloudflarePreviewWorker({
        api,
        target,
        previewName,
        authEnabled: true,
        envContext: noSchema,
        info: () => {},
      }),
    ).rejects.toThrow('Deploy production first: void deploy --platform cloudflare');
    expect(calls).toEqual([]);
  });

  it('generates the Better Auth secret for Previews', async () => {
    const { api, calls } = fakeApi([]);
    const info = vi.fn();
    await prepareCloudflarePreviewWorker({
      api,
      target,
      previewName,
      authEnabled: true,
      envContext: noSchema,
      info,
    });
    expect(calls).toEqual([
      ['read preview', previewName],
      ['secrets', ['BETTER_AUTH_SECRET'], 64],
    ]);
    expect(info).toHaveBeenCalledWith('Generated BETTER_AUTH_SECRET for Previews.');
  });

  it('keeps an existing Better Auth secret', async () => {
    const { api, calls } = fakeApi(['BETTER_AUTH_SECRET']);
    await prepareCloudflarePreviewWorker({
      api,
      target,
      previewName,
      authEnabled: true,
      envContext: noSchema,
      info: () => {},
    });
    expect(calls).toEqual([['read preview', previewName]]);
  });

  it('names missing secrets and how to set them', async () => {
    const { api } = fakeApi(['API_KEY']);
    const result = prepareCloudflarePreviewWorker({
      api,
      target,
      previewName,
      authEnabled: false,
      envContext: { hasSchema: true, absentRequired: ['STRIPE_KEY', 'API_KEY'], invalidKeys: [] },
      info: () => {},
    });
    await expect(result).rejects.toBeInstanceOf(SelfHostEnvValidationError);
    await expect(result).rejects.toThrow(
      [
        'deploy: these required secrets are not set for Previews:',
        '  • STRIPE_KEY',
        'Set each one for Previews, then rerun:',
        '  void secret put STRIPE_KEY --preview',
      ].join('\n'),
    );
  });

  it('checks an existing Preview against its own secrets', async () => {
    const { api, calls } = fakeApi(['BETTER_AUTH_SECRET', 'STRIPE_KEY'], ['API_KEY']);
    const info = vi.fn();
    const result = prepareCloudflarePreviewWorker({
      api,
      target,
      previewName,
      authEnabled: true,
      envContext: { hasSchema: true, absentRequired: ['STRIPE_KEY', 'API_KEY'], invalidKeys: [] },
      info,
    });
    await expect(result).rejects.toThrow(
      [
        'deploy: these required secrets are not set for the Preview "pr-42":',
        '  • STRIPE_KEY',
        'Set each one for Previews, then rerun:',
        '  void secret put STRIPE_KEY --preview --name pr-42',
      ].join('\n'),
    );
    expect(calls).toEqual([
      ['read preview', previewName],
      ['preview secrets', previewName, ['BETTER_AUTH_SECRET']],
    ]);
    expect(info).toHaveBeenCalledWith('Generated BETTER_AUTH_SECRET for the Preview "pr-42".');
  });
});

describe('createCloudflarePreviewWorkerApi', () => {
  it('reads and updates the Worker through the Workers API', async () => {
    const requests: Array<{ url: string; method: string; headers: unknown; body?: unknown }> = [];
    const responses = [
      Response.json({ success: false, errors: [{ code: 10_007 }] }, { status: 404 }),
      Response.json({
        success: true,
        result: { previews_base_config: { env: { API_KEY: { type: 'secret_text' } } } },
      }),
      Response.json({ success: true, result: {} }),
    ];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({
        url,
        method: init.method!,
        headers: init.headers,
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      return responses.shift()!;
    });
    const api = createCloudflarePreviewWorkerApi({
      apiBaseUrl: 'https://api.example/client/v4/',
      getToken: async () => 'token',
    });
    const target = { accountId: 'acc', workerName: 'shop' };

    expect(await api.readWorker(target)).toBeNull();
    expect(await api.readWorker(target)).toEqual({ baseConfigNames: new Set(['API_KEY']) });
    await api.putBaseConfigSecrets(target, { BETTER_AUTH_SECRET: 'secret' });

    expect(requests.map(({ url, method }) => `${method} ${url}`)).toEqual([
      'GET https://api.example/client/v4/accounts/acc/workers/workers/shop',
      'GET https://api.example/client/v4/accounts/acc/workers/workers/shop',
      'PATCH https://api.example/client/v4/accounts/acc/workers/workers/shop',
    ]);
    expect(requests[0].headers).toMatchObject({ Authorization: 'Bearer token' });
    expect(requests[2].headers).toMatchObject({
      'Content-Type': 'application/merge-patch+json',
    });
    expect(requests[2].body).toEqual({
      previews_base_config: {
        env: { BETTER_AUTH_SECRET: { type: 'secret_text', text: 'secret' } },
      },
    });
  });

  it('names the token permission Cloudflare denied', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ success: false }, { status: 403 }));
    const api = createCloudflarePreviewWorkerApi({
      apiBaseUrl: 'https://api.example/client/v4',
      getToken: async () => 'token',
    });
    await expect(api.readWorker({ accountId: 'acc', workerName: 'shop' })).rejects.toThrow(
      'Give the API token Account / Workers Scripts: Edit, then rerun.',
    );
  });

  it('lists and deletes Preview base config secrets', async () => {
    const requests: Array<{ method: string; body?: unknown }> = [];
    const responses = [
      Response.json({
        success: true,
        result: {
          previews_base_config: {
            env: {
              STRIPE_KEY: { type: 'secret_text' },
              API_KEY: { type: 'secret_text' },
              MODE: { type: 'plain_text', text: 'preview' },
            },
          },
        },
      }),
      Response.json({ success: true, result: {} }),
    ];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      requests.push({
        method: init.method!,
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      return responses.shift()!;
    });
    const api = createCloudflarePreviewWorkerApi({
      apiBaseUrl: 'https://api.example/client/v4',
      getToken: async () => 'token',
    });
    const target = { accountId: 'acc', workerName: 'shop' };

    expect(await api.listBaseConfigSecrets(target)).toEqual(['API_KEY', 'STRIPE_KEY']);
    await api.deleteBaseConfigSecret(target, 'API_KEY');

    expect(requests).toEqual([
      { method: 'GET' },
      { method: 'PATCH', body: { previews_base_config: { env: { API_KEY: null } } } },
    ]);
  });

  it('reads and updates the secrets of a Preview deployment', async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    const responses = [
      Response.json({
        success: true,
        result: {
          env: {
            STRIPE_KEY: { type: 'secret_text' },
            MODE: { type: 'plain_text', text: 'preview' },
          },
        },
      }),
      Response.json({ success: false, errors: [{ code: 10_025 }] }, { status: 404 }),
      Response.json({ success: true, result: {} }),
      Response.json({ success: false, errors: [{ code: 10_032 }] }, { status: 400 }),
    ];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({
        url,
        method: init.method!,
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      return responses.shift()!;
    });
    const api = createCloudflarePreviewWorkerApi({
      apiBaseUrl: 'https://api.example/client/v4',
      getToken: async () => 'token',
    });
    const target = { accountId: 'acc', workerName: 'shop' };

    expect(await api.readPreviewSecrets(target, 'pr-42')).toEqual(new Set(['STRIPE_KEY']));
    expect(await api.readPreviewSecrets(target, 'gone')).toBeNull();
    expect(await api.patchPreviewSecrets(target, 'pr-42', { STRIPE_KEY: 'sk', OLD: null })).toBe(
      true,
    );
    expect(await api.patchPreviewSecrets(target, 'empty', { STRIPE_KEY: 'sk' })).toBe(false);

    const deployment =
      'https://api.example/client/v4/accounts/acc/workers/workers/shop/previews/pr-42/deployments/latest';
    expect(requests[0]).toEqual({ url: deployment, method: 'GET' });
    expect(requests[2]).toEqual({
      url: deployment,
      method: 'PATCH',
      body: { env: { STRIPE_KEY: { type: 'secret_text', text: 'sk' }, OLD: null } },
    });
  });
});

describe('Preview Build Output', () => {
  async function buildOutput(): Promise<string> {
    const root = makeRoot();
    await writeRootConfig({
      root,
      settings: { accountId: 'acc' },
      buildContext: { isPreview: false, mode: 'production' },
      producer: { name: 'void', version: '1' },
    });
    await writeWorkerConfig({
      root,
      config: { name: 'shop', compatibilityDate: '2026-02-24' },
      manifest: {
        type: 'complete',
        mainModule: 'index.js',
        modules: { 'index.js': { type: 'esm' } },
      },
    });
    const bundle = getWorkerBundleDir(root, 'default');
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, 'index.js'), 'export default {};');
    return root;
  }

  it('marks a Build Output as a Preview build', async () => {
    const directory = await buildOutput();
    await markCfBuildOutputAsPreview(directory);
    expect((await readBuildOutput(directory)).rootConfig).toEqual({
      producer: { name: 'void', version: '1' },
      settings: { accountId: 'acc' },
      buildContext: { isPreview: true, mode: 'production' },
    });
  });
});

describe('createCloudflarePreviewSecretStore', () => {
  const context = {
    accountId: 'acc',
    apiBaseUrl: 'https://api.example/client/v4',
    configPath: '/app/wrangler.jsonc',
    workerName: 'shop',
    runWrangler: () => {
      throw new Error('unexpected Cloudflare command');
    },
  };

  function fakeSecretApi(
    existing: Array<string> | null,
    previewSecrets: Array<string> | null = null,
  ) {
    const calls: Array<string> = [];
    const names = existing;
    return {
      calls,
      api: {
        listBaseConfigSecrets: async () => {
          calls.push('list');
          return names;
        },
        putBaseConfigSecrets: async (
          _target: unknown,
          secrets: Readonly<Record<string, string>>,
        ) => {
          calls.push(`put ${Object.keys(secrets).join(',')}`);
        },
        deleteBaseConfigSecret: async (_target: unknown, name: string) => {
          calls.push(`delete ${name}`);
        },
        readPreviewSecrets: async (_target: unknown, previewName: string) => {
          calls.push(`read ${previewName}`);
          return previewSecrets ? new Set(previewSecrets) : null;
        },
        patchPreviewSecrets: async (
          _target: unknown,
          previewName: string,
          secrets: Readonly<Record<string, string | null>>,
        ) => {
          calls.push(`patch ${previewName} ${JSON.stringify(secrets)}`);
          return previewSecrets !== null;
        },
      },
    };
  }

  it('refuses to set a Preview secret before production exists', async () => {
    const { api, calls } = fakeSecretApi(null);
    const store = createCloudflarePreviewSecretStore(context, undefined, api);

    await expect(store.put({ STRIPE_KEY: 'sk' })).rejects.toThrow(
      'Deploy production first: void deploy --platform cloudflare',
    );
    expect(calls).toEqual(['list']);
  });

  it('lists no secrets for a missing Worker and refuses to delete an unset one', async () => {
    const { api, calls } = fakeSecretApi(null);
    const store = createCloudflarePreviewSecretStore(context, undefined, api);

    expect(await store.list()).toEqual([]);
    await expect(store.delete('STRIPE_KEY')).rejects.toThrow(
      'secret: STRIPE_KEY is not set for Previews of "shop".',
    );
    expect(calls).toEqual(['list', 'list']);
  });

  it('deletes a Preview secret', async () => {
    const { api, calls } = fakeSecretApi(['STRIPE_KEY']);
    await createCloudflarePreviewSecretStore(context, undefined, api).delete('STRIPE_KEY');
    expect(calls).toEqual(['list', 'delete STRIPE_KEY']);
  });

  it('also updates the named Preview', async () => {
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    const { api, calls } = fakeSecretApi(['STRIPE_KEY'], ['STRIPE_KEY']);
    const store = createCloudflarePreviewSecretStore(context, 'pr-42', api);

    await store.put({ API_KEY: 'key' });
    await store.delete('STRIPE_KEY');

    expect(calls).toEqual([
      'list',
      'put API_KEY',
      'patch pr-42 {"API_KEY":"key"}',
      'list',
      'read pr-42',
      'delete STRIPE_KEY',
      'patch pr-42 {"STRIPE_KEY":null}',
    ]);
    expect(info).toHaveBeenCalledWith('Updated the Preview "pr-42".');
  });

  it('lists the secrets of a named Preview and warns when it has no deployment', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const named = 'pr-42';
    const deployed = fakeSecretApi(['STRIPE_KEY'], ['STRIPE_KEY', 'API_KEY']);
    expect(await createCloudflarePreviewSecretStore(context, named, deployed.api).list()).toEqual([
      'API_KEY',
      'STRIPE_KEY',
    ]);

    const empty = fakeSecretApi([]);
    const store = createCloudflarePreviewSecretStore(context, named, empty.api);
    await expect(store.list()).rejects.toThrow(
      'secret: the Preview "pr-42" of "shop" has no deployment.',
    );
    await store.put({ STRIPE_KEY: 'sk' });
    expect(warn).toHaveBeenCalledWith(
      'The Preview "pr-42" has no deployment; it gets the change when created.',
    );
  });
});
