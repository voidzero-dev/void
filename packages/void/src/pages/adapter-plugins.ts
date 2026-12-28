import type { Plugin } from 'vite';
import { resolvePagesDir } from '../project-paths.ts';

/** The `api` key of a plugin that `voidPlugin({ root })` calls with the app's folder. */
export const PROJECT_ROOT_API = 'voidProjectRoot';

/**
 * Makes an adapter's plugins for the current folder, and again for the `root` of `voidPlugin()`.
 *
 * The app calls the adapter while Vite loads its config, so the adapter can't know that `root` yet.
 * `voidPlugin()` passes it on before the adapter's own `config` hooks run. The new plugins' hooks
 * then replace the ones that Vite already has in its list, so `create` has to return the same plugins
 * in the same order for every folder.
 */
export function createAdapterPlugins(
  create: (root: string, pagesDir: string) => Array<Plugin>,
): Array<Plugin> {
  const createFor = (root: string) => create(root, resolvePagesDir(root));
  const plugins = createFor(process.cwd());
  plugins[0].api = {
    [PROJECT_ROOT_API](root: string) {
      createFor(root).forEach((plugin, index) => Object.assign(plugins[index], plugin));
    },
  };
  return plugins;
}
