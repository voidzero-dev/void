import { isClientManifest, PAGES_BUILD_META } from '@void/edge';
import type { ClientManifest } from '@void/edge';
import { pagesBuildId } from '../../pages/build-id.ts';
import { nonceAttr } from '../../pages/head.ts';
import { BUILD_FILE_ATTRIBUTE, missingFilesScript } from '../../pages/missing-files.ts';
import type { DevCssAsset } from '../../pages/types.ts';
import type { RuntimeEnvironment } from './worker.ts';

export type { ClientManifest } from '@void/edge';

// `c.rewrite()` cannot reach files the asset layer serves. `.html` is excluded: routes may use it.
export const ASSET_EXTENSIONS: Array<string> = [
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'ico',
  'css',
  'js',
  'mjs',
  'cjs',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'mp4',
  'webm',
  'mp3',
  'wav',
  'pdf',
  'txt',
  'xml',
  'json',
  'wasm',
  'map',
];

export type ClientAssetTags = {
  /** An inline script that goes before the stylesheets, which would delay it. */
  recovery?: string;
  css: string;
  preloads: string;
  body: string;
  devCss?: Array<DevCssAsset>;
  /**
   * The stylesheets of the client modules a page render used, given as paths from the app root
   * (their manifest keys), leaving out any these tags or an earlier call already include.
   */
  importedCss?: (
    modules: Array<string>,
  ) => Promise<{ css: string; devCss?: Array<DevCssAsset> | undefined }>;
};
export type ManifestLoader = (
  request: Request,
  env: RuntimeEnvironment,
) => Promise<ClientManifest | null>;
export function createManifestLoader(): ManifestLoader {
  let cached: ClientManifest | null = null;
  return async (request, env) => {
    if (cached) {
      return cached;
    }
    const globals: object = globalThis;
    const injected = '__VITE_MANIFEST__' in globals ? globals.__VITE_MANIFEST__ : undefined;
    if (isClientManifest(injected)) {
      cached = injected;
      return cached;
    }
    const assets = env?.ASSETS;
    if (!assets || typeof assets.fetch !== 'function') {
      return null;
    }
    // Workers scope I/O to the request that starts it: if this fetch is shared, a
    // canceled request can leave the promise unsettled and every later request waits
    // on it. Cache the parsed manifest only. A failed load retries on the next request.
    const response = await assets.fetch(
      new Request(new URL('/.vite/manifest.json', request.url).toString()),
    );
    if (!response.ok) {
      return null;
    }
    try {
      const manifest = await response.json<unknown>();
      if (isClientManifest(manifest)) {
        cached ??= manifest;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
    return cached;
  };
}
export type ClientAssetOptions = {
  entryId: string;
  entryUrl: string;
  extraEntryId?: string;
  extraEntryUrl?: string;
  pageCssKeys?: Record<string, Array<string>>;
  devRootPhases?: Record<string, Array<Array<string>>>;
  kind: 'ssr' | 'pages' | 'islands';
  dev?: boolean;
  reactRefresh?: boolean;
  devCss?: (
    request: Request,
    env: RuntimeEnvironment,
    options: { kind: 'pages' | 'islands'; componentId: string; rootPhases: Array<Array<string>> },
  ) => Promise<Array<DevCssAsset>>;
};
const REACT_REFRESH_SCRIPT = `
import RefreshRuntime from "/@react-refresh";
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {};
window.$RefreshSig$ = () => (type) => type;
window.__vite_plugin_react_preamble_installed__ = true;
`;
const escapeAttribute = (value: string): string => String(value).replaceAll('"', '&quot;');
const stylesheets = (files: Iterable<string>): string =>
  [...files].map((file) => `<link rel="stylesheet" href="/${escapeAttribute(file)}">`).join('\n');
function collectManifestFiles(
  manifest: ClientManifest,
  roots: Array<string>,
  depthFirst: boolean,
): Array<string> {
  const seen = new Set<string>();
  const pending = [...roots];
  for (let index = 0; depthFirst ? pending.length > 0 : index < pending.length;) {
    const id = depthFirst ? pending.pop() : pending[index++];
    if (id === undefined) {
      break;
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const imports = manifest[id]?.imports;
    if (Array.isArray(imports)) {
      pending.push(...imports);
    }
  }
  return [...seen];
}
/**
 * A file's imports come before its own stylesheets, so a page's styles override those of the
 * components it imports. Vite adds stylesheets in the same order when the client loads a page.
 */
function collectRouteCss(manifest: ClientManifest, roots: Array<string>): Set<string> {
  const css = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) {
      return;
    }
    visited.add(id);
    const chunk = manifest[id];
    if (!chunk) {
      return;
    }
    if (Array.isArray(chunk.imports)) {
      for (const imported of chunk.imports) {
        visit(imported);
      }
    }
    if (Array.isArray(chunk.css)) {
      for (const file of chunk.css) {
        css.add(file);
      }
    }
  };
  for (const root of roots) {
    visit(root);
  }
  return css;
}
/** Frameworks supply only client entry IDs and active layout/page roots. */
export function createClientAssetTags(
  options: ClientAssetOptions,
  loadManifest: ManifestLoader = createManifestLoader(),
): (
  request: Request,
  env: RuntimeEnvironment,
  componentId?: string,
  nonce?: string,
) => Promise<ClientAssetTags> {
  return async (request, env, componentId = '', nonce) => {
    // Under 'strict-dynamic', scripts and module preloads need the request's CSP nonce too.
    const attr = nonceAttr(nonce);
    const script = (url: string, content = ''): string =>
      `<script type="module"${url ? ` src="${escapeAttribute(url)}"` : ''}${attr}>${content}</script>`;
    const empty = { css: '', preloads: '', body: '' };
    const manifest = await loadManifest(request, env);
    if (!manifest || typeof manifest !== 'object') {
      if (!options.dev) {
        return empty;
      }
      const preloads = [script('/@vite/client'), script('/@id/virtual:void/binding-hint')];
      if (nonce) {
        // Vite's client reads it to add the nonce to the styles it injects, and useNonce() to
        // return it in the browser.
        preloads.unshift(`<meta property="csp-nonce"${attr}>`);
      }
      if (options.kind === 'ssr' && options.reactRefresh) {
        preloads.push(script('', REACT_REFRESH_SCRIPT));
      }
      let body = script(options.entryUrl);
      if (options.extraEntryUrl) {
        body += '\n' + script(options.extraEntryUrl);
      }
      const tags: ClientAssetTags = { css: '', preloads: preloads.join('\n'), body };
      const devCss = options.devCss;
      if (devCss && options.kind !== 'ssr') {
        const kind = options.kind;
        const devCssAssets = await devCss(request, env, {
          kind,
          componentId,
          rootPhases: options.devRootPhases?.[componentId] || [[options.entryUrl]],
        });
        tags.devCss = devCssAssets;
        if (kind === 'pages') {
          const sent = new Set(devCssAssets.map((asset) => asset.url));
          tags.importedCss = async (modules) => {
            // The dev server serves the app root's files from `/`, and resolves `../` paths.
            const urls = modules.map((module) =>
              module.startsWith('../') ? module : '/' + module,
            );
            const assets = await devCss(request, env, { kind, componentId, rootPhases: [urls] });
            const added = assets.filter((asset) => !sent.has(asset.url));
            for (const asset of added) {
              sent.add(asset.url);
            }
            return { css: '', devCss: added };
          };
        }
      }
      return tags;
    }
    const entry = manifest[options.entryId];
    if (!entry || typeof entry !== 'object' || typeof entry.file !== 'string') {
      return empty;
    }
    // A hydrating route loads its layout and page chunks by dynamic import from the entry.
    // Preload them with the HTML. Islands pages render on the server only.
    const routeRoots = options.kind === 'pages' ? (options.pageCssKeys?.[componentId] ?? []) : [];
    const ids = collectManifestFiles(
      manifest,
      [options.entryId, ...routeRoots],
      options.kind === 'ssr',
    );
    const extraEntryId = options.extraEntryId;
    const extraEntry = extraEntryId ? manifest[extraEntryId] : undefined;
    const extraFile = extraEntry?.file;
    const hasExtra = extraEntryId && typeof extraFile === 'string';
    if (hasExtra) {
      ids.push(...collectManifestFiles(manifest, [extraEntryId], false));
    }
    const css = collectRouteCss(manifest, [
      options.entryId,
      ...(options.pageCssKeys?.[componentId] ?? []),
      ...(hasExtra ? [extraEntryId] : []),
    ]);
    const preloads = new Set<string>();
    for (const id of ids) {
      const chunk = manifest[id];
      if (!chunk || typeof chunk !== 'object') {
        continue;
      }
      if (
        id !== options.entryId &&
        id !== options.extraEntryId &&
        typeof chunk.file === 'string' &&
        chunk.file !== entry.file
      ) {
        preloads.add(chunk.file);
      }
    }
    // Empty in development and with `deployRecovery: false`.
    const build = pagesBuildId();
    // Reloading the answer to a form would send the form again.
    const recovers = build !== '' && options.kind !== 'ssr' && request.method === 'GET';
    const fileAttr = (recovers ? ` ${BUILD_FILE_ATTRIBUTE}` : '') + attr;
    let body = `<script type="module" src="/${escapeAttribute(entry.file)}"${fileAttr}></script>`;
    if (hasExtra) {
      body += '\n' + script('/' + extraFile);
    }
    const preloadTags = [
      // Vite's preload helper and useNonce() read it in the browser.
      ...(nonce ? [`<meta property="csp-nonce"${attr}>`] : []),
      ...[...preloads].map(
        (file) => `<link rel="modulepreload" href="/${escapeAttribute(file)}"${fileAttr}>`,
      ),
    ];
    if (build !== '' && options.kind === 'pages') {
      // The Pages client reads its build from the page, so no chunk carries the id.
      preloadTags.unshift(`<meta name="${PAGES_BUILD_META}" content="${escapeAttribute(build)}">`);
    }
    const tags: ClientAssetTags = { css: stylesheets(css), preloads: preloadTags.join('\n'), body };
    if (recovers) {
      tags.recovery = `<script${attr}>${missingFilesScript}</script>`;
    }
    if (options.kind === 'pages') {
      // A lazy component's chunk is a dynamic import, so the route's walk above never reaches it.
      tags.importedCss = async (modules) => {
        const added = [...collectRouteCss(manifest, modules)].filter((file) => !css.has(file));
        for (const file of added) {
          css.add(file);
        }
        return { css: stylesheets(added) };
      };
    }
    return tags;
  };
}
