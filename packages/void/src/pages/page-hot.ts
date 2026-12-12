/**
 * Dev only. Framework HMR patches a page's component in place, but the router keeps
 * the module it first imported, so it would call that module's `prefetch` or `clientProps` after an
 * edit. Each page module accepts updates to the exports the router reads and records
 * its newest version here.
 */

/**
 * Page exports the router reads besides the component. React Fast Refresh ignores them in
 * pages. Read them through the engine's `newestPageModule()`.
 */
export const PAGE_HOT_EXPORTS: ReadonlyArray<string> = ['prefetch', 'clientProps'];

/** The global holding `{ files, modules }`: page file ids, and each page's newest module by component id. */
export const PAGE_HOT_GLOBAL = '__VOID_HOT_PAGES__';

type HotPages = { files: Set<string>; modules: Map<string, unknown> };

/** Code appended to a page module in the dev client. */
export function hotPageModuleCode(file: string, componentId: string): string {
  return `
if (import.meta.hot) {
  const __voidHotPages = (globalThis.${PAGE_HOT_GLOBAL} ??= { files: new Set(), modules: new Map() });
  __voidHotPages.files.add(${JSON.stringify(file)});
  import.meta.hot.acceptExports(${JSON.stringify(PAGE_HOT_EXPORTS)}, (module) => {
    if (module) __voidHotPages.modules.set(${JSON.stringify(componentId)}, module);
  });
}
`;
}

/** The newest version of a page module after a hot update, if it had one. */
export function latestHotPageModule<Module>(componentId: string): Module | undefined {
  const pages = (globalThis as { [PAGE_HOT_GLOBAL]?: HotPages })[PAGE_HOT_GLOBAL];
  return pages?.modules.get(componentId) as Module | undefined;
}
