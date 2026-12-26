import type { AppCallGate, AppCallRoute } from '@void/deploy-core';
import { join, relative } from 'pathslash';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { publicRoutePattern } from '../shared/route-segment.ts';
import { appCallers, readAllowApps } from './app-callers.ts';
import { detectHttpExports } from './detect-exports.ts';

/** A way in for another app: `app` may send `method`, or open a WebSocket, at `path`. */
export type AppCallEntryPoint = { app: string; method: string; path: string; file?: string };

type AppCallRouteFile = AppCallRoute & { file?: string };

/** Every way in for other apps that `gate` opens, by app, with the WebSocket routes first. */
export function appCallEntryPoints(
  gate:
    | (AppCallGate & {
        appCallRoutes: ReadonlyArray<AppCallRouteFile>;
        appCallSocketRoutes?: ReadonlyArray<AppCallRouteFile>;
      })
    | undefined,
): Array<AppCallEntryPoint> {
  const routes: Array<AppCallRouteFile> = [
    ...(gate?.appCallSocketRoutes ?? []).map((route) => ({ ...route, methods: ['WebSocket'] })),
    ...(gate?.appCallRoutes ?? []),
  ];
  return Object.keys(gate?.callers ?? {}).flatMap((app) =>
    routes.flatMap(({ apps, methods = ['ANY'], pattern, file }) =>
      apps.includes(app)
        ? methods.map((method) => ({
            app,
            method,
            path: publicRoutePattern(pattern),
            ...(file !== undefined && { file }),
          }))
        : [],
    ),
  );
}

/** The same for the app's files as they are now, with the file that opens each. */
export function scanAppCallEntryPoints(
  analysis: Pick<ApplicationAnalysis, 'root' | 'config' | 'paths' | 'routes' | 'websockets'>,
): Array<AppCallEntryPoint> {
  const callers = appCallers(analysis.config);
  if (!callers) {
    return [];
  }
  const source = (filePath: string) => join(analysis.paths.routesDir, filePath);
  const file = (filePath: string) => relative(analysis.root, source(filePath));
  return appCallEntryPoints({
    callers,
    appCallSocketRoutes: analysis.websockets.map(({ filePath, pattern, allowApps = [] }) => ({
      pattern,
      apps: [...allowApps],
      file: file(filePath),
    })),
    appCallRoutes: analysis.routes.map(({ filePath, pattern }) => {
      const methods = detectHttpExports(source(filePath));
      return {
        pattern,
        ...(methods.length > 0 && { methods }),
        apps: [...(readAllowApps(source(filePath), filePath) ?? [])],
        file: file(filePath),
      };
    }),
  });
}

/** `Called by` in `void deploy` and `void info`: each app, then what it may call. */
export function formatAppCallEntryPoints(
  entries: ReadonlyArray<AppCallEntryPoint>,
  columns: ReadonlyArray<'method' | 'path' | 'file'>,
): string {
  const widths = columns.map((key) =>
    entries.reduce((width, entry) => Math.max(width, (entry[key] ?? '').length), 0),
  );
  // One app, the usual case, needs no indent to tell it from its routes.
  const indent = entries[0]?.app === entries.at(-1)?.app ? '' : '  ';
  const row = (entry: AppCallEntryPoint) =>
    indent +
    columns
      .map((key, index) => (entry[key] ?? '').padEnd(widths[index]))
      .join('  ')
      .trimEnd();
  return entries
    .flatMap((entry, index) =>
      entry.app === entries[index - 1]?.app ? [row(entry)] : [entry.app, row(entry)],
    )
    .join('\n');
}
