import { appCallBindingName } from '@void/deploy-core';
import type { AppCallGate, AppCallRoute, DeployManifest } from '@void/deploy-core';
import type { VoidConfig } from '../config.ts';
import { voidWarn } from '../log.ts';
import { detectFramework } from '../plugin-inference.ts';
import type { RouteDefinition } from './parse-filename.ts';

/**
 * The error for a framework app that sets `apps` or `callers`. A framework builds its own Worker,
 * without the app-call bindings, entrypoint and route gate, so they would do nothing. Every deploy
 * asks this before it creates, builds or uploads anything.
 */
export function frameworkAppCallsRefusal(
  root: string,
  config: Pick<VoidConfig, 'apps' | 'callers'>,
): Error | undefined {
  return (config.apps !== undefined || config.callers !== undefined) && detectFramework(root)
    ? new Error('deploy: apps and callers are currently supported in Void apps only.')
    : undefined;
}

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

/** A native Worker's binding to an app it calls, as Cloudflare's `services` declares one. */
export type AppCallServiceBinding = {
  binding: string;
  service: string;
  entrypoint: string;
  /** Fixed by Cloudflare on the binding. The other Worker reads who is calling from it. */
  props: { caller: string };
};

/**
 * The service bindings a native Worker named `caller` calls its `apps` through (record 0105): each
 * reaches the other Worker's `VoidAppCall` entrypoint, and its props say who is calling. The build
 * emits them, and the deploy pins the same ones before the build, so it can refuse any other.
 */
export function appCallServiceBindings(
  config: Pick<VoidConfig, 'apps'>,
  caller: string,
): Array<AppCallServiceBinding> {
  return Object.entries(appCallTargets(config)).map(([name, { project }]) => ({
    binding: appCallBindingName(name),
    service: project,
    entrypoint: 'VoidAppCall',
    props: { caller },
  }));
}

// The generated app registers Better Auth's handlers ahead of every route file (`compileRouteTable`).
const AUTH_ROUTES: ReadonlyArray<AppCallRoute> = [
  { pattern: '/api/auth', apps: [] },
  { pattern: '/api/auth/', apps: [] },
  { pattern: '/api/auth/:path{.+}', apps: [] },
];

/**
 * The projects allowed to call this app, by their `callers` name, or `undefined` without any. The
 * config loader drops unset values, so a caller whose project comes from an unset variable reads
 * as removed.
 */
export function appCallers(
  config: Pick<VoidConfig, 'callers'>,
): AppCallGate['callers'] | undefined {
  const callers: AppCallGate['callers'] = {};
  for (const [name, project] of Object.entries(config.callers ?? {})) {
    if (project !== undefined) {
      callers[name] = { project };
    }
  }
  return Object.keys(callers).length > 0 ? callers : undefined;
}

/**
 * The `callers` names a route file's `allowApps` grants. A name that `callers` gives no project is
 * ignored with a warning, so removing a project from `callers` revokes it in every route file at
 * once.
 */
export function grantedAppCalls(
  callers: AppCallGate['callers'],
  route: Pick<RouteDefinition, 'filePath' | 'allowApps'>,
): Array<string> {
  const apps = new Set<string>();
  for (const name of route.allowApps ?? []) {
    if (Object.hasOwn(callers, name)) {
      apps.add(name);
      continue;
    }
    const warning = `routes: allowApps in '${route.filePath}' lists '${name}', which callers in void.config.ts gives no project, so that app can't call it. Add '${name}' to callers to accept its calls, or remove it from allowApps.`;
    if (!warnedAllowApps.has(warning)) {
      warnedAllowApps.add(warning);
      voidWarn(warning);
    }
  }
  return [...apps];
}

/**
 * `callers` and `appCallRoutes` for the deploy manifest, which dispatch checks a call against
 * before the callee runs: the app's routes in the order the generated app registers them, each with
 * the names its `allowApps` grants. Pages take no calls, so they are left off, as are routes past
 * the last one that grants a name. `undefined` without `callers`.
 *
 * This is dispatch's early filter, a model of the router. The callee's own route gate
 * (`runtime/app-call/route-gate.ts`) checks the handler its router actually matched and decides.
 */
export function appCallGate(
  config: Pick<VoidConfig, 'callers'>,
  routes: ReadonlyArray<Pick<RouteDefinition, 'pattern' | 'methods' | 'filePath' | 'allowApps'>>,
  options: Readonly<{ auth: boolean }>,
): AppCallGate | undefined {
  const callers = appCallers(config);
  if (!callers) {
    return undefined;
  }
  const ordered: Array<AppCallRoute> = options.auth ? [...AUTH_ROUTES] : [];
  for (const route of routes) {
    // A file with no method exports answers every method through its default export.
    ordered.push({
      pattern: route.pattern,
      ...(route.methods.length > 0 && { methods: [...route.methods] }),
      apps: grantedAppCalls(callers, route),
    });
  }
  while (ordered.at(-1)?.apps.length === 0) {
    ordered.pop();
  }
  return { callers, appCallRoutes: ordered };
}
