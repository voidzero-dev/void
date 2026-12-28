import { isRecord } from '@void/deploy-core';
import type { AssetConfig, HeaderRule, RedirectRule } from '@void/deploy-core';
import {
  FINGERPRINTED_CACHE_CONTROL,
  hasFilePath,
  isInFolder,
  PUBLIC_FILE_CACHE_CONTROL,
} from './deploy-files.ts';
import { decodeFilePath } from './file-path.ts';
import { applyHeaderRules } from './headers.ts';
import { redirectToHttps } from './https.ts';
import { fetchMissingPathPage, requestsMissingPage } from './missing-path.ts';
import type { MissingPathPages } from './missing-path.ts';
import { replaceCachePolicy } from './pages-protocol.ts';
import { applyRoutingRules, mergeQueryIntoLocation, sendsNamedFile } from './routing-rules.ts';
import type { RewriteResult } from './routing-rules.ts';

export type EdgeAssetFetcher = Readonly<{
  fetch(request: Request): Promise<Response>;
}>;

export type StaticEdgeEnv = Readonly<{
  ASSETS: EdgeAssetFetcher;
}>;

export type StaticEdgeConfig = Readonly<{
  alwaysUseHttps?: boolean | undefined;
  /** Optional native Worker self-metadata used to identify the served version. */
  versionMetadataBinding?: string | undefined;
  /**
   * @deprecated Ignored. Cloudflare applies asset handling from the Worker's
   * `assets` config (`not_found_handling`, `html_handling`), which `void deploy`
   * writes. Removed in the next major version.
   */
  assetConfig?: AssetConfig | undefined;
  headerRules?: ReadonlyArray<HeaderRule> | undefined;
  redirectRules?: ReadonlyArray<RedirectRule> | undefined;
  fallbackRules?: ReadonlyArray<RedirectRule> | undefined;
  /** The page for a path that nothing answers. */
  missingPath?: MissingPathPages | undefined;
  /**
   * The build's folder. A path in it names a file, so a missing one gets no page, and a page that
   * links there already moved to HTTPS.
   */
  buildFolder?: string | undefined;
}>;

export type StaticEdgeHandler = Readonly<{
  fetch(request: Request, env: StaticEdgeEnv): Promise<Response>;
}>;

/**
 * Create the thin Worker used by direct static, SPA, and SSG deployments.
 * Routing semantics intentionally match the hosted dispatch Worker: redirects
 * and rewrites run before assets, fallback rewrites run only after an asset
 * miss, and response-header rules apply to the effective pathname. Cloudflare
 * sends the files that no rule redirects without starting this Worker.
 */
export function createStaticEdgeHandler(config: StaticEdgeConfig): StaticEdgeHandler {
  return {
    async fetch(request, env): Promise<Response> {
      const originalUrl = new URL(request.url);
      if (request.method === 'GET' && originalUrl.pathname === '/__void/ready') {
        if (!config.versionMetadataBinding) {
          return Response.json({ ready: true });
        }
        // The runtime-selected binding is outside the static ASSETS contract.
        const bindings: unknown = env;
        const metadata = isRecord(bindings) ? bindings[config.versionMetadataBinding] : undefined;
        return Response.json(
          { ready: true, versionId: isRecord(metadata) ? metadata.id : undefined },
          { headers: { 'cache-control': 'no-store' } },
        );
      }
      const isBuildFile = ({ pathname }: URL) =>
        config.buildFolder !== undefined &&
        isInFolder(decodeFilePath(pathname), config.buildFolder);
      if (config.alwaysUseHttps && !isBuildFile(originalUrl)) {
        const redirect = redirectToHttps(request);
        if (redirect) {
          return redirect;
        }
      }
      let effectiveUrl = new URL(originalUrl);
      let effectiveRequest = request;

      const route = applyRoutingRules(
        effectiveUrl.pathname,
        config.redirectRules,
        effectiveUrl.hostname,
      );
      if (route?.type === 'redirect') {
        return applyHeaderRules(
          new Response(null, {
            status: route.status,
            headers: {
              location: mergeQueryIntoLocation(route.destination, effectiveUrl.search),
            },
          }),
          effectiveUrl.pathname,
          config.headerRules,
          { cookieIsolation: 'origin', matchesNames: true },
        );
      }
      if (route?.type === 'rewrite') {
        effectiveUrl = rewriteUrl(effectiveUrl, route);
        effectiveRequest = rewriteRequest(request, effectiveUrl, originalUrl.toString(), route);
      }

      let response = await env.ASSETS.fetch(effectiveRequest);
      // Nothing takes the place of a missing script of the build, whatever a rule says.
      if (response.status === 404 && !isBuildFile(effectiveUrl)) {
        const fallback = applyRoutingRules(
          effectiveUrl.pathname,
          config.fallbackRules,
          effectiveUrl.hostname,
        );
        if (fallback?.type === 'rewrite') {
          effectiveUrl = rewriteUrl(effectiveUrl, fallback);
          effectiveRequest = rewriteRequest(
            request,
            effectiveUrl,
            originalUrl.toString(),
            fallback,
          );
          response = await env.ASSETS.fetch(effectiveRequest);
        }
      }

      if (
        response.headers.get('Cache-Control') === FINGERPRINTED_CACHE_CONTROL &&
        // HTML has a year only from a rule for the URL it answers at, which isn't this name.
        !effectiveUrl.pathname.endsWith('.html') &&
        !hasFilePath(originalUrl.pathname, decodeFilePath(effectiveUrl.pathname))
      ) {
        // The next deploy can have another file at this URL. A header rule that asks for a year is
        // applied below.
        response = new Response(response.body, response);
        response.headers.set('Cache-Control', PUBLIC_FILE_CACHE_CONTROL);
      }

      const missing = response.status === 404;
      const missingBuildFile = missing && isBuildFile(effectiveUrl);
      if (
        missing &&
        !missingBuildFile &&
        config.missingPath &&
        requestsMissingPage(effectiveRequest)
      ) {
        response =
          (await fetchMissingPathPage(
            env.ASSETS,
            effectiveRequest,
            new Response(null, { status: 404 }),
            config.missingPath,
          )) ?? response;
      }
      const answer = applyHeaderRules(response, effectiveUrl.pathname, config.headerRules, {
        cookieIsolation: 'origin',
        matchesNames: true,
      });
      if (!missing) {
        return answer;
      }
      // A deploy can add what is missing, so no rule may make this last.
      const kept = new Response(answer.body, answer);
      replaceCachePolicy(kept.headers, 'no-store');
      return kept;
    },
  };
}

function rewriteUrl(url: URL, rewrite: RewriteResult): URL {
  const rewritten = new URL(url);
  rewritten.pathname = rewrite.pathname;
  rewritten.search = rewrite.search || url.search;
  return rewritten;
}

function rewriteRequest(
  request: Request,
  url: URL,
  originalUrl: string,
  rewrite: RewriteResult,
): Request {
  // Without the body, which no file reads and which the request before this one may have used.
  const rewritten = new Request(url.toString(), {
    method: request.method,
    headers: request.headers,
    // Cloudflare redirects `/about.html` to `/about`.
    redirect: sendsNamedFile(rewrite) ? 'follow' : 'manual',
  });
  rewritten.headers.set('X-Void-Original-URL', originalUrl);
  return rewritten;
}
