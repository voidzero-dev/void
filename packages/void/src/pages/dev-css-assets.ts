import { isRecord } from '@void/deploy-core';
import { join } from 'pathslash';
import { normalizePath, parseSync } from 'vite';
import type { EnvironmentModuleNode, Plugin, TransformResult, ViteDevServer } from 'vite';
import { Buffer } from '../cli/node-buffer.ts';
import { staticModuleReferences } from '../shared/module-references.ts';
import type { DevCssAsset } from './types.ts';

export const DEV_CSS_ASSET_MODULE_ID = 'virtual:void-pages-dev-assets';
export const DEV_CSS_ASSET_ENDPOINT = '/__void/dev/pages-css';
const DEV_CSS_ASSET_GUARD_HEADER = 'X-Void-Dev-Asset-Request';
const DEV_CSS_ASSET_GUARD_VALUE = 'pages-css';

type DevCssRootPhases = Array<Array<string>>;

const CSS_REQUEST_RE = /\.(?:css|scss|sass|less|styl|stylus|pcss|postcss)(?:$|[?#])/;
const STYLE_QUERY_RE = /[?&](?:vue|svelte|island-style)\b.*[?&]type=style\b|[?&]type=style\b/;
const CSS_BYPASS_RE = /[?&](?:inline|raw|url|worker|sharedworker)\b/;
// Vite's own URL query patterns (`removeTimestampQuery`, `removeImportQuery`).
const TIMESTAMP_QUERY_RE = /(\?|&)t=\d{13}(?:&|$)/;
const IMPORT_QUERY_RE = /(\?|&)import=?(?:&|$)/;
const TRAILING_SEPARATOR_RE = /[?&]$/;
const SKIPPABLE_VIRTUAL_URL_RE =
  /^(?:\/@id\/__x00__)?virtual:void-client-(?:browser|worker)(?:$|[?#])/;

function splitQueryHash(value: string) {
  const index = value.search(/[?#]/);
  if (index === -1) {
    return { pathname: value, suffix: '' };
  }
  return { pathname: value.slice(0, index), suffix: value.slice(index) };
}

export function normalizeDevCssUrl(id: string, root: string): string {
  // A page render names a module outside the root by its path from the root.
  const normalized = normalizePath(id.startsWith('../') ? join(root, id) : id);
  if (normalized.startsWith('/@id/')) {
    return normalized;
  }
  if (normalized.startsWith('\0')) {
    return '/@id/__x00__' + normalized.slice(1);
  }
  if (normalized.startsWith('virtual:')) {
    return '/@id/__x00__' + normalized;
  }
  const { pathname, suffix } = splitQueryHash(normalized);
  const normalizedRoot = normalizePath(root);
  if (pathname === normalizedRoot || pathname.startsWith(normalizedRoot + '/')) {
    return '/' + normalizePath(pathname.slice(normalizedRoot.length + 1)) + suffix;
  }
  if (/^[A-Za-z]:\//.test(pathname)) {
    return '/@fs/' + normalized;
  }
  if (
    pathname.startsWith('/@fs/') ||
    pathname.startsWith('/@vite/') ||
    pathname.startsWith('/@react-refresh') ||
    pathname.startsWith('/node_modules/.vite/')
  ) {
    return normalized;
  }
  if (pathname.startsWith('/')) {
    const rootFirstSegment = normalizedRoot.split('/').filter(Boolean)[0];
    if (rootFirstSegment && !pathname.startsWith(`/${rootFirstSegment}/`)) {
      return normalized;
    }
    return '/@fs' + pathname + suffix;
  }
  return normalized;
}

/** `transformRequest` takes module ids, so undo Vite's `/@id/` wrapping like its dev middleware. */
function normalizeRequestUrl(url: string): string {
  const normalized = normalizePath(url);
  return normalized.startsWith('/@id/')
    ? normalized.slice('/@id/'.length).replace('__x00__', '\0')
    : normalized;
}

function isCssRequest(url: string): boolean {
  return !CSS_BYPASS_RE.test(url) && (CSS_REQUEST_RE.test(url) || STYLE_QUERY_RE.test(url));
}

/** The HMR client that import analysis injects; it carries no page CSS. */
function isViteClientUrl(url: string): boolean {
  return url.startsWith('/@vite/');
}

function isSkippableVirtualUrl(url: string): boolean {
  const normalized = normalizePath(url);
  return (
    SKIPPABLE_VIRTUAL_URL_RE.test(normalized) ||
    (normalized.charCodeAt(0) === 0 &&
      /^virtual:void-client-(?:browser|worker)(?:$|[?#])/.test(normalized.slice(1)))
  );
}

export function appendInlineQuery(url: string): string {
  const parsed = new URL(url, 'http://void.local');
  if (!parsed.searchParams.has('inline')) {
    parsed.searchParams.append('inline', '');
  }
  return parsed.pathname + parsed.search + parsed.hash;
}

type CssOutputNode = {
  type: string;
  name?: string;
  value?: unknown;
  body?: Array<CssOutputNode>;
  declaration?: CssOutputNode;
  declarations?: Array<CssOutputNode>;
  id?: CssOutputNode;
  init?: CssOutputNode;
  expression?: CssOutputNode;
  left?: CssOutputNode;
  right?: CssOutputNode;
  kind?: string;
};

type CompiledCssOutput = { css?: string; id?: string; templateCss?: boolean };

function parseCssOutput(code: string): CompiledCssOutput {
  const program = parseSync('void-dev-css.js', code).program as CssOutputNode;
  const result: CompiledCssOutput = {};
  const readCss = (node: CssOutputNode | undefined): void => {
    if (node?.type === 'Literal' && typeof node.value === 'string') {
      result.css = node.value;
    } else if (node?.type === 'TemplateLiteral') {
      result.templateCss = true;
    }
  };
  for (const statement of program.body ?? []) {
    if (statement.type === 'ExportDefaultDeclaration') {
      readCss(statement.declaration);
    } else if (statement.type === 'VariableDeclaration') {
      for (const declaration of statement.declarations ?? []) {
        if (declaration.id?.name === '__vite__css') {
          readCss(declaration.init);
        } else if (
          statement.kind === 'const' &&
          declaration.id?.name === '__vite__id' &&
          declaration.init?.type === 'Literal' &&
          typeof declaration.init.value === 'string'
        ) {
          result.id = declaration.init.value;
        }
      }
    } else if (
      statement.type === 'ExpressionStatement' &&
      statement.expression?.type === 'AssignmentExpression' &&
      statement.expression.left?.name === '__vite__css'
    ) {
      readCss(statement.expression.right);
    }
  }
  return result;
}

export function extractInlineCss(code: string): string {
  const result = parseCssOutput(code);
  if (result.templateCss) {
    throw new Error('Unexpected template literal inline CSS output.');
  }
  if (result.css === undefined) {
    throw new Error('Unable to extract inline CSS from Vite transform output.');
  }
  return result.css;
}

/**
 * Turns an import URL in code Vite serves back into the module URL that the module graph and
 * `transformRequest` use, as Vite's own request handling does: without `base` and the `?t=`
 * and `?import` queries that import analysis adds for the browser.
 */
function servedUrlToModuleUrl(url: string, base: string): string {
  const devBase = base.endsWith('/') ? base : base + '/';
  const path = url === base ? '/' : url.startsWith(devBase) ? url.slice(devBase.length - 1) : url;
  return path
    .replace(TIMESTAMP_QUERY_RE, '$1')
    .replace(TRAILING_SEPARATOR_RE, '')
    .replace(IMPORT_QUERY_RE, '$1')
    .replace(TRAILING_SEPARATOR_RE, '');
}

type DevCssCollection = {
  assets: Array<DevCssAsset>;
  /** Each module the collection read, with the transform result it read. */
  inputs: Map<EnvironmentModuleNode, TransformResult | null>;
};

/** Vite replaces or clears a module's transform result whenever the module is invalidated. */
function isCollectionCurrent(collection: DevCssCollection): boolean {
  for (const [node, result] of collection.inputs) {
    if (result === null || node.transformResult !== result) {
      return false;
    }
  }
  return true;
}

class DevCssProvider {
  private readonly cache = new Map<string, DevCssCollection>();
  private readonly staticImportUrls = new WeakMap<TransformResult, Array<string>>();

  constructor(
    private server: ViteDevServer,
    private root: string,
  ) {}

  /** Static imports and re-exports in the code Vite serves, in source order, as module URLs. */
  private readStaticImportUrls(
    node: EnvironmentModuleNode,
    result: TransformResult,
  ): Array<string> | undefined {
    const cached = this.staticImportUrls.get(result);
    if (cached) {
      return cached;
    }
    let parsed: ReturnType<typeof parseSync>;
    try {
      // Import analysis has already compiled the module and rewritten its specifiers to URLs.
      parsed = parseSync(node.id ?? node.url, result.code, { lang: 'js' });
    } catch {
      return undefined;
    }
    if (parsed.errors.length > 0) {
      return undefined;
    }
    const urls = staticModuleReferences(parsed, result.code)
      // Local imports are root-relative URLs; external and data: URLs stay as authored.
      .filter(({ source }) => source.startsWith('/') && !source.startsWith('//'))
      .map(({ source }) => servedUrlToModuleUrl(source, this.server.config.base));
    this.staticImportUrls.set(result, urls);
    return urls;
  }

  async collect(rootPhases: DevCssRootPhases): Promise<Array<DevCssAsset>> {
    const normalizedPhases = rootPhases.map((phase) =>
      phase.map((root) => normalizeDevCssUrl(root, this.root)),
    );
    const cacheKey = JSON.stringify(normalizedPhases);
    const cached = this.cache.get(cacheKey);
    if (cached && isCollectionCurrent(cached)) {
      return cached.assets;
    }
    this.cache.delete(cacheKey);

    const environment = this.server.environments.client;
    const graph = environment.moduleGraph;
    const inputs: DevCssCollection['inputs'] = new Map();
    // A failed transform leaves nothing to check the cached result against.
    let cacheable = true;
    const seenCssUrls = new Set<string>();
    const cssUrls: Array<string> = [];
    const cssViteDevIds = new Map<string, string>();
    const transformedCss = new Map<string, string>();

    const addByUrl = async (url: string): Promise<void> => {
      if (isViteClientUrl(url)) {
        return;
      }
      const requestUrl = normalizeRequestUrl(url);
      let result: TransformResult | null;
      try {
        result = await environment.transformRequest(requestUrl);
      } catch (error) {
        if (!isSkippableVirtualUrl(url)) {
          cacheable = false;
          this.server.config.logger.warnOnce(
            `[void] Skipping dev CSS traversal for ${url}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return;
      }
      const node =
        (await graph.getModuleByUrl(url)) ??
        (requestUrl !== url ? await graph.getModuleByUrl(requestUrl) : undefined);
      if (node) {
        await visit(node, node.transformResult ?? result);
      }
    };

    const visit = async (
      node: EnvironmentModuleNode,
      result: TransformResult | null,
    ): Promise<void> => {
      if (inputs.has(node)) {
        return;
      }

      if (isCssRequest(node.url)) {
        inputs.set(node, node.transformResult);
        if (!seenCssUrls.has(node.url)) {
          seenCssUrls.add(node.url);
          cssUrls.push(node.url);
        }
        if (result?.code) {
          let output: ReturnType<typeof parseCssOutput> | undefined;
          try {
            output = parseCssOutput(result.code);
          } catch {
            // Some CSS-like modules only become extractable with ?inline.
          }
          cssViteDevIds.set(node.url, output?.id ?? node.id ?? node.url);
          if (output?.css !== undefined && !output.templateCss) {
            transformedCss.set(node.url, output.css);
          }
        } else {
          cssViteDevIds.set(node.url, node.id ?? node.url);
        }
        return;
      }

      inputs.set(node, node.transformResult);

      const staticUrls = result ? this.readStaticImportUrls(node, result) : undefined;
      if (!staticUrls) {
        this.server.config.logger.warnOnce(
          `[void] Missing ordered static import metadata for ${node.url}; skipping broad dev CSS traversal.`,
        );
        return;
      }

      for (const dep of staticUrls) {
        await addByUrl(dep);
      }
    };

    for (const roots of normalizedPhases) {
      for (const root of roots) {
        await addByUrl(root);
      }
    }

    const assets: Array<DevCssAsset> = [];
    for (const url of cssUrls) {
      const existingCss = transformedCss.get(url);
      if (existingCss !== undefined) {
        assets.push({ url, id: cssViteDevIds.get(url) ?? url, css: existingCss });
        continue;
      }
      try {
        const result = await environment.transformRequest(appendInlineQuery(url));
        if (!result) {
          continue;
        }
        assets.push({
          url,
          id: cssViteDevIds.get(url) ?? url,
          css: extractInlineCss(result.code),
        });
      } catch (error) {
        cacheable = false;
        this.server.config.logger.warnOnce(
          `[void] Skipping dev CSS asset for ${url}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (cacheable) {
      this.cache.set(cacheKey, { assets, inputs });
      if (this.cache.size > 100) {
        const oldest = this.cache.keys().next().value;
        if (oldest) {
          this.cache.delete(oldest);
        }
      }
    }
    return assets;
  }
}

async function readDevCssRootPhases(
  req: import('node:http').IncomingMessage,
): Promise<DevCssRootPhases> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) {
    return [];
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const rootPhases = isRecord(body) ? body.rootPhases : undefined;
  if (!Array.isArray(rootPhases)) {
    return [];
  }
  if (
    !rootPhases.every(
      (phase): phase is Array<string> =>
        Array.isArray(phase) && phase.every((url) => typeof url === 'string'),
    )
  ) {
    throw new Error('Invalid dev CSS root phases');
  }
  return rootPhases;
}

function getInternalDevOrigin(server: ViteDevServer): string {
  const address = server.httpServer?.address();
  if (address && typeof address === 'object') {
    const protocol = server.config.server.https ? 'https' : 'http';
    const rawHost =
      address.address === '::' || address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
    const host = rawHost.includes(':') ? `[${rawHost}]` : rawHost;
    return `${protocol}://${host}:${address.port}`;
  }

  const localUrl = server.resolvedUrls?.local[0];
  if (localUrl) {
    return new URL(localUrl).origin;
  }

  const protocol = server.config.server.https ? 'https' : 'http';
  return `${protocol}://127.0.0.1:${server.config.server.port ?? 5173}`;
}

export function pagesDevCssAssetsPlugin(root: string, token: string): Array<Plugin> {
  let viteServer: ViteDevServer | null = null;

  return [
    {
      name: 'void:pages-dev-css-assets',
      apply: 'serve',

      resolveId(id) {
        if (id !== DEV_CSS_ASSET_MODULE_ID) {
          return;
        }
        if (this.environment?.name === 'client') {
          throw new Error(
            `${DEV_CSS_ASSET_MODULE_ID} is server-only and cannot be imported by client code.`,
          );
        }
        return '\0' + DEV_CSS_ASSET_MODULE_ID;
      },

      load(id) {
        if (id !== '\0' + DEV_CSS_ASSET_MODULE_ID) {
          return;
        }
        if (this.environment?.name === 'client') {
          throw new Error(
            `${DEV_CSS_ASSET_MODULE_ID} is server-only and cannot be loaded by client code.`,
          );
        }
        const internalOrigin = viteServer
          ? getInternalDevOrigin(viteServer)
          : 'http://127.0.0.1:5173';
        return `
const TOKEN = ${JSON.stringify(token)};
const INTERNAL_ORIGIN = ${JSON.stringify(internalOrigin)};
const ENDPOINT = ${JSON.stringify(DEV_CSS_ASSET_ENDPOINT)};
const GUARD_HEADER = ${JSON.stringify(DEV_CSS_ASSET_GUARD_HEADER)};
const GUARD_VALUE = ${JSON.stringify(DEV_CSS_ASSET_GUARD_VALUE)};

function createDevCssRequest(url, payload, signal) {
  return new Request(url, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + TOKEN,
      "Content-Type": "application/json",
      [GUARD_HEADER]: GUARD_VALUE,
    },
    body: JSON.stringify(payload),
    signal,
  });
}

async function readDevCssResponse(response) {
  if (!response.ok) {
    throw new Error("HTTP " + response.status);
  }
  const body = await response.json();
  const assets = body?.assets;
  if (
    !Array.isArray(assets) ||
    !assets.every((asset) =>
      asset && typeof asset.url === "string" && typeof asset.css === "string" &&
      (asset.id === undefined || typeof asset.id === "string")
    )
  ) {
    throw new Error("Invalid dev CSS assets");
  }
  return assets;
}

export async function getVoidPagesDevCss(request, env, payload) {
  const attempts = [];
  attempts.push({
    fetcher: "global",
    label: INTERNAL_ORIGIN,
    url: new URL(ENDPOINT, INTERNAL_ORIGIN).toString(),
  });
  if (env?.ASSETS && typeof env.ASSETS.fetch === "function") {
    attempts.push({
      fetcher: env.ASSETS,
      label: "ASSETS",
      url: new URL(ENDPOINT, request.url).toString(),
    });
  }
  try {
    let lastError;
    let lastLabel = "unknown";
    for (const attempt of attempts) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      try {
        const request = createDevCssRequest(attempt.url, payload, controller.signal);
        const response =
          attempt.fetcher === "global"
            ? await fetch(request)
            : await attempt.fetcher.fetch(request);
        return await readDevCssResponse(response);
      } catch (error) {
        lastError = error;
        lastLabel = attempt.label;
      } finally {
        clearTimeout(timeout);
      }
    }
    throw new Error(
      lastLabel + ": " + (lastError instanceof Error ? lastError.message : String(lastError)),
    );
  } catch (error) {
    console.warn("[void] dev CSS collection failed:", error instanceof Error ? error.message : String(error));
    return [];
  }
}
`;
      },

      configureServer(server) {
        viteServer = server;
        const provider = new DevCssProvider(server, root);

        server.middlewares.use(async (req, res, next) => {
          // `new URL()` throws for a path such as `//a%2fb`, which would stop the dev server.
          const pathname = req.url?.split('?', 1)[0];
          if (
            pathname === '/@id/' + DEV_CSS_ASSET_MODULE_ID ||
            pathname === '/@id/__x00__' + DEV_CSS_ASSET_MODULE_ID
          ) {
            res.statusCode = 404;
            res.end('Not Found');
            return;
          }
          if (pathname !== DEV_CSS_ASSET_ENDPOINT) {
            return next();
          }
          if (req.method !== 'POST') {
            res.statusCode = 405;
            res.end('Method Not Allowed');
            return;
          }
          if (req.headers[DEV_CSS_ASSET_GUARD_HEADER.toLowerCase()] !== DEV_CSS_ASSET_GUARD_VALUE) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
          }
          const auth = req.headers.authorization;
          if (auth !== `Bearer ${token}`) {
            res.statusCode = 401;
            res.end('Unauthorized');
            return;
          }
          try {
            const rootPhases = await readDevCssRootPhases(req);
            const assets = await provider.collect(rootPhases);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ assets }));
          } catch (error) {
            server.config.logger.warn(
              `[void] dev CSS collection failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ assets: [] }));
          }
        });
      },
    },
  ];
}
