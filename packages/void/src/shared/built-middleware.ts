import { existsSync, readFileSync } from 'node:fs';
import { EVERY_PATH } from '@void/edge';
import { writeFileAtomic } from './atomic-write.ts';

/** The middleware that a built Worker runs, as far as a deploy has to know. */
export type BuiltMiddleware = {
  /** The files in `middleware/`, with their `paths`. */
  files: Array<{ file: string; paths?: Array<string> }>;
  /** The patterns of pages and routes with middleware of their own, or where the build can't tell. */
  guarded: Array<string>;
};

/** Beside the Worker directory, so no deploy uploads it as a module. */
const builtMiddlewarePath = (workerDir: string) =>
  `${workerDir.replace(/\/+$/, '')}.middleware.json`;

/**
 * Records the middleware of the Worker in `workerDir`, as it was compiled. The files can change after
 * that, before `void deploy --skip-build` or by the build itself, and the Worker's don't.
 */
export function recordBuiltMiddleware(workerDir: string, middleware: BuiltMiddleware): void {
  writeFileAtomic(builtMiddlewarePath(workerDir), JSON.stringify(middleware));
}

/** What `recordBuiltMiddleware` wrote. Undefined for a build from before, whose app takes no pages. */
export function readBuiltMiddleware(workerDir: string): BuiltMiddleware | undefined {
  const path = builtMiddlewarePath(workerDir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as BuiltMiddleware) : undefined;
}

/** A page with `trailingSlash` answers at the URL with the slash too. */
export const withTrailingSlash = (pattern: string): Array<string> =>
  pattern.endsWith('/') ? [pattern] : [pattern, `${pattern}/`];

/**
 * The paths of each middleware that runs before a stored page. A platform's router has a page's copy,
 * and lets the app decide about it on these paths.
 */
export function listPageMiddleware({ files, guarded }: BuiltMiddleware): Array<Array<string>> {
  return [
    ...files.map(({ paths = EVERY_PATH }) => [...paths]),
    ...(guarded.length > 0 ? [guarded.flatMap(withTrailingSlash)] : []),
  ];
}
