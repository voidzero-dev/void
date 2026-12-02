import type { Plugin } from 'vite';
import { DEFAULT_WORKER_ENVIRONMENT_NAME } from './plugin-worker-environment.ts';

type OutputLike = { minify?: unknown; keepNames?: unknown; comments?: unknown } | undefined;

const KEEP_NAMES = { function: true, class: true };

/**
 * Minifies the native Worker (`void_worker`) of an app without a meta framework when the app
 * and its Vite plugins leave minification unset. Function and class names are kept, and
 * comments are removed as `build.minify: true` would remove them.
 *
 * Vite resolves an unset `build.minify` of a server environment to `false`, the same value as
 * an explicit `false`, so "unset" is read before resolution, in a `post` hook of an
 * `enforce: 'post'` plugin. Nothing is set in the config: the defaults are applied to the
 * output options, and only while the resolved config and the options other `outputOptions`
 * hooks pass on still hold Vite's default. So a later hook that sets `build.minify: true`,
 * any `output.minify`, or `minify`/`comments` in `outputOptions` gets exactly that. A `post` plugin listed after Void that sets `build.minify: false` is the one case
 * this can't see.
 */
export function workerMinifyPlugin(enabled: boolean): Plugin {
  let unset = false;
  return {
    name: 'void:worker-minify',
    enforce: 'post',
    apply: 'build',
    configEnvironment: {
      order: 'post',
      handler(name, { build }) {
        if (!enabled || name !== DEFAULT_WORKER_ENVIRONMENT_NAME) {
          return;
        }
        const outputs: Array<OutputLike> = [
          build?.rolldownOptions?.output,
          build?.rollupOptions?.output,
        ].flat();
        unset =
          build?.minify === undefined && !outputs.some((output) => output?.minify !== undefined);
      },
    },
    outputOptions(output) {
      if (!unset || this.environment.name !== DEFAULT_WORKER_ENVIRONMENT_NAME) {
        return;
      }
      const { build } = this.environment.config;
      const raw: Array<OutputLike> = [build.rolldownOptions?.output].flat();
      // Apply the defaults only to what Vite made of an unset minifier: `dce-only`. A later
      // config hook, several outputs, or an earlier `outputOptions` hook leave it alone.
      if (
        build.minify !== false ||
        raw.length > 1 ||
        raw[0]?.minify !== undefined ||
        output.minify !== 'dce-only'
      ) {
        return;
      }
      const set = raw[0]?.comments;
      const own = typeof set === 'object' && set !== null ? (set as Record<string, unknown>) : {};
      // Vite keeps every comment kind when nothing minifies; drop the kinds left at that default.
      const viteDefault = { annotation: true, jsdoc: true, legal: true, ...own };
      const comments = output.comments;
      const untouched =
        typeof comments === 'object' &&
        Object.entries(viteDefault).every(
          ([kind, value]) => (comments as Record<string, unknown>)[kind] === value,
        );
      return {
        ...output,
        minify:
          output.keepNames === undefined
            ? { compress: { keepNames: KEEP_NAMES }, mangle: { keepNames: KEEP_NAMES } }
            : true,
        ...(untouched && { comments: { annotation: false, jsdoc: false, legal: false, ...own } }),
      };
    },
  };
}
