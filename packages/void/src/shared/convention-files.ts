import { listSourceFiles } from '../project/source-tree.ts';
import { isDeclarationFile, ROUTE_EXTENSIONS, SCRIPT_EXTENSIONS } from './file-extensions.ts';

const WELL_KNOWN_DIR = '.well-known';

/** Guards take route file extensions, so a guard that renders JSX can be `.tsx` or `.jsx`. */
export const DIRECTORY_MIDDLEWARE_FILES: ReadonlySet<string> = new Set(
  ROUTE_EXTENSIONS.map((extension) => `_middleware.${extension}`),
);

function isConventionPath(filePath: string): boolean {
  return filePath
    .replaceAll('\\', '/')
    .split('/')
    .every(
      (segment, index) =>
        !segment.startsWith('_') &&
        (!segment.startsWith('.') || (index === 0 && segment === WELL_KNOWN_DIR)),
    );
}

/** Whether a path relative to routes/ participates in HTTP or WebSocket routing. */
export function isRouteFile(filePath: string): boolean {
  return (
    !isDeclarationFile(filePath) &&
    isConventionPath(filePath) &&
    ROUTE_EXTENSIONS.some((ext) => filePath.endsWith(`.${ext}`))
  );
}

/** Handler files under `dir`, relative to it, skipping paths with a `_`-prefixed segment. */
function listFilesWithExtensions(dir: string, extensions: ReadonlyArray<string>): Array<string> {
  return listSourceFiles(dir).filter(
    (file) =>
      isConventionPath(file) &&
      !isDeclarationFile(file) &&
      extensions.some((extension) => file.endsWith(`.${extension}`)),
  );
}

/** Cron and queue handlers with .ts, .mts, .js, or .mjs extensions. */
export function listConventionFiles(dir: string): Array<string> {
  return listFilesWithExtensions(dir, SCRIPT_EXTENSIONS);
}

/** HTTP and WebSocket handlers, also allowing .tsx and .jsx for JSX. */
export function listRouteFiles(dir: string): Array<string> {
  return listFilesWithExtensions(dir, ROUTE_EXTENSIONS);
}
