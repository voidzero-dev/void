import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aiLoggingKey } from '@void/platform/ai-logging';
import { ProxyKeyring } from '@void/platform/platform-key';
import { deriveAiUsageTag } from '@voidcloud/api/proxy-token';
import { rolldown } from 'rolldown';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

type LocalRuntime = {
  dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
  dispose(): Promise<void>;
  getKVNamespace(binding: string, worker: string): Promise<LocalKV>;
};

type LocalKV = {
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
};

const PROJECT_ID = 'proj_abc123def456';
const BLOCKED_PROJECT_ID = 'proj_blocked12345';
const ROOT = 'workers-ai-test-secret';
const PLATFORM_PROXY_KEY = await ProxyKeyring.serialize(ROOT);

let runtime: LocalRuntime;

// Stands in for the account's Workers AI binding and echoes what the proxy sends it.
const fakeAi = `
  import { WorkerEntrypoint } from 'cloudflare:workers';
  export class FakeAi extends WorkerEntrypoint {
    run(model, inputs, options) {
      return { model, inputs, options };
    }
    models(params) {
      return [{ name: '@cf/meta/llama', params }];
    }
    websearch(request) {
      return Response.json(request);
    }
  }
  export default { fetch: () => new Response('ai') };
`;

// The tenant Worker calls the proxy's entrypoint over a service binding with props, as an
// uploaded app does with its own binding name.
const app = `
  export default {
    async fetch(request, env) {
      const url = new URL(request.url);
      const ai = env[url.searchParams.get('binding') ?? 'MODELS'];
      try {
        if (url.pathname === '/run') {
          return Response.json(
            await ai.run('@cf/meta/llama', { prompt: 'hi' }, {
              gateway: { id: 'tenant-gateway', metadata: { projectId: 'proj_other' }, cacheKey: 'k' },
            }),
          );
        }
        if (url.pathname === '/models') {
          return Response.json(await ai.models({ task: 'Text Generation' }));
        }
        if (url.pathname === '/websearch') {
          const response = await ai.websearch({
            gatewayId: 'operator-gateway', byokAlias: 'operator-key',
            query: 'void', provider: 'exa', limit: 3,
          });
          return Response.json(await response.json());
        }
        if (url.pathname === '/gateway') {
          await ai.gateway('mine');
        }
      } catch (error) {
        return new Response(String(error?.message ?? error), { status: 500 });
      }
      return new Response('not found', { status: 404 });
    },
  };
`;

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const miniflarePath = createRequire(require.resolve('wrangler')).resolve('miniflare');
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(miniflarePath).href
  )) as {
    Miniflare: new (options: Record<string, unknown>) => LocalRuntime;
    convertV4MiniflareOptions(options: Record<string, unknown>): Record<string, unknown>;
  };
  const workersAiPath = fileURLToPath(new URL('../../src/workers-ai.ts', import.meta.url));
  const build = await rolldown({
    input: 'virtual:workers-ai-proxy',
    external: [/^cloudflare:/],
    plugins: [
      {
        name: 'workers-ai-proxy',
        resolveId: (id) => (id === 'virtual:workers-ai-proxy' ? id : undefined),
        load: (id) =>
          id === 'virtual:workers-ai-proxy'
            ? `export { WorkersAi } from ${JSON.stringify(workersAiPath)};
               export default { fetch: () => new Response('proxy') };`
            : undefined,
      },
    ],
  });
  try {
    const { output } = await build.generate({ format: 'esm' });
    const entry = output.find((chunk) => chunk.type === 'chunk' && chunk.isEntry);
    if (!entry || entry.type !== 'chunk') {
      throw new Error('Workers AI proxy test bundle is missing');
    }
    const worker = (options: Record<string, unknown>) => ({
      modules: true,
      compatibilityDate: '2026-03-24',
      ...options,
    });
    const proxy = (name: string, capabilities?: string) =>
      worker({
        name,
        script: entry.code,
        bindings: {
          PLATFORM_PROXY_KEY,
          // An installed platform has both, and hosted Void Cloud neither.
          ...(capabilities
            ? { PLATFORM_CAPABILITIES: capabilities, PLATFORM_INSTALLATION_ID: 'team' }
            : {}),
        },
        kvNamespaces: { ROUTING: 'routing' },
        serviceBindings: { AI: { name: 'fake-ai', entrypoint: 'FakeAi' } },
      });
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          worker({
            name: 'app',
            script: app,
            serviceBindings: {
              MODELS: { name: 'proxy', entrypoint: 'WorkersAi', props: { projectId: PROJECT_ID } },
              SEARCH: {
                name: 'proxy-web-search',
                entrypoint: 'WorkersAi',
                props: { projectId: PROJECT_ID },
              },
              SEARCH_OFF: {
                name: 'proxy-search-off',
                entrypoint: 'WorkersAi',
                props: { projectId: PROJECT_ID },
              },
              ANONYMOUS: { name: 'proxy', entrypoint: 'WorkersAi' },
              BLOCKED: {
                name: 'proxy',
                entrypoint: 'WorkersAi',
                props: { projectId: BLOCKED_PROJECT_ID },
              },
              AI_OFF: {
                name: 'proxy-ai-off',
                entrypoint: 'WorkersAi',
                props: { projectId: PROJECT_ID },
              },
            },
          }),
          proxy('proxy'),
          proxy('proxy-ai-off', JSON.stringify({ ai: false })),
          proxy('proxy-search-off', JSON.stringify({ ai: true })),
          proxy('proxy-web-search', JSON.stringify({ ai: true, webSearch: true })),
          worker({ name: 'fake-ai', script: fakeAi }),
        ],
      }),
    );
    const routing = await runtime.getKVNamespace('ROUTING', 'proxy');
    await routing.put(`ai-block:${BLOCKED_PROJECT_ID}`, '1');
  } finally {
    await build.close();
  }
}, 60_000);

afterAll(async () => {
  await runtime?.dispose();
});

function call(path: string, binding = 'MODELS') {
  return runtime.dispatchFetch(`http://app.test${path}?binding=${binding}`);
}

describe('Workers AI proxy entrypoint over RPC', () => {
  it('runs the model through the platform gateway with the project usage tag', async () => {
    const response = await call('/run');
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as {
      model: string;
      inputs: unknown;
      options: { gateway: Record<string, unknown> };
    };
    expect(body.model).toBe('@cf/meta/llama');
    expect(body.inputs).toEqual({ prompt: 'hi' });
    // The tenant cannot pick the gateway or its usage metadata, and its cache key stays in
    // its own project.
    expect(body.options.gateway).toEqual({
      id: 'void',
      metadata: { projectId: await deriveAiUsageTag(ProxyKeyring.fromRoot(ROOT), PROJECT_ID) },
      cacheKey: `${PROJECT_ID}:k`,
    });
  });

  it('lists models', async () => {
    const response = await call('/models');
    expect(await response.json()).toEqual([
      { name: '@cf/meta/llama', params: { task: 'Text Generation' } },
    ]);
  });

  it('refuses a binding without a project identity', async () => {
    const response = await call('/run', 'ANONYMOUS');
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('no valid project identity');
  });

  it('refuses a project over its monthly AI limit', async () => {
    const response = await call('/run', 'BLOCKED');
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('AI usage limit exceeded');
  });

  it('refuses calls when the platform disables AI', async () => {
    const response = await call('/run', 'AI_OFF');
    expect(response.status).toBe(500);
    expect(await response.text()).toContain(
      'AI is off on this platform. A platform administrator can turn it on with',
    );
  });

  it('searches the web through the platform gateway, never one the app names', async () => {
    const response = await call('/websearch', 'SEARCH');
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      gatewayId: 'void',
      query: 'void',
      provider: 'exa',
      limit: 3,
    });
  });

  // Cloudflare logs the query even when `cf-aig-collect-log` is false.
  it.each(['off', 'metadata'])('refuses a search when AI logging is %s', async (mode) => {
    const routing = await runtime.getKVNamespace('ROUTING', 'proxy');
    await routing.put(aiLoggingKey(PROJECT_ID), mode);
    try {
      const response = await call('/websearch', 'SEARCH');
      expect(response.status).toBe(500);
      expect(await response.text()).toContain(`Its AI logging setting is "${mode}"`);
    } finally {
      await routing.delete(aiLoggingKey(PROJECT_ID));
    }
  });

  // Hosted Void Cloud sets no capabilities, like the `MODELS` proxy here.
  it('refuses websearch() until the platform enables it', async () => {
    const hosted = await call('/websearch');
    expect(hosted.status).toBe(500);
    expect(await hosted.text()).toContain('This Void platform does not enable Web Search.');
    const installed = await call('/websearch', 'SEARCH_OFF');
    expect(installed.status).toBe(500);
    expect(await installed.text()).toContain('`void platform feature web-search on`');
  });

  it('refuses gateway() with a pointer to direct Cloudflare deploys', async () => {
    const response = await call('/gateway');
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('gateway() is not available on Void platform deploys');
  });
});
