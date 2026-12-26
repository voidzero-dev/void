import { ROUTE_EXTENSIONS } from '../shared/file-extensions.ts';
import type { OwnMiddleware } from '../shared/handler-middleware.ts';
import { parseRouteSegment } from '../shared/route-segment.ts';

export type RouteEnvironment = 'dev' | 'prod';

export type RouteDefinition = {
  /** URL pattern, e.g. "/api/users/:id" */
  pattern: string;
  /** HTTP methods detected from named exports (e.g. ["GET", "POST"]) */
  methods: Array<string>;
  /** Parameter names extracted from the pattern */
  params: Array<string>;
  /** Whether this route has a catch-all parameter */
  catchAll: boolean;
  /** Environment restriction: "dev", "prod", or null */
  env: RouteEnvironment | null;
  /** Original relative file path */
  filePath: string;
  /** Whether the handler of a `GET` can have middleware of its own, as `defineHandler()` adds it. */
  ownMiddleware?: Exclude<OwnMiddleware, 'none'> | undefined;
  /**
   * The `callers` names the file's `export const allowApps` lists, for every method it exports.
   * Unset when the file has no `allowApps`, so it takes no app calls.
   */
  allowApps?: ReadonlyArray<string>;
};

const ENV_SUFFIXES: Array<RouteEnvironment> = ['dev', 'prod'];

function parsePath(relativePath: string, isWebSocketRoute: boolean): RouteDefinition {
  const filePath = relativePath;

  // Normalize path separators
  let path = relativePath.replaceAll('\\', '/');

  // 1. Strip extension
  for (const ext of ROUTE_EXTENSIONS) {
    if (path.endsWith(`.${ext}`)) {
      path = path.slice(0, -(ext.length + 1));
      break;
    }
  }

  // 1b. Strip .ws segment for WebSocket routes
  if (isWebSocketRoute && path.endsWith('.ws')) {
    path = path.slice(0, -3);
  }

  // Split into segments for processing
  const segments = path.split('/');
  let filename = segments.pop() ?? '';

  // 2. Check for env suffix
  let env: RouteEnvironment | null = null;
  for (const suffix of ENV_SUFFIXES) {
    if (filename.endsWith(`.${suffix}`)) {
      env = suffix;
      filename = filename.slice(0, -(suffix.length + 1));
      break;
    }
  }

  // Reassemble segments
  segments.push(filename);

  // 3. Strip trailing "index"
  if (segments.at(-1) === 'index') {
    segments.pop();
  }

  // 4. Remove route groups: (groupname)
  const filtered = segments.filter((s) => !s.startsWith('(') || !s.endsWith(')'));

  // 5. Convert dynamic segments
  const params: Array<string> = [];
  let catchAll = false;

  const converted = filtered.map((segment) => {
    // Two bracket groups, as in [from]-[to], are not one param.
    const whole = segment.startsWith('[') && segment.endsWith(']') && !/\].*\[/.test(segment);
    // [...param] - catch-all with named param
    if (whole && segment.startsWith('[...')) {
      const paramName = segment.slice(4, -1);
      catchAll = true;
      if (paramName) {
        params.push(paramName);
        return `:${paramName}{.+}`;
      }
      return '*';
    }
    // [param] - single dynamic param
    if (whole) {
      const paramName = segment.slice(1, -1);
      params.push(paramName);
      return `:${paramName}`;
    }
    if (!/\[[^\]]*\]/.test(segment)) {
      return segment;
    }
    // ~[username] - fixed text around one param. Hono only reads a param at the
    // start of a segment, so the pattern keeps the bracket form.
    const parsed = parseRouteSegment(segment);
    if (parsed.kind !== 'mixed' || /[{}]/.test(parsed.name)) {
      throw new Error(
        `Route '${path}': '${segment}' is not a valid path segment. A segment can combine fixed text with one [param], such as ~[username] or [id].json. A catch-all [...param] must be the whole segment.`,
      );
    }
    if (isWebSocketRoute) {
      throw new Error(
        `WebSocket route '${path}': '${segment}' combines fixed text with a param, which WebSocket routes don't support. Use a whole-segment [param].`,
      );
    }
    params.push(parsed.name);
    return segment;
  });

  // 6. Build pattern with leading /
  const pattern = '/' + converted.join('/');

  return {
    pattern,
    methods: [], // populated by scanner via export detection
    params,
    catchAll,
    env,
    filePath,
  };
}

/**
 * Parse a route filename (relative to routes/) into a RouteDefinition.
 *
 * Rules (applied in order):
 * 1. Strip file extension (.ts, .tsx, .js, .jsx, .mts, .mjs)
 * 2. Check for env suffix (.dev, .prod) → strip and record
 * 3. Strip trailing "index" segment
 * 4. Remove route group directories: (groupname)
 * 5. Convert [param] → :param, [...param] → :param{.+}, [...] → *. A segment with fixed
 *    text around one param, such as ~[username], keeps its bracket form.
 * 6. Prefix with /
 */
export function parseRouteFilename(relativePath: string): RouteDefinition {
  return parsePath(relativePath, false);
}

/** Parse a `.ws.*` route filename into a regular route definition. */
export function parseWebSocketFilename(relativePath: string): RouteDefinition {
  return parsePath(relativePath, true);
}

export function isRouteEnabledForEnvironment(
  route: Pick<RouteDefinition, 'env'>,
  environment?: RouteEnvironment,
): boolean {
  return environment === undefined || route.env === null || route.env === environment;
}
