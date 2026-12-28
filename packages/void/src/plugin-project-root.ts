import { realpathSync } from 'node:fs';
import type { Plugin, PluginOption } from 'vite';
import { PROJECT_ROOT_API } from './pages/adapter-plugins.ts';

type AdapterPlugin = Plugin<{ [PROJECT_ROOT_API]?: (root: string) => void } | undefined>;

/** The plugins in a Vite config, which can be nested, promised or left out with `false`. */
async function flattenPlugins(option: PluginOption): Promise<Array<AdapterPlugin>> {
  const plugin = await option;
  if (Array.isArray(plugin)) {
    return (await Promise.all(plugin.map(flattenPlugins))).flat();
  }
  return plugin ? [plugin] : [];
}

/** Makes the page adapter use the `root` of `voidPlugin()`, and checks that Vite uses it too. */
export function projectRootPlugin(root: string): Plugin {
  // Fails for a folder that doesn't exist, before the other plugins create `.void/` in it.
  const realRoot = realpathSync.native(root);
  return {
    name: 'void:project-root',
    enforce: 'pre',
    config: {
      order: 'pre',
      async handler({ plugins }) {
        for (const plugin of await flattenPlugins(plugins)) {
          plugin.api?.[PROJECT_ROOT_API]?.(root);
        }
      },
    },
    configResolved(config) {
      if (realpathSync.native(config.root) !== realRoot) {
        throw new Error(
          `voidPlugin: "root" is ${root}, but Vite's root is ${config.root}. ` +
            'Set the same folder in the Vite config, such as `root: import.meta.dirname` beside `plugins`.',
        );
      }
    },
  };
}
