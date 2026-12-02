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
 * final output options, and only while the resolved config still has Vite's default. So a
 * later hook that sets `build.minify: true` or any `output.minify` gets exactly that, comments
 * included. A `post` plugin listed after Void that sets `build.minify: false` is the one case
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
      // A later hook set a minifier, or several outputs leave it to the app.
      if (build.minify !== false || raw.length > 1 || raw[0]?.minify !== undefined) {
        return;
      }
      const comments = raw[0]?.comments;
      return {
        ...output,
        minify:
          output.keepNames === undefined
            ? { compress: { keepNames: KEEP_NAMES }, mangle: { keepNames: KEEP_NAMES } }
            : true,
        comments:
          typeof comments === 'boolean'
            ? comments
            : {
                annotation: false,
                jsdoc: false,
                legal: false,
                ...(comments as Record<string, boolean> | undefined),
              },
      };
    },
  };
}
