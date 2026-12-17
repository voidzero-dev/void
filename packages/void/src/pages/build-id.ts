/**
 * The define the pages plugin fills in once per build. A plain global, not an
 * `import.meta.env` key: a package that reads `import.meta.env` as a whole object
 * gets every env key inlined, so an env key would put the id, and a new file name
 * on every deploy, into whichever shared client chunk holds that package.
 */
export const PAGES_BUILD_ID_DEFINE = '__VOID_PAGES_BUILD_ID__';

declare const __VOID_PAGES_BUILD_ID__: unknown;

/**
 * The id of the build this Worker was bundled from. The pages plugin defines it
 * per build; it is empty in the dev server and in tests, which turns every
 * build check into a no-op. Server only: the browser reads the id of the page
 * it loaded from the HTML (`PAGES_BUILD_META`), so no client chunk contains it.
 */
export function pagesBuildId(): string {
  // Spelled out so the build replaces this identifier with the id literal.
  return typeof __VOID_PAGES_BUILD_ID__ === 'string' ? __VOID_PAGES_BUILD_ID__ : '';
}
