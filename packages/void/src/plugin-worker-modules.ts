import { readFileSync } from 'node:fs';
import { matchesGlob, relative } from 'pathslash';
import type { Plugin } from 'vite';
import { cloudflare } from './plugin-cloudflare.ts';
import type { WorkerConfig } from './plugin-cloudflare.ts';
import { DEFAULT_WORKER_ENVIRONMENT_NAME } from './plugin-worker-environment.ts';

export function cloudflareWithModuleRules(
  root: string,
  options: Parameters<typeof cloudflare>[0],
): Array<Plugin> {
  let rules: WorkerConfig['rules'] = [];
  return [
    {
      name: 'void:worker-modules',
      enforce: 'pre',
      applyToEnvironment: (environment) => environment.name === DEFAULT_WORKER_ENVIRONMENT_NAME,
      async resolveId(source, importer) {
        if (!rules?.length || !importer || source.includes('?') || source.startsWith('\0')) {
          return;
        }
        const result = await this.resolve(source, importer, { skipSelf: true });
        if (!result || result.external || result.id.includes('?')) {
          return;
        }
        const path = relative(root, result.id);
        const rule = rules.find((r) => r.globs.some((glob) => matchesGlob(path, glob)));
        if (rule) {
          return result.id + (rule.type === 'Text' ? '?raw' : '?void-data');
        }
      },
      load(id) {
        if (!id.endsWith('?void-data')) {
          return;
        }
        const file = id.slice(0, -'?void-data'.length);
        this.addWatchFile(file);
        return `export default Uint8Array.from(atob("${readFileSync(file, 'base64')}"), c => c.charCodeAt(0)).buffer;`;
      },
    },
    ...cloudflare({
      ...options,
      config(resolved) {
        // Prebuilt Workers must resolve module rules before upload.
        if (resolved.rules?.every((rule) => rule.type === 'Text' || rule.type === 'Data')) {
          rules = resolved.rules;
          delete resolved.rules;
        }
        return options.config(resolved);
      },
    }),
  ];
}
