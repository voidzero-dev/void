import { join, relative } from 'pathslash';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { publicRoutePattern } from '../shared/route-segment.ts';
import { appCallers, readAllowApps } from './app-callers.ts';
import { detectHttpExports } from './detect-exports.ts';
import type { RouteDefinition } from './parse-filename.ts';

/** A way in for another app: `app` may send `method`, or open a WebSocket, at `path`. */
export type AppCallEntryPoint = { app: string; method: string; path: string; file: string };

/**
 * Every way in for other apps, by app, with the WebSocket routes first. `scanned` are the routes a
 * deploy made its manifest from, so the list says what it uploads. Without them, this reads the files.
 */
export function appCallEntryPoints(
  analysis: Pick<ApplicationAnalysis, 'root' | 'config' | 'paths' | 'routes' | 'websockets'>,
  scanned?: ReadonlyArray<RouteDefinition>,
): Array<AppCallEntryPoint> {
  const callers = appCallers(analysis.config);
  if (!callers) {
    return [];
  }
  const { routesDir } = analysis.paths;
  const routes =
    scanned ??
    analysis.routes.map((route) => {
      const path = join(routesDir, route.filePath);
      const allowApps = readAllowApps(path, route.filePath);
      return { ...route, methods: detectHttpExports(path), allowApps };
    });
  const entries = [
    ...analysis.websockets.map((route) => ({ ...route, methods: ['WebSocket'] })),
    ...routes,
  ].flatMap(({ allowApps, filePath, methods, pattern }) =>
    (methods.length > 0 ? methods : ['ANY']).map((method) => ({
      apps: allowApps ?? [],
      method,
      path: publicRoutePattern(pattern),
      file: relative(analysis.root, join(routesDir, filePath)),
    })),
  );
  return Object.keys(callers).flatMap((app) =>
    entries.flatMap(({ apps, ...entry }) => (apps.includes(app) ? [{ app, ...entry }] : [])),
  );
}

/** `Called by` in `void deploy` and `void info`: each app, then what it may call. */
export function formatAppCallEntryPoints(
  entries: ReadonlyArray<AppCallEntryPoint>,
  columns: ReadonlyArray<'method' | 'path' | 'file'>,
): string {
  const widths = columns.map((key) =>
    entries.reduce((width, entry) => Math.max(width, entry[key].length), 0),
  );
  // One app, the usual case, needs no indent to tell it from its routes.
  const indent = entries[0]?.app === entries.at(-1)?.app ? '' : '  ';
  const row = (entry: AppCallEntryPoint) =>
    indent +
    columns
      .map((key, index) => entry[key].padEnd(widths[index]))
      .join('  ')
      .trimEnd();
  return entries
    .flatMap((entry, index) =>
      entry.app === entries[index - 1]?.app ? [row(entry)] : [entry.app, row(entry)],
    )
    .join('\n');
}
