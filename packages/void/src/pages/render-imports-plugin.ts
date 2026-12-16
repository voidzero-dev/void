import { existsSync } from 'node:fs';
import MagicString from 'magic-string';
import { relative } from 'pathslash';
import { normalizePath, parseSync } from 'vite';
import type { Plugin } from 'vite';

const RECORD_IMPORT = '__voidRecordRenderImport';
const MODULE_RE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;

function stringLiteralValue(source: string): string | undefined {
  const quote = source[0];
  if ((quote !== '"' && quote !== "'" && quote !== '`') || source.at(-1) !== quote) {
    return undefined;
  }
  const value = source.slice(1, -1);
  return /[\\'"`]|\$\{/.test(value) ? undefined : value;
}

/**
 * Records the app modules a page render loads with `import()`, so the page's HTML can link the
 * CSS of the lazy components it rendered. Rewrites the server environment's app modules only:
 * `import('./Chart')` becomes a call that notes `src/Chart.tsx`, the module's path from the app
 * root and its client manifest key, and returns the module through a recording view.
 */
export function pagesRenderImportsPlugin(root: string, pagesDir: string): Plugin {
  const normalizedRoot = normalizePath(root);
  return {
    name: 'void:pages-render-imports',
    // After framework compilers, glob imports and variable dynamic imports become `import('…')`.
    enforce: 'post',
    applyToEnvironment: (environment) => environment.config.consumer === 'server',
    transform: {
      filter: { code: 'import(' },
      async handler(code, id) {
        const file = normalizePath(id.split('?', 1)[0]);
        // App code only: not Void's own modules, packages, virtual modules or server-only files.
        // An app without Pages renders no pages, so its imports stay as they are.
        if (
          !existsSync(pagesDir) ||
          !file.startsWith(normalizedRoot + '/') ||
          file.includes('/node_modules/') ||
          !MODULE_RE.test(file) ||
          /\.server\.[^/]+$/.test(file)
        ) {
          return;
        }
        let parsed: ReturnType<typeof parseSync>;
        try {
          parsed = parseSync(file, code, { lang: 'js' });
        } catch {
          return;
        }
        if (parsed.errors.length > 0) {
          return;
        }
        const output = new MagicString(code);
        for (const { start, end, moduleRequest } of parsed.module.dynamicImports) {
          const specifier = stringLiteralValue(code.slice(moduleRequest.start, moduleRequest.end));
          if (specifier === undefined) {
            continue;
          }
          const resolved = await this.resolve(specifier, id);
          if (!resolved || resolved.external || resolved.id.startsWith('\0')) {
            continue;
          }
          const target = normalizePath(resolved.id.split('?', 1)[0]);
          if (target.includes('/node_modules/') || /\.server\.[^/]+$/.test(target)) {
            continue;
          }
          output.prependLeft(start, `${RECORD_IMPORT}(${JSON.stringify(relative(root, target))}, `);
          output.appendRight(end, ')');
        }
        if (!output.hasChanged()) {
          return;
        }
        output.prepend(
          `import { recordRenderImport as ${RECORD_IMPORT} } from "void/pages-protocol";\n`,
        );
        return { code: output.toString(), map: output.generateMap({ hires: 'boundary' }) };
      },
    },
  };
}
