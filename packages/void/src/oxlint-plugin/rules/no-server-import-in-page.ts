import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, toSlash } from 'pathslash';
import type { Rule } from 'vite-plus/lint/plugins';
import { CLIENT_STUBS } from '../../client-stubs.ts';
import { visitImports } from './import-source.ts';

const pagesFolders = new Map<string, string | undefined>();

/** The folder with the app's pages, or nothing if that isn't certain. */
function readPagesFolder(root: string): string | undefined {
  const isConfigured = ['void.config.ts', 'void.json']
    .map((name) => join(root, name))
    .some((file) => existsSync(file) && readFileSync(file, 'utf8').includes('sourceDir'));
  if (!isConfigured) {
    return join(root, 'pages');
  }
  // Loaded only here, because it runs the config.
  const { resolvePagesDir } = createRequire(import.meta.url)(
    '#self/project-paths',
  ) as typeof import('../../project-paths.ts');
  try {
    return resolvePagesDir(root);
  } catch {
    return undefined;
  }
}

/** The pages of the app around `directory`. Another framework's pages/ has its own rules. */
function findPagesFolder(directory: string): string | undefined {
  if (!pagesFolders.has(directory)) {
    const manifest = join(directory, 'package.json');
    const parent = dirname(directory);
    let folder: string | undefined;
    if (existsSync(manifest)) {
      const { dependencies, devDependencies } = JSON.parse(
        readFileSync(manifest, 'utf8'),
      ) as Record<'dependencies' | 'devDependencies', Record<string, string> | undefined>;
      const usesPages = Object.keys({ ...dependencies, ...devDependencies }).some((name) =>
        /^@void\/(?:react|vue|svelte|solid)$/.test(name),
      );
      folder = usesPages ? readPagesFolder(directory) : undefined;
    } else if (parent !== directory) {
      folder = findPagesFolder(parent);
    }
    pagesFolders.set(directory, folder);
  }
  return pagesFolders.get(directory);
}

/**
 * Whether Void loads the file in the browser as a page, a layout or an error page. Loaders and
 * actions are in `.server` files. An island page and the `_Name` components beside it can be
 * server-only.
 */
function isBrowserPage(filename: string): boolean {
  const file = toSlash(filename);
  if (!/\.(?:tsx|jsx|vue|svelte)$/.test(file) || /\.(?:server|island)\.\w+$/.test(file)) {
    return false;
  }
  const folder = findPagesFolder(dirname(file));
  return (
    folder !== undefined &&
    file.startsWith(`${folder}/`) &&
    file
      .slice(folder.length + 1)
      .split('/')
      .every((part) => !part.startsWith('_') || /^_(?:layouts$|(?:error|not-found)\.)/.test(part))
  );
}

/** What the file is, and where it can get data from the server instead. */
function describePage(filename: string) {
  const file = toSlash(filename);
  const isLayout = /\/(?:layout\.\w|_layouts\/)/.test(file);
  if (isLayout || /\/_(?:error|not-found)\./.test(file)) {
    return {
      kind: isLayout ? 'layout' : 'error page',
      instead: 'Load the data in middleware, and read it with useShared().',
    };
  }
  const page = basename(file).replace(/\.\w+$/, '');
  return {
    kind: 'page',
    instead: `Use it in ${page}.server.ts, and pass the result as a prop.`,
  };
}

/** Reports a page that imports an entry that the client build replaces with a stand-in. */
export const noServerImportInPageRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    if (!isBrowserPage(context.filename)) {
      return {};
    }
    // Code for the server only can use the entry, and the build removes it from the browser's copy.
    if (
      /import\.meta\.env\.SSR|onServerPrefetch|typeof (?:window|document)\b/.test(
        context.sourceCode.text,
      )
    ) {
      return {};
    }
    const { kind, instead } = describePage(context.filename);
    return visitImports(context, (_context, { node, specifier, typeOnly }) => {
      if (!typeOnly && CLIENT_STUBS.has(specifier)) {
        context.report({
          node,
          message: `This ${kind} also runs in the browser, where '${specifier}' doesn't work. ${instead}`,
        });
      }
    });
  },
};
