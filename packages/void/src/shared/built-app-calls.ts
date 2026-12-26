import { existsSync, readFileSync } from 'node:fs';
import type { AppCallGate } from '@void/deploy-core';
import type { CompleteApplicationAnalysis } from '../application-routing.ts';
import type { VoidConfig } from '../config.ts';
import { appCallGate } from '../router/app-callers.ts';
import type { WebSocketRouteDefinition } from '../router/websocket.ts';
import { writeFileAtomic } from './atomic-write.ts';

/** Older builds recorded grants without the room classes compiled alongside them. */
export type BuiltAppCalls = AppCallGate & { webSockets?: Array<WebSocketRouteDefinition> };

/** Beside the Worker directory, so no deploy uploads it as a module. */
const builtAppCallsPath = (workerDir: string) => `${workerDir.replace(/\/+$/, '')}.app-calls.json`;

/**
 * Records which apps the Worker in `workerDir` lets call it, as it was compiled. A deploy sends,
 * checks and prints this: a build can write route files, and put them back, around its compilation.
 */
export function recordBuiltAppCalls(workerDir: string, gate: BuiltAppCalls | undefined): void {
  // An empty gate is authoritative. Only older builds need the source fallback.
  writeFileAtomic(
    builtAppCallsPath(workerDir),
    JSON.stringify(gate ?? { callers: {}, appCallRoutes: [] }),
  );
}

/** What `recordBuiltAppCalls` wrote, or `undefined` for a build without metadata. */
export function readBuiltAppCalls(workerDir: string): BuiltAppCalls | undefined {
  const path = builtAppCallsPath(workerDir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as BuiltAppCalls) : undefined;
}

type DeployedAppCalls = {
  gate: AppCallGate | undefined;
  webSockets: Array<WebSocketRouteDefinition>;
};

/** The same compiled routes must supply both the grants and the Durable Object bindings. */
export function deployedAppCalls(
  workerDir: string,
  analysis: CompleteApplicationAnalysis,
): DeployedAppCalls {
  const built = readBuiltAppCalls(workerDir);
  const webSockets = built?.webSockets ?? analysis.websockets;
  const gate = built
    ? restrictCallers(built, analysis.config)
    : appCallGate(analysis.config, analysis.scan.routes, {
        auth: analysis.authEnabled,
        webSockets,
      });
  if (gate?.appCallSocketRoutes) {
    const rooms = new Set(webSockets.map(({ pattern }) => pattern));
    const missing = gate.appCallSocketRoutes.find(({ pattern }) => !rooms.has(pattern));
    if (missing) {
      throw new Error(
        `deploy: Missing the room for ${missing.pattern}. Run \`void deploy\` without \`--skip-build\` to rebuild the Worker.`,
      );
    }
  }
  return { gate, webSockets };
}

function restrictCallers(
  built: AppCallGate,
  config: Pick<VoidConfig, 'callers'>,
): AppCallGate | undefined {
  const callers = Object.fromEntries(
    Object.entries(built.callers).filter(([app, { project }]) => config.callers?.[app] === project),
  );
  // Dispatch checks new connections. A waking room checks its compiled grants instead.
  for (const route of built.appCallSocketRoutes ?? []) {
    const removed = route.apps.find((app) => !Object.hasOwn(callers, app));
    if (removed !== undefined) {
      throw new Error(
        `deploy: Rebuild the Worker to revoke WebSocket access for "${removed}" on ${route.pattern}. Run \`void deploy\` without \`--skip-build\` so the room also closes existing connections.`,
      );
    }
  }
  if (Object.keys(callers).length === 0) {
    return undefined;
  }
  return {
    callers,
    appCallRoutes: built.appCallRoutes.map((route) => ({
      ...route,
      apps: route.apps.filter((app) => Object.hasOwn(callers, app)),
    })),
    ...(built.appCallSocketRoutes && { appCallSocketRoutes: built.appCallSocketRoutes }),
  };
}
