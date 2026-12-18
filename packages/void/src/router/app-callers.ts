import type { AppCallGate, AppCallRoute, DeployManifest } from '@void/deploy-core';
import type { VoidConfig } from '../config.ts';
import { voidWarn } from '../log.ts';
import type { RouteDefinition } from './parse-filename.ts';

/** Ignored `allowApps` names already reported; a dev server rescans routes on every change. */
const warnedAllowApps = new Set<string>();

/**
 * The apps this app calls, by the name its code passes to `callApp()`. An entry whose `project`
 * is unset has no target and is left out, as undefined Cloudflare keys are.
 */
export function appCallTargets(
  config: Pick<VoidConfig, 'apps'>,
): NonNullable<DeployManifest['apps']> {
  const targets: NonNullable<DeployManifest['apps']> = {};
  for (const [name, { project }] of Object.entries(config.apps ?? {})) {
    if (project !== undefined) {
      targets[name] = { project };
    }
  }
  return targets;
}

// The generated app registers Better Auth's handlers ahead of every route file (`compileRouteTable`).
const AUTH_ROUTES: ReadonlyArray<AppCallRoute> = [
  { pattern: '/api/auth', apps: [] },
  { pattern: '/api/auth/', apps: [] },
  { pattern: '/api/auth/:path{.+}', apps: [] },
];

/**
 * The projects allowed to call this app, by their `callers` name, and the app's routes in the
 * order the generated app registers them, each with the names its `allowApps` grants. A call is
 * checked against the first route that answers its method and path, which is the route that runs
 * it, so a dynamic route's `allowApps` never opens the static route beside it. Pages come after
 * every route file and take no calls, so they are left off, as are routes past the last one that
 * grants a name: either way the call is refused. `undefined` without `callers`.
 *
 * A name in `allowApps` that `callers` gives no project is ignored with a warning, so removing a
 * project from `callers` revokes it in every route file at once. The config loader drops unset
 * values, so a caller whose project comes from an unset variable reads as removed.
 */
export function appCallGate(
  config: Pick<VoidConfig, 'callers'>,
  routes: ReadonlyArray<Pick<RouteDefinition, 'pattern' | 'methods' | 'filePath' | 'allowApps'>>,
  options: Readonly<{ auth: boolean }>,
): AppCallGate | undefined {
  const callers: AppCallGate['callers'] = {};
  for (const [name, project] of Object.entries(config.callers ?? {})) {
    if (project !== undefined) {
      callers[name] = { project };
    }
  }
  const ordered: Array<AppCallRoute> = options.auth ? [...AUTH_ROUTES] : [];
  for (const { pattern, methods, filePath, allowApps } of routes) {
    const apps = new Set<string>();
    for (const name of allowApps ?? []) {
      if (Object.hasOwn(callers, name)) {
        apps.add(name);
        continue;
      }
      const warning = `routes: allowApps in '${filePath}' lists '${name}', which callers in void.config.ts gives no project, so that app can't call it. Add '${name}' to callers to accept its calls, or remove it from allowApps.`;
      if (!warnedAllowApps.has(warning)) {
        warnedAllowApps.add(warning);
        voidWarn(warning);
      }
    }
    // A file with no method exports answers every method through its default export.
    ordered.push({
      pattern,
      ...(methods.length > 0 && { methods: [...methods] }),
      apps: [...apps],
    });
  }
  if (Object.keys(callers).length === 0) {
    return undefined;
  }
  while (ordered.at(-1)?.apps.length === 0) {
    ordered.pop();
  }
  return { callers, appCallRoutes: ordered };
}
