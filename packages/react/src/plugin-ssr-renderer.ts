import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'pathslash';
import type { Plugin } from 'vite';

const STREAMING_RENDERER_ID = '\0void-react:react-dom-server';
const PAGES_SERVER_RUNTIME = resolve(
  fileURLToPath(new URL('./runtime/pages-server', import.meta.url)),
);
const RUNTIME_EXTENSION = /\.(?:mjs|ts)(?:\?.*)?$/;
const STATIC_EDGE = 'react-dom/static.edge';
const STATIC_EDGE_FILE = /[\\/]react-dom[\\/]static\.edge\.js$/;

function isPagesServerRuntime(importer: string | undefined): boolean {
  return importer !== undefined && importer.replace(RUNTIME_EXTENSION, '') === PAGES_SERVER_RUNTIME;
}

function hasEdgeBuilds(reactDomDir: string): boolean {
  return (
    existsSync(edgeBuild(reactDomDir, 'production')) &&
    existsSync(edgeBuild(reactDomDir, 'development'))
  );
}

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
        if (!isPagesServerRuntime(importer)) {
          return null;
        }
        const manifest = await this.resolve('react-dom/package.json', importer, { skipSelf: true });
        if (!manifest) {
          return null;
        }
        const dir = dirname(manifest.id);
        if (!hasEdgeBuilds(dir)) {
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

/**
 * The dev counterpart. React's `react-dom/static.edge` entry loads only the
 * streaming edge build, so the Worker's dependency optimizer prebundles it with
 * that build's `renderToReadableStream` added to its exports, and the adapter's
 * own import resolves there. The dev Worker then never transforms or evaluates
 * the legacy renderer on start. The added export leaves application imports of
 * either entry unchanged.
 */
export function devStreamingServerRendererPlugin(): Plugin {
  let enabled = false;
  const addStreamingExport = {
    name: 'void-react:streaming-server-renderer-export',
    transform: {
      filter: { id: STATIC_EDGE_FILE },
      handler(code: string) {
        return `${code}
var streaming;
if (process.env.NODE_ENV === 'production') {
  streaming = require('./cjs/react-dom-server.edge.production.js');
} else {
  streaming = require('./cjs/react-dom-server.edge.development.js');
}
exports.renderToReadableStream = streaming.renderToReadableStream;
`;
      },
    },
  };
  return {
    name: 'void-react:dev-streaming-server-renderer',
    apply: 'serve',
    config(config) {
      const root = resolve(config.root ?? process.cwd());
      try {
        const manifest = createRequire(join(root, 'package.json')).resolve(
          'react-dom/package.json',
        );
        const dir = dirname(manifest);
        enabled = hasEdgeBuilds(dir) && existsSync(join(dir, 'static.edge.js'));
      } catch {
        enabled = false;
      }
    },
    configEnvironment(_name, environment) {
      if (enabled && environment.resolve?.conditions?.includes('workerd')) {
        return {
          optimizeDeps: {
            include: [STATIC_EDGE],
            rolldownOptions: { plugins: [addStreamingExport] },
          },
        };
      }
    },
    applyToEnvironment: (environment) => environment.config.resolve.conditions.includes('workerd'),
    resolveId: {
      order: 'pre',
      filter: { id: /^react-dom\/server$/ },
      async handler(_source, importer) {
        if (!enabled || !isPagesServerRuntime(importer)) {
          return null;
        }
        return this.resolve(STATIC_EDGE, importer, { skipSelf: true });
      },
    },
  };
}
