import { join, relative } from 'pathslash';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { publicRoutePattern } from '../shared/route-segment.ts';
import { appCallers, grantedAppCalls, readAllowApps } from './app-callers.ts';
import { detectHttpExports } from './detect-exports.ts';

/** A way in for another app: `app` may send `method`, or open a WebSocket, at `path`. */
export type AppCallEntryPoint = { app: string; method: string; path: string; file: string };

/** Every way in for other apps, by app, with the WebSocket routes first. */
export function appCallEntryPoints(
  analysis: Pick<ApplicationAnalysis, 'root' | 'config' | 'paths' | 'routes' | 'websockets'>,
): Array<AppCallEntryPoint> {
  const callers = appCallers(analysis.config);
  if (!callers) {
    return [];
  }
  const { routesDir } = analysis.paths;
  const entries = [
    ...analysis.websockets.map((route) => ({ ...route, methods: ['WebSocket'] })),
    ...analysis.routes.map((route) => {
      const path = join(routesDir, route.filePath);
      const methods = detectHttpExports(path);
      return {
        ...route,
        methods: methods.length > 0 ? methods : ['ANY'],
        allowApps: readAllowApps(path, route.filePath),
      };
    }),
  ].flatMap(({ allowApps, filePath, methods, pattern }) =>
    grantedAppCalls(callers, { allowApps, filePath }).flatMap((app) =>
      methods.map((method) => ({
        app,
        method,
        path: publicRoutePattern(pattern),
        file: relative(analysis.root, join(routesDir, filePath)),
      })),
    ),
  );
  return Object.keys(callers).flatMap((app) => entries.filter((entry) => entry.app === app));
}

/** `Called by` in `void deploy` and `void info`: each app, then what it may call. */
export function formatAppCallEntryPoints(
  entries: ReadonlyArray<AppCallEntryPoint>,
  columns: ReadonlyArray<'method' | 'path' | 'file'>,
): string {
  const row = (entry: AppCallEntryPoint) =>
    columns
      .map((key) => entry[key].padEnd(Math.max(...entries.map((other) => other[key].length))))
      .join('  ')
      .trimEnd();
  return entries
    .flatMap((entry, index) =>
      entry.app === entries[index - 1]?.app ? [row(entry)] : [entry.app, row(entry)],
    )
    .join('\n');
}
