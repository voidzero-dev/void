export {
  scanPages,
  resolveLayoutChain,
  resolveNamedLayout,
  resolveEffectiveLayoutChain,
  pageFileEnvironment,
} from './scan.ts';
export type {
  PageDefinition,
  LayoutDefinition,
  NamedLayoutDefinition,
  PageScanResult,
} from './types.ts';
export { resolveHead, renderHeadToString, renderHtmlAttrs, renderBodyAttrs } from './head.ts';
export type { HeadDescriptor, HeadConfig } from './head.ts';
export { generateComponentManifest } from './manifest.ts';
export { createPagesPlugin, resolvePrefetchConfig } from './plugin.ts';
export type { PagesClientExtension } from './client-extensions.ts';
export type { PagesPluginOptions, PrefetchConfig } from './plugin.ts';
export { resolveStaticPageDataBuildOptions } from './static-data.ts';
export type { StaticPageDataBuildOptions } from './static-data.ts';
export { generateWebMcpClientCode, navigateToolPages } from './webmcp-codegen.ts';
export type { WebMcpConfig } from './webmcp-codegen.ts';
export { serializePageData } from './serialize.ts';
export { resolvePagesDir } from '../project-paths.ts';

export type { PageError, ErrorPageProps } from './types.ts';
export type { BoundaryManifest } from './boundary-plans.ts';
