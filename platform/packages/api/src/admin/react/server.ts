import { renderReactPage } from '@void/react/pages-server';
import type { Context } from 'hono';
import type { PageObject } from 'void/pages-protocol';
import type { ApiEnv } from '../../env.ts';
import { formatPlatformPageTitle } from '../../platform-identity.ts';
import type { createAdminFateClient } from '../fate/client.ts';
import { loadNewPlatformVersion } from '../platform-upgrade.ts';
import { loadSecurityChrome } from '../security-data.ts';
import { adminComponents, adminLayoutTree } from './pages.ts';
import type { AdminPageId } from './pages.ts';

export async function renderAdminPage(
  context: Pick<Context<ApiEnv>, 'env' | 'get'> & {
    req: Pick<Context<ApiEnv>['req'], 'url' | 'header'>;
  },
  component: AdminPageId,
  title: string,
  props: Record<string, unknown>,
  options: {
    status?: number;
    fateSnapshot?: Parameters<ReturnType<typeof createAdminFateClient>['hydrate']>[0];
  } = {},
): Promise<Response> {
  const platformName = String(props.platformName ?? 'Void');
  // Banners and the nav badge for security audits; `null` while the capability is off.
  const securityChrome = context.get('user') ? await loadSecurityChrome(context) : null;
  const newVersion = context.get('user') ? await loadNewPlatformVersion(context) : null;
  const { pathname, search } = new URL(context.req.url);
  const pageObj: PageObject = {
    component,
    props,
    params: {},
    shared: {
      platformName,
      selfHosted: !!context.env?.PLATFORM_INSTALLATION_ID,
      adminPageUrl: pathname + search,
      ...(securityChrome ? { securityChrome } : {}),
      ...(newVersion ? { newVersion } : {}),
      adminFateSession: `${context.get('user')?.id ?? 'guest'}:${context.get('humanSession')?.id ?? 'none'}`,
      ...(options.fateSnapshot ? { adminFateSnapshot: options.fateSnapshot } : {}),
    },
    url: pathname + search,
    errors: null,
    head: {
      title: formatPlatformPageTitle(title, platformName),
      htmlAttrs: { lang: 'en', 'data-nkzw': 'auto' },
      meta: [
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- HTML declares the canonical UTF-8 encoding label.
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      ],
      link: [{ rel: 'icon', type: 'image/svg+xml', href: '/admin/favicon.svg' }],
    },
  };
  const headers = {
    'Cache-Control': 'private, no-store',
    Vary: 'X-VoidPages',
    'X-VoidPages': 'true',
  };
  if (context.req.header('X-VoidPages') === 'true') {
    return Response.json(pageObj, { headers, status: options.status ?? 200 });
  }
  const stream = await renderReactPage({
    pageObj,
    request: new Request(context.req.url, { headers: context.req.header() }),
    components: adminComponents,
    layoutTree: adminLayoutTree,
    assetTags: {
      css: '<link rel="stylesheet" href="/admin/style.css">',
      preloads: '',
      body: '<script src="/admin/client.js?fate=4" defer></script>',
    },
  });
  return new Response(stream, {
    status: options.status ?? 200,
    headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
  });
}
