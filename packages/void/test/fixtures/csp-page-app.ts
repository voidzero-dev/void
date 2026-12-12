import { PAGES_PROTOCOL_VERSION } from '@void/edge';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { assert, expect } from 'vite-plus/test';
import { defer } from '../../src/pages/defer.ts';
import { createClientAssetTags } from '../../src/runtime/routing/assets.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';
import type { RoutingRuntime } from '../../src/runtime/routing/index.ts';
import { createPageGetHandler } from '../../src/runtime/routing/pages.ts';
import type { PageRouteOptions } from '../../src/runtime/routing/pages.ts';

// Importing the types of hono/secure-headers adds `secureHeadersNonce` to Hono's
// ContextVariableMap across the whole type program, which changes what defineHandler
// infers in other type tests. Load the module without them.
type SecureHeaders = {
  NONCE: unknown;
  secureHeaders: (options: {
    contentSecurityPolicy: Record<string, Array<unknown>>;
  }) => MiddlewareHandler;
};
const SECURE_HEADERS = 'hono/secure-headers';
const { NONCE, secureHeaders } = (await import(SECURE_HEADERS)) as SecureHeaders;

const STRICT_CSP = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", NONCE],
  styleSrc: ["'self'", NONCE],
};

/** A Hono app with a strict nonce CSP from `secureHeaders`, as an app would write it. */
export function createCspApp(): { app: Hono; routing: RoutingRuntime } {
  const app = new Hono();
  const routing = createRoutingRuntime(app, { nodeTarget: true });
  app.use(routing.contextMiddleware);
  app.use(secureHeaders({ contentSecurityPolicy: STRICT_CSP }));
  return { app, routing };
}

export function cspNonce(response: Response): string {
  const nonce = /'nonce-([^']+)'/.exec(response.headers.get('content-security-policy') ?? '')?.[1];
  assert(nonce, 'Expected a nonce in the CSP header.');
  return nonce;
}

/**
 * Every tag the CSP governs carries the nonce: inline and module scripts,
 * styles, module preloads and Vite's csp-nonce meta. JSON data blocks never
 * run, so they need none. The nonce appears nowhere else, such as page data.
 */
export function expectNonced(html: string, nonce: string): void {
  const tags = [...html.matchAll(/<(script|style|link|meta)\b[^>]*>/gi)].flatMap(([tag]) =>
    !/type="application\/json"/.test(tag) &&
    (!/^<(link|meta)/i.test(tag) || /modulepreload|csp-nonce/.test(tag))
      ? [tag]
      : [],
  );
  expect(tags.length).toBeGreaterThan(0);
  for (const tag of tags) {
    expect(tag).toContain(`nonce="${nonce}"`);
  }
  expect(html.replaceAll(`nonce="${nonce}"`, '')).not.toContain(nonce);
}

type PageRender = PageRouteOptions['render'];

/**
 * Requests a page through the route the routing compiler generates, with a
 * deferred prop and a head script that passes the nonce itself. `dev` uses the
 * dev asset tags (Vite client, dev CSS) in place of a build manifest.
 */
export async function requestCspPage(
  render: PageRender,
  dev: boolean,
): Promise<{ html: string; nonce: string }> {
  const { app } = createCspApp();
  const assets = createClientAssetTags(
    {
      entryId: 'client.ts',
      entryUrl: '/@id/__x00__virtual:void-pages-client',
      kind: 'pages',
      dev,
      pageCssKeys: { index: ['pages/index.tsx'] },
      devCss: async () => [{ url: '/pages/index.css', css: 'h1{color:red}' }],
    },
    async () =>
      dev
        ? null
        : {
            'client.ts': { file: 'assets/client.js', imports: ['pages/index.tsx'] },
            'pages/index.tsx': { file: 'assets/index.js', css: ['assets/index.css'] },
          },
  );
  app.get(
    '/',
    createPageGetHandler({
      componentId: 'index',
      load: async () => ({
        loader: () => ({ title: 'Hello', later: defer(async () => 'done') }),
        head: (c) => ({
          script: [{ innerHTML: 'window.__head = 1', nonce: c.var.secureHeadersNonce as string }],
        }),
      }),
      render,
      assets,
      headConfig: null,
      renderOptions: { dev },
    }),
  );

  const response = await app.request('/');
  expect(response.status).toBe(200);
  const nonce = cspNonce(response);
  // The app's header stays as secureHeaders wrote it, with one nonce per directive.
  expect(response.headers.get('content-security-policy')?.match(/'nonce-/g)).toHaveLength(2);
  const html = await response.text();
  expect(html).toContain('__resolveDeferred');

  const navigation = await app.request('/', {
    headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
  });
  expect(navigation.headers.get('X-VoidPages')).toBe('true');
  const json = await navigation.text();
  expect(json).toContain('window.__head = 1');
  expect(json).not.toContain(cspNonce(navigation));

  return { html, nonce };
}
