import { PAGES_PROTOCOL_VERSION } from '@void/edge';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { NONCE, secureHeaders } from 'hono/secure-headers';
import { assert, expect } from 'vite-plus/test';
import { defer } from '../../src/pages/defer.ts';
import { setPageNonce } from '../../src/pages/page-nonce.ts';
import { defineMiddleware } from '../../src/runtime/handler/index.ts';
import { openRequest } from '../../src/runtime/request-scope.ts';
import { createClientAssetTags } from '../../src/runtime/routing/assets.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';
import type { RoutingRuntime } from '../../src/runtime/routing/index.ts';
import { createPageGetHandler } from '../../src/runtime/routing/pages.ts';
import type { PageRouteOptions } from '../../src/runtime/routing/pages.ts';

const STRICT_CSP = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", NONCE],
  styleSrc: ["'self'", NONCE],
};

/**
 * The docs' example for an app that writes its own CSP header. `scriptsOnly`
 * lists the nonce for scripts and keeps styles to `'self'`.
 */
const customCsp = (scriptsOnly: boolean) =>
  defineMiddleware(async (c, next) => {
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    c.set('secureHeadersNonce', nonce);
    const style = scriptsOnly ? "'self'" : `'self' 'nonce-${nonce}'`;
    c.header(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src ${style}`,
    );
    await next();
  }) as MiddlewareHandler;

export type CspSource = 'secureHeaders' | 'custom' | 'custom-scripts-only';

/**
 * A Hono app with a strict nonce CSP, as an app would write it: from
 * `secureHeaders`, or from its own middleware that sets the same context key.
 */
export function createCspApp(source: CspSource = 'secureHeaders'): {
  app: Hono;
  routing: RoutingRuntime;
} {
  const app = new Hono();
  const routing = createRoutingRuntime(app, { nodeTarget: true });
  app.use(routing.contextMiddleware);
  // It opens the request, as in a generated app, where useNonce() reads the page's nonce.
  app.use(routing.requestMiddleware);
  app.use(
    source === 'secureHeaders'
      ? secureHeaders({ contentSecurityPolicy: STRICT_CSP })
      : customCsp(source === 'custom-scripts-only'),
  );
  return { app, routing };
}

/**
 * Runs `render` as the page protocol does: inside a request, with the page's nonce in the
 * request store, where `useNonce()` reads it on the server.
 */
export function renderInPageRequest<T>(nonce: string, render: () => Promise<T>): Promise<T> {
  return openRequest(() => {
    setPageNonce(nonce);
    return render();
  }, true);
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
  source?: CspSource,
): Promise<{ html: string; nonce: string; csp: string }> {
  const { app } = createCspApp(source);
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
          script: [{ innerHTML: 'window.__head = 1', nonce: c.var.secureHeadersNonce }],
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
  const csp = response.headers.get('content-security-policy') ?? '';
  const html = await response.text();
  expect(html).toContain('__resolveDeferred');

  const navigation = await app.request('/', {
    headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
  });
  expect(navigation.headers.get('X-VoidPages')).toBe('true');
  const json = await navigation.text();
  expect(json).toContain('window.__head = 1');
  expect(json).not.toContain(cspNonce(navigation));

  return { html, nonce, csp };
}

/**
 * Requests a production page with no deferred props under the `secureHeaders` policy, so
 * anything the page suspends on streams through the framework's own inline reveal scripts.
 */
export async function requestStreamingCspPage(
  render: PageRender,
): Promise<{ html: string; nonce: string; csp: string }> {
  const { app } = createCspApp();
  const assets = createClientAssetTags(
    {
      entryId: 'client.ts',
      entryUrl: '/@id/__x00__virtual:void-pages-client',
      kind: 'pages',
      dev: false,
      pageCssKeys: { index: [] },
      devCss: async () => [],
    },
    async () => ({ 'client.ts': { file: 'assets/client.js' } }),
  );
  app.get(
    '/',
    createPageGetHandler({
      componentId: 'index',
      load: async () => ({ loader: () => ({}) }),
      render,
      assets,
      headConfig: null,
      renderOptions: { dev: false },
    }),
  );
  const response = await app.request('/');
  expect(response.status).toBe(200);
  return {
    html: await response.text(),
    nonce: cspNonce(response),
    csp: response.headers.get('content-security-policy') ?? '',
  };
}
