import { decodeFilePath } from './file-path.ts';
import { matchSegmentPattern } from './pattern.ts';

/** The `paths` of a middleware file. One without `paths` covers every path. */
export type MiddlewarePathList = ReadonlyArray<string>;
export const EVERY_PATH: MiddlewarePathList = ['/**'];

function pathMatcher(pattern: string): (path: string) => boolean {
  if (pattern === '/**') {
    return () => true;
  }
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    const depth = prefix.split('/').length;
    return (path) => matchSegmentPattern(prefix, path.split('/', depth).join('/'));
  }
  return (path) => matchSegmentPattern(pattern, path);
}

/**
 * The one way to read a path, or null when servers can read it in different ways: with an encoded or
 * a doubled slash, a backslash, a dot segment, or a character that was encoded twice.
 */
function readPlainPath(path: string): string | null {
  const decoded = decodeFilePath(path);
  return /[%\\]|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded) ||
    decoded.split('/').length !== path.split('/').length
    ? null
    : decoded;
}

/**
 * Whether the `paths` of a middleware file cover a path, however the request spells it. An entry with
 * `!` leaves a path out. That can turn off a sign-in check, so it only counts for a path that can't be
 * read in another way.
 */
export function middlewarePathMatcher(paths: MiddlewarePathList): (path: string) => boolean {
  const covers = paths.filter((entry) => !entry.startsWith('!')).map(pathMatcher);
  const excludes = paths
    .filter((entry) => entry.startsWith('!'))
    .map((entry) => pathMatcher(entry.slice(1)));
  return (path) => {
    const decoded = decodeFilePath(path);
    // `//account/a.pdf` leads to a file below `/account`, so its middleware decides about it too.
    const isCovered = [path, decoded, decoded.replaceAll(/\/{2,}/g, '/')].some((spelling) =>
      covers.some((matches) => matches(spelling)),
    );
    const plain = isCovered && excludes.length > 0 ? readPlainPath(path) : null;
    return isCovered && !(plain !== null && excludes.some((matches) => matches(plain)));
  };
}

/**
 * Whether the `paths` of a middleware file leave out a whole folder, such as `/assets/`, and not only
 * some of its files.
 */
export const leavesOutFolder = (paths: MiddlewarePathList, folder: string): boolean =>
  paths.some(
    (entry) =>
      entry.startsWith('!') &&
      entry.endsWith('/**') &&
      pathMatcher(entry.slice(1))(folder.slice(0, -1)),
  );

/** Whether any of these middleware files covers a path. */
export function anyMiddlewareMatcher(
  middleware: ReadonlyArray<MiddlewarePathList>,
): (path: string) => boolean {
  const matchers = middleware.map(middlewarePathMatcher);
  return (path) => matchers.some((matches) => matches(path));
}
