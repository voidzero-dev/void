import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'pathslash';
import type { Plugin } from 'vite';

const STREAMING_RENDERER_ID = '\0void-react:react-dom-server';
const PAGES_SERVER_RUNTIME = resolve(
  fileURLToPath(new URL('./runtime/pages-server', import.meta.url)),
);
const RUNTIME_EXTENSION = /\.(?:mjs|ts)$/;

function edgeBuild(reactDomDir: string, mode: 'production' | 'development'): string {
  return join(reactDomDir, `cjs/react-dom-server.edge.${mode}.js`);
}

/**
 * React's `react-dom/server` entry for Workers also loads the legacy
 * `renderToString` renderer, which Pages never calls. A production Worker build
 * resolves the adapter's own import to the streaming edge build alone, keeping
 * React's NODE_ENV switch. Application imports of `react-dom/server` and
 * island rendering keep the full entry.
 */
export function streamingServerRendererPlugin(): Plugin {
  let reactDomDir: string | undefined;
  return {
    name: 'void-react:streaming-server-renderer',
    apply: 'build',
    applyToEnvironment: (environment) => environment.config.resolve.conditions.includes('workerd'),
    resolveId: {
      order: 'pre',
      filter: { id: /^react-dom\/server$/ },
      async handler(_source, importer) {
        if (
          importer === undefined ||
          importer.replace(RUNTIME_EXTENSION, '') !== PAGES_SERVER_RUNTIME
        ) {
          return null;
        }
        const manifest = await this.resolve('react-dom/package.json', importer, { skipSelf: true });
        if (!manifest) {
          return null;
        }
        const dir = dirname(manifest.id);
        if (
          !existsSync(edgeBuild(dir, 'production')) ||
          !existsSync(edgeBuild(dir, 'development'))
        ) {
          return null;
        }
        reactDomDir = dir;
        return STREAMING_RENDERER_ID;
      },
    },
    load: {
      filter: { id: /^\0void-react:react-dom-server$/ },
      handler() {
        if (reactDomDir === undefined) {
          return null;
        }
        return `'use strict';
if (process.env.NODE_ENV === 'production') {
  module.exports = require(${JSON.stringify(edgeBuild(reactDomDir, 'production'))});
} else {
  module.exports = require(${JSON.stringify(edgeBuild(reactDomDir, 'development'))});
}
`;
      },
    },
  };
}
