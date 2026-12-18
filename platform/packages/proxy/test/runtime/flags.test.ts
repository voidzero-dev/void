import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProxyKeyring } from '@void/platform/platform-key';
import { rolldown } from 'rolldown';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';

type LocalRuntime = {
  dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
  dispose(): Promise<void>;
};

const PLATFORM_PROXY_KEY = await ProxyKeyring.serialize('test-secret-key');
// The API decides bearers; this one stands for a session with deploy access.
const SESSION_TOKEN = `void_s_${'A'.repeat(43)}`;
const projectId = 'proj_000000000001';

let runtime: LocalRuntime;
let flagshipAnswer: () => Response;

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const miniflarePath = createRequire(require.resolve('wrangler')).resolve('miniflare');
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(miniflarePath).href
  )) as {
    Miniflare: new (options: Record<string, unknown>) => LocalRuntime;
    convertV4MiniflareOptions(options: Record<string, unknown>): Record<string, unknown>;
  };
  const build = await rolldown({
    input: fileURLToPath(new URL('../../src/index.ts', import.meta.url)),
    external: [/^cloudflare:/],
  });
  try {
    const { output } = await build.generate({ format: 'esm' });
    const entry = output.find((chunk) => chunk.type === 'chunk' && chunk.isEntry);
    if (!entry || entry.type !== 'chunk') {
      throw new Error('Proxy test bundle is missing');
    }
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        // The proxy Worker's settings in wrangler.jsonc and the installer's worker config.
        compatibilityDate: '2026-03-24',
        compatibilityFlags: ['nodejs_compat'],
        script: entry.code,
        bindings: {
          PLATFORM_PROXY_KEY,
          CF_ACCOUNT_ID: 'test-account-id',
          CF_API_TOKEN: 'test-api-token',
          PLATFORM_CAPABILITIES: '{"flagship":true}',
        },
        serviceBindings: {
          API: (request: Request) =>
            new URL(request.url).pathname === '/internal/authorize-proxy'
              ? Response.json({ principal: 'session' })
              : Response.json({ cf_id: 'flags-app' }),
        },
        outboundService: () => flagshipAnswer(),
      }),
    );
  } finally {
    await build.close();
  }
}, 60_000);

afterAll(async () => {
  await runtime?.dispose();
});

it('calls the Flagship API in the Workers runtime and fails on a redirect', async () => {
  const evaluate = () =>
    runtime.dispatchFetch('https://proxy.test/flags/evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${SESSION_TOKEN}` },
      body: JSON.stringify({ projectId, flagKey: 'probe' }),
    });

  flagshipAnswer = () =>
    Response.json({ flagKey: 'probe', value: true, variant: 'on', reason: 'STATIC' });
  expect(await (await evaluate()).json()).toEqual({ value: true });

  flagshipAnswer = () =>
    new Response(null, { status: 302, headers: { Location: 'https://example.com/evaluate' } });
  const redirected = await evaluate();
  expect(redirected.status).toBe(502);
  expect(await redirected.json()).toEqual({ error: 'Flag evaluation failed', status: 302 });
});
