import { existsSync, readFileSync } from 'node:fs';
import type { AppCallGate, AppCallRoute } from '@void/deploy-core';
import type { VoidConfig } from '../config.ts';
import { writeFileAtomic } from './atomic-write.ts';

/** Beside the Worker directory, so no deploy uploads it as a module. */
const builtAppCallsPath = (workerDir: string) => `${workerDir.replace(/\/+$/, '')}.app-calls.json`;

/**
 * Records which apps the Worker in `workerDir` lets call it, as it was compiled. A deploy sends,
 * checks and prints this: a build can write route files, and put them back, around its compilation.
 */
export function recordBuiltAppCalls(workerDir: string, gate: AppCallGate | undefined): void {
  // An empty gate is authoritative. Only older builds need the source fallback.
  writeFileAtomic(
    builtAppCallsPath(workerDir),
    JSON.stringify(gate ?? { callers: {}, appCallRoutes: [] }),
  );
}

/** What `recordBuiltAppCalls` wrote, or `undefined` for a build without metadata. */
export function readBuiltAppCalls(workerDir: string): AppCallGate | undefined {
  const path = builtAppCallsPath(workerDir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as AppCallGate) : undefined;
}

/**
 * What a deploy to a platform allows: a caller that the Worker was built with, and that `callers`
 * still gives the same project. So removing one takes effect without a new build. `scanned` answers
 * for an output from before builds recorded this.
 */
export function deployedAppCalls(
  workerDir: string,
  config: Pick<VoidConfig, 'callers'>,
  scanned: () => AppCallGate | undefined,
): AppCallGate | undefined {
  const built = readBuiltAppCalls(workerDir);
  if (!built) {
    return scanned();
  }
  const callers = Object.fromEntries(
    Object.entries(built.callers).filter(([app, { project }]) => config.callers?.[app] === project),
  );
  if (Object.keys(callers).length === 0) {
    return undefined;
  }
  const allowed = (routes: ReadonlyArray<AppCallRoute> = []) =>
    routes.map((route) => ({
      ...route,
      apps: route.apps.filter((app) => Object.hasOwn(callers, app)),
    }));
  const sockets = allowed(built.appCallSocketRoutes);
  return {
    callers,
    appCallRoutes: allowed(built.appCallRoutes),
    ...(sockets.some(({ apps }) => apps.length > 0) && { appCallSocketRoutes: sockets }),
  };
}
