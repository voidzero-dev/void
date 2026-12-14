import type { RouteEnvironment } from '../router/parse-filename.ts';

export type ExplicitBoolean = true | false | undefined;

export type SsrMode = 'auto' | 'server' | 'client';

export type PrerenderMode = 'auto' | 'force' | 'disabled';

export type PageRenderMode = 'server' | 'client' | 'island';

export type PageDefinition = {
  /** URL pattern, e.g. "/users/:id" */
  pattern: string;
  /** Route params, e.g. ["id"] */
  params: Array<string>;
  catchAll: boolean;
  /** Component file relative path, e.g. "users/[id].vue" */
  componentPath: string;
  /** Server handler file relative path, e.g. "users/[id].server.ts" */
  serverPath: string | null;
  /** HTTP methods exported by server handler */
  methods: Array<string>;
  /** Component ID used in page object, e.g. "users/[id]" */
  componentId: string;
  /** Edge caching revalidate TTL in seconds, from .server.ts export */
  revalidate?: number;
  /** Whether `export const prerender = true/false` is set in server handler */
  prerender?: ExplicitBoolean;
  /** Whether `export const ssr = true/false` is set in server handler */
  ssr?: ExplicitBoolean;
  /** Normalized SSR mode from the public `ssr` export */
  ssrMode: SsrMode;
  /** Normalized prerender mode from the public `prerender` export */
  prerenderMode: PrerenderMode;
  renderMode: PageRenderMode;
  shouldPrerender: boolean;
  /** Whether `export function getPrerenderPaths` is defined in server handler */
  hasGetPrerenderPaths?: boolean;
  /** Whether this is an island page (.island.tsx/.island.vue) */
  island?: boolean;
  /** Frontmatter metadata extracted from .md files (title, description) */
  metadata?: { title?: string; description?: string };
  /** Whether the page component exports `clientProps`, so client navigations skip its loader */
  clientProps?: boolean;
  /** Named layout selection: "name", "!name", or false */
  layout?: string | false;
  /** Environment from a `.dev` / `.prod` file suffix. Unset means both. */
  env?: RouteEnvironment;
};

export type LayoutDefinition = {
  /** Directory path relative to pages/, e.g. "" (root) or "users" */
  directory: string;
  /** Layout file relative path, e.g. "layout.vue" or "users/layout.vue" */
  filePath: string;
  /** Whether this is an island layout (layout.island.tsx/.island.vue) */
  island?: boolean;
};

export type NamedLayoutDefinition = {
  name: string;
  /** Directory containing _layouts/, e.g. "" (root) or "guide" */
  directory: string;
  /** File path relative to pages/, e.g. "_layouts/home.vue" */
  filePath: string;
  island?: boolean;
};

export type PageScanResult = {
  pages: Array<PageDefinition>;
  layouts: Array<LayoutDefinition>;
  namedLayouts: Array<NamedLayoutDefinition>;
  boundaries?: Array<PageBoundaryDefinition>;
  misplacedMiddleware?: Array<string>;
};

export type PageBoundaryDefinition = {
  kind: 'error' | 'not-found';
  directory: string;
  componentId: string;
  filePath: string;
  /** Optional `.server` companion that exports `head()`, relative to pages/. */
  serverPath?: string;
};

/**
 * What a Pages error boundary (`_error`, `_not-found`) receives. `id` names the failure in
 * the logs: the request's `cf-ray` header for server errors, or a fresh id. `stack` is set
 * only in development.
 */
export type PageError = Readonly<{
  status: number;
  message: string;
  id: string;
  origin: 'server' | 'browser';
  stack?: string;
}>;
export type ErrorPageProps = Readonly<{ error: PageError }>;

export type DevCssAsset = {
  /** Vite client URL used to request the CSS module. */
  url: string;
  /** Vite dev style id used by the client to adopt/update SSR-inlined styles. */
  id?: string;
  /** CSS bytes returned by Vite's client environment transform with ?inline. */
  css: string;
};
